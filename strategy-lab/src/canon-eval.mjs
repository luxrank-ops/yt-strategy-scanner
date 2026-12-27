// strategy-lab/src/canon-eval.mjs — 정통 퀀트 원형 12개를 강화 게이트(v1.1)에 동일 조건으로 실측
// - 입력: candidates/quant-canon-12.json (문헌 출처·원 규칙·일봉 프록시·한계)
// - 데이터·비용·분할·게이트·BH-FDR 가족은 기존 진화 루프(loop-eval.mjs)와 완전 동일.
//   * BH-FDR 1차 가족 = 기존 체크포인트 evaluated-history.json(탐색 격자 1,720 + 정식 후보 87 = 1,807) + 이번 정통 원형 12 = 1,819.
//   * 정통 원형 12개만의 q(fdrQLocalLoop), 정식 후보만(99)의 q(fdrQFormalOnly)도 함께 기록(참고용).
// 사용:
//   node src/canon-eval.mjs --candidates candidates/quant-canon-12.json --mc-runs 1000
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareMarketData, evaluateLoop, evaluateCandidate, parseArgs } from './loop-eval.mjs';
import { computeMetrics } from './backtest.mjs';
import { backtestWindow } from './walkforward.mjs';
import { attachCanonFeatures, normalizeCanonParams, CANON_TYPES } from './signals-canon.mjs';
import { readLedger } from './arena.mjs';
import { MC_DEFAULTS, COST_MODEL, GATE, GRADE_CUTS } from './config.mjs';
import { MARKET_GATE } from './regime.mjs';
import { benjaminiHochberg } from './grading.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const RUN_ID = 'quant-canon-2026-12-27';

/** 후보 문서 로드·검증 — 정통 원형 12개, id 중복 금지, signalType 은 CANON_TYPES 만 허용 */
export function loadCanonCandidates(doc) {
  const list = Array.isArray(doc) ? doc : doc.candidates || [];
  const out = [], issuesAll = [];
  const seen = new Set();
  for (const c of list) {
    const p = normalizeCanonParams(c.params || {});
    const sigType = String(c.params?.signalType || p.params.signalType || '').toUpperCase();
    if (!CANON_TYPES.includes(sigType)) { issuesAll.push({ id: c.id, issue: `signalType ${sigType} not in CANON_TYPES` }); continue; }
    if (c.family && String(c.family).toUpperCase() !== sigType) issuesAll.push({ id: c.id, issue: `family(${c.family}) != params.signalType(${sigType})` });
    if (seen.has(c.id)) { issuesAll.push({ id: c.id, issue: 'duplicate id' }); continue; }
    seen.add(c.id);
    out.push({
      ...c,
      family: sigType,
      market: c.market || 'ALL',
      breakevenMode: c.breakevenMode || 'realizedPayoff',
      params: { ...p.params, signalType: sigType },
      normalizationIssues: p.issues,
    });
  }
  return { candidates: out, issues: issuesAll };
}

function ledgerDelta(ledger, baselineTotalUsd = null) {
  const entries = ledger.calls || [];
  const sel = entries.filter((e) => e.run_id === RUN_ID);
  const spent = +sel.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6);
  return {
    runId: RUN_ID, calls: sel.length, spentUsd: spent,
    byModel: sel.reduce((m, e) => { const k = e.requested_model || 'unknown'; m[k] = +((m[k] || 0) + (Number(e.cost_usd) || 0)).toFixed(6); return m; }, {}),
    ledgerTotalUsd: ledger.totalCostUsd, ledgerCalls: ledger.count, baselineTotalUsd,
  };
}

function slimBudget(m) {
  if (!m) return null;
  const { equityCurve, ...rest } = m;
  return rest;
}

