// tests/fvg-report-v2.test.mjs — FVG 16:00 KST 구조 리포트 v2 (v22.7) 단위 테스트
// 비용 수학 · Wilson 하한 랭킹 · 소표본 승률 함정 · 실측 셋업 측정(룩어헤드/미완결 제외/시장별 비용)
// · 확정 봉 가드 · 상태머신 · 신호 변화 분류 · 텔레그램 포맷 · 하위호환
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSmcIndicators, evaluateFvgSetupAt, replayFvgSetup, measureHistoricalFvgSetups,
  dropUnclosedDailyBars, analyzeSingleStockFvgSmc, buildRegimeContext, summarizeStockForRegime,
  buildCounterpoint, buildInvalidationText, FVG_STRATEGY_VERSION,
} from '../workers/toss-strategy-scanner/src/fvg-smc.js';
import {
  ROUND_TRIP_COST_PCT, getRoundTripCostPct, computePlanCostMath, wilsonBoundsPct, binomialTailPValue,
  classifyConfidence, computeWinRateStats, computeRankScore, rankFvgItems, pickVerifiedCandidates,
} from '../workers/toss-strategy-scanner/src/fvg-winrate.js';
import {
  classifyReportChanges, buildConclusion, formatFvgTelegramReport, formatRegimeLine, formatDataLine,
  TELEGRAM_MAX_CHARS, fmtPrice,
} from '../workers/yt-strategy-extractor/src/fvg-report-format.js';

// ── 헬퍼 ────────────────────────────────────────────────────────────────────
function sineBars(n = 300) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    const day = String(i).padStart(3, '0');
    const cyc = i % 21;
    const wave = Math.sin(cyc / 10 * 2 * Math.PI);
    let base = 100 + 2.2 * wave - (cyc >= 12 ? cyc * 0.02 : 0);
    let o = base - 0.15, c = base + 0.15, h = base + 0.4, l = base - 0.4;
    if (cyc === 12) { o = base - 0.2; c = base + 1.8; h = base + 2.0; l = base - 0.25; }
    if (cyc === 13) { o = base + 1.7; c = base + 1.9; h = base + 2.1; l = base + 1.65; }
    bars.push({ date: `2025-${day}`, open: o, high: h, low: l, close: c, vol: 1000 + (cyc === 12 ? 3000 : 0) });
  }
  return bars;
}

function makeTrades(wins, losses, { riskPct = 4, winPct = 4, lossPct = -4 } = {}) {
  const arr = [];
  for (let i = 0; i < wins; i++) arr.push({ netPct: winPct, riskPct });
  for (let i = 0; i < losses; i++) arr.push({ netPct: lossPct, riskPct });
  return arr;
}

function sampleItem(over = {}) {
  return {
    code: '034020', symbol: '034020.KS', name: '두산에너빌리티', market: 'KR', exchange: 'KOSPI',
    price: 15000, changePct: 2.1, tier: 'B', qualityTier: 'B', score: 78,
    status: 'RETEST_NOW', statusLabel: '🎯 50% Midpoint 리테스트 도달', proPassed: true,
    checklist: { sweep: true, mss: true, snr: true, snrRatio: 1.8, ma60Trend: true, rsiSafe: true, rsiNow: 55, rsiAt: 52, volRatio: 1.3, adx14: 24.5, emaTrendOk: true },
    fvgBox: { low: 14500, high: 15000, midpoint: 14750, formedDate: '2026-12-24', ttlLeft: 5, distToMidPct: -1.2, invalidationLevel: 14282 },
    plan: { entryMidpoint: 14750, stopLoss: 14200, tp1Split: 15200, tp2Final: 15800, riskPct: 3.7, rewardPct: 7.1, rrRatio: 2.0, maxRewardR: 1.45, rrAfterCost: 1.28, breakEvenWinRatePct: 43.5, costPct: 0.41, distToMidAtr: -0.2, stopAtr: 1.1 },
    invalidationText: '종가 14,282원 이탈 시 구조 무효 · 종가 손절 14,200원 · 남은 TTL 5거래일 내 50% 지정가(14,750원) 미터치 시 폐기',
    counterpoint: '뚜렷한 반대 신호는 없음 — 50% 지정가 미도달 시 미체결 자동 폐기(TTL 7거래일)',
    winRateStats: {
      sampleSize: 20, wins: 16, losses: 4, winRatePct: 80, avgWinPct: 4, avgLossPct: -4, payoffRatio: 1,
      expectancyPct: 2.4, expectancyR: 0.6, profitFactor: 4, breakEvenWinRatePct: 43.5, empiricalBreakEvenWinRatePct: 50,
      winRateEdgePct: 36.5, empiricalEdgePct: 30, wilsonLowerPct: 58.4, wilsonUpperPct: 91.9, binomialPValue: 0.0059,
      confidenceFlag: 'sufficient', confidenceNote: '최소 표본(N≥10) 충족', badge: '검증 후보', rankScore: 92.3,
    },
    ...over,
  };
}

