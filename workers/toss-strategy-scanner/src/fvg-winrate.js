// ============================================================================
// src/fvg-winrate.js — FVG 셋업 실측 승률·비용 수학·통계 랭킹 (v22.7 FVG 리포트 v2)
// GitHub 오픈소스 장착:
// 1. erikfox/wilson-interval (MIT, npm wilson-interval@6.0.1, 0 deps 6.6KB ESM)
//    → 소표본 승률 보수 랭킹: 70%(14/20) Wilson 하한 48.1% > 100%(1/1) 20.7%
// 2. simple-statistics (ISC, v8.0.1, 이미 의존성) — binomialDistribution()
//    → 실측 손익분기 승률 대비 단측 exact 이항근사 p-value(참고용, 다중비교 미보정)
// 원칙:
// - 비용은 왕복 기준 KR 0.41% / US 0.23% (수수료·거래세·슬리피지 모델 가정).
// - 분할 구조 최대 보상 = 0.5×0.9R + 0.5×2.0R = 1.45R (최종 2.0R은 잔여 50% 기준).
// - 완결 거래만 sampleSize(N)에 집계. N≥10 전까지 '검증 후보' 금지.
// - 손익분기 승률은 (a) 플랜 이론 BE(현재 R:R+비용)와 (b) 실측 경험 BE(평균 순손익 기반)를 분리한다.
// ============================================================================

import wilson from 'wilson-interval';
import { binomialDistribution } from 'simple-statistics';

/** 시장별 왕복 거래비용(%) — 수수료 0.015%×2 + 거래세 0.18%(매도) + 슬리피지 0.10%×2 ≈ KR 0.41%, US 0.23% */
export const ROUND_TRIP_COST_PCT = Object.freeze({ KR: 0.41, US: 0.23 });
export const MAX_REWARD_R = 1.45; // 0.5×0.9R + 0.5×2.0R

function round1(n) { return Math.round(Number(n) * 10) / 10; }
function round2(n) { return Math.round(Number(n) * 100) / 100; }
function round3(n) { return Math.round(Number(n) * 1000) / 1000; }
function round4(n) { return Math.round(Number(n) * 10000) / 10000; }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

export function getRoundTripCostPct(market) {
  return market === 'US' ? ROUND_TRIP_COST_PCT.US : ROUND_TRIP_COST_PCT.KR;
}

/**
 * 플랜 이론 비용 수학 (현재 R:R + 왕복비용)
 * - costR = costPct / riskPct (1R = entry − stop)
 * - 비용 후 R:R = (1.45 − costR) / (1 + costR)
 * - 이론 손익분기 승률 = 100 × (1 + costR) / (1.45 + 1)  [전승 +1.45R·전패 −1R 가정]
 */
export function computePlanCostMath({ riskPct, market }) {
  const rp = Number(riskPct);
  const costPct = getRoundTripCostPct(market);
  if (!Number.isFinite(rp) || rp <= 0) {
    return { costPct, costR: null, rrAfterCost: null, breakEvenWinRatePct: null, maxRewardR: MAX_REWARD_R };
  }
  const costR = costPct / rp;
  const rrAfterCost = Math.max(0, (MAX_REWARD_R - costR) / (1 + costR));
  const breakEvenWinRatePct = (100 * (1 + costR)) / (MAX_REWARD_R + 1);
  return {
    costPct,
    costR: round3(costR),
    rrAfterCost: round2(rrAfterCost),
    breakEvenWinRatePct: round1(breakEvenWinRatePct),
    maxRewardR: MAX_REWARD_R,
  };
}

/** Wilson 95% 신뢰구간(%). n<=0이면 null */
export function wilsonBoundsPct(wins, n, confidence = 0.95) {
  const w = Math.max(0, Math.min(Number(n) || 0, Math.round(Number(wins) || 0)));
  const total = Math.round(Number(n) || 0);
  if (!(total > 0)) return null;
  try {
    const r = wilson(w, total, { confidence });
    return { lowPct: round1(r.low * 100), highPct: round1(r.high * 100) };
  } catch {
    return null;
  }
}

