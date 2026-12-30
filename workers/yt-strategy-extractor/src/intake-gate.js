// ============================================================================
// src/intake-gate.js — 매매법 등록 입구 게이트 (v22.4, 0토큰 결정론)
// ----------------------------------------------------------------------------
// 새 매매법이 보관함에 "등록(저장)되기 전"에 거쳐야 하는 공용 관문.
//  · auditStrategyCandidate(candidate, existingStrategies)
//      → 중복(같은 영상 URL/YouTube ID · 파라미터 지문 · 같은 제목/로직 · 규칙 유사) +
//        죽은 신호(RSI 밴드 불가·하한 붕괴·손절 1%·손절=익절·무손절 충돌·규칙 없음 등) 감사
//  · autoUpgradeAndValidate(candidate, options)
//      → 안전한 규칙 복원 루프(최대 3라운드) + 수수료·세금·슬리피지 반영 정적 검증
//        → before/after·등급(A/B/C/QUARANTINE)·blocked·recommendedAction
//  · 재사용: ./strategy-guard.js 의 중복·하한붕괴·손익비·실행적격성 판정을 그대로 쓴다.
//
// 안전 원칙(정직성):
//  · KV·네트워크에 접근하지 않는 결정론적 순수 함수만 둔다(단위 테스트·Worker 공용).
//  · 실측 시세가 없는 상태에서 "승률"을 만들거나 하드코딩하지 않는다.
//    → 비용 반영 손익분기 승률·손익비 같은 산술 검증만 하고,
//      validationStatus 로 "STATIC_*_NEEDS_OOS"(실측 OOS 검증 필요)를 정직하게 표기한다.
//  · 자동 복원한 값은 원본(originalParams)을 qualityReport 에 그대로 보존한다.
// ============================================================================

import {
  assessRiskReward,
  detectCollapsedParams,
  classifyExecutability,
  findDuplicateCandidates,
  parseOptionalNumber,
  sourceKeyOf,
  normalizeVideoId,
  STRATEGY_GUARD_INTERNALS,
} from './strategy-guard.js';

const { meaningfulRules } = STRATEGY_GUARD_INTERNALS;

// ── 비용 모델 (strategy-lab/src/config.mjs 와 동일 기준) ─────────────────────
// 수수료 0.015%/측 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%/측
// → KR 왕복 0.41%, US 왕복 0.23%
export const INTAKE_COST_MODEL = Object.freeze({
  commissionPctPerSide: 0.015,
  taxSellPctKR: 0.18,
  taxSellPctUS: 0,
  slippagePctPerSide: 0.10,
  krRoundTripPct: 0.41,
  usRoundTripPct: 0.23,
  label: '수수료 0.015%/측 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%/측 → KR 왕복 0.41% · US 왕복 0.23%',
});

export function roundTripCostPct(market) {
  return String(market || '').toUpperCase() === 'US' ? INTAKE_COST_MODEL.usRoundTripPct : INTAKE_COST_MODEL.krRoundTripPct;
}

const NUMERIC_PARAM_FIELDS = ['rsiMin', 'rsiMax', 'volumeRatio', 'buyBandPct', 'stopLossPct', 'sellTargetPct', 'takeProfitPct'];

// 하한값(결측이 기본값으로 붕괴했을 때 남는 지문) — strategy-guard 와 동일 기준
const LOWER_BOUNDS = Object.freeze({
  rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
  stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
});

// ── 죽은 신호·모순 코드 레지스트리 (테스트·UI 가 참조하는 단일 정본) ─────────
export const INTAKE_ISSUE_REGISTRY = Object.freeze({
  RSI_BAND_IMPOSSIBLE: { severity: 'critical', deadSignal: true, fixable: true, label: 'RSI 밴드 불가(신호 0건)' },
  RSI_BAND_INVERTED: { severity: 'critical', deadSignal: true, fixable: true, label: 'RSI 밴드 역전(신호 0건)' },
  RSI_BAND_NARROW: { severity: 'warn', deadSignal: false, fixable: false, label: 'RSI 밴드 좁음(신호 과소)' },
  RSI_MISSING: { severity: 'high', deadSignal: false, fixable: true, label: 'RSI 밴드 결측' },
  COLLAPSED_LOWER_BOUND: { severity: 'critical', deadSignal: true, fixable: true, label: '하한값 붕괴(기본값 함정)' },
  STOP_LOSS_EQ_1: { severity: 'critical', deadSignal: true, fixable: true, label: '손절 1% 기본값(노이즈 손절)' },
  DEFAULT_TRIAD_1_1_2: { severity: 'critical', deadSignal: true, fixable: true, label: '손절 1%·1차 1%·최종 2% 기본 삼종 세트' },
  TARGET_EQ_STOP: { severity: 'high', deadSignal: true, fixable: true, label: '1차 목표 = 손절(손익비 1:1)' },
  RR_BELOW_1: { severity: 'critical', deadSignal: true, fixable: true, label: '1차 목표 < 손절(손익비 1 미만)' },
  RR_LOW: { severity: 'warn', deadSignal: false, fixable: true, label: '1차 손익비 1.5 미만' },
  TP_FINAL_BELOW_TP1: { severity: 'high', deadSignal: true, fixable: true, label: '최종 익절 < 1차 목표(분할 순서 모순)' },
  STOP_MISSING: { severity: 'high', deadSignal: true, fixable: true, label: '손절 없음' },
  EXPLICIT_NO_STOP_CONFLICT: { severity: 'critical', deadSignal: true, fixable: true, label: '무손절 문구 vs 고정 손절 충돌' },
  EMPTY_RULE: { severity: 'critical', deadSignal: true, fixable: false, label: '진입·청산 규칙 없음(자동 복원 불가)' },
  VOLUME_FILTER_FLOOR: { severity: 'warn', deadSignal: false, fixable: true, label: '거래량 필터 하한 붕괴' },
  BUYBAND_FLOOR: { severity: 'warn', deadSignal: false, fixable: true, label: '매수 밴드 하한 붕괴' },
});

