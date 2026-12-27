// ============================================================================
// src/maker-evolve.js — 매매법 메이커 자가 성장 스킬 상태 원장 (0토큰 결정론)
// ----------------------------------------------------------------------------
// · 매매법 메이커가 실행(생성·검증)되고 사용자가 후보를 [보관함에 저장]/[기각]할 때
//   패턴별 선호 가중치·노출 수·저장/기각 횟수를 원장(ledger)에 기록한다.
// · 중요 원칙(상위모델 교차검토 반영):
//     1) 여기서 말하는 "성공"은 매매 수익(승률)이 아니라 "사용자가 저장한 선호"다.
//        → 수익률·승률 필드(wins)를 만들지 않는다. exposures/saves/rejects/blocks 만 기록.
//     2) 엔진이 자동 선택한 승자(validate)는 가중치를 올리지 않는다(자기강화 편향 차단).
//        → 가중치 상승은 사용자의 명시적 [저장] 이벤트에서만 일어난다.
//     3) 선호 기각(reject)은 안전 차단(hard block)이 아니다. 반복 기각은 가중치 감점 +
//        일정 횟수(기본 4회) 이상·저장 0회일 때만 "학습 차단(soft mute)"으로 표시하며,
//        사용자가 그 후보를 저장하면 차단이 해제된다.
//     4) 안전 차단 패턴(1% 손절·목표=손절·RSI 불가)은 학습과 무관한 고정 하드 차단이다.
//     5) 순수 함수(네트워크·KV 접근 없음). Worker 가 withStateMutation 으로 영속화한다.
// ============================================================================

export const MAKER_SKILL_KV_KEY = 'maker_skill_state_v1';

/** 레벨 상한(7단계) — xp 기준 */
export const SKILL_LEVEL_THRESHOLDS = Object.freeze([0, 30, 80, 160, 280, 450, 700]);

/** 안전 가드 하드 차단 패턴 — 학습으로 해제되지 않는다. */
export const HARD_SAFETY_PATTERNS = Object.freeze(['tight_stop_1pct', 'target_eq_stop', 'rsi_impossible']);

/** 패턴 표시 이름 정본(UI·해설 공용) */
export const MAKER_PATTERN_LABELS = Object.freeze({
  // 전략 가족 코어 패턴
  rsi_oversold: 'RSI 과매도 진입',
  macd_cross: 'MACD 골든크로스',
  bollinger_reversion: '볼린저 밴드 회귀',
  momentum_trend: '모멘텀 추세 추종',
  volatility_breakout: '변동성 돌파',
  // 변형 패턴
  sma200_filter: 'SMA200·60일선 추세 필터',
  connors_rsi2_sma200: 'RSI(2) 평균회귀 + SMA200',
  multiple_condition_reversion: '다중 조건 평균회귀',
  bull_candle_confirm: '양봉 반전 확인',
  atr_stop: 'ATR 동적 손절',
  trail_stop: 'ATR 트레일링 스탑',
  rr17_target: '손익비 1.7R 이상 설계',
  regime_switch: '하락장·고변동성 휴식 스위치',
  volume_filter: '거래량 배수 필터',
  macd_hist_reversal: 'MACD 히스토그램 반전',
  // 안전 차단 패턴
  tight_stop_1pct: '1% 초근접 손절(안전 차단)',
  target_eq_stop: '목표=손절 1:1(안전 차단)',
  rsi_impossible: 'RSI 불가 밴드(안전 차단)',
});

export const DEFAULT_PATTERN_KEYS = Object.freeze(Object.keys(MAKER_PATTERN_LABELS));

