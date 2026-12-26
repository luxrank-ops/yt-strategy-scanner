// ============================================================================
// src/engine-guard.js — 계산 검증기 · 백테스트 신뢰도 점수 · 리스크 가드 (v22.0, 고도화 엔진)
// 상위모델(Arena: claude-opus-5-6 / gpt-6.3-astra) 코드리뷰의 고도화 제안 반영:
//  1) 지표 출력 NaN/Infinity/범위 위반 자가진단 (validateIndicatorOutputs)
//  2) 수익률과 분리된 백테스트 신뢰도 점수 + 검증 불가(UNVERIFIED)/무효(INVALID) 차단
//     (calculateBacktestConfidence)
//  3) 손익비·비용 반영 손익분기 승률 (assessRiskReward) — 수치는 바꾸지 않고 경고만.
// 순수 함수만 두며(네트워크·KV 무접근) 단위 테스트로 전량 검증한다.
// ============================================================================

export const ENGINE_GUARD_VERSION = '22.0.0';
export const DEFAULT_ROUND_TRIP_COST_PCT = 0.25;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** 기술적 지표 출력의 수치 안정성·범위 검사. */
export function validateIndicatorOutputs(ind) {
  if (!ind || typeof ind !== 'object') return { ok: false, issues: ['EMPTY_INDICATORS'], checked: 0 };
  const issues = [];
  let checked = 0;
  const checkFinite = (label, v) => { if (v === null || v === undefined) return; checked++; if (!isNum(v)) issues.push(`${label}_NOT_FINITE`); };
  ['rsi', 'atr', 'adx', 'cci', 'vwap20', 'ma5', 'ma20', 'ma60', 'ma120', 'support20', 'resistance20', 'high60', 'low60'].forEach((k) => checkFinite(k, ind[k]));
  if (ind.bb && typeof ind.bb === 'object') {
    ['upper', 'middle', 'lower', 'pctB', 'bandwidthPct'].forEach((k) => checkFinite(`bb_${k}`, ind.bb[k]));
    if (isNum(ind.bb.upper) && isNum(ind.bb.lower) && ind.bb.upper < ind.bb.lower) issues.push('BB_BAND_INVERTED');
  }
  if (isNum(ind.rsi) && (ind.rsi < 0 || ind.rsi > 100)) issues.push('RSI_OUT_OF_RANGE');
  if (isNum(ind.adx) && (ind.adx < 0 || ind.adx > 100)) issues.push('ADX_OUT_OF_RANGE');
  if (isNum(ind.atr) && ind.atr < 0) issues.push('ATR_NEGATIVE');
  if (isNum(ind.atrPct) && ind.atrPct < 0) issues.push('ATR_PCT_NEGATIVE');
  if (isNum(ind.bb?.pctB) && (ind.bb.pctB < -1 || ind.bb.pctB > 2)) issues.push('BB_PCTB_EXTREME');
  return { ok: issues.length === 0, issues: Array.from(new Set(issues)), checked };
}

/**
 * 백테스트 신뢰도 점수(0~100). 수익률·승률과 독립해서 "이 숫자를 믿어도 되는가"를 채점한다.
 * meta(엔진이 증명 가능한 것만 true로 넘긴다):
 *  lookaheadFree:boolean, splitDiscipline:boolean, executionModel:boolean, costsApplied:boolean,
 *  usedOosForSelection:boolean, oosTrades:number, filterCoveragePct:number(0~100), dataCompletenessPct:number(0~100)
 * 상태: VERIFIED | UNVERIFIED(핵심 검증 정보 없음, 상한 49) | INVALID(미래참조·경계누수·OOS 선택 확인, 상한 39)
 */
