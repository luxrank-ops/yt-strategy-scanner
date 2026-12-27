// strategy-lab/src/config.mjs — 비용·게이트·등급 기준 상수 (단일 정본)
// 근거: 기존 스캐너 backtest.js(FEE_SLIPPAGE_PCT 0.25% 왕복)보다 보수적·명시적으로 분해.
//  - 수수료 0.015%/측(온라인 증권사), 거래세 0.18%(매도, KRX), 슬리피지 0.10%/측
//  → KR 왕복 0.41%, US 왕복 0.23%. 비용 스트레스 테스트는 슬리피지 2배.

export const COST_MODEL = Object.freeze({
  commissionPctPerSide: 0.015,
  taxSellPctKR: 0.18,
  taxSellPctUS: 0,
  slippagePctPerSide: 0.10,
  label: '수수료 0.015%/측 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%/측',
});

/** 시장별 왕복 비용(%) */
export function roundTripCostPct(market, multiplier = 1) {
  const slip = COST_MODEL.slippagePctPerSide * multiplier;
  const tax = String(market).toUpperCase() === 'US' ? COST_MODEL.taxSellPctUS : COST_MODEL.taxSellPctKR;
  return +(COST_MODEL.commissionPctPerSide * 2 + tax + slip * 2).toFixed(4);
}

/** 레드팀 게이트 기준 (전부 실측 OOS 기준) */
export const GATE = Object.freeze({
  minOosTrades: 8,
  minTotalTrades: 24,
  minProfitFactor: 1.15,
  minExpectancyR: 0.0,
  maxMcPValue: 0.05,            // 몬테카를로: P(기댓값 ≤ 0) ≤ 5%
  maxDegradation: 0.75,         // IS→OOS 기댓값 감소율 ≤ 75% (IS는 격자 선택 편향으로 낙관적 → OOS가 IS의 25% 이상 유지 요구)
  maxSingleTradeProfitShare: 0.4, // 단일 거래 수익 기여 ≤ 40%
  maxSingleSymbolShare: 0.6,    // 단일 종목 거래 비중 ≤ 60%
  minPositiveFoldRate: 0.5,     // 워크포워드 폴드의 절반 이상 기대수익 > 0
  costStressMultiplier: 2,      // 슬리피지 2배에서도 PF > 1
  minHoldoutPolicyTrades: 8,    // 독립 홀드아웃(국면 스위치 적용 후) 최소 거래 수 — 미달 시 채택 보류(HOLD)
  // 2026-12-27 레드팀(Opus 5.6·GPT 6.3) 지적 반영: 홀드아웃 수익성 하드 게이트(표본≥8인 경우에만 적용)
  minHoldoutExpectancyR: 0.0,   // 독립 홀드아웃(국면 스위치 후) 기대수익 > 0
  minHoldoutProfitFactor: 1.15, // 독립 홀드아웃(국면 스위치 후) PF ≥ 1.15
  maxFdrQValue: 0.05,           // Benjamini-Hochberg FDR 보정 q ≤ 0.05 (다중검정 보정) — 미달 시 보류
});

/** 자동 등급 컷 */
export const GRADE_CUTS = Object.freeze({ A: 78, B: 62, C: 45 });

/** 몬테카를로 기본값 */
export const MC_DEFAULTS = Object.freeze({
  runs: 1000,
  seed: 20261227,
  extraSlippageMaxPct: 0.20, // 거래당 추가 랜덤 슬리피지 U(0, 0.20%) — 왕복 기준
  positionWeight: 0.2,       // 동시 5포지션 등가중
});

/** 워크포워드 기본값 */
export const WF_DEFAULTS = Object.freeze({
  isRatio: 0.7,   // In-Sample 70% / Out-of-Sample 30%
  folds: 3,       // IS 이후 구간을 3개 폴드로 추가 검증(확장 윈도우)
});

/** 업그레이드 탐색 제약(과최적화 방지: 작은 이산 격자만) */
export const UPGRADE_SPACE = Object.freeze({
  maRule: ['PRICE_NEAR_MA20', 'MA5_ABOVE_MA20', 'GOLDEN_CROSS'],
  rsiBands: [[30, 70], [35, 65], [40, 65], [40, 70], [45, 70], [30, 60]],
  volumeRatios: [0.8, 1.0, 1.2, 1.5],
  buyBandPcts: [1.0, 2.0, 3.0],
  stopLossPcts: [2.5, 3.5, 4.5, 5.5, 7.0],
  rrTargets: [1.5, 2.0, 2.5],     // sellTargetPct = stopLossPct × rr
  rrFinals: [3.0, 4.0],          // takeProfitPct = stopLossPct × rrFinal
  maxHoldDays: [10, 20, 30],
});

export const DEFAULT_THRESHOLDS = 'strategy-lab/out/grade-thresholds.json';