/** 학습 가중치가 실제 점수에 반영되되 과도한 자기확증을 막기 위한 상한 */
export const SKILL_WEIGHT_CAP = Object.freeze({ min: -1, max: 1 });
export const SKILL_SAVE_DELTA = 0.25;
export const SKILL_REJECT_DELTA = -0.2;
export const SKILL_BLOCK_DELTA = -0.5;
export const SKILL_FAIL_DELTA = -0.1;
export const SKILL_REPEAT_REJECT_THRESHOLD = 4; // 저장 0회 + 기각 4회 → 학습 차단(soft mute)
export const SKILL_PROMOTE_MIN_SAVES = 3;
export const SKILL_PROMOTE_MIN_WEIGHT = 0.45;

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function sanitizePatternList(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const key = String(raw == null ? '' : raw).trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    if (key && !out.includes(key)) out.push(key);
  }
  return out.slice(0, 12);
}

function emptyPatternEntry() {
  return { weight: 0, exposures: 0, saves: 0, rejects: 0, blocks: 0 };
}

/** 기본 스킬 상태(매 호출마다 새 객체). */
export function createDefaultSkillState() {
  const patterns = {};
  for (const key of DEFAULT_PATTERN_KEYS) patterns[key] = emptyPatternEntry();
  return {
    version: 1,
    level: 1,
    xp: 0,
    xpToNext: SKILL_LEVEL_THRESHOLDS[1],
    runs: 0,
    generations: 0,
    saves: 0,
    rejects: 0,
    patterns,
    promotedTemplates: [],
    blockedPatterns: [...HARD_SAFETY_PATTERNS],
    recentEvents: [],
    updatedAt: null,
  };
}

export const DEFAULT_SKILL_STATE = Object.freeze(createDefaultSkillState());

export function levelForXp(xp) {
  const v = Math.max(0, Number(xp) || 0);
  let level = 1;
  for (let i = 1; i < SKILL_LEVEL_THRESHOLDS.length; i += 1) {
    if (v >= SKILL_LEVEL_THRESHOLDS[i]) level = i + 1;
  }
  return level;
}

export function xpToNextFor(xp) {
  const v = Math.max(0, Number(xp) || 0);
  for (let i = 1; i < SKILL_LEVEL_THRESHOLDS.length; i += 1) {
    if (v < SKILL_LEVEL_THRESHOLDS[i]) return Math.max(0, SKILL_LEVEL_THRESHOLDS[i] - v);
  }
  return 0;
}

