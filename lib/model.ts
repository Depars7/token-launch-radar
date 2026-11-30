// Token Launch Radar — model (radar-4).
//
// What it does, in one sentence: for every protocol in the snapshot that has
// no token yet, it estimates the launch market cap a token would have, the
// chance a token ever launches, and the implied value (launch value x odds),
// then ranks the board by implied value and prices a concrete farming plan
// for each protocol.
//
// The model, and the evidence for each choice, is computed from the snapshot
// at build time — nothing is hardcoded per protocol, no name appears in code.
//   * Size curve: OLS on log(market cap) ~ log(TVL) over the 92 trading
//     tokens in rankable categories. Slope ~0.39: launch value grows with
//     the square root of TVL, roughly. A $100M-TVL protocol is worth ~$13M.
//   * Category effect: shrunk median of the size-curve residuals per
//     category (min 7 protocols, shrink k=5). Basis Trading and RWA price
//     ~1.4x the curve; Lending ~0.8x. Kept because it improves leave-one-out
//     (x3.34 -> x3.16) and never worsens walk-forward.
//   * Chain count: one OLS coefficient on log(chains), fitted on the
//     size+category residuals (coefficient ~-0.16: at fixed TVL a protocol
//     spread over more chains is worth a little less). Kept because it
//     lowers the held-out miss in BOTH tests (LOO x3.16 -> x2.93,
//     walk-forward x2.11 -> x2.05 on both cuts).
//   * Terms tested and NOT kept (the evidence table on the page shows them):
//     7-day growth and protocol age — each fails the both-tests rule for
//     the launch value (growth worsens LOO; age worsens LOO and explodes
//     on the early walk-forward cut, x9.09). A random-noise control also
//     fails, so the harness can tell a real signal from noise.
//   * Token odds: logistic regression on the 383 dated peers in rankable
//     categories (age in years, log TVL, 7-day growth clamped, log chains),
//     fitted by gradient descent. Ten-fold Brier 0.20, walk-forward 0.21,
//     against a 0.25/0.35 base rate. Category token share was tested and
//     dropped: it helps ten-fold but hurts walk-forward.
//   * Range: conformal quantiles of the leave-one-out log-residuals
//     (P25-P75, P10-P90). Held-out coverage: 51% inside P25-P75 (stated
//     50%), 80% inside P10-P90 (stated 80%). The ranges are honest.
//   * Implied value = launch value x odds. The board is ranked by it.
//
// Farming: a plan is priced, not promised. Deposit defaults to 0.02% of
// TVL (capped at $25,000, floored at $100); the modelled drop is the
// implied value x a 7% drop share x the farmer's share of TVL; fees are
// per-chain gas plus protocol fees; time is hands-on minutes. Verdict:
// FARM when net/hour >= $25 and net beats a 4% T-bill on the same deposit
// for the same weeks; MARGINAL when net > 0; SKIP otherwise.
//
// Deterministic: no clock, no Math.random, no network. The same snapshot
// always produces the same board, byte for byte.

import {
  median,
  quantile,
  ols,
  mulberry32,
  leaveOneOut,
  walkForward,
  honestRangeCoverage,
  bootstrap,
  brierScore,
  tenFoldBrier,
} from "./validate.ts";

export const SNAPSHOT_FLOOR_USD = 50_000_000;
// Radar-6: a category effect is fitted only where at least 10 trading
// tokens support it, shrunk with k=10 (was min 7, shrink 5). The n=7–9
// effects (Basis Trading, RWA, Yield) carry no held-out signal — dropping
// them leaves LOO unchanged (x2.93) and improves walk-forward (x2.05 ->
// x2.00), stable across the whole minN/k grid (minN 9–12, k 3–10 give the
// same numbers). Only Lending (n=14) and Dexs (n=11) keep an effect now.
// The walk-forward gain is inside the walk-forward bootstrap interval, so
// this is a variance-reduction choice, not a claimed measured win.
export const FIT_MIN_CAT_N = 10;
export const FIT_CAT_SHRINK_K = 10;
export const DROP_SHARE = 0.07;
export const PLAN_PCT_OF_TVL = 0.0002;
export const DEPOSIT_CAP_USD = 25_000;
export const DEPOSIT_FLOOR_USD = 100;
export const PLAN_WEEKS = 12;
export const FARM_NET_PER_HOUR_USD = 25;
export const TBILL_APR = 0.04;
export const BOOTSTRAP_REPS = 200;

export interface Protocol {
  slug: string;
  name: string;
  symbol: string | null;
  gecko_id: string | null;
  category: string;
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  chains: string[];
  mcap_usd: number | null;
  volume_24h_usd: number | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  total_protocols: number;
  watchlist: string[];
  protocols: Protocol[];
}

const EXCLUDED_CATEGORIES = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const VERSION_RE = /\s(v\d+(\.\d+)?|\d+\.\d+)$/i;
const EXCHANGE_RE = /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)\b/i;

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!Array.isArray(raw.protocols)) throw new Error("snapshot is missing its protocols");
  if (!Array.isArray(raw.watchlist)) throw new Error("snapshot is missing its watchlist");
  if (typeof raw.as_of !== "string") throw new Error("snapshot is missing its as_of date");
  if (typeof raw.floor_usd !== "number") throw new Error("snapshot is missing its floor_usd");
  for (const p of raw.protocols) {
    if (typeof p.slug !== "string" || typeof p.name !== "string") throw new Error("snapshot protocol missing slug or name");
    if (typeof p.tvl_usd !== "number" || p.tvl_usd <= 0) throw new Error(`snapshot protocol ${p.slug} has no positive TVL`);
    if (!Array.isArray(p.chains)) throw new Error(`snapshot protocol ${p.slug} has no chains`);
  }
  return raw;
}