export function slimResultRow(r) {
  const wf = r.walkForward?.afterPooled || null;
  const ho = r.holdout?.policy || null;
  return {
    id: r.strategyId, name: r.name, family: r.family, market: r.market,
    source: r.source || null, thesis: r.thesis || '', params: r.params,
    status: r.status, grade: r.grade, score: r.score, verdict: r.verdict, verifiedGrade: r.verifiedGrade,
    priorityRank: r.priorityRank ?? null, exposureTier: r.exposureTier ?? null, exposureWeight: r.exposureWeight ?? 0, observationOnly: r.observationOnly ?? true,
    gatePass: r.gatePass, hardCount: r.hardCount, softCount: r.softCount,
    blockers: r.blockers || [], warnings: r.warnings || [], holdReasons: r.holdReasons || [], quarantineReasons: r.quarantineReasons || [],
    components: r.components || null, winRateEdgePct: r.winRateEdgePct ?? null, riskReward: r.riskReward || null,
    tradeSignature: r.tradeSignature || null, duplicateOf: r.duplicateOf || null,
    is: slimBudget(r.is?.metrics),
    wfOos: wf, wfStress: r.walkForward?.afterStress || null,
    wfSummary: r.walkForward?.summary || null,
    wfFolds: (r.walkForward?.folds || []).map((f) => ({ fold: f.fold, testStartDate: f.testStartDate, testEndDate: f.testEndDate, trades: f.afterTradeCount, expectancyR: f.after?.expectancyR ?? null, winRatePct: f.after?.winRatePct ?? null, profitFactor: f.after?.profitFactor ?? null, positive: f.afterPositive, excluded: f.excluded, scaled: f.scaled })),
    holdoutRaw: r.holdout?.raw || null, holdoutPolicy: ho,
    holdoutRegime: r.holdout?.regime || null, holdoutWindow: r.holdout ? { oosStartDate: r.holdout.oosStartDate, oosEndDate: r.holdout.oosEndDate } : null,
    monteCarlo: r.monteCarlo ? {
      runs: r.monteCarlo.runs, seed: r.monteCarlo.seed, trades: r.monteCarlo.trades, valid: r.monteCarlo.valid, pass: r.monteCarlo.pass,
      clusterBy: r.monteCarlo.clusterBy, clusters: r.monteCarlo.clusters,
      pValue: r.monteCarlo.pValue, pValueIid: r.monteCarlo.pValueIid, pValueCluster: r.monteCarlo.pValueCluster,
      probPFlt1: r.monteCarlo.probPFlt1, p5ExpectancyPct: r.monteCarlo.p5ExpectancyPct, p50ExpectancyPct: r.monteCarlo.p50ExpectancyPct, p95ExpectancyPct: r.monteCarlo.p95ExpectancyPct,
      p5ProfitFactor: r.monteCarlo.p5ProfitFactor, p50ProfitFactor: r.monteCarlo.p50ProfitFactor, p50WinRatePct: r.monteCarlo.p50WinRatePct,
      mddP95Pct: r.monteCarlo.mddP95Pct, observed: r.monteCarlo.observed, thresholds: r.monteCarlo.thresholds,
    } : null,
    fdrQ: r.fdrQ ?? null, fdrQFormalOnly: r.fdrQFormalOnly ?? null, fdrQLocalLoop: r.fdrQLocalLoop ?? null,
    fdrTestsN: r.fdrTestsN ?? null, fdrTestsNFormalOnly: r.fdrTestsNFormalOnly ?? null,
    gateChecks: (r.gateChecks || []).map((c) => ({ code: c.code, pass: c.pass, soft: c.soft, detail: c.detail })),
  };
}