/** 단측 exact binomial p-value: P(X ≥ wins | n, p0) — 거래 독립·동일 승률 가정의 참고용 근사 */
export function binomialTailPValue(wins, n, p0Pct) {
  const total = Math.round(Number(n) || 0);
  const w = Math.round(Number(wins) || 0);
  const p0 = Number(p0Pct);
  if (!(total > 0) || !Number.isFinite(p0) || p0 <= 0 || p0 >= 100 || w < 0 || w > total) return null;
  try {
    const pmf = binomialDistribution(total, p0 / 100);
    let s = 0;
    for (let k = w; k <= total; k++) s += Number(pmf[k]) || 0;
    return round4(clamp(s, 0, 1));
  } catch {
    return null;
  }
}

export function classifyConfidence(sampleSize) {
  const n = Number(sampleSize) || 0;
  if (n >= 10) return 'sufficient';
  if (n >= 3) return 'low_sample';
  return 'insufficient';
}

export function confidenceNote(flag) {
  if (flag === 'sufficient') return '표본 내 기준 충족(N≥10) — 48종목 다중비교 미보정·OOS 미검증·통계적 유의성 보장 아님';
  if (flag === 'low_sample') return '소표본(N 3~9) — 승률 신뢰구간이 매우 넓음';
  return '표본 부족(N<3) — 승률 해석 금지';
}

/**
 * 완결 거래 배열 → 실측 승률 통계
 * @param {Array<{netPct:number, riskPct:number}>} trades 완결(청산까지 끝난) 거래만
 * @param {{market?:string, currentRiskPct?:number}} opts
 */
