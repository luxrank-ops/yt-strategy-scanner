// strategy-lab/src/loop-eval.mjs — 진화 루프 후보 평가기(실측 백테스트 + 워크포워드 + 홀드아웃 + MC + BH-FDR + 레드팀 게이트)
// - 후보는 Arena 상위모델이 설계한 고정 규칙(파라미터 재탐색 없음) → 선택 편향(optimizer's curse) 0.
// - 워크포워드(IS 내부 확장 3블록)는 같은 고정 규칙을 미래 블록에 적용해 시간적 OOS 검증.
// - 최종 홀드아웃(마지막 30%)은 어떤 탐색에도 쓰지 않는다.
// - 다중검정 보정은 "지금까지 평가한 모든 후보" 누적 p-value로 BH-FDR q를 계산한다(보수적).
//
// 사용:
//   node src/loop-eval.mjs --loop 1 --candidates out/candidates/loop_1.json \
//        --prices data/prices/prices-5y-expanded.json --out out --mc-runs 1000 --wf-blocks 3
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { preparePriceData, computeMetrics } from './backtest.mjs';
import { computeSplit, buildRegimeMaps, backtestWindow } from './walkforward.mjs';
import { classifyRegimeSeries, regimeFitness, applyRegimePolicy, REGIMES, MARKET_GATE } from './regime.mjs';
import { monteCarloGate } from './montecarlo.mjs';
import { redTeamGate } from './redteam.mjs';
import { gradeStrategy, benjaminiHochberg, rankAndGrade } from './grading.mjs';
import { MC_DEFAULTS, COST_MODEL, GATE, GRADE_CUTS } from './config.mjs';
import { readLedger } from './arena.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

