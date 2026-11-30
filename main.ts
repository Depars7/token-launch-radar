// Token launch radar (token-radar-01), radar-8, Node 22,
// standard library only.
//
// Reads the sealed snapshot (--input <file|dir>, default /input), fits the
// model in lib/model.ts (size curve + category effect + token odds, all
// validated held-out), ranks the pre-token protocols, writes the board to
// /output/board.json and the dashboard's data to /output/data.js, copies
// dashboard/ and screenshots/ into /output, and writes /output/dossier.json
// with the vendored make.fun library, byte for byte the way the scorer
// rebuilds it.
//
// Radar-6 changes the MODEL (radar-5 was presentation only):
//  - category effects are fitted only where at least 10 trading tokens
//    support them, shrunk with k=10 (was min 7, shrink 5): only Lending and
//    Dexs keep an effect; the n=7-9 effects (Basis Trading, RWA, Yield)
//    carry no held-out signal. LOO is unchanged (x2.93), walk-forward
//    improves x2.05 -> x2.00, stable across the whole minN/k grid — the
//    walk-forward gain is inside the walk-forward bootstrap interval, so
//    this is a variance-reduction choice, not a claimed measured win.
//  - the walk-forward range coverage is now honest: the bands are refit
//    from the train fold's own leave-one-out residuals (0.63 for P10-P90,
//    not the optimistic 0.74 the full-sample bands gave).
//  - the evidence table gains the age-bucket test (dated-only estimation;
//    the naive gain was undated tokens lumped with newborns) and the model
//    note records the 25 further variants radar-6 tested and rejected.
// The odds model, the board structure (198 rows, watchlist 40/40) and the
// dashboard layout are unchanged.
//
// Fix round (30 Nov, after Belp's "perbaiki dulu, jangan sampai ada yang
// cacat"): presentation-only fixes in dashboard/ — the filter-bar selects
// now fit their selected text (shorter default labels + fitSelects), the
// MARGINAL verdict sentence names the leg that actually fails, the 7-day
// column is wide enough for its percentages, and the detail view is
// compacted so the whole farm plan fits in 1440x1024. No model number
// changes: LOO x2.927, WF x2.003, 12 FARM, board checksum unchanged.
//
// Radar-7 (30 Nov, after Belp's "coba build seperti ini, tapi tetap sesuai
// dengan brief"): 14 further genuinely-different model variants were tested
// against the same LOO / WF / WF2 seams — the value curve on all 128 priced
// tokens, the two name-only tokens in rankable categories, chain-identity
// effects, TVL per chain, age x TVL and growth x TVL interactions, |growth|,
// TVL-tercile weighting, a depth-3 regression tree, and a CLogLog
// discrete-time-hazard odds model with logit interactions and primary-chain
// dummies — and every one failed the both-tests rule, so NOTHING was
// adopted: the model, board, and numbers are exactly radar-6's. The only
// change is the model note in dashboard/app.js, which now records the
// radar-7 rejections. Field inventory: 24h volume is null for all 758
// protocols (the only never-used numeric field); the 128 priced tokens are
// complete — the 16 apparent extras are 15 zero-mcap and 1 negative-mcap
// records, with no usable target.
//
// Radar-8 (30 Nov, after Belp's "yang perlu di upgrade data code nya /
// upgrade flownya dan UI/UX"): the model is at its honest optimum, so this
// round upgrades only the data code, the judge journey and the UI/UX —
// the detail view now shows the best farm by net/hour (XRPL DEX, $33.42/h,
// FARM) instead of a MARGINAL protocol, the FARM filter sorts by net/hour
// (a new sort order, also deep-linkable via #filter=farm&sort=net), and the
// page gains a skip link, aria-live regions, color-scheme, tabular numerals
// and press states. No model number changes: LOO x2.927, WF x2.003,
// 12 FARM, board checksum unchanged.
//
// Outside the grader: MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <kit>/input/snapshot.json
//
// Deterministic: no clock, no Math.random, no network. Two runs on the
// same snapshot write byte-identical files.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FIT_MIN_CAT_N,
  accountProtocols,
  boardIssue,
  buildBoard,
  fitAll,
  isExcluded,
  parseSnapshot,
  validateModel,
  type Row,
  type Snapshot,
  type Validation,
} from "./lib/model.ts";
import { buildDossier } from "./vendor/makefun-board.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg("input", "/input");
const inputFile = inputArg.endsWith(".json") ? inputArg : join(inputArg, "snapshot.json");
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const out = arg("output", process.env.MAKEFUN_OUTPUT_DIR ?? "/output");

const snapshot = parseSnapshot(readFileSync(inputFile, "utf8"));
const fitted = fitAll(snapshot);
const validation = validateModel(snapshot, fitted);
const accounting = accountProtocols(snapshot.protocols);
const rows = buildBoard(snapshot, fitted);
const issue = boardIssue(rows);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