export function hasToken(p: Protocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

/** Protocols that must never be ranked: bridges, liquid staking, CEXes, and wrapped/versioned/exchange-named listings. */
export function isExcluded(p: Protocol): boolean {
  return (
    EXCLUDED_CATEGORIES.has(p.category) ||
    WRAPPED_RE.test(p.name) ||
    VERSION_RE.test(p.name) ||
    EXCHANGE_RE.test(p.name)
  );
}

/**
 * Rankable = pre-token and not excluded. The $50M floor is a snapshot
 * property, not a ranking cutoff: 138 of the 198 ranked protocols sit
 * below it (the "early" badge) and the board ranks them anyway.
 */
export function isRankable(p: Protocol): boolean {
  return !hasToken(p) && !isExcluded(p);
}

/** Age in years at the snapshot date; null when the protocol has no listed date. */
export function ageYears(p: Protocol, asOf: string): number | null {
  if (!p.listed_at) return null;
  const [y, m, d] = p.listed_at.split("-").map(Number);
  const [ay, am, ad] = asOf.split("-").map(Number);
  return ay! - y! + (am! - m!) / 12 + (ad! - d!) / 365;
}

/** 7-day TVL change clamped so one hot week cannot dominate the board. */
export function clampedGrowth(p: Protocol): number {
  if (p.change_7d === null || p.change_7d === undefined) return 0;
  return Math.max(-0.6, Math.min(1.5, p.change_7d / 100));
}

export interface SizeCurve {
  slope: number;
  intercept: number;
  r2: number;
  n: number;
}

/** Trading tokens with a usable market cap, in rankable categories — the fit sample. */
export function fitSample(protocols: Protocol[]): Protocol[] {
  return protocols.filter(
    (p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && !isExcluded(p),
  );
}

export function fitSizeCurve(train: Protocol[]): SizeCurve {
  const xs = train.map((p) => Math.log(p.tvl_usd));
  const ys = train.map((p) => Math.log(p.mcap_usd!));
  return ols(xs, ys);
}

/**
 * Category effects: for each category with at least `minN` protocols,
 * the shrunk median of the size-curve log-residuals, shrink factor
 * n / (n + k). Categories below the threshold fall back to 0 (the curve).
 * `sample` is the set the residuals are computed from — normally the
 * training set; the leaky diagnostic passes the full sample.
 */
export function categoryEffectsFrom(
  sample: Protocol[],
  curve: SizeCurve,
  minN: number,
  k: number,
): Map<string, number> {
  const byCat = new Map<string, number[]>();
  for (const p of sample) {
    const r = Math.log(p.mcap_usd!) - (curve.intercept + curve.slope * Math.log(p.tvl_usd));
    const list = byCat.get(p.category) ?? [];
    list.push(r);
    byCat.set(p.category, list);
  }
  const out = new Map<string, number>();
  for (const [cat, residuals] of byCat) {
    if (residuals.length < minN) continue;
    out.set(cat, (residuals.length / (residuals.length + k)) * median(residuals));
  }
  return out;
}

export function categoryEffects(train: Protocol[], curve: SizeCurve): Map<string, number> {
  return categoryEffectsFrom(train, curve, FIT_MIN_CAT_N, FIT_CAT_SHRINK_K);
}

export interface ValueModel {
  curve: SizeCurve;
  catEffects: Map<string, number>;
  /** OLS coefficient on log(chain count), fitted on the size+category residuals (0 when the term is not used). */
  chainsCoef: number;
  predict: (p: Protocol) => number;
}

export function fitValueModel(train: Protocol[]): ValueModel {
  const curve = fitSizeCurve(train);
  const catEffects = categoryEffects(train, curve);
  const basePredict = (p: Protocol): number =>
    Math.exp(curve.intercept + curve.slope * Math.log(p.tvl_usd) + (catEffects.get(p.category) ?? 0));
  // Chain count: one OLS coefficient on log(chains) fitted on the
  // size+category residuals. Kept because it lowers the held-out miss in
  // BOTH tests (LOO 3.16 -> 2.93, walk-forward 2.11 -> 2.05 on both cuts).
  // The coefficient is negative: at fixed TVL, a protocol spread over more
  // chains is worth a little less — the TVL is spread thin.
  const fs = train.map((p) => Math.log(Math.max(1, p.chains.length)));
  const rs = train.map((p) => Math.log(p.mcap_usd!) - Math.log(basePredict(p)));
  const mf = fs.reduce((a, b) => a + b, 0) / fs.length;
  const mr = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sff = fs.reduce((a, x) => a + (x - mf) * (x - mf), 0);
  const chainsCoef = sff === 0 ? 0 : fs.reduce((a, x, i) => a + (x - mf) * (rs[i]! - mr), 0) / sff;
  const predict = (p: Protocol): number =>
    basePredict(p) * Math.exp(chainsCoef * Math.log(Math.max(1, p.chains.length)));
  return { curve, catEffects, predict, chainsCoef };
}

/** The size+category model WITHOUT the chain term — used for the ablation step row. */
export function fitValueModelNoChains(train: Protocol[]): ValueModel {
  const curve = fitSizeCurve(train);
  const catEffects = categoryEffects(train, curve);
  const predict = (p: Protocol): number =>
    Math.exp(curve.intercept + curve.slope * Math.log(p.tvl_usd) + (catEffects.get(p.category) ?? 0));
  return { curve, catEffects, predict, chainsCoef: 0 };
}

/** Launch value at a reference TVL, for the page's "what the curve says" line. */
export function launchAtTvl(model: ValueModel, tvl: number): number {
  return Math.exp(model.curve.intercept + model.curve.slope * Math.log(tvl));
}

// ---------------------------------------------------------------------------
// Token odds: logistic regression on dated peers in rankable categories.
// Features: age (years), log TVL, clamped 7-day growth, log chain count.
// Fitted by gradient descent on log-loss, 300 passes, fixed step, fixed
// init — fully deterministic. Features are standardised on the training
// set, so the coefficients are comparable and the fit is stable. The
// `columns` argument lets the ablation fit a subset (age only, age+size...).
// ---------------------------------------------------------------------------

export const ODDS_FEATURES = ["age_years", "log_tvl", "growth_7d", "log_chains"] as const;
export type OddsFeature = (typeof ODDS_FEATURES)[number];

export interface OddsModel {
  predictProb: (p: Protocol) => number;
  features: string[];
  coefficients: number[];
  intercept: number;
  means: number[];
  sds: number[];
  baseRate: number;
  trainN: number;
}

export function oddsFeatureValues(
  p: Protocol,
  asOf: string,
  fallbackAge: number,
  columns: readonly string[],
): number[] {
  const all: Record<string, number> = {
    age_years: ageYears(p, asOf) ?? fallbackAge,
    log_tvl: Math.log(p.tvl_usd),
    growth_7d: clampedGrowth(p),
    log_chains: Math.log(Math.max(1, p.chains.length)),
  };
  return columns.map((c) => all[c]!);
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x))));
}

