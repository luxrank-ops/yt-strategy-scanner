// ============================================================================
// src/strategy-guard.js — 매매법 파라미터 출처·손익비·실행적격성·Pass2 예산·중복 판정 가드 (v22.0)
// 상위모델(Arena) 코드리뷰 + 101건 품질 재채점 감사(2026-12-26) 결과 반영한 순수 함수 모음.
// - KV·네트워크에 접근하지 않는 결정론적 순수 함수만 둔다(단위 테스트·Worker 공용).
// - 기존 필드·숫자 타입은 바꾸지 않고 paramMeta / riskCheck / executability 메타만 덧붙인다.
// ============================================================================

import { stripNameBadges } from './strategy-policy.js';

export const DEFAULT_COST_PCT = 0.35; // 왕복 수수료·세금·슬리피지 가정(%)

// 감사에서 77건이 적중한 '결측 → 클램프 하한' 지문 (값이 없으면 clampNum 하한으로 붕괴했던 조합)
export const LOWER_BOUND_FINGERPRINT = {
  rsiMin: 5,
  rsiMax: 10,
  volumeRatio: 0.5,
  buyBandPct: 0.5,
  stopLossPct: 1,
  sellTargetPct: 1,
  takeProfitPct: 2,
};

const NUMERIC_FIELDS = ['rsiMin', 'rsiMax', 'volumeRatio', 'buyBandPct', 'stopLossPct', 'sellTargetPct', 'takeProfitPct'];

const FIELD_KEYWORDS = {
  stopLossPct: ['손절', '손실\\s*제한', '스탑', 'stop\\s*off', 'stop\\s*loss', 'stop'],
  sellTargetPct: ['1차\\s*(?:익절|매도|목표|청산)', '첫\\s*(?:익절|매도)', '부분\\s*익절', '1차'],
  takeProfitPct: ['최종\\s*(?:익절|목표)', '2차\\s*(?:익절|매도)', '익절', '목표가', 'take\\s*profit'],
  rsiMin: ['rsi', '상대강도'],
  rsiMax: ['rsi', '상대강도'],
  volumeRatio: ['거래량', 'volume'],
  buyBandPct: ['매수\\s*밴드', '매수\\s*범위', '진입\\s*범위', '눌림\\s*폭', '밴드'],
};

const PERCENT_FIELDS = new Set(['stopLossPct', 'sellTargetPct', 'takeProfitPct', 'buyBandPct']);

/** 결측(null/undefined/''/0 이하/비수치)과 실제 숫자를 구분한다. "3%" 같은 문자열은 3으로 해석. */
export function parseOptionalNumber(value, opts = {}) {
  const allowNegative = Boolean(opts.allowNegative);
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (allowNegative && value < 0) return Math.abs(value);
    return value > 0 ? value : null;
  }
  if (typeof value === 'boolean') return null;
  const cleaned = String(value).replace(/\s+/g, '').replace(/%/g, '');
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  if (allowNegative && n < 0) return Math.abs(n);
  return n > 0 ? n : null;
}

/**
 * 파라미터 1개를 정규화하고 값의 출처(origin)를 기록한다.
 * origin: 'source'(원문 인용에 수치 존재) | 'llm'(값은 있으나 인용 없음) | 'default'(결측 보정) | 'clamped'(범위 밖 보정)
 */
export function resolveParam(rawValue, { min, max, fallback, quoted = false, round = (v) => v, allowNegative = false } = {}) {
  const parsed = parseOptionalNumber(rawValue, { allowNegative });
  if (parsed === null) {
    return { value: round(fallback), origin: 'default', rawValue: rawValue ?? null, clamped: false };
  }
  if (parsed < min) return { value: round(min), origin: 'clamped', rawValue: rawValue ?? null, clamped: true };
  if (parsed > max) return { value: round(max), origin: 'clamped', rawValue: rawValue ?? null, clamped: true };
  return { value: round(parsed), origin: quoted ? 'source' : 'llm', rawValue: rawValue ?? null, clamped: false };
}