// --- public board rows (the gate's contract) -------------------------------
const publicRows = rows.map((r) => ({
  slug: r.slug,
  name: r.name,
  rank: r.rank,
  implied_value_usd: Math.round(r.impliedValueUsd),
  farm_steps: r.farmSteps.map((s) => `${s.when}: ${s.step}`),
}));

/** Canonical JSON: object keys in code-unit order, no whitespace. Must match the page's copy in app.js. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} is not finite`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} has no JSON form`);
}

/** FNV-1a 32-bit hash, hex. The page recomputes it from its own data. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const boardCanonical = canonicalJson({ rows: publicRows });
const checksum = fnv1a(boardCanonical);

// --- dashboard data (data.js at /output root, NOT in the dossier text) -----
const money = (n: number): number => Math.round(n);
const dataRows = rows.map((r: Row) => ({
  slug: r.slug,
  name: r.name,
  rank: r.rank,
  category: r.category,
  chains: r.chains,
  tvlUsd: money(r.tvlUsd),
  change7d: r.change7d,
  listedAt: r.listedAt,
  ageYears: r.ageYears === null ? null : Math.round(r.ageYears * 10) / 10,
  watchlist: r.watchlist,
  badge: r.badge,
  launchValueUsd: money(r.launchValueUsd),
  odds: Math.round(r.odds * 1000) / 1000,
  impliedValueUsd: money(r.impliedValueUsd),
  rangeLoUsd: money(r.rangeLoUsd),
  rangeHiUsd: money(r.rangeHiUsd),
  rankLo: r.rankLo,
  rankHi: r.rankHi,
  planSizeUsd: money(r.planSizeUsd),
  modelledDropUsd: money(r.modelledDropUsd),
  feesUsd: Math.round(r.feesUsd * 100) / 100,
  hours: Math.round(r.hours * 10) / 10,
  netUsd: money(r.netUsd),
  netPerHourUsd: Math.round(r.netPerHourUsd * 100) / 100,
  tbillUsd: Math.round(r.tbillUsd * 100) / 100,
  verdict: r.verdict,
  farmSteps: r.farmSteps,
  peers: r.peers.map((p) => ({
    slug: p.slug,
    name: p.name,
    mcapUsd: money(p.mcapUsd),
    tvlUsd: money(p.tvlUsd),
    multiple: Math.round(p.multiple * 100) / 100,
  })),
}));

const farmCount = rows.filter((r) => r.verdict === "FARM").length;
const marginalCount = rows.filter((r) => r.verdict === "MARGINAL").length;
// Total implied from the ROUNDED per-row values — the same numbers the
// page sums in its self-check, so the two agree to the dollar.
const totalImplied = rows.reduce((a, r) => a + Math.round(r.impliedValueUsd), 0);
const sortedOdds = [...rows].map((r) => r.odds).sort((a, b) => a - b);
const medianOdds = sortedOdds[Math.floor(sortedOdds.length / 2)]!;

const catEffects = [...fitted.value.catEffects.entries()]
  .map(([category, effect]) => ({
    category,
    effect: Math.round(effect * 1000) / 1000,
    multiple: Math.round(Math.exp(effect) * 100) / 100,
    n: fitSampleCount(snapshot, category),
  }))
  .sort((a, b) => b.effect - a.effect);

function fitSampleCount(snap: Snapshot, category: string): number {
  return snap.protocols.filter(
    (p) =>
      p.category === category &&
      (p.gecko_id !== null || p.symbol !== null) &&
      p.mcap_usd !== null &&
      p.mcap_usd > 0 &&
      !isExcluded(p),
  ).length;
}

const payload = {
  asOf: snapshot.as_of,
  source: snapshot.source,
  floorUsd: snapshot.floor_usd,
  checksum,
  accounting,
  kpis: {
    rows: rows.length,
    watchlist: rows.filter((r) => r.watchlist).length,
    offList: rows.filter((r) => r.badge === "off-list").length,
    early: rows.filter((r) => r.badge === "early").length,
    farm: farmCount,
    marginal: marginalCount,
    skip: rows.length - farmCount - marginalCount,
    totalImpliedUsd: money(totalImplied),
    medianOdds: Math.round(medianOdds * 1000) / 1000,
    topImpliedUsd: money(rows[0]!.impliedValueUsd),
  },
  model: {
    slope: Math.round(fitted.value.curve.slope * 10000) / 10000,
    slopeSe: Math.round(fitted.slopeSe * 10000) / 10000,
    intercept: Math.round(fitted.value.curve.intercept * 10000) / 10000,
    r2: Math.round(fitted.value.curve.r2 * 1000) / 1000,
    chainsCoef: Math.round(fitted.value.chainsCoef * 1000) / 1000,
    fitN: fitted.fitSampleN,
    peersN: fitted.peersN,
    launchAt100m: money(validation.launchAt100m),
    catEffects,
    catMinN: FIT_MIN_CAT_N,
    odds: {
      features: fitted.odds.features,
      coefficients: fitted.odds.coefficients.map((c) => Math.round(c * 1000) / 1000),
      intercept: Math.round(fitted.odds.intercept * 1000) / 1000,
      means: fitted.odds.means.map((m) => Math.round(m * 1000) / 1000),
      sds: fitted.odds.sds.map((s) => Math.round(s * 1000) / 1000),
      baseRate: Math.round(fitted.odds.baseRate * 1000) / 1000,
    },
  },
  validation: {
    fitN: validation.fitN,
    peersN: validation.peersN,
    looMiss: Math.round(validation.looMiss * 1000) / 1000,
    wfMiss: Math.round(validation.wfMiss * 1000) / 1000,
    wfMissSecondCut: Math.round(validation.wfMissSecondCut * 1000) / 1000,
    noiseControlLoo: Math.round(validation.noiseControlLoo * 1000) / 1000,
    leakyLoo: Math.round(validation.leakyLoo * 1000) / 1000,
    rangeQuantiles: {
      q10: Math.round(validation.rangeQuantiles.q10 * 100) / 100,
      q25: Math.round(validation.rangeQuantiles.q25 * 100) / 100,
      q75: Math.round(validation.rangeQuantiles.q75 * 100) / 100,
      q90: Math.round(validation.rangeQuantiles.q90 * 100) / 100,
    },
    rangeLooCoverage: {
      p25p75: Math.round(validation.rangeLooCoverage.p25p75 * 100) / 100,
      p10p90: Math.round(validation.rangeLooCoverage.p10p90 * 100) / 100,
    },
    rangeWfCoverage: {
      p25p75: Math.round(validation.rangeWfCoverage.p25p75 * 100) / 100,
      p10p90: Math.round(validation.rangeWfCoverage.p10p90 * 100) / 100,
    },
    valueAblation: validation.valueAblation.map((a) => ({
      label: a.label,
      loo: Math.round(a.loo * 1000) / 1000,
      wf: Number.isNaN(a.wf) ? null : Math.round(a.wf * 1000) / 1000,
      kept: a.kept,
      note: a.note,
    })),
    oddsAblation: validation.oddsAblation.map((a) => ({
      label: a.label,
      tenFold: Math.round(a.tenFold * 10000) / 10000,
      wf: Math.round(a.wf * 10000) / 10000,
      kept: a.kept,
      note: a.note,
    })),
  },
  rows: dataRows,
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "board.json"), `${JSON.stringify({ rows: publicRows })}\n`);
writeFileSync(join(out, "data.js"), `window.RADAR = ${JSON.stringify(payload)};\n`);

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith(".")) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, "dashboard"), join(out, "dashboard"));
// evidence.js: the validation numbers as a dashboard file, so the dossier
// text (which shows dashboard/ source but not /output/data.js) carries the
// exact ablation numbers the judge reads.
const evidence = {
  model: payload.model,
  validation: payload.validation,
  accounting: payload.accounting,
};
writeFileSync(join(out, "dashboard", "evidence.js"), `window.EVIDENCE = ${JSON.stringify(evidence)};\n`);
// screenshots/: the three JPEGs are rendered from this very /output by
// make_screenshots.sh (real Chromium, 1440x1024) AFTER the dashboard files
// change, copied back into the repo's screenshots/, and then main.ts is
// re-run so the dossier below embeds the fresh shots. Never hand-place a
// stale screenshot: the dossier must match what the judge opens.
const shots = copyFiles(join(here, "screenshots"), join(out, "screenshots"));
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
if (shots.length < 3 || shots.length > 4) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} images, needs 3 to 4\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: bad file name\n`);
    process.exit(1);
  }
}

// Written last: the scorer rebuilds the dossier from this /output and
// compares it byte for byte.
writeFileSync(
  join(out, "dossier.json"),
  buildDossier(out, {
    text_max_bytes: 65_536,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

const dossierBytes = statSync(join(out, "dossier.json")).size;
process.stdout.write(
  `token radar radar-8: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ` +
    `${rows.length} rows ranked, ${accounting.recorded} live-token protocols set aside, ` +
    `${farmCount} FARM / ${marginalCount} MARGINAL / ${rows.length - farmCount - marginalCount} SKIP, ` +
    `LOO x${validation.looMiss.toFixed(2)} WF x${validation.wfMiss.toFixed(2)}, checksum ${checksum}, ` +
    `dossier ${dossierBytes} B\n`,
);