// ── 1. 비용 수학 ─────────────────────────────────────────────────────────────
test('fvg-v2 비용: 왕복비용 KR 0.41% / US 0.23%, 이론 손익분기 44.2% / 42.7% (위험폭 5%)', () => {
  assert.equal(ROUND_TRIP_COST_PCT.KR, 0.41);
  assert.equal(ROUND_TRIP_COST_PCT.US, 0.23);
  assert.equal(getRoundTripCostPct('KR'), 0.41);
  assert.equal(getRoundTripCostPct('US'), 0.23);
  const kr = computePlanCostMath({ riskPct: 5, market: 'KR' });
  const us = computePlanCostMath({ riskPct: 5, market: 'US' });
  assert.equal(kr.breakEvenWinRatePct, 44.2); // (1+0.082)/2.45 = 44.16%
  assert.equal(us.breakEvenWinRatePct, 42.7); // (1+0.046)/2.45 = 42.69%
  assert.equal(kr.rrAfterCost, 1.26);
  assert.equal(us.rrAfterCost, 1.34);
  assert.equal(kr.maxRewardR, 1.45);
  assert.equal(kr.costR, 0.082);
});

// ── 2. Wilson 하한 & 소표본 랭킹 ─────────────────────────────────────────────
test('fvg-v2 Wilson: 70%(14/20) 하한이 100%(1/1) 하한보다 높다', () => {
  const a = wilsonBoundsPct(14, 20);
  const b = wilsonBoundsPct(1, 1);
  assert.ok(a.lowPct > b.lowPct, `14/20 low=${a.lowPct} > 1/1 low=${b.lowPct}`);
  assert.ok(b.lowPct < 25, '1/1 Wilson 하한은 25% 미만');
  assert.equal(wilsonBoundsPct(0, 0), null);
});

test('fvg-v2 승률 통계: N=1 100%는 소표본 참고(검증 후보 아님)·rankScore null', () => {
  const s1 = computeWinRateStats(makeTrades(1, 0), { market: 'KR', currentRiskPct: 4 });
  assert.equal(s1.sampleSize, 1);
  assert.equal(s1.winRatePct, 100);
  assert.equal(s1.badge, '소표본 참고');
  assert.equal(s1.confidenceFlag, 'insufficient');
  assert.equal(s1.rankScore, null);
  const s2 = computeWinRateStats(makeTrades(2, 1), { market: 'KR', currentRiskPct: 4 });
  assert.equal(s2.confidenceFlag, 'low_sample');
  assert.equal(s2.rankScore, null);
});

test('fvg-v2 승률 통계: N≥10 + 우위 + Wilson하한>실측 BE일 때만 검증 후보 / 50% 격차는 우위 없음', () => {
  const strong = computeWinRateStats(makeTrades(16, 4), { market: 'KR', currentRiskPct: 4 });
  assert.equal(strong.sampleSize, 20);
  assert.equal(strong.confidenceFlag, 'sufficient');
  assert.equal(strong.badge, '검증 후보');
  assert.ok(strong.rankScore >= 60 && strong.rankScore <= 100, `rankScore=${strong.rankScore}`);
  assert.ok(strong.wilsonLowerPct > strong.empiricalBreakEvenWinRatePct, 'Wilson 하한 > 실측 BE');
  assert.ok(strong.winRateEdgePct > 0 && strong.expectancyPct > 0);
  assert.ok(strong.binomialPValue != null && strong.binomialPValue < 0.01, `p=${strong.binomialPValue}`);

  // 5승 5패(50%)는 기댓값 0 → 우위 없음
  const flat = computeWinRateStats(makeTrades(5, 5), { market: 'KR', currentRiskPct: 4 });
  assert.equal(flat.badge, '우위 없음');
  assert.ok(flat.rankScore != null);

  // 12승 8패(60%): 점추정 승률은 높지만 Wilson 하한(~31%) < 실측 BE(50%) → 검증 후보 아님
  const weak = computeWinRateStats(makeTrades(12, 8), { market: 'KR', currentRiskPct: 4 });
  assert.equal(weak.winRatePct, 60);
  assert.ok(weak.empiricalBreakEvenWinRatePct === 50);
  assert.ok(weak.wilsonLowerPct < weak.empiricalBreakEvenWinRatePct);
  assert.equal(weak.badge, '우위 없음');

  // 표본 0
  const none = computeWinRateStats([], { market: 'KR', currentRiskPct: 4 });
  assert.equal(none.badge, '표본 없음');
  assert.equal(none.sampleSize, 0);
  assert.equal(none.rankScore, null);
});

