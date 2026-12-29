// strategy-lab/src/fresh-eval.mjs — 신규 가설 5개(FRESH_*) 강화 게이트(v1.1) 실측 + 기존 최선(HOLD) 10,000회 MC 재평가
// - 입력: candidates/arena-fresh-2026-12-29.json (사전 등록 — 파라미터 최적화 없음)
// - 데이터·비용·분할·게이트·BH-FDR 가족은 기존 진화 루프(loop-eval.mjs)·정통 원형(canon-eval.mjs)과 완전 동일.
//   * BH-FDR 1차 가족 = 기존 1,819(evaluated-history 1,807 + quant-canon 12) + 이번 신규 5 = 1,824.
//   * 참고: 신규 5개만의 q(fdrQLocalLoop), 정식 후보만(99+5=104)의 q(fdrQFormalOnly).
// - MC 10,000회(진입월 클러스터 부트스트랩, seed 고정) — 기존 최선 L5-O5·CQ03 도 같은 조건으로 재평가해 비교표에 넣는다.
// 사용:
//   node src/fresh-eval.mjs --mc-runs 10000
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareMarketData, evaluateLoop, evaluateCandidate, parseArgs } from './loop-eval.mjs';
import { attachCanonFeatures } from './signals-canon.mjs';
import { attachFreshFeatures, normalizeFreshParams, FRESH_TYPES } from './signals-fresh.mjs';
import { runCorroborationAudit, slimResultRow } from './canon-eval.mjs';
import { readLedger } from './arena.mjs';
import { MC_DEFAULTS, COST_MODEL, GATE, GRADE_CUTS } from './config.mjs';
import { MARKET_GATE } from './regime.mjs';
import { benjaminiHochberg } from './grading.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const RUN_ID = 'arena-fresh-2026-12-29';

/** 후보 문서 로드·검증 — FRESH_* 5개, id 중복 금지 */
export function loadFreshCandidates(doc) {
  const list = Array.isArray(doc) ? doc : doc.candidates || [];
  const out = [], issuesAll = [];
  const seen = new Set();
  for (const c of list) {
    const p = normalizeFreshParams(c.params || {});
    const sigType = String(p.params.signalType || '').toUpperCase();
    if (!FRESH_TYPES.includes(sigType)) { issuesAll.push({ id: c.id, issue: `signalType ${sigType} not in FRESH_TYPES` }); continue; }
    if (seen.has(c.id)) { issuesAll.push({ id: c.id, issue: 'duplicate id' }); continue; }
    seen.add(c.id);
    out.push({
      ...c,
      family: sigType,
      market: c.market || 'ALL',
      breakevenMode: 'realizedPayoff',
      params: { ...p.params, signalType: sigType },
      normalizationIssues: p.issues,
    });
  }
  return { candidates: out, issues: issuesAll };
}

function ledgerDelta(ledger, runId) {
  const entries = ledger.calls || [];
  const sel = entries.filter((e) => e.run_id === runId);
  const spent = +sel.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6);
  return {
    runId, calls: sel.length, spentUsd: spent,
    byModel: sel.reduce((m, e) => { const k = e.requested_model || 'unknown'; m[k] = +((m[k] || 0) + (Number(e.cost_usd) || 0)).toFixed(6); return m; }, {}),
    ledgerTotalUsd: ledger.totalCostUsd, ledgerCalls: ledger.count,
  };
}

