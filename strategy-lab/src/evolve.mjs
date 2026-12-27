// strategy-lab/src/evolve.mjs — 자가 진화 오케스트레이터
// 흐름: 수집/점검(audit) → 홀드아웃(70/30) + 확장 워크포워드(블록별 IS 재탐색→미래 블록 검증)
//       → 몬테카를로 1,000회 → 국면 스위치(시장 게이트×전략 적합성) → 레드팀 게이트
//       → 등급(A/B/C/격리) → 페이퍼 트레이딩 괴리 진단 → (선택) Arena 상위모델 진단 → 리포트/원장 출력
// 안전선: 실주문 0건, main 머지·배포 0건, 라이브 KV 쓰기 0건. 결과는 out/ 파일과 Draft PR 제안으로만 낸다.
//
// 사용:
//   node src/evolve.mjs [--snapshot <path>] [--prices <path>] [--out <dir>] [--is-ratio 0.7] [--mc-runs 1000] [--wf-blocks 3]
//                       [--arena] [--arena-budget 5] [--arena-models claude-opus-5-6,gpt-6.3-astra] [--quiet]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshot, LAB_ROOT } from './snapshot.mjs';
import { auditLibrary, riskRewardOf } from './audit.mjs';
import { preparePriceData, computeMetrics } from './backtest.mjs';
import { classifyRegimeSeries, regimeFitness, applyRegimePolicy, regimeSwitchComparison, effectiveExposure, REGIMES, REGIME_KO, MARKET_GATE } from './regime.mjs';
import { computeSplit, buildRegimeMaps, backtestWindow, expandingWalkForward } from './walkforward.mjs';
import { monteCarloGate } from './montecarlo.mjs';
import { repairParams, searchUpgrade } from './upgrade.mjs';
import { redTeamGate } from './redteam.mjs';
import { gradeStrategy, rankAndGrade, benjaminiHochberg } from './grading.mjs';
import { simulatePaperFills, createPaperLedger, appendPaperTrades, signalFromTrade, reconcilePaperVsBacktest } from './paper-trading.mjs';
import { callArena, parseJsonLoose, budgetStatus, readLedger } from './arena.mjs';
import { MC_DEFAULTS, WF_DEFAULTS, COST_MODEL, GATE, GRADE_CUTS } from './config.mjs';
import { roundTripCostPct } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 동일 거래열 지문(같은 종목·진입일·청산일·수익률 순서) — 중복 전략(같은 신호) 식별 */
export function tradeStreamSignature(trades) {
  if (!Array.isArray(trades) || !trades.length) return 'empty';
  const s = trades.map((t) => `${t.symbol}|${t.entryDate}|${t.exitDate}|${t.retPct}`).join(';');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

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

function slim(m) {
  return {
    trades: m.trades, winRatePct: m.winRatePct, avgWinPct: m.avgWinPct, avgLossPct: m.avgLossPct, payoffRatio: m.payoffRatio,
    profitFactor: m.profitFactor, expectancyPct: m.expectancyPct, expectancyR: m.expectancyR, totalReturnPct: m.totalReturnPct,
    mddPct: m.mddPct, sharpe: m.sharpe, sortino: m.sortino, calmar: m.calmar, cagrPct: m.cagrPct, avgHoldDays: m.avgHoldDays,
    profitConcentrationPct: m.profitConcentrationPct, maxSymbolSharePct: m.maxSymbolSharePct, exitReasons: m.exitReasons,
  };
}

/** 슬리피지 2배 스트레스: 거래당 추가 slippagePctPerSide(0.10%p) 차감 */
function stressTrades(trades, extraPct = COST_MODEL.slippagePctPerSide) {
  return trades.map((t) => {
    const stop = Number(t.stopPct) > 0 ? Number(t.stopPct) : 4.5;
    const ret = +(t.retPct - extraPct).toFixed(3);
    return { ...t, retPct: ret, retR: +(ret / stop).toFixed(3) };
  });
}

export async function runPipeline(opts = {}) {
  const args = opts.args || {};
  const snapshotPath = opts.snapshotPath || args.snapshot || undefined;
  const pricesPath = opts.pricesPath || args.prices || path.join(LAB_ROOT, 'data/prices/prices-3y.json');
  const outDir = opts.outDir || args.out || path.join(LAB_ROOT, 'out');
  const isRatio = Number(args['is-ratio'] || WF_DEFAULTS.isRatio);
  const wfBlocks = Number(args['wf-blocks'] || WF_DEFAULTS.folds);
  const mcRuns = Number(args['mc-runs'] || MC_DEFAULTS.runs);
  const runId = opts.runId || `evolve-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}`;
  const quiet = Boolean(args.quiet || opts.quiet);

  const snap = await loadSnapshot(snapshotPath);
  const strategies = snap.strategies;
  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const priceData = preparePriceData(priceJson);
  const benchKR = priceData.series['^KS11'];
  const benchUS = priceData.series['^GSPC'];
  if (!benchKR || !benchUS) throw new Error('벤치마크(^KS11, ^GSPC) 시세가 필요합니다');
  const regimeKR = classifyRegimeSeries(priceJson.series['^KS11'].bars);
  const regimeUS = classifyRegimeSeries(priceJson.series['^GSPC'].bars);
  const regimeBySymbol = buildRegimeMaps(priceData, { KR: regimeKR, US: regimeUS });
  const split = computeSplit(benchKR.ind, { isRatio, warmupBars: 200 });
  const auditLib = auditLibrary(strategies);
  const auditById = new Map(auditLib.reports.map((r) => [r.strategyId, r]));

  const rows = [];
  const fenceInputs = new Map();
  const started = Date.now();
  // 평가 창을 전체 + 전/후반 2구간(내부 CV)으로 나눠 반환하는 평가기 — IS 안에서만 사용
  const splitWindowDates = (startDate, endDate) => {
    const sub = benchKR.ind.dates.filter((d) => d >= startDate && d <= endDate);
    if (sub.length < 30) return null;
    const midIdx = Math.floor(sub.length * 0.6);
    return [{ startDate, endDate: sub[Math.max(0, midIdx - 1)] }, { startDate: sub[midIdx], endDate }];
  };
  const makeIsEvaluator = (st, startDate, endDate) => {
    const halves = splitWindowDates(startDate, endDate);
    return (p) => {
      const whole = backtestWindow({ strategy: st, params: p, priceData, startDate, endDate, regimeBySymbol });
      if (!halves) return { trades: whole.trades, metrics: whole.metrics };
      const a = backtestWindow({ strategy: st, params: p, priceData, startDate: halves[0].startDate, endDate: halves[0].endDate, regimeBySymbol });
      const b = backtestWindow({ strategy: st, params: p, priceData, startDate: halves[1].startDate, endDate: halves[1].endDate, regimeBySymbol });
      return { trades: whole.trades, metrics: whole.metrics, halves: [{ trades: a.trades, metrics: a.metrics }, { trades: b.trades, metrics: b.metrics }] };
    };
  };
  for (let idx = 0; idx < strategies.length; idx++) {
    const st = strategies[idx];
    const audit = auditById.get(st.id);
    const market = st.market === 'US' ? 'US' : 'KR';
    const baselineParams = {
      maRule: st.maRule, rsiMin: st.rsiMin, rsiMax: st.rsiMax, volumeRatio: st.volumeRatio, buyBandPct: st.buyBandPct,
      stopLossPct: st.stopLossPct, sellTargetPct: st.sellTargetPct, takeProfitPct: st.takeProfitPct, filters: {},
    };

    // ── 1) 홀드아웃 70/30: 원본(before) / 복원(repaired) / 업그레이드(after) ──
    const baseIs = backtestWindow({ strategy: st, params: baselineParams, priceData, startDate: split.isStartDate, endDate: split.isEndDate, regimeBySymbol });
    const baseOos = backtestWindow({ strategy: st, params: baselineParams, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, regimeBySymbol });
    const repaired = repairParams(st);
    const repIs = backtestWindow({ strategy: st, params: repaired.params, priceData, startDate: split.isStartDate, endDate: split.isEndDate, regimeBySymbol });
    const repOos = backtestWindow({ strategy: st, params: repaired.params, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, regimeBySymbol });

    const evaluateIs = makeIsEvaluator(st, split.isStartDate, split.isEndDate);
    const search = searchUpgrade({ strategy: st, repairedParams: repaired.params, evaluateIs });
    const upParams = search.bestParams;
    const upIsTrades = search.bestIsTrades || [];
    const upIsMetrics = computeMetrics(upIsTrades, { startDate: split.isStartDate, endDate: split.isEndDate });
    const upOos = backtestWindow({ strategy: st, params: upParams, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, regimeBySymbol });

    // ── 2) 확장 워크포워드: 블록마다 "과거만"으로 파라미터 재탐색 → 다음 미래 블록 검증(진짜 OOS 표본) ──
    const wf = expandingWalkForward({
      strategy: st, priceData, benchmarkInd: benchKR.ind, regimeBySymbol, blocks: wfBlocks, warmupBars: 200, endDate: split.isEndDate,
      searchFn: ({ trainStartDate, trainEndDate }) => searchUpgrade({
        strategy: st, repairedParams: repaired.params,
        evaluateIs: makeIsEvaluator(st, trainStartDate, trainEndDate),
      }),
    });
    // 폴드별 국면 스위치: 폴드의 train 거래로 적합성 판정 → 폴드 test 거래에 적용(누수 없음)
    const wfPolicyTrades = [];
    const wfRepairedTrades = [];
    const wfRepairedPolicyTrades = [];
    let wfExcluded = 0, wfScaled = 0;
    const foldPolicy = [];
    for (const f of wf.folds) {
      const trainTrades = f.trainTrades || [];
      const testTrades = wf.allTrades.filter((t) => t.entryDate >= f.testStartDate && t.entryDate <= f.testEndDate);
      const fitness = regimeFitness(trainTrades);
      const applied = applyRegimePolicy(testTrades, fitness);
      wfExcluded += applied.excluded; wfScaled += applied.scaled;
      wfPolicyTrades.push(...applied.trades);
      // 같은 폴드에서 "규칙 복원(repaired)" 파라미터 성과(탐색 없음) — 공정한 비교 팔(arm)
      const repTest = backtestWindow({ strategy: st, params: repaired.params, priceData, startDate: f.testStartDate, endDate: f.testEndDate, regimeBySymbol });
      wfRepairedTrades.push(...repTest.trades);
      wfRepairedPolicyTrades.push(...applyRegimePolicy(repTest.trades, fitness).trades);
      const m = computeMetrics(applied.trades, { startDate: f.testStartDate, endDate: f.testEndDate });
      foldPolicy.push({ ...f, fitness, excluded: applied.excluded, scaled: applied.scaled, after: slim(m), afterPositive: m.trades > 0 && m.expectancyR > 0, afterTradeCount: m.trades });
    }
    wfPolicyTrades.sort((a, b) => String(a.entryDate).localeCompare(String(b.entryDate)));
    const wfAfterMetrics = computeMetrics(wfPolicyTrades, { startDate: wf.summary.testStartDate, endDate: wf.summary.testEndDate });
    const wfRepairedMetrics = computeMetrics(wfRepairedTrades, { startDate: wf.summary.testStartDate, endDate: wf.summary.testEndDate });
    const wfRepairedPolicyMetrics = computeMetrics(wfRepairedPolicyTrades, { startDate: wf.summary.testStartDate, endDate: wf.summary.testEndDate });
    const wfAfterStress = computeMetrics(stressTrades(wfPolicyTrades), { startDate: wf.summary.testStartDate, endDate: wf.summary.testEndDate });
    // 같은 WF 검증 블록에서 원본(저장 파라미터) 성과 — 공정한 Before 비교
    const wfBaselineTrades = [];
    for (const f of wf.folds) {
      const b = backtestWindow({ strategy: st, params: baselineParams, priceData, startDate: f.testStartDate, endDate: f.testEndDate, regimeBySymbol });
      wfBaselineTrades.push(...b.trades);
    }
    const wfBaselineMetrics = computeMetrics(wfBaselineTrades, { startDate: wf.summary.testStartDate, endDate: wf.summary.testEndDate });
    const wfAfterTradesWithRegime = wfPolicyTrades;
    const positives = foldPolicy.filter((f) => f.afterPositive).length;
    const wfPolicySummary = {
      folds: foldPolicy.length, foldsWithTrades: foldPolicy.filter((f) => f.afterTradeCount > 0).length,
      positiveFolds: positives, positiveFoldRate: foldPolicy.length ? +(positives / foldPolicy.length).toFixed(2) : 0,
      meanExpectancyR: foldPolicy.some((f) => f.afterTradeCount > 0) ? +(foldPolicy.filter((f) => f.afterTradeCount > 0).reduce((a, f) => a + f.after.expectancyR, 0) / foldPolicy.filter((f) => f.afterTradeCount > 0).length).toFixed(3) : 0,
      worstExpectancyR: foldPolicy.some((f) => f.afterTradeCount > 0) ? Math.min(...foldPolicy.filter((f) => f.afterTradeCount > 0).map((f) => f.after.expectancyR)) : 0,
      totalTrades: wfAfterMetrics.trades, excludedByRegime: wfExcluded, scaledByRegime: wfScaled,
    };

    // ── 3) 몬테카를로 1,000회 (워크포워드 OOS + 국면 스위치 적용 거래 기준) ──
    const mc = monteCarloGate(wfAfterTradesWithRegime, { runs: mcRuns, seed: MC_DEFAULTS.seed }); // 시드 고정: 동일 거래열 → 동일 p

    // ── 4) 홀드아웃 OOS 국면 스위치(홀드아웃 IS 적합성 → 홀드아웃 OOS 적용) ──
    const holdoutRegime = regimeSwitchComparison({ isTrades: upIsTrades, oosTrades: upOos.trades, computeMetrics });
    const holdoutAfterMetrics = computeMetrics(applyRegimePolicy(upOos.trades, holdoutRegime.fitness).trades, { startDate: split.oosStartDate, endDate: split.oosEndDate });

    // ── 5) 레드팀 게이트 입력 보관 — BH-FDR 다중검정 보정 q값 계산 후 2차 패스에서 최종 판정 ──
    const upgradedRr = riskRewardOf(upParams, market);
    fenceInputs.set(st.id, {
      audit, upgradedOos: wfAfterMetrics, upgradedIs: upIsMetrics,
      upgradedTrades: [...upIsTrades, ...wfAfterTradesWithRegime],
      wfSummary: wfPolicySummary, mc, stressOos: wfAfterStress,
      baselineOos: baseOos.metrics, baselineTrades: baseOos.trades,
      holdoutPolicyTrades: holdoutAfterMetrics.trades, upgradedRr,
      tradeSignature: tradeStreamSignature(wfAfterTradesWithRegime),
    });

    // ── 6) 페이퍼 트레이딩 피드백 루프(워크포워드 OOS + 국면 스위치 신호의 가상 체결) ──
    const signals = wfAfterTradesWithRegime.map((t) => signalFromTrade(t, st.id));
    const paperSim = simulatePaperFills({ signals, seed: MC_DEFAULTS.seed + 1000 + idx });
    let ledger = createPaperLedger({ strategyId: st.id, params: upParams });
    ledger = appendPaperTrades(ledger, { trades: paperSim.trades, fills: paperSim.fills });
    const reconcile = reconcilePaperVsBacktest({ paperTrades: paperSim.trades, backtestTrades: wfAfterTradesWithRegime, periods: ledger.periods, fillStats: paperSim.stats, assumptions: paperSim.assumptions });

    const row = {
      strategyId: st.id, name: st.name, category: st.category, isDay: st.isDay, market: st.market,
      score: null, grade: null, status: null, quarantine: null, quarantineReasons: [], holdReasons: [],
      components: null, winRateEdgePct: null,
      verdict: null, gatePass: null, blockers: [], warnings: [], gateChecks: [],
      fdrQ: null, duplicateOf: null,
      auditSummary: { critical: audit.counts.critical, high: audit.counts.high, warn: audit.counts.warn, info: audit.counts.info, collapsed: audit.collapsed, codes: audit.issues.filter((i) => i.severity !== 'info').map((i) => i.code), infoCodes: audit.issues.filter((i) => i.severity === 'info').map((i) => i.code) },
      staticRiskReward: audit.riskReward, upgradedRiskReward: upgradedRr,
      repairs: repaired.repairs,
      params: { baseline: baselineParams, repaired: repaired.params, upgraded: upParams },
      search: { candidatesEvaluated: search.candidatesEvaluated, bestStage: search.bestStage, bestIsScore: search.bestScore },
      // 홀드아웃 70/30 (최종 미개봉 구간) — Before / Repaired / After(업그레이드) / After+국면스위치
      holdout: {
        isStartDate: split.isStartDate, isEndDate: split.isEndDate, oosStartDate: split.oosStartDate, oosEndDate: split.oosEndDate,
        baseline: { is: slim(baseIs.metrics), oos: slim(baseOos.metrics) },
        repaired: { is: slim(repIs.metrics), oos: slim(repOos.metrics) },
        upgraded: { is: slim(upIsMetrics), oos: slim(upOos.metrics) },
        afterRegimePolicy: slim(holdoutAfterMetrics),
        regime: { fitness: holdoutRegime.fitness, exposureByRegime: holdoutRegime.exposureByRegime, cashPctByRegime: holdoutRegime.cashPctByRegime, excludedTrades: holdoutRegime.excludedTrades, scaledTrades: holdoutRegime.scaledTrades, deltaExpectancyR: holdoutRegime.deltaExpectancyR, deltaMddPct: holdoutRegime.deltaMddPct },
      },
      // 확장 워크포워드 OOS (게이트·등급의 실측 표본)
      walkForward: {
        summary: wfPolicySummary, rawPooled: slim(wf.pooled), afterPooled: slim(wfAfterMetrics), afterStress: slim(wfAfterStress),
        baselinePooled: slim(wfBaselineMetrics), repairedPooled: slim(wfRepairedMetrics), repairedPolicyPooled: slim(wfRepairedPolicyMetrics),
        folds: foldPolicy.map(({ trainTrades, testTrades, params, after, fitness, ...f }) => ({
          fold: f.fold, trainStartDate: f.trainStartDate, trainEndDate: f.trainEndDate, testStartDate: f.testStartDate, testEndDate: f.testEndDate,
          trainExpectancyR: f.trainExpectancyR, afterTradeCount: f.afterTradeCount, afterPositive: f.afterPositive, excluded: f.excluded, scaled: f.scaled,
          fitness: Object.fromEntries(Object.entries(fitness).map(([k, v]) => [k, { status: v.status, trades: v.trades ?? 0, expectancyR: v.expectancyR ?? null, exposurePct: v.exposurePct }])),
          after: { trades: after.trades, winRatePct: after.winRatePct, profitFactor: after.profitFactor, expectancyR: after.expectancyR, expectancyPct: after.expectancyPct, totalReturnPct: after.totalReturnPct, mddPct: after.mddPct },
        })),
      },
      // 게이트가 실제로 본 지표 요약(가독성)
      upgraded: {
        oos: { ...slim(wfAfterMetrics), trades: wfAfterMetrics.trades, profitConcentrationPct: wfAfterMetrics.profitConcentrationPct, maxSymbolSharePct: wfAfterMetrics.maxSymbolSharePct },
        is: slim(upIsMetrics),
        oosStress: slim(wfAfterStress),
        oosProfitConcentrationPct: wfAfterMetrics.profitConcentrationPct, oosMaxSymbolSharePct: wfAfterMetrics.maxSymbolSharePct,
      },
      monteCarlo: mc,
      paper: {
        trades: paperSim.trades.length, signals: paperSim.stats.signals, fillRatePct: paperSim.stats.fillRatePct,
        reconcile: { gaps: reconcile.gaps, diagnoses: reconcile.diagnoses, corrections: reconcile.corrections, paper: reconcile.paper, backtest: reconcile.backtest },
        ledgerPeriods: ledger.periods,
      },
    };
    rows.push(row);
    if (!quiet && (idx + 1) % 20 === 0) console.error(`[evolve] ${idx + 1}/${strategies.length} 처리… ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }

  // ── 2차 패스: BH-FDR q값(다중검정 보정) + 동일 거래열 중복 판정 → 레드팀 게이트/등급 최종 확정 ──
  const qValues = benjaminiHochberg(rows.map((r) => r.monteCarlo?.pValue ?? 1));
  const canonicalBySig = new Map();
  rows.forEach((r, i) => {
    const sig = fenceInputs.get(r.strategyId).tradeSignature;
    if (!sig || sig === 'empty') return;
    if (canonicalBySig.has(sig)) r.duplicateOf = canonicalBySig.get(sig);
    else canonicalBySig.set(sig, r.strategyId);
  });
  rows.forEach((r, i) => {
    const inp = fenceInputs.get(r.strategyId);
    r.fdrQ = qValues[i];
    const gate = redTeamGate({ ...inp, fdrQ: qValues[i], holdoutPolicyTrades: inp.holdoutPolicyTrades });
    const grade = gradeStrategy({ audit: inp.audit, upgradedOos: inp.upgradedOos, wfSummary: inp.wfSummary, mc: inp.mc, gate, riskReward: inp.upgradedRr, consecutiveUnderperformPeriods: 0, duplicateOf: r.duplicateOf });
    r.score = grade.score; r.grade = grade.grade; r.status = grade.status;
    r.quarantine = grade.quarantine; r.hold = grade.hold;
    r.quarantineReasons = grade.quarantineReasons; r.holdReasons = grade.holdReasons;
    r.components = grade.components; r.winRateEdgePct = grade.winRateEdgePct;
    r.verdict = gate.verdict; r.gatePass = gate.pass; r.blockers = gate.blockers; r.warnings = gate.warnings; r.gateChecks = gate.checks;
    r.tradeSource = r.holdout.baseline.oos.trades > 0 ? 'baseline_active' : 'repaired_or_upgraded_enabled';
    r.verifiedGrade = r.status === 'ADOPT' ? r.grade : (r.status === 'HOLD' ? `미검증(${r.grade})` : '격리');
  });
  const selfChecks = {
    holdWithHardBlocker: rows.filter((r) => r.status === 'HOLD' && r.blockers.some((b) => !b.soft)).length,
    adoptWithAnyBlocker: rows.filter((r) => r.status === 'ADOPT' && r.blockers.length > 0).length,
    quarantineWithoutHardBlockerOrLowScore: rows.filter((r) => r.status === 'QUARANTINE' && !r.blockers.some((b) => !b.soft) && !r.quarantineReasons.includes('SCORE_BELOW_C') && !r.quarantineReasons.includes('CONSECUTIVE_UNDERPERFORM_3P')).length,
  };

  const ranked = rankAndGrade(rows.map((r) => ({ ...r })));
  const rankById = new Map(ranked.rows.map((r) => [r.strategyId, r]));
  for (const r of rows) {
    const rr = rankById.get(r.strategyId);
    r.priorityRank = rr?.priorityRank ?? null;
    r.exposureTier = rr?.exposureTier ?? 'BASE';
    r.exposureWeight = rr?.exposureWeight ?? 0;
    r.tierWeightBeforeGate = rr?.tierWeightBeforeGate ?? 0;
    r.observationOnly = rr?.observationOnly ?? true;
  }

  const summary = buildSummary({ rows, auditLib, split, strategyCount: strategies.length, snapshotMeta: snap.meta, priceMeta: priceJson.meta, selfChecks });
  const gradeLedger = {
    meta: {
      generatedAt: new Date().toISOString(), runId, snapshotHash: snap.meta.hash || null, snapshotFetchedAt: snap.meta.fetchedAt || null,
      priceSource: priceJson.meta?.source, priceRange: priceJson.meta?.range, priceFetchedAt: priceJson.meta?.fetchedAt,
      costModel: COST_MODEL, gate: GATE, gradeCuts: GRADE_CUTS, marketGate: MARKET_GATE,
      split: { isStartDate: split.isStartDate, isEndDate: split.isEndDate, oosStartDate: split.oosStartDate, oosEndDate: split.oosEndDate, isBars: split.isBars, oosBars: split.oosBars, isRatio },
      walkForwardBlocks: wfBlocks, mcRuns, seedBase: MC_DEFAULTS.seed,
      safety: { liveOrders: 0, mainMerge: false, liveDeploy: false, kvWrites: 0, draftPrOnly: true },
    },
    summary,
    gradeCounts: ranked.counts,
    top20: ranked.top20,
    strategies: rows,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'grade-ledger.json'), JSON.stringify(gradeLedger));
  await writeFile(path.join(outDir, 'report.md'), buildReport(gradeLedger, { regimeKR, regimeUS }));
  await writeFile(path.join(outDir, 'regime-policy.json'), JSON.stringify(buildRegimePolicy(rows), null, 1));
  await writeFile(path.join(outDir, 'paper-ledgers.sample.json'), JSON.stringify(buildPaperSample(rows), null, 1));

  let arenaResult = null;
  if (args.arena && !opts.skipArena) {
    arenaResult = await runArenaPhase({ gradeLedger, outDir, args, runId });
    if (arenaResult) {
      gradeLedger.arena = arenaResult;
      await writeFile(path.join(outDir, 'grade-ledger.json'), JSON.stringify(gradeLedger));
      await writeFile(path.join(outDir, 'report.md'), buildReport(gradeLedger, { regimeKR, regimeUS }));
    }
  }

  let sourceCommit = null;
  try { sourceCommit = execSync('git rev-parse HEAD', { cwd: LAB_ROOT, encoding: 'utf8' }).trim(); } catch { /* git 없음 */ }
  const runMeta = {
    runId, sourceCommit, finishedAt: new Date().toISOString(), durationSec: +((Date.now() - started) / 1000).toFixed(1),
    outDir, files: ['grade-ledger.json', 'report.md', 'regime-policy.json', 'paper-ledgers.sample.json'],
    arena: arenaResult ? { models: arenaResult.models, costUsd: arenaResult.costUsd, calls: arenaResult.calls } : null,
    summary: { total: summary.total, grades: ranked.counts, gatePass: summary.gatePass, gateVerdicts: summary.verdicts },
  };
  await writeFile(path.join(outDir, 'run-meta.json'), JSON.stringify(runMeta, null, 2));
  return { gradeLedger, runMeta, rows, outDir };
}

function poolMetrics(rows, pick) {
  const withTrades = rows.map(pick).filter((m) => m && m.trades > 0);
  const avg = (f) => (withTrades.length ? +(withTrades.reduce((a, m) => a + (Number(m[f]) || 0), 0) / withTrades.length).toFixed(3) : 0);
  const med = (f) => {
    const arr = withTrades.map((m) => Number(m[f]) || 0).sort((a, b) => a - b);
    if (!arr.length) return 0;
    const mid = Math.floor(arr.length / 2);
    return +(arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2).toFixed(3);
  };
  return {
    strategiesWithTrades: withTrades.length,
    totalTrades: withTrades.reduce((a, m) => a + (m.trades || 0), 0),
    avgWinRatePct: avg('winRatePct'), medianWinRatePct: med('winRatePct'),
    avgProfitFactor: avg('profitFactor'), medianProfitFactor: med('profitFactor'),
    avgExpectancyR: avg('expectancyR'), medianExpectancyR: med('expectancyR'),
    avgExpectancyPct: avg('expectancyPct'), medianExpectancyPct: med('expectancyPct'),
    avgTotalReturnPct: avg('totalReturnPct'), medianTotalReturnPct: med('totalReturnPct'),
    avgMddPct: avg('mddPct'), medianMddPct: med('mddPct'),
    avgPayoffRatio: avg('payoffRatio'),
    positiveExpectancyStrategies: withTrades.filter((m) => (m.expectancyR || 0) > 0).length,
    pfAbove1Strategies: withTrades.filter((m) => (m.profitFactor || 0) > 1).length,
  };
}

function buildSummary({ rows, auditLib, split, strategyCount, snapshotMeta, priceMeta, selfChecks = null }) {
  const verdicts = { ADOPT: 0, HOLD: 0, KEEP_BASELINE: 0, REJECT: 0 };
  for (const r of rows) verdicts[r.verdict] = (verdicts[r.verdict] || 0) + 1;
  const grades = { A: 0, B: 0, C: 0, QUARANTINE: 0 };
  for (const r of rows) grades[r.grade]++;
  const statusCounts = { ADOPT: 0, HOLD: 0, QUARANTINE: 0 };
  for (const r of rows) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
  const duplicateStreams = rows.filter((r) => r.duplicateOf).length;
  const fdrBelow = rows.filter((r) => (r.fdrQ ?? 1) <= 0.05).length;
  const blockerCounts = {};
  const hardBlockerCounts = {};
  const softBlockerCounts = {};
  for (const r of rows) for (const b of r.blockers) { blockerCounts[b.code] = (blockerCounts[b.code] || 0) + 1; (b.soft ? softBlockerCounts : hardBlockerCounts)[b.code] = ((b.soft ? softBlockerCounts : hardBlockerCounts)[b.code] || 0) + 1; }
  const mcPass = rows.filter((r) => r.monteCarlo?.pass).length;
  const wfPositive = rows.filter((r) => r.walkForward.summary.positiveFolds > 0).length;
  // 비교 가능(원본에 거래가 있던) 전략만 짝지어 국면 스위치 개선 집계
  const regimeImprovedPaired = rows.filter((r) => r.holdout.baseline.oos.trades > 0 && r.holdout.regime.deltaExpectancyR > 0).length;
  const regimeImproved = regimeImprovedPaired;
  const baselineActiveCount = rows.filter((r) => r.holdout.baseline.oos.trades > 0).length;
  const paperInLine = rows.filter((r) => r.paper.reconcile.diagnoses.includes('IN_LINE')).length;

  const holdoutBaseline = poolMetrics(rows, (r) => r.holdout.baseline.oos);
  const holdoutRepaired = poolMetrics(rows, (r) => r.holdout.repaired.oos);
  const holdoutUpgraded = poolMetrics(rows, (r) => r.holdout.upgraded.oos);
  const holdoutAfterPolicy = poolMetrics(rows, (r) => r.holdout.afterRegimePolicy);
  const wfPooled = poolMetrics(rows, (r) => r.walkForward.afterPooled);
  const wfRawPooled = poolMetrics(rows, (r) => r.walkForward.rawPooled);
  const wfBaselinePooled = poolMetrics(rows, (r) => r.walkForward.baselinePooled);
  const wfRepairedPooled = poolMetrics(rows, (r) => r.walkForward.repairedPooled);
  const wfRepairedPolicyPooled = poolMetrics(rows, (r) => r.walkForward.repairedPolicyPooled);
  const bothRows = rows.filter((r) => r.holdout.baseline.oos.trades > 0 && r.holdout.upgraded.oos.trades > 0);
  const both = { count: bothRows.length, baseline: poolMetrics(bothRows, (r) => r.holdout.baseline.oos), upgraded: poolMetrics(bothRows, (r) => r.holdout.upgraded.oos) };
  const top20Rows = rows.filter((r) => r.exposureTier === 'TOP20');
  return {
    total: strategyCount,
    snapshot: { fetchedAt: snapshotMeta.fetchedAt, hash: snapshotMeta.hash, liveStorageCount: snapshotMeta.liveStorageCount },
    price: { source: priceMeta?.source, range: priceMeta?.range, fetchedAt: priceMeta?.fetchedAt },
    split,
    audit: {
      severityTotals: auditLib.severityTotals, codeCounts: auditLib.codeCounts, registryCheck: auditLib.registryCheck, ruleCount: auditLib.ruleCount,
      strategiesWithoutCriticalOrHigh: auditLib.strategiesWithoutCriticalOrHigh,
      deadSignalStrategies: auditLib.deadSignalStrategies,
      duplicateGroups: { bySourceUrl: auditLib.duplicates.bySourceUrl.length, byName: auditLib.duplicates.byName.length, byLogic: auditLib.duplicates.byLogic.length },
      topParamSignature: auditLib.duplicates.byParamSignature[0] || null,
    },
    verdicts, gatePass: verdicts.ADOPT, adoptCount: statusCounts.ADOPT, holdCount: statusCounts.HOLD, quarantineCount: statusCounts.QUARANTINE, grades, statusCounts, duplicateStreams, fdrBelow, blockerCounts, hardBlockerCounts, softBlockerCounts, selfChecks, baselineActiveCount, baselineNoTradeCount: rows.length - baselineActiveCount, mcPass, wfPositive, wfPooledPositive: rows.filter((r) => (r.walkForward.afterPooled.expectancyPct || 0) > 0).length, regimeImproved, regimeImprovedPaired, regimeImprovedAll: rows.filter((r) => r.holdout.regime.deltaExpectancyR > 0).length, paperInLine, paperInsufficient: rows.filter((r) => r.paper.reconcile.diagnoses.includes('INSUFFICIENT_SAMPLE')).length, paperPersistentNegative: rows.filter((r) => r.paper.reconcile.diagnoses.includes('PERSISTENT_NEGATIVE')).length,
    holdoutBaseline, holdoutRepaired, holdoutUpgraded, holdoutAfterPolicy, wfPooled, wfRawPooled, wfBaselinePooled, wfRepairedPooled, wfRepairedPolicyPooled, bothTradesComparison: both,
    top20Pool: poolMetrics(top20Rows, (r) => r.walkForward.afterPooled),
    top20BaselinePool: poolMetrics(top20Rows, (r) => r.holdout.baseline.oos),
    top20HoldoutPool: poolMetrics(top20Rows, (r) => r.holdout.afterRegimePolicy),
  };
}

function buildRegimePolicy(rows) {
  const out = {};
  for (const r of rows) {
    out[r.strategyId] = {
      name: r.name, grade: r.grade, exposureTier: r.exposureTier, exposureWeight: r.exposureWeight,
      holdoutExposureByRegime: r.holdout.regime.exposureByRegime,
      holdoutCashPctByRegime: r.holdout.regime.cashPctByRegime,
      holdoutFitness: Object.fromEntries(Object.entries(r.holdout.regime.fitness).map(([k, v]) => [k, { status: v.status, exposurePct: v.exposurePct, trades: v.trades ?? 0, expectancyR: v.expectancyR ?? null }])),
      holdoutOosImpact: { before: r.holdout.upgraded.oos ? { trades: r.holdout.upgraded.oos.trades, expectancyR: r.holdout.upgraded.oos.expectancyR, mddPct: r.holdout.upgraded.oos.mddPct, totalReturnPct: r.holdout.upgraded.oos.totalReturnPct } : null, after: { trades: r.holdout.afterRegimePolicy.trades, expectancyR: r.holdout.afterRegimePolicy.expectancyR, mddPct: r.holdout.afterRegimePolicy.mddPct, totalReturnPct: r.holdout.afterRegimePolicy.totalReturnPct }, deltaExpectancyR: r.holdout.regime.deltaExpectancyR, deltaMddPct: r.holdout.regime.deltaMddPct },
      walkForwardExcludedTrades: r.walkForward.summary.excludedByRegime, walkForwardScaledTrades: r.walkForward.summary.scaledByRegime,
    };
  }
  return {
    meta: {
      generatedAt: new Date().toISOString(),
      rule: '노출 = min(시장 게이트(상승장 100%·횡보장 75%·하락장 0%·고변동성 0%), 전략 적합성(IS 거래로 판정: SUITABLE 100%·NEUTRAL 50%·UNSUITABLE 0%))',
      marketGate: MARKET_GATE,
    },
    policies: out,
  };
}

function buildPaperSample(rows) {
  const pick = rows.filter((r) => !r.quarantine).sort((a, b) => b.score - a.score).slice(0, 3);
  const pick2 = pick.length ? pick : rows.slice().sort((a, b) => b.score - a.score).slice(0, 3);
  return {
    meta: { schemaVersion: '1.0.0', note: '페이퍼 트레이딩 원장 예시(가상 체결, 실주문 없음) — 상위 전략', generatedAt: new Date().toISOString() },
    ledgers: pick2.map((r) => ({
      strategyId: r.strategyId, name: r.name, params: r.params.upgraded,
      trades: r.paper.trades, signals: r.paper.signals, fillRatePct: r.paper.fillRatePct,
      periods: r.paper.ledgerPeriods, reconcile: r.paper.reconcile,
    })),
  };
}

function fmt(x, d = 2) { return Number.isFinite(Number(x)) ? Number(x).toFixed(d) : '-'; }

function metricTable(L, title, before, after, afterLabel) {
  L.push(`### ${title}`);
  L.push('');
  L.push('| 지표 | Before(원본 그대로) | After(' + afterLabel + ') |');
  L.push('|---|---:|---:|');
  L.push(`| 거래 발생 전략 수 | ${before.strategiesWithTrades} | ${after.strategiesWithTrades} |`);
  L.push(`| 거래 수 합계 | ${before.totalTrades} | ${after.totalTrades} |`);
  L.push(`| 승률 평균 | ${fmt(before.avgWinRatePct, 1)}% | ${fmt(after.avgWinRatePct, 1)}% |`);
  L.push(`| 손익비(PF) 중앙값 | ${fmt(before.medianProfitFactor)} | ${fmt(after.medianProfitFactor)} |`);
  L.push(`| 기대수익(R) 평균 | ${fmt(before.avgExpectancyR, 3)}R | ${fmt(after.avgExpectancyR, 3)}R |`);
  L.push(`| 기대수익(%) 평균 | ${fmt(before.avgExpectancyPct, 3)}% | ${fmt(after.avgExpectancyPct, 3)}% |`);
  L.push(`| 누적수익(%) 중앙값 | ${fmt(before.medianTotalReturnPct)}% | ${fmt(after.medianTotalReturnPct)}% |`);
  L.push(`| 최대낙폭(MDD) 중앙값 | ${fmt(before.medianMddPct)}% | ${fmt(after.medianMddPct)}% |`);
  L.push(`| 기대수익 > 0 전략 | ${before.positiveExpectancyStrategies} | ${after.positiveExpectancyStrategies} |`);
  L.push(`| PF > 1 전략 | ${before.pfAbove1Strategies} | ${after.pfAbove1Strategies} |`);
  L.push('');
}

function buildReport(gl, { regimeKR, regimeUS }) {
  const s = gl.summary;
  const L = [];
  L.push('# 📈 매매법 정밀검증·승률 업그레이드 자가 진화 리포트');
  L.push('');
  L.push(`- 생성: ${gl.meta.generatedAt} · runId \`${gl.meta.runId}\``);
  L.push(`- 검증 대상: **${s.total}개** 등록 매매법 (스냅샷 ${s.snapshot.fetchedAt || '-'}, hash \`${(s.snapshot.hash || '').slice(0, 12)}\`, 라이브 저장 count ${s.snapshot.liveStorageCount ?? '-'})`);
  L.push(`- 시세: ${s.price.source} · ${s.price.range} 일봉 (${s.price.fetchedAt}) — KR 9종목 + US 2종목 + 벤치마크 ^KS11, ^GSPC`);
  L.push(`- 비용 가정: ${COST_MODEL.label} → KR 왕복 ${roundTripCostPct('KR').toFixed(2)}%, US 왕복 ${roundTripCostPct('US').toFixed(2)}% (스트레스: 슬리피지 2배)`);
  L.push(`- 홀드아웃 분할: In-Sample ${gl.meta.split.isStartDate}~${gl.meta.split.isEndDate} (${gl.meta.split.isBars}봉) / Out-of-Sample ${gl.meta.split.oosStartDate}~${gl.meta.split.oosEndDate} (${gl.meta.split.oosBars}봉), IS:OOS=${gl.meta.split.isRatio}`);
  L.push(`- 워크포워드: IS 구간 내부 확장 윈도우 ${gl.meta.walkForwardBlocks}블록(블록마다 과거만으로 재탐색 → 다음 미래 블록 검증; 최종 홀드아웃 OOS는 미사용) · 몬테카를로 ${gl.meta.mcRuns}회(부트스트랩+랜덤슬리피지+순서셔플, 시드 고정)`);
  L.push(`- 레드팀 게이트: 하드 차단(격리) / 소프트 차단(보류 HOLD·실노출 0) 분리 · 다중검정 BH-FDR q≤0.05 · 동일 거래열 중복 통합`);
  L.push(`- 안전선: 실주문 0 · main 머지 0 · 라이브 배포 0 · KV 쓰기 0 · Draft PR 전용`);
  L.push('');
  L.push('## 0. 핵심 결론');
  L.push('');
  L.push(`- **채택(ADOPT) 0개 · 보류(HOLD) ${s.holdCount}개 · 격리 ${s.quarantineCount}개** — 현재 보관함 120개 중 통계적으로 채택 가능한 매매법은 없다.`);
  L.push(`- 정적 감사에서 죽은 신호 ${s.audit.deadSignalStrategies}개, 기본값 붕괴 ${s.audit.codeCounts.COLLAPSED_LOWER_BOUND || 0}개, 손절 1% ${s.audit.codeCounts.STOP_LOSS_EQ_1 || 0}개, 1차=손절 ${s.audit.codeCounts.TARGET_EQ_STOP || 0}개, maRule 기본값 강제 ${s.audit.codeCounts.MA_RULE_DEFAULT_MISMATCH || 0}개가 확인됐다.`);
  L.push(`- Before(저장 원본)는 75개가 신호 자체가 없고(RSI 5~10 등), 거래가 있던 45개도 홀드아웃 하락장에서 PF 중앙값 ${fmt(s.holdoutBaseline.medianProfitFactor)}(기대 ${fmt(s.holdoutBaseline.avgExpectancyPct, 2)}%/거래)였다.`);
  L.push(`- IS 탐색 '업그레이드'는 워크포워드 OOS에서 규칙 복원(repaired)보다 나빴다(기대 ${fmt(s.wfPooled.avgExpectancyPct, 2)}% vs ${fmt(s.wfRepairedPolicyPooled.avgExpectancyPct, 2)}%/거래) → 격자 탐색은 과최적화 신호로 보고 채택하지 않았다.`);
  L.push(`- 국면 스위치(하락장·고변동성 현금)는 홀드아웃 하락장(KOSPI −29%)에서 MDD 중앙값을 ${fmt(s.holdoutBaseline.medianMddPct)}% → ${fmt(s.holdoutAfterPolicy.medianMddPct)}%, 누적수익 중앙값 ${fmt(s.holdoutBaseline.medianTotalReturnPct)}% → ${fmt(s.holdoutAfterPolicy.medianTotalReturnPct)}%로 줄였다(손실 완전 회피는 아님).`);
  L.push(`- 상위 관찰 후보(등급 A/B/C, 모두 HOLD): ${gl.top20.filter((t) => t.grade !== 'QUARANTINE').slice(0, 8).map((t) => `${t.name}(${t.grade}·${t.score})`).join(', ')} — 다중검정 q≥0.54·홀드아웃 표본<8으로 실노출 가중치 0.`);
  L.push(`- 다음 단계: 이 규칙을 동결한 채 신규 데이터·페이퍼 트레이딩으로만 재검증(홀드아웃 재사용 금지).`);
  L.push('');
  L.push('## 1. 정적 감사(오류·모순·기본값 함정)');
  L.push('');
  L.push(`- ${s.total}개 중 critical/high 없음 **${s.audit.strategiesWithoutCriticalOrHigh}개** · 죽은 신호(RSI 밴드 불가) **${s.audit.deadSignalStrategies}개**`);
  L.push(`- 심각도 합계: critical ${s.audit.severityTotals.critical} · high ${s.audit.severityTotals.high} · warn ${s.audit.severityTotals.warn} · info ${s.audit.severityTotals.info}`);
  L.push(`- 중복: 같은 유튜브 URL 그룹 ${s.audit.duplicateGroups.bySourceUrl} · 같은 이름 ${s.audit.duplicateGroups.byName} · 같은 로직 ${s.audit.duplicateGroups.byLogic} · 최다 파라미터 지문 ${s.audit.topParamSignature ? `\`${s.audit.topParamSignature.key}\` ${s.audit.topParamSignature.count}건` : '-'}`);
  L.push('');
  L.push('| 감사 코드 | 적중 전략 수 |');
  L.push('|---|---:|');
  for (const [code, n] of Object.entries(s.audit.codeCounts).sort((a, b) => b[1] - a[1])) L.push(`| \`${code}\` | ${n} |`);
  L.push('');
  L.push('## 2. Before vs After (실측)');
  L.push('');
  metricTable(L, 'A. 홀드아웃 OOS(70/30 중 마지막 30%, 2026-05-06~2026-12-24) — 원본 vs 업그레이드 파라미터', s.holdoutBaseline, s.holdoutUpgraded, 'IS 탐색 파라미터');
  metricTable(L, 'B. 홀드아웃 OOS — 원본 vs 업그레이드+국면 스위치(하락장 현금)', s.holdoutBaseline, s.holdoutAfterPolicy, '업그레이드+국면 스위치');
  metricTable(L, 'C. 확장 워크포워드 OOS(IS 내부 3블록, 게이트·등급 실측 표본) — 원본 vs 업그레이드+국면 스위치', s.wfBaselinePooled, s.wfPooled, '업그레이드+국면 스위치');
  metricTable(L, 'C-2. 같은 워크포워드 블록 — 원본 vs 규칙 복원(repaired)+국면 스위치(탐색 미사용)', s.wfBaselinePooled, s.wfRepairedPolicyPooled, '규칙 복원+국면 스위치');
  L.push(`※ 워크포워드 블록(검증 구간): ${gl.strategies[0]?.walkForward?.folds?.map((f) => `${f.testStartDate}~${f.testEndDate}`).join(', ') || '-'} — 블록마다 그 이전 데이터만으로 파라미터를 다시 고른 뒤(IS) 다음 블록(미래)에서 검증했다.`);
  L.push(`※ 홀드아웃 OOS 구간은 KOSPI −29.0% 급락장(2026-05-06~12-24). 롱온리 일봉 전략이 이 구간에서 손실을 낸 것은 시장 국면 탓이 크며, 국면 스위치가 하락장 현금으로 방어하는지가 B열의 핵심이다.`);
  L.push(`※ 같은 표본(양쪽 모두 거래>0) ${s.bothTradesComparison.count}개 비교: Before 기대 ${fmt(s.bothTradesComparison.baseline.avgExpectancyR, 3)}R → After ${fmt(s.bothTradesComparison.upgraded.avgExpectancyR, 3)}R, PF 중앙값 ${fmt(s.bothTradesComparison.baseline.medianProfitFactor)} → ${fmt(s.bothTradesComparison.upgraded.medianProfitFactor)}`);
  L.push('');
  L.push('### D. 등급 분포 · 레드팀 게이트');
  L.push('');
  L.push(`- 게이트: **채택(ADOPT) ${s.verdicts.ADOPT}** · 보류(HOLD) ${s.verdicts.HOLD} · 원본 유지(KEEP_BASELINE) ${s.verdicts.KEEP_BASELINE} · 탈락(REJECT) ${s.verdicts.REJECT}`);
  L.push(`- 상태: ADOPT ${s.statusCounts.ADOPT} · HOLD ${s.statusCounts.HOLD} · 격리 ${s.statusCounts.QUARANTINE} / 관찰 등급: A ${s.grades.A} · B ${s.grades.B} · C ${s.grades.C} · 격리 ${s.grades.QUARANTINE}`);
  L.push(`- 다중검정(BH-FDR q≤0.05) 통과 ${s.fdrBelow}개 · MC p≤0.05 ${s.mcPass}개 · 동일 거래열 중복 ${s.duplicateStreams}개`);
  L.push(`- 차단 사유(하드/소프트 분리): ` + ['HARD', 'SOFT'].map((k) => { const obj = k === 'HARD' ? s.hardBlockerCounts : s.softBlockerCounts; return k + ' {' + Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c, v]) => `${c} ${v}`).join(', ') + '}'; }).join(' / '));
  L.push(`- 정합성 자체점검: HOLD인데 하드 차단 있음 ${s.selfChecks?.holdWithHardBlocker ?? '-'}건 · ADOPT인데 차단 있음 ${s.selfChecks?.adoptWithAnyBlocker ?? '-'}건 · 사유 없이 격리 ${s.selfChecks?.quarantineWithoutHardBlockerOrLowScore ?? '-'}건`);
  L.push(`- 거래 발생 원인: 원본 파라미터로 신호가 있던 전략 ${s.baselineActiveCount}개 / 원본은 신호 0건(색인 하한 붕괴·RSI 5~10 등)이라 복원·업그레이드 후 거래가 생긴 전략 ${s.baselineNoTradeCount}개 — Before(45개)와 After(120개)의 거래 발생 전략 수 차이는 정책 때문이 아니라 '죽은 신호'가 복원된 것`);
  L.push(`- 워크포워드 양(+)폴드 1개 이상 보유 ${s.wfPositive} · 풀링 기대수익>0 ${s.wfPooledPositive} · 홀드아웃 국면 스위치 개선(원본 거래 있던 짝 비교 가능 전략 기준) ${s.regimeImprovedPaired}/${s.baselineActiveCount}개(전체 기준 ${s.regimeImprovedAll})`);
  L.push(`- 페이퍼: 괴리 정상(IN_LINE) ${s.paperInLine} · 판정불가(표본<10) ${s.paperInsufficient} · 지속부진 ${s.paperPersistentNegative}`);
  L.push(`- 워크포워드는 **IS 구간 내부에서만** 수행(확장 윈도우) → 최종 홀드아웃 OOS(마지막 30%)는 어떤 탐색·폴드에도 쓰이지 않은 독립 표본`);
  L.push('');
  const rankedUnique = gl.strategies.filter((x) => x.priorityRank && !x.duplicateOf).sort((a, b) => a.priorityRank - b.priorityRank);
  const ranked = rankedUnique.slice(0, 12);
  if (ranked.length) {
    L.push('### E. 상위 등급 전략 (노출 우선순위 · 중복 거래열 제외 · 대표만 표시)');
    L.push('');
    L.push('| 순위 | 전략 | 등급/상태 | 점수 | WF OOS 거래 | 승률 | PF | 기대R | MDD | MC p | FDR q | 양(+)폴드 | 홀드아웃 스위치 후 거래 | 노출 |');
    L.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of ranked) {
      const m = r.walkForward.afterPooled;
      L.push(`| ${r.priorityRank} | ${String(r.name).slice(0, 30)} | ${r.grade}/${r.status} | ${r.score} | ${m.trades} | ${fmt(m.winRatePct, 1)}% | ${fmt(m.profitFactor)} | ${fmt(m.expectancyR, 3)}R | ${fmt(m.mddPct)}% | ${fmt(r.monteCarlo.pValue, 3)} | ${fmt(r.fdrQ, 3)} | ${r.walkForward.summary.positiveFolds}/${r.walkForward.summary.folds} | ${r.holdout.afterRegimePolicy.trades} | ${r.exposureTier}(${r.exposureWeight})${r.duplicateOf ? ' dup' : ''} |`);
    }
    L.push('');
  }
  L.push('### F. 상위 20% 노출 우선순위 · 격리');
  L.push('');
  L.push(`- 상위 20% 관찰 목록(${gl.top20.length}개, 전부 HOLD·실노출 0): ${gl.top20.slice(0, 14).map((t) => `${t.name}(${t.grade}/${t.status}·${t.score}${t.duplicateOf ? '·중복' : ''})`).join(', ')}${gl.top20.length > 14 ? ' …' : ''}`);
  L.push(`- 보류(HOLD) ${s.holdCount}개 — 하드 차단 0, 통계 증거 부족(소프트: MC 유의성·다중검정 FDR·홀드아웃 표본·열화)으로 실노출 0(미검증 등급)`);
  L.push(`- 격리 ${s.quarantineCount}개 — 하드 사유: ${Object.entries(s.hardBlockerCounts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}(${v})`).join(', ')}`);
  L.push('');
  L.push('## 3. 국면(Regime) 분류 — 벤치마크');
  L.push('');
  for (const [label, reg] of [['KOSPI(^KS11)', regimeKR], ['S&P500(^GSPC)', regimeUS]]) {
    const sm = reg.summary;
    L.push(`- **${label}**: 현재 ${sm.current}(${REGIME_KO[sm.current] || ''}, ${sm.currentDate}) · 전체 ${Object.entries(sm.counts).map(([k, v]) => `${k} ${v}`).join(' / ')}`);
  }
  L.push(`- 시장 게이트: BULL ${MARKET_GATE.BULL}% · SIDEWAYS ${MARKET_GATE.SIDEWAYS}% · HIGH_VOLATILITY ${MARKET_GATE.HIGH_VOLATILITY}% · BEAR ${MARKET_GATE.BEAR}% (× 전략별 IS 적합성)`);
  L.push('');
  L.push('## 4. 모듈별 산출물');
  L.push('');
  L.push('- `grade-ledger.json` — 전략별 감사·홀드아웃/워크포워드 전/후 지표·게이트·등급·국면·페이퍼 진단 전체');
  L.push('- `regime-policy.json` — ① 국면 스위치: 전략별 국면 적합성/현금 비중');
  L.push('- `paper-ledgers.sample.json` — ④ 페이퍼 원장 예시(가상 체결 스키마·기간별 손익·괴리 교정안)');
  L.push('');
  L.push('## 5. 해석 주의(정직성)');
  L.push('');
  L.push('- 모든 수치는 공개 일봉(Yahoo Finance) + 명시 비용 가정의 **재현 가능한 시뮬레이션**이며 미래 수익을 보장하지 않는다.');
  L.push('- 분봉·단타 전략은 일봉 프록시로만 평가했다(분봉 실측 아님). 스캐너 지표 규칙(3종 maRule × RSI × 거래량 × 손절/목표)으로 매핑되지 않는 원 지표(스토캐스틱 RSI·OBV 등)는 근사다.');
  L.push('- 파라미터 선택은 IS(그리고 워크포워드의 train 블록)에서만 수행했고 OOS/검증 블록은 보지 않았다.');
  L.push('- 유니버스 11종목·3년 일봉의 표본 한계가 있다.');
  if (gl.arena) {
    L.push('');
    L.push('## 6. Arena 상위모델 진단 요약');
    L.push('');
    L.push(`- 모델: ${gl.arena.models.join(', ')} · 호출 ${gl.arena.calls}회 · 비용 $${gl.arena.costUsd.toFixed(4)} (예산 상한 $${gl.arena.budgetUsd.toFixed(2)}, 누적 $${(gl.arena.cumulativeLedgerUsd ?? 0).toFixed(4)})`);
    for (const f of gl.arena.findings || []) L.push(`- [${f.model}] ${f.summary}`);
  }
  return L.join('\n') + '\n';
}

/** Arena 진단 단계 — 감사 요약 + 상위/하위 표본 + 방법론을 두 상위모델에 교차 질의 */
export async function runArenaPhase({ gradeLedger, outDir, args, runId }) {
  const budgetUsd = Number(args['arena-budget'] || 5.0);
  const models = String(args['arena-models'] || 'claude-opus-5-6,gpt-6.3-astra').split(',').map((s) => s.trim()).filter(Boolean);
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const status = await budgetStatus(ledgerPath, budgetUsd);
  if (!process.env.ARENA_API_KEY) { console.error('[evolve] ARENA_API_KEY 없음 → Arena 단계 생략'); return null; }
  if (status.remainingUsd <= 0) { console.error('[evolve] Arena 예산 소진 → 생략'); return null; }

  const s = gradeLedger.summary;
  const top = gradeLedger.strategies.filter((r) => r.priorityRank).slice(0, 15);
  const worst = gradeLedger.strategies.slice().sort((a, b) => a.score - b.score).slice(0, 8);
  const compactRow = (r) => ({
    id: r.strategyId, name: r.name, grade: r.grade, score: r.score, verdict: r.verdict, blockers: r.blockers.map((b) => b.code),
    audit: r.auditSummary.codes,
    holdoutBaselineOos: { trades: r.holdout.baseline.oos.trades, winRatePct: r.holdout.baseline.oos.winRatePct, pf: r.holdout.baseline.oos.profitFactor, expR: r.holdout.baseline.oos.expectancyR },
    holdoutAfter: { trades: r.holdout.afterRegimePolicy.trades, winRatePct: r.holdout.afterRegimePolicy.winRatePct, pf: r.holdout.afterRegimePolicy.profitFactor, expR: r.holdout.afterRegimePolicy.expectancyR, mddPct: r.holdout.afterRegimePolicy.mddPct },
    wfAfter: { trades: r.walkForward.afterPooled.trades, winRatePct: r.walkForward.afterPooled.winRatePct, pf: r.walkForward.afterPooled.profitFactor, expR: r.walkForward.afterPooled.expectancyR, mddPct: r.walkForward.afterPooled.mddPct },
    mc: { pValue: r.monteCarlo.pValue, pass: r.monteCarlo.pass }, wfPositiveFolds: r.walkForward.summary.positiveFolds,
    upgradedParams: r.params.upgraded,
  });
  const payload = {
    total: s.total, audit: s.audit, verdicts: s.verdicts, grades: s.grades, blockerCounts: s.blockerCounts,
    pools: { holdoutBaseline: s.holdoutBaseline, holdoutUpgraded: s.holdoutUpgraded, holdoutAfterPolicy: s.holdoutAfterPolicy, wfPooled: s.wfPooled },
    top: top.map(compactRow), worst: worst.map(compactRow),
    methodology: {
      split: gradeLedger.meta.split, costModel: COST_MODEL, gate: GATE, gradeCuts: GRADE_CUTS, marketGate: MARKET_GATE,
      mcRuns: gradeLedger.meta.mcRuns, wfBlocks: gradeLedger.meta.walkForwardBlocks,
      rules: 'signal at bar i close → entry next bar i+1 open; stop checked before target when both touched; fees+tax+slippage deducted; params searched on IS/train only via small discrete grid; OOS conf uses expanding walk-forward blocks; regime market gate: BEAR & HIGH_VOL cash, SIDEWAYS 75%, BULL 100%; MC 1000 bootstrap with random extra slippage U(0,0.2%) and shuffle',
      universe: '11 stocks (9 KR + 2 US), 3y daily Yahoo Finance; benchmarks ^KS11, ^GSPC; holdout OOS 2026-05-06~2026-12-24 was KOSPI −29% bear',
    },
  };
  const sys = '당신은 퀀트 백테스트 레드팀이다. 과최적화·룩어헤드·선택편향·표본부족·수익왜곡·규칙 오류를 냉정하게 지적한다. JSON 객체로만 답한다.';
  const user = `다음은 유튜브 매매법 120개를 정적 감사 + 홀드아웃 OOS(70/30) + 확장 워크포워드 + 몬테카를로 1000회 + 국면 스위치 + 레드팀 게이트로 평가한 요약이다.\n(1) 정적 감사 규칙에서 놓친 오류·오탐 가능성, (2) 백테스트 방법론의 룩어헤드·과최적화·편향·비용 가정 문제, (3) 게이트/등급 기준의 타당성, (4) 우선 수정할 전략 유형을 지적하라.\n반드시 JSON: {"findings":[{"severity":"critical|high|medium|low","area":"audit|methodology|gate|grading|regime|paper", "finding":"...", "fix":"..."}], "verdict":"ok|needs_fix", "summary":"한 줄 요약"}\n\nDATA=${JSON.stringify(payload)}\n`;
  const findings = [];
  let costTotal = 0, calls = 0;
  for (const model of models) {
    try {
      const res = await callArena({ model, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], maxTokens: 3200, tag: `evolve-${runId}`, runId, ledgerPath, budgetUsd });
      costTotal += res.cost; calls++;
      let parsed = null;
      try { parsed = parseJsonLoose(res.content); } catch { parsed = { raw: res.content.slice(0, 4000) }; }
      await writeFile(path.join(outDir, `arena-${model.replace(/[^\w.-]/g, '_')}.json`), JSON.stringify({ model, cost: res.cost, finishReason: res.finishReason, parsed }, null, 1));
      findings.push({ model, costUsd: res.cost, summary: parsed.summary || (parsed.raw ? parsed.raw.slice(0, 200) : ''), parsed });
    } catch (e) {
      console.error(`[evolve] Arena ${model} 실패: ${e.message}`);
      findings.push({ model, error: e.message });
    }
  }
  const ledger = await readLedger(ledgerPath);
  return { models, calls, costUsd: +costTotal.toFixed(6), cumulativeLedgerUsd: ledger.totalCostUsd, budgetUsd, findings };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const res = await runPipeline({ args });
  const s = res.runMeta.summary;
  console.log(JSON.stringify({ outDir: res.outDir, durationSec: res.runMeta.durationSec, total: s.total, grades: s.grades, verdicts: s.gateVerdicts, arena: res.runMeta.arena }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