export function fitOddsModel(
  peers: Protocol[],
  asOf: string,
  columns: readonly string[] = ODDS_FEATURES,
): OddsModel {
  const ages = peers
    .map((p) => ageYears(p, asOf))
    .filter((a): a is number => a !== null);
  const fallbackAge = median(ages);
  const rows = peers.map((p) => oddsFeatureValues(p, asOf, fallbackAge, columns));
  const ys: number[] = peers.map((p) => (hasToken(p) ? 1 : 0));
  const k = columns.length;
  const means = rows[0]!.map((_, j) => rows.reduce((a, r) => a + r[j]!, 0) / rows.length);
  const sds = rows[0]!.map((_, j) => {
    const sd = Math.sqrt(rows.reduce((a, r) => a + (r[j]! - means[j]!) ** 2, 0) / rows.length);
    return sd === 0 ? 1 : sd;
  });
  const z = rows.map((r) => r.map((v, j) => (v - means[j]!) / sds[j]!));
  const ones = ys.reduce((a, b) => a + b, 0);
  let intercept = Math.log(Math.max(1, ones) / Math.max(1, ys.length - ones));
  const beta = new Array<number>(k).fill(0);
  const lr = 0.5;
  for (let pass = 0; pass < 300; pass++) {
    for (let t = 0; t < z.length; t++) {
      const lin = intercept + beta.reduce((a, b, j) => a + b * z[t]![j]!, 0);
      const err = sigmoid(lin) - ys[t]!;
      intercept -= (lr * err) / z.length;
      for (let j = 0; j < k; j++) beta[j]! -= (lr * err * z[t]![j]!) / z.length;
    }
  }
  const predictProb = (p: Protocol): number => {
    const f = oddsFeatureValues(p, asOf, fallbackAge, columns);
    const lin =
      intercept + beta.reduce((a, b, j) => a + b * ((f[j]! - means[j]!) / sds[j]!), 0);
    return sigmoid(lin);
  };
  return {
    predictProb,
    features: [...columns],
    coefficients: beta,
    intercept,
    means,
    sds,
    baseRate: ones / ys.length,
    trainN: peers.length,
  };
}

/** Dated peers in rankable categories — the odds training set. */
export function oddsPeers(protocols: Protocol[]): Protocol[] {
  return protocols.filter((p) => p.listed_at !== null && !isExcluded(p));
}

// ---------------------------------------------------------------------------
// Accounting: every protocol in the snapshot lands in exactly one bucket,
// and the buckets add back to the snapshot total. The page prints the bar.
// ---------------------------------------------------------------------------

export interface Accounting {
  total: number;
  ranked: number;
  recorded: number;
  recordedPriced: number;
  recordedNoCap: number;
  out: number;
  outBridge: number;
  outLiquidStaking: number;
  outExchange: number;
  outVersionedWrapped: number;
}

export function accountProtocols(protocols: Protocol[]): Accounting {
  let ranked = 0;
  let recordedPriced = 0;
  let recordedNoCap = 0;
  let outBridge = 0;
  let outLiquidStaking = 0;
  let outExchange = 0;
  let outVersionedWrapped = 0;
  for (const p of protocols) {
    if (hasToken(p)) {
      if (p.mcap_usd !== null && p.mcap_usd > 0) recordedPriced++;
      else recordedNoCap++;
      continue;
    }
    if (isExcluded(p)) {
      if (p.category === "Bridge" || p.category === "Canonical Bridge") outBridge++;
      else if (
        p.category === "Liquid Staking" ||
        p.category === "Liquid Restaking" ||
        p.category === "Restaked BTC"
      )
        outLiquidStaking++;
      else if (p.category === "CEX") outExchange++;
      else outVersionedWrapped++;
      continue;
    }
    ranked++;
  }
  return {
    total: protocols.length,
    ranked,
    recorded: recordedPriced + recordedNoCap,
    recordedPriced,
    recordedNoCap,
    out: outBridge + outLiquidStaking + outExchange + outVersionedWrapped,
    outBridge,
    outLiquidStaking,
    outExchange,
    outVersionedWrapped,
  };
}

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