/** 원문(sourceText)에 해당 필드 키워드와 숫자가 함께 등장하는지 검사한다(숫자 경계·절 구분자 교차 금지). */
export function valueQuotedInSource(sourceText, field, value) {
  const text = String(sourceText || '');
  const num = Number(value);
  if (!text || !Number.isFinite(num)) return false;
  const keywords = FIELD_KEYWORDS[field];
  if (!keywords) return false;
  const numRe = String(num).replace('.', '\\.');
  const pct = PERCENT_FIELDS.has(field) ? '%?' : '';
  for (const kw of keywords) {
    try {
      // 키워드 ↔ 숫자 사이에 쉼표·마침표·세미콜론·줄바꿈을 건너뛰지 않는다(다른 절의 숫자를 인용으로 오인 금지).
      const before = new RegExp(`(?:${kw})[^0-9%.,;\\n]{0,12}(?<![\\d.])${numRe}(?![\\d]|\\.\\d)\\s*${pct}`, 'i');
      const after = new RegExp(`(?<![\\d.])${numRe}\\s*${pct}[^0-9.,;\\n]{0,8}(?:${kw})`, 'i');
      if (before.test(text) || after.test(text)) return true;
    } catch { /* 잘못된 패턴은 건너뛴다 */ }
  }
  return false;
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const round1 = (n) => Math.round(Number(n) * 10) / 10;

/** 손익비(RR)·비용 반영 손익분기 승률 검사. 수치는 변경하지 않고 경고만 만든다. */
export function assessRiskReward(strategy, opts = {}) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  const costPct = Number.isFinite(Number(opts.costPct)) ? Math.max(0, Number(opts.costPct)) : DEFAULT_COST_PCT;
  const sl = Number(s.stopLossPct);
  const tp1 = Number(s.sellTargetPct);
  const tp2 = Number(s.takeProfitPct);
  const meta = s.paramMeta && typeof s.paramMeta === 'object' ? s.paramMeta : {};
  const isDay = Boolean(s.isDayTrading) || String(s.tradingStyle || '').toUpperCase() === 'DAY_TRADING';

  if (!(sl > 0) || !(tp1 > 0) || !Number.isFinite(sl) || !Number.isFinite(tp1)) {
    return { verified: false, level: 'unknown', rr1: null, rr2: null, breakevenWinRatePct: null, warnings: ['SL_TP_MISSING'] };
  }
  const rr1 = round2(tp1 / sl);
  const rr2 = tp2 > 0 && Number.isFinite(tp2) ? round2(tp2 / sl) : null;
  const breakevenWinRatePct = round1(((sl + costPct) / (sl + tp1)) * 100);
  const slOrigin = meta.stopLossPct?.origin;
  const tpOrigin = meta.sellTargetPct?.origin;
  const verified = !(slOrigin === 'default' || tpOrigin === 'default' || slOrigin === 'clamped' || tpOrigin === 'clamped')
    && (slOrigin === undefined || slOrigin === 'source' || slOrigin === 'llm')
    && (tpOrigin === undefined || tpOrigin === 'source' || tpOrigin === 'llm');

  const warnings = [];
  const equal = Math.abs(tp1 - sl) < 1e-9;
  if (equal) warnings.push('RR_EQUAL_1TO1');
  if (equal && slOrigin !== 'source' && tpOrigin !== 'source') warnings.push('RR_EQUAL_UNVERIFIED');
  if (slOrigin === 'default' || tpOrigin === 'default') warnings.push('DEFAULT_PARAM_USED');
  if (slOrigin === 'clamped' || tpOrigin === 'clamped') warnings.push('CLAMPED_PARAM_USED');

  let level = 'ok';
  if (rr1 < 1.0 || breakevenWinRatePct >= 60) level = 'high';
  else if ((!isDay && rr1 < 1.5) || (isDay && rr1 < 1.2) || breakevenWinRatePct >= 55) level = 'warn';
  if (!verified && level === 'ok') level = 'warn';

  return { verified, level, rr1, rr2, breakevenWinRatePct, costPct, warnings };
}

/** 감사 지문: 하한값 3개 이상 일치 + 원문 근거 없음 → '결측이 하한으로 붕괴된' 전략으로 판정. */
export function detectCollapsedParams(strategy) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  const meta = s.paramMeta && typeof s.paramMeta === 'object' ? s.paramMeta : {};
  const matched = [];
  for (const [key, lower] of Object.entries(LOWER_BOUND_FINGERPRINT)) {
    const v = Number(s[key]);
    if (!Number.isFinite(v)) continue;
    if (Math.abs(v - lower) < 1e-9 && meta[key]?.origin !== 'source') matched.push(key);
  }
  const collapsed = matched.length >= 3;
  const missing = NUMERIC_FIELDS.every((key) => !(Number(s[key]) > 0));
  return { collapsed, matched, missing, count: matched.length };
}

function defaultFiltersFor(strategy) {
  const isDay = Boolean(strategy?.isDayTrading) || String(strategy?.tradingStyle || '').toUpperCase() === 'DAY_TRADING'
    || /단타|분봉|스캘핑/.test(String(strategy?.timeframe || '') + ' ' + String(strategy?.name || ''));
  return isDay
    ? { rsiMin: 40, rsiMax: 62, volumeRatio: 1.2, buyBandPct: 1.0, stopLossPct: 1.5, sellTargetPct: 2.0, takeProfitPct: 3.5 }
    : { rsiMin: 40, rsiMax: 62, volumeRatio: 1.2, buyBandPct: 2.0, stopLossPct: 5.0, sellTargetPct: 8.5, takeProfitPct: 16 };
}