test('fvg-v2 랭킹: 실측 승률순은 N≥10 그룹 우선 + Wilson 하한 정렬, 1/1 100%가 최상단이 아니다', () => {
  const a = sampleItem({ code: 'AAA', name: 'A', winRateStats: computeWinRateStats(makeTrades(14, 6), { market: 'KR', currentRiskPct: 4 }) });
  const b = sampleItem({ code: 'BBB', name: 'B', winRateStats: computeWinRateStats(makeTrades(1, 0), { market: 'KR', currentRiskPct: 4 }) });
  const c = sampleItem({ code: 'CCC', name: 'C', winRateStats: computeWinRateStats(makeTrades(16, 4), { market: 'KR', currentRiskPct: 4 }) });
  const sorted = rankFvgItems([b, a, c], 'winrate');
  assert.equal(sorted[sorted.length - 1].code, 'BBB', '1/1 100% 소표본은 뒤로');
  assert.equal(sorted[0].code, 'CCC', 'Wilson 하한 가장 높은 16/20이 최상단');
  assert.ok(sorted[1].code === 'AAA');
  assert.equal(pickVerifiedCandidates([a, b, c], 3)[0].code, 'CCC');
});

test('fvg-v2 이항근사 p-value: 16/20 vs BE 50% < 0.01, 10/20 vs 50%는 유의하지 않음', () => {
  const p1 = binomialTailPValue(16, 20, 50);
  const p2 = binomialTailPValue(10, 20, 50);
  assert.ok(p1 > 0 && p1 < 0.01, `p1=${p1}`);
  assert.ok(p2 > 0.4 && p2 < 0.7, `p2=${p2}`);
  assert.equal(binomialTailPValue(5, 0, 50), null);
  assert.equal(binomialTailPValue(5, 10, 0), null);
});

test('fvg-v2 confidenceFlag 경계: N≥10 sufficient / 3~9 low_sample / <3 insufficient', () => {
  assert.equal(classifyConfidence(10), 'sufficient');
  assert.equal(classifyConfidence(9), 'low_sample');
  assert.equal(classifyConfidence(3), 'low_sample');
  assert.equal(classifyConfidence(2), 'insufficient');
  assert.equal(classifyConfidence(0), 'insufficient');
  assert.equal(computeRankScore({ sampleSize: 9, expectancyR: 1, winRateEdgePct: 100, empiricalEdgePct: 100, wilsonLowerPct: 90, empiricalBreakEvenWinRatePct: 10 }), null);
});

// ── 3. 실측 셋업 측정: 룩어헤드 0 · 완결 거래만 · 시장별 비용 ────────────────
test('fvg-v2 실측 승률 측정: 완결 거래만 N, 진행 중(open)·만료는 N에서 제외 + KR/US 비용차 0.18%', () => {
  const bars = sineBars(300);
  const ind = computeSmcIndicators(bars);
  const kr = measureHistoricalFvgSetups(bars, 'KR', ind);
  const us = measureHistoricalFvgSetups(bars, 'US', ind);
  assert.ok(kr.stats.sampleSize > 0, '합성 시계열에서 완결 거래 표본 생성');
  assert.equal(kr.stats.sampleSize, kr.trades.length);
  assert.ok(kr.counts.openSetups >= 1, '마지막 진행 중 포지션은 N에 포함하지 않는다');
  assert.equal(kr.counts.setupsDetected, kr.trades.length + kr.counts.openSetups + kr.counts.expired + kr.counts.unfilledInvalidated);
  assert.equal(kr.stats.sampleSize, us.stats.sampleSize, '시장 비용만 다르고 표본 수 동일');
  assert.equal(Number((us.stats.expectancyPct - kr.stats.expectancyPct).toFixed(2)), 0.18, 'KR 0.41% − US 0.23% = 0.18%p');
  for (const t of kr.trades) assert.ok(t.netPct === Number(t.netPct), 'netPct 유한수');
});