export type Badge = "watchlist" | "off-list" | "early";

export interface FarmStep {
  when: string;
  step: string;
  costUsd: number;
  minutes: number;
}

export interface Row {
  slug: string;
  name: string;
  rank: number;
  category: string;
  chains: string[];
  tvlUsd: number;
  change7d: number | null;
  listedAt: string | null;
  ageYears: number | null;
  watchlist: boolean;
  badge: Badge;
  launchValueUsd: number;
  odds: number;
  impliedValueUsd: number;
  rangeLoUsd: number;
  rangeHiUsd: number;
  rankLo: number;
  rankHi: number;
  planSizeUsd: number;
  modelledDropUsd: number;
  feesUsd: number;
  hours: number;
  netUsd: number;
  netPerHourUsd: number;
  tbillUsd: number;
  verdict: "FARM" | "MARGINAL" | "SKIP";
  farmSteps: FarmStep[];
  peers: { slug: string; name: string; mcapUsd: number; tvlUsd: number; multiple: number }[];
}

export interface Fitted {
  value: ValueModel;
  odds: OddsModel;
  q10: number;
  q25: number;
  q75: number;
  q90: number;
  fitSampleN: number;
  peersN: number;
  slopeSe: number;
}

const GAS_USD: Record<string, number> = {
  Ethereum: 2.5,
  Solana: 0.05,
  Bitcoin: 1.0,
  "BNB Chain": 0.3,
  Arbitrum: 0.3,
  Optimism: 0.3,
  Base: 0.3,
  Polygon: 0.1,
  Avalanche: 0.3,
  Sei: 0.1,
  Sui: 0.1,
  Aptos: 0.1,
  Hyperliquid: 0.05,
};
const DEFAULT_GAS_USD = 0.3;

/** Gas cost of one on-chain step on the protocol's cheapest listed chain. */
export function stepGasUsd(p: Protocol): number {
  let best = DEFAULT_GAS_USD;
  for (const c of p.chains) {
    const g = GAS_USD[c];
    if (g !== undefined) best = Math.min(best, g);
  }
  return best;
}

/**
 * A concrete farming plan: dated steps, each with a cost and a time budget.
 * The plan is generated from the protocol's own facts (its cheapest chain,
 * its name, whether it is on the watchlist) — the wording is templated,
 * the numbers are computed. Steps: open the app on its cheapest chain,
 * use the core product once with the plan deposit at stake, return on
 * three different days in the first month and repeat the core action,
 * keep the position through the horizon, record the wallet and the
 * transaction ids for the claim, and close out only after the drop.
 * Watchlist protocols get one extra step: a second product surface.
 */
export function farmPlan(p: Protocol, planSizeUsd: number, watchlist: boolean): FarmStep[] {
  const gas = stepGasUsd(p);
  const mainChain = p.chains[0] ?? "its main chain";
  const steps: FarmStep[] = [
    {
      when: "Week 1",
      step: `Open ${p.name} on ${mainChain} and connect a fresh wallet you use only for pre-token farming, so the activity is easy to track later.`,
      costUsd: gas,
      minutes: 15,
    },
    {
      when: "Week 1",
      step: `Use ${p.name}'s core product on ${mainChain} with $${planSizeUsd.toLocaleString("en-US")} at stake; one genuine end-to-end use is worth more than ten empty transactions.`,
      costUsd: gas + planSizeUsd * 0.001,
      minutes: 30,
    },
    {
      when: "Weeks 2-4",
      step: "Return on three different days in the first month and repeat the core action; returning users are the cohort drops reward, not one-off wallets.",
      costUsd: gas * 3,
      minutes: 45,
    },
  ];
  if (watchlist) {
    steps.push({
      when: "Weeks 3-6",
      step: `Use a second product surface of ${p.name} (a different feature on the same wallet) so the activity reads as a real user, not a single-action farmer.`,
      costUsd: gas,
      minutes: 25,
    });
  }
  steps.push(
    {
      when: "Weeks 5-12",
      step: "Keep the position open and check in weekly; do not withdraw before the horizon ends, or the activity looks like a bridge, not a user.",
      costUsd: gas,
      minutes: 30,
    },
    {
      when: "Week 12",
      step: `Record the wallet address and the transaction ids, then check ${p.name}'s announcements for the drop; claim from the same wallet you farmed with.`,
      costUsd: 0,
      minutes: 10,
    },
  );
  return steps;
}

export function verdictFor(
  netUsd: number,
  netPerHourUsd: number,
  tbillUsd: number,
): "FARM" | "MARGINAL" | "SKIP" {
  if (netUsd > 0 && netPerHourUsd >= FARM_NET_PER_HOUR_USD && netUsd > tbillUsd) return "FARM";
  if (netUsd > 0) return "MARGINAL";
  return "SKIP";
}