export const INTAKE_SEVERITY_WEIGHT = Object.freeze({ critical: 25, high: 10, warn: 4, info: 0 });

const NO_STOP_TEXT = /손절\s*(?:은|이|을|없이|하지\s*않|없음|없다)|손절[^\n]{0,6}없(?:음|다|이)|무손절|stop\s*loss\s*(?:none|없음)|손절\s*없이/i;

const r1 = (n) => Math.round(Number(n) * 10) / 10;
const r2 = (n) => Math.round(Number(n) * 100) / 100;

// ── 후보 정규화 ──────────────────────────────────────────────────────────────
/** { strategy, name, video, ... } 또는 전략 객체(raw) 어느 쪽이든 저장 항목 형태로 맞춘다. */
export function asCandidateItem(candidate) {
  if (candidate && typeof candidate === 'object' && candidate.strategy && typeof candidate.strategy === 'object' && !Array.isArray(candidate.strategy)) {
    return candidate;
  }
  const raw = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : {};
  return { id: raw.id, name: raw.name, strategy: raw };
}

function marketOf(strategy) {
  return String(strategy?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
}

function isDayStrategy(strategy) {
  const s = strategy || {};
  return Boolean(s.isDayTrading) || String(s.tradingStyle || '').toUpperCase() === 'DAY_TRADING'
    || /단타|분봉|스캘핑|day.?trad/i.test(`${s.timeframe || ''} ${s.name || ''} ${s.summary || ''}`);
}

/** 자동 복원 기본값 — strategy-lab/src/upgrade.mjs defaultParamsFor 와 동일 기준. */
export function defaultParamsFor(strategy) {
  const day = isDayStrategy(strategy);
  return day
    ? { stopLossPct: 2.5, sellTargetPct: 4.0, takeProfitPct: 7.0, rsiMin: 40, rsiMax: 62, volumeRatio: 1.0, buyBandPct: 1.5, maxHoldDays: 10 }
    : { stopLossPct: 5.0, sellTargetPct: 8.5, takeProfitPct: 16.0, rsiMin: 40, rsiMax: 65, volumeRatio: 1.0, buyBandPct: 2.0, maxHoldDays: 20 };
}

/** before/after 표시용 파라미터 스냅샷(원본 객체는 건드리지 않는다). */
export function snapshotParams(strategy) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  const snap = { maRule: s.maRule || null, market: s.market || null };
  for (const key of NUMERIC_PARAM_FIELDS) snap[key] = parseOptionalNumber(s[key]);
  if (s.exitMode) snap.exitMode = String(s.exitMode);
  return snap;
}

function rulesText(st) {
  return [st?.coreLogic || '', ...(Array.isArray(st?.exitConditions) ? st.exitConditions : [])].join(' ');
}

function hasExplicitNoStop(st) {
  return NO_STOP_TEXT.test(rulesText(st));
}

function isDynamicExit(st) {
  return st?.exitMode === 'dynamic' || hasExplicitNoStop(st);
}

function normText(value) {
  return String(value || '').toLowerCase().replace(/[^0-9a-z가-힣]+/g, '');
}

/**
 * 파라미터 지문: 핵심 지표(maRule·RSI·거래량·매수밴드) + 손절·1차/최종 목표를 정규화한 문자열.
 * 값이 부실하거나(숫자 < 7) 하한 붕괴 기본값인 전략은 "같은 전략" 증거로 쓰지 않는다(null).
 */
export function paramFingerprint(strategy) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  if (detectCollapsedParams(s).collapsed) return null;
  const parts = [];
  for (const key of NUMERIC_PARAM_FIELDS) {
    const v = parseOptionalNumber(s[key]);
    if (v === null) return null;
    parts.push(`${key}=${Math.round(v * 100) / 100}`);
  }
  const ma = String(s.maRule || '').trim().toUpperCase();
  if (!ma) return null;
  parts.push(`maRule=${ma}`);
  return parts.join('|');
}

function videoIdOf(item) {
  const st = item?.strategy && typeof item.strategy === 'object' ? item.strategy : (item || {});
  const video = item?.video && typeof item.video === 'object' ? item.video : {};
  return normalizeVideoId(video.videoId) || normalizeVideoId(video.url) || normalizeVideoId(video.inputUrl)
    || normalizeVideoId(st.sourceUrl) || normalizeVideoId(item?.sourceUrl) || null;
}

// ── 죽은 신호 감사 ──────────────────────────────────────────────────────────
/**
 * 후보 전략(또는 raw 전략 객체)의 죽은 신호·모순만 결정론적으로 감사한다.
 * 반환: { issues:[{code,severity,deadSignal,fixable,message,field?}], isDeadSignal, collapsed }
 */