test('fvg-v2 룩어헤드 0: 지표·셋업 판정은 prefix(0..i) 데이터와 완전히 동일하다', () => {
  const bars = sineBars(140);
  const fullInd = computeSmcIndicators(bars);
  // 셋업이 존재하는 i 하나를 찾는다
  let idx = -1;
  for (let i = 70; i < 120; i++) { if (evaluateFvgSetupAt(bars, fullInd, i, 'KR')) { idx = i; break; } }
  assert.ok(idx > 0, '합성 시계열에 적격 셋업 존재');
  const prefixBars = bars.slice(0, idx + 1);
  const prefixInd = computeSmcIndicators(prefixBars);
  for (const key of ['ma20', 'ma60', 'rsi', 'atr', 'ema20', 'ema50', 'adx']) {
    const a = fullInd[key][idx], b = prefixInd[key][idx];
    if (a == null || b == null) { assert.equal(a, b); continue; }
    assert.ok(Math.abs(a - b) < 1e-9, `${key}[${idx}] full=${a} prefix=${b}`);
  }
  const fullSetup = evaluateFvgSetupAt(bars, fullInd, idx, 'KR');
  const preSetup = evaluateFvgSetupAt(prefixBars, prefixInd, idx, 'KR');
  assert.deepEqual(preSetup, fullSetup, '미래 봉을 붙여도 i 시점 셋업·계획이 변하지 않는다');
});

test('fvg-v2 상태머신: PENDING 무효화/TTL 만료는 미체결에만 적용, 체결일 종가 손절·TP1 분할·TP2·시간청산', () => {
  const ind = { bodies: [1] };
  const setup = {
    market: 'KR', fvgLow: 100, midpoint: 101,
    plan: { entryMidpoint: 101, stopLoss: 95, tp1Split: 106.4, tp2Final: 113 },
  };
  const mk = (arr) => arr.map((b, i) => ({ date: `D${String(i).padStart(3, '0')}`, open: b[0], high: b[1], low: b[2], close: b[3], vol: 1000 }));

  // (a) 갭하락 시가가 지정가보다 낮으면 시가에 체결(더 좋은 체결가) 후에도 종가 손절 규칙으로 당일 종가 청산(낙관적 즉시청산 없음)
  const bInv = mk([[100, 101, 99, 100], [94, 95, 93, 90], [90, 91, 89, 90]]);
  const rInv = replayFvgSetup(bInv, ind, 0, setup, { maxIdx: 2, market: 'KR' });
  assert.equal(rInv.state, 'CLOSED');
  assert.equal(rInv.fillPrice, 94, '갭하락 시 지정가(101)가 아니라 시가(94) 체결');
  assert.equal(rInv.exitReason, 'STOP_LOSS', '종가 90 ≤ 손절 95 → 당일 종가 손절');
  assert.equal(rInv.exitPrice, 90, '시가 94가 아니라 당일 종가 90 청산(보수적)');
  assert.equal(rInv.netPct, Math.round(((90 - 94) / 94 * 100 - 0.41) * 100) / 100);

  // (b) TTL 7거래일 내 미체결 → EXPIRED
  const bExp = mk(Array.from({ length: 10 }, () => [104, 105, 103, 104]));
  const rExp = replayFvgSetup(bExp, ind, 0, setup, { maxIdx: 9, market: 'KR' });
  assert.equal(rExp.state, 'EXPIRED');

  // (c) 체결일 종가 손절: k=i+1 low 100 ≤ 101 체결(시가 104>101 → 101), 종가 94 ≤ stop 95
  const bSl = mk([[100, 101, 99, 100], [104, 104.5, 100, 94], [94, 95, 93, 94]]);
  const rSl = replayFvgSetup(bSl, ind, 0, setup, { maxIdx: 2, market: 'KR' });
  assert.equal(rSl.state, 'CLOSED');
  assert.equal(rSl.exitReason, 'STOP_LOSS');
  assert.equal(rSl.exitIdx, 1);
  assert.equal(rSl.netPct, Math.round(((94 - 101) / 101 * 100 - 0.41) * 100) / 100);

  // (d) 체결 다음날 TP1(106.4) 터치 후 본절(entry 101) 종가 이탈 → TP1_BE_EXIT
  const bBe = mk([[100, 101, 99, 100], [104, 104.5, 100, 102], [102, 107, 101.5, 100.5], [100, 101, 99, 100]]);
  const rBe = replayFvgSetup(bBe, ind, 0, setup, { maxIdx: 3, market: 'KR' });
  assert.equal(rBe.state, 'CLOSED');
  assert.equal(rBe.exitReason, 'TP1_BE_EXIT');
  assert.ok(rBe.netPct > 0, 'TP1 절반 익절 + 나머지 본절 → 비용 차감 후 소폭 양수');

  // (e) TP1·TP2 모두 터치 → TP2_DONE
  const bTp = mk([[100, 101, 99, 100], [104, 104.5, 100, 102], [102, 114, 101.5, 113.5]]);
  const rTp = replayFvgSetup(bTp, ind, 0, setup, { maxIdx: 2, market: 'KR' });
  assert.equal(rTp.state, 'CLOSED');
  assert.equal(rTp.exitReason, 'TP2_DONE');
  assert.ok(rTp.netPct > 8, `net=${rTp.netPct}`);

  // (f) 체결일에는 TP 판정을 하지 않는다(장중 순서 룩어헤드 차단): 체결일 고가 114가 TP2(113) 위여도 진행 중 FILLED
  const bFillDay = mk([[100, 101, 99, 100], [104, 114, 100, 112]]);
  const rFd = replayFvgSetup(bFillDay, ind, 0, setup, { maxIdx: 1, market: 'KR' });
  assert.equal(rFd.state, 'FILLED');
  assert.equal(rFd.completed, false);
});