/** 동일 거래열 지문(같은 종목·진입일·청산일·수익률 순서) — 중복 후보 식별 */
export function tradeStreamSignature(trades) {
  if (!Array.isArray(trades) || !trades.length) return 'empty';
  const s = trades.map((t) => `${t.symbol}|${t.entryDate}|${t.exitDate}|${t.retPct}`).join(';');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

/** 슬리피지 2배 스트레스: 슬리피지 0.10%/측 → 0.20%/측(왕복 +0.20%p)을 거래당 추가 차감.
 *  2026-12-27 정정: 이전엔 0.10%p만 차감(1.5배)해 '2배 스트레스'가 아니었다(레드팀 지적). */
export function stressTrades(trades, extraPct = COST_MODEL.slippagePctPerSide * 2) {
  return trades.map((t) => {
    const stop = Number(t.stopPct) > 0 ? Number(t.stopPct) : 4.5;
    const ret = +(t.retPct - extraPct).toFixed(3);
    return { ...t, retPct: ret, retR: +(ret / stop).toFixed(3) };
  });
}

export function slim(m) {
  if (!m) return null;
  return {
    trades: m.trades, winRatePct: m.winRatePct, avgWinPct: m.avgWinPct, avgLossPct: m.avgLossPct, payoffRatio: m.payoffRatio,
    profitFactor: m.profitFactor, expectancyPct: m.expectancyPct, expectancyR: m.expectancyR, totalReturnPct: m.totalReturnPct,
    mddPct: m.mddPct, sharpe: m.sharpe, sortino: m.sortino, calmar: m.calmar, cagrPct: m.cagrPct, avgHoldDays: m.avgHoldDays,
    profitConcentrationPct: m.profitConcentrationPct, maxSymbolSharePct: m.maxSymbolSharePct, exitReasons: m.exitReasons,
  };
}

/** R:R 기반 비용 반영 손익분기 승률(%) — audit.riskRewardOf 와 동일 공식 */
export function breakevenWinRatePct(params, costPct) {
  const sl = Number(params.stopLossPct), tp1 = Number(params.sellTargetPct);
  if (!(sl > 0) || !(tp1 > 0)) return null;
  return +(((sl + costPct) / (sl + tp1)) * 100).toFixed(1);
}

export function prepareMarketData(priceJson) {
  const priceData = preparePriceData(priceJson);
  const benchKR = priceData.series['^KS11'];
  const benchUS = priceData.series['^GSPC'];
  if (!benchKR || !benchUS) throw new Error('벤치마크(^KS11, ^GSPC) 시세가 필요합니다');
  const regimeKR = classifyRegimeSeries(priceJson.series['^KS11'].bars);
  const regimeUS = classifyRegimeSeries(priceJson.series['^GSPC'].bars);
  const regimeBySymbol = buildRegimeMaps(priceData, { KR: regimeKR, US: regimeUS });
  const split = computeSplit(benchKR.ind, { isRatio: 0.7, warmupBars: 200 });
  return { priceData, benchKR, regimeKR, regimeUS, regimeBySymbol, split };
}

/**
 * 후보 1건 평가(고정 규칙).
 * @param {object} args {candidate, priceData, benchKR, regimeBySymbol, split, wfBlocks=3, mcRuns=1000}
 */
export function evaluateCandidate({ candidate, priceData, benchKR, regimeBySymbol, split, wfBlocks = 3, mcRuns = 1000, warmupBars = 200, skipHoldout = false, includeTrades = false }) {
  const strategy = { id: candidate.id, name: candidate.name, market: candidate.market || 'ALL' };
  const params = candidate.params;
  const costMarket = candidate.market === 'US' ? 'US' : 'KR';

  // 1) IS 전체(고정 규칙)
  const isRes = backtestWindow({ strategy, params, priceData, startDate: split.isStartDate, endDate: split.isEndDate, regimeBySymbol });
  const isMetrics = isRes.metrics;
  const isAfter = applyRegimePolicy(isRes.trades, {});
  void isAfter;

  // 2) 최종 홀드아웃(마지막 30%): IS 적합성(IS 거래로만 판정) → OOS 적용
  let oosRes = null, holdoutFitness = null, holdoutApplied = null, holdoutPolicyMetrics = null;
  if (!skipHoldout) {
    oosRes = backtestWindow({ strategy, params, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, regimeBySymbol });
    holdoutFitness = regimeFitness(isRes.trades);
    holdoutApplied = applyRegimePolicy(oosRes.trades, holdoutFitness);
    holdoutPolicyMetrics = computeMetrics(holdoutApplied.trades, { startDate: split.oosStartDate, endDate: split.oosEndDate });
  }

  // 3) 확장 워크포워드(IS 내부 3블록) — 같은 고정 규칙을 미래 블록에 적용(재탐색 없음)
  const evalDates = benchKR.ind.dates.slice(Math.min(warmupBars, Math.max(0, benchKR.ind.n - 60))).filter((d) => d <= split.isEndDate);
  const per = Math.floor(evalDates.length / (wfBlocks + 1));
  const folds = [];
  const wfPolicyTrades = [];
  let wfExcluded = 0, wfScaled = 0;
  for (let k = 1; k <= wfBlocks; k++) {
    const testStartDate = evalDates[k * per];
    const testEndDate = k === wfBlocks ? evalDates[evalDates.length - 1] : evalDates[(k + 1) * per - 1];
    const trainStartDate = evalDates[0];
    const trainEndDate = evalDates[k * per - 1];
    if (!testStartDate || !testEndDate || testEndDate < testStartDate) continue;
    const trainRes = backtestWindow({ strategy, params, priceData, startDate: trainStartDate, endDate: trainEndDate, regimeBySymbol });
    const fit = regimeFitness(trainRes.trades);
    const testRes = backtestWindow({ strategy, params, priceData, startDate: testStartDate, endDate: testEndDate, regimeBySymbol });
    const applied = applyRegimePolicy(testRes.trades, fit);
    wfExcluded += applied.excluded; wfScaled += applied.scaled;
    wfPolicyTrades.push(...applied.trades);
    const m = computeMetrics(applied.trades, { startDate: testStartDate, endDate: testEndDate });
    folds.push({
      fold: k, trainStartDate, trainEndDate, testStartDate, testEndDate,
      trainTrades: trainRes.metrics.trades, trainExpectancyR: trainRes.metrics.expectancyR,
      afterTradeCount: m.trades, afterPositive: m.trades > 0 && m.expectancyR > 0, excluded: applied.excluded, scaled: applied.scaled,
      after: slim(m),
    });
  }
  wfPolicyTrades.sort((a, b) => String(a.entryDate).localeCompare(String(b.entryDate)));
  const wfAfterMetrics = computeMetrics(wfPolicyTrades, { startDate: folds[0]?.testStartDate || split.isStartDate, endDate: folds[folds.length - 1]?.testEndDate || split.isEndDate });
  const wfStressMetrics = computeMetrics(stressTrades(wfPolicyTrades), { startDate: folds[0]?.testStartDate || split.isStartDate, endDate: folds[folds.length - 1]?.testEndDate || split.isEndDate });
  const wfRawTrades = folds.length ? null : null; void wfRawTrades;
  const positives = folds.filter((f) => f.afterPositive).length;
  const wfSummary = {
    folds: folds.length, foldsWithTrades: folds.filter((f) => f.afterTradeCount > 0).length, positiveFolds: positives,
    positiveFoldRate: folds.length ? +(positives / folds.length).toFixed(2) : 0,
    meanExpectancyR: folds.length ? +(folds.reduce((a, f) => a + (f.after?.expectancyR || 0), 0) / folds.length).toFixed(3) : 0,
    worstExpectancyR: folds.length ? Math.min(...folds.map((f) => f.after?.expectancyR || 0)) : 0,
    totalTrades: wfAfterMetrics.trades, excludedByRegime: wfExcluded, scaledByRegime: wfScaled,
    testStartDate: folds[0]?.testStartDate || null, testEndDate: folds[folds.length - 1]?.testEndDate || null,
  };

  // 4) 몬테카를로 1,000회(워크포워드 OOS+국면 스위치 거래)
  // 클러스터 부트스트랩(같은 진입월을 한 묶음으로 복원추출 — 동시 진입·시장 공통충격 상관 보존). pValue는 보수적인 클러스터 p.
  const mc = monteCarloGate(wfPolicyTrades, { runs: mcRuns, seed: MC_DEFAULTS.seed, clusterBy: 'entryMonth' });

  // 5) 게이트·등급(2차 패스에서 BH-FDR q 주입)
  // 손익분기 승률: 고정 손절·목표 구조면 R:R 공식, 정통 규칙(가변 청산)은 실현 손익비(payoff) 기반 — 게이트 하드/소프트 판정은 동일,
  // 등급 점수(100) 중 승률우위 10점 구성요소만 정확하게 보정한다(2026-12-27 정통 원형 실측).
  const beFixed = breakevenWinRatePct(params, costMarket === 'US' ? 0.23 : 0.41);
  const usePayoff = candidate.breakevenMode === 'realizedPayoff' || params.breakevenMode === 'realizedPayoff';
  const payoff = wfAfterMetrics?.payoffRatio;
  const bePayoff = usePayoff && Number.isFinite(payoff) && payoff > 0 && wfAfterMetrics.avgLossPct < 0
    ? +((Math.abs(wfAfterMetrics.avgLossPct) / (wfAfterMetrics.avgWinPct + Math.abs(wfAfterMetrics.avgLossPct))) * 100).toFixed(1)
    : undefined;
  const rr = {
    rr1: params.stopLossPct > 0 ? +(params.sellTargetPct / params.stopLossPct).toFixed(2) : null,
    rr2: params.stopLossPct > 0 ? +(params.takeProfitPct / params.stopLossPct).toFixed(2) : null,
    breakevenWinRatePct: usePayoff ? bePayoff : beFixed,
    breakevenMode: usePayoff ? 'realizedPayoff' : 'fixedRR',
  };
  const tradeSignature = tradeStreamSignature(wfPolicyTrades);
  const foldSummarySlim = folds.map(({ trainTrades, ...rest }) => rest);

  return {
    strategyId: candidate.id, name: candidate.name, family: candidate.family || params.signalType, market: candidate.market || 'ALL',
    source: candidate.source || null, thesis: candidate.thesis || '', sourceModel: candidate.sourceModel || null,
    params, riskReward: rr, tradeSignature,
    is: { trades: isMetrics.trades, metrics: slim(isMetrics) },
    walkForward: { summary: wfSummary, afterPooled: slim(wfAfterMetrics), afterStress: slim(wfStressMetrics), folds: foldSummarySlim },
    holdout: skipHoldout ? null : {
      oosStartDate: split.oosStartDate, oosEndDate: split.oosEndDate,
      raw: slim(oosRes.metrics), policy: slim(holdoutPolicyMetrics),
      regime: { fitness: holdoutFitness, excludedTrades: holdoutApplied.excluded, scaledTrades: holdoutApplied.scaled },
    },
    monteCarlo: mc,
    ...(includeTrades ? { wfTrades: wfPolicyTrades, isTrades: isRes.trades } : {}),
    // gate inputs
    _gateInputs: {
      upgradedOos: wfAfterMetrics, upgradedIs: isMetrics, upgradedTrades: [...isRes.trades, ...wfPolicyTrades],
      wfSummary, mc, stressOos: wfStressMetrics, baselineOos: null, holdoutPolicyTrades: holdoutPolicyMetrics ? holdoutPolicyMetrics.trades : null,
      holdoutExpectancyR: holdoutPolicyMetrics ? holdoutPolicyMetrics.expectancyR : null, holdoutProfitFactor: holdoutPolicyMetrics ? holdoutPolicyMetrics.profitFactor : null,
    },
  };
}

/** 후보 목록 전체 평가 → BH-FDR(누적) → 레드팀 게이트 → 등급 → 중복 통합 */
export function evaluateLoop({ candidates, priceData, benchKR, regimeBySymbol, split, wfBlocks = 3, mcRuns = 1000, priorPValues = [], formalPriorPValues = [] }) {
  const results = candidates.map((c) => evaluateCandidate({ candidate: c, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns }));
  const pv = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Math.min(1, Number(x))) : 1);
  // 1차 BH-FDR 가족 = [탐색 격자(SCAN) + 지금까지의 모든 정식 후보 + 이번 루프 후보] — 레드팀(2026-12-27) 지적 반영:
  //   후보를 IS-WF 탐색으로 골랐다면 그 탐색점도 다중검정에 넣어야 선택편향이 보정된다.
  //   참고용으로 '정식 후보만' 가족의 q(fdrQFormalOnly)도 함께 기록한다.
  const curPs = results.map((r) => pv(r.monteCarlo?.pValue));
  const allPs = [...priorPValues.map((p) => pv(p.pValue)), ...curPs];
  const allQ = benjaminiHochberg(allPs);
  const offset = priorPValues.length;
  const formalPs = [...formalPriorPValues.map((p) => pv(p.pValue)), ...curPs];
  const formalQ = benjaminiHochberg(formalPs);
  const formalOffset = formalPriorPValues.length;
  const localQ = benjaminiHochberg(curPs);

  results.forEach((r, i) => {
    r.fdrQ = allQ[offset + i];
    r.fdrQFormalOnly = formalQ[formalOffset + i];
    r.fdrQLocalLoop = localQ[i];
    r.fdrQWithScanSensitivity = allQ[offset + i];
    r.fdrTestsN = allPs.length;
    r.fdrTestsNWithScan = allPs.length;
    r.fdrTestsNFormalOnly = formalPs.length;
    const gate = redTeamGate({ ...r._gateInputs, fdrQ: allQ[offset + i] });
    const grade = gradeStrategy({
      audit: { strategyId: r.strategyId, name: r.name }, upgradedOos: r._gateInputs.upgradedOos, wfSummary: r._gateInputs.wfSummary,
      mc: r.monteCarlo, gate, riskReward: r.riskReward, consecutiveUnderperformPeriods: 0, duplicateOf: null,
    });
    r.verdict = gate.verdict; r.gatePass = gate.pass; r.blockers = gate.blockers; r.warnings = gate.warnings; r.gateChecks = gate.checks;
    r.hardCount = gate.hardCount; r.softCount = gate.softCount;
    r.score = grade.score; r.grade = grade.grade; r.status = grade.status;
    r.quarantine = grade.quarantine; r.hold = grade.hold;
    r.quarantineReasons = grade.quarantineReasons; r.holdReasons = grade.holdReasons;
    r.components = grade.components; r.winRateEdgePct = grade.winRateEdgePct;
    r.duplicateOf = null;
    delete r._gateInputs;
  });

  // 동일 거래열 중복 통합: 그룹에서 점수 최고를 대표로, 나머지는 duplicateOf (ADOPT→HOLD)
  const groups = new Map();
  for (const r of results) { if (r.tradeSignature === 'empty') continue; const arr = groups.get(r.tradeSignature) || []; arr.push(r); groups.set(r.tradeSignature, arr); }
  for (const arr of groups.values()) {
    if (arr.length < 2) continue;
    arr.sort((a, b) => b.score - a.score || String(a.strategyId).localeCompare(String(b.strategyId)));
    for (let i = 1; i < arr.length; i++) {
      const r = arr[i];
      r.duplicateOf = arr[0].strategyId;
      if (r.status === 'ADOPT') { r.status = 'HOLD'; r.hold = true; r.quarantine = false; }
      r.holdReasons = [...new Set([...(r.holdReasons || []), 'DUPLICATE_TRADE_STREAM'])];
    }
  }
  results.forEach((r) => {
    r.verifiedGrade = r.status === 'ADOPT' ? r.grade : (r.status === 'HOLD' ? `미검증(${r.grade})` : '격리');
  });
  const ranked = rankAndGrade(results.map((r) => ({ ...r })));
  const rankById = new Map(ranked.rows.map((r) => [r.strategyId, r]));
  for (const r of results) {
    const rr = rankById.get(r.strategyId);
    r.priorityRank = rr?.priorityRank ?? null;
    r.exposureTier = rr?.exposureTier ?? 'BASE';
    r.exposureWeight = rr?.exposureWeight ?? 0;
    r.observationOnly = rr?.observationOnly ?? true;
  }
  const summary = summarizeLoop(results);
  return { results, summary, allPValues: allPs };
}