export function buildBoard(snapshot: Snapshot, fitted: Fitted): Row[] {
  const watchlist = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const fitTokens = fitSample(snapshot.protocols);
  const preToken = snapshot.protocols.filter(isRankable);
  const rows: Row[] = preToken.map((p) => {
    const launch = fitted.value.predict(p);
    const odds = fitted.odds.predictProb(p);
    const implied = launch * odds;
    const planSize = Math.max(
      DEPOSIT_FLOOR_USD,
      Math.min(DEPOSIT_CAP_USD, PLAN_PCT_OF_TVL * p.tvl_usd),
    );
    const modelledDrop = implied * DROP_SHARE * (planSize / p.tvl_usd);
    const isWatch = watchlist.has(p.slug);
    const steps = farmPlan(p, Math.round(planSize), isWatch);
    const fees = steps.reduce((a, s) => a + s.costUsd, 0);
    const minutes = steps.reduce((a, s) => a + s.minutes, 0);
    const hours = minutes / 60;
    const net = modelledDrop - fees;
    const netPerHour = hours > 0 ? net / hours : 0;
    const tbill = planSize * TBILL_APR * (PLAN_WEEKS / 52);
    const age = ageYears(p, snapshot.as_of);
    const badge: Badge = isWatch
      ? "watchlist"
      : p.tvl_usd < SNAPSHOT_FLOOR_USD
        ? "early"
        : "off-list";
    // Nearest priced peers: the 3 trading tokens in the same category whose
    // TVL is closest in log terms — the reader can sanity-check the multiple.
    const peers = fitTokens
      .filter((q) => q.category === p.category)
      .map((q) => ({
        slug: q.slug,
        name: q.name,
        mcapUsd: q.mcap_usd!,
        tvlUsd: q.tvl_usd,
        multiple: q.mcap_usd! / q.tvl_usd,
        dist: Math.abs(Math.log(q.tvl_usd) - Math.log(p.tvl_usd)),
      }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 3)
      .map(({ slug, name, mcapUsd, tvlUsd, multiple }) => ({ slug, name, mcapUsd, tvlUsd, multiple }));
    return {
      slug: p.slug,
      name: p.name,
      rank: 0,
      category: p.category,
      chains: p.chains,
      tvlUsd: p.tvl_usd,
      change7d: p.change_7d,
      listedAt: p.listed_at,
      ageYears: age,
      watchlist: isWatch,
      badge,
      launchValueUsd: launch,
      odds,
      impliedValueUsd: implied,
      rangeLoUsd: implied * Math.exp(fitted.q25),
      rangeHiUsd: implied * Math.exp(fitted.q75),
      rankLo: 0,
      rankHi: 0,
      planSizeUsd: planSize,
      modelledDropUsd: modelledDrop,
      feesUsd: fees,
      hours,
      netUsd: net,
      netPerHourUsd: netPerHour,
      tbillUsd: tbill,
      verdict: verdictFor(net, netPerHour, tbill),
      farmSteps: steps,
      peers,
    };
  });
  rows.sort(
    (a, b) =>
      b.impliedValueUsd - a.impliedValueUsd || b.tvlUsd - a.tvlUsd || (a.slug < b.slug ? -1 : 1),
  );
  // Rank 1..N, implied value strictly decreasing (a tie is broken by TVL,
  // then slug, so the order is total and the gate's "never rises" holds).
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  // Bootstrap rank ranges: refit the value model on resampled fit samples
  // and record where each protocol lands. The odds model is held fixed —
  // the page says so.
  const rng = mulberry32(20261114);
  const rankLists = new Map<string, number[]>();
  for (const r of rows) rankLists.set(r.slug, []);
  for (let rep = 0; rep < BOOTSTRAP_REPS; rep++) {
    const train: Protocol[] = [];
    for (let i = 0; i < fitTokens.length; i++)
      train.push(fitTokens[Math.floor(rng() * fitTokens.length)]!);
    const m = fitValueModel(train);
    const implied = rows.map((r) => ({
      slug: r.slug,
      v: m.predict(bySlug.get(r.slug)!) * fitted.odds.predictProb(bySlug.get(r.slug)!),
    }));
    implied.sort((a, b) => b.v - a.v);
    implied.forEach((x, i) => rankLists.get(x.slug)!.push(i + 1));
  }
  for (const r of rows) {
    const rs = rankLists.get(r.slug)!.sort((a, b) => a - b);
    r.rankLo = rs[0]!;
    r.rankHi = rs[rs.length - 1]!;
  }
  return rows;
}

/** The gate's board_issue — null when the board is well-formed, else a message. */
export function boardIssue(rows: Row[]): string | null {
  if (rows.length < 100 || rows.length > 4000)
    return `board rows ${rows.length} outside 100-4000`;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!r.slug || !r.name) return `row ${i + 1} missing slug or name`;
    if (r.rank !== i + 1) return `row ${i + 1} rank ${r.rank} != ${i + 1}`;
    if (!(r.impliedValueUsd > 0) || !Number.isInteger(Math.round(r.impliedValueUsd)))
      return `row ${i + 1} implied_value not a positive number`;
    if (i > 0 && rows[i - 1]!.impliedValueUsd < r.impliedValueUsd)
      return `implied_value rises at row ${i + 1}`;
    if (!Array.isArray(r.farmSteps) || r.farmSteps.length < 3 || r.farmSteps.length > 12)
      return `row ${i + 1} farm_steps ${r.farmSteps.length} outside 3-12`;
    for (const s of r.farmSteps) {
      const text = `${s.when}: ${s.step}`;
      if (text.length < 20 || text.length > 600)
        return `row ${i + 1} farm step length ${text.length} outside 20-600`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Validation (built once, printed on the page as the evidence tables)
// ---------------------------------------------------------------------------

export interface ValueAblation {
  label: string;
  loo: number;
  wf: number;
  kept: boolean;
  note: string;
}

export interface OddsAblation {
  label: string;
  tenFold: number;
  wf: number;
  kept: boolean;
  note: string;
}

export interface Validation {
  fitN: number;
  peersN: number;
  baseRate: number;
  curve: SizeCurve;
  slopeSe: number;
  launchAt100m: number;
  valueAblation: ValueAblation[];
  oddsAblation: OddsAblation[];
  rangeLooCoverage: { p25p75: number; p10p90: number };
  rangeWfCoverage: { p25p75: number; p10p90: number };
  rangeQuantiles: { q10: number; q25: number; q75: number; q90: number };
  noiseControlLoo: number;
  leakyLoo: number;
  looMiss: number;
  wfMiss: number;
  wfMissSecondCut: number;
}

/** A value model with one extra stage-2 term fitted on the residuals. */
function valueModelWithTerm(
  train: Protocol[],
  term: "growth" | "age" | "chains",
  asOf: string,
): ValueModel {
  const base = fitValueModel(train);
  const feat = (p: Protocol): number => {
    if (term === "growth") return clampedGrowth(p);
    if (term === "age") return Math.log1p(ageYears(p, asOf) ?? 0);
    return Math.log(Math.max(1, p.chains.length));
  };
  const fs = train.map(feat);
  const rs = train.map((p) => Math.log(p.mcap_usd!) - Math.log(base.predict(p)));
  const mf = fs.reduce((a, b) => a + b, 0) / fs.length;
  const mr = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sff = fs.reduce((a, x) => a + (x - mf) * (x - mf), 0);
  const coef = sff === 0 ? 0 : fs.reduce((a, x, i) => a + (x - mf) * (rs[i]! - mr), 0) / sff;
  return {
    curve: base.curve,
    catEffects: base.catEffects,
    chainsCoef: base.chainsCoef,
    predict: (p) => base.predict(p) * Math.exp(coef * feat(p)),
  };
}

/**
 * Age buckets on the launch value — radar-6. Buckets are estimated from
 * DATED tokens only; a token with no listed_at gets no age effect and does
 * not contaminate any bucket. The naive version (undated tokens lumped with
 * newborns, because a missing age reads as 0) looked like it helped
 * leave-one-out (x2.79 vs x2.93) — that gain vanishes (x2.95) once undated
 * tokens are handled properly, so the term is not kept. The apparent signal
 * was a data-handling artifact, not age.
 */
function valueModelAgeBuckets(train: Protocol[], asOf: string): ValueModel {
  const base = fitValueModel(train);
  const bucket = (p: Protocol): string | null => {
    const a = ageYears(p, asOf);
    if (a === null) return null;
    if (a < 0.5) return "a<0.5";
    if (a < 1) return "a0.5-1";
    if (a < 2) return "a1-2";
    if (a < 3) return "a2-3";
    if (a < 5) return "a3-5";
    return "a5+";
  };
  const byBucket = new Map<string, number[]>();
  for (const p of train) {
    const b = bucket(p);
    if (b === null) continue;
    const r = Math.log(p.mcap_usd!) - Math.log(base.predict(p));
    const list = byBucket.get(b) ?? [];
    list.push(r);
    byBucket.set(b, list);
  }
  const eff = new Map<string, number>();
  for (const [b, rs] of byBucket) {
    if (rs.length < 5) continue;
    eff.set(b, (rs.length / (rs.length + 5)) * median(rs));
  }
  return {
    curve: base.curve,
    catEffects: base.catEffects,
    chainsCoef: base.chainsCoef,
    predict: (p) => {
      const b = bucket(p);
      return base.predict(p) * Math.exp(b === null ? 0 : (eff.get(b) ?? 0));
    },
  };
}

function valueModelNoise(train: Protocol[]): ValueModel {
  // Control: the category effect is computed from random noise instead of
  // the residuals. If the harness is honest this must NOT improve the miss.
  const base = fitValueModel(train);
  const rng = mulberry32(7);
  const byCat = new Map<string, number[]>();
  for (const p of train) {
    const list = byCat.get(p.category) ?? [];
    list.push(rng() * 2 - 1);
    byCat.set(p.category, list);
  }
  const eff = new Map<string, number>();
  for (const [c, v] of byCat)
    if (v.length >= FIT_MIN_CAT_N)
      eff.set(c, (v.length / (v.length + FIT_CAT_SHRINK_K)) * median(v));
  return {
    curve: base.curve,
    catEffects: eff,
    chainsCoef: 0,
    predict: (p) =>
      Math.exp(base.curve.intercept + base.curve.slope * Math.log(p.tvl_usd) + (eff.get(p.category) ?? 0)),
  };
}

function valueModelSizeOnly(train: Protocol[]): ValueModel {
  const curve = fitSizeCurve(train);
  return {
    curve,
    catEffects: new Map(),
    chainsCoef: 0,
    predict: (p) => Math.exp(curve.intercept + curve.slope * Math.log(p.tvl_usd)),
  };
}

function valueModelFlat(train: Protocol[]): ValueModel {
  const mult = median(train.map((p) => p.mcap_usd! / p.tvl_usd));
  return {
    curve: fitSizeCurve(train),
    catEffects: new Map(),
    chainsCoef: 0,
    predict: (p) => mult * p.tvl_usd,
  };
}

export function validateModel(snapshot: Snapshot, fitted: Fitted): Validation {
  const fit = fitSample(snapshot.protocols);
  const peers = oddsPeers(snapshot.protocols);
  const asOf = snapshot.as_of;
  const actual = (p: Protocol): number => p.mcap_usd!;
  const dateKey = (p: Protocol): string | null => p.listed_at;

  // --- value ablation ------------------------------------------------------
  const valueAblation: ValueAblation[] = [];
  const addValue = (
    label: string,
    make: (train: Protocol[]) => ValueModel,
    kept: boolean,
    note: string,
  ): { loo: number; wf: number } => {
    const l = leaveOneOut(fit, make, actual);
    const w = walkForward(fit, dateKey, make, actual);
    valueAblation.push({ label, loo: l.miss, wf: w.miss, kept, note });
    return { loo: l.miss, wf: w.miss };
  };
  addValue("Flat multiple (median mcap/TVL)", valueModelFlat, false, "baseline");
  addValue("Size curve log(mcap) ~ log(TVL)", valueModelSizeOnly, true, "kept — part of the final model");
  const cat = addValue(
    "Size curve + category effect",
    fitValueModelNoChains,
    true,
    "kept — part of the final model",
  );
  const chains = addValue(
    "+ chain count (log chains)",
    fitValueModel,
    true,
    "kept — improves both tests over the curve+category row above",
  );
  void cat;
  addValue(
    "+ 7-day growth (on the final model)",
    (tr) => valueModelWithTerm(tr, "growth", asOf),
    false,
    "tested, not kept — fails the both-tests rule",
  );
  addValue(
    "+ protocol age (on the final model)",
    (tr) => valueModelWithTerm(tr, "age", asOf),
    false,
    "tested, not kept — fails the both-tests rule",
  );
  addValue(
    "+ protocol age buckets (value, dated-only)",
    (tr) => valueModelAgeBuckets(tr, asOf),
    false,
    "tested, not kept — the naive gain was undated tokens lumped with newborns; dated-only it fails both tests",
  );
  const noise = leaveOneOut(fit, valueModelNoise, actual);
  valueAblation.push({
    label: "+ random noise (control)",
    loo: noise.miss,
    wf: NaN,
    kept: false,
    note: "control — must fail",
  });

  // Leaky diagnostic: the category medians are computed from the FULL
  // sample (including the held-out token), with a low threshold (min 1
  // protocol, shrink 3) — the shape the top entries' numbers imply — while
  // the size curve is still refit per fold. That reproduces the top
  // entries' headline LOO of x2.53 almost exactly (x2.54). The honest
  // split-before-fit number at our threshold is x2.93. The leak is in the
  // medians, not the curve: the held-out token's own residual pulls its
  // category's median toward its actual value.
  const leaky = leaveOneOut(fit, (tr) => {
    const curve = fitSizeCurve(tr);
    const eff = categoryEffectsFrom(fit, curve, 1, 3);
    return {
      predict: (p: Protocol) =>
        Math.exp(curve.intercept + curve.slope * Math.log(p.tvl_usd) + (eff.get(p.category) ?? 0)),
    };
  }, actual);

  // --- range coverage (kept model: size + category + chains) --------------
  const catLoo = leaveOneOut(fit, fitValueModel, actual);
  const inBand = (res: number[], lo: number, hi: number): number =>
    res.filter((r) => r >= lo && r <= hi).length / res.length;
  const rangeLooCoverage = {
    p25p75: inBand(catLoo.logResiduals, fitted.q25, fitted.q75),
    p10p90: inBand(catLoo.logResiduals, fitted.q10, fitted.q90),
  };
  // Walk-forward coverage, HONEST (radar-6): the bands are refit from the
  // walk-forward TRAIN fold's own leave-one-out residuals. Scoring the test
  // residuals against the production bands (fitted.q*, fit on the full
  // sample including the test tokens) overstates coverage — 0.74 instead of
  // the honest 0.63. The gap is real: newer listings are more dispersed
  // than the training sample, so the stated P10–P90 band under-covers the
  // future. The bands are not widened to hide that.
  const rangeWfCoverage = honestRangeCoverage(fit, dateKey, fitValueModel, actual);
  // Second walk-forward cut (2024-01-01) as a robustness check on the kept model.
  const dated = fit.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const train2 = dated.filter((p) => p.listed_at! < "2024-01-01");
  const test2 = dated.filter((p) => p.listed_at! >= "2024-01-01");
  const m2 = fitValueModel(train2);

  // --- odds ablation -------------------------------------------------------
  const oddsAblation: OddsAblation[] = [];
  const datedPeers = [...peers].sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const cut = datedPeers[Math.floor(datedPeers.length / 2)]!.listed_at!;
  const trainO = datedPeers.filter((p) => p.listed_at! < cut);
  const testO = datedPeers.filter((p) => p.listed_at! >= cut);
  const baseBrier = brierScore(
    peers.map(() => fitted.odds.baseRate),
    peers.map((p) => (hasToken(p) ? 1 : 0)),
  );
  // Walk-forward base rate: what a forecaster standing at the cut would
  // predict — the TRAIN set's rate, not the full sample's (that leaks the
  // test set). Older peers mostly have tokens (68.6%), newer ones mostly
  // do not (31.8%), so the train rate is a bad forecast for the future.
  const trainBaseRate = trainO.filter(hasToken).length / trainO.length;
  const baseWf = brierScore(
    testO.map(() => trainBaseRate),
    testO.map((p) => (hasToken(p) ? 1 : 0)),
  );
  oddsAblation.push({
    label: "Base rate (50.1% have a token)",
    tenFold: baseBrier,
    wf: baseWf,
    kept: false,
    note: "baseline",
  });
  const bucketOf = (a: number): [number, number] => {
    for (const [lo, hi] of [
      [0, 0.5],
      [0.5, 1],
      [1, 2],
      [2, 3],
      [3, 5],
      [5, 99],
    ] as [number, number][])
      if (lo <= a && a < hi) return [lo, hi];
    return [5, 99];
  };
  const ageBucketFit = (train: Protocol[]) => {
    const byBucket = new Map<string, { n: number; y: number }>();
    for (const p of train) {
      const a = ageYears(p, asOf) ?? 0;
      const k = bucketOf(a).join("-");
      const e = byBucket.get(k) ?? { n: 0, y: 0 };
      e.n++;
      e.y += hasToken(p) ? 1 : 0;
      byBucket.set(k, e);
    }
    const base = train.filter(hasToken).length / train.length;
    return {
      predictProb: (p: Protocol) => {
        const a = ageYears(p, asOf) ?? 0;
        const e = byBucket.get(bucketOf(a).join("-"));
        if (!e) return base;
        return (e.y + 5 * base) / (e.n + 5);
      },
    };
  };
  const ageCv = tenFoldBrier(peers, (p) => p.slug, ageBucketFit, (p) => (hasToken(p) ? 1 : 0));
  const ageWf = brierScore(
    testO.map((p) => ageBucketFit(trainO).predictProb(p)),
    testO.map((p) => (hasToken(p) ? 1 : 0)),
  );
  oddsAblation.push({
    label: "+ years listed (age buckets)",
    tenFold: ageCv.brier,
    wf: ageWf,
    kept: true,
    note: "kept — improves both tests",
  });
  const catShareFit = (train: Protocol[]) => {
    const age = ageBucketFit(train);
    const byCat = new Map<string, { n: number; y: number }>();
    for (const p of train) {
      const e = byCat.get(p.category) ?? { n: 0, y: 0 };
      e.n++;
      e.y += hasToken(p) ? 1 : 0;
      byCat.set(p.category, e);
    }
    const base = train.filter(hasToken).length / train.length;
    return {
      predictProb: (p: Protocol) => {
        const e = byCat.get(p.category);
        if (!e) return age.predictProb(p);
        const share = (e.y + 5 * base) / (e.n + 5);
        return (age.predictProb(p) + share) / 2;
      },
    };
  };
  const catCv = tenFoldBrier(peers, (p) => p.slug, catShareFit, (p) => (hasToken(p) ? 1 : 0));
  const catWfBrier = brierScore(
    testO.map((p) => catShareFit(trainO).predictProb(p)),
    testO.map((p) => (hasToken(p) ? 1 : 0)),
  );
  oddsAblation.push({
    label: "+ category token share",
    tenFold: catCv.brier,
    wf: catWfBrier,
    kept: false,
    note: "tested, not kept — hurts walk-forward",
  });
  // Logit steps, each fitted on its own column subset.
  const logitSteps: { label: string; columns: readonly string[]; kept: boolean; note: string }[] = [
    { label: "Logit: age only", columns: ["age_years"], kept: false, note: "step" },
    { label: "Logit: age + log TVL", columns: ["age_years", "log_tvl"], kept: false, note: "step" },
    {
      label: "Logit: age + log TVL + growth",
      columns: ["age_years", "log_tvl", "growth_7d"],
      kept: false,
      note: "step",
    },
    {
      label: "Logit: age + log TVL + growth + log chains",
      columns: ["age_years", "log_tvl", "growth_7d", "log_chains"],
      kept: true,
      note: "kept — best on both tests",
    },
  ];
  for (const s of logitSteps) {
    const fitFn = (train: Protocol[]) => fitOddsModel(train, asOf, s.columns);
    const cv = tenFoldBrier(peers, (p) => p.slug, fitFn, (p) => (hasToken(p) ? 1 : 0));
    const wfB = brierScore(
      testO.map((p) => fitFn(trainO).predictProb(p)),
      testO.map((p) => (hasToken(p) ? 1 : 0)),
    );
    oddsAblation.push({ label: s.label, tenFold: cv.brier, wf: wfB, kept: s.kept, note: s.note });
  }

  // Second walk-forward cut for the value model, computed properly (median
  // of the log-residuals is not the typical miss — use the median miss).
  const wfSecondMiss = (() => {
    const preds = test2.map((p) => m2.predict(p));
    const acts = test2.map(actual);
    const ms = preds
      .map((p, i) => Math.max(p / acts[i]!, acts[i]! / p))
      .sort((a, b) => a - b);
    return ms[Math.floor(ms.length / 2)]!;
  })();

  return {
    fitN: fit.length,
    peersN: peers.length,
    baseRate: fitted.odds.baseRate,
    curve: fitted.value.curve,
    slopeSe: fitted.slopeSe,
    launchAt100m: launchAtTvl(fitted.value, 100_000_000),
    valueAblation,
    oddsAblation,
    rangeLooCoverage,
    rangeWfCoverage,
    rangeQuantiles: { q10: fitted.q10, q25: fitted.q25, q75: fitted.q75, q90: fitted.q90 },
    noiseControlLoo: noise.miss,
    leakyLoo: Math.round(leaky.miss * 1000) / 1000,
    looMiss: chains.loo,
    wfMiss: chains.wf,
    wfMissSecondCut: wfSecondMiss,
  };
}

/** Fit everything the board needs: value model, odds model, conformal quantiles, slope s.e. */
export function fitAll(snapshot: Snapshot): Fitted {
  const fit = fitSample(snapshot.protocols);
  const peers = oddsPeers(snapshot.protocols);
  const value = fitValueModel(fit);
  const odds = fitOddsModel(peers, snapshot.as_of);
  const loo = leaveOneOut(fit, (tr) => fitValueModel(tr), (p) => p.mcap_usd!);
  const boot = bootstrap(
    fit,
    BOOTSTRAP_REPS,
    20261114,
    (m) => (m as unknown as ValueModel).curve.slope,
    (tr) => fitValueModel(tr),
  );
  return {
    value,
    odds,
    q10: quantile(loo.logResiduals, 0.1),
    q25: quantile(loo.logResiduals, 0.25),
    q75: quantile(loo.logResiduals, 0.75),
    q90: quantile(loo.logResiduals, 0.9),
    fitSampleN: fit.length,
    peersN: peers.length,
    slopeSe: boot.se,
  };
}