test('fvg-v2 확정 봉 가드: KR 15:40 이전·US ET 16:10 이전 당일 봉 제거, 이후 유지, OHLC 불량 제거', () => {
  const bars = [
    { date: '2026-12-24', open: 100, high: 102, low: 99, close: 101, vol: 10 },
    { date: '2026-12-28', open: 101, high: 103, low: 100, close: 102, vol: 12 },
  ];
  // 2026-12-28 15:10 KST = 06:10 UTC
  const krEarly = dropUnclosedDailyBars(bars, 'KR', new Date('2026-12-28T06:10:00Z'));
  assert.equal(krEarly.droppedPartial, true);
  assert.equal(krEarly.lastBarDate, '2026-12-24');
  // 2026-12-28 15:50 KST = 06:50 UTC → 오늘 봉은 확정
  const krClosed = dropUnclosedDailyBars(bars, 'KR', new Date('2026-12-28T06:50:00Z'));
  assert.equal(krClosed.droppedPartial, false);
  assert.equal(krClosed.lastBarDate, '2026-12-28');
  // US: 2026-12-28 15:00 KST = 01:00 ET → 오늘(ET 12-28) 봉 미확정
  const usEarly = dropUnclosedDailyBars(bars, 'US', new Date('2026-12-28T06:00:00Z'));
  assert.equal(usEarly.droppedPartial, true);
  // US: 2026-12-29 07:00 KST = 17:00 ET(12-28) → 확정
  const usClosed = dropUnclosedDailyBars(bars, 'US', new Date('2026-12-28T22:00:00Z'));
  assert.equal(usClosed.droppedPartial, false);
  // OHLC 불량(high<low)·중복 날짜 제거
  const bad = [
    { date: '2026-12-24', open: 100, high: 98, low: 99, close: 100 },
    { date: '2026-12-24', open: 100, high: 102, low: 99, close: 101 },
    { date: '2026-12-24', open: 100, high: 103, low: 99, close: 102 },
    { date: '2026-12-25', open: 0, high: 0, low: 0, close: 0 },
  ];
  const cleaned = dropUnclosedDailyBars(bad, 'KR', new Date('2026-12-28T07:50:00Z'));
  assert.equal(cleaned.bars.length, 1);
  assert.equal(cleaned.bars[0].close, 102, '중복 날짜는 마지막 값 유지');
});