export function summarizeLoop(results) {
  const counts = { ADOPT: 0, HOLD: 0, QUARANTINE: 0 };
  const grades = { A: 0, B: 0, C: 0, QUARANTINE: 0 };
  const verdicts = { ADOPT: 0, HOLD: 0, KEEP_BASELINE: 0, REJECT: 0 };
  const hard = {}, soft = {};
  let fdrBelow = 0, mcPass = 0, positive = 0, duplicate = 0;
  for (const r of results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
    verdicts[r.verdict] = (verdicts[r.verdict] || 0) + 1;
    grades[r.grade] = (grades[r.grade] || 0) + 1;
    if ((r.fdrQ ?? 1) <= 0.05) fdrBelow++;
    if (r.monteCarlo?.pass) mcPass++;
    if ((r.walkForward.afterPooled?.expectancyR || 0) > 0) positive++;
    if (r.duplicateOf) duplicate++;
    for (const b of r.blockers || []) {
      const obj = b.soft ? soft : hard;
      obj[b.code] = (obj[b.code] || 0) + 1;
    }
  }
  const withTrades = results.filter((r) => (r.walkForward.afterPooled?.trades || 0) > 0);
  const avg = (f) => (withTrades.length ? +(withTrades.reduce((a, r) => a + (Number(f(r)) || 0), 0) / withTrades.length).toFixed(3) : 0);
  return {
    total: results.length, counts, verdicts, grades, fdrBelow, mcPass, positiveExpectancy: positive, duplicates: duplicate,
    hardBlockerCounts: hard, softBlockerCounts: soft,
    pool: {
      strategiesWithTrades: withTrades.length,
      totalWfTrades: withTrades.reduce((a, r) => a + (r.walkForward.afterPooled?.trades || 0), 0),
      avgWinRatePct: avg((r) => r.walkForward.afterPooled?.winRatePct), avgProfitFactor: avg((r) => r.walkForward.afterPooled?.profitFactor),
      avgExpectancyR: avg((r) => r.walkForward.afterPooled?.expectancyR), avgMddPct: avg((r) => r.walkForward.afterPooled?.mddPct),
    },
    best: results.slice().sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 5).map((r) => ({
      id: r.strategyId, name: r.name, status: r.status, grade: r.grade, score: r.score, verdict: r.verdict,
      wfTrades: r.walkForward.afterPooled?.trades ?? 0, winRatePct: r.walkForward.afterPooled?.winRatePct ?? 0,
      profitFactor: r.walkForward.afterPooled?.profitFactor ?? null, expectancyR: r.walkForward.afterPooled?.expectancyR ?? 0,
      mddPct: r.walkForward.afterPooled?.mddPct ?? 0, mcP: r.monteCarlo?.pValue ?? 1, fdrQ: r.fdrQ ?? 1,
      holdoutTrades: r.holdout?.policy?.trades ?? 0, blockers: (r.blockers || []).map((b) => b.code),
    })),
  };
}

