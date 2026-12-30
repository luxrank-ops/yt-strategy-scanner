// ============================================================================
// src/paper-candle-arena.js — [v22.20] 페이퍼 캔들 Arena 장후 진단·사전등록 가설 생성기 (A안)
// ----------------------------------------------------------------------------
// 설계서: handoffs/🧠-arena-api-페이퍼캔들-고도화-설계/DESIGN.md (A안)
//
// 성격: **제안 전용(proposal only)** — 장 마감 후(15:40 KST) 하루 1회만 호출한다.
//   · 그날 가상 청산 거래 ≥1건일 때만 호출(0건이면 Arena 호출 0회).
//   · Arena 에 보내는 것은 결정론 집계 다이제스트(≤3k tokens)뿐 — 1분봉 원문·신호 원문·
//     계좌번호·API 키·잔고·개인정보 전송 0. 종목코드와 집계 수치만.
//   · Arena 응답은 화이트리스트·범위·안전 패턴으로 결정론 검증(범위 밖은 clamp 없이 거부).
//   · 결과는 `paper_candle:arena:*` KV 에 "제안"으로만 저장한다. 실주문·strategyId·ADOPT
//     자동 반영 0, 코드 자동 패치 0, trade-engine.js import 0, liveOrderCalls 0.
//   · 비용 가드: `arena.costUsd` 를 월 단위로 KV 누적, 월 상한 $2.00 초과 시 자동 스킵.
//     402(크레딧 소진)는 재시도하지 않고 플래그 후 즉시 중단. 타임아웃 20초, 실패 시 엔진 무영향.
// ============================================================================

import { fetchArenaSafe } from './arena-provider.js';
import { HARD_SAFETY_PATTERNS } from './maker-evolve.js';
import {
  PAPER_CANDLE_CONFIG,
  loadDayLedger,
  computeStats,
  kstDateKey,
  kstDayOfWeek,
  kstHhmm,
} from './candle-engine.js';

const C = PAPER_CANDLE_CONFIG;