// ── 4. 라이브 신호 v2 필드·상태 ─────────────────────────────────────────────
test('fvg-v2 라이브 신호: 필수 v2 필드·하위호환 필드 존재, 체결된 셋업은 FILLED_OPEN으로 신규 추천 제외', () => {
  const bars = [];
  for (let i = 0; i < 82; i++) bars.push({ date: `D${String(i).padStart(3, '0')}`, open: 100, high: 100.5, low: 99.5, close: 100, vol: 1000 });
  bars[67] = { ...bars[67], high: 101.5 };
  bars[68] = { date: 'D068', open: 100, high: 100.5, low: 99.8, close: 100.2, vol: 1000 };
  bars[69] = { date: 'D069', open: 101, high: 111, low: 100.8, close: 110, vol: 5000 };
  bars[70] = { date: 'D070', open: 110, high: 115, low: 111, close: 115, vol: 5000 };
  bars[71] = { date: 'D071', open: 112, high: 113, low: 104, close: 112, vol: 3000 };
  for (let i = 72; i < 82; i++) bars[i] = { ...bars[i], open: 114, high: 115, low: 113, close: 114 };
  const sig = analyzeSingleStockFvgSmc({ code: 'T', name: '테스트', market: 'KR', symbol: 'T' }, bars);
  assert.ok(sig);
  assert.equal(sig.status, 'FILLED_OPEN', 'v22.7: TTL 내 체결된 셋업은 EXPIRED가 아니라 FILLED_OPEN(신규 추천 제외)');
  assert.equal(sig.proPassed, false);
  assert.equal(sig.fvgBox.retestWithinTtl, true);
  assert.equal(sig.fvgBox.firstRetestOffset, 1);
  assert.equal(sig.plan.maxRewardR, 1.45);
  assert.equal(sig.plan.expectedValueR, null);
  assert.equal(sig.strategyVersion, FVG_STRATEGY_VERSION);
  assert.equal(sig.schemaVersion, 'fvg-report-2.0');
  assert.ok(sig.setupId.startsWith('KR:T:' + sig.fvgBox.formedDate));
  assert.ok(sig.winRateStats && typeof sig.winRateStats.badge === 'string');
  assert.equal(sig.plan.costPct, 0.41);
  assert.ok(sig.plan.rrAfterCost != null && sig.plan.breakEvenWinRatePct != null);
  assert.ok(typeof sig.invalidationText === 'string' && sig.invalidationText.length > 5);
  assert.ok(typeof sig.counterpoint === 'string' && sig.counterpoint.length > 5);
  assert.ok(['A', 'B', 'C', '관찰'].includes(sig.qualityTier));
  assert.ok(!String(sig.tier).includes('S+'), 'S+ 등급 제거');
  assert.ok(sig.score <= 100);
  assert.ok(sig.checklist.adx14 === null || typeof sig.checklist.adx14 === 'number');
});

test('fvg-v2 반론·무효화 문구: 표본 없음/약세 국면/괴리 과대를 데이터 근거로 표시', () => {
  const it = sampleItem({
    winRateStats: computeWinRateStats([], { market: 'KR', currentRiskPct: 3.7 }),
    counterFacts: { distToMidPct: 6.5, riskPct: 3.7 },
    checklist: { snr: true, sweep: true, mss: false, ma60Trend: true, rsiSafe: true, rsiNow: 55, volRatio: 1.2 },
  });
  const cp = buildCounterpoint(it, { label: '약세', breadthMa60Pct: 25 });
  assert.match(cp, /표본 부족/);
  assert.match(cp, /약세/);
  assert.match(cp, /추격 금지/);
  const cp2 = buildCounterpoint({ ...it, counterFacts: {}, winRateStats: computeWinRateStats([], { market: 'KR', currentRiskPct: 3.7 }) }, null);
  assert.match(cp2, /MSS 없이 Sweep만/);
  const inv = buildInvalidationText(it);
  assert.match(inv, /14,282원/);
  assert.match(inv, /14,200원/);
  assert.match(inv, /TTL 5거래일/);
});

test('fvg-v2 시장 국면: 브레드스·ADX 중앙값으로 강세 추세/약세 라벨', () => {
  const mk = (above, adx, atr) => ({ aboveMa60: above, aboveMa20: above, up: above, atrPct: atr, adx14: adx, adxBull: adx >= 20, emaTrend: above, market: 'KR' });
  const strong = buildRegimeContext([mk(true, 25, 2), mk(true, 24, 2.2), mk(true, 26, 2.1), mk(false, 22, 2.3)]);
  assert.equal(strong.overall.label, '강세 추세');
  assert.equal(strong.overall.breadthMa60Pct, 75);
  const weak = buildRegimeContext([mk(false, 15, 2), mk(false, 14, 2), mk(true, 16, 2), mk(false, 13, 2)]);
  assert.equal(weak.overall.label, '약세');
  const hv = buildRegimeContext([mk(true, 25, 5), mk(true, 24, 4.5), mk(true, 26, 4.8), mk(true, 22, 4.2)]);
  assert.match(hv.overall.label, /고변동성/);
  const bars = sineBars(90);
  const sum = summarizeStockForRegime(bars, computeSmcIndicators(bars));
  assert.ok(sum && typeof sum.aboveMa60 === 'boolean' && sum.atrPct > 0);
});