export function calculateBacktestConfidence(metrics, meta = {}) {
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const x = meta && typeof meta === 'object' ? meta : {};
  const invalidReasons = [];
  if (x.lookaheadFree === false) invalidReasons.push('LOOKAHEAD_DETECTED');
  if (x.usedOosForSelection === true) invalidReasons.push('OOS_USED_FOR_SELECTION');
  if (x.splitDiscipline === false) invalidReasons.push('IS_OOS_BOUNDARY_LEAK');

  const breakdown = {
    lookaheadFree: x.lookaheadFree === true ? 20 : 0,
    splitDiscipline: x.splitDiscipline === true ? 20 : 0,
    executionModel: x.executionModel === true ? 20 : 0,
    costs: x.costsApplied === true ? 10 : 0,
    sample: Math.round(15 * Math.min(1, Math.max(0, Number(x.oosTrades) || 0) / 100)),
    filterMatch: Math.round(10 * Math.min(100, Math.max(0, Number(x.filterCoveragePct) || 0)) / 100),
    dataCompleteness: Math.round(5 * Math.min(100, Math.max(0, Number(x.dataCompletenessPct) || 0)) / 100),
  };
  let raw = Object.values(breakdown).reduce((a, b) => a + b, 0);
  // [v22.1] Number(null)===0 통과를 막기 위해 원시 타입만 유한수로 인정한다.
  const hasTrades = isNum(m.totalTrades) && m.totalTrades > 0;
  if (!hasTrades) { raw = Math.min(raw, 20); invalidReasons.push('NO_TRADES'); }
  if (!isNum(m.profitFactor) || !isNum(m.totalReturnPct)) invalidReasons.push('NON_FINITE_METRICS');

  // [v22.1] executionModel !== true도 검증 불가로 보고, 거래 없음·비유한 지표도 VERIFIED를 막는다.
  const coreMissing = x.lookaheadFree !== true || x.splitDiscipline !== true || x.executionModel !== true;
  const metricsUnusable = !hasTrades || invalidReasons.includes('NON_FINITE_METRICS');
  let validationStatus = 'VERIFIED';
  let cap = 100;
  if (invalidReasons.some((r) => r === 'LOOKAHEAD_DETECTED' || r === 'OOS_USED_FOR_SELECTION' || r === 'IS_OOS_BOUNDARY_LEAK')) {
    validationStatus = 'INVALID'; cap = 39;
  } else if (coreMissing || metricsUnusable) {
    validationStatus = 'UNVERIFIED'; cap = 49;
  } else {
    const oos = Number(x.oosTrades) || 0;
    if (oos < 30) cap = 59;
    else if (oos < 60) cap = 74;
  }
  const score = Math.max(0, Math.min(cap, Math.round(raw)));
  const label = validationStatus === 'INVALID' ? '무효(검증 실패)' : validationStatus === 'UNVERIFIED' ? '검증 불가(표본외 미검증)'
    : (score >= 80 ? '검증 양호' : score >= 60 ? '참고 가능' : '연구용');
  return {
    engine: `engine-guard@${ENGINE_GUARD_VERSION}`,
    score,
    cap,
    validationStatus,
    label,
    invalidReasons: Array.from(new Set(invalidReasons)),
    breakdown,
    meta: {
      lookaheadFree: x.lookaheadFree ?? null,
      splitDiscipline: x.splitDiscipline ?? null,
      executionModel: x.executionModel ?? null,
      costsApplied: x.costsApplied ?? null,
      oosTrades: Number(x.oosTrades) || 0,
      filterCoveragePct: Number(x.filterCoveragePct) || 0,
      dataCompletenessPct: Number(x.dataCompletenessPct) || 0,
    },
  };
}

/** 전략 필터의 손익비·비용 반영 손익분기 승률. 값은 그대로 두고 위험 경고만 만든다. */
export function assessRiskReward(filters, opts = {}) {
  const f = filters && typeof filters === 'object' ? filters : {};
  const costPct = Number.isFinite(Number(opts.costPct)) ? Math.max(0, Number(opts.costPct)) : 0.35;
  const sl = Number(f.stopLossPct), tp1 = Number(f.sellTargetPct), tp2 = Number(f.takeProfitPct);
  const isDay = Boolean(opts.dayTrading) || /단타|분봉|스캘핑/.test(String(f.timeframe || ''));
  if (!(sl > 0) || !(tp1 > 0) || !Number.isFinite(sl) || !Number.isFinite(tp1)) {
    return { verified: false, level: 'unknown', rr1: null, rr2: null, breakevenWinRatePct: null, warnings: ['SL_TP_MISSING'] };
  }
  const round1 = (n) => Math.round(n * 10) / 10;
  const round2 = (n) => Math.round(n * 100) / 100;
  const rr1 = round2(tp1 / sl);
  const rr2 = tp2 > 0 && Number.isFinite(tp2) ? round2(tp2 / sl) : null;
  const breakevenWinRatePct = round1(((sl + costPct) / (sl + tp1)) * 100);
  const warnings = [];
  const equal = Math.abs(tp1 - sl) < 1e-9;
  if (equal) warnings.push('RR_EQUAL_1TO1');
  let level = 'ok';
  if (rr1 < 1.0 || breakevenWinRatePct >= 60) level = 'high';
  else if ((!isDay && rr1 < 1.5) || (isDay && rr1 < 1.2) || breakevenWinRatePct >= 55) level = 'warn';
  return { verified: true, level, rr1, rr2, breakevenWinRatePct, costPct, warnings };
}