function round2(n) { return Math.round(Number(n) * 100) / 100; }
function round4(n) { return Math.round(Number(n) * 10000) / 10000; }
function isPlainObj(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function hasOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

// ────────────────────────────────────────────────────────────────────────────
// 공개 상수
// ────────────────────────────────────────────────────────────────────────────
export const ARENA_DIGEST_SCHEMA = 'pc.digest.v1';
export const ARENA_HYPOTHESES_SCHEMA = 'pc.hypotheses.v1';
export const ARENA_PROPOSAL_SCHEMA = 'pc.proposal.v1';

export const ARENA_MONTHLY_CAP_USD = 2.00;
export const ARENA_MODEL_DAILY = 'gemini-3.8-flash';
export const ARENA_MODEL_FRIDAY = 'claude-opus-5-6';
export const ARENA_MAX_OUTPUT_TOKENS = 1500;
export const ARENA_TIMEOUT_MS = 20000;
export const ARENA_MAX_HYPOTHESES = 3;
export const ARENA_MAX_VARIANTS = 5;
export const ARENA_DIGEST_MAX_CHARS = 12000; // ≈ 3k tokens (4 chars/token 보수 추정)
export const ARENA_DIGEST_MAX_TRADES = 15;
export const ARENA_ROUNDS_MAX = 60;
export const ARENA_PRIOR_ROUNDS_MAX = 5;

/** 이 모듈이 쓰는 KV 키 전부 — `paper_candle:arena:*` 네임스페이스 전용 */
export const ARENA_KV = Object.freeze({
  DIGEST_PREFIX: 'paper_candle:arena:digest:',
  PROPOSAL_PREFIX: 'paper_candle:arena:proposal:',
  ROUNDS: 'paper_candle:arena:rounds',
  USAGE: 'paper_candle:arena:usage',
});

/** Arena 가 제안할 수 있는 파라미터 키 화이트리스트 + 허용 범위(범위 밖은 clamp 없이 거부) */
export const ARENA_HYPOTHESIS_PARAM_RANGES = Object.freeze({
  F1_MAX_CHANGE_PCT: Object.freeze([1.0, 29.9]),
  F2_MAX_DAILY_MA20_GAP_PCT: Object.freeze([1.0, 50.0]),
  F4_MAX_SPREAD_PCT: Object.freeze([0.05, 1.0]),
  F6_ENTRY_START_MIN: Object.freeze([540, 660]),
  F6_ENTRY_END_MIN: Object.freeze([780, 900]),
  F8_M5_MIN_BUCKETS: Object.freeze([5, 20]),
  F9_COOLDOWN_MINUTES: Object.freeze([1, 60]),
  F9_MAX_ENTRIES_PER_SYMBOL: Object.freeze([1, 5]),
  HARD_STOP_PCT: Object.freeze([1.0, 5.0]),
});

export const ARENA_HYPOTHESIS_CHANGE_TYPES = Object.freeze(['filter_param', 'pattern_rule', 'exit_rule', 'data_window']);

/** 안전 차단 토큰 — 가설 텍스트/키에 나타나면 거부(maker-evolve HARD_SAFETY_PATTERNS + 실주문·자동반영·패치) */
export const ARENA_FORBIDDEN_TEXT_TOKENS = Object.freeze([
  ...HARD_SAFETY_PATTERNS,
  'live_order', 'live_orders', 'auto_adopt', 'code_patch',
]);

const HYP_KEYS = new Set([
  'id', 'title', 'changeType', 'targets', 'params', 'preRegisteredVariants',
  'costPreExpectancyTarget', 'killCriteria', 'rationale',
]);
const TOP_KEYS = new Set(['schema', 'date', 'noChange', 'diagnosis', 'hypotheses']);
const SEVERITIES = new Set(['low', 'medium', 'high']);

const FALLBACK_CALL_COST_USD = Object.freeze({
  [ARENA_MODEL_DAILY]: 0.02,
  [ARENA_MODEL_FRIDAY]: 0.12,
});
const FALLBACK_DEFAULT_COST_USD = 0.05;

// ────────────────────────────────────────────────────────────────────────────
// KV helpers — `paper_candle:arena:*` 전용(읽기는 loadDayLedger·trades index 만)
// ────────────────────────────────────────────────────────────────────────────
function hasKv(env) {
  return Boolean(env && env.LEARNING_KV && typeof env.LEARNING_KV.get === 'function' && typeof env.LEARNING_KV.put === 'function');
}

async function arenaKvGet(env, key, fallback = null) {
  if (!hasKv(env)) return fallback;
  try {
    const raw = await env.LEARNING_KV.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

async function arenaKvPut(env, key, value) {
  if (!hasKv(env)) return false;
  try {
    await env.LEARNING_KV.put(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// JSON 느슨한 파서 (index.js parseJsonLoose 와 동일 규약 — 코드블록/앞뒤 잡문 허용)
// ────────────────────────────────────────────────────────────────────────────
export function parseJsonLoose(text) {
  let t = String(text == null ? '' : text).trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch { /* continue */ }
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(t.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// 1) 결정론 집계 다이제스트 (읽기 전용)
// ────────────────────────────────────────────────────────────────────────────
function currentParams() {
  return {
    F1_MAX_CHANGE_PCT: C.MAX_CHANGE_PCT,
    F2_MAX_DAILY_MA20_GAP_PCT: C.MAX_DAILY_MA20_GAP_PCT,
    F4_MAX_SPREAD_PCT: C.MAX_SPREAD_PCT,
    F6_ENTRY_START_MIN: C.ENTRY_START_MINUTE,
    F6_ENTRY_END_MIN: C.ENTRY_END_MINUTE,
    F8_M5_MIN_BUCKETS: 20, // computeMtf() 가 완성 5분봉 20개를 요구(코드 상수)
    F9_COOLDOWN_MINUTES: C.COOLDOWN_MINUTES,
    F9_MAX_ENTRIES_PER_SYMBOL: C.MAX_ENTRIES_PER_SYMBOL,
    HARD_STOP_PCT: C.HARD_STOP_PCT,
  };
}

function grossReturnPctOf(t) {
  const buy = Number(t.buyAmountKrw);
  const gross = Number(t.grossPnlKrw);
  if (Number.isFinite(buy) && buy > 0 && Number.isFinite(gross)) return round2((gross / buy) * 100);
  return null;
}

function signalKstOf(t) {
  if (typeof t.entryAtKst === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t.entryAtKst)) return t.entryAtKst.slice(11, 16);
  const ms = Number(t.entryAtMs);
  return Number.isFinite(ms) ? kstHhmm(ms) : null;
}

function aggregateSignals(ledger) {
  const signals = Array.isArray(ledger?.signals) ? ledger.signals : [];
  const holdReasons = {};
  const patternCounts = {};
  const entryByHourKst = {};
  let buys = 0;
  for (const s of signals) {
    if (!isPlainObj(s)) continue;
    if (s.action === 'HOLD') {
      const r = String(s.reason || 'unknown').slice(0, 40);
      holdReasons[r] = (holdReasons[r] || 0) + 1;
    } else if (s.action === 'BUY') {
      buys += 1;
      const p = String(s.pattern || 'UNKNOWN').slice(0, 16);
      patternCounts[p] = (patternCounts[p] || 0) + 1;
      const barT = Number(s.barT);
      const at = Number(s.at);
      const ms = Number.isFinite(barT) ? barT : (Number.isFinite(at) ? at : null);
      if (ms != null) {
        const hh = kstHhmm(ms).slice(0, 2);
        entryByHourKst[hh] = (entryByHourKst[hh] || 0) + 1;
      }
    }
  }
  const topHold = Object.fromEntries(Object.entries(holdReasons).sort((a, b) => b[1] - a[1]).slice(0, 12));
  return { signalsTotal: signals.length, buys, holdReasons: topHold, patternCounts, entryByHourKst };
}

function compactTrade(t) {
  const mfe = Number(t.mfePct);
  const mae = Number(t.maePct);
  const hold = Number(t.holdMinutes);
  const net = Number(t.netReturnPct);
  return {
    date: t.date || null,
    code: String(t.code || '').slice(0, 12),
    pattern: String(t.pattern || 'UNKNOWN').slice(0, 8),
    exitReason: String(t.exitReason || 'UNKNOWN').slice(0, 12),
    holdMinutes: Number.isFinite(hold) ? hold : null,
    mfePct: Number.isFinite(mfe) ? mfe : null,
    maePct: Number.isFinite(mae) ? mae : null,
    grossReturnPct: grossReturnPctOf(t),
    netReturnPct: Number.isFinite(net) ? net : null,
    signalKst: signalKstOf(t),
  };
}

function compactStats(stats) {
  return {
    trades: stats.trades,
    wins: stats.wins,
    losses: stats.losses,
    winRatePct: stats.winRatePct,
    profitFactor: stats.profitFactor,
    profitFactorInfinite: stats.profitFactorInfinite === true,
    expectancyPct: stats.expectancyPct,
    maxDrawdownKrw: stats.maxDrawdownKrw,
    avgHoldMinutes: stats.avgHoldMinutes,
    stress: { pfSlip2: stats.stress?.pfSlip2 ?? null, pfAll2: stats.stress?.pfAll2 ?? null, pass: stats.stress?.pass === true },
    byExitReason: stats.byExitReason || {},
    byPattern: stats.byPattern || {},
    entryDays: stats.entryDays,
  };
}

/**
 * 그날의 가상 원장·거래 인덱스만 읽어 Arena 입력용 집계 다이제스트(≤3k tokens)를 만든다.
 * - 계좌번호·API 키·잔고·개인정보 없음. 종목코드·집계 수치만.
 * - 그날 청산 거래가 0건이면 호출 스킵 신호({ skipped:true })를 돌려준다(Arena 호출 0회).
 * 반환: { skipped:true, reason, date, tradeCount } | { skipped:false, date, digest, tradeCount, tradesIncluded, chars, estTokens }
 */
export async function buildPaperDigest(env, dayKey) {
  const date = String(dayKey || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { skipped: true, reason: 'invalid_date', date };

  const ledger = await loadDayLedger(env, date);
  const indexRaw = await arenaKvGet(env, C.KEY_TRADES_INDEX, []);
  const indexTrades = Array.isArray(indexRaw) ? indexRaw : [];

  const byId = new Map();
  const addTrade = (t, impliedDate) => {
    if (!isPlainObj(t)) return;
    const d = t.date || impliedDate;
    if (d !== date) return;
    const key = String(t.id || `${t.code}|${t.entryAtMs}|${t.exitAtMs}`);
    if (!byId.has(key)) byId.set(key, { ...t, date });
  };
  for (const t of Array.isArray(ledger?.trades) ? ledger.trades : []) addTrade(t, date);
  for (const t of indexTrades) addTrade(t, null);

  const dayTrades = [...byId.values()].sort((a, b) => (Number(a.exitAtMs) || 0) - (Number(b.exitAtMs) || 0));
  if (!dayTrades.length) return { skipped: true, reason: 'no_closed_trades', date, tradeCount: 0 };

  const stats = compactStats(computeStats(dayTrades));

  // 이전 회차 제안 이력(최근 5회, 오늘 이전) — 같은 가설 재탕 방지용
  const roundsRaw = await arenaKvGet(env, ARENA_KV.ROUNDS, []);
  const priorRounds = (Array.isArray(roundsRaw) ? roundsRaw : [])
    .filter((r) => isPlainObj(r) && typeof r.date === 'string' && r.date < date)
    .slice(-ARENA_PRIOR_ROUNDS_MAX)
    .map((r) => ({
      date: r.date,
      status: r.status || null,
      hypotheses: Array.isArray(r.hypothesisTitles) ? r.hypothesisTitles.slice(0, ARENA_MAX_HYPOTHESES) : [],
      outcome: r.outcome || 'not_tested',
    }));

  const digest = {
    schema: ARENA_DIGEST_SCHEMA,
    date,
    roundTripCostPct: round2(2 * C.SLIPPAGE_PCT + 2 * C.FEE_PCT + C.SELL_TAX_PCT),
    config: {
      slippage: C.SLIPPAGE_PCT,
      fee: C.FEE_PCT,
      tax: C.SELL_TAX_PCT,
      hardStopPct: C.HARD_STOP_PCT,
      maxChangePct: C.MAX_CHANGE_PCT,
      maxSpreadPct: C.MAX_SPREAD_PCT,
      entryWindow: '09:05-15:00',
      params: currentParams(),
      gate: { trades: C.GATE_TRADES, entryDays: C.GATE_ENTRY_DAYS, minPF: C.GATE_MIN_PF },
    },
    structuralFacts: [
      'F8(mtf) requires 20 complete 5m buckets -> earliest F8 pass ~10:40 KST; 09:05-10:39 entries structurally 0',
      'selectConfirmedBars() uses today-only bars -> gap/prior trend only via F2 daily SMA20 gap',
    ],
    trades: dayTrades.slice(-ARENA_DIGEST_MAX_TRADES).map(compactTrade),
    tradesTotal: dayTrades.length,
    signalStats: aggregateSignals(ledger),
    stats,
    priorRounds,
    constraints: {
      preRegisteredMax: ARENA_MAX_VARIANTS,
      maxHypotheses: ARENA_MAX_HYPOTHESES,
      forbidden: ['live_orders', 'auto_adopt', 'code_patch'],
      proposalOnly: true,
    },
  };
  if (dayTrades.length < 10) {
    digest.sampleNote = 'trades<10: 진단은 잠정, 파라미터 변경 제안 금지·가설만';
  }

  // 크기 상한(≤ ARENA_DIGEST_MAX_CHARS) — 오래된 거래부터 결정론적으로 덜어낸다
  let chars = JSON.stringify(digest).length;
  let omitted = 0;
  while (chars > ARENA_DIGEST_MAX_CHARS && digest.trades.length > 1) {
    digest.trades.shift();
    omitted += 1;
    chars = JSON.stringify(digest).length;
  }
  if (chars > ARENA_DIGEST_MAX_CHARS && digest.priorRounds.length > 2) {
    digest.priorRounds = digest.priorRounds.slice(-2);
    chars = JSON.stringify(digest).length;
  }
  if (omitted > 0) digest.tradesOmitted = omitted;

  return {
    skipped: false,
    date,
    digest,
    tradeCount: dayTrades.length,
    tradesIncluded: digest.trades.length,
    chars,
    estTokens: Math.ceil(chars / 4),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 2) Arena 응답 결정론 검증 (화이트리스트 키 · 범위 거부 · 안전 패턴 차단)
// ────────────────────────────────────────────────────────────────────────────
function strOf(v, min, max) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length < min || s.length > max) return null;
  return s;
}

function containsForbidden(text) {
  const s = String(text || '').toLowerCase();
  return ARENA_FORBIDDEN_TEXT_TOKENS.some((tok) => s.includes(String(tok).toLowerCase()));
}

function validateParamSpec(key, v) {
  if (!isPlainObj(v)) return 'invalid_param_value';
  if (Object.keys(v).some((k) => k !== 'from' && k !== 'to')) return 'unknown_param_field';
  const range = ARENA_HYPOTHESIS_PARAM_RANGES[key];
  const from = v.from;
  const to = v.to;
  if (typeof from !== 'number' || !Number.isFinite(from) || typeof to !== 'number' || !Number.isFinite(to)) return 'invalid_param_type';
  if (from < range[0] || from > range[1]) return `out_of_range_from_${key}`;
  if (to < range[0] || to > range[1]) return `out_of_range_to_${key}`;
  if (to === from) return 'param_noop';
  return null;
}

function validateVariantOverride(key, n) {
  if (!hasOwn(ARENA_HYPOTHESIS_PARAM_RANGES, key)) return 'unknown_param';
  if (typeof n !== 'number' || !Number.isFinite(n)) return 'invalid_variant_value';
  const [lo, hi] = ARENA_HYPOTHESIS_PARAM_RANGES[key];
  if (n < lo || n > hi) return `out_of_range_${key}`;
  return null;
}

/**
 * Arena 응답(pc.hypotheses.v1)을 결정론 검증한다.
 * - 잘못된 JSON · 미등록 키 · 범위 밖 수치(clamp 없이 거부) · 안전 패턴 → 전체 거부(ok:false).
 * - 가설 ≤3개 · 변형 합계 ≤5개 상한.
 * 반환: { ok:true, value:{schema,date,noChange,diagnosis,hypotheses}, rejected:[] }
 *     | { ok:false, value:null, rejected:[{index,reason}] }
 */
export function validateArenaHypotheses(raw, opts = {}) {
  const rejected = [];
  const reject = (reason, index = -1) => rejected.push({ index, reason });
  const fail = () => ({ ok: false, value: null, rejected });

  const obj = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  if (!isPlainObj(obj)) { reject('invalid_json'); return fail(); }
  if (obj.schema !== ARENA_HYPOTHESES_SCHEMA) { reject('invalid_schema'); return fail(); }
  if (typeof obj.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(obj.date)) { reject('invalid_date'); return fail(); }
  if (opts.expectedDate && obj.date !== opts.expectedDate) { reject('date_mismatch'); return fail(); }
  if (typeof obj.noChange !== 'boolean') { reject('invalid_noChange'); return fail(); }
  const extraTop = Object.keys(obj).find((k) => !TOP_KEYS.has(k));
  if (extraTop) { reject(`unknown_key:${extraTop}`); return fail(); }

  const diagnosis = [];
  if (obj.diagnosis !== undefined) {
    if (!Array.isArray(obj.diagnosis) || obj.diagnosis.length > 5) { reject('invalid_diagnosis'); return fail(); }
    for (const d of obj.diagnosis) {
      if (!isPlainObj(d)) continue;
      const finding = strOf(d.finding, 1, 400);
      if (!finding) continue;
      const evidence = Array.isArray(d.evidence)
        ? d.evidence.filter((x) => typeof x === 'string').map((x) => x.trim().slice(0, 200)).filter(Boolean).slice(0, 5)
        : [];
      const severity = SEVERITIES.has(d.severity) ? d.severity : 'low';
      if (containsForbidden(JSON.stringify({ finding, evidence }))) { reject('forbidden_safety_pattern'); return fail(); }
      diagnosis.push({ finding, evidence, severity });
    }
  }

  if (!Array.isArray(obj.hypotheses)) { reject('invalid_hypotheses'); return fail(); }
  if (obj.hypotheses.length > ARENA_MAX_HYPOTHESES) { reject('too_many_hypotheses'); return fail(); }
  if (obj.noChange === false && obj.hypotheses.length === 0) { reject('no_hypotheses'); return fail(); }

  const hypotheses = [];
  let variantTotal = 0;
  for (let idx = 0; idx < obj.hypotheses.length; idx++) {
    const h = obj.hypotheses[idx];
    if (!isPlainObj(h)) { reject('not_object', idx); break; }
    const extra = Object.keys(h).find((k) => !HYP_KEYS.has(k));
    if (extra) { reject(`unknown_key:${extra}`, idx); break; }

    const id = typeof h.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(h.id) ? h.id : null;
    if (!id) { reject('invalid_id', idx); break; }
    const title = strOf(h.title, 3, 200);
    if (!title) { reject('invalid_title', idx); break; }
    const changeType = ARENA_HYPOTHESIS_CHANGE_TYPES.includes(h.changeType) ? h.changeType : null;
    if (!changeType) { reject('invalid_changeType', idx); break; }

    if (!Array.isArray(h.targets) || h.targets.length < 1 || h.targets.length > 5) { reject('invalid_targets', idx); break; }
    const targets = [];
    let badTarget = false;
    for (const t of h.targets) {
      if (typeof t !== 'string' || !/^[A-Z][A-Z0-9_]{0,19}$/.test(t)) { badTarget = true; break; }
      if (!targets.includes(t)) targets.push(t);
    }
    if (badTarget) { reject('invalid_targets', idx); break; }

    if (!isPlainObj(h.params)) { reject('invalid_params', idx); break; }
    const params = {};
    let paramErr = null;
    for (const [k, v] of Object.entries(h.params)) {
      if (!hasOwn(ARENA_HYPOTHESIS_PARAM_RANGES, k)) { paramErr = `unknown_param:${k}`; break; }
      const err = validateParamSpec(k, v);
      if (err) { paramErr = err; break; }
      params[k] = { from: v.from, to: v.to };
    }
    if (paramErr) { reject(paramErr, idx); break; }

    const rawVariants = h.preRegisteredVariants === undefined ? [] : h.preRegisteredVariants;
    if (!Array.isArray(rawVariants)) { reject('invalid_variants', idx); break; }
    if (rawVariants.length > ARENA_MAX_VARIANTS) { reject('too_many_variants', idx); break; }
    const variants = [];
    let varErr = null;
    for (const v of rawVariants) {
      if (!isPlainObj(v)) { varErr = 'invalid_variant'; break; }
      const vExtra = Object.keys(v).find((k) => k !== 'id' && k !== 'overrides');
      if (vExtra) { varErr = `unknown_key:${vExtra}`; break; }
      const vid = typeof v.id === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(v.id) ? v.id : null;
      if (!vid) { varErr = 'invalid_variant_id'; break; }
      if (!isPlainObj(v.overrides)) { varErr = 'invalid_variant_overrides'; break; }
      const ov = {};
      for (const [k, n] of Object.entries(v.overrides)) {
        const err = validateVariantOverride(k, n);
        if (err) { varErr = err.startsWith('unknown_param') ? `unknown_param:${k}` : err; break; }
        ov[k] = n;
      }
      if (varErr) break;
      variants.push({ id: vid, overrides: ov });
    }
    if (varErr) { reject(varErr, idx); break; }
    variantTotal += variants.length;
    if (variantTotal > ARENA_MAX_VARIANTS) { reject('too_many_variants', idx); break; }

    const costPreExpectancyTarget = strOf(h.costPreExpectancyTarget, 1, 200);
    if (!costPreExpectancyTarget) { reject('invalid_costPreExpectancyTarget', idx); break; }
    const killCriteria = strOf(h.killCriteria, 1, 300);
    if (!killCriteria) { reject('invalid_killCriteria', idx); break; }
    const rationale = strOf(h.rationale, 1, 600);
    if (!rationale) { reject('invalid_rationale', idx); break; }

    const hyp = { id, title, changeType, targets, params, preRegisteredVariants: variants, costPreExpectancyTarget, killCriteria, rationale };
    if (containsForbidden(JSON.stringify(hyp))) { reject('forbidden_safety_pattern', idx); break; }
    hypotheses.push(hyp);
  }
  if (rejected.length) return fail();

  return {
    ok: true,
    value: { schema: ARENA_HYPOTHESES_SCHEMA, date: obj.date, noChange: obj.noChange, diagnosis, hypotheses },
    rejected: [],
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 3) 일일 실행기 (15:40 KST 크론 · 1일 1회 · 제안 전용)
// ────────────────────────────────────────────────────────────────────────────
export function pickArenaModel(env, dayOfWeek) {
  const e = env || {};
  const daily = String(e.PAPER_CANDLE_ARENA_MODEL || '').trim().slice(0, 80) || ARENA_MODEL_DAILY;
  const friday = String(e.PAPER_CANDLE_ARENA_MODEL_FRIDAY || '').trim().slice(0, 80) || ARENA_MODEL_FRIDAY;
  return dayOfWeek === 5 ? friday : daily;
}

function freshUsage(month) {
  return { month, costUsd: 0, calls: 0, creditsExhausted: false, creditsExhaustedAtMs: null, lastCallAtMs: null, updatedAt: null };
}

function normalizeUsage(raw, month) {
  if (!isPlainObj(raw) || raw.month !== month) return freshUsage(month);
  const cost = Number(raw.costUsd);
  const calls = Number(raw.calls);
  return {
    month,
    costUsd: Number.isFinite(cost) && cost > 0 ? round4(cost) : 0,
    calls: Number.isFinite(calls) && calls > 0 ? Math.floor(calls) : 0,
    creditsExhausted: raw.creditsExhausted === true,
    creditsExhaustedAtMs: Number.isFinite(Number(raw.creditsExhaustedAtMs)) ? Number(raw.creditsExhaustedAtMs) : null,
    lastCallAtMs: Number.isFinite(Number(raw.lastCallAtMs)) ? Number(raw.lastCallAtMs) : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

function callCostUsd(data, model) {
  const c = data?.arena?.costUsd;
  // null/문자열을 Number(null)===0 으로 삼키지 않는다 — 비용 필드가 없으면 보수적 추정치로 누적
  if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return round4(c);
  return FALLBACK_CALL_COST_USD[model] ?? FALLBACK_DEFAULT_COST_USD;
}

async function loadRounds(env) {
  const raw = await arenaKvGet(env, ARENA_KV.ROUNDS, []);
  return Array.isArray(raw) ? raw.filter((r) => isPlainObj(r)) : [];
}

const SYSTEM_PROMPT = [
  '너는 국내주식 페이퍼(가상) 캔들 단타 엔진의 장후 진단·가설 생성기다.',
  '역할: (1) 왜 진입 신호의 MFE 가 왕복 비용(roundTripCostPct)을 못 넘었는지 구조 진단, (2) 다음 회차 오프라인 백테스트용 사전등록 가설 ≤3개(가설 전체 변형 합계 ≤5조합).',
  '금지: 실주문·자동 반영·코드 패치 제안. 너는 제안자일 뿐 엔진을 바꾸지 않는다. 계좌·잔고·키는 다이제스트에 없다.',
  '계산하지 말고 다이제스트의 집계 수치만 인용하라. evidence 에는 다이제스트의 실제 키·수치를 적어라.',
  'sampleNote 가 있으면(trades<10) 진단은 잠정이며 파라미터 변경 제안은 금지하고 가설만 세워라. 바꿀 게 없으면 noChange:true, hypotheses:[].',
  '출력은 오직 JSON 하나: {"schema":"pc.hypotheses.v1","date":"YYYY-MM-DD","noChange":boolean,',
  ' "diagnosis":[{"finding":"...","evidence":["key=value"],"severity":"low|medium|high"}],',
  ' "hypotheses":[{"id":"H-YYYYMMDD-1","title":"...","changeType":"filter_param|pattern_rule|exit_rule|data_window","targets":["F8"],',
  '   "params":{"<허용 키>":{"from":현재값,"to":제안값}},"preRegisteredVariants":[{"id":"v1","overrides":{"<허용 키>":제안값}}],',
  '   "costPreExpectancyTarget":"...","killCriteria":"...","rationale":"..."}]}',
  `허용 params 키와 범위(범위 밖·미등록 키·from==to 는 서버가 거부): ${JSON.stringify(ARENA_HYPOTHESIS_PARAM_RANGES)}`,
  `안전 차단 토큰(포함 시 거부): ${ARENA_FORBIDDEN_TEXT_TOKENS.join(', ')}`,
].join('\n');

/**
 * 장후 1회 배치 실행기.
 * opts: { nowMs?, dayKey?, trigger?, ignoreCreditsFlag? }
 * 반환 요약: { ok, date, model, skipped? | status, costUsd?, spentUsd?, hypotheses?, ... }
 * 부작용: `paper_candle:arena:*` KV 기록만. 실주문·strategyId·ADOPT·코드 패치 0.
 */
export async function runPaperCandleArenaDaily(env, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.dayKey || '')) ? String(opts.dayKey) : kstDateKey(nowMs);
  const month = date.slice(0, 7);
  const base = { mode: 'proposal_only', liveOrderCalls: 0, date, trigger: opts.trigger || 'manual' };

  // (1) 다이제스트 — 그날 청산 거래 0건이면 호출 자체를 스킵
  const built = await buildPaperDigest(env, date);
  if (built.skipped) return { ok: true, ...base, skipped: built.reason };

  // (2) 비용 가드 — 월 상한 $2.00 · 402 플래그
  const usage = normalizeUsage(await arenaKvGet(env, ARENA_KV.USAGE, null), month);
  if (usage.creditsExhausted && opts.ignoreCreditsFlag !== true) {
    return { ok: true, ...base, skipped: 'arena_credits_exhausted', sinceMs: usage.creditsExhaustedAtMs };
  }
  if (usage.costUsd >= ARENA_MONTHLY_CAP_USD) {
    return { ok: true, ...base, skipped: 'monthly_cap', spentUsd: usage.costUsd, capUsd: ARENA_MONTHLY_CAP_USD };
  }

  const model = pickArenaModel(env, kstDayOfWeek(nowMs));
  await arenaKvPut(env, ARENA_KV.DIGEST_PREFIX + date, built.digest);

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(built.digest) }] }],
    generationConfig: { responseMimeType: 'application/json', maxOutputTokens: ARENA_MAX_OUTPUT_TOKENS, temperature: 0.2 },
  };
  const res = await fetchArenaSafe(env, model, body, ARENA_TIMEOUT_MS);
  const rounds = await loadRounds(env);

  // (3) 실패 — 402 는 재시도 없이 플래그 후 즉시 중단
  if (!res.ok) {
    if (res.status === 402) {
      usage.creditsExhausted = true;
      usage.creditsExhaustedAtMs = nowMs;
      usage.updatedAt = new Date(nowMs).toISOString();
      await arenaKvPut(env, ARENA_KV.USAGE, usage);
      rounds.push({ date, model, status: 'credits_exhausted', httpStatus: 402, costUsd: 0, hypothesisCount: 0, hypothesisTitles: [], outcome: 'not_tested', atMs: nowMs });
      await arenaKvPut(env, ARENA_KV.ROUNDS, rounds.slice(-ARENA_ROUNDS_MAX));
      await arenaKvPut(env, ARENA_KV.PROPOSAL_PREFIX + date, {
        schema: ARENA_PROPOSAL_SCHEMA, date, model, status: 'credits_exhausted',
        applied: false, autoAdopt: false, liveOrderCalls: 0, strategyId: null,
        proposal: null, rejected: [{ index: -1, reason: 'arena_402' }], costUsd: 0, savedAtMs: nowMs,
      });
      return { ok: false, ...base, stopped: 'arena_402', model, httpStatus: 402, httpStatusText: String(res.text || '').slice(0, 200), spentUsd: usage.costUsd };
    }
    rounds.push({ date, model, status: 'call_failed', httpStatus: res.status || null, costUsd: 0, hypothesisCount: 0, hypothesisTitles: [], outcome: 'not_tested', atMs: nowMs });
    await arenaKvPut(env, ARENA_KV.ROUNDS, rounds.slice(-ARENA_ROUNDS_MAX));
    return { ok: false, ...base, error: 'arena_call_failed', model, httpStatus: res.status || null, detail: String(res.text || '').slice(0, 200) };
  }

  // (4) 성공 — 비용 누적(arena.costUsd, 없으면 보수적 추정) 후 응답 검증
  let data = null;
  try { data = JSON.parse(res.text); } catch { data = null; }
  const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p?.text || '').join('') || '';
  const costUsd = callCostUsd(data, model);
  usage.costUsd = round4(usage.costUsd + costUsd);
  usage.calls += 1;
  usage.lastCallAtMs = nowMs;
  usage.updatedAt = new Date(nowMs).toISOString();
  await arenaKvPut(env, ARENA_KV.USAGE, usage);

  const validation = validateArenaHypotheses(text || res.text, { expectedDate: date });
  if (!validation.ok) {
    rounds.push({ date, model, status: 'rejected', httpStatus: res.status, costUsd, hypothesisCount: 0, hypothesisTitles: [], outcome: 'not_tested', atMs: nowMs });
    await arenaKvPut(env, ARENA_KV.ROUNDS, rounds.slice(-ARENA_ROUNDS_MAX));
    await arenaKvPut(env, ARENA_KV.PROPOSAL_PREFIX + date, {
      schema: ARENA_PROPOSAL_SCHEMA, date, model, status: 'rejected',
      applied: false, autoAdopt: false, liveOrderCalls: 0, strategyId: null,
      proposal: null, rejected: validation.rejected, costUsd, spentUsd: usage.costUsd, savedAtMs: nowMs,
    });
    return { ok: true, ...base, accepted: false, status: 'rejected', model, costUsd, spentUsd: usage.costUsd, rejected: validation.rejected };
  }

  const value = validation.value;
  const hypothesisTitles = value.hypotheses.map((h) => `${h.id}: ${h.title}`.slice(0, 120)).slice(0, ARENA_MAX_HYPOTHESES);
  await arenaKvPut(env, ARENA_KV.PROPOSAL_PREFIX + date, {
    schema: ARENA_PROPOSAL_SCHEMA, date, model, status: 'proposed',
    applied: false, autoAdopt: false, liveOrderCalls: 0, strategyId: null,
    proposal: value, costUsd, spentUsd: usage.costUsd, savedAtMs: nowMs,
  });
  rounds.push({
    date, model, status: 'proposed', httpStatus: res.status, costUsd,
    hypothesisCount: value.hypotheses.length, hypothesisTitles, noChange: value.noChange,
    outcome: 'not_tested', atMs: nowMs,
  });
  await arenaKvPut(env, ARENA_KV.ROUNDS, rounds.slice(-ARENA_ROUNDS_MAX));

  return {
    ok: true, ...base, accepted: true, status: 'proposed', model, costUsd, spentUsd: usage.costUsd,
    hypotheses: value.hypotheses.length, noChange: value.noChange,
  };
}
