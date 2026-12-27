// strategy-lab/tests/evolution-loop.test.mjs — 진화 루프(2026-12-27) 신규 모듈 테스트
// 확장 시그널 엔진(signals-v2)·클러스터 부트스트랩 MC·홀드아웃 하드 게이트·수익집중도 수정·정리 매니페스트
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeParams, evalSignalFamily, candidateSignature } from '../src/signals-v2.mjs';
import { monteCarloGate } from '../src/montecarlo.mjs';
import { redTeamGate } from '../src/redteam.mjs';
import { computeMetrics } from '../src/backtest.mjs';
import { stressTrades, breakevenWinRatePct } from '../src/loop-eval.mjs';
import { buildManifest } from '../src/cleanup-manifest.mjs';
import { PRICE_UNIVERSE, EXPANDED_UNIVERSE, EXPANDED_BENCHMARKS } from '../src/fetch-prices.mjs';

function blankInd(n = 3) {
  const arr = (v = null) => new Array(n).fill(v);
  return {
    n, dates: Array.from({ length: n }, (_, i) => `2025-01-0${i + 1}`), open: arr(100), high: arr(101), low: arr(99), close: arr(100), vol: arr(1000),
    avgVol20: arr(1000), rsi14: arr(50), sma20: arr(100), sma50: arr(95), sma200: arr(90), ema20: arr(99), ema50: arr(96), adx14: arr(20),
    macdHist: arr(0), bbUpper: arr(105), bbLower: arr(95), bbWidthPctile252: arr(15), high20Prev: arr(98), high55Prev: arr(97), high120Prev: arr(96),
    high252: arr(105), roc20: arr(5), roc60: arr(10), stochK14: arr(50),
  };
}

test('signals-v2 normalizeParams: 범위 클램프 · 손익비 교정 · RSI 밴드 복원', () => {
  const { params, issues } = normalizeParams({ signalType: 'trend_pullback', rsiMin: 70, rsiMax: 20, stopLossPct: 0.1, sellTargetPct: 1, takeProfitPct: 1, volumeRatio: 99, buyBandPct: 50, filters: { maxHoldDays: 500 } });
  assert.equal(params.signalType, 'TREND_PULLBACK');
  assert.equal(params.rsiMin, 40);
  assert.equal(params.rsiMax, 65);
  assert.ok(params.stopLossPct >= 1.5);
  assert.ok(params.sellTargetPct >= +(params.stopLossPct * 1.25).toFixed(1) - 0.01);
  assert.ok(params.takeProfitPct >= +(params.sellTargetPct * 1.25).toFixed(1) - 0.01);
  assert.ok(params.volumeRatio <= 4);
  assert.ok(params.buyBandPct <= 10);
  assert.equal(params.filters.maxHoldDays, 60);
  assert.ok(issues.length > 0);
  const sig = candidateSignature({ market: 'ALL', params });
  assert.equal(typeof sig, 'string');
});

test('signals-v2 normalizeParams: ENSEMBLE 구성원 정규화(중첩 params 버그 회귀 방지)', () => {
  const { params } = normalizeParams({
    signalType: 'ENSEMBLE',
    ensemble: { combine: 'OR', members: [
      { family: 'TREND_PULLBACK', params: { trendFilter: 'SMA200', rsiMin: 35, rsiMax: 65, refMa: 'SMA50', buyBandPct: 2 } },
      { family: 'MACD_CROSS', params: { macdMode: 'TURN_UP', trendFilter: 'EMA50', rsiMin: 40, rsiMax: 75 } },
    ] },
    stopLossPct: 4, sellTargetPct: 6, takeProfitPct: 10,
  });
  assert.equal(params.signalType, 'ENSEMBLE');
  assert.equal(params.ensemble.combine, 'OR');
  assert.equal(params.ensemble.members.length, 2);
  assert.equal(params.ensemble.members[0].family, 'TREND_PULLBACK');
  assert.equal(params.ensemble.members[0].params.signalType, 'TREND_PULLBACK');
  assert.equal(params.ensemble.members[0].params.refMa, 'SMA50');
  assert.equal(params.ensemble.members[0].params.params, undefined, '구버그: members[].params에 {params,issues}가 중첩되면 안 됨');
  assert.equal(params.ensemble.members[1].params.macdMode, 'TURN_UP');
});

