// strategy-lab/src/run-intraday-mtf.mjs — 5·15분봉 + 혼합(MTF) 단타 7종 실측 평가 오케스트레이터
// - 데이터: data/intraday/intraday-{5m,15m,1m,1d}.json (Yahoo Finance 실측, fetch-intraday.mjs로 수집)
// - 파라미터: out/intraday-mtf-params.json (Arena 설계 1차 합의값 — 사전 고정, OOS 미열람 상태에서 확정)
// - 평가: 7전략 × 3시장범위(ALL/KR/US) = 21 테스트. MTF-2(1분봉 8거래일)는 참고 전용(referenceOnly)으로 FDR 가족·채택 판정에서 제외(레드팀 지적).
// - 다중검정: BH-FDR(주요 18 테스트), p값 = 귀무가설 중심화 클러스터 부트스트랩(entryDate) p.
// - 산출: out/intraday-mtf-results.json
//
// 실행: node src/run-intraday-mtf.mjs [--mc-runs 1000]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildContext, buildDailyContext, INTRADAY_STRATEGIES, resolveParams, alignHtf } from './signals-intraday.mjs';
import {
  buildDatasets, evaluateIntradayTest, intradayGate, splitCalendar, simulateIntraday,
  breakevenWinRate, nullCenteredClusterP, INTRADAY_GATE,
} from './backtest-intraday.mjs';
import { computeComponents, gradeStrategy, benjaminiHochberg } from './grading.mjs';
import { roundTripCostPct } from './config.mjs';
import { parseArgs } from './intraday-arena.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');

const SCOPES = ['ALL', 'KR', 'US'];