/**
 * 원본을 바꾸지 않고 "보정값(effective)" 필터를 계산한다.
 * - paramMeta.origin === 'default' 필드 → 기본값으로 보정
 * - collapsed(하한 붕괴) 전략 → 하한과 일치한 필드만 기본값으로 보정
 * 반환: { filters, replaced:[{field, from, to}] }
 */
export function buildEffectiveFilters(strategy) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  const meta = s.paramMeta && typeof s.paramMeta === 'object' ? s.paramMeta : {};
  const defaults = defaultFiltersFor(s);
  const collapsed = detectCollapsedParams(s);
  const filters = {};
  const replaced = [];
  for (const key of NUMERIC_FIELDS) {
    // [v22.1] Number(null)===0·Number('')===0을 유효한 0으로 오인하지 않는다. 결측·음수는 기본값으로 보정.
    const raw = parseOptionalNumber(s[key]);
    let value = raw === null ? defaults[key] : raw;
    let useDefault = raw === null || meta[key]?.origin === 'default' || meta[key]?.origin === 'clamped';
    if (collapsed.collapsed && collapsed.matched.includes(key)) useDefault = true;
    if (useDefault) {
      if (raw === null || value !== defaults[key] || meta[key]?.origin === 'default' || meta[key]?.origin === 'clamped') {
        replaced.push({ field: key, from: raw, to: defaults[key] });
      }
      value = defaults[key];
    }
    filters[key] = value;
  }
  // rsiMin < rsiMax 보정
  if (filters.rsiMin >= filters.rsiMax) {
    replaced.push({ field: 'rsiMin', from: filters.rsiMin, to: defaults.rsiMin }, { field: 'rsiMax', from: filters.rsiMax, to: defaults.rsiMax });
    filters.rsiMin = defaults.rsiMin;
    filters.rsiMax = defaults.rsiMax;
  }
  // 최종 목표가 >= 1차 목표가 보정
  if (filters.takeProfitPct < filters.sellTargetPct) {
    const to = Math.min(120, round1(filters.sellTargetPct + 4));
    replaced.push({ field: 'takeProfitPct', from: filters.takeProfitPct, to });
    filters.takeProfitPct = to;
  }
  return {
    filters,
    replaced,
    collapsed: collapsed.collapsed,
    needsReview: collapsed.collapsed || collapsed.missing || replaced.some((r) => r.from !== r.to && r.from === null),
  };
}

const UNKNOWN_RULE_RE = /^(?:미확인|추정|확인\s*불가|확인되지\s*않음|알\s*수\s*없음|없음|unknown|unverified|n\/?a)[.!]?$/i;
function meaningfulRules(list) {
  if (!Array.isArray(list)) return [];
  return list.map((r) => String(r == null ? '' : r).replace(/\s+/g, ' ').trim())
    .filter((r) => r.length >= 5 && !UNKNOWN_RULE_RE.test(r));
}

function timeframeKnown(timeframe) {
  const t = String(timeframe || '').trim();
  if (!t) return false;
  return !/미확인|추정|unknown|unverified|확인\s*불가/i.test(t);
}

/**
 * 실행 가능 / 보완 필요 / 개념 자료 3단계 분류.
 * concept_only: 진입 조건이 없거나 청산·손절 규칙이 전혀 없는 자료(강의·홍보 영상 등)
 * needs_params: 규칙은 있으나 손절·1차 목표가 기본/하한 보정값이거나 타임프레임·손절 근거가 미확인
 * executable: 구체 진입 2개+, 청산 1개+, 손절·목표가 원문/LLM 근거 수치, 타임프레임 확인
 */