function appendHistory(priorPValues, results) {
  return [...priorPValues, ...results.map((r) => ({ id: r.strategyId, loop: r.loopId ?? null, pValue: r.monteCarlo?.pValue ?? 1, fdrQ: r.fdrQ, status: r.status, score: r.score }))];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const loop = Number(args.loop || 1);
  const candidatesPath = args.candidates || path.join(LAB_ROOT, 'out', 'candidates', `loop_${loop}.json`);
  const pricesPath = args.prices || path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json');
  const outDir = args.out || path.join(LAB_ROOT, 'out');
  const wfBlocks = Number(args['wf-blocks'] || 3);
  const mcRuns = Number(args['mc-runs'] || 1000);
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');

  const candidatesDoc = JSON.parse(await readFile(candidatesPath, 'utf8'));
  const candidates = Array.isArray(candidatesDoc) ? candidatesDoc : candidatesDoc.candidates || [];
  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const { priceData, benchKR, regimeKR, regimeUS, regimeBySymbol, split } = prepareMarketData(priceJson);

  const ckDir = path.join(outDir, 'checkpoints');
  await mkdir(ckDir, { recursive: true });
  const historyPath = path.join(ckDir, 'evaluated-history.json');
  let historyAll = [];
  try { historyAll = JSON.parse(await readFile(historyPath, 'utf8')); } catch { historyAll = []; }
  // 정식 후보 가족(SCAN 제외) / 탐색 격자(SCAN) 분리
  const priorAll = historyAll.filter((h) => String(h.loop) !== String(loop));
  const priorFormal = priorAll.filter((h) => h.status !== 'SCAN');
  const scans = priorAll.filter((h) => h.status === 'SCAN');

  const { results, summary, allPValues } = evaluateLoop({ candidates, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns, priorPValues: priorAll, formalPriorPValues: priorFormal });
  results.forEach((r) => { r.loopId = loop; });

  // history에는 이번 루프 신규 후보만 append (이전 항목 유지)
  const historyEntries = results.map((r) => ({ id: r.strategyId, loop, pValue: r.monteCarlo?.pValue ?? 1, fdrQ: r.fdrQ, fdrQFormalOnly: r.fdrQFormalOnly, status: r.status, score: r.score }));
  await writeFile(historyPath, JSON.stringify([...priorAll, ...historyEntries], null, 1));

  const countRegime = (rows, a, b) => { const c = { BULL: 0, SIDEWAYS: 0, BEAR: 0, HIGH_VOLATILITY: 0 }; for (const x of rows) if (x.date >= a && x.date <= b) c[x.regime] = (c[x.regime] || 0) + 1; return c; };
  const regimeOos = { KR: countRegime(regimeKR.rows, split.oosStartDate, split.oosEndDate), US: countRegime(regimeUS.rows, split.oosStartDate, split.oosEndDate) };
  const regimeIs = { KR: countRegime(regimeKR.rows, split.isStartDate, split.isEndDate), US: countRegime(regimeUS.rows, split.isStartDate, split.isEndDate) };
  const ledger = await readLedger(ledgerPath);
  const arenaCalls = (candidatesDoc.arenaCalls || []).map((c) => ({ model: c.model, tag: c.tag, costUsd: c.costUsd, finishReason: c.finishReason, at: c.at }));

  const ck = {
    loop, generatedAt: new Date().toISOString(),
    data: {
      pricesPath: path.relative(LAB_ROOT, pricesPath), priceRange: priceJson.meta?.range, priceFetchedAt: priceJson.meta?.fetchedAt,
      universeCount: priceData.universe.length, split: { ...split, benchmarkIndex: undefined },
      regime: {
        KR: { counts: regimeKR.summary.counts, current: regimeKR.summary.current },
        US: { counts: regimeUS.summary.counts, current: regimeUS.summary.current },
      },
      regimeIs, regimeOos,
    },
    constants: { costModel: COST_MODEL, gate: GATE, marketGate: MARKET_GATE, gradeCuts: GRADE_CUTS, wfBlocks, mcRuns, seed: MC_DEFAULTS.seed },
    candidatesFile: path.relative(LAB_ROOT, candidatesPath),
    candidateCount: candidates.length,
    arena: {
      models: [...new Set(arenaCalls.map((c) => c.model))], calls: arenaCalls.length,
      costUsd: +arenaCalls.reduce((a, c) => a + (Number(c.costUsd) || 0), 0).toFixed(6),
      runCallsTotal: arenaCalls.length, runCostUsd: null,
      ledgerCumulativeUsd: ledger.totalCostUsd, ledgerCalls: ledger.count, ledgerByModel: ledger.byModel,
      callDetails: arenaCalls,
    },
    fdrFamily: 'ALL evaluated tests (IS-WF SCAN grid/mutation configs + all formal loop candidates, cumulative) — primary since 2026-12-27 red-team hardening; fdrQFormalOnly reported for reference',
    fdrTestsN: allPValues.length,
    fdrTestsNWithScan: allPValues.length,
    fdrTestsNFormalOnly: priorFormal.length + candidates.length,
    fdrScanConfigs: scans.length,
    summary,
    results,
  };
  await writeFile(path.join(ckDir, `loop_${loop}.json`), JSON.stringify(ck));
  console.log(JSON.stringify({ loop, candidates: candidates.length, summary, ledger: { calls: ledger.count, totalUsd: ledger.totalCostUsd } }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