export function computeWinRateStats(trades, opts = {}) {
  const market = opts.market === 'US' ? 'US' : 'KR';
  const list = Array.isArray(trades) ? trades.filter((t) => t && Number.isFinite(Number(t.netPct))) : [];
  const n = list.length;
  const wins = list.filter((t) => Number(t.netPct) > 0).length;
  const losses = n - wins;
  const winTrades = list.filter((t) => Number(t.netPct) > 0);
  const lossTrades = list.filter((t) => Number(t.netPct) <= 0);
  const sums = (arr) => arr.reduce((a, t) => a + Number(t.netPct), 0);
  const rOf = (t) => (Number(t.riskPct) > 0 ? Number(t.netPct) / Number(t.riskPct) : null);
  const winRs = winTrades.map(rOf).filter((v) => v != null && Number.isFinite(v));
  const lossRs = lossTrades.map(rOf).filter((v) => v != null && Number.isFinite(v));
  const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

  const winRatePct = n ? round1((wins / n) * 100) : null;
  const avgWinPct = winTrades.length ? round2(mean(winTrades.map((t) => Number(t.netPct)))) : null;
  const avgLossPct = lossTrades.length ? round2(mean(lossTrades.map((t) => Number(t.netPct)))) : null;
  const avgWinR = winRs.length ? mean(winRs) : null;
  const avgLossR = lossRs.length ? mean(lossRs) : null;
  const payoffRatio = (avgWinPct != null && avgLossPct != null && avgLossPct !== 0) ? round2(Math.abs(avgWinPct / avgLossPct)) : null;

  const lossAbs = Math.abs(sums(lossTrades));
  const gainSum = sums(winTrades);
  const profitFactor = losses > 0 ? (lossAbs > 0 ? round2(gainSum / lossAbs) : null) : null;

  const expectancyPct = n ? round2(sums(list) / n) : null;
  const allRs = list.map(rOf).filter((v) => v != null && Number.isFinite(v));
  const expectancyR = allRs.length ? round3(mean(allRs)) : null;

  // 플랜 이론 BE(현재 R:R + 비용) — 기준 riskPct: 현재 플랜 위험폭, 없으면 측정 거래 평균 위험폭
  const measuredRiskPcts = list.map((t) => Number(t.riskPct)).filter((v) => Number.isFinite(v) && v > 0);
  const riskPctRef = Number(opts.currentRiskPct) > 0 ? Number(opts.currentRiskPct) : (measuredRiskPcts.length ? mean(measuredRiskPcts) : null);
  const planMath = computePlanCostMath({ riskPct: riskPctRef, market });

  // 실측 경험 BE = |평균 순손실R| / (평균 순이익R + |평균 순손실R|) — 가변 손익·분할청산 왜곡 반영
  let empiricalBreakEvenWinRatePct = null;
  if (n > 0) {
    if (losses === 0 && wins > 0) empiricalBreakEvenWinRatePct = 0;
    else if (wins === 0) empiricalBreakEvenWinRatePct = 100;
    else if (avgWinR != null && avgLossR != null && avgWinR > 0 && avgLossR < 0) {
      empiricalBreakEvenWinRatePct = round1((100 * Math.abs(avgLossR)) / (avgWinR + Math.abs(avgLossR)));
    }
  }

  const winRateEdgePct = (winRatePct != null && planMath.breakEvenWinRatePct != null) ? round1(winRatePct - planMath.breakEvenWinRatePct) : null;
  const empiricalEdgePct = (winRatePct != null && empiricalBreakEvenWinRatePct != null) ? round1(winRatePct - empiricalBreakEvenWinRatePct) : null;

  const wilsonB = wilsonBoundsPct(wins, n);
  const binomialPValue = (n >= 3 && empiricalBreakEvenWinRatePct != null) ? binomialTailPValue(wins, n, empiricalBreakEvenWinRatePct) : null;

  const confidenceFlag = classifyConfidence(n);
  const edgeForBadge = empiricalEdgePct != null ? Math.min(winRateEdgePct ?? empiricalEdgePct, empiricalEdgePct) : null;
  const wilsonBeatsEmpBe = (wilsonB != null && empiricalBreakEvenWinRatePct != null) ? wilsonB.lowPct > empiricalBreakEvenWinRatePct : false;
  const positiveEdge = edgeForBadge != null && edgeForBadge > 0 && expectancyPct != null && expectancyPct > 0;

  let badge = '표본 없음';
  if (n > 0) {
    if (n >= 10) {
      badge = (positiveEdge && wilsonBeatsEmpBe) ? '검증 후보' : '우위 없음';
    } else {
      badge = positiveEdge ? '소표본 참고' : '우위 없음';
    }
  }

  const stats = {
    sampleSize: n,
    wins,
    losses,
    winRatePct,
    avgWinPct,
    avgLossPct,
    payoffRatio,
    expectancyPct,
    expectancyR,
    profitFactor,
    breakEvenWinRatePct: planMath.breakEvenWinRatePct,
    empiricalBreakEvenWinRatePct,
    winRateEdgePct,
    empiricalEdgePct,
    wilsonLowerPct: wilsonB ? wilsonB.lowPct : null,
    wilsonUpperPct: wilsonB ? wilsonB.highPct : null,
    binomialPValue,
    binomialPValueNote: '단측 exact 이항근사(거래 독립·동일 승률 가정, 다중비교 미보정) — 참고용',
    confidenceFlag,
    confidenceNote: confidenceNote(confidenceFlag),
    badge,
    costPct: planMath.costPct,
    costR: planMath.costR,
    rrAfterCost: planMath.rrAfterCost,
    riskPctRef: riskPctRef != null ? round2(riskPctRef) : null,
    method: '확정 일봉 5년 · 완결 거래만 N · 3단계 FVG(Sweep·MSS·SNR≥1.4)+MA60·RSI≤70 → 50% 중앙가 지정가 7봉 TTL → 종가 손절(ATR 0.6× 버퍼·위험폭 5~10% clamp·당일 종가 청산 가정) / 1차 0.9R 50% 분할 후 다음 봉부터 본절 종가 기준 / 최종 2.0R / 최대 22봉 · 왕복비용(KR 0.41%·US 0.23%) 차감 · 체결일 TP 미판정 · PF·기댓값은 순수익률(%) 기준, 경험 BE는 평균 순손익 R 기준',
    executionAssumption: '신호봉 종가 확정 후 다음 거래일부터 50% 지정가 체결 · 종가 손절은 당일 종가가 손절선 이하일 때 당일 종가 청산(종가 주문) 가정 · TP1 터치 봉은 TP 미판정 및 본절 전환 후 다음 봉부터 적용 · 실제는 동시호가·갭·호가단위에 따라 달라질 수 있음',
    disclaimer: '유니버스가 현재 주도주 고정이라 생존·선택편향이 있고 5년 일봉 한정 표본이다. N≥10은 최소 기준일 뿐 통계적 유의성 보장이 아니다. 투자 권유 아님.',
  };
  stats.rankScore = computeRankScore(stats);
  return stats;
}