export function classifyExecutability(strategy) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  const entry = meaningfulRules(s.entryConditions);
  const exit = meaningfulRules(s.exitConditions);
  const meta = s.paramMeta && typeof s.paramMeta === 'object' ? s.paramMeta : {};
  const collapsed = detectCollapsedParams(s);
  const slOrigin = meta.stopLossPct?.origin || (collapsed.collapsed && collapsed.matched.includes('stopLossPct') ? 'default' : 'llm');
  const tpOrigin = meta.sellTargetPct?.origin || (collapsed.collapsed && collapsed.matched.includes('sellTargetPct') ? 'default' : 'llm');
  const sl = Number(s.stopLossPct);
  const tp1 = Number(s.sellTargetPct);
  const hasStopNumber = Number.isFinite(sl) && sl > 0;
  const blockers = [];

  const noRules = entry.length === 0 || (exit.length === 0 && !hasStopNumber);
  if (noRules) {
    if (entry.length === 0) blockers.push('ENTRY_RULES_MISSING');
    if (exit.length === 0 && !hasStopNumber) blockers.push('EXIT_RULES_MISSING');
    return { level: 'concept_only', blockers, checks: { entryRules: entry.length, exitRules: exit.length, riskOrigin: { stopLoss: slOrigin, sellTarget: tpOrigin }, timeframeKnown: timeframeKnown(s.timeframe), collapsed: collapsed.collapsed } };
  }

  if (entry.length < 2) blockers.push('ENTRY_RULES_SHALLOW');
  if (exit.length < 1) blockers.push('EXIT_RULES_SHALLOW');
  if (slOrigin === 'default' || slOrigin === 'clamped') blockers.push('STOP_DEFAULT_OR_CLAMPED');
  if (tpOrigin === 'default' || tpOrigin === 'clamped') blockers.push('TARGET_DEFAULT_OR_CLAMPED');
  if (!(sl > 0) || !(tp1 > 0)) blockers.push('RISK_PARAM_MISSING');
  if (hasStopNumber && tp1 > 0 && Math.abs(tp1 - sl) < 1e-9) blockers.push('RR_EQUAL_1TO1');
  if (!timeframeKnown(s.timeframe)) blockers.push('TIMEFRAME_UNKNOWN');
  if (collapsed.collapsed) blockers.push('COLLAPSED_LOWER_BOUND_PARAMS');

  const level = blockers.length ? 'needs_params' : 'executable';
  return {
    level,
    blockers,
    checks: {
      entryRules: entry.length,
      exitRules: exit.length,
      riskOrigin: { stopLoss: slOrigin, sellTarget: tpOrigin },
      timeframeKnown: timeframeKnown(s.timeframe),
      collapsed: collapsed.collapsed,
    },
  };
}

// ── Pass 2 LLM 검수 시간 예산 ────────────────────────────────────────────────
export const PASS2_RESERVE_MS = 1000;      // 응답 직렬화·후처리용 예약
export const PASS2_MIN_REMAINING_MS = 6500; // 이보다 짧으면 LLM 검수 생략(로컬 감사로 폴백)
export const PASS2_MAX_TIMEOUT_MS = 9000;   // 기존 12000ms는 남은 예산을 모두 먹어 응답 여유가 없었음

export function computePass2Budget(remainingMs) {
  const rem = Number.isFinite(Number(remainingMs)) ? Number(remainingMs) : 0;
  if (rem < PASS2_MIN_REMAINING_MS) {
    return { mode: 'local', timeoutMs: 0, reserveMs: PASS2_RESERVE_MS, availableMs: rem };
  }
  return {
    mode: 'full',
    timeoutMs: Math.max(1000, Math.min(PASS2_MAX_TIMEOUT_MS, Math.floor(rem - PASS2_RESERVE_MS))),
    reserveMs: PASS2_RESERVE_MS,
    availableMs: rem,
  };
}

// ── 중복 전략 판정 (서버·결정론) ───────────────────────────────────────────────
const GENERIC_NAME_TOKENS = new Set([
  '매매법', '매매전략', '전략', '매매', '단타', '스윙', '일봉', '분봉', '1분봉', '3분봉', '5분봉', '15분봉', '스캘핑', '스캘퍼',
  '돌파', '눌림목', '눌림', '급등', '추세', '역추세', '박스권', '기법', '시초가', '단타법', '매매기법', '전략법', '연습용', '예시',
  '미확인', '확인', '활용', '결합', '기본', '완전', '초보', '실전', '고수', '천재', '트레이더', '투자', '주식', '단기', '중기',
  // 지표·기법 이름만으로 시작하는 이름은 '트레이더' 키로 쓰지 않는다(오병합 방지)
  '볼린저', '볼린저밴드', '거래량', '20일선', '5일선', '60일선', '200일선', '이평선', '이동평균선', '이동평균', 'macd', 'rsi', 'vwap',
  '하이킨아시', '일목균형표', '스퀴즈', 'fvg', '스토캐스틱', 'cci', 'adx', 'ema', 'sma', '신고가', '세력', '외국인', '기관', '패턴', '캔들',
  // [v22.10] 관찰·가격 상태 표시(배지·접두)는 트레이더 이름이 아니다 — '[HOLD·관찰]' 그룹 오탐 방지
  'hold', '관찰', '관찰전용', '관찰용', 'observation', 'observationonly', 'watch', 'watchlist', 'quarantine', 'adopt', '격리', '보류',
]);
const GENERIC_NAME_PREFIX_RE = /^(?:하이킨|볼린저|일목|이평|이동평균|거래량|패턴|캔들|rsi|macd|vwap|fvg|스토캐스틱|cci|adx|ema|sma|\d)/i;