test('signals-v2 evalSignalFamily: 구조별 신호 판정(룩어헤드 없는 i시점 지표만 사용)', () => {
  const ind = blankInd(3);
  const i = 1;
  // TREND_PULLBACK: SMA50_200 추세 + SMA20 근접 + RSI 40~65
  const tp = normalizeParams({ signalType: 'TREND_PULLBACK', trendFilter: 'SMA50_200', rsiMin: 40, rsiMax: 65, refMa: 'SMA20', buyBandPct: 2, volumeRatio: 0 }).params;
  assert.equal(evalSignalFamily(ind, i, tp), true);
  assert.equal(evalSignalFamily(ind, i, { ...tp, trendFilter: 'SMA200', rsiMax: 45 }), false, 'RSI 밴드 밖이면 신호 없음');
  // MACD_CROSS
  const ind2 = blankInd(3); ind2.macdHist[0] = -0.2; ind2.macdHist[1] = 0.3; ind2.macdHist[2] = 0.2;
  const mc = normalizeParams({ signalType: 'MACD_CROSS', macdMode: 'CROSS_ZERO', trendFilter: 'NONE', rsiMin: 0, rsiMax: 100, volumeRatio: 0 }).params;
  assert.equal(evalSignalFamily(ind2, 1, mc), true);
  assert.equal(evalSignalFamily(ind2, 2, mc), false);
  // TURN_UP: 히스토그램이 감소(0.5 → -0.3)한 뒤 반등(0.1)
  const turn = { ...mc, macdMode: 'TURN_UP' }; ind2.macdHist[0] = 0.5; ind2.macdHist[1] = -0.3; ind2.macdHist[2] = 0.1;
  assert.equal(evalSignalFamily(ind2, 2, turn), true);
  // 앙상블 테스트용으로 CROSS_ZERO가 i=1에서 참이 되는 값으로 되돌림
  ind2.macdHist[0] = -0.2; ind2.macdHist[1] = 0.3; ind2.macdHist[2] = 0.2;
  // DONCHIAN_BREAKOUT / SQUEEZE_BREAKOUT / MOMENTUM_52W
  const db = normalizeParams({ signalType: 'DONCHIAN_BREAKOUT', trendFilter: 'SMA200', rsiMin: 50, rsiMax: 80, volumeRatio: 1, breakoutDays: 20 }).params;
  assert.equal(evalSignalFamily(ind, i, db), true);
  const ind3 = blankInd(3); ind3.close[1] = 97; ind3.bbWidthPctile252[1] = 10; ind3.high20Prev[1] = 96;
  const sq = normalizeParams({ signalType: 'SQUEEZE_BREAKOUT', trendFilter: 'NONE', rsiMin: 45, rsiMax: 85, volumeRatio: 0, squeezePctile: 20, breakoutDays: 20 }).params;
  assert.equal(evalSignalFamily(ind3, 1, sq), true);
  const mom = normalizeParams({ signalType: 'MOMENTUM_52W', trendFilter: 'NONE', rsiMin: 40, rsiMax: 80, volumeRatio: 0, nearHighPct: 10, momentumDays: 60, momentumMinPct: 5 }).params;
  assert.equal(evalSignalFamily(ind, 1, mom), true);
  // BB_REVERSION: 하단 터치 후 종가 복귀
  const ind4 = blankInd(3); ind4.low[1] = 94.5; ind4.close[1] = 95.5;
  const bb = normalizeParams({ signalType: 'BB_REVERSION', trendFilter: 'SMA200', rsiMin: 20, rsiMax: 55, volumeRatio: 0, bbTouchPct: 0, bbReclaim: true }).params;
  assert.equal(evalSignalFamily(ind4, 1, bb), true);
  // ENSEMBLE AND/OR
  const ens = normalizeParams({ signalType: 'ENSEMBLE', ensemble: { combine: 'AND', members: [{ family: 'TREND_PULLBACK', params: { trendFilter: 'SMA50_200', rsiMin: 40, rsiMax: 65, buyBandPct: 2 } }, { family: 'MACD_CROSS', params: { macdMode: 'CROSS_ZERO', trendFilter: 'NONE', rsiMin: 0, rsiMax: 100 } }] } }).params;
  assert.equal(evalSignalFamily(ind2, 1, ens), true, '두 구성원 모두 충족');
  assert.equal(evalSignalFamily(ind, 1, ens), false, 'MACD 조건 미충족');
  assert.equal(evalSignalFamily(ind, 1, { ...ens, ensemble: { ...ens.ensemble, combine: 'OR' } }), true, 'OR는 하나만 충족해도 신호');
});