/** 저장된 임의 JSON 을 안전한 스킬 상태로 정규화한다(손상 필드는 기본값 대체, 기존 가중치는 보존). */
export function normalizeSkillState(raw) {
  let src = raw;
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch { src = null; }
  }
  const base = createDefaultSkillState();
  if (!src || typeof src !== 'object' || Array.isArray(src)) return base;

  const xp = Math.max(0, Math.round(Number(src.xp) || 0));
  const storedLevel = Math.max(1, Math.min(SKILL_LEVEL_THRESHOLDS.length, Math.round(Number(src.level) || 1)));
  const level = Math.max(storedLevel, levelForXp(xp));

  const patterns = { ...base.patterns };
  const srcPatterns = src.patterns && typeof src.patterns === 'object' && !Array.isArray(src.patterns) ? src.patterns : {};
  for (const [rawKey, rawVal] of Object.entries(srcPatterns)) {
    const key = String(rawKey || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
    if (!key || !rawVal || typeof rawVal !== 'object') continue;
    patterns[key] = {
      weight: round2(clamp(Number(rawVal.weight) || 0, SKILL_WEIGHT_CAP.min, SKILL_WEIGHT_CAP.max)),
      exposures: Math.max(0, Math.round(Number(rawVal.exposures) || 0)),
      saves: Math.max(0, Math.round(Number(rawVal.saves) || 0)),
      rejects: Math.max(0, Math.round(Number(rawVal.rejects) || 0)),
      blocks: Math.max(0, Math.round(Number(rawVal.blocks) || 0)),
    };
  }

  const promotedTemplates = [];
  for (const t of Array.isArray(src.promotedTemplates) ? src.promotedTemplates : []) {
    if (!t || typeof t !== 'object') continue;
    const pattern = String(t.pattern || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
    if (!pattern) continue;
    if (promotedTemplates.some((x) => x.templateId === (t.templateId || `tpl_${pattern}`))) continue;
    promotedTemplates.push({
      templateId: String(t.templateId || `tpl_${pattern}`).slice(0, 64),
      pattern,
      label: String(t.label || MAKER_PATTERN_LABELS[pattern] || pattern).slice(0, 80),
      family: t.family ? String(t.family).slice(0, 30) : null,
      saves: Math.max(0, Math.round(Number(t.saves) || 0)),
      weight: round2(clamp(Number(t.weight) || 0, SKILL_WEIGHT_CAP.min, SKILL_WEIGHT_CAP.max)),
      level: Math.max(1, Math.round(Number(t.level) || 1)),
      promotedAt: t.promotedAt || null,
      updatedAt: t.updatedAt || null,
    });
  }

  const blockedSet = new Set(HARD_SAFETY_PATTERNS);
  for (const p of Array.isArray(src.blockedPatterns) ? src.blockedPatterns : []) {
    const key = String(p || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
    if (key) blockedSet.add(key);
  }

  const recentEvents = (Array.isArray(src.recentEvents) ? src.recentEvents : [])
    .filter((e) => e && typeof e === 'object')
    .slice(0, 12)
    .map((e) => ({ ...e }));

  return {
    version: 1,
    level,
    xp,
    xpToNext: xpToNextFor(xp),
    runs: Math.max(0, Math.round(Number(src.runs) || 0)),
    generations: Math.max(0, Math.round(Number(src.generations) || 0)),
    saves: Math.max(0, Math.round(Number(src.saves) || 0)),
    rejects: Math.max(0, Math.round(Number(src.rejects) || 0)),
    patterns,
    promotedTemplates: promotedTemplates.slice(0, 20),
    blockedPatterns: [...blockedSet],
    recentEvents,
    updatedAt: src.updatedAt || null,
  };
}

export function isHardBlockedPattern(pattern) {
  return HARD_SAFETY_PATTERNS.includes(String(pattern || '').toLowerCase());
}

/** 하드 안전 차단 또는 학습 차단(soft mute) 여부 */
export function isPatternBlocked(pattern, skillState) {
  const key = String(pattern || '').toLowerCase();
  if (!key) return false;
  if (isHardBlockedPattern(key)) return true;
  const st = skillState && typeof skillState === 'object' ? skillState : null;
  const blocked = st && Array.isArray(st.blockedPatterns) ? st.blockedPatterns : [];
  return blocked.includes(key);
}

function ensurePattern(state, key) {
  if (!state.patterns[key]) state.patterns[key] = emptyPatternEntry();
  return state.patterns[key];
}

function applyWeight(state, patterns, delta) {
  for (const key of patterns) {
    const entry = ensurePattern(state, key);
    entry.weight = round2(clamp(entry.weight + delta, SKILL_WEIGHT_CAP.min, SKILL_WEIGHT_CAP.max));
  }
}

function recordRecent(state, event) {
  state.recentEvents = [event, ...state.recentEvents].slice(0, 12);
}

function promotePattern(state, pattern, info, now) {
  const entry = ensurePattern(state, pattern);
  const templateId = `tpl_${pattern}`;
  const existing = state.promotedTemplates.find((t) => t.templateId === templateId);
  const record = {
    templateId,
    pattern,
    label: MAKER_PATTERN_LABELS[pattern] || pattern,
    family: info.family || (existing && existing.family) || null,
    saves: entry.saves,
    weight: entry.weight,
    level: state.level,
    promotedAt: (existing && existing.promotedAt) || now,
    updatedAt: now,
  };
  if (existing) Object.assign(existing, record);
  else state.promotedTemplates.unshift(record);
  state.promotedTemplates = state.promotedTemplates.slice(0, 20);
  recordRecent(state, { type: 'promote', at: now, pattern, templateId, level: state.level });
}

/**
 * 스킬 상태 전이(순수 함수).
 * event:
 *   type: 'generate' | 'validate' | 'save' | 'reject' | 'block' | 'unblock'
 *   patterns: string[]   (generate=이번 토너먼트에 노출된 패턴들 / validate·save·reject=대상 패턴)
 *   family, candidateKind, candidateId, score, eventId(중복 방지), now(ISO)
 */
export function evolveSkillState(prevState, event = {}, opts = {}) {
  const state = normalizeSkillState(prevState);
  const type = String(event?.type || '').trim().toLowerCase();
  const now = String(event?.now || opts.now || new Date().toISOString());
  const patterns = sanitizePatternList(event?.patterns);
  const eventId = event?.eventId ? String(event.eventId) : null;
  if (eventId && eventId.length > 64) return state; // 길이 초과 ID 는 잘라서 충돌시키지 않고 무시한다.

  // 같은 eventId 가 최근 이력에 있으면 중복 반영하지 않는다(피드백 재전송 방어).
  if (eventId && state.recentEvents.some((e) => e && e.eventId === eventId)) {
    return state;
  }

  const prevLevel = state.level;
  let xpGained = 0;

  if (type === 'generate') {
    state.runs += 1;
    state.generations += 1;
    xpGained = 1;
    state.xp += xpGained;
    for (const key of patterns) ensurePattern(state, key).exposures += 1;
  } else if (type === 'validate') {
    // 엔진 자동 선택은 노출 집계만 하고 가중치를 올리지 않는다(자기강화 편향 차단).
    xpGained = 2;
    state.xp += xpGained;
    if (event?.passed === false) {
      applyWeight(state, patterns, SKILL_FAIL_DELTA);
      for (const key of patterns) ensurePattern(state, key).blocks += 1;
    } else {
      for (const key of patterns) ensurePattern(state, key).exposures += 1;
    }
  } else if (type === 'save') {
    // 사용자의 명시적 [보관함에 저장]만 선호 가중치를 올린다.
    state.saves += 1;
    xpGained = 10;
    state.xp += xpGained;
    for (const key of patterns) {
      const entry = ensurePattern(state, key);
      entry.saves += 1;
      entry.weight = round2(clamp(entry.weight + SKILL_SAVE_DELTA, SKILL_WEIGHT_CAP.min, SKILL_WEIGHT_CAP.max));
      if (!isHardBlockedPattern(key)) {
        state.blockedPatterns = state.blockedPatterns.filter((p) => p !== key); // 저장으로 학습 차단 해제
      }
    }
  } else if (type === 'reject') {
    state.rejects += 1;
    for (const key of patterns) {
      const entry = ensurePattern(state, key);
      entry.rejects += 1;
      entry.weight = round2(clamp(entry.weight + SKILL_REJECT_DELTA, SKILL_WEIGHT_CAP.min, SKILL_WEIGHT_CAP.max));
      if (!isHardBlockedPattern(key) && entry.rejects >= SKILL_REPEAT_REJECT_THRESHOLD && entry.saves === 0) {
        if (!state.blockedPatterns.includes(key)) {
          state.blockedPatterns.push(key);
          recordRecent(state, { type: 'soft_mute', at: now, pattern: key, reason: 'repeated_reject' });
        }
      }
    }
  } else if (type === 'block') {
    for (const key of patterns) {
      const entry = ensurePattern(state, key);
      entry.blocks += 1;
      entry.weight = round2(clamp(entry.weight + SKILL_BLOCK_DELTA, SKILL_WEIGHT_CAP.min, SKILL_WEIGHT_CAP.max));
      if (!isHardBlockedPattern(key) && !state.blockedPatterns.includes(key) && entry.saves === 0) {
        state.blockedPatterns.push(key);
      }
    }
  } else if (type === 'unblock') {
    state.blockedPatterns = state.blockedPatterns.filter((p) => isHardBlockedPattern(p) || !patterns.includes(p));
  } else {
    return state; // 알 수 없는 이벤트 — 변경 없음
  }

  // 레벨 상승
  const nextLevel = levelForXp(state.xp);
  let leveledUp = false;
  if (nextLevel > prevLevel) {
    state.level = nextLevel;
    leveledUp = true;
    recordRecent(state, { type: 'level_up', at: now, from: prevLevel, to: nextLevel, xp: state.xp });
  }
  state.xpToNext = xpToNextFor(state.xp);

  // 승자 패턴 승격 — '저장' 이벤트에서만, 충분한 저장 근거(저장 3회 이상·가중치 0.45 이상·저장 > 기각)가 있을 때만.
  // (레벨업만으로는 승격하지 않는다 — 자동 생성 반복이 템플릿 승격을 유발하는 우회 차단)
  if (type === 'save') {
    for (const key of patterns) {
      if (isHardBlockedPattern(key)) continue;
      const entry = ensurePattern(state, key);
      const enoughEvidence = entry.saves >= SKILL_PROMOTE_MIN_SAVES && entry.weight >= SKILL_PROMOTE_MIN_WEIGHT && entry.saves > entry.rejects;
      if (enoughEvidence) {
        const already = state.promotedTemplates.find((t) => t.templateId === `tpl_${key}`);
        const sameEvidence = already && already.saves === entry.saves && already.weight === entry.weight && already.level === state.level;
        if (!sameEvidence) promotePattern(state, key, { family: event?.family || null }, now);
      }
    }
  }

  recordRecent(state, {
    type, at: now, patterns: patterns.slice(0, 8), eventId,
    candidateKind: event?.candidateKind ? String(event.candidateKind).slice(0, 30) : null,
    candidateId: event?.candidateId ? String(event.candidateId).slice(0, 48) : null,
    score: Number.isFinite(Number(event?.score)) ? Math.round(Number(event.score)) : null,
    xpGained,
  });
  state.updatedAt = now;

  return state;
}

/** 피드백 응답용 가중치 변화량 계산 */
export function diffSkillWeights(before, after, patterns = []) {
  const a = normalizeSkillState(before);
  const b = normalizeSkillState(after);
  const out = [];
  for (const key of patterns) {
    const prev = a.patterns[key] ? a.patterns[key].weight : 0;
    const next = b.patterns[key] ? b.patterns[key].weight : 0;
    if (Math.abs(next - prev) > 1e-9) out.push({ pattern: key, label: MAKER_PATTERN_LABELS[key] || key, from: prev, to: next, delta: round2(next - prev) });
  }
  return out;
}

/** GET /api/maker/skill-state · 응답 UI 공용 요약 */
export function summarizeSkillState(state) {
  const s = normalizeSkillState(state);
  const topPatterns = Object.entries(s.patterns)
    .filter(([, v]) => v.weight > 0 || v.saves > 0)
    .sort((x, y) => (y[1].weight - x[1].weight) || (y[1].saves - x[1].saves) || x[0].localeCompare(y[0]))
    .slice(0, 3)
    .map(([key, v]) => ({ key, label: MAKER_PATTERN_LABELS[key] || key, weight: v.weight, saves: v.saves, rejects: v.rejects, exposures: v.exposures }));
  const blockedPatterns = [...new Set([...HARD_SAFETY_PATTERNS, ...s.blockedPatterns])];
  const totalExposures = Object.values(s.patterns).reduce((n, v) => n + v.exposures, 0);
  return {
    level: s.level,
    xp: s.xp,
    xpToNext: s.xpToNext,
    runs: s.runs,
    generations: s.generations,
    saves: s.saves,
    rejects: s.rejects,
    totalExposures,
    topPatterns,
    promotedTemplates: s.promotedTemplates,
    blockedPatterns,
    blockedPatternDetails: blockedPatterns.map((key) => ({ key, label: MAKER_PATTERN_LABELS[key] || key, hard: HARD_SAFETY_PATTERNS.includes(key) })),
    patterns: s.patterns,
    recentEvents: s.recentEvents.slice(0, 6),
    updatedAt: s.updatedAt,
    note: '학습 가중치는 매매 승률이 아니라 사용자의 [저장] 선호만 반영합니다(자동 선택은 가중치를 올리지 않음).',
  };
}

export const MAKER_EVOLVE_INTERNALS = { sanitizePatternList, emptyPatternEntry };