export function auditDeadSignals(candidate) {
  const st = candidate && candidate.strategy && typeof candidate.strategy === 'object' ? candidate.strategy
    : (candidate && typeof candidate === 'object' ? candidate : {});
  const issues = [];
  const add = (code, message, extra = {}) => {
    const reg = INTAKE_ISSUE_REGISTRY[code];
    issues.push({ code, severity: reg.severity, deadSignal: reg.deadSignal, fixable: reg.fixable, label: reg.label, message, ...extra });
  };

  const market = marketOf(st);
  const costPct = roundTripCostPct(market);
  const sl = parseOptionalNumber(st.stopLossPct);
  const tp1 = parseOptionalNumber(st.sellTargetPct);
  const tp2 = parseOptionalNumber(st.takeProfitPct);
  const rsiMin = parseOptionalNumber(st.rsiMin);
  const rsiMax = parseOptionalNumber(st.rsiMax);
  const vol = parseOptionalNumber(st.volumeRatio);
  const band = parseOptionalNumber(st.buyBandPct);
  const explicitNoStop = hasExplicitNoStop(st);
  const dynamicExit = isDynamicExit(st);
  const collapsed = detectCollapsedParams(st);
  const entryRules = meaningfulRules(st.entryConditions);
  const exitRules = meaningfulRules(st.exitConditions);

  // 1) 규칙 자체가 비어 있음(복원 불가 — 진입 규칙은 원문 없이 만들어낼 수 없다)
  if (!entryRules.length) {
    add('EMPTY_RULE', '진입 조건이 비어 있어 매매법으로 성립하지 않습니다 — 원문에서 진입 규칙을 복원해 주세요.', { field: 'entryConditions' });
  }
  const hasNumericExit = Boolean((sl !== null && sl > 0) || (tp1 !== null && tp1 > 0));
  if (!exitRules.length && !hasNumericExit) {
    add('EMPTY_RULE', '청산 조건·손절·목표가가 모두 없어 청산 규칙이 없습니다 — 원문에서 청산 규칙을 복원해 주세요.', { field: 'exitConditions' });
  }

  // 2) 결측이 하한값으로 붕괴한 지문
  if (collapsed.collapsed) {
    add('COLLAPSED_LOWER_BOUND', `결측이 하한값으로 붕괴한 기본값 지문 ${collapsed.count}개 일치(${collapsed.matched.join(', ')}) — 원문에 없는 수치가 채워졌습니다.`, { fields: collapsed.matched });
  }

  // 3) RSI 밴드
  if (rsiMin === null || rsiMax === null) {
    add('RSI_MISSING', 'RSI 밴드가 비어 있습니다.', { field: 'rsiMin/rsiMax' });
  } else if (rsiMin >= rsiMax) {
    add('RSI_BAND_INVERTED', `RSI 밴드 역전(${rsiMin}~${rsiMax}) — 진입 신호가 0건인 죽은 전략입니다.`, { field: 'rsiMin/rsiMax' });
  } else if (rsiMax - rsiMin < 15 || rsiMax <= 15) {
    add('RSI_BAND_IMPOSSIBLE', `RSI 밴드 ${rsiMin}~${rsiMax} — 실현 RSI가 거의 닿지 않아 진입 신호가 0건인 죽은 전략입니다.`, { field: 'rsiMin/rsiMax' });
  } else if (rsiMax - rsiMin < 25) {
    add('RSI_BAND_NARROW', `RSI 밴드 폭 ${rsiMax - rsiMin}로 좁아 신호가 드뭅니다.`, { field: 'rsiMin/rsiMax' });
  }

  // 4) 손절·목표가 모순
  if (sl === 1) add('STOP_LOSS_EQ_1', '손절 1% — 일봉 변동성 안에서 바로 걸리는 노이즈 손절(기본값 붕괴)입니다.', { field: 'stopLossPct' });
  else if (sl === null && !dynamicExit) add('STOP_MISSING', '손절 값이 없습니다(0 또는 결측).', { field: 'stopLossPct' });
  if (sl === 1 && tp1 === 1 && tp2 === 2) {
    add('DEFAULT_TRIAD_1_1_2', '손절 1%·1차 1%·최종 2% 기본 삼종 세트 — 전형적인 결측 붕괴 값입니다.', { field: 'stopLossPct/sellTargetPct/takeProfitPct' });
  }
  if (!dynamicExit && sl !== null && tp1 !== null) {
    if (Math.abs(tp1 - sl) < 1e-9) {
      add('TARGET_EQ_STOP', `1차 목표(${tp1}%) = 손절(${sl}%) → 손익비 1:1(비용 차감 시 기대값 음수).`, { field: 'sellTargetPct' });
    } else if (tp1 < sl) {
      add('RR_BELOW_1', `1차 목표(${tp1}%) < 손절(${sl}%) → 손익비 1 미만(승률 50%여도 적자).`, { field: 'sellTargetPct' });
    } else {
      const rr1 = tp1 / sl;
      const breakeven = ((sl + costPct) / (sl + tp1)) * 100;
      if (rr1 < 1.5 - 1e-9 || breakeven > 55) {
        add('RR_LOW', `1차 손익비 ${r2(rr1)}:1 · 비용 반영 손익분기 승률 ${r1(breakeven)}% — 기대값이 낮습니다.`, { field: 'sellTargetPct' });
      }
    }
    if (tp2 !== null && tp2 < tp1) {
      add('TP_FINAL_BELOW_TP1', `최종 익절(${tp2}%) < 1차 목표(${tp1}%) — 분할익절 순서가 뒤집혀 있습니다.`, { field: 'takeProfitPct' });
    }
  }

  // 5) 하한 붕괴 필터
  if (vol !== null && vol <= 0.5) add('VOLUME_FILTER_FLOOR', `거래량 배수 ${vol} — 필터가 무의미합니다(하한 붕괴 지문).`, { field: 'volumeRatio' });
  if (band !== null && band <= 0.5) add('BUYBAND_FLOOR', `매수 밴드 ${band}% — 하한 붕괴 지문입니다.`, { field: 'buyBandPct' });

  // 6) 원문과 파라미터의 명시적 모순(무손절 문구 vs 고정 손절)
  if (explicitNoStop && sl !== null && sl > 0) {
    add('EXPLICIT_NO_STOP_CONFLICT', `본문은 손절 없음(동적 청산)을 명시했는데 고정 손절 ${sl}%가 저장됨 — 원문과 반대 규칙입니다.`, { field: 'stopLossPct' });
  }

  return { issues, isDeadSignal: issues.some((i) => i.deadSignal), collapsed: collapsed.collapsed };
}

// ── 중복 감지 ────────────────────────────────────────────────────────────────
/**
 * 후보와 기존 보관함 항목의 중복을 결정론적으로 찾는다.
 * 반환: [{ id, name, reason, reasons[], kinds[], sameSource, score }]
 *  kinds: same_source | param_fingerprint | same_name | same_logic | rule_similar | reference | trader | similar
 */