test('monteCarlo: 클러스터 부트스트랩(entryMonth)은 iid보다 보수적이고 pValue=pValueCluster', () => {
  const trades = [];
  const months = ['2025-01', '2025-02', '2025-03', '2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12'];
  for (let m = 0; m < months.length; m++) {
    for (let k = 0; k < 6; k++) trades.push({ entryDate: `${months[m]}-${String(10 + k).padStart(2, '0')}`, retPct: k % 2 === 0 ? 3.0 : -1.5 });
  }
  const g = monteCarloGate(trades, { runs: 400, seed: 11, clusterBy: 'entryMonth' });
  assert.equal(g.valid, true);
  assert.equal(g.clusterBy, 'entryMonth');
  assert.equal(g.clusters, 12);
  assert.equal(g.pValue, g.pValueCluster);
  assert.equal(typeof g.pValueIid, 'number');
  assert.ok(g.pValue >= 0 && g.pValue <= 1);
  const iid = monteCarloGate(trades, { runs: 400, seed: 11 });
  assert.equal(iid.clusterBy, null);
  assert.equal(iid.pValueCluster, null);
});

function gateInputs(over = {}) {
  return {
    upgradedOos: { trades: 40, winRatePct: 55, profitFactor: 1.8, expectancyR: 0.22, expectancyPct: 0.8, mddPct: -6, profitConcentrationPct: 15, maxSymbolSharePct: 50 },
    upgradedIs: { trades: 60, winRatePct: 55, profitFactor: 1.8, expectancyR: 0.2 },
    upgradedTrades: [], wfSummary: { folds: 3, positiveFoldRate: 0.67, worstExpectancyR: -0.05 },
    mc: { pValue: 0.01, pass: true, p5ExpectancyPct: 0.1 }, stressOos: { profitFactor: 1.3 }, baselineOos: null,
    fdrQ: 0.01, holdoutPolicyTrades: 20, holdoutExpectancyR: 0.1, holdoutProfitFactor: 1.3, ...over,
  };
}

test('레드팀 게이트(강화): 홀드아웃 수익성 하드 게이트 — 기대수익≤0·PF<1.15 차단, 표본<8이면 미적용', () => {
  const ok = redTeamGate(gateInputs());
  assert.equal(ok.verdict, 'ADOPT');
  const neg = redTeamGate(gateInputs({ holdoutExpectancyR: -0.04 }));
  assert.equal(neg.pass, false);
  assert.ok(neg.blockers.some((b) => b.code === 'HOLDOUT_EXPECTANCY_NONPOSITIVE' && !b.soft));
  const lowPf = redTeamGate(gateInputs({ holdoutProfitFactor: 1.05 }));
  assert.ok(lowPf.blockers.some((b) => b.code === 'HOLDOUT_PF_LOW' && !b.soft));
  const tiny = redTeamGate(gateInputs({ holdoutPolicyTrades: 5, holdoutExpectancyR: -0.5, holdoutProfitFactor: 0.5 }));
  assert.ok(!tiny.blockers.some((b) => b.code === 'HOLDOUT_EXPECTANCY_NONPOSITIVE' || b.code === 'HOLDOUT_PF_LOW'));
  assert.ok(tiny.blockers.some((b) => b.code === 'HOLDOUT_SAMPLE_TOO_SMALL' && b.soft));
  assert.equal(tiny.verdict, 'HOLD');
});