// ── 5. 전일 대비 신호 변화 · 텔레그램 포맷 ───────────────────────────────────
test('fvg-v2 신호 변화: 신규 도달/유지/무효화 분리, 목록 누락은 미관측(무효화 아님)', () => {
  const prev = { dateKey: '2026-12-25', items: [
    { code: 'A', name: '에이', status: 'RETEST_NOW', fvgBox: { formedDate: '2026-12-23' } },
    { code: 'B', name: '비', status: 'LIMIT_WAITING', fvgBox: { formedDate: '2026-12-24' } },
    { code: 'C', name: '씨', status: 'RETEST_NOW', fvgBox: { formedDate: '2026-12-24' } },
    { code: 'D', name: '디', status: 'LIMIT_WAITING', fvgBox: { formedDate: '2026-12-24' } },
    { code: 'F', name: '에프', status: 'RETEST_NOW', fvgBox: { formedDate: '2026-12-20' } },
  ] };
  const cur = [
    { code: 'A', name: '에이', status: 'RETEST_NOW', fvgBox: { formedDate: '2026-12-23' } }, // 유지
    { code: 'B', name: '비', status: 'RETEST_NOW', fvgBox: { formedDate: '2026-12-24' } },  // 신규 도달
    { code: 'D', name: '디', status: 'INVALIDATED', fvgBox: { formedDate: '2026-12-24' } }, // 무효화
    { code: 'E', name: '이', status: 'RETEST_NOW', fvgBox: { formedDate: '2026-12-26' } },  // 신규
    { code: 'F', name: '에프', status: 'TIME_EXIT', fvgBox: { formedDate: '2026-12-20' } }, // 시간청산
    // C는 누락 → unobserved
  ];
  const { items, signalChanges } = classifyReportChanges(cur, prev);
  const byCode = Object.fromEntries(items.map((it) => [it.code, it.changeStatus]));
  assert.equal(byCode.A, 'MAINTAINED');
  assert.equal(byCode.B, 'NEW_REACH');
  assert.equal(byCode.D, 'INVALIDATED');
  assert.equal(byCode.E, 'NEW_REACH');
  assert.equal(byCode.F, 'TIME_EXIT', 'TIME_EXIT도 변화 분류에 포함');
  assert.deepEqual(signalChanges.maintained.map((x) => x.code), ['A']);
  assert.deepEqual(signalChanges.invalidated.map((x) => x.code), ['D']);
  assert.deepEqual(signalChanges.unobserved.map((x) => x.code), ['C'], 'C는 무효화가 아니라 미관측');
  // 전일 리포트 자체가 없으면 모두 신규
  const fresh = classifyReportChanges(cur, null);
  assert.equal(fresh.signalChanges.maintained.length, 0);
  assert.ok(fresh.items.every((it) => it.changeStatus !== 'MAINTAINED'));
});