function slimBaselineRow(r) {
  const wf = r.walkForward?.afterPooled || null;
  const ho = r.holdout?.policy || null;
  return {
    id: r.strategyId, name: r.name, family: r.family, market: r.market, source: r.source || null, thesis: r.thesis || '', params: r.params,
    status: r.status ?? null, grade: r.grade ?? null, score: r.score ?? null,
    is: r.is?.metrics ? (({ equityCurve, ...rest }) => rest)(r.is.metrics) : null,
    wfOos: wf, wfStress: r.walkForward?.afterStress || null, wfSummary: r.walkForward?.summary || null,
    holdoutRaw: r.holdout?.raw || null, holdoutPolicy: ho, holdoutRegime: r.holdout?.regime || null,
    monteCarlo: r.monteCarlo ? {
      runs: r.monteCarlo.runs, seed: r.monteCarlo.seed, trades: r.monteCarlo.trades, valid: r.monteCarlo.valid, pass: r.monteCarlo.pass,
      clusterBy: r.monteCarlo.clusterBy, clusters: r.monteCarlo.clusters,
      pValue: r.monteCarlo.pValue, pValueIid: r.monteCarlo.pValueIid, pValueCluster: r.monteCarlo.pValueCluster,
      probPFlt1: r.monteCarlo.probPFlt1, p5ExpectancyPct: r.monteCarlo.p5ExpectancyPct, p50ExpectancyPct: r.monteCarlo.p50ExpectancyPct, p95ExpectancyPct: r.monteCarlo.p95ExpectancyPct,
      p5ProfitFactor: r.monteCarlo.p5ProfitFactor, p50ProfitFactor: r.monteCarlo.p50ProfitFactor, p50WinRatePct: r.monteCarlo.p50WinRatePct,
      mddP95Pct: r.monteCarlo.mddP95Pct, observed: r.monteCarlo.observed, thresholds: r.monteCarlo.thresholds,
    } : null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const candidatesPath = args.candidates || path.join(LAB_ROOT, 'candidates', 'arena-fresh-2026-12-29.json');
  const pricesPath = args.prices || path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json');
  const outDir = args.out || path.join(LAB_ROOT, 'out');
  const ckDir = path.join(outDir, 'checkpoints');
  const wfBlocks = Number(args['wf-blocks'] || 3);
  const mcRuns = Number(args['mc-runs'] || 10000);
  const historyPath = args.history || path.join(ckDir, 'evaluated-history.json');
  const canonResultsPath = path.join(outDir, 'quant-canon-results.json');
  const canonCandidatesPath = path.join(LAB_ROOT, 'candidates', 'quant-canon-12.json');
  const loop5CandidatesPath = path.join(outDir, 'candidates', 'loop_5.json');
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');

  const doc = JSON.parse(await readFile(candidatesPath, 'utf8'));
  const { candidates, issues } = loadFreshCandidates(doc);
  if (issues.length) console.error('candidate issues:', JSON.stringify(issues));
  if (!candidates.length) throw new Error('평가할 신규 후보가 없습니다');

  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const { priceData, benchKR, regimeKR, regimeUS, regimeBySymbol, split } = prepareMarketData(priceJson);
  attachCanonFeatures(priceData);
  const attach = attachFreshFeatures(priceData);

  // BH-FDR 가족: 기존 1,819 (evaluated-history 1,807 + quant-canon 12) + 신규 5
  const history = JSON.parse(await readFile(historyPath, 'utf8'));
  const canonResultsDoc = JSON.parse(await readFile(canonResultsPath, 'utf8'));
  const canonPrior = (canonResultsDoc.canonResults || []).map((r) => ({ id: r.id, loop: 'QC', pValue: r.monteCarlo?.pValue ?? 1, status: r.status, score: r.score }));
  const priorAll = [...history.map((h) => ({ id: h.id, loop: h.loop, pValue: h.pValue, status: h.status, score: h.score })), ...canonPrior];
  const priorFormal = priorAll.filter((h) => h.status !== 'SCAN');

  const { results, summary, allPValues } = evaluateLoop({
    candidates, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns,
    priorPValues: priorAll, formalPriorPValues: priorFormal,
  });
  results.forEach((r) => { r.loopId = 'AF'; });

  const countRegime = (rows, a, b) => { const c = { BULL: 0, SIDEWAYS: 0, BEAR: 0, HIGH_VOLATILITY: 0 }; for (const x of rows) if (x.date >= a && x.date <= b) c[x.regime] = (c[x.regime] || 0) + 1; return c; };
  const ledger = await readLedger(ledgerPath);

  // 기존 최선 HOLD 후보 2개를 같은 조건(MC 10,000회)으로 재평가
  const baselineDefs = [];
  try {
    const l5doc = JSON.parse(await readFile(loop5CandidatesPath, 'utf8'));
    const l5arr = Array.isArray(l5doc) ? l5doc : l5doc.candidates || [];
    const l5 = l5arr.find((c) => c.id === 'L5-O5');
    if (l5) baselineDefs.push({ ...l5, breakevenMode: 'realizedPayoff' });
  } catch { /* ignore */ }
  try {
    const cdoc = JSON.parse(await readFile(canonCandidatesPath, 'utf8'));
    const c03 = (cdoc.candidates || []).find((c) => c.id === 'CQ03');
    if (c03) baselineDefs.push({ ...c03, breakevenMode: c03.breakevenMode || 'realizedPayoff' });
  } catch { /* ignore */ }
  const baselineRerun = baselineDefs.map((c) => {
    const r = evaluateCandidate({ candidate: c, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns });
    return slimBaselineRow(r);
  });
  // 비교용 BH-FDR q (같은 가족 N=1,824, L5-O5·CQ03 의 p 는 10,000회 값으로 교체)
  const freshPValues = results.map((r) => Math.max(0, Math.min(1, Number(r.monteCarlo?.pValue) || 1)));
  const famP = priorAll.map((h) => {
    const br = baselineRerun.find((b) => b.id === h.id);
    if (br) return Math.max(0, Math.min(1, Number(br.monteCarlo?.pValue) || 1));
    return Math.max(0, Math.min(1, Number(h.pValue) || 1));
  }).concat(freshPValues);
  const famQ = benjaminiHochberg(famP);
  baselineRerun.forEach((b) => {
    const idx = priorAll.findIndex((h) => h.id === b.id);
    b.fdrQComparisonFamily = idx >= 0 ? famQ[idx] : null;
    b.fdrQNote = 'BH-FDR 가족 N=1,824 (기존 1,819 + 신규 5), L5-O5·CQ03 의 p 는 이번 10,000회 값으로 교체 — 비교 참고용';
  });
  let monotone = true, prevQ = -1, prevP = -1;
  const sortedPQ = famP.map((p, i) => ({ p, q: famQ[i] })).sort((a, b) => a.p - b.p);
  for (const x of sortedPQ) { if (x.p !== prevP) { if (x.q < prevQ - 1e-12) monotone = false; prevQ = x.q; prevP = x.p; } }

  const fdr = {
    family: 'ALL evaluated tests (prior IS-WF SCAN grid/mutation 1,720 + prior formal loop candidates 87 + quant-canon 12 + arena-fresh 5) — cumulative',
    priorTestsN: priorAll.length, priorScanN: priorAll.filter((h) => h.status === 'SCAN').length, priorFormalN: priorFormal.length,
    addedTestsN: candidates.length, totalTestsN: allPValues.length,
    formalOnlyTestsN: priorFormal.length + candidates.length,
    minAttainablePForQ005AtMc10000: 0.0001,
    minAttainablePForQ005: +(0.05 * 1 / allPValues.length).toFixed(7),
    note: 'BH-FDR 1차 가족 N=1,824. MC 10,000회의 최소 p=0.0001이므로 q 최솟값은 0.1824 — q≤0.05 통과는 구조적으로 불가(다중검정 게이트는 소프트 HOLD 사유). 정직하게 ADOPT 0을 유지한다.',
    comparisonFamilyCheck: { familyN: famP.length, qNonDecreasingInP: monotone, note: 'L5-O5·CQ03 의 10,000회 p 로 교체한 비교용 가족 검증' },
  };

  const arena = {};
  for (const [k, f] of [['design', 'arena-fresh-design.json'], ['redteam', 'arena-fresh-redteam.json'], ['budget', 'arena-fresh-budget.json']]) {
    try { arena[k] = JSON.parse(await readFile(path.join(outDir, 'arena', f), 'utf8')); } catch { /* 없음 */ }
  }

  const dataMeta = {
    pricesPath: path.relative(LAB_ROOT, pricesPath), priceRange: priceJson.meta?.range, priceFetchedAt: priceJson.meta?.fetchedAt,
    universeCount: priceData.universe.length, krCount: priceData.universe.filter((s) => priceData.series[s].market === 'KR').length,
    usCount: priceData.universe.filter((s) => priceData.series[s].market === 'US').length,
    split: { ...split, benchmarkIndex: undefined },
    regime: { KR: { counts: regimeKR.summary.counts, current: regimeKR.summary.current }, US: { counts: regimeUS.summary.counts, current: regimeUS.summary.current } },
    regimeIs: { KR: countRegime(regimeKR.rows, split.isStartDate, split.isEndDate), US: countRegime(regimeUS.rows, split.isStartDate, split.isEndDate) },
    regimeOos: { KR: countRegime(regimeKR.rows, split.oosStartDate, split.oosEndDate), US: countRegime(regimeUS.rows, split.oosStartDate, split.oosEndDate) },
    freshAttach: attach,
  };
  const constants = { costModel: COST_MODEL, gate: GATE, marketGate: MARKET_GATE, gradeCuts: GRADE_CUTS, wfBlocks, mcRuns, seed: MC_DEFAULTS.seed };

  const rows = results.map((r, i) => ({
    ...slimResultRow(r),
    mechanism: candidates[i].mechanism || null, rules: candidates[i].rules || null,
    expectedTradesPerYear: candidates[i].expectedTradesPerYear ?? null, limitations: candidates[i].limitations || null,
    freshest: null,
  }));

  const checkpoint = {
    loop: 'AF', generatedAt: new Date().toISOString(), runId: RUN_ID,
    title: 'Arena 상위모델 ADOPT 매매법 검증 — 신규 가설 5개 강화 게이트(v1.1) 실측',
    candidatesFile: path.relative(LAB_ROOT, candidatesPath), candidateCount: candidates.length,
    data: dataMeta, constants, fdrFamily: fdr.family, fdrTestsN: allPValues.length,
    fdrTestsNFormalOnly: fdr.formalOnlyTestsN, fdrScanConfigs: fdr.priorScanN,
    normalizationIssues: issues, summary, results,
  };
  await mkdir(ckDir, { recursive: true });
  await writeFile(path.join(ckDir, 'arena-fresh-2026-12-29.json'), JSON.stringify(checkpoint));

  const out = {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), runId: RUN_ID,
    title: 'Arena 상위모델 ADOPT 매매법 검증 — 신규 가설 5개 실측 (2026-12-29)',
    safety: '실주문 0 · main 머지 0 · 라이브 배포 0 · KV 쓰기 0 · Draft PR 전용',
    designSource: doc.meta?.designSource || null,
    data: dataMeta, constants, fdr, summary,
    freshResults: rows,
    baselineRerun,
    corroboration: args.audit === 'false' ? null : runCorroborationAudit({ candidates, results, priceData, benchKR, regimeBySymbol, split, wfBlocks }),
    arena,
    ledger: ledgerDelta(ledger, RUN_ID),
  };
  await writeFile(path.join(outDir, 'arena-fresh-results.json'), JSON.stringify(out, null, 1));

  console.log(JSON.stringify({
    runId: RUN_ID, candidates: candidates.length, fdrTestsN: allPValues.length, summary,
    rows: rows.map((r) => ({
      id: r.id, status: r.status, grade: r.grade, score: r.score,
      wf: r.wfOos ? { n: r.wfOos.trades, wr: r.wfOos.winRatePct, pf: r.wfOos.profitFactor, expR: r.wfOos.expectancyR, mdd: r.wfOos.mddPct } : null,
      ho: r.holdoutPolicy ? { n: r.holdoutPolicy.trades, wr: r.holdoutPolicy.winRatePct, pf: r.holdoutPolicy.profitFactor, expR: r.holdoutPolicy.expectancyR } : null,
      mcP: r.monteCarlo?.pValue, clusters: r.monteCarlo?.clusters, fdrQ: r.fdrQ, fdrQLocal: r.fdrQLocalLoop,
      blockers: r.blockers.map((b) => `${b.soft ? 'S' : 'H'}:${b.code}`),
    })),
    baselineRerun: baselineRerun.map((b) => ({ id: b.id, wf: b.wfOos ? { n: b.wfOos.trades, pf: b.wfOos.profitFactor, expR: b.wfOos.expectancyR, mdd: b.wfOos.mddPct } : null, ho: b.holdoutPolicy ? { n: b.holdoutPolicy.trades, pf: b.holdoutPolicy.profitFactor, expR: b.holdoutPolicy.expectancyR } : null, mcP: b.monteCarlo?.pValue, q: b.fdrQComparisonFamily })),
    ledger: out.ledger,
  }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