/** 종합 점수(0~100): N<10은 null(통계 랭킹 제외). 기댓값·승률 우위·Wilson 하한·표본수를 결합 */
export function computeRankScore(stats) {
  const s = stats || {};
  const n = Number(s.sampleSize) || 0;
  if (n < 10) return null;
  const edge = Math.min(
    Number.isFinite(Number(s.winRateEdgePct)) ? Number(s.winRateEdgePct) : -99,
    Number.isFinite(Number(s.empiricalEdgePct)) ? Number(s.empiricalEdgePct) : -99,
  );
  const expR = Number.isFinite(Number(s.expectancyR)) ? Number(s.expectancyR) : -99;
  const wilsonEdge = (Number.isFinite(Number(s.wilsonLowerPct)) && Number.isFinite(Number(s.empiricalBreakEvenWinRatePct)))
    ? Number(s.wilsonLowerPct) - Number(s.empiricalBreakEvenWinRatePct)
    : -99;
  const parts = {
    edge: 35 * clamp(edge / 10, 0, 1),
    expectancy: 30 * clamp(expR / 0.4, 0, 1),
    wilson: 20 * clamp(wilsonEdge / 15, 0, 1),
    sample: 15 * Math.min(n, 10) / 10,
  };
  return round1(parts.edge + parts.expectancy + parts.wilson + parts.sample);
}

const BADGE_ORDER = { '검증 후보': 4, '소표본 참고': 3, '우위 없음': 2, '표본 없음': 1 };

export function badgeRank(badge) { return BADGE_ORDER[badge] || 0; }

/**
 * FVG items 정렬 (원본 불변)
 * sortKey: 'composite'(기본, 종합 점수) | 'winrate'(Wilson 하한→승률) | 'expectancy'(기댓값→PF) | 'rr'(비용 후 R:R)
 * 모든 통계 정렬은 표본 N≥10 그룹을 N<10 그룹보다 앞에 둔다(소표본 고승률 함정 차단).
 */
export function rankFvgItems(items, sortKey = 'composite') {
  const arr = Array.isArray(items) ? items.slice() : [];
  const st = (it) => it?.winRateStats || {};
  const num = (v, d = -Infinity) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const nOf = (it) => num(st(it).sampleSize, 0);
  const grouped = (it) => (nOf(it) >= 10 ? 1 : 0);
  const keyOf = {
    composite: (it) => {
      const s = st(it);
      return [num(s.rankScore, -1), num(s.wilsonLowerPct, -1), num(s.winRateEdgePct, -999), num(it?.score, 0)];
    },
    winrate: (it) => {
      const s = st(it);
      return [num(s.wilsonLowerPct, -1), num(s.winRatePct, -1), num(s.rankScore, -1)];
    },
    expectancy: (it) => {
      const s = st(it);
      return [num(s.expectancyPct, -999), num(s.profitFactor, -1), num(s.rankScore, -1)];
    },
    rr: (it) => {
      const s = st(it);
      const rr = it?.plan?.rrAfterCost != null ? it.plan.rrAfterCost : s.rrAfterCost;
      return [num(rr, -1), num(s.expectancyPct, -999), num(s.rankScore, -1)];
    },
  };
  const kf = keyOf[sortKey] || keyOf.composite;
  arr.sort((a, b) => {
    const g = grouped(b) - grouped(a);
    if (g !== 0) return g;
    const ka = kf(a); const kb = kf(b);
    for (let i = 0; i < ka.length; i++) {
      if (kb[i] !== ka[i]) return kb[i] - ka[i];
    }
    return 0;
  });
  return arr;
}

/** 상위 실측 승률형 후보: badge==='검증 후보'만, rankScore 순 */
export function pickVerifiedCandidates(items, limit = 3) {
  return rankFvgItems(items, 'composite')
    .filter((it) => it?.winRateStats?.badge === '검증 후보')
    .slice(0, limit);
}