export function findDuplicates(candidate, existingStrategies = []) {
  const item = asCandidateItem(candidate);
  const st = item.strategy && typeof item.strategy === 'object' ? item.strategy : {};
  const list = (Array.isArray(existingStrategies) ? existingStrategies : []).filter((x) => x && typeof x === 'object');
  const selfId = String(item.id || '');
  const map = new Map();

  const touch = (other, reason, kind, extra = {}) => {
    const oid = String(other.id || '');
    if (selfId && oid && oid === selfId) return;
    const name = String(other.name || other.strategy?.name || '이름 없는 매매법');
    const key = oid || ('name:' + name);
    if (!map.has(key)) map.set(key, { id: oid, name, reasons: [], kinds: [], sameSource: false, score: 0 });
    const entry = map.get(key);
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
    if (extra.sameSource) entry.sameSource = true;
    if (Number.isFinite(Number(extra.score))) entry.score = Math.max(entry.score, Number(extra.score));
  };

  const candSource = sourceKeyOf(item);
  const candVideoId = videoIdOf(item);
  const candFp = paramFingerprint(st);
  const candName = normText(item.name || st.name);
  const candLogic = normText(st.coreLogic);

  for (const other of list) {
    const ost = other.strategy && typeof other.strategy === 'object' ? other.strategy : other;
    // 1) 같은 영상 URL / YouTube videoId
    const oSource = sourceKeyOf(other);
    const oVid = videoIdOf(other);
    if (candSource && oSource && candSource === oSource) {
      touch(other, `같은 영상 URL(${candVideoId || candSource})`, 'same_source', { sameSource: true });
    } else if (candVideoId && oVid && candVideoId === oVid) {
      touch(other, `같은 YouTube 영상 ID(${candVideoId})`, 'same_source', { sameSource: true });
    }
    // 2) 파라미터 지문(핵심 지표·손절·익절·밴드) 동일
    if (candFp && candFp === paramFingerprint(ost)) {
      touch(other, '파라미터 지문 동일(지표·손절·익절·밴드)', 'param_fingerprint');
    }
    // 3) 같은 제목
    if (candName && candName.length >= 2 && candName === normText(other.name || ost.name)) {
      touch(other, '같은 제목', 'same_name');
    }
    // 4) 같은 핵심 로직(coreLogic)
    const oLogic = normText(ost.coreLogic);
    if (candLogic && candLogic.length >= 12 && candLogic === oLogic) {
      touch(other, '같은 핵심 로직(coreLogic)', 'same_logic');
    }
  }

  // 5) 규칙·트레이더 유사도(strategy-guard.findDuplicateCandidates 재사용)
  for (const r of findDuplicateCandidates(item, list)) {
    if (r.id && selfId && String(r.id) === selfId) continue;
    const target = list.find((x) => String(x.id || '') === String(r.id || ''));
    if (!target) continue;
    touch(target, r.reason || '규칙 유사', r.kind === 'strong' ? 'rule_similar' : r.kind, {
      sameSource: Boolean(r.sameSource),
      score: Number(r.score) || 0,
    });
  }

  return [...map.values()]
    .map((e) => ({
      id: e.id,
      name: e.name,
      reason: e.reasons.join(' · '),
      reasons: e.reasons,
      kinds: e.kinds,
      sameSource: e.sameSource,
      score: e.score,
    }))
    .sort((a, b) => (Number(b.sameSource) - Number(a.sameSource)) || (b.score - a.score) || String(a.name).localeCompare(String(b.name)));
}

// ── 비용 반영 정적 검증(승률 하드코딩 없음) ──────────────────────────────────
/**
 * 수수료·세금·슬리피지를 반영한 결정론적 산술 검증.
 * "승률"을 만들어내지 않고, 손익비·손익분기 승률·목표 대비 비용 비중만 계산한다.
 */
