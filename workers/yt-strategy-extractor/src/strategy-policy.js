// ============================================================================
// src/strategy-policy.js — 매매법 실행 자격(관찰 전용 차단) 정책 (v22.10)
//  · 관찰 전용(observationOnly)·HOLD·QUARANTINE 매매법은 자동매매/실주문에서 하드 차단한다.
//  · 보관함·스캐너에서 열람은 그대로 허용하되, 주문 실행 게이트에서만 막는다.
//  · KV·네트워크에 접근하지 않는 결정론적 순수 함수만 둔다(Worker·테스트 공용).
// ============================================================================

export const OBSERVATION_ONLY_BLOCK_REASON = 'observation_only_blocked';

/** 이름 앞 배지([...]) 안에서 관찰·보류를 뜻하는 토큰 (예: "[HOLD·관찰] 120일 신고가 돌파"). */
const OBSERVATION_BADGE_TOKENS = new Set([
  'HOLD', '관찰', '관찰전용', '관찰용', 'OBSERVATION', 'OBSERVATIONONLY', 'OBSERVATION_ONLY',
  'WATCH', 'WATCHLIST', 'QUARANTINE', '격리', '격리됨', '보류', '미검증', 'UNVERIFIED',
]);

/** 실행을 막아야 하는 상태값(대문자). */
const BLOCKED_STATUS_VALUES = new Set(['HOLD', 'QUARANTINE', 'REJECT', 'OBSERVATION', 'OBSERVATION_ONLY', 'WATCH']);
/** 품질 등급 중 하드 차단 대상(QUARANTINE 만). A/B/C 는 품질 등급일 뿐 차단 대상이 아니다. */
const BLOCKED_GRADE_VALUES = new Set(['QUARANTINE', 'HOLD']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** 이름 앞의 대괄호 배지들을 분리한다. "[A][B] 이름" → { badges:['A','B'], rest:'이름' } */
export function splitNameBadges(name) {
  let rest = String(name || '').trim();
  const badges = [];
  let m;
  while ((m = rest.match(/^\[([^\]]{1,40})\]\s*/))) {
    badges.push(m[1].trim());
    rest = rest.slice(m[0].length).trim();
  }
  return { badges, rest };
}

/** 이름 앞 대괄호 배지만 제거한 핵심 이름. (트레이더 키·중복 판정 오염 방지용) */
export function stripNameBadges(name) {
  return splitNameBadges(name).rest;
}

function badgeTokens(text) {
  return String(text || '')
    .split(/[\s·•,;|/+_\-()[\]]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);
}

/** 배지 텍스트 자체(HOLD·관찰 등)에 관찰·보류 토큰이 있는지. */
export function textHasObservationBadge(text) {
  return badgeTokens(text).some((t) => OBSERVATION_BADGE_TOKENS.has(t));
}

/** 이름 앞 배지에 관찰·보류 표시가 있는지. (예: "[HOLD·관찰] …") */
export function nameHasObservationBadge(name) {
  const { badges } = splitNameBadges(name);
  return badges.some((b) => textHasObservationBadge(b));
}

/**
 * 매매법 항목(보관함 아이템 또는 전략 객체)의 관찰 전용 여부를 판정한다.
 * 반환: { observationOnly, blockReason: 'observation_only_blocked'|null, reasons: string[] }
 */
export function detectStrategyObservation(item) {
  const it = isPlainObject(item) ? item : {};
  const st = isPlainObject(it.strategy) ? it.strategy : {};
  const reasons = [];

  if (it.observationOnly === true) reasons.push('item.observationOnly');
  if (st.observationOnly === true) reasons.push('strategy.observationOnly');

  const statusSources = [
    ['item.status', it.status], ['strategy.status', st.status],
    ['item.verdict', it.verdict], ['strategy.verdict', st.verdict],
    ['item.recommendedStatus', it.recommendedStatus], ['strategy.recommendedStatus', st.recommendedStatus],
    ['item.executionStatus', it.executionStatus], ['strategy.executionStatus', st.executionStatus],
  ];
  for (const [label, raw] of statusSources) {
    const v = String(raw || '').trim().toUpperCase();
    if (!v) continue;
    if (BLOCKED_STATUS_VALUES.has(v) || v.startsWith('BLOCKED_')) reasons.push(`${label}=${v}`);
  }

  const gradeSources = [
    ['item.grade', it.grade], ['strategy.grade', st.grade],
    ['item.intakeGate.grade', it.intakeGate && it.intakeGate.grade],
    ['strategy.intakeGate.grade', st.intakeGate && st.intakeGate.grade],
    ['item.qualityReport.grade', it.qualityReport && it.qualityReport.grade],
    ['strategy.qualityReport.grade', st.qualityReport && st.qualityReport.grade],
  ];
  for (const [label, raw] of gradeSources) {
    const v = String(raw || '').trim().toUpperCase();
    if (v && BLOCKED_GRADE_VALUES.has(v)) reasons.push(`${label}=${v}`);
  }

  // 이름 앞 배지: "[HOLD·관찰] …" 같은 관찰 전용 표기
  const nameCandidates = [it.name, it.strategyName, st.name].filter(Boolean);
  if (nameCandidates.some((n) => nameHasObservationBadge(n))) reasons.push('name_badge');

  // 명시적 배지 필드(badge / badges)
  const badgeCandidates = [
    it.badge, st.badge,
    ...(Array.isArray(it.badges) ? it.badges : []),
    ...(Array.isArray(st.badges) ? st.badges : []),
  ].filter((b) => typeof b === 'string' && b.trim() !== '');
  if (badgeCandidates.some((b) => textHasObservationBadge(stripBadgeBrackets(b)))) reasons.push('badge_field');

  return {
    observationOnly: reasons.length > 0,
    blockReason: reasons.length > 0 ? OBSERVATION_ONLY_BLOCK_REASON : null,
    reasons,
  };
}

function stripBadgeBrackets(text) {
  const { badges, rest } = splitNameBadges(text);
  return badges.length ? badges.join(' ') : rest;
}

/**
 * ADOPT 등급으로 명시된 매매법인지 판정한다.
 *  · 관찰 전용 표시(observationOnly·HOLD/QUARANTINE·관찰 배지)가 있으면 절대 ADOPT 로 보지 않는다(fail-closed).
 *  · 필드에 ADOPT 가 명시된 경우에만 true (미표기 = 미검증 → false).
 */
export function isAdoptStrategy(item) {
  if (!isPlainObject(item)) return false;
  if (detectStrategyObservation(item).observationOnly) return false;
  const st = isPlainObject(item.strategy) ? item.strategy : {};
  const values = [
    item.status, item.verdict, item.recommendedStatus, item.executionStatus,
    st.status, st.verdict, st.recommendedStatus, st.executionStatus,
  ].map((v) => String(v || '').trim().toUpperCase());
  return values.includes('ADOPT');
}

export const STRATEGY_POLICY_INTERNALS = { OBSERVATION_BADGE_TOKENS, BLOCKED_STATUS_VALUES, BLOCKED_GRADE_VALUES, badgeTokens };
