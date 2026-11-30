// Held-out validation primitives for the token radar model.
//
// Every number the dashboard prints about the model's quality comes from
// here, computed at build time from the snapshot alone. The discipline
// (from the ml-evaluation skill) is: split before fit — a fold's training
// set never sees the held-out token; a term is kept only when it lowers the
// held-out miss in BOTH the leave-one-out test and the walk-forward test
// (fit on older-listed protocols, test on newer ones). A control term fed
// with random noise must fail both tests, or the harness is broken.
//
// Range coverage is reported honestly too: the walk-forward bands are refit
// from the train fold's own residuals (honestRangeCoverage) — scoring test
// residuals against bands fit on the full sample overstates coverage.
//
// All functions are pure and deterministic: no clock, no Math.random.
// Bootstrap resampling uses a seeded PRNG (mulberry32) so two runs of the
// program write byte-identical output.

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

export function quantile(sorted: number[], q: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[i]!;
}

/** Ordinary least squares for y ~ a + b*x. Returns slope, intercept, R^2, n. */
export function ols(xs: number[], ys: number[]): { slope: number; intercept: number; r2: number; n: number } {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i]! - my);
    ssTot += (ys[i]! - my) * (ys[i]! - my);
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = my - slope * mx;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const r = ys[i]! - (intercept + slope * xs[i]!);
    ssRes += r * r;
  }
  return { slope, intercept, r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot, n };
}

/** Multiplicative miss of one prediction: max(pred/actual, actual/pred), always >= 1. */
export function missOne(pred: number, actual: number): number {
  return Math.max(pred / actual, actual / pred);
}

/** Typical miss of a set of predictions: the median multiplicative miss. */
export function typicalMiss(preds: number[], actuals: number[]): number {
  return median(preds.map((p, i) => missOne(p, actuals[i]!)));
}

/**
 * Leave-one-out: for each sample, fit on the other n-1 and predict the held
 * one. Returns the typical miss and the log-residuals (for conformal ranges).
 */
export function leaveOneOut<T>(
  sample: T[],
  fit: (train: T[]) => { predict: (x: T) => number },
  actual: (x: T) => number,
): { miss: number; logResiduals: number[] } {
  const misses: number[] = [];
  const logResiduals: number[] = [];
  for (let i = 0; i < sample.length; i++) {
    const train = sample.filter((_, j) => j !== i);
    const model = fit(train);
    const p = sample[i]!;
    const pred = model.predict(p);
    const act = actual(p);
    misses.push(missOne(pred, act));
    logResiduals.push(Math.log(act) - Math.log(pred));
  }
  return { miss: median(misses), logResiduals: [...logResiduals].sort((a, b) => a - b) };
}

/**
 * Walk-forward: fit on the older half (by the date key), test on the newer
 * half. The test set is the future the model never saw.
 */
export function walkForward<T>(
  sample: T[],
  dateKey: (x: T) => string | null,
  fit: (train: T[]) => { predict: (x: T) => number },
  actual: (x: T) => number,
): { miss: number; logResiduals: number[]; trainN: number; testN: number; cut: string } {
  const dated = sample.filter((p) => dateKey(p) !== null).sort((a, b) => (dateKey(a)! < dateKey(b)! ? -1 : 1));
  const cut = dateKey(dated[Math.floor(dated.length / 2)]!)!;
  const train = dated.filter((p) => dateKey(p)! < cut);
  const test = dated.filter((p) => dateKey(p)! >= cut);
  const model = fit(train);
  const preds = test.map((p) => model.predict(p));
  const acts = test.map(actual);
  const logResiduals = test.map((p, i) => Math.log(acts[i]!) - Math.log(preds[i]!)).sort((a, b) => a - b);
  return { miss: typicalMiss(preds, acts), logResiduals, trainN: train.length, testN: test.length, cut };
}

/**
 * Honest walk-forward range coverage (radar-6). The conformal bands are
 * refit from the walk-forward TRAIN fold's own leave-one-out residuals,
 * then the test residuals are scored against those bands. Scoring test
 * residuals against bands fit on the full sample — which includes the test
 * tokens — overstates coverage, so this is the number the dashboard
 * reports, not the optimistic one.
 */
export function honestRangeCoverage<T>(
  sample: T[],
  dateKey: (x: T) => string | null,
  fit: (train: T[]) => { predict: (x: T) => number },
  actual: (x: T) => number,
): { p25p75: number; p10p90: number; trainN: number; testN: number } {
  const wf = walkForward(sample, dateKey, fit, actual);
  const train = sample.filter((p) => dateKey(p) !== null && dateKey(p)! < wf.cut);
  const loo = leaveOneOut(train, fit, actual);
  const q25 = quantile(loo.logResiduals, 0.25);
  const q75 = quantile(loo.logResiduals, 0.75);
  const q10 = quantile(loo.logResiduals, 0.1);
  const q90 = quantile(loo.logResiduals, 0.9);
  const inBand = (res: number[], lo: number, hi: number): number =>
    res.filter((r) => r >= lo && r <= hi).length / res.length;
  return {
    p25p75: inBand(wf.logResiduals, q25, q75),
    p10p90: inBand(wf.logResiduals, q10, q90),
    trainN: wf.trainN,
    testN: wf.testN,
  };
}

/** Seeded PRNG (mulberry32) — deterministic bootstrap resampling. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap refits: resample the training set with replacement `reps` times,
 * refit, and collect a scalar per refit (e.g. the slope). Returns the mean
 * and the standard error of the collected values.
 */
export function bootstrap<T>(
  sample: T[],
  reps: number,
  seed: number,
  collect: (model: { predict: (x: T) => number }, train: T[]) => number,
  fit: (train: T[]) => { predict: (x: T) => number },
): { mean: number; se: number; values: number[] } {
  const rng = mulberry32(seed);
  const values: number[] = [];
  for (let r = 0; r < reps; r++) {
    const train: T[] = [];
    for (let i = 0; i < sample.length; i++) train.push(sample[Math.floor(rng() * sample.length)]!);
    values.push(collect(fit(train), train));
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const se = Math.sqrt(values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, values.length - 1));
  return { mean, se, values };
}

/** Brier score for probabilistic predictions: mean((p - y)^2). Lower is better. */
export function brierScore(preds: number[], actuals: number[]): number {
  return preds.reduce((a, p, i) => a + (p - actuals[i]!) * (p - actuals[i]!), 0) / preds.length;
}

/**
 * Ten-fold cross-validation for a probabilistic model. Folds are assigned
 * deterministically by sorted key so the result is stable across runs.
 */
export function tenFoldBrier<T>(
  sample: T[],
  key: (x: T) => string,
  fit: (train: T[]) => { predictProb: (x: T) => number },
  actual: (x: T) => number,
): { brier: number; folds: number[] } {
  const sorted = [...sample].sort((a, b) => (key(a) < key(b) ? -1 : 1));
  const foldBriers: number[] = [];
  for (let f = 0; f < 10; f++) {
    const test = sorted.filter((_, i) => i % 10 === f);
    const train = sorted.filter((_, i) => i % 10 !== f);
    const model = fit(train);
    foldBriers.push(brierScore(test.map((p) => model.predictProb(p)), test.map(actual)));
  }
  return { brier: foldBriers.reduce((a, b) => a + b, 0) / foldBriers.length, folds: foldBriers };
}