function slimForJson(t) {
  const { _oosTrades, _allTrades, ...rest } = t;
  return rest;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mcRuns = Number(args['mc-runs'] || 1000);
  const seed = Number(args.seed || 20261227);
  const dataDir = path.join(LAB_ROOT, 'data', 'intraday');
  const [doc5m, doc15m, doc1m, doc1d, fetchSummary] = await Promise.all([
    readFile(path.join(dataDir, 'intraday-5m.json'), 'utf8').then(JSON.parse),
    readFile(path.join(dataDir, 'intraday-15m.json'), 'utf8').then(JSON.parse),
    readFile(path.join(dataDir, 'intraday-1m.json'), 'utf8').then(JSON.parse),
    readFile(path.join(dataDir, 'intraday-1d.json'), 'utf8').then(JSON.parse),
    readFile(path.join(dataDir, 'fetch-summary.json'), 'utf8').then(JSON.parse).catch(() => null),
  ]);
  const paramsDoc = JSON.parse(await readFile(path.join(LAB_ROOT, 'out', 'intraday-mtf-params.json'), 'utf8'));
  const overlay = paramsDoc.overlay;

  const datasets = buildDatasets({ doc5m, doc15m, doc1m, doc1d, buildContext, buildDailyContext });

  // 1) 21 테스트 평가
  const tests = [];
  for (const st of INTRADAY_STRATEGIES) {
    for (const scope of SCOPES) {
      const strategy = st.id === 'MTF-2' ? { ...st, referenceOnly: true } : st;
      const t = evaluateIntradayTest({ strategy, overlay, datasets, scope, isRatio: 0.7, mcRuns, seed });
      tests.push(t);
      process.stdout.write(`[eval] ${t.testId.padEnd(12)} IS n=${String(t.is.trades).padStart(4)} expR=${t.is.expectancyR} | OOS n=${String(t.oos.trades).padStart(4)} wr=${t.oos.winRatePct}% pf=${t.oos.profitFactor} expR=${t.oos.expectancyR} | mcP=${t.mc.pValue} pNull=${t.pNullCluster.p} | ${t.gate.verdict} (hard ${t.gate.hardCount})\n`);
    }
  }

  // 2) BH-FDR (주요 18 테스트 — MTF-2 참고 전용 제외). p = 귀무가설 중심화 클러스터 부트스트랩 p
  const primary = tests.filter((t) => !t.referenceOnly);
  const pValues = primary.map((t) => (t.pNullCluster.valid ? t.pNullCluster.p : 1));
  const qValues = benjaminiHochberg(pValues);
  primary.forEach((t, i) => { t.fdrQ = qValues[i]; t.fdrP = pValues[i]; t.fdrFamily = 'primary18 (S5·S15·MTF-1·MTF-3 × ALL/KR/US)'; });
  for (const t of tests.filter((x) => x.referenceOnly)) { t.fdrQ = null; t.fdrP = t.pNullCluster.p; t.fdrFamily = 'excluded (reference-only: MTF-2 1분봉 8거래일)'; }

  // 3) 최종 게이트(수정된 FDR q) + 등급
  for (const t of tests) {
    const targetParam = t.scope === 'US' ? t.paramsUS.targetPct : t.paramsKR.targetPct;
    const gate = intradayGate({
      oosMetrics: t.oos, isMetrics: t.is, stressOos: t.stressOos, folds: t.folds, mc: t.mc, allTrades: t._allTrades,
      fdrQ: t.referenceOnly ? 1 : t.fdrQ, targetPct: targetParam, lookaheadBad: t.lookaheadBad, overnightBad: t.overnightBad, minTargetBad: t.minTargetBad,
      oosDistinctDays: t.oosDistinctDays, referenceOnly: t.referenceOnly,
    });
    t.gate = gate;
    const be = breakevenWinRate(t.oos);
    const comp = computeComponents({ upgradedOos: t.oos, wfSummary: t.wfSummary, mc: t.mc, riskReward: { breakevenWinRatePct: be } });
    const grade = gradeStrategy({ audit: { strategyId: t.strategyId, name: `${t.strategyName} [${t.scope}]` }, upgradedOos: t.oos, wfSummary: t.wfSummary, mc: t.mc, gate, riskReward: { breakevenWinRatePct: be } });
    // 참고 전용(MTF-2)은 점수와 무관하게 QUARANTINE 표기
    t.score = comp.score; t.components = comp.components; t.grade = grade.grade; t.status = grade.status;
    t.gradeReasons = { quarantine: grade.quarantineReasons, hold: grade.holdReasons };
    t.breakevenWinRatePct = be === null ? null : +be.toFixed(1);
    t.winRateMarginPct = be === null ? null : +(t.oos.winRatePct - be).toFixed(1);
  }

  // 4) MTF-2 청산 비교: 같은 진입(MTF-1 규칙)에서 5분봉 청산 vs 1분봉 청산 (1분봉 8거래일 겹침 구간만)
  const mtf2 = INTRADAY_STRATEGIES.find((s) => s.id === 'MTF-2');
  const oneMinDates = new Set();
  for (const m of Object.values(datasets.ctx1mDayMap)) for (const d of m.keys()) oneMinDates.add(d);
  const cmpDates = [...oneMinDates].sort();
  const cmpSplit = splitCalendar(cmpDates, 0.7, 3);
  const trades5mAll = [];
  for (const sym of Object.keys(datasets.ctx5m)) {
    const ctx = datasets.ctx5m[sym];
    const params = resolveParams(mtf2, ctx.market, overlay);
    const aux = { htf: datasets.ctx15m[sym], htfIdx: alignHtf(datasets.ctx15m[sym], ctx, 900, 300) };
    const tr = simulateIntraday({ ctx, strategy: mtf2, params, market: ctx.market, aux });
    for (const x of tr) if (!x.gapInHold && datasets.ctx1mDayMap[sym]?.has(x.entryDate)) trades5mAll.push(x);
  }
  const { computeMetrics } = await import('./backtest.mjs');
  const cmpMetrics = (sc) => {
    const list = trades5mAll.filter((x) => sc === 'ALL' || x.market === sc);
    return {
      IS: computeMetrics(list.filter((x) => x.entryDate <= cmpSplit.isEndDate), { startDate: cmpSplit.isStartDate, endDate: cmpSplit.isEndDate }),
      OOS: computeMetrics(list.filter((x) => x.entryDate >= cmpSplit.oosStartDate), { startDate: cmpSplit.oosStartDate, endDate: cmpSplit.oosEndDate }),
    };
  };
  const mtf2ExitCompare = {};
  for (const sc of SCOPES) {
    const m5 = cmpMetrics(sc);
    const t1m = tests.find((t) => t.testId === `MTF-2:${sc}`);
    mtf2ExitCompare[sc] = {
      calendar: { isEndDate: cmpSplit.isEndDate, oosStartDate: cmpSplit.oosStartDate, isDays: cmpSplit.isDays, oosDays: cmpSplit.oosDays },
      exit5m: { IS: { trades: m5.IS.trades, winRatePct: m5.IS.winRatePct, profitFactor: m5.IS.profitFactor, expectancyR: m5.IS.expectancyR, expectancyPct: m5.IS.expectancyPct }, OOS: { trades: m5.OOS.trades, winRatePct: m5.OOS.winRatePct, profitFactor: m5.OOS.profitFactor, expectancyR: m5.OOS.expectancyR, expectancyPct: m5.OOS.expectancyPct } },
      exit1m: { IS: { trades: t1m.is.trades, winRatePct: t1m.is.winRatePct, profitFactor: t1m.is.profitFactor, expectancyR: t1m.is.expectancyR, expectancyPct: t1m.is.expectancyPct }, OOS: { trades: t1m.oos.trades, winRatePct: t1m.oos.winRatePct, profitFactor: t1m.oos.profitFactor, expectancyR: t1m.oos.expectancyR, expectancyPct: t1m.oos.expectancyPct } },
    };
  }

  // 5) 집계: 단일 vs MTF, KR/US, 대사(ALL = KR + US)
  const reconciliation = [];
  for (const st of INTRADAY_STRATEGIES) {
    const a = tests.find((t) => t.testId === `${st.id}:ALL`), k = tests.find((t) => t.testId === `${st.id}:KR`), u = tests.find((t) => t.testId === `${st.id}:US`);
    reconciliation.push({
      strategyId: st.id,
      isTrades: { all: a.is.trades, kr: k.is.trades, us: u.is.trades, ok: a.is.trades === k.is.trades + u.is.trades },
      oosTrades: { all: a.oos.trades, kr: k.oos.trades, us: u.oos.trades, ok: a.oos.trades === k.oos.trades + u.oos.trades },
      oosTotalCostPct: { all: a.extras.oos.totalCostPct, kr: k.extras.oos.totalCostPct, us: u.extras.oos.totalCostPct, diff: +(a.extras.oos.totalCostPct - k.extras.oos.totalCostPct - u.extras.oos.totalCostPct).toFixed(2) },
    });
  }
  const byIdScope = Object.fromEntries(tests.map((t) => [t.testId, t]));
  const summary = {
    counts: { ADOPT: 0, HOLD: 0, QUARANTINE: 0 },
    primaryCount: primary.length,
    fdrPassed: primary.filter((t) => (t.fdrQ ?? 1) <= 0.05).length,
    mcPass: primary.filter((t) => t.mc.pass).length,
    totalLookahead: tests.reduce((a, t) => a + t.lookaheadBad, 0),
    totalOvernight: tests.reduce((a, t) => a + t.overnightBad, 0),
    totalMinTargetBad: tests.reduce((a, t) => a + t.minTargetBad, 0),
    totalGapForced: tests.reduce((a, t) => a + (t.tradeCounts.gapForcedAll || 0), 0),
    totalGapEntrySkipped: tests.reduce((a, t) => a + (t.tradeCounts.gapEntrySkipped || 0), 0),
  };
  for (const t of tests) summary.counts[t.gate.verdict] = (summary.counts[t.gate.verdict] || 0) + 1;

  const kindCompare = {};
  for (const kind of ['single', 'mtf']) {
    const rows = tests.filter((t) => t.kind === kind && t.scope === 'ALL' && !t.referenceOnly);
    const oosN = rows.reduce((a, t) => a + t.oos.trades, 0);
    const weighted = (f) => (oosN ? +(rows.reduce((a, t) => a + f(t) * t.oos.trades, 0) / oosN).toFixed(3) : null);
    kindCompare[kind] = {
      strategies: rows.map((t) => t.strategyId),
      oosTrades: oosN,
      weightedWinRatePct: weighted((t) => t.oos.winRatePct),
      weightedExpectancyPct: weighted((t) => t.oos.expectancyPct),
      weightedExpectancyR: weighted((t) => t.oos.expectancyR),
      meanProfitFactor: rows.filter((t) => typeof t.oos.profitFactor === 'number').length ? +(rows.filter((t) => typeof t.oos.profitFactor === 'number').reduce((a, t) => a + t.oos.profitFactor, 0) / rows.filter((t) => typeof t.oos.profitFactor === 'number').length).toFixed(2) : null,
      positiveOosCount: rows.filter((t) => t.oos.expectancyPct > 0).length,
      n: rows.length,
    };
  }

  const results = {
    generatedAt: new Date().toISOString(),
    kind: 'intraday-mtf-results',
    runId: 'intraday-mtf-2026-12-27',
    data: {
      source: 'Yahoo Finance chart API (query1.finance.yahoo.com/v8/finance/chart)',
      fetchSummary: fetchSummary?.brief || null,
      universe: Object.values(doc5m.series).map((s) => ({ symbol: s.symbol, name: s.name, market: s.market })),
      sessions: doc5m.meta.session,
      intervals: { '5m': '60d', '15m': '60d', '1m': '8d (Yahoo 한도)', '1d': '2y' },
      threeMinuteNote: 'Yahoo 무료 API는 interval=3m 미지원(HTTP 400: "interval=3m is not supported") — MTF-1은 15분봉 방향 + 5분봉 진입(3분봉 대체 아님)',
      krIntradayEndNote: 'Yahoo KR 분봉은 15:00 KST까지 제공(15:00~15:30 종가 동시호가 미제공) → 강제 청산 기준은 15:00 봉 종가',
    },
    costs: {
      KR: { roundTripPct: roundTripCostPct('KR', 1), stressRoundTripPct: roundTripCostPct('KR', 2), breakdown: '수수료 0.015%×2 + 거래세 0.18%(매도) + 슬리피지 0.10%×2' },
      US: { roundTripPct: roundTripCostPct('US', 1), stressRoundTripPct: roundTripCostPct('US', 2), breakdown: '수수료 0.015%×2 + 슬리피지 0.10%×2' },
    },
    gate: INTRADAY_GATE,
    params: { provenance: paramsDoc.provenance, overlay },
    strategyDefs: INTRADAY_STRATEGIES.map((s) => ({ id: s.id, name: s.name, kind: s.kind, timeframe: s.timeframe, htf: s.htf, exit1m: s.exit1m, daily: s.daily, desc: s.desc, defaults: s.params, effectiveKR: resolveParams(s, 'KR', overlay), effectiveUS: resolveParams(s, 'US', overlay) })),
    summary,
    kindCompare,
    mtf2ExitCompare,
    reconciliation,
    tests: tests.map(slimForJson),
  };
  const outPath = path.join(LAB_ROOT, 'out', 'intraday-mtf-results.json');
  await writeFile(outPath, JSON.stringify(results));
  console.log(JSON.stringify({ outPath, summary, kindCompare }, null, 1));
  console.log('\n최종 표:');
  for (const t of tests) {
    console.log([t.testId.padEnd(12), `IS n=${t.is.trades} wr=${t.is.winRatePct}% exp%=${t.is.expectancyPct}`.padEnd(34), `OOS n=${t.oos.trades} wr=${t.oos.winRatePct}% pf=${t.oos.profitFactor} exp%=${t.oos.expectancyPct} expR=${t.oos.expectancyR}`.padEnd(60), `mcP=${t.mc.pValue} q=${t.fdrQ}`, `${t.gate.verdict}/${t.grade} score=${t.score}`, `blockers=${t.gate.blockers.map((b) => `${b.soft ? 'S' : 'H'}:${b.code}`).join(',')}`].join(' | '));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