export function evaluateCostAdjusted(strategy, opts = {}) {
  const st = strategy && typeof strategy === 'object' ? strategy : {};
  const market = String(opts.market || st.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const costPct = roundTripCostPct(market);
  const sl = parseOptionalNumber(st.stopLossPct);
  const tp1 = parseOptionalNumber(st.sellTargetPct);
  const tp2 = parseOptionalNumber(st.takeProfitPct);
  const base = { market, costPct, model: INTAKE_COST_MODEL };

  if (isDynamicExit(st)) {
    return { ...base, evaluated: false, applicable: false, reason: 'DYNAMIC_EXIT_NO_FIXED_STOP', checks: {}, passed: false, note: '무손절·동적 청산 규칙 — 고정 손절/목표 산술 검증 대상이 아닙니다(동적 청산 구현 전 관찰 전용).' };
  }
  if (sl === null || tp1 === null) {
    return { ...base, evaluated: false, applicable: false, reason: 'STOP_OR_TARGET_MISSING', checks: {}, passed: false, note: '손절 또는 1차 목표가 없어 비용 반영 검증을 할 수 없습니다.' };
  }

  const rr1 = r2(tp1 / sl);
  const rr2 = tp2 !== null ? r2(tp2 / sl) : null;
  const breakevenWinRatePct = r1(((sl + costPct) / (sl + tp1)) * 100);
  const costShareOfTargetPct = r1((costPct / tp1) * 100);
  const maxBreakevenPct = isDayStrategy(st) ? 52 : 55;
  const checks = {
    rr1AtLeast1_5: rr1 >= 1.5 - 1e-9,
    tp2AtLeastTp1: tp2 === null ? true : tp2 >= tp1 - 1e-9,
    breakevenWithinCeiling: breakevenWinRatePct <= maxBreakevenPct,
    costUnderQuarterOfTarget: costShareOfTargetPct <= 25,
  };
  return {
    ...base,
    evaluated: true,
    applicable: true,
    rr1,
    rr2,
    breakevenWinRatePct,
    costShareOfTargetPct,
    maxBreakevenPct,
    checks,
    passed: Object.values(checks).every(Boolean),
    note: '비용 반영 정적 검증(결정론) — 실측 승률·OOS 성과는 strategy-lab 워크포워드에서 별도 검증이 필요합니다.',
  };
}

// ── 감사(중복 + 죽은 신호) — 복원 전 원본 그대로 평가 ────────────────────────
/**
 * 저장 전 후보 1건을 그대로 평가한다(복원 없음).
 * 반환: { candidateId, name, market, costPct, duplicates, issues, isDeadSignal, collapsed, costValidation }
 */
export function auditStrategyCandidate(candidate, existingStrategies = []) {
  const item = asCandidateItem(candidate);
  const st = item.strategy && typeof item.strategy === 'object' ? item.strategy : {};
  const market = marketOf(st);
  const dead = auditDeadSignals(st);
  const duplicates = findDuplicates(item, existingStrategies);
  const costValidation = evaluateCostAdjusted(st, { market });
  return {
    candidateId: item.id || null,
    name: String(item.name || st.name || ''),
    market,
    costPct: roundTripCostPct(market),
    duplicates,
    issues: dead.issues,
    isDeadSignal: dead.isDeadSignal,
    collapsed: dead.collapsed,
    costValidation,
  };
}

// ── 규칙 복원 스테이지(1: 기반 파라미터 → 2: 1차 손익비 → 3: 최종 익절) ──────
function repairStage(st, def, stage) {
  const p = { ...(st && typeof st === 'object' ? st : {}) };
  const changes = [];
  const num = (v) => parseOptionalNumber(v);
  const set = (field, to, reason) => {
    const from = p[field] === undefined ? null : p[field];
    if (from === to) return;
    if (from !== null && to !== null && Number.isFinite(Number(from)) && Number.isFinite(Number(to)) && Math.abs(Number(from) - Number(to)) < 1e-9) return;
    p[field] = to;
    changes.push({ field, from, to, reason });
  };
  const explicitNoStop = hasExplicitNoStop(p);

  // ── 1단계: 기반 파라미터(무손절 충돌·손절·RSI 밴드·거래량·매수밴드·하한 붕괴) ──
  if (explicitNoStop) {
    if (num(p.stopLossPct) !== null) set('stopLossPct', null, '무손절 명시 충돌 → 고정 손절 제거(원문 동적 청산 유지)');
    if (num(p.sellTargetPct) !== null) set('sellTargetPct', null, '무손절 명시 충돌 → 고정 1차 목표 제거');
    if (num(p.takeProfitPct) !== null) set('takeProfitPct', null, '무손절 명시 충돌 → 고정 최종 목표 제거');
    if (p.exitMode !== 'dynamic') {
      p.exitMode = 'dynamic';
      changes.push({ field: 'exitMode', from: null, to: 'dynamic', reason: '원문 무손절·동적 청산 표시' });
    }
  } else {
    const sl = num(p.stopLossPct);
    if (sl === null || sl === 1) set('stopLossPct', def.stopLossPct, sl === 1 ? '손절 1% 기본값 → 변동성 기준 기본 손절로 복원' : '손절 결측 → 기본 손절로 복원');

    const rMin = num(p.rsiMin);
    const rMax = num(p.rsiMax);
    if (rMin === null || rMax === null || rMin >= rMax || rMax - rMin < 15 || rMax <= 15) {
      const from = `${rMin === null ? '결측' : rMin}/${rMax === null ? '결측' : rMax}`;
      p.rsiMin = def.rsiMin;
      p.rsiMax = def.rsiMax;
      changes.push({ field: 'rsiMin/rsiMax', from, to: `${def.rsiMin}/${def.rsiMax}`, reason: 'RSI 밴드 불가 → 실현 가능한 밴드로 복원' });
    }

    if (!(num(p.volumeRatio) > 0.5)) set('volumeRatio', def.volumeRatio, '거래량 필터 하한 붕괴 → 기본 배수로 복원');
    if (!(num(p.buyBandPct) > 0.5)) set('buyBandPct', def.buyBandPct, '매수 밴드 하한 붕괴 → 기본 밴드로 복원');

    const collapsed = detectCollapsedParams(p);
    if (collapsed.collapsed) {
      for (const key of collapsed.matched) {
        if (LOWER_BOUNDS[key] === undefined) continue;
        if (Number(num(p[key])) !== Number(def[key])) set(key, def[key], '하한 붕괴 필드 → 기본값으로 복원');
      }
    }
  }

  // ── 2단계: 1차 목표 손익비(1차 ≥ 손절×1.7, 최소 1.5R) ──
  if (stage >= 2 && !explicitNoStop) {
    const sl = num(p.stopLossPct);
    if (sl !== null && sl > 0) {
      const tp1 = num(p.sellTargetPct);
      const rr1 = tp1 === null ? 0 : tp1 / sl;
      if (tp1 === null || tp1 <= sl * 1.05 || rr1 < 1.5 - 1e-9) {
        const to = r1(Math.max(tp1 || 0, def.sellTargetPct, sl * 1.7));
        set('sellTargetPct', to, '1차 목표 손익비 < 1.5(손절=익절·역전) → 1.7R 이상으로 복원');
      }
    }
  }

  // ── 3단계: 최종 익절 순서·분할 배분(최종 ≥ 1차×1.8) ──
  if (stage >= 3 && !explicitNoStop) {
    const tp1 = num(p.sellTargetPct);
    const tp2 = num(p.takeProfitPct);
    if (tp1 !== null && (tp2 === null || tp2 < tp1 * 1.05)) {
      const to = r1(Math.max(tp2 || 0, def.takeProfitPct, tp1 * 1.8));
      set('takeProfitPct', to, '최종 익절 < 1차 목표 → 1차×1.8 이상으로 복원');
    }
  }

  return { strategy: p, changes };
}

function gradeOf({ blockedDead, remainingIssues, repairs, costValidation }) {
  if (blockedDead) return { grade: 'QUARANTINE', score: 0 };
  let score = 100;
  for (const issue of remainingIssues) {
    score -= INTAKE_SEVERITY_WEIGHT[issue.severity] ?? 0;
  }
  if (repairs.length) score -= 25; // 복원된 전략은 OOS 검증 전까지 최대 B
  if (costValidation.applicable) {
    if (!costValidation.checks.rr1AtLeast1_5) score -= 15;
    if (!costValidation.checks.breakevenWithinCeiling) score -= 10;
    if (!costValidation.checks.costUnderQuarterOfTarget) score -= 5;
    if (costValidation.checks.tp2AtLeastTp1 === false) score -= 10;
  } else {
    score = Math.min(score, 55); // 고정 손절이 없어 산술 검증 불가 → 관찰 등급 C 상한
  }
  score = Math.max(0, Math.round(score));
  const grade = score >= 80 ? 'A' : score >= 60 ? 'B' : score >= 40 ? 'C' : 'QUARANTINE';
  return { grade, score };
}

/**
 * 자동 업그레이드(규칙 복원) 루프 + 비용 반영 정적 검증 + 중복 감사.
 * @param candidate 저장 항목 형태({strategy,...}) 또는 raw 전략 객체
 * @param options { existingStrategies, market, maxRounds(=3), now }
 * @returns { strategy(복원 반영), repaired, before, after, repairs, rounds, issues, remainingIssues,
 *            duplicates, isDeadSignal, blocked, grade, score, validationStatus, costValidation,
 *            qualityReport, upgradeSuggestion, recommendedAction, reason }
 */
export function autoUpgradeAndValidate(candidate, options = {}) {
  const item = asCandidateItem(candidate);
  const originalStrategy = (item.strategy && typeof item.strategy === 'object') ? { ...item.strategy } : {};
  const existing = Array.isArray(options.existingStrategies) ? options.existingStrategies : [];
  const maxRounds = Math.min(3, Math.max(1, Math.round(Number(options.maxRounds) || 3)));
  const market = String(options.market || marketOf(originalStrategy)).toUpperCase() === 'US' ? 'US' : 'KR';
  const def = defaultParamsFor(originalStrategy);

  const originalAudit = auditDeadSignals(originalStrategy);
  let current = { ...originalStrategy };
  let audit = originalAudit;
  const rounds = [];
  const repairs = [];

  for (let round = 1; round <= maxRounds; round += 1) {
    const hasWork = audit.issues.some((i) => i.deadSignal || i.fixable);
    if (!hasWork) break;
    const step = repairStage(current, def, round);
    if (!step.changes.length) continue; // 이 단계에서 고칠 것이 없으면 다음 단계로 넘어간다
    const nextAudit = auditDeadSignals(step.strategy);
    for (const change of step.changes) repairs.push({ round, ...change });
    rounds.push({
      round,
      changes: step.changes,
      issuesBefore: audit.issues.map((i) => i.code),
      issuesAfter: nextAudit.issues.map((i) => i.code),
    });
    current = step.strategy;
    audit = nextAudit;
    if (!audit.issues.some((i) => i.deadSignal || i.fixable)) break;
  }

  const repaired = repairs.length > 0;
  const remainingIssues = audit.issues;
  const blockedDead = remainingIssues.some((i) => i.deadSignal);
  const repairedStrategy = current;
  const finalItem = { ...item, strategy: repairedStrategy };
  const duplicates = findDuplicates(finalItem, existing);
  const costValidation = evaluateCostAdjusted(repairedStrategy, { market });
  const { grade, score } = gradeOf({ blockedDead, remainingIssues, repairs, costValidation });
  const validationStatus = blockedDead ? 'BLOCKED_UNREPAIRABLE' : (repaired ? 'STATIC_REPAIRED_NEEDS_OOS' : 'STATIC_VALID_NEEDS_OOS');
  const blocked = duplicates.length > 0 || blockedDead;
  const reason = duplicates.length > 0 ? 'duplicate' : (blockedDead ? 'dead_signal' : null);
  const recommendedAction = duplicates.length > 0 ? 'WARN_DUPLICATE'
    : (blockedDead ? 'WARN_DEAD_SIGNAL' : (repaired ? 'REPAIR_AND_REGISTER' : 'REGISTER'));

  const checkedAt = new Date(Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()).toISOString();
  const before = snapshotParams(originalStrategy);
  const after = snapshotParams(repairedStrategy);
  const qualityReport = {
    version: 1,
    engine: 'yt-strategy-intake-gate',
    checkedAt,
    market,
    costModel: INTAKE_COST_MODEL,
    costPct: roundTripCostPct(market),
    validationStatus,
    grade,
    score,
    blocked,
    reason,
    recommendedAction,
    isDeadSignal: originalAudit.isDeadSignal,
    originalParams: before,
    repairedParams: after,
    repairs,
    rounds,
    originalIssues: originalAudit.issues,
    remainingIssues,
    duplicates,
    costValidation,
    note: '수수료·세금·슬리피지를 반영한 결정론적 정적 검증입니다. 실측 시세 기반 OOS 검증(승률)은 하드코딩하지 않으며 strategy-lab 워크포워드에서 별도 확인이 필요합니다.',
  };

  const executable = classifyExecutability(repairedStrategy);
  const riskCheck = assessRiskReward(repairedStrategy, { costPct: roundTripCostPct(market) });

  return {
    candidateId: item.id || null,
    name: String(item.name || repairedStrategy.name || ''),
    market,
    strategy: repairedStrategy,
    originalStrategy,
    before,
    after,
    repaired,
    repairs,
    rounds,
    duplicateCount: duplicates.length,
    duplicates,
    issues: originalAudit.issues,
    remainingIssues,
    isDeadSignal: originalAudit.isDeadSignal,
    blocked,
    reason,
    grade,
    score,
    validationStatus,
    costValidation,
    executability: executable,
    riskCheck,
    qualityReport,
    upgradeSuggestion: {
      before,
      after,
      repairs,
      rounds: rounds.map((r) => ({ round: r.round, changed: r.changes.length, fields: r.changes.map((c) => c.field) })),
      grade,
      score,
      validationStatus,
      costValidation,
      canAutoUpgrade: repaired && !blockedDead,
    },
    recommendedAction,
  };
}

// ── [v22.19] 저장 전 OOS(표본외) 백테스트 게이트 ──────────────────────────────
//  · 정적 검증(autoUpgradeAndValidate)을 통과해도, 실측 시세 기반 OOS 백테스트 결과
//    (body.oosBacktest — toss-strategy-scanner /api/backtest mode:'oos')가 없거나 기준 미달이면
//    [HOLD·관찰] 접두 + 카테고리 'HOLD·관찰' + observationOnly=true 로 강제 격리 저장한다.
//  · 격리된 항목은 strategy-policy.detectStrategyObservation 이 관찰 전용으로 판정하므로
//    evaluateStrategyOrderPolicy 가 자동매매·실주문을 409 observation_only_blocked 로 차단한다.
//  · 판정(intake_gate_verdict): ADOPT(통과) | HOLD(미검증·표본부족·기준미달) | FAIL(명백한 실패)
//      ADOPT : OOS 거래 ≥ 8 · 진입일 ≥ 10 · OOS PF ≥ 1.15 · 2배 비용 PF > 1.0
//      FAIL  : 표본 충분하지만 OOS PF < 1.0 또는 2배 비용 PF ≤ 1.0 (명백한 실패)
//      HOLD  : 그 외(결과 없음·타임아웃·실패·표본 부족·PF 1.15 미만)
//  · forceRegister:true 로도 격리(실주문 차단)는 풀리지 않는다(강제 등록은 정적 차단만 우회).
export const OOS_GATE_THRESHOLDS = Object.freeze({
  minOosTrades: 8,
  minEntryDays: 10,
  minOosPf: 1.15,
  minPf2x: 1.0, // 2배 비용 스트레스 PF 는 이 값을 "초과"해야 통과
  isRatio: 0.7,
});

export const OOS_QUARANTINE_BADGE = '[HOLD·관찰]';
export const OOS_QUARANTINE_CATEGORY = 'HOLD·관찰';

export const OOS_GATE_REASON_REGISTRY = Object.freeze({
  OOS_MISSING: { label: 'OOS 백테스트 결과 없음' },
  OOS_TIMEOUT: { label: 'OOS 백테스트 타임아웃' },
  OOS_FAILED: { label: 'OOS 백테스트 실행 실패' },
  OOS_SAMPLE_TOO_SMALL: { label: 'OOS 표본 부족' },
  OOS_PF_BELOW_1: { label: 'OOS PF 1.0 미만(명백한 실패)' },
  OOS_PF2X_NOT_ABOVE_1: { label: '2배 비용 PF 1.0 이하(명백한 실패)' },
  OOS_PF_BELOW_MIN: { label: 'OOS PF 1.15 미만' },
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function oosNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 저장 전 OOS 백테스트 결과를 검증해 판정한다(순수 함수·결정론).
 * @param oosBacktest 클라이언트가 붙인 /api/backtest mode:'oos' 응답(또는 요약 객체)
 * @returns { present, verdict:'ADOPT'|'HOLD'|'FAIL', intakeGateVerdict, quarantine, reasons, reasonCodes,
 *            metrics, thresholds, message, requiresForceRegister, nextAction, checkedAt }
 */
export function evaluateOosGate(oosBacktest, opts = {}) {
  const t = OOS_GATE_THRESHOLDS;
  const forceRegister = opts.forceRegister === true;
  const raw = isPlainObject(oosBacktest) ? oosBacktest : null;
  const reasons = [];
  const push = (code, detail) => reasons.push({ code, label: OOS_GATE_REASON_REGISTRY[code].label, detail: detail || '' });
  const metrics = {
    trades: null, entryDays: null, winRate: null, pf: null, pf2x: null,
    expectancyR: null, mdd: null, foldsPositive: null,
  };

  let timedOut = false;
  let failed = false;
  if (raw) {
    timedOut = raw.timedOut === true || raw.timeout === true || raw.status === 'timeout' || raw.error === 'timeout';
    failed = raw.ok === false || (typeof raw.error === 'string' && raw.error.trim() !== '') || raw.failed === true;
    const mSrc = isPlainObject(raw.metrics) ? raw.metrics : {};
    metrics.trades = oosNum(raw.trades ?? mSrc.totalTrades);
    metrics.entryDays = oosNum(raw.entryDays ?? mSrc.entryDays);
    metrics.winRate = oosNum(raw.winRate ?? raw.winRatePct ?? mSrc.winRatePct);
    metrics.pf = oosNum(raw.pf ?? raw.profitFactor ?? mSrc.profitFactor);
    metrics.pf2x = oosNum(raw.pf2x ?? mSrc.pf2x);
    metrics.expectancyR = oosNum(raw.expectancyR ?? mSrc.expectancyR);
    metrics.mdd = oosNum(raw.mdd ?? raw.maxDrawdownPct ?? mSrc.maxDrawdownPct);
    metrics.foldsPositive = oosNum(raw.foldsPositive ?? mSrc.foldsPositive);
  }

  if (!raw) {
    push('OOS_MISSING');
  } else if (timedOut) {
    push('OOS_TIMEOUT', 'OOS 백테스트가 시간 내에 끝나지 않았습니다.');
  } else if (failed) {
    push('OOS_FAILED', String(raw.error || raw.message || 'OOS 백테스트 응답 오류').slice(0, 120));
  } else if (metrics.trades === null || metrics.pf === null || metrics.pf2x === null) {
    // 구형 Worker 응답(1년 단일 백테스트 metrics 만 있음)처럼 OOS 지표가 빠진 경우 = 미검증
    push('OOS_FAILED', 'OOS 지표(trades·pf·pf2x)가 없는 응답입니다.');
  } else {
    const trades = metrics.trades;
    const entryDays = metrics.entryDays === null ? 0 : metrics.entryDays;
    if (trades < t.minOosTrades || entryDays < t.minEntryDays) {
      push('OOS_SAMPLE_TOO_SMALL', `OOS 거래 ${trades}건(최소 ${t.minOosTrades}건) · 진입일 ${entryDays}일(최소 ${t.minEntryDays}일)`);
    } else {
      if (metrics.pf < 1.0) push('OOS_PF_BELOW_1', `OOS PF ${metrics.pf} < 1.0`);
      if (metrics.pf2x <= t.minPf2x) push('OOS_PF2X_NOT_ABOVE_1', `2배 비용 PF ${metrics.pf2x} ≤ ${t.minPf2x}`);
      if (!reasons.length && metrics.pf < t.minOosPf) push('OOS_PF_BELOW_MIN', `OOS PF ${metrics.pf} < 기준 ${t.minOosPf}`);
    }
  }

  const clearlyFailed = reasons.some((r) => r.code === 'OOS_PF_BELOW_1' || r.code === 'OOS_PF2X_NOT_ABOVE_1');
  const verdict = clearlyFailed ? 'FAIL' : (reasons.length ? 'HOLD' : 'ADOPT');
  const quarantine = verdict !== 'ADOPT';
  const reasonCodes = reasons.map((r) => r.code);
  const reasonText = reasons.map((r) => (r.detail ? `${r.label}(${r.detail})` : r.label)).join(' · ');
  const metricsText = metrics.trades !== null
    ? `거래 ${metrics.trades}건 · 진입일 ${metrics.entryDays ?? 0}일 · 승률 ${metrics.winRate ?? '-'}% · PF ${metrics.pf ?? '-'} · 2배 비용 PF ${metrics.pf2x ?? '-'} · 기대값 ${metrics.expectancyR ?? '-'}R · MDD ${metrics.mdd ?? '-'}% · 양(+) 폴드 ${metrics.foldsPositive ?? '-'}/4`
    : '';

  let message;
  if (verdict === 'ADOPT') {
    message = `✅ OOS 검증 통과(ADOPT) — ${metricsText}`;
  } else if (verdict === 'FAIL') {
    message = `🔴 OOS 검증 실패(FAIL) — ${reasonText}. ${metricsText ? metricsText + '. ' : ''}[HOLD·관찰]로 격리 저장되어 자동매매·실주문이 차단됩니다.${forceRegister ? '' : ' 원인 규칙을 보완하거나 forceRegister:true로 강제 등록할 수 있으나, 강제 등록해도 [HOLD·관찰] 격리(실주문 차단)는 유지됩니다.'}`;
  } else {
    message = `🟡 OOS 검증 보류(HOLD·관찰) — ${reasonText}. [HOLD·관찰]로 격리 저장되어 자동매매·실주문이 차단됩니다. 기준(OOS 거래≥${t.minOosTrades}·진입일≥${t.minEntryDays}·PF≥${t.minOosPf}·2배 비용 PF>${t.minPf2x})을 넘으면 ADOPT로 승격됩니다.`;
  }

  return {
    version: 1,
    present: Boolean(raw),
    verdict,
    intakeGateVerdict: verdict,
    quarantine,
    reasons,
    reasonCodes,
    metrics,
    thresholds: OOS_GATE_THRESHOLDS,
    message,
    claimedVerdict: raw && raw.verdict ? String(raw.verdict).slice(0, 16) : null,
    forceRegister,
    requiresForceRegister: verdict === 'FAIL' && !forceRegister,
    nextAction: verdict === 'ADOPT'
      ? 'none'
      : (verdict === 'FAIL' ? (forceRegister ? 'observe_only_quarantined' : 'fix_rules_or_force_register') : 'retry_oos_or_observe'),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * OOS 게이트 탈락 항목을 [HOLD·관찰] 관찰 전용으로 격리한다(제자리 변경 후 반환).
 *  · name 앞에 '[HOLD·관찰] ' 접두(이미 있으면 중복하지 않음)
 *  · category = 'HOLD·관찰'
 *  · observationOnly=true (item·strategy) + executionPolicy.observationOnly=true
 *  → strategy-policy.detectStrategyObservation / trade-engine.evaluateStrategyOrderPolicy 가 실주문을 차단.
 */
export function applyOosQuarantine(item, gate) {
  if (!isPlainObject(item) || !gate || gate.quarantine !== true) return item;
  const prefix = OOS_QUARANTINE_BADGE;
  const currentName = String(item.name || item.strategy?.name || '저장된 매매법').replace(/\s+/g, ' ').trim();
  if (!currentName.startsWith(prefix)) item.name = `${prefix} ${currentName}`.slice(0, 60);
  item.category = OOS_QUARANTINE_CATEGORY;
  item.observationOnly = true;
  const policyReasons = [`oos_gate_${String(gate.verdict).toLowerCase()}`, ...(Array.isArray(gate.reasonCodes) ? gate.reasonCodes : [])];
  const executionPolicy = {
    observationOnly: true,
    blockReason: 'observation_only_blocked',
    reasons: policyReasons,
    verdict: gate.verdict,
    message: gate.message,
    needsRevalidation: true,
  };
  item.executionPolicy = executionPolicy;
  if (!isPlainObject(item.strategy)) item.strategy = {};
  item.strategy.observationOnly = true;
  item.strategy.executionPolicy = { ...executionPolicy };
  item.oosGate = {
    verdict: gate.verdict,
    quarantine: true,
    reasons: gate.reasons,
    reasonCodes: gate.reasonCodes,
    metrics: gate.metrics,
    thresholds: gate.thresholds,
    message: gate.message,
    checkedAt: gate.checkedAt,
  };
  return item;
}

/** OOS 게이트 결과의 저장용 요약(ADOPT 포함 — 보관함·품질 보고서에 기록). */
export function summarizeOosGate(gate) {
  if (!gate) return null;
  return {
    verdict: gate.verdict,
    quarantine: gate.quarantine === true,
    reasonCodes: gate.reasonCodes,
    reasons: gate.reasons,
    metrics: gate.metrics,
    thresholds: gate.thresholds,
    message: gate.message,
    requiresForceRegister: gate.requiresForceRegister === true,
    checkedAt: gate.checkedAt,
  };
}

export const INTAKE_GATE_INTERNALS = {
  NUMERIC_PARAM_FIELDS,
  LOWER_BOUNDS,
  repairStage,
  gradeOf,
  rulesText,
  hasExplicitNoStop,
  isDynamicExit,
  videoIdOf,
  oosNum,
};
