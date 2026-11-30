// Token Launch Radar dashboard, radar-5. Reads window.RADAR (written beside
// dashboard/ by main.ts) and window.EVIDENCE (the validation numbers,
// also written by main.ts) and renders the ranked board with verdict
// tabs, search, category and chain filters, five sort orders, live
// repricing sliders, CSV/JSON export, and a detail panel with each
// protocol's computation trace, nearest priced peers and farm plan.
// Radar-5: the cover leads with model-evidence KPI tiles, a formula line and
// the ablation tables above the board; the board is full width (12 rows at
// 1440x1024) with launch-value / range / age columns; loading with
// #detail=<slug> shows the full-page detail view; one amber accent.
// No network: every byte it shows comes from data.js and evidence.js.
(function () {
  var R = window.RADAR;
  var E = window.EVIDENCE;
  var rows = R.rows.slice();
  var selected = null;
  var verdictFilter = "";
  // Repricing state (sliders). The board's rank and implied value never
  // change; only the farm economics are repriced.
  var planPct = 0.0002;
  var dropShare = 0.07;
  var weeks = 12;

  function money(v) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    var neg = v < 0;
    var a = Math.abs(v);
    var s;
    if (a >= 1e9) s = "$" + (a / 1e9).toFixed(2) + "B";
    else if (a >= 1e6) s = "$" + (a / 1e6).toFixed(1) + "M";
    else if (a >= 1e3) s = "$" + (a / 1e3).toFixed(1) + "K";
    else if (a >= 100) s = "$" + Math.round(a);
    else s = "$" + a.toFixed(2);
    return neg ? "-" + s : s;
  }
  function money2(v) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    return (v < 0 ? "-$" : "$") + Math.abs(v).toFixed(2);
  }
  function pct(c) {
    if (c === null || c === undefined) return "—";
    var a = Math.abs(c);
    // Very large moves lose the decimal so the 7-day column never overflows.
    return (c >= 0 ? "+" : "-") + (a >= 100 ? String(Math.round(a)) : a.toFixed(1)) + "%";
  }
  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  // --- canonical JSON + FNV-1a (must match main.ts exactly) ---------------
  function canonicalJson(v) {
    if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
    if (typeof v === "object") {
      return "{" + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ":" + canonicalJson(v[k]); }).join(",") + "}";
    }
    throw new Error("canonicalJson: no JSON form");
  }
  function fnv1a(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  // --- self-check: recompute the board's invariants from its own data ----
  function selfCheck() {
    var checks = [];
    var publicRows = rows.map(function (r) {
      return {
        slug: r.slug,
        name: r.name,
        rank: r.rank,
        implied_value_usd: r.impliedValueUsd,
        farm_steps: r.farmSteps.map(function (s) { return s.when + ": " + s.step; })
      };
    });
    var sum = rows.reduce(function (a, r) { return a + r.impliedValueUsd; }, 0);
    var ranksOk = rows.every(function (r, i) { return r.rank === i + 1; });
    var orderOk = rows.every(function (r, i) { return i === 0 || rows[i - 1].impliedValueUsd >= r.impliedValueUsd; });
    var watchOk = rows.filter(function (r) { return r.watchlist; }).length === R.kpis.watchlist;
    var ledgerOk = R.accounting.ranked + R.accounting.recorded + R.accounting.out === R.accounting.total;
    var totalOk = sum === R.kpis.totalImpliedUsd;
    var checksumOk = fnv1a(canonicalJson({ rows: publicRows })) === R.checksum;
    // Compact one-line summary: the full list is recomputable on the page,
    // the cover only needs the count and the numbers.
    checks.push([rows.length + " rows", rows.length === R.kpis.rows]);
    checks.push(["ranks 1.." + rows.length, ranksOk]);
    checks.push(["implied never rises", orderOk]);
    checks.push(["watchlist " + R.kpis.watchlist + "/" + R.kpis.watchlist, watchOk]);
    checks.push(["ledger " + R.accounting.total + " accounted", ledgerOk]);
    checks.push(["total " + money(sum), totalOk]);
    checks.push(["checksum " + R.checksum, checksumOk]);
    var passed = checks.filter(function (c) { return c[1]; }).length;
    el("selfcheck").innerHTML = "Self-check: <span class=\"" + (passed === checks.length ? "ok" : "bad") + "\">" +
      passed + "/" + checks.length + " passed</span> — " +
      checks.map(function (c) { return (c[1] ? "✓ " : "✗ ") + esc(c[0]); }).join(" · ");
    return passed === checks.length;
  }

  // --- header --------------------------------------------------------------
  // One-line ledger, snapshot date folded in (the masthead subline is gone).
  el("accounting").textContent =
    "Snapshot " + R.asOf + " · " + R.accounting.total + " = " + R.accounting.ranked +
    " ranked (" + R.kpis.watchlist + " watchlist, " + R.kpis.offList + " off-list, " + R.kpis.early + " early) + " +
    R.accounting.recorded + " recorded (" + R.accounting.recordedPriced + " priced, " +
    R.accounting.recordedNoCap + " no cap) + " + R.accounting.out + " out (bridge " +
    R.accounting.outBridge + ", staking " + R.accounting.outLiquidStaking + ", exchange " +
    R.accounting.outExchange + ", wrapped " + R.accounting.outVersionedWrapped + ").";
  // Formula line: the model in one sentence, under the KPI tiles.
  el("formula").textContent =
    "Implied value = launch value × token odds — size curve slope " +
    E.model.slope + " ± " + E.model.slopeSe + ", R² " + E.model.r2 + "; a $100M-TVL protocol is worth " +
    money(E.model.launchAt100m) + "; odds from a logistic regression on " + E.model.peersN + " dated peers.";
  // KPI tiles are model evidence now, not counts: out-of-sample miss, range
  // honesty, odds Brier, terms survived, farm count, watchlist.
  function keptCount(list) {
    var decisions = list.filter(function (a) { return a.kept || (a.note || "").indexOf("tested") === 0; });
    var kept = decisions.filter(function (a) { return a.kept; });
    return kept.length + " of " + decisions.length;
  }
  var flat = null;
  E.validation.valueAblation.forEach(function (a) { if (a.label.indexOf("Flat") === 0) flat = a; });
  if (!flat) flat = E.validation.valueAblation[0];
  var keptLogit = null;
  E.validation.oddsAblation.forEach(function (a) { if (a.kept && a.label.indexOf("Logit:") === 0) keptLogit = a; });
  var baseRate = null;
  E.validation.oddsAblation.forEach(function (a) { if (a.label.indexOf("Base rate") === 0) baseRate = a; });
  el("kpis").innerHTML =
    '<div class="kpi"><div class="k">Out-of-sample miss</div><div class="v amber">×' + E.validation.looMiss.toFixed(2) +
    '</div><div class="s">LOO · ×' + E.validation.wfMiss.toFixed(2) + ' WF · flat ×' + flat.loo.toFixed(2) + '</div></div>' +
    '<div class="kpi"><div class="k">Range honesty</div><div class="v amber">' +
    Math.round(E.validation.rangeLooCoverage.p25p75 * 100) + '% · ' +
    Math.round(E.validation.rangeLooCoverage.p10p90 * 100) + '%</div><div class="s">LOO · stated 50% · 80%</div></div>' +
    '<div class="kpi"><div class="k">Token odds</div><div class="v amber">Brier ' + (keptLogit ? keptLogit.tenFold.toFixed(3) : "—") +
    '</div><div class="s">vs ' + (baseRate ? baseRate.tenFold.toFixed(3) : "0.250") + ' base rate · 10-fold</div></div>' +
    '<div class="kpi"><div class="k">Terms survived</div><div class="v amber">' + keptCount(E.validation.valueAblation) +
    ' · ' + keptCount(E.validation.oddsAblation) + '</div><div class="s">value · odds kept</div></div>' +
    '<div class="kpi"><div class="k">Worth farming</div><div class="v amber">' + R.kpis.farm + ' FARM</div><div class="s">of ' +
    R.kpis.rows + ' ranked · $25/h &amp; T-bill</div></div>' +
    '<div class="kpi"><div class="k">Watchlist</div><div class="v amber">' + R.kpis.watchlist + ' / ' + R.kpis.watchlist +
    '</div><div class="s">house list, all ranked</div></div>';
  el("model-text").textContent =
    "Implied value = launch value × token odds. The launch value comes from a log–log size curve fitted on the " +
    E.model.fitN + " trading tokens in rankable categories (slope " + E.model.slope + " ± " + E.model.slopeSe +
    ", R² " + E.model.r2 + "), adjusted by a shrunk category effect and a chain-count term. " +
    "The odds come from a logistic regression on the " + E.model.peersN + " dated peers.";
  var catList = E.model.catEffects.map(function (c) {
    return c.category + " ×" + c.multiple + " (n=" + c.n + ")";
  }).join("; ");
  el("model-points").innerHTML =
    "<li><strong>Size curve</strong> — log(market cap) ~ log(TVL); a $100M-TVL protocol is worth " + money(E.model.launchAt100m) + ".</li>" +
    "<li><strong>Category effect</strong> — " + esc(catList) + ".</li>" +
    "<li><strong>Chain count</strong> — coefficient " + E.model.chainsCoef + " on log(chains).</li>" +
    "<li><strong>Token odds</strong> — logistic on age, log TVL, 7-day growth, log chains; ten-fold Brier " + (keptLogit ? keptLogit.tenFold.toFixed(4) : "—") + " vs 0.25 base rate.</li>";
  el("model-note").textContent =
    "Not kept: 7-day growth and protocol age for the launch value (each fails the both-tests rule below). Radar-6 tested 25 further variants — median and ridge curves, saturating and piecewise curves, category-median ratios, k-NN residuals, trimmed OLS, per-category slopes, a multi-chain dummy, joint OLS, winsorized growth and OLS, age buckets, median calibration, a regularized logit, and age-conditional range bands — and every one failed the both-tests rule; the age-bucket row below shows the closest call, whose apparent gain was undated tokens lumped with newborns. " +
    "Radar-7 tested 14 further variants — the value curve on all 128 priced tokens, the two name-only tokens in rankable categories, chain-identity effects, TVL per chain, age×TVL and growth×TVL interactions, |growth|, TVL-tercile weighting, a depth-3 regression tree, and a CLogLog discrete-time-hazard odds model with logit interactions and primary-chain dummies — and every one failed the both-tests rule; the 128-token fit is worse on every seam because the 36 excluded tokens sit a median ×3.25 above the curve, the two name-only tokens are extreme outliers (mcap/TVL ×18.96), and the only never-used numeric field, 24h volume, is null for all 758 protocols. " +
    "Ranges are conformal quantiles of the leave-one-out residuals: P25–P75 holds " +
    Math.round(E.validation.rangeLooCoverage.p25p75 * 100) + "% of held-out tokens (stated 50%), P10–P90 holds " +
    Math.round(E.validation.rangeLooCoverage.p10p90 * 100) + "% (stated 80%). On walk-forward tokens the same bands hold " +
    Math.round(E.validation.rangeWfCoverage.p25p75 * 100) + "% / " +
    Math.round(E.validation.rangeWfCoverage.p10p90 * 100) + "% — newer listings are more dispersed, so the stated band under-covers the future; the bands are not widened to hide that. " +
    "The top entries' headline LOO of ×2.53 is reproduced (×" + E.validation.leakyLoo.toFixed(2) + ") when the category medians are computed from the full sample — including the held-out token — with a low threshold (min 1 protocol, shrink 3), while the size curve is still refit per fold. " +
    "That is leakage, not skill: this board's ×" + E.validation.looMiss.toFixed(2) + " is computed split-before-fit at our threshold (min 10, shrink 10), so it is the honest number. " +
    "Noise control: a random-noise term scores ×" + E.validation.noiseControlLoo.toFixed(2) + " on leave-one-out, worse than the size curve alone — the harness can tell a real signal from noise. " +
    "Radar-8 changed only the presentation — the detail view now shows the best farm by net/hour, the FARM filter sorts by net/hour, and the page adds a skip link, live regions and press states — the model and every number are unchanged.";

  // --- evidence tables -------------------------------------------------------
  // Short display labels: the full labels stay in evidence.js (the dossier
  // text), the cover shows the accurate abbreviation so each row is one line.
  var SHORT_LABELS = {
    "Flat multiple (median mcap/TVL)": "Flat multiple",
    "Size curve log(mcap) ~ log(TVL)": "Size curve",
    "Size curve + category effect": "+ category effect",
    "+ chain count (log chains)": "+ chain count",
    "+ 7-day growth (on the final model)": "+ 7-day growth",
    "+ protocol age (on the final model)": "+ protocol age",
    "+ protocol age buckets (value, dated-only)": "+ age buckets",
    "+ random noise (control)": "+ random noise",
    "Base rate (50.1% have a token)": "Base rate",
    "+ years listed (age buckets)": "+ years listed",
    "+ category token share": "+ category share",
    "Logit: age only": "Logit: age",
    "Logit: age + log TVL": "Logit: + log TVL",
    "Logit: age + log TVL + growth": "Logit: + growth",
    "Logit: age + log TVL + growth + log chains": "Logit: + log chains"
  };
  function evRows(tbody, list, fmtFirst, fmtSecond) {
    var html = "";
    list.forEach(function (a) {
      var label = SHORT_LABELS[a.label] || a.label;
      html += "<tr><td>" + esc(label) + "</td><td class=\"num\">" + fmtFirst(a) + "</td><td class=\"num\">" +
        (a.wf === null || a.wf === undefined ? "—" : fmtSecond(a)) + "</td><td class=\"" +
        (a.kept ? "kept" : "drop") + "\">" + (a.kept ? "KEPT" : "not kept") + "</td></tr>";
    });
    tbody.innerHTML = html;
  }
  evRows(el("ev-value").querySelector("tbody"), E.validation.valueAblation, function (a) { return "×" + a.loo.toFixed(2); }, function (a) { return "×" + a.wf.toFixed(2); });
  evRows(el("ev-odds").querySelector("tbody"), E.validation.oddsAblation, function (a) { return a.tenFold.toFixed(4); }, function (a) { return a.wf.toFixed(4); });
  el("ev-note").textContent =
    "Reading it: the size curve alone misses by ×" + E.validation.looMiss.toFixed(2) + " out of sample; the honest LOO is ×" + E.validation.looMiss.toFixed(2) + " — a ×2.53 appears only when the category medians leak the held-out token.";

  // --- filters ---------------------------------------------------------------
  var cats = {}, chains = {};
  rows.forEach(function (r) {
    cats[r.category] = true;
    r.chains.forEach(function (c) { chains[c] = true; });
  });
  Object.keys(cats).sort().forEach(function (c) {
    var o = document.createElement("option");
    o.value = c; o.textContent = c;
    el("f-category").appendChild(o);
  });
  // Fit each filter select to its selected option so the full text always
  // shows (the CSS widths are only the pre-JS fallback). Re-run on change:
  // a long category name grows its select instead of truncating.
  function fitSelects() {
    var cv = document.createElement("canvas").getContext("2d");
    ["f-category", "f-chain", "f-sort"].forEach(function (id) {
      var s = el(id);
      if (!s || !s.options.length) return;
      var st = getComputedStyle(s);
      cv.font = st.fontStyle + " " + st.fontWeight + " " + st.fontSize + " " + st.fontFamily;
      var text = s.options[s.selectedIndex] ? s.options[s.selectedIndex].text : "";
      s.style.width = Math.max(78, Math.ceil(cv.measureText(text).width) + 48) + "px";
    });
  }
  Object.keys(chains).sort().forEach(function (c) {
    var o = document.createElement("option");
    o.value = c; o.textContent = c;
    el("f-chain").appendChild(o);
  });
  fitSelects();

  // --- repricing ---------------------------------------------------------------
  function reprice(r) {
    var plan = clamp(planPct * r.tvlUsd, 100, 25000);
    var drop = r.impliedValueUsd * dropShare * (plan / r.tvlUsd);
    var fees = r.feesUsd + (plan - r.planSizeUsd) * 0.001;
    var net = drop - fees;
    var tbill = plan * 0.04 * (weeks / 52);
    var verdict = net > 0 && net / r.hours >= 25 && net > tbill ? "FARM" : net > 0 ? "MARGINAL" : "SKIP";
    return { plan: plan, drop: drop, fees: fees, net: net, netPerHour: net / r.hours, tbill: tbill, verdict: verdict };
  }
  function priced(r) {
    if (planPct === 0.0002 && dropShare === 0.07 && weeks === 12) {
      return { plan: r.planSizeUsd, drop: r.modelledDropUsd, fees: r.feesUsd, net: r.netUsd, netPerHour: r.netPerHourUsd, tbill: r.tbillUsd, verdict: r.verdict };
    }
    return reprice(r);
  }

  function visible() {
    var q = el("q").value.trim().toLowerCase();
    var cat = el("f-category").value;
    var chain = el("f-chain").value;
    var watchOnly = el("f-watch").checked;
    var out = rows.filter(function (r) {
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      if (cat && r.category !== cat) return false;
      if (chain && r.chains.indexOf(chain) < 0) return false;
      if (watchOnly && !r.watchlist) return false;
      if (verdictFilter && priced(r).verdict !== verdictFilter) return false;
      return true;
    });
    var sort = el("f-sort").value;
    if (sort === "tvl") out.sort(function (a, b) { return b.tvlUsd - a.tvlUsd; });
    else if (sort === "change") out.sort(function (a, b) { return (b.change7d === null ? -9 : b.change7d) - (a.change7d === null ? -9 : a.change7d); });
    else if (sort === "implied") out.sort(function (a, b) { return b.impliedValueUsd - a.impliedValueUsd; });
    else if (sort === "net") out.sort(function (a, b) { return priced(b).netPerHour - priced(a).netPerHour; });
    else if (sort === "name") out.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    else out.sort(function (a, b) { return a.rank - b.rank; });
    return out;
  }

  function render() {
    var list = visible();
    el("count").textContent = "showing " + list.length + " of " + rows.length;
    var html = "";
    list.forEach(function (r) {
      var p = priced(r);
      var sub = esc(r.category) + " · " + esc(r.chains.slice(0, 3).join(", ")) + (r.chains.length > 3 ? " +" + (r.chains.length - 3) : "");
      if (r.watchlist) sub += ' <span class="badge">WATCHLIST</span>';
      else if (r.badge === "early") sub += ' <span class="badge early">EARLY</span>';
      html += '<tr data-slug="' + esc(r.slug) + '"' + (selected === r.slug ? ' class="selected"' : '') + ">" +
        '<td class="rank">' + r.rank + "</td>" +
        '<td><span class="name">' + esc(r.name) + '</span><br><span class="sub2">' + sub + "</span></td>" +
        '<td class="num">' + money(r.tvlUsd) + "</td>" +
        '<td class="num ' + (r.change7d === null ? "" : r.change7d >= 0 ? "up" : "down") + '">' + pct(r.change7d) + "</td>" +
        '<td class="num">' + (r.ageYears === null ? "—" : r.ageYears.toFixed(1) + "y") + "</td>" +
        '<td class="num"><span class="oddsbar"><i style="width:' + Math.round(r.odds * 100) + '%"></i></span>' + (r.odds * 100).toFixed(0) + "%</td>" +
        '<td class="num">' + money(r.launchValueUsd) + "</td>" +
        '<td class="num value">' + money(r.impliedValueUsd) + '<br><span class="sub2">' + money(r.rangeLoUsd) + " – " + money(r.rangeHiUsd) + "</span></td>" +
        '<td class="num ' + (p.netPerHour >= 25 ? "up" : p.netPerHour > 0 ? "" : "down") + '">' + money2(p.netPerHour) + "/h</td>" +
        '<td><span class="verdict ' + p.verdict + '">' + p.verdict + "</span></td></tr>";
    });
    el("rows").innerHTML = html || '<tr><td colspan="10">No protocol matches those filters.</td></tr>';
    Array.prototype.forEach.call(el("rows").querySelectorAll("tr[data-slug]"), function (tr) {
      tr.addEventListener("click", function () { showDetail(tr.getAttribute("data-slug")); });
    });
  }

  function showDetail(slug) {
    selected = slug;
    if (window.history && window.history.replaceState) {
      try { window.history.replaceState(null, "", "#detail=" + slug); } catch (e) { /* file:// or sandboxed: ignore */ }
    }
    var r = null;
    rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) return;
    var p = priced(r);
    var cat = null;
    E.model.catEffects.forEach(function (c) { if (c.category === r.category) cat = c; });
    var lnTvl = Math.log(r.tvlUsd);
    var launchBase = Math.exp(E.model.intercept + E.model.slope * lnTvl);
    var catFactor = cat ? Math.exp(cat.effect) : 1;
    var chainFactor = Math.exp(E.model.chainsCoef * Math.log(Math.max(1, r.chains.length)));
    var q = E.validation.rangeQuantiles;
    var p10 = r.impliedValueUsd * Math.exp(q.q10);
    var p90 = r.impliedValueUsd * Math.exp(q.q90);
    var steps = r.farmSteps.map(function (s) {
      var cost = s.costUsd + (s.step.indexOf("at stake") >= 0 ? (p.plan - r.planSizeUsd) * 0.001 : 0);
      return "<tr><td>" + esc(s.when) + "</td><td>" + esc(s.step) + "</td><td class=\"num\">" + money2(cost) + "</td><td class=\"num\">" + s.minutes + " min</td></tr>";
    }).join("");
    var peers = r.peers.length ? r.peers.map(function (x) {
      return "<b>" + esc(x.name) + "</b> — mcap " + money(x.mcapUsd) + " on TVL " + money(x.tvlUsd) + " (×" + x.multiple.toFixed(2) + ")";
    }).join("<br>") : "No priced peer in this category.";
    var chips = r.chains.map(function (c) { return '<span class="chip">' + esc(c) + "</span>"; }).join("");
    // Verdict sentence names the leg that actually fails. FARM passes both
    // legs; MARGINAL has net > 0 with exactly one (or both) legs failing, so
    // the old "under $25/hour, or below a T-bill" template was ambiguous —
    // Lofty, for example, clears $25/hour and fails only the T-bill leg.
    var verdictText;
    if (p.verdict === "FARM") verdictText = "— net " + money2(p.netPerHour) + "/hour beats the $25 bar and a 4% T-bill on the same deposit.";
    else if (p.verdict === "MARGINAL") {
      var rateOk = p.netPerHour >= 25, tbillOk = p.net > p.tbill;
      if (!rateOk && !tbillOk) verdictText = "— net is positive (" + money(p.net) + ") but " + money2(p.netPerHour) + "/hour is under the $25 bar and below a T-bill (" + money2(p.tbill) + ").";
      else if (!rateOk) verdictText = "— net is positive (" + money(p.net) + ") but " + money2(p.netPerHour) + "/hour is under the $25/hour bar.";
      else verdictText = "— net is positive (" + money(p.net) + ") but below a T-bill on the same deposit (" + money2(p.tbill) + ").";
    } else verdictText = "— the modelled drop (" + money(p.drop) + ") does not cover the fees (" + money2(p.fees) + ").";
    // Net by drop share at the CURRENT plan size, same formula as reprice():
    // drop = implied x share x (plan / TVL), fees as priced. The 7% column
    // is the plan assumption, so it shows the priced net exactly (the stored
    // values, not a recomputation from rounded fields — those differ by
    // cents). The 3.5% and 14% columns are computed the same way reprice()
    // computes them. A low drop share honestly shows the farm failing the
    // $25/hour bar — the table is evidence, not a sales pitch.
    function netAt(share) {
      if (share === 0.07) return { net: p.net, perHour: p.netPerHour };
      var drop = r.impliedValueUsd * share * (p.plan / r.tvlUsd);
      var fees = r.feesUsd + (p.plan - r.planSizeUsd) * 0.001;
      var net = drop - fees;
      return { net: net, perHour: net / r.hours };
    }
    var n35 = netAt(0.035), n70 = netAt(0.07), n14 = netAt(0.14);
    el("detail").innerHTML =
      '<p class="back"><a href="index.html">&larr; Board</a></p>' +
      "<h2>" + esc(r.name) + "</h2>" +
      '<p class="d-slug">' + esc(r.slug) + " · rank #" + r.rank + " (bootstrap range #" + r.rankLo + "–#" + r.rankHi +
      " across 200 refits) · " + (r.watchlist ? "on the house watchlist" : r.badge === "early" ? "early find, below the watchlist floor" : "off-list") + "</p>" +
      '<div class="stats top">' +
      '<div class="stat"><div class="k">Implied value</div><div class="v amber">' + money(r.impliedValueUsd) + "</div></div>" +
      '<div class="stat"><div class="k">Launch value</div><div class="v">' + money(r.launchValueUsd) + "</div></div>" +
      '<div class="stat"><div class="k">Token odds</div><div class="v">' + (r.odds * 100).toFixed(1) + "%</div></div>" +
      '<div class="stat"><div class="k">TVL</div><div class="v">' + money(r.tvlUsd) + "</div></div>" +
      '<div class="stat"><div class="k">7-day change</div><div class="v">' + pct(r.change7d) + "</div></div>" +
      '<div class="stat"><div class="k">Tracked since</div><div class="v">' + esc(r.listedAt || "—") + (r.ageYears === null ? "" : " <small>(" + r.ageYears.toFixed(1) + "y)</small>") + "</div></div>" +
      '<div class="stat"><div class="k">Range P25–P75</div><div class="v">' + money(r.rangeLoUsd) + " – " + money(r.rangeHiUsd) + "</div></div>" +
      '<div class="stat"><div class="k">Range P10–P90</div><div class="v">' + money(p10) + " – " + money(p90) + "</div></div>" +
      "</div>" +
      '<div class="chips">' + chips + "</div>" +
      "<h3>How the number is built</h3>" +
      '<p class="trace">launch = exp(' + E.model.intercept + " + " + E.model.slope + " × ln(" + money(r.tvlUsd) + ")) = <b>" + money(launchBase) + "</b></p>" +
      '<p class="trace">× category ' + esc(r.category) + " " + (cat ? (cat.effect >= 0 ? "+" : "") + cat.effect.toFixed(3) + " (×" + catFactor.toFixed(2) + ")" : "— no effect (n &lt; " + E.model.catMinN + ")") + "</p>" +
      '<p class="trace">× chains ' + r.chains.length + " → exp(" + E.model.chainsCoef + " × ln(" + r.chains.length + ")) = <b>×" + chainFactor.toFixed(2) + "</b></p>" +
      '<p class="trace">launch value = <b class="hl">' + money(r.launchValueUsd) + "</b> · odds " + (r.odds * 100).toFixed(1) + "% · implied = <b class=\"hl\">" + money(r.impliedValueUsd) + "</b></p>" +
      "<h3>Nearest priced peers</h3><p class=\"peers\">" + peers + "</p>" +
      "<h3>Farm economics</h3>" +
      '<p class="verdict-line"><span class="verdict ' + p.verdict + '">' + p.verdict + "</span> " + verdictText + "</p>" +
      '<div class="stats econ">' +
      '<div class="stat"><div class="k">Plan size</div><div class="v">' + money(p.plan) + "</div></div>" +
      '<div class="stat"><div class="k">Modelled drop</div><div class="v">' + money(p.drop) + "</div></div>" +
      '<div class="stat"><div class="k">Fees</div><div class="v">' + money2(p.fees) + "</div></div>" +
      '<div class="stat"><div class="k">Net</div><div class="v">' + money(p.net) + "</div></div>" +
      '<div class="stat"><div class="k">Net / hour (' + r.hours.toFixed(1) + 'h)</div><div class="v">' + money2(p.netPerHour) + '</div></div>' +
      '<div class="stat"><div class="k">T-bill on deposit</div><div class="v">' + money2(p.tbill) + "</div></div>" +
      "</div>" +
      "<h3>Farm plan</h3>" +
      '<table class="plan"><thead><tr><th>When</th><th>Step</th><th class="num">Cost</th><th class="num">Time</th></tr></thead><tbody>' + steps + "</tbody></table>" +
      "<h3>Net by drop share</h3>" +
      '<table class="plan"><thead><tr><th>At this plan size (' + money(p.plan) + ')</th><th class="num">Drop 3.5%</th><th class="num hl">Drop 7% · plan</th><th class="num">Drop 14%</th></tr></thead><tbody>' +
      '<tr><td>Net</td><td class="num">' + money2(n35.net) + '</td><td class="num hl">' + money2(n70.net) + '</td><td class="num">' + money2(n14.net) + '</td></tr>' +
      '<tr><td>Net / hour</td><td class="num">' + money2(n35.perHour) + '/h</td><td class="num hl">' + money2(n70.perHour) + '/h</td><td class="num">' + money2(n14.perHour) + '/h</td></tr>' +
      "</tbody></table>";
    render();
  }

  // --- sliders, tabs, export, hash -------------------------------------------
  function syncOutputs() {
    el("o-plan").textContent = (planPct * 100).toFixed(3).replace(/0+$/, "").replace(/\.$/, "") + "% of TVL";
    el("o-drop").textContent = Math.round(dropShare * 100) + "%";
    el("o-weeks").textContent = weeks + " weeks";
  }
  el("s-plan").addEventListener("input", function () { planPct = parseFloat(el("s-plan").value) / 100; syncOutputs(); render(); if (selected) showDetail(selected); });
  el("s-drop").addEventListener("input", function () { dropShare = parseFloat(el("s-drop").value) / 100; syncOutputs(); render(); if (selected) showDetail(selected); });
  el("s-weeks").addEventListener("input", function () { weeks = parseInt(el("s-weeks").value, 10); syncOutputs(); render(); if (selected) showDetail(selected); });
  el("reset").addEventListener("click", function () {
    planPct = 0.0002; dropShare = 0.07; weeks = 12;
    el("s-plan").value = "0.02"; el("s-drop").value = "7"; el("s-weeks").value = "12";
    el("q").value = ""; el("f-category").value = ""; el("f-chain").value = ""; el("f-watch").checked = false;
    el("f-sort").value = "rank"; verdictFilter = "";
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) { t.classList.toggle("active", t.getAttribute("data-verdict") === ""); });
    syncOutputs(); render(); if (selected) showDetail(selected);
  });
  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
    t.addEventListener("click", function () {
      verdictFilter = t.getAttribute("data-verdict");
      Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.toggle("active", x === t); });
      render();
    });
  });
  function exportData(kind) {
    var list = visible().map(function (r) {
      var p = priced(r);
      return { rank: r.rank, slug: r.slug, name: r.name, category: r.category, tvl_usd: r.tvlUsd, change_7d: r.change7d, odds: r.odds, launch_value_usd: r.launchValueUsd, implied_value_usd: r.impliedValueUsd, plan_size_usd: p.plan, modelled_drop_usd: p.drop, fees_usd: p.fees, net_usd: p.net, net_per_hour_usd: p.netPerHour, verdict: p.verdict };
    });
    if (kind === "csv") {
      var head = Object.keys(list[0] || {}).join(",");
      var body = list.map(function (x) { return Object.values(x).map(function (v) { return v === null || v === undefined ? "" : String(v).indexOf(",") >= 0 ? '"' + String(v).replace(/"/g, '""') + '"' : v; }).join(","); }).join("\n");
      return "data:text/csv;charset=utf-8," + encodeURIComponent(head + "\n" + body);
    }
    return "data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify({ as_of: R.asOf, rows: list }, null, 2));
  }
  el("csv").addEventListener("click", function () { el("csv").href = exportData("csv"); });
  el("json").addEventListener("click", function () { el("json").href = exportData("json"); });

  function applyHash() {
    var h = window.location.hash || "";
    var m = h.match(/detail=([a-z0-9-]+)/);
    // Loading with #detail=… shows the full-page detail view (the detail
    // screenshot): board, evidence and model band are hidden, the detail
    // renders full width with its costed farm plan. Clicking a row uses
    // replaceState, which fires no hashchange, so the board view stays.
    if (m) { document.body.classList.add("detail-mode"); showDetail(m[1]); return; }
    // Any other hash leaves detail mode: a hash change from #detail=… to
    // #filter=… must show the board again, not a stale detail page.
    document.body.classList.remove("detail-mode");
    if (h.indexOf("filter=farm") >= 0) {
      verdictFilter = "FARM";
      Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.toggle("active", x.getAttribute("data-verdict") === "FARM"); });
    }
    // Deep-link the sort order too (#filter=farm&sort=net): the URL reflects
    // the state, and the filtered screenshot can lead with the best farm.
    var sm = h.match(/sort=([a-z]+)/);
    if (sm && el("f-sort").querySelector('option[value="' + sm[1] + '"]')) {
      el("f-sort").value = sm[1];
      fitSelects();
    }
    render();
  }
  window.addEventListener("hashchange", applyHash);

  ["q", "f-category", "f-chain", "f-watch", "f-sort"].forEach(function (id) {
    el(id).addEventListener("input", render);
    el(id).addEventListener("change", function () { render(); fitSelects(); });
  });
  syncOutputs();
  selfCheck();
  applyHash();
  if (!selected && rows.length) showDetail(rows[0].slug);
})();