test('수익집중도 버그 수정: 단일 큰 승리 거래의 이익기여가 0%가 아니라 실제 비중으로 계산', () => {
  const mk = (retPct) => ({ retPct, retR: retPct / 5, holdDays: 2, symbol: 'A', exitDate: '2025-01-02', exitReason: 'TP2' });
  const m = computeMetrics([mk(10), mk(1), mk(-1), mk(-1)], { startDate: '2025-01-01', endDate: '2025-02-01' });
  assert.ok(m.profitConcentrationPct > 80 && m.profitConcentrationPct <= 100, `got ${m.profitConcentrationPct}`);
});

test('비용 스트레스 2배는 거래당 +0.20%p(슬리피지 0.10→0.20%/측)를 차감한다', () => {
  const out = stressTrades([{ retPct: 5.0, stopPct: 4 }]);
  assert.equal(out[0].retPct, 4.8);
  assert.equal(out[0].retR, 1.2);
  assert.equal(breakevenWinRatePct({ stopLossPct: 5, sellTargetPct: 7.5 }, 0.41), 43.3);
});

test('cleanup-manifest: 고유 거래열 그룹 대표만 유지, 나머지는 DUPLICATE_EXACT 삭제 후보', () => {
  const snapshot = { strategies: [
    { id: 'a', name: 'A', category: 'c1' }, { id: 'b', name: 'B', category: 'c1' }, { id: 'c', name: 'C', category: 'c2' }, { id: 'd', name: 'D', category: 'c2' },
  ] };
  const row = (id, over) => ({ strategyId: id, name: id.toUpperCase(), category: 'c1', status: 'HOLD', grade: 'A', score: 80, duplicateOf: null, auditSummary: { codes: [] }, walkForward: { afterPooled: { trades: 20, winRatePct: 50, profitFactor: 1.4, expectancyR: 0.2 } }, holdout: { afterRegimePolicy: { trades: 10 } }, ...over });
  const baselineLedger = { strategies: [
    row('a', { score: 80 }), row('b', { duplicateOf: 'a', score: 80 }), row('c', { status: 'QUARANTINE', grade: 'QUARANTINE', score: 10, auditSummary: { codes: ['RSI_BAND_IMPOSSIBLE'] } }), row('d', { status: 'QUARANTINE', grade: 'QUARANTINE', score: 10, duplicateOf: 'c' }),
  ] };
  const m = buildManifest({ snapshot, snapshotRaw: Buffer.from('x'), baselineLedger, snapshotHash: 'abc', backupPath: 'b.json', liveCount: 4 });
  assert.equal(m.summary.total, 4);
  assert.equal(m.summary.keepCount, 2);
  assert.equal(m.summary.deleteCount, 2);
  assert.equal(m.summary.duplicateCount, 2);
  assert.equal(m.summary.deadSignalCount, 1);
  assert.equal(m.summary.quarantineCount, 2);
  assert.deepEqual(m.keep.map((k) => k.id).sort(), ['a', 'c']);
  assert.deepEqual(m.deleteCandidates.map((d) => [d.id, d.reasonCode]).sort(), [['b', 'DUPLICATE_EXACT'], ['d', 'DUPLICATE_EXACT']]);
  assert.equal(m.safety.liveDeleteExecuted, false);
});

test('확장 유니버스: 기존 11종목 보존 + 확장 37종목 · 벤치마크 3종', () => {
  assert.equal(PRICE_UNIVERSE.length, 11);
  assert.equal(EXPANDED_UNIVERSE.length, 37);
  assert.equal(EXPANDED_BENCHMARKS.length, 3);
  const kr = EXPANDED_UNIVERSE.filter((u) => u.market === 'KR').length;
  assert.equal(kr, 27);
  assert.equal(EXPANDED_UNIVERSE.filter((u) => u.market === 'US').length, 10);
});