export function normalizeVideoId(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  try {
    const u = new URL(s);
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
  } catch { /* not a URL */ }
  return null;
}

export function sourceKeyOf(item) {
  const st = (item && item.strategy && typeof item.strategy === 'object') ? item.strategy : (item || {});
  const video = (item && item.video && typeof item.video === 'object') ? item.video : {};
  const id = normalizeVideoId(video.videoId) || normalizeVideoId(video.url) || normalizeVideoId(video.inputUrl)
    || normalizeVideoId(st.sourceUrl) || normalizeVideoId(item?.sourceUrl);
  if (id) return 'yt:' + id;
  const raw = String(st.sourceUrl || item?.sourceUrl || video.url || video.inputUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.hash = '';
    return u.href.replace(/\/$/, '');
  } catch { return ''; }
}

function ruleTokensFrom(item) {
  const st = (item && item.strategy) || item || {};
  const text = [
    ...(Array.isArray(st.entryConditions) ? st.entryConditions : []),
    ...(Array.isArray(st.exitConditions) ? st.exitConditions : []),
    st.coreLogic || '', st.summary || '',
  ].join(' ');
  return new Set(String(text).toLowerCase().replace(/[^0-9a-z가-힣]+/g, ' ').split(/\s+/).filter((t) => t.length >= 2));
}

function nameTokens(name) {
  return String(name || '').toLowerCase().replace(/[^0-9a-z가-힣]+/g, ' ').split(/\s+/).filter((t) => t.length >= 2);
}

function normName(name) {
  return String(name || '').toLowerCase().replace(/[^0-9a-z가-힣]+/g, '');
}

export function traderKeyOf(item) {
  // [v22.10] '[HOLD·관찰] …' 같은 앞 배지를 떼고 핵심 이름으로 키를 만든다(모든 관찰 전략이 'hold' 한 그룹으로 오탐되던 문제 수정).
  const name = stripNameBadges(String(item?.name || item?.strategy?.name || '').trim());
  const tokens = nameTokens(name);
  if (!tokens.length) return '';
  const first = tokens[0];
  if (first.length >= 2 && !GENERIC_NAME_TOKENS.has(first)) return first;
  return '';
}

function defaultNumberSet(strategy) {
  const isDay = Boolean(strategy?.isDayTrading) || /단타|분봉|스캘핑/.test(String(strategy?.timeframe || '') + ' ' + String(strategy?.name || ''));
  const base = [40, 62, 1.2, 2.0, 5.0, 8.5, 16];
  return new Set(isDay ? base.concat([1.0, 1.5, 2.0, 3.5]) : base);
}