function nearestIdx(dates, date) {
  let lo = 0, hi = dates.length - 1, ans = 0;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (dates[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

/** 동일 유니버스 등가중 매수후보유(벤치마크 참고값) — 생존편향을 감안해도 '유니버스 평균' 대비 초과분을 보이기 위함 */
export function equalWeightBuyHold(priceData, benchDates, startDate, endDate) {
  const syms = priceData.universe;
  const series = [];
  for (const sym of syms) {
    const ind = priceData.series[sym].ind;
    const s = nearestIdx(ind.dates, startDate), e = nearestIdx(ind.dates, endDate);
    if (e - s < 5) continue;
    const map = new Map();
    for (let i = s; i <= e; i++) map.set(ind.dates[i], ind.close[i]);
    series.push(map);
  }
  if (!series.length) return null;
  const startI = nearestIdx(benchDates, startDate), endI = nearestIdx(benchDates, endDate);
  let eq = 1, peak = 1, mdd = 0;
  const prevClose = new Array(series.length).fill(null);
  for (let k = startI; k <= endI; k++) {
    const d = benchDates[k];
    let sum = 0, cnt = 0;
    for (let s = 0; s < series.length; s++) {
      const c = series[s].get(d);
      if (c !== undefined && prevClose[s] !== null && prevClose[s] > 0) { sum += c / prevClose[s] - 1; cnt++; }
      if (c !== undefined) prevClose[s] = c;
    }
    if (cnt > 0) eq *= 1 + sum / cnt;
    peak = Math.max(peak, eq);
    mdd = Math.min(mdd, eq / peak - 1);
  }
  return { startDate, endDate, symbols: series.length, totalReturnPct: +((eq - 1) * 100).toFixed(2), mddPct: +(mdd * 100).toFixed(2) };
}

/** Arena 1차 지적 보강 감사: 노출 상한(동시보유)·국면 스위치 전(raw) WF·END_OF_WINDOW 제외 민감도·거래 빈도 */
export function runCorroborationAudit({ candidates, results, priceData, benchKR, regimeBySymbol, split, wfBlocks = 3 }) {
  const benchDates = benchKR.ind.dates;
  const perStrategy = [];
  for (let ci = 0; ci < candidates.length; ci++) {
    const c = candidates[ci]; const res = results[ci];
    const r = evaluateCandidate({ candidate: c, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns: 10, includeTrades: true });
    const wf = r.wfTrades || [];
    // 동시 보유(노출) — 벤치마크 거래일 축에서 open 구간 스윕
    const diff = new Array(benchDates.length + 1).fill(0);
    let firstDate = null;
    for (const t of wf) {
      const s = nearestIdx(benchDates, t.entryDate), e = nearestIdx(benchDates, t.exitDate);
      diff[s] += 1; diff[Math.min(e + 1, benchDates.length)] -= 1;
      if (!firstDate || t.entryDate < firstDate) firstDate = t.entryDate;
    }
    let cur = 0, maxC = 0; const daily = [];
    for (let k = 0; k < benchDates.length; k++) { cur += diff[k]; daily.push(cur); if (cur > maxC) maxC = cur; }
    let activeDays = 0, sumC = 0;
    for (const x of daily) if (x > 0) { activeDays++; sumC += x; }
    const avgC = activeDays ? +(sumC / activeDays).toFixed(2) : 0;
    // END_OF_WINDOW 제외 민감도
    const wfNoEow = wf.filter((t) => t.exitReason !== 'END_OF_WINDOW');
    const folds = res.walkForward?.folds || [];
    const wfStartD = folds[0]?.testStartDate || split.isStartDate, wfEndD = folds[folds.length - 1]?.testEndDate || split.isEndDate;
    const mNoEow = computeMetrics(wfNoEow, { startDate: wfStartD, endDate: wfEndD });
    // 국면 스위치 전(raw) WF — 같은 폴드 테스트 창을 스위치 없이 재계산
    const rawTrades = [];
    for (const f of folds) {
      const rr = backtestWindow({ strategy: { id: c.id, name: c.name, market: c.market || 'ALL' }, params: c.params, priceData, startDate: f.testStartDate, endDate: f.testEndDate });
      rawTrades.push(...rr.trades);
    }
    rawTrades.sort((a, b) => String(a.entryDate).localeCompare(String(b.entryDate)));
    const mRaw = computeMetrics(rawTrades, { startDate: wfStartD, endDate: wfEndD });
    const exitReasons = {}; for (const t of wf) exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
    const mix = (m) => m ? { trades: m.trades, winRatePct: m.winRatePct, profitFactor: m.profitFactor, expectancyPct: m.expectancyPct, expectancyR: m.expectancyR, mddPct: m.mddPct, totalReturnPct: m.totalReturnPct, avgHoldDays: m.avgHoldDays } : null;
    perStrategy.push({
      id: c.id,
      wfAfterPolicy: mix(r.walkForward.afterPooled),
      wfRawNoRegimePolicy: mix(mRaw),
      wfExEndOfWindow: mix(mNoEow),
      wfExcludedByRegime: r.walkForward.summary.excludedByRegime, wfScaledByRegime: r.walkForward.summary.scaledByRegime,
      concurrency: { max: maxC, avgWhenActive: avgC, maxExposurePctAt20Weight: +(maxC * 20).toFixed(0), activeDays },
      wfExitReasons: exitReasons,
      firstWfTradeDate: firstDate,
      isTrades: r.is.trades,
      holdoutRaw: mix(r.holdout?.raw), holdoutPolicy: mix(r.holdout?.policy),
    });
  }
  const wfStart = results[0]?.walkForward?.summary?.testStartDate, wfEnd = results[0]?.walkForward?.summary?.testEndDate;
  const ew = {
    wfWindow: wfStart && wfEnd ? equalWeightBuyHold(priceData, benchDates, wfStart, wfEnd) : null,
    holdoutWindow: equalWeightBuyHold(priceData, benchDates, split.oosStartDate, split.oosEndDate),
    isWindow: equalWeightBuyHold(priceData, benchDates, split.isStartDate, split.isEndDate),
  };
  return { note: '동일 유니버스 37종목 등가중 매수후보유(배당·비용 미반영)는 생존편향을 감안한 참고 기준선. 노출 20% 가중은 기존 게이트 공통 관례(동시보유가 5종목을 넘으면 이론 노출>100%).', equalWeightBuyHold: ew, perStrategy };
}

function baselineRowsFromBundle(bundle) {
  const pick = (s) => ({
    id: s.id, name: s.name, family: s.family, loop: s.loop, status: s.status, grade: s.grade, score: s.score, verdict: s.verdict,
    wfOos: s.metrics?.wfOos || null, holdoutPolicy: s.metrics?.holdoutPolicy || null,
    monteCarlo: s.metrics?.monteCarlo || null, fdrQ: s.statistics?.fdrQ ?? null, fdrQFormalOnly: s.statistics?.fdrQFormalOnly ?? null,
    blockers: (s.blockers || []).map((b) => (typeof b === 'string' ? b : b.code)).filter(Boolean),
  });
  return { top10: (bundle.strategies || []).map(pick), observation: (bundle.observationWatchlist || []).map(pick) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const candidatesPath = args.candidates || path.join(LAB_ROOT, 'candidates', 'quant-canon-12.json');
  const pricesPath = args.prices || path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json');
  const outDir = args.out || path.join(LAB_ROOT, 'out');
  const ckDir = path.join(outDir, 'checkpoints');
  const wfBlocks = Number(args['wf-blocks'] || 3);
  const mcRuns = Number(args['mc-runs'] || 1000);
  const historyPath = args.history || path.join(ckDir, 'evaluated-history.json');
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');

  const doc = JSON.parse(await readFile(candidatesPath, 'utf8'));
  const { candidates, issues } = loadCanonCandidates(doc);
  if (issues.length) console.error('candidate issues:', JSON.stringify(issues));
  if (!candidates.length) throw new Error('평가할 정통 후보가 없습니다');
  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const { priceData, benchKR, regimeKR, regimeUS, regimeBySymbol, split } = prepareMarketData(priceJson);
  const attach = attachCanonFeatures(priceData);

  // BH-FDR 가족: 기존 모든 테스트(탐색 격자 SCAN + 정식 후보) + 이번 정통 원형 12
  let priorAll = [];
  try { priorAll = JSON.parse(await readFile(historyPath, 'utf8')); } catch { priorAll = []; }
  const priorFormal = priorAll.filter((h) => h.status !== 'SCAN');
  const priorScan = priorAll.filter((h) => h.status === 'SCAN');

  const { results, summary, allPValues } = evaluateLoop({
    candidates, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns,
    priorPValues: priorAll, formalPriorPValues: priorFormal,
  });
  results.forEach((r) => { r.loopId = 'QC'; });

  const countRegime = (rows, a, b) => { const c = { BULL: 0, SIDEWAYS: 0, BEAR: 0, HIGH_VOLATILITY: 0 }; for (const x of rows) if (x.date >= a && x.date <= b) c[x.regime] = (c[x.regime] || 0) + 1; return c; };
  const ledger = await readLedger(ledgerPath);

  let baseline = { top10: [], observation: [] };
  try {
    const bundle = JSON.parse(await readFile(path.join(outDir, 'verified-strategies-bundle.json'), 'utf8'));
    baseline = baselineRowsFromBundle(bundle);
  } catch { /* 번들 없으면 빈 기준선 */ }

  // BH-FDR 단조성 감사: 기존 Top 10의 q는 각 루프 시점의 가족(예: N=1,782)에서 계산된 값이라
  // 이번 가족(N=1,819)의 q와 나란히 보면 단조가 깨져 보인다 → 전 가족을 동일 가족(N)으로 재계산해 병기.
  const qNewFamily = benjaminiHochberg(allPValues);
  const priorQById = new Map();
  priorAll.forEach((h, idx) => { if (h?.id && !priorQById.has(h.id)) priorQById.set(h.id, qNewFamily[idx]); });
  let monotone = true, prevQ = -1, prevP = -1;
  const sorted = allPValues.map((p, i) => ({ p: Number(p), q: qNewFamily[i] })).sort((a, b) => a.p - b.p);
  for (const x of sorted) { if (x.p !== prevP) { if (x.q < prevQ - 1e-12) monotone = false; prevQ = x.q; prevP = x.p; } }
  for (const s of baseline.top10) s.fdrQCurrentFamily = priorQById.has(s.id) ? priorQById.get(s.id) : null;
  for (const s of baseline.observation) s.fdrQCurrentFamily = priorQById.has(s.id) ? priorQById.get(s.id) : null;
  const fdrAudit = {
    top10QInCurrentFamily: baseline.top10.map((s) => ({ id: s.id, fdrQOriginalFamily: s.fdrQ, fdrQCurrentFamily: s.fdrQCurrentFamily })),
    monotonicityAudit: { familyN: allPValues.length, sortedByP: true, qNonDecreasingInP: monotone, formula: 'q_(k) = min_{j>=k} p_(j)*N/j (BH 1995)' },
  };

  const arena = {};
  for (const [k, f] of [['round1', path.join(outDir, 'arena', 'quant-canon-round1.json')], ['round2', path.join(outDir, 'arena', 'quant-canon-round2.json')]]) {
    try {
      const a = JSON.parse(await readFile(f, 'utf8'));
      arena[k] = { generatedAt: a.generatedAt, models: a.models, calls: a.arenaCalls, verdicts: a.verdicts, allOk: a.allOk ?? null, promptChars: a.promptChars };
    } catch { /* 아직 없음 */ }
  }

  const dataMeta = {
    pricesPath: path.relative(LAB_ROOT, pricesPath), priceRange: priceJson.meta?.range, priceFetchedAt: priceJson.meta?.fetchedAt,
    universeCount: priceData.universe.length, krCount: priceData.universe.filter((s) => priceData.series[s].market === 'KR').length,
    usCount: priceData.universe.filter((s) => priceData.series[s].market === 'US').length,
    split: { ...split, benchmarkIndex: undefined },
    regime: { KR: { counts: regimeKR.summary.counts, current: regimeKR.summary.current }, US: { counts: regimeUS.summary.counts, current: regimeUS.summary.current } },
    regimeIs: { KR: countRegime(regimeKR.rows, split.isStartDate, split.isEndDate), US: countRegime(regimeUS.rows, split.isStartDate, split.isEndDate) },
    regimeOos: { KR: countRegime(regimeKR.rows, split.oosStartDate, split.oosEndDate), US: countRegime(regimeUS.rows, split.oosStartDate, split.oosEndDate) },
    canonAttach: attach,
  };
  const constants = { costModel: COST_MODEL, gate: GATE, marketGate: MARKET_GATE, gradeCuts: GRADE_CUTS, wfBlocks, mcRuns, seed: MC_DEFAULTS.seed };
  const fdr = {
    family: 'ALL evaluated tests (prior IS-WF SCAN grid/mutation 1,720 + prior formal loop candidates 87 + quant-canon 12) — cumulative',
    priorTestsN: priorAll.length, priorScanN: priorScan.length, priorFormalN: priorFormal.length,
    addedTestsN: candidates.length, totalTestsN: allPValues.length,
    formalOnlyTestsN: priorFormal.length + candidates.length,
    minAttainablePForQ005: +(0.05 * 1 / allPValues.length).toFixed(7),
    note: 'BH-FDR 1차 가족에 기존 탐색 격자 1,720개를 포함하므로 q≤0.05는 가장 좋은 후보의 MC p가 약 2.7e-5 이하여야 통과한다. 정통 원형 12개만의 q(fdrQLocalLoop)와 정식 후보만(99개)의 q(fdrQFormalOnly)를 참고 병기한다. 기존 Top 10의 q는 각 루프 시점의 가족(예: N=1,782)에서 계산된 값이므로, 동일 가족(N=1,819)으로 재계산한 fdrQCurrentFamily를 함께 기록한다(서로 다른 BH 실행의 q를 섞어 비교하면 단조성이 깨져 보임).',
    ...fdrAudit,
  };

  const rows = results.map(slimResultRow);
  const checkpoint = {
    loop: 'QC', generatedAt: new Date().toISOString(), runId: RUN_ID,
    title: '정통 퀀트 원형 12개 강화 게이트(v1.1) 실측',
    candidatesFile: path.relative(LAB_ROOT, candidatesPath), candidateCount: candidates.length,
    data: dataMeta, constants, fdrFamily: fdr.family, fdrTestsN: allPValues.length,
    fdrTestsNFormalOnly: fdr.formalOnlyTestsN, fdrScanConfigs: priorScan.length,
    normalizationIssues: issues, summary, results,
  };
  await mkdir(ckDir, { recursive: true });
  await writeFile(path.join(ckDir, 'quant-canon-12.json'), JSON.stringify(checkpoint));

  const out = {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), runId: RUN_ID,
    title: '정통 퀀트 원형 12개 발굴·강화 게이트 실측 (2026-12-27)',
    safety: '실주문 0 · main 머지 0 · 라이브 배포 0 · KV 쓰기 0 · Draft PR 전용',
    data: dataMeta, constants, fdr, summary,
    canonResults: rows,
    baselineComparison: { source: 'out/verified-strategies-bundle.json', note: '기존 진화 루프 6차 최종 번들(동일 게이트 v1.1·동일 데이터·동일 비용)', ...baseline },
    corroboration: args.audit === 'false' ? null : runCorroborationAudit({ candidates, results, priceData, benchKR, regimeBySymbol, split, wfBlocks }),
    arena,
    ledger: ledgerDelta(ledger),
  };
  await writeFile(path.join(outDir, 'quant-canon-results.json'), JSON.stringify(out, null, 1));

  console.log(JSON.stringify({
    runId: RUN_ID, candidates: candidates.length, fdrTestsN: allPValues.length, summary,
    rows: rows.map((r) => ({
      id: r.id, status: r.status, grade: r.grade, score: r.score,
      wf: r.wfOos ? { n: r.wfOos.trades, wr: r.wfOos.winRatePct, pf: r.wfOos.profitFactor, expR: r.wfOos.expectancyR, mdd: r.wfOos.mddPct } : null,
      ho: r.holdoutPolicy ? { n: r.holdoutPolicy.trades, wr: r.holdoutPolicy.winRatePct, pf: r.holdoutPolicy.profitFactor, expR: r.holdoutPolicy.expectancyR } : null,
      mcP: r.monteCarlo?.pValue, fdrQ: r.fdrQ, fdrQLocal: r.fdrQLocalLoop,
      blockers: r.blockers.map((b) => `${b.soft ? 'S' : 'H'}:${b.code}`),
    })),
    ledger: out.ledger,
  }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