test('fvg-v2 텔레그램: 결론→국면→데이터→Top→실측 승률 후보→관망/무효화 순서, 3800자 이내, 과장 문구 제거', () => {
  const items = [
    sampleItem({ code: '034020', name: '두산에너빌리티', status: 'RETEST_NOW', changeStatus: 'NEW_REACH' }),
    sampleItem({ code: 'NVDA', name: 'NVIDIA', market: 'US', symbol: 'NVDA', status: 'LIMIT_WAITING', changeStatus: 'MAINTAINED', plan: { entryMidpoint: 386.22, stopLoss: 360.1, tp1Split: 409.6, tp2Final: 438.4, riskPct: 6.8, rewardPct: 13.5, rrAfterCost: 1.18, breakEvenWinRatePct: 44.1, costPct: 0.23 } }),
    sampleItem({ code: '999999', name: '무효종목', status: 'INVALIDATED', changeStatus: 'INVALIDATED', winRateStats: computeWinRateStats([], { market: 'KR', currentRiskPct: 4 }) }),
  ];
  const report = {
    generatedAtKst: '2026-12-28 16:00 KST', dateKey: '2026-12-28', scannedCount: 48,
    conclusion: buildConclusion({ items }),
    regime: buildRegimeContext(Array.from({ length: 10 }, (_, i) => ({ aboveMa60: i < 7, aboveMa20: i < 6, up: i < 6, atrPct: 2.5, adx14: 22, adxBull: true, emaTrend: true, market: i < 2 ? 'US' : 'KR' }))),
    dataIntegrity: { closedBarOnly: true, partialDropped: 0, scannedCount: 48, requestedCount: 48, markets: { KR: { lastBarDate: '2026-12-28', stale: false }, US: { lastBarDate: '2026-12-26', stale: false } } },
    signalChanges: { unobserved: [] },
    items,
  };
  const txt = formatFvgTelegramReport(report);
  assert.ok(txt.length <= TELEGRAM_MAX_CHARS, `len=${txt.length}`);
  assert.match(txt, /결론:/);
  assert.match(txt, /시장 국면/);
  assert.match(txt, /확정 일봉 48\/48종목/);
  assert.match(txt, /핵심 Top/);
  assert.match(txt, /실측 승률형 상위 후보/);
  assert.match(txt, /두산에너빌리티\(034020\)/);
  assert.match(txt, /비용 후 R:R/);
  assert.match(txt, /손익분기/);
  assert.match(txt, /실측 승률 80%\(16\/20\)/); // 소표본 아님(16/20)
  assert.match(txt, /무효화/);
  assert.match(txt, /반론/);
  assert.ok(!/승률 68%|S\+|챔피언/.test(txt), '과장 문구 금지');
  const order = ['결론:', '시장 국면', '데이터:', '핵심 Top', '실측 승률형 상위 후보', '🔴 무효화·만료'];
  let last = -1;
  for (const k of order) { const pos = txt.indexOf(k); assert.ok(pos > last, `순서 ${k}`); last = pos; }
});

test('fvg-v2 텔레그램: 검증 후보 0개면 명시적 관망 문구 · 구버전 리포트 스키마도 안전 렌더', () => {
  const lowOnly = [sampleItem({ code: '111111', name: '<b>소표본</b>', changeStatus: 'NEW_REACH',
    winRateStats: computeWinRateStats(makeTrades(1, 0), { market: 'KR', currentRiskPct: 4 }) })];
  const rep = { generatedAtKst: '2026-12-28 16:00 KST', scannedCount: 48, items: lowOnly, conclusion: buildConclusion({ items: lowOnly }), signalChanges: {} };
  const txt = formatFvgTelegramReport(rep);
  assert.match(txt, /오늘 기준 충족 종목 없음 — 소표본\/기댓값 미달로 관망 권장/);
  assert.ok(!txt.includes('<b>'), '외부 문자열의 HTML 꺾쇠 제거(XSS/마크업 주입 방지)');
  assert.match(txt, /검증 후보 0/);

  // v21.0 구 리포트 (regime/conclusion/winRateStats/changeStatus 없음)
  const old = {
    generatedAtKst: '2026-12-27 16:00 KST', sessionLabel: '정규장 마감(16:00 KST 자동)', scannedCount: 48,
    items: [{ code: '034020', name: '두산에너빌리티', market: 'KR', status: 'LIMIT_WAITING', statusLabel: '50% 지정가 대기', tier: 'S', score: 88,
      plan: { entryMidpoint: 14750, stopLoss: 14200, tp1Split: 15200, tp2Final: 15800, riskPct: 3.7, rewardPct: 7.1 } }],
  };
  const oldTxt = formatFvgTelegramReport(old);
  assert.match(oldTxt, /FVG 3단계 시장 구조 리포트/);
  assert.match(oldTxt, /두산에너빌리티\(034020\)/);
  assert.match(oldTxt, /통계 미검증/);
  assert.ok(oldTxt.length > 40);
});

test('fvg-v2 포맷 헬퍼: 가격·국면·데이터 줄', () => {
  assert.equal(fmtPrice(14750, 'KR'), '14,750원');
  assert.equal(fmtPrice(386.22, 'US'), '$386.22');
  assert.equal(formatRegimeLine(null), '');
  assert.equal(formatDataLine(null), '');
  const di = { scannedCount: 48, requestedCount: 48, partialDropped: 1, markets: { KR: { lastBarDate: '2026-12-28', stale: false }, US: { lastBarDate: '2026-12-26', stale: true } } };
  assert.match(formatDataLine(di), /부분봉 제외 1/);
  assert.match(formatDataLine(di), /US 2026-12-26\(지연\)/);
});