/** 비교에 쓸 숫자 쌍: 기본값·하한 붕괴값·근거 없는 값은 제외한다. */
function comparablePairs(a, b) {
  const sa = a.strategy || a || {}, sb = b.strategy || b || {};
  const collapsedA = detectCollapsedParams(sa).collapsed, collapsedB = detectCollapsedParams(sb).collapsed;
  const defA = defaultNumberSet(sa), defB = defaultNumberSet(sb);
  let comparable = 0, equal = 0;
  const maA = String(sa.maRule || '').toUpperCase(), maB = String(sb.maRule || '').toUpperCase();
  for (const key of NUMERIC_FIELDS) {
    const va = Number(sa[key]), vb = Number(sb[key]);
    if (!Number.isFinite(va) || !Number.isFinite(vb) || va <= 0 || vb <= 0) continue;
    if (sa.conditionEvidence?.[key] === false || sb.conditionEvidence?.[key] === false) continue;
    const lowerA = collapsedA && LOWER_BOUND_FINGERPRINT[key] === va;
    const lowerB = collapsedB && LOWER_BOUND_FINGERPRINT[key] === vb;
    if (lowerA || lowerB) continue;
    if (defA.has(va) || defB.has(vb)) continue;
    comparable++;
    if (Math.abs(va - vb) < 1e-9) equal++;
  }
  const maEqual = Boolean(maA && maA === maB);
  return { comparable, equal, maEqual };
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 두 항목의 중복 관계를 판정한다.
 * kind: 'strong'(같은 영상·조건 유사) | 'reference'(같은 영상, 다른 전략) | 'trader'(같은 트레이더/이름 계열) | 'similar'(다른 출처, 규칙 유사) | null
 */
export function compareStrategyPair(a, b) {
  if (!a || !b) return null;
  if (a.id && b.id && a.id === b.id) return null;
  const sa = a.strategy || a, sb = b.strategy || b;
  const sourceA = sourceKeyOf(a), sourceB = sourceKeyOf(b);
  const sameSource = Boolean(sourceA && sourceA === sourceB);
  const rulesA = ruleTokensFrom(a), rulesB = ruleTokensFrom(b);
  const ruleJ = jaccard(rulesA, rulesB);
  const { comparable, equal, maEqual } = comparablePairs(a, b);
  const nameA = stripNameBadges(String(a.name || sa.name || '')), nameB = stripNameBadges(String(b.name || sb.name || ''));
  const traderA = traderKeyOf(a), traderB = traderKeyOf(b);
  const sameName = Boolean(normName(nameA) && normName(nameA) === normName(nameB));
  const sameTrader = Boolean(traderA && traderA === traderB) || sameName;

  let kind = null;
  let reason = '';
  if (sameSource) {
    if (ruleJ >= 0.35 || (maEqual && equal >= 2) || equal >= 3 || ((!rulesA.size || !rulesB.size) && sameTrader)) {
      kind = 'strong'; reason = '같은 영상 · 주요 조건 유사';
    } else {
      kind = 'reference'; reason = '같은 영상 · 조건 차이 확인(별개 전략일 수 있음)';
    }
  } else if (sameTrader && (ruleJ >= 0.15 || equal >= 2 || sameName)) {
    kind = 'trader'; reason = '다른 영상 · 같은 트레이더/이름 계열';
  } else if ((ruleJ >= 0.6 && equal >= 3) || (ruleJ >= 0.45 && equal >= 4 && comparable >= 4)) {
    kind = 'similar'; reason = '다른 출처 · 규칙·수치 유사';
  }
  if (!kind) return null;

  const score = Math.round((ruleJ * 45 + Math.min(1, equal / 5) * 30 + (maEqual ? 10 : 0) + (sameSource ? 15 : 0) + (sameTrader ? 10 : 0)) * 100) / 100;
  return { item: b, kind, sameSource, reason, score, ruleJaccard: Math.round(ruleJ * 100) / 100, numericEqual: equal, numericComparable: comparable, maEqual, sameTrader };
}

/** 후보 1건에 대한 중복 후보 목록 (저장 시 경고·미리보기용). 정렬: strong > reference > trader > similar, 점수 내림차순. */
export function findDuplicateCandidates(candidate, items) {
  if (!Array.isArray(items)) return [];
  const order = { strong: 0, reference: 1, trader: 2, similar: 3 };
  return items.map((item) => (item && typeof item === 'object' ? compareStrategyPair(candidate, item) : null))
    .filter(Boolean)
    .sort((x, y) => (order[x.kind] - order[y.kind]) || (y.score - x.score))
    .map((r) => ({
      id: r.item.id || '', name: r.item.name || r.item.strategy?.name || '', kind: r.kind, sameSource: r.sameSource,
      reason: r.reason, score: r.score, ruleJaccard: r.ruleJaccard, numericEqual: r.numericEqual, numericComparable: r.numericComparable,
    }));
}

/** 대표 전략 점수: 근거·구체성·수치 신뢰도 우선(단순 품질점수·최신순에 기대지 않는다). */
export function canonicalScore(item) {
  const st = item?.strategy || item || {};
  const meta = st.paramMeta && typeof st.paramMeta === 'object' ? st.paramMeta : {};
  const collapsed = detectCollapsedParams(st);
  const ev = st.conditionEvidence && typeof st.conditionEvidence === 'object' ? st.conditionEvidence : {};
  const evidenceHits = Object.values(ev).filter((v) => v === true).length;
  const sourceOrigins = Object.values(meta).filter((m) => m && m.origin === 'source').length;
  const evidence = Math.min(100, evidenceHits * 12 + sourceOrigins * 12);
  const entry = meaningfulRules(st.entryConditions).length;
  const exit = meaningfulRules(st.exitConditions).length;
  const ruleDetail = Math.min(100, entry * 18 + exit * 14 + (String(st.coreLogic || '').length >= 20 ? 18 : 0) + (Array.isArray(st.avoidConditions) && st.avoidConditions.length ? 12 : 0));
  const riskOrigins = ['stopLossPct', 'sellTargetPct', 'takeProfitPct'].filter((k) => {
    const o = meta[k]?.origin;
    if (o === 'default' || o === 'clamped') return false;
    if (!meta[k] && collapsed.collapsed && collapsed.matched.includes(k)) return false;
    return Number(st[k]) > 0;
  }).length;
  const riskEvidence = Math.round((riskOrigins / 3) * 100);
  const tfKnown = timeframeKnown(st.timeframe) ? 100 : 0;
  const numericKnown = Math.round(((NUMERIC_FIELDS.length - (collapsed.collapsed ? collapsed.matched.length : 0)) / NUMERIC_FIELDS.length) * 100);
  const quality = Number(item?.qualityReport?.totalScore ?? item?.score ?? st.qualityScore ?? 0) || 0;
  const score = Math.round((0.25 * evidence + 0.25 * ruleDetail + 0.20 * riskEvidence + 0.15 * tfKnown + 0.10 * numericKnown + 0.05 * quality) * 10) / 10;
  return score;
}

/** 전체 보관함을 중복 그룹으로 묶는다(읽기 전용·결정론). 같은 영상 클러스터 우선, 그다음 트레이더 계열. */
export function groupDuplicateStrategies(items) {
  const list = Array.isArray(items) ? items.filter((x) => x && typeof x === 'object') : [];
  const used = new Set(); // 항목 객체 참조로 관리(id 없는 항목·중복 id 안전)
  const groups = [];

  const buildGroup = (members, kind, reason) => {
    const ranked = members.map((it) => ({ it, score: canonicalScore(it) }))
      .sort((x, y) => (y.score - x.score) || String(y.it.updatedAt || '').localeCompare(String(x.it.updatedAt || '')) || String(x.it.id || '').localeCompare(String(y.it.id || '')));
    const best = ranked[0].it;
    return {
      groupId: `dup_${String(best.id || groups.length + 1)}`,
      kind,
      reason,
      sourceKey: sourceKeyOf(best),
      ids: members.map((it) => it.id),
      names: members.map((it) => it.name || it.strategy?.name || ''),
      bestId: best.id || '',
      bestName: best.name || best.strategy?.name || '',
      bestScore: ranked[0].score,
      runnerUpScore: ranked[1] ? ranked[1].score : null,
      needsManualReview: ranked.length > 1 && ranked[0].score - ranked[1].score < 8,
      items: members.map((it) => ({ id: it.id, name: it.name, score: ranked.find((r) => r.it === it).score })),
    };
  };

  // 1) 같은 출처(영상) 클러스터
  const bySource = new Map();
  for (const it of list) {
    const key = sourceKeyOf(it);
    if (!key) continue;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(it);
  }
  for (const [key, members] of bySource.entries()) {
    if (members.length < 2) continue;
    // 3건 이상 그룹도 모든 쌍을 비교해 kind를 결정한다(입력 순서 무관).
    let strongPairs = 0, totalPairs = 0;
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        totalPairs++;
        const pair = compareStrategyPair(members[a], members[b]);
        if (pair && pair.kind === 'strong') strongPairs++;
      }
    }
    const kind = strongPairs > 0 && strongPairs * 2 >= totalPairs ? 'strong' : 'reference';
    groups.push(buildGroup(members, kind, kind === 'strong' ? '같은 영상 · 주요 조건 유사' : '같은 영상 · 조건 차이 확인(별개 전략일 수 있음)'));
    members.forEach((m) => used.add(m));
  }

  // 2) 트레이더/이름 계열 클러스터 (출처가 다르거나 없는 항목) — union-find로 여러 이름 키를 묶는다.
  // [v22.1] 노드 키를 id가 아니라 입력 순서 인덱스로 쓴다(id 중복·누락 항목이 무관하게 병합되는 문제 차단).
  const rest = list.filter((it) => !used.has(it));
  const parent = new Map(rest.map((it, i) => [i, i]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  const firstOfKey = new Map();
  const linkKey = (key, idx) => { if (!key) return; if (firstOfKey.has(key)) union(firstOfKey.get(key), idx); else firstOfKey.set(key, idx); };
  rest.forEach((it, idx) => {
    // [v22.10] 앞 배지를 떼고 이름 계열을 묶는다 — '[HOLD·관찰]' 접두 3글자(hol)로 전부 한 그룹이 되던 오탐 방지.
    const nk = normName(stripNameBadges(it.name || it.strategy?.name || ''));
    const trader = traderKeyOf(it);
    if (trader) linkKey('t:' + trader, idx);
    if (nk) {
      linkKey('n:' + nk, idx);
      // 트레이더 이름 앞부분(3자) 일치: '존 볼린저' vs '존 볼린저의 …' 같은 변형을 묶는다.
      // 지표·기법 이름은 앞3자 일치로 묶지 않는다(예: '하이킨아시…'·'볼린저밴드…').
      if (nk.length >= 4 && !GENERIC_NAME_TOKENS.has(nk.slice(0, 3)) && !GENERIC_NAME_PREFIX_RE.test(nk)) linkKey('p:' + nk.slice(0, 3), idx);
    }
  });
  const clusters = new Map();
  rest.forEach((it, idx) => {
    const root = find(idx);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(it);
  });
  for (const members of clusters.values()) {
    if (members.length < 2) continue;
    groups.push(buildGroup(members, 'trader', '다른 영상 · 같은 트레이더/이름 계열 (병합 전 조건 비교 필요)'));
    members.forEach((m) => used.add(m));
  }

  // 3) 남은 단일 항목은 이름 토큰/규칙 토큰 유사도로 'similar' 후보를 추가로 찾는다.
  const leftovers = list.filter((it) => !used.has(it));
  const simParent = new Map(leftovers.map((it, i) => [i, i]));
  const sfind = (x) => { while (simParent.get(x) !== x) { simParent.set(x, simParent.get(simParent.get(x))); x = simParent.get(x); } return x; };
  for (let i = 0; i < leftovers.length; i++) {
    for (let j = i + 1; j < leftovers.length; j++) {
      const a = leftovers[i], b = leftovers[j];
      const ta = nameTokens(stripNameBadges(a.name || a.strategy?.name || '')).filter((t) => !GENERIC_NAME_TOKENS.has(t));
      const tb = nameTokens(stripNameBadges(b.name || b.strategy?.name || '')).filter((t) => !GENERIC_NAME_TOKENS.has(t));
      const nameJ = jaccard(new Set(ta), new Set(tb));
      const pair = compareStrategyPair(a, b);
      const ruleJ = pair ? pair.ruleJaccard : jaccard(ruleTokensFrom(a), ruleTokensFrom(b));
      if ((nameJ >= 0.5 && ta.length + tb.length >= 3) || ruleJ >= 0.6) {
        const ra = sfind(i), rb = sfind(j);
        if (ra !== rb) simParent.set(rb, ra);
      }
    }
  }
  const simClusters = new Map();
  leftovers.forEach((it, idx) => {
    const root = sfind(idx);
    if (!simClusters.has(root)) simClusters.set(root, []);
    simClusters.get(root).push(it);
  });
  for (const members of simClusters.values()) {
    if (members.length < 2) continue;
    groups.push(buildGroup(members, 'similar', '다른 출처 · 이름/규칙 토큰 유사 (병합 전 조건 비교 필요)'));
  }
  return groups;
}

/** 병합 미리보기(읽기 전용). 대표 규칙을 유지하고, 상대의 누락 항목만 보충 후보로 제시한다. */
export function buildMergePreview(bestItem, otherItems) {
  const best = bestItem?.strategy || bestItem || {};
  const others = (Array.isArray(otherItems) ? otherItems : []).map((it) => it?.strategy || it || {});
  const conflicts = [];
  const supplements = { entryConditions: [], exitConditions: [], avoidConditions: [], missingInfo: [] };
  const numFields = ['stopLossPct', 'sellTargetPct', 'takeProfitPct', 'rsiMin', 'rsiMax', 'volumeRatio', 'buyBandPct'];
  for (const o of others) {
    for (const k of numFields) {
      if (Number.isFinite(Number(o[k])) && Number.isFinite(Number(best[k])) && Math.abs(Number(o[k]) - Number(best[k])) > 1e-9) {
        conflicts.push({ field: k, best: Number(best[k]), other: Number(o[k]) });
      }
    }
    for (const key of Object.keys(supplements)) {
      for (const line of meaningfulRules(o[key])) if (!supplements[key].includes(line)) supplements[key].push(line);
    }
  }
  const uniq = (arr, own) => Array.from(new Set(arr)).filter((x) => !own.some((y) => y === x)).slice(0, 5);
  const preview = {
    ...best,
    entryConditions: [...meaningfulRules(best.entryConditions), ...uniq(supplements.entryConditions, meaningfulRules(best.entryConditions))].slice(0, 5),
    exitConditions: [...meaningfulRules(best.exitConditions), ...uniq(supplements.exitConditions, meaningfulRules(best.exitConditions))].slice(0, 5),
    avoidConditions: [...(Array.isArray(best.avoidConditions) ? best.avoidConditions : []), ...uniq(supplements.avoidConditions, Array.isArray(best.avoidConditions) ? best.avoidConditions : [])].slice(0, 4),
    mergedFromIds: [bestItem?.id, ...(Array.isArray(otherItems) ? otherItems : []).map((it) => it?.id)].filter(Boolean),
  };
  return { preview, conflicts, supplementary: { entryConditions: uniq(supplements.entryConditions, meaningfulRules(best.entryConditions)), exitConditions: uniq(supplements.exitConditions, meaningfulRules(best.exitConditions)), avoidConditions: uniq(supplements.avoidConditions, Array.isArray(best.avoidConditions) ? best.avoidConditions : []) } };
}

export const STRATEGY_GUARD_INTERNALS = { NUMERIC_FIELDS, defaultFiltersFor, meaningfulRules, timeframeKnown, round1, round2 };
