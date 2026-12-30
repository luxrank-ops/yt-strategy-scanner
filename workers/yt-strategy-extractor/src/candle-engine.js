// ============================================================================
// src/candle-engine.js — 실시간 캔들 대응 단타 전략 v1.0 "페이퍼(가상) 캔들 엔진"
//   근거: work/daytrading-100k/candle-strategy-v1.md (2026-12-29 업무방 1 토의 초안)
//   성격: 가상 체결 원장 전용 — 실주문 코드 0줄, 실계좌·trade-engine 주문 경로와 100% 격리.
//   KV 네임스페이스: `paper_candle:*` 전용(LEARNING_KV). 실전 매매 원장 키와 절대 겹치지 않는다.
//
//   규칙 요약(확정 1분봉만 평가 — 진행 중 마지막 봉 제외):
//    · 진입 패턴 P1(VWAP·20선 재돌파) / P2(눌림 긴 밑꼬리 양봉) / P3(20봉 박스 돌파 유지) — 우선순위 P1>P3>P2
//    · 공통 필터 F1~F11 (등락률 < +8% · 09:05 <= t < 15:00 · 쿨다운 10분 · 종목당 2회/일 · 일 손실 -3,000원 중단 등)
//    · 청산 SB1(-3.0% 하드 손절, 최우선) → EX4(15:20 시간청산) → EX1(양봉 저가 이탈) → EX2(음봉 장악) → EX3(VWAP 이탈)
//    · 가상 체결: 신호봉 종가 기준 + 슬리피지 0.10%/측 + 수수료 0.015%×2 + 매도 세금 0.18%
//    · 5분봉 필터: 1분봉 5개 합성(09:00 앵커) — 완성된 5분봉만 사용(형성 중 5분봉 제외)
//    · 검증 게이트: 30건 또는 4주(먼저 도달) · 진입일 ≥ 10일 · PF ≥ 1.15 · DD ≥ -3,000원 · 비용 2배 스트레스 PF > 1.0
//
//   [v1.1.0 · M1+M2 리팩터링 2026-12-31 — 설계 work/daytrading-100k/arena/paper-candle-redesign-2026-12-31.md]
//    · M2: F2 일봉 SMA20 괴리율 — Yahoo range=1mo → range=3mo (연말 휴장 뒤 완료 20봉 부족 방지)
//    · M1: SMA20_5 에만 직전 거래일 완성 5분봉 웜업 추가(VWAP5 는 당일 봉만 · 기간 20·조건 불변)
//    · M1 은 신호 모집단 변경이므로 원장·거래·메타에 mtfWarmupVersion=1 을 기록하고
//      게이트는 mtfWarmupVersion=1 거래만 집계한다(v1.0.0 기록 2건과 합산 금지).
// ============================================================================

import { resolveKisCredentials } from './trade-engine.js';
import { checkPinEnabled } from './security.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const KST_OFFSET_MS = 9 * HOUR_MS;
const KR_OPEN_MINUTE = 9 * 60;          // 09:00
const KR_CLOSE_MINUTE = 15 * 60 + 30;   // 15:30

export const PAPER_CANDLE_CONFIG = Object.freeze({
  SCHEMA: 1,
  VERSION: '1.1.0',
  // [M1] SMA20_5 전일 완성 5분봉 웜업 규칙 버전 — 0/v1.0.0 기록은 새 게이트에서 제외(합산 금지)
  MTF_WARMUP_VERSION: 1,
  PREV_5M_LOOKBACK_DAYS: 7,         // M1: 직전 거래일 탐색 최대 역산 일수(주말·연휴 건너뜀)
  KV_PREFIX: 'paper_candle:',
  KEY_LEDGER_INDEX: 'paper_candle:ledger_index',
  KEY_TRADES_INDEX: 'paper_candle:trades_index',
  KEY_LAST_TICK: 'paper_candle:last_tick',
  KEY_META: 'paper_candle:meta',
  LEDGER_PREFIX: 'paper_candle:ledger:',
  BARS_PREFIX: 'paper_candle:bars:',
  DAILY_PREFIX: 'paper_candle:daily_sma20:',
  BARS5M_PREV_PREFIX: 'paper_candle:bars5m_prev:',

  // 체결 가정 (G3 보수적)
  SLIPPAGE_PCT: 0.10,       // 측당 0.10%
  FEE_PCT: 0.015,           // 측당 수수료 0.015%
  SELL_TAX_PCT: 0.18,       // 매도 세금 0.18%

  // 청산
  HARD_STOP_PCT: 3.0,       // SB1: entryPrice × 0.970 (최우선)
  FORCE_EXIT_MINUTE: 15 * 60 + 20, // EX4: 15:20 KST

  // 진입 공통 필터
  MAX_CHANGE_PCT: 8.0,              // F1: 당일 등락률 < +8.0%
  MAX_DAILY_MA20_GAP_PCT: 20.0,     // F2: 일봉 SMA20 괴리율 < +20.0%
  MAX_SPREAD_PCT: 0.30,             // F4: 호가 스프레드 ≤ 0.30%
  MIN_TRADING_VALUE_KRW: 10_000_000_000, // F5: 당일 누적 거래대금 ≥ 100억 원
  ENTRY_START_MINUTE: 9 * 60 + 5,   // F6: 09:05 ≤ t
  ENTRY_END_MINUTE: 15 * 60,        // F6: t < 15:00
  COOLDOWN_MINUTES: 10,             // F9: 청산 후 10분 재진입 금지
  MAX_ENTRIES_PER_SYMBOL: 2,        // F9: 1종목 1일 최대 2회
  DAILY_LOSS_LIMIT_KRW: -3000,      // F10: 누적 실현손익 ≤ -3,000원 → 당일 신규 진입 중단
  MIN_POSITION_KRW: 30_000,         // F11: 1회 30,000원
  MAX_POSITION_KRW: 50_000,         // F11: ~ 50,000원

  // 검증 게이트
  GATE_TRADES: 30,
  GATE_ENTRY_DAYS: 10,
  GATE_OBSERVATION_DAYS: 28,        // 4주
  GATE_MIN_PF: 1.15,
  GATE_MAX_DD_KRW: -3000,
});

const C = PAPER_CANDLE_CONFIG;
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept': 'application/json,text/plain,*/*',
};

// ────────────────────────────────────────────────────────────────────────────
// KV helpers (paper_candle:* 전용)
// ────────────────────────────────────────────────────────────────────────────
function hasKv(env) {
  return Boolean(env && env.LEARNING_KV && typeof env.LEARNING_KV.get === 'function' && typeof env.LEARNING_KV.put === 'function');
}

async function kvGetJson(env, key, fallback = null) {
  if (!hasKv(env)) return fallback;
  try {
    const raw = await env.LEARNING_KV.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

async function kvPutJson(env, key, value, opts = null) {
  if (!hasKv(env)) return false;
  try {
    const ttl = opts && Number(opts.expirationTtl) > 0 ? Math.max(60, Math.round(Number(opts.expirationTtl))) : null;
    if (ttl) await env.LEARNING_KV.put(key, JSON.stringify(value), { expirationTtl: ttl });
    else await env.LEARNING_KV.put(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 시간 유틸 (KST = UTC+9, 고정 오프셋 — DST 없음)
// ────────────────────────────────────────────────────────────────────────────
function pad2(n) { return String(n).padStart(2, '0'); }

/** epoch ms → KST 'YYYY-MM-DD' */
export function kstDateKey(ms) {
  const d = new Date(Number(ms) + KST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** epoch ms → KST 자정 기준 분 (0~1439) */
export function kstMinuteOfDay(ms) {
  const d = new Date(Number(ms) + KST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** epoch ms → KST 'HH:MM' */
export function kstHhmm(ms) {
  const m = kstMinuteOfDay(ms);
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** epoch ms → KST 'YYYY-MM-DD HH:MM' */
export function kstDateTime(ms) {
  return `${kstDateKey(ms)} ${kstHhmm(ms)}`;
}

/** epoch ms → KST 요일 (0=일 … 6=토) */
export function kstDayOfWeek(ms) {
  return new Date(Number(ms) + KST_OFFSET_MS).getUTCDay();
}

/** KST 'YYYYMMDDHHMMSS' (12·14자리) → epoch ms. 형식 오류면 NaN. */
export function parseKstCompactDateTime(str) {
  const s = String(str || '').replace(/[^0-9]/g, '');
  if (s.length < 12) return NaN;
  const y = Number(s.slice(0, 4));
  const mo = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const hh = Number(s.slice(8, 10));
  const mm = Number(s.slice(10, 12));
  const ss = s.length >= 14 ? Number(s.slice(12, 14)) : 0;
  if (![y, mo, d, hh, mm, ss].every(Number.isFinite)) return NaN;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return NaN;
  return Date.UTC(y, mo - 1, d, hh, mm, ss) - KST_OFFSET_MS;
}

/** KST 날짜 키 'YYYY-MM-DD' → 그날 00:00 KST 의 epoch ms */
export function kstDateKeyToMs(dateKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0) - KST_OFFSET_MS;
}

function roundWon(n) { return Math.round(n); }
function round2(n) { return Math.round(n * 100) / 100; }
function round1(n) { return Math.round(n * 10) / 10; }
function round3(n) { return Math.round(n * 1000) / 1000; }
function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
/** [Arena 감사 B2] null·''·NaN 을 받아들이지 않는 양수 파서 — Number(null)===0 함정 차단 */
function positiveNum(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null; }
function avg(arr) { let s = 0; for (const v of arr) s += v; return arr.length ? s / arr.length : null; }

function sanitizeBars(rawBars) {
  const out = [];
  for (const b of Array.isArray(rawBars) ? rawBars : []) {
    if (!b || typeof b !== 'object') continue;
    const t = Number(b.t);
    const o = Number(b.o), h = Number(b.h), l = Number(b.l), c = Number(b.c), v = Number(b.v);
    if (![t, o, h, l, c, v].every(Number.isFinite)) continue;
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0) continue;
    out.push({ t, o, h, l, c, v: Math.max(0, v) });
  }
  out.sort((a, b) => a.t - b.t);
  // 같은 분봉 중복 제거(뒤에 온 값을 채택)
  const dedup = [];
  for (const b of out) {
    if (dedup.length && dedup[dedup.length - 1].t === b.t) dedup[dedup.length - 1] = b;
    else dedup.push(b);
  }
  return dedup;
}

/** 두 봉 배열을 t 기준으로 병합(새 값 우선) 후 오름차순 정렬·중복 제거 */
export function mergeBars(existing, fresh) {
  const map = new Map();
  for (const b of sanitizeBars(existing)) map.set(b.t, b);
  for (const b of sanitizeBars(fresh)) map.set(b.t, b);
  return Array.from(map.values()).sort((a, b) => a.t - b.t);
}

/**
 * 확정 1분봉만 선택한다 — 진행 중(마지막) 봉 제외(look-ahead 방지).
 * 확정 조건: 봉 시작 t + 60초 ≤ nowMs (봉 종료 시각이 이미 지났음). 또 당일 봉만 남긴다.
 */
export function selectConfirmedBars(bars, nowMs) {
  const clean = sanitizeBars(bars);
  const today = kstDateKey(nowMs);
  const out = [];
  for (const b of clean) {
    if (b.t + MINUTE_MS > nowMs) continue;          // 진행 중 봉 또는 미래 봉 제외
    if (kstDateKey(b.t) !== today) continue;         // 전일 봉 제외
    out.push(b);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// 5분봉 합성 (09:00 KST 앵커) · MTF 지표
// ────────────────────────────────────────────────────────────────────────────
/** 확정 1분봉 → 5분봉 합성 [ {t, o,h,l,c,v, count, complete} ] (완성 5봉인 것만 complete=true) */
export function resample5m(bars) {
  const buckets = new Map();
  for (const b of bars) {
    const mod = kstMinuteOfDay(b.t);
    if (mod < KR_OPEN_MINUTE || mod >= 15 * 60 + 25 + 5) continue; // 09:00 ~ 15:29 구간만
    const bucketStartMin = KR_OPEN_MINUTE + Math.floor((mod - KR_OPEN_MINUTE) / 5) * 5;
    const bt = b.t - (mod - bucketStartMin) * MINUTE_MS;
    let cur = buckets.get(bt);
    if (!cur) {
      cur = { t: bt, o: b.o, h: b.h, l: b.l, c: b.c, v: 0, count: 0 };
      buckets.set(bt, cur);
    }
    cur.h = Math.max(cur.h, b.h);
    cur.l = Math.min(cur.l, b.l);
    cur.c = b.c; // 마지막 1분봉 종가
    cur.v += b.v;
    cur.count += 1;
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.t - b.t)
    .map((x) => ({ ...x, complete: x.count === 5 }));
}

/**
 * [M1] 전일 완성 5분봉 웜업 정규화 — 당일·미래 날짜 봉은 버린다(look-ahead 0).
 *  warmup5m: [{ t, c }] · todayKey: 당일 첫 완성 5분봉의 KST 날짜키('YYYY-MM-DD')
 */
function normalizeWarmup5m(warmup5m, todayKey) {
  if (!Array.isArray(warmup5m) || !warmup5m.length) return [];
  const seen = new Map();
  for (const b of warmup5m) {
    const t = Number(b?.t), c = Number(b?.c);
    if (!isNum(t) || !isNum(c) || c <= 0) continue;
    if (todayKey && kstDateKey(t) >= todayKey) continue;   // 당일·미래 봉 혼입 차단
    if (seen.has(t)) continue;
    seen.set(t, { t, c });
  }
  return Array.from(seen.values()).sort((a, b) => a.t - b.t);
}

/**
 * 5분봉 MTF 필터 — 완성된 5분봉만 사용(형성 중 5분봉은 편향 방지를 위해 제외).
 *  C5 = 마지막 완성 5분봉 종가, SMA20_5 = 완성 5분봉 종가 20개 평균, VWAP5 = 완성 5분봉 당일 누적 VWAP.
 *  [M1] opts.warmup5m(직전 거래일 완성 5분봉)이 있으면 SMA20_5 표본에만 앞에 붙인다 —
 *       기간 20·C5>SMA20_5 조건은 불변, VWAP5 는 당일 봉만 사용한다.
 */
export function computeMtf(bars, opts = {}) {
  const buckets = resample5m(bars);
  const complete = buckets.filter((b) => b.complete);
  const todayKey = complete.length ? kstDateKey(complete[0].t) : null;
  const warmup = normalizeWarmup5m(opts.warmup5m, todayKey);
  let c5 = null, sma20_5 = null, vwap5 = null, warmupUsed = 0;
  // 웜업이 없는 경우(빈 배열) complete.length >= 1 && >= 20 은 기존 complete.length >= 20 과 동일하다.
  const smaPool = warmup.length ? [...warmup, ...complete] : complete;
  if (complete.length >= 1 && smaPool.length >= 20) {
    c5 = complete[complete.length - 1].c;
    sma20_5 = avg(smaPool.slice(-20).map((b) => b.c));
    if (warmup.length) warmupUsed = Math.max(0, 20 - Math.min(20, complete.length));
  }
  if (complete.length >= 1) {
    let pv = 0, vv = 0;
    for (const b of complete) {
      pv += ((b.h + b.l + b.c) / 3) * b.v;
      vv += b.v;
    }
    vwap5 = vv > 0 ? pv / vv : null;
  }
  const ok = isNum(c5) && isNum(sma20_5) && isNum(vwap5) && c5 > sma20_5 && c5 > vwap5;
  return { c5, sma20_5, vwap5, ok, completeBuckets: complete.length, warmupUsed, warmupAvailable: warmup.length, buckets };
}

// ────────────────────────────────────────────────────────────────────────────
// 1분봉 지표 시리즈 (확정봉 배열 기준, i = 마지막 확정봉 인덱스)
// ────────────────────────────────────────────────────────────────────────────
export function buildSeries(bars) {
  const n = bars.length;
  const vwap = new Array(n).fill(null);
  const sma20 = new Array(n).fill(null);
  const avgV5 = new Array(n).fill(null);
  const boxHigh = new Array(n).fill(null);
  const body = new Array(n).fill(0);
  const lowerWick = new Array(n).fill(0);
  const bull = new Array(n).fill(false);

  let cumPV = 0, cumV = 0;
  let closeSum = 0;
  for (let k = 0; k < n; k++) {
    const b = bars[k];
    body[k] = Math.abs(b.c - b.o);
    lowerWick[k] = Math.min(b.o, b.c) - b.l;
    bull[k] = b.c > b.o;
    const tp = (b.h + b.l + b.c) / 3;
    cumPV += tp * b.v;
    cumV += b.v;
    vwap[k] = cumV > 0 ? cumPV / cumV : null;

    closeSum += b.c;
    if (k >= 20) closeSum -= bars[k - 20].c;
    if (k >= 19) sma20[k] = closeSum / 20;

    if (k >= 5) {
      let s = 0;
      for (let j = k - 5; j <= k - 1; j++) s += bars[j].v;
      avgV5[k] = s / 5;
    }
    if (k >= 20) {
      let hi = -Infinity;
      for (let j = k - 20; j <= k - 1; j++) if (bars[j].h > hi) hi = bars[j].h;
      boxHigh[k] = hi;
    }
  }
  return { vwap, sma20, avgV5, boxHigh, body, lowerWick, bull };
}

function volMultipleOk(v, avgV, mult) {
  return isNum(v) && isNum(avgV) && avgV > 0 && v >= mult * avgV;
}

// ────────────────────────────────────────────────────────────────────────────
// 진입 패턴 P1 / P2 / P3 (정량, fail-closed)
// ────────────────────────────────────────────────────────────────────────────
function p3BreakoutCheck(bars, series, i) {
  // 돌파봉 또는 유지봉(돌파 후 최대 2봉 내)까지만. 돌파 후 음봉(C<O) 0회 & 모든 종가 ≥ boxHigh(j)
  for (let lag = 0; lag <= 2; lag++) {
    const j = i - lag;
    if (j < 20) continue;
    const bh = series.boxHigh[j];
    if (!isNum(bh)) continue;
    if (!(bars[j].c > bh)) continue;
    if (!(bars[j].c >= bars[j].o)) continue; // 돌파봉 자체가 음봉이면 불가
    let ok = true;
    for (let k = j; k <= i; k++) {
      if (bars[k].c < bars[k].o) { ok = false; break; }  // 음봉 0회
      if (bars[k].c < bh) { ok = false; break; }         // 종가 ≥ boxHigh(j)
    }
    if (ok) return { ok: true, breakoutIndex: j };
  }
  return { ok: false, breakoutIndex: null };
}

/**
 * 마지막 확정봉 i 에 대해 P1 / P2 / P3 성립 여부를 판정한다.
 * 반환: { pattern: 'P1'|'P3'|'P2'|null, checks: {P1,P2,P3}, breakoutIndex }
 * 우선순위 P1 > P3 > P2.
 */
export function evaluateEntryPatterns(bars, series, mtf, i) {
  const checks = { P1: false, P2: false, P3: false };
  let breakoutIndex = null;
  const lastIdx = bars.length - 1;
  if (!Number.isInteger(i) || i < 0 || i > lastIdx || i !== lastIdx) return { pattern: null, checks, breakoutIndex };
  const b = bars[i];
  const s20 = series.sma20[i];
  const av5 = series.avgV5[i];
  const vw = series.vwap[i];
  const isBull = series.bull[i];

  // P1: VWAP·1분 20선 재돌파
  if (
    i >= 1 && isNum(vw) && isNum(series.vwap[i - 1]) && isNum(s20) && isNum(av5) &&
    b.c > vw && b.c > s20 && bars[i - 1].c <= series.vwap[i - 1] && isBull &&
    volMultipleOk(b.v, av5, 2.0) &&
    isNum(mtf?.c5) && isNum(mtf?.sma20_5) && mtf.c5 > mtf.sma20_5
  ) checks.P1 = true;

  // P2: 눌림 후 긴 밑꼬리 양봉
  if (
    isNum(s20) && isNum(av5) && series.body[i] > 0 && isBull &&
    series.lowerWick[i] >= 1.5 * series.body[i] &&
    b.l <= s20 * 1.001 && b.c >= s20 &&
    volMultipleOk(b.v, av5, 1.5)
  ) checks.P2 = true;

  // P3: 20봉 박스 고점 돌파 유지
  //  돌파봉 j(최근 3봉 내: i, i-1, i-2)의 종가 > boxHigh(j)(= max H[j-20..j-1], 돌파 전 박스 천장) 이고,
  //  j~i 구간에 음봉(C<O) 0회 · 모든 종가 ≥ boxHigh(j) 이며, 현재 봉 i 는 양봉 + 거래량 2배.
  //  (돌파봉 자신이 i 인 경우는 C[i] > boxHigh(i) 와 동치)
  if (isNum(av5) && isBull && volMultipleOk(b.v, av5, 2.0)) {
    const p3 = p3BreakoutCheck(bars, series, i);
    if (p3.ok) { checks.P3 = true; breakoutIndex = p3.breakoutIndex; }
  }

  let pattern = null;
  if (checks.P1) pattern = 'P1';
  else if (checks.P3) pattern = 'P3';
  else if (checks.P2) pattern = 'P2';
  return { pattern, checks, breakoutIndex };
}

// ────────────────────────────────────────────────────────────────────────────
// 주문 크기 (F11): 1회 30,000~50,000원 · 보유 중 추가 매수 금지
// ────────────────────────────────────────────────────────────────────────────
export function computeOrderSize(signalPrice) {
  if (!isNum(signalPrice) || signalPrice <= 0) return { ok: false, qty: 0, notionalKrw: 0, reason: 'invalid_price' };
  const qty = Math.floor(C.MAX_POSITION_KRW / signalPrice);
  if (qty < 1) return { ok: false, qty: 0, notionalKrw: 0, reason: 'price_above_max_position' };
  const notionalKrw = qty * signalPrice;
  if (notionalKrw < C.MIN_POSITION_KRW) return { ok: false, qty, notionalKrw, reason: 'below_min_position' };
  if (notionalKrw > C.MAX_POSITION_KRW) return { ok: false, qty, notionalKrw, reason: 'above_max_position' };
  return { ok: true, qty, notionalKrw, reason: null };
}

// ────────────────────────────────────────────────────────────────────────────
// 공통 필터 F1~F11 (전부 통과해야 진입 — fail-closed: 값이 없으면 불통과)
// ────────────────────────────────────────────────────────────────────────────
export function evaluateFilters(f = {}) {
  const checks = {};
  checks.F1 = isNum(f.changePct) && f.changePct < C.MAX_CHANGE_PCT;                                  // 당일 등락률 < +8.0%
  checks.F2 = isNum(f.dailyMa20GapPct) && f.dailyMa20GapPct < C.MAX_DAILY_MA20_GAP_PCT;             // 일봉 SMA20 괴리율 < +20.0%
  checks.F3 = f.flagsOk === true;                                                                     // 투자경고·관리종목·정상 거래 아님
  checks.F4 = isNum(f.spreadPct) && f.spreadPct >= 0 && f.spreadPct <= C.MAX_SPREAD_PCT;             // 호가 스프레드 ≤ 0.30%
  checks.F5 = isNum(f.tradingValueKrw) && f.tradingValueKrw >= C.MIN_TRADING_VALUE_KRW;              // 당일 거래대금 ≥ 100억
  checks.F6 = isNum(f.barMinute) && f.barMinute >= C.ENTRY_START_MINUTE && f.barMinute < C.ENTRY_END_MINUTE; // 09:05 ≤ t < 15:00
  checks.F7 = f.viTriggered === false;                                                                // VI 미발동
  checks.F8 = f.mtfOk === true;                                                                       // C5 > SMA20_5 AND C5 > VWAP5
  checks.F9 = f.cooldownOk === true && isNum(f.entryCountToday) && f.entryCountToday < C.MAX_ENTRIES_PER_SYMBOL; // 쿨다운 10분 · 2회/일
  checks.F10 = f.halted !== true && isNum(f.dailyRealizedPnlKrw) && f.dailyRealizedPnlKrw > C.DAILY_LOSS_LIMIT_KRW; // 일 손실 -3,000원 중단
  checks.F11 = f.hasPosition === false && f.orderSizeOk === true;                                     // 주문 크기 3~5만 · 보유 중 추가매수 금지
  const failed = Object.keys(checks).filter((k) => !checks[k]);
  return { pass: failed.length === 0, failed, checks };
}

// ────────────────────────────────────────────────────────────────────────────
// 청산 규칙: SB1(최우선) → EX4 → EX1 → EX2 → EX3
// ────────────────────────────────────────────────────────────────────────────
/** 보유 중인 포지션의 "마지막 양봉 b" 인덱스 (진입 신호봉 이후 ~ i-1 구간에서 가장 최근 양봉) */
function findLastBullSinceEntry(bars, entryBarT, i) {
  for (let k = i - 1; k >= 0; k--) {
    if (entryBarT != null && bars[k].t < entryBarT) break;
    if (bars[k].c > bars[k].o) return k;
  }
  return -1;
}

/**
 * 포지션 청산 판정. 청산 없으면 null.
 * 반환: { reason:'SB1'|'EX4'|'EX1'|'EX2'|'EX3', triggerPrice, priceSource, barT }
 *  · SB1: 실시간 현재가(quote.price) 기준 — quote 가 없으면 확정봉 종가 기준. 봉 저가가 손절가를 찍은 경우도 포함(봉 내 체결 갭 보정).
 *  · EX1~EX3: 확정 1분봉 i 기준. 단, 진입 신호봉 자체(entryBarT)에서는 평가하지 않는다(청산은 다음 확정봉부터).
 *  · EX4: KST 15:20 도달 시 전량 시간청산.
 */
export function evaluateExit({ bars, series, position, quote, nowMs }) {
  if (!position) return null;
  const i = bars.length - 1;
  if (i < 0) return null;
  const b = bars[i];
  const entryPrice = Number(position.entryPrice);
  if (!isNum(entryPrice) || entryPrice <= 0) return null;
  const quotePrice = positiveNum(quote ? quote.price : null);
  const stopPrice = entryPrice * (1 - C.HARD_STOP_PCT / 100); // entry × 0.970
  const newBarSinceEntry = position.entryBarT == null || b.t > position.entryBarT;

  // 1) SB1 — 하드 손절 (-3.0%), 캔들·시각 무관 최우선
  if (quotePrice != null && quotePrice <= stopPrice) {
    return { reason: 'SB1', triggerPrice: quotePrice, priceSource: 'quote', barT: b.t };
  }
  // [Arena 감사 B3] 봉 저가 손절은 "진입 신호봉 이후" 확정봉에서만 — 신호봉 자체의 저가(진입 전)로 손절하면 안 된다
  if (newBarSinceEntry && b.l <= stopPrice) {
    // 봉 내에서 손절가를 관통: 갭 하락 시 시가, 아니면 손절가 체결로 보수적 가정
    return { reason: 'SB1', triggerPrice: Math.min(b.o, stopPrice), priceSource: 'bar_low', barT: b.t };
  }

  const curPrice = quotePrice != null ? quotePrice : b.c; // EX4 시간청산 기준 현재가

  // 2) EX4 — 15:20 시간 청산
  if (isNum(nowMs) && kstMinuteOfDay(nowMs) >= C.FORCE_EXIT_MINUTE) {
    return { reason: 'EX4', triggerPrice: curPrice, priceSource: quotePrice != null ? 'quote' : 'bar_close', barT: b.t };
  }

  // EX1~EX3 은 진입 신호봉이 아닌 "이후 확정봉"에서만 평가
  if (!newBarSinceEntry) return null;

  const lastBullIdx = findLastBullSinceEntry(bars, position.entryBarT, i);
  if (lastBullIdx >= 0) {
    const lb = bars[lastBullIdx];
    // 3) EX1 — 마지막 양봉 저가 이탈
    if (b.c < lb.l) return { reason: 'EX1', triggerPrice: b.c, priceSource: 'bar_close', barT: b.t };
    // 4) EX2 — 음봉 장악
    const bodyI = Math.abs(b.c - b.o);
    const bodyB = Math.abs(lb.c - lb.o);
    if (b.c < b.o && bodyI >= bodyB && b.v >= 1.5 * lb.v) {
      return { reason: 'EX2', triggerPrice: b.c, priceSource: 'bar_close', barT: b.t };
    }
  }

  // 5) EX3 — VWAP 종가 이탈: 연속 2봉 OR (1봉 AND 거래량 ≥ 1.5×avgV5)
  const vw = series.vwap[i];
  if (isNum(vw) && b.c < vw) {
    const prevBelow = i >= 1 && isNum(series.vwap[i - 1]) && bars[i - 1].c < series.vwap[i - 1];
    const volSpike = volMultipleOk(b.v, series.avgV5[i], 1.5);
    if (prevBelow || volSpike) return { reason: 'EX3', triggerPrice: b.c, priceSource: 'bar_close', barT: b.t };
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// 가상 체결 손익 계산 (수수료·세금·슬리피지 반영 순손익)
// ────────────────────────────────────────────────────────────────────────────
/**
 * 매수 가상체결가: 신호봉 종가 × (1 + 슬리피지 0.10%), 원 단위 반올림.
 */
export function paperBuyFillPrice(signalClose) {
  return roundWon(signalClose * (1 + C.SLIPPAGE_PCT / 100));
}
/** 매도 가상체결가: 트리거 가격 × (1 - 슬리피지 0.10%), 원 단위 반올림. */
export function paperSellFillPrice(triggerPrice) {
  return roundWon(triggerPrice * (1 - C.SLIPPAGE_PCT / 100));
}

/**
 * 보유 포지션을 가상 청산하고 라운드트립 기록을 만든다.
 *  grossPnlKrw = (exitTrigger − entrySignalClose) × qty  (비용 전 가격변동)
 *  costKrw = slippageKrw + feeKrw + taxKrw
 *  netPnlKrw = grossPnlKrw − costKrw = (exitPrice − entryPrice)×qty − 수수료 − 세금
 */
export function closeVirtualPosition(position, exit, nowMs) {
  /* [M1] 거래 기록에 규칙 버전(mtfWarmupVersion)을 남긴다 — v1.0.0(웜업 없음) 기록과 구분 */
  const qty = Number(position.qty);
  const entryPrice = Number(position.entryPrice);
  const signalClose = Number(position.signalClose);
  const exitTrigger = Number(exit.triggerPrice);
  const exitPrice = paperSellFillPrice(exitTrigger);

  const buyAmount = entryPrice * qty;
  const sellAmount = exitPrice * qty;
  const buyFee = Math.round(buyAmount * C.FEE_PCT / 100);
  const sellFee = Math.round(sellAmount * C.FEE_PCT / 100);
  const feeKrw = buyFee + sellFee;
  const taxKrw = Math.round(sellAmount * C.SELL_TAX_PCT / 100);
  const slippageKrw = Math.round((entryPrice - signalClose) * qty + (exitTrigger - exitPrice) * qty);

  const grossPnlKrw = Math.round((exitTrigger - signalClose) * qty);
  const costKrw = slippageKrw + feeKrw + taxKrw;
  const netPnlKrw = grossPnlKrw - costKrw;
  const netReturnPct = buyAmount > 0 ? round2((netPnlKrw / buyAmount) * 100) : 0;

  const entryAtMs = Number(position.entryAtMs);
  const holdMinutes = isNum(entryAtMs) && isNum(nowMs) ? round1((nowMs - entryAtMs) / MINUTE_MS) : null;
  const mfePct = isNum(position.maxPrice) ? round2(((position.maxPrice - entryPrice) / entryPrice) * 100) : null;
  const maePct = isNum(position.minPrice) ? round2(((position.minPrice - entryPrice) / entryPrice) * 100) : null;

  return {
    id: position.id,
    code: position.code,
    name: position.name || null,
    date: position.date || (isNum(nowMs) ? kstDateKey(nowMs) : null),
    pattern: position.pattern,
    breakoutIndex: position.breakoutIndex ?? null,
    qty,
    entryAtMs,
    entryAtKst: isNum(entryAtMs) ? kstDateTime(entryAtMs) : null,
    entryBarT: position.entryBarT ?? null,
    signalClose,
    entryPrice,
    exitAtMs: nowMs,
    exitAtKst: isNum(nowMs) ? kstDateTime(nowMs) : null,
    exitBarT: exit.barT ?? null,
    exitReason: exit.reason,
    exitTriggerPrice: exitTrigger,
    exitPrice,
    buyAmountKrw: buyAmount,
    sellAmountKrw: sellAmount,
    grossPnlKrw,
    slippageKrw,
    feeKrw,
    taxKrw,
    costKrw,
    netPnlKrw,
    netReturnPct,
    holdMinutes,
    mfePct,
    maePct,
    maxPrice: position.maxPrice ?? null,
    minPrice: position.minPrice ?? null,
    mtfWarmupVersion: isNum(position.mtfWarmupVersion) ? position.mtfWarmupVersion : null,
    engineVersion: C.VERSION,
    status: 'closed',
    liveOrder: false,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 원장(ledger) 구조
// ────────────────────────────────────────────────────────────────────────────
export function createDayLedger(dateKey) {
  return {
    date: dateKey,
    schema: C.SCHEMA,
    engineVersion: C.VERSION,
    mtfWarmupVersion: C.MTF_WARMUP_VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    realizedPnlKrw: 0,
    halted: false,
    haltedAtMs: null,
    haltReason: null,
    positions: {},
    symbols: {},
    trades: [],
    signals: [],
  };
}

function symbolState(ledger, code) {
  if (!ledger.symbols[code] || typeof ledger.symbols[code] !== 'object') {
    ledger.symbols[code] = { entryCount: 0, lastExitAtMs: null, lastEntryAtMs: null, lastEntryBarT: null, lastSignalBarT: null };
  }
  return ledger.symbols[code];
}

function recordSignal(ledger, rec) {
  const last = ledger.signals.length ? ledger.signals[ledger.signals.length - 1] : null;
  if (last && last.code === rec.code && last.barT === rec.barT && last.action === rec.action && last.reason === rec.reason && last.pattern === rec.pattern) return false;
  ledger.signals.push(rec);
  return true;
}

/**
 * 종목 1개에 대해 확정봉·호가로 1회 평가한다. (순수 — KV/네트워크 접근 없음, ledger 를 제자리 갱신)
 * @returns {object} result
 */
export function processSymbolTick({ code, name, ledger, bars, quote, nowMs, spreadPct = null, dailyMa20GapPct = null, viTriggered = null, warmup5m = null }) {
  const s = symbolState(ledger, code);
  const confirmed = selectConfirmedBars(bars, nowMs);
  if (!confirmed.length) {
    return { code, name: name || quote?.name || null, action: 'NO_DATA', reason: 'no_confirmed_bars', ledgerChanged: false };
  }
  const i = confirmed.length - 1;
  const b = confirmed[i];
  const barMinute = kstMinuteOfDay(b.t);
  const series = buildSeries(confirmed);
  const mtf = computeMtf(confirmed, { warmup5m });
  const quotePrice = positiveNum(quote ? quote.price : null);
  const base = { code, name: name || quote?.name || null, barT: b.t, barKst: kstDateTime(b.t), barMinute, confirmedBars: confirmed.length, quotePrice, signalClose: b.c, mtfWarmupVersion: C.MTF_WARMUP_VERSION, mtfWarmupUsed: mtf.warmupUsed };

  // ── 보유 중: 청산 평가 ──
  const pos = ledger.positions[code];
  if (pos) {
    // [Arena 감사 B3] MFE/MAE 는 진입 이후 확정봉부터만 갱신(신호봉 고·저가 섞이지 않게)
    if (pos.entryBarT == null || b.t > pos.entryBarT) {
      pos.maxPrice = Math.max(isNum(pos.maxPrice) ? pos.maxPrice : pos.entryPrice, b.h);
      pos.minPrice = Math.min(isNum(pos.minPrice) ? pos.minPrice : pos.entryPrice, b.l);
    }
    const exit = evaluateExit({ bars: confirmed, series, position: pos, quote, nowMs });
    if (!exit) {
      recordSignal(ledger, { at: nowMs, barT: b.t, code, action: 'HOLD', reason: 'position_open', pattern: null });
      return { ...base, action: 'HOLD', reason: 'position_open', exitReason: null, openPosition: true, ledgerChanged: false };
    }
    const trade = closeVirtualPosition(pos, exit, nowMs);
    delete ledger.positions[code];
    ledger.trades.push(trade);
    ledger.realizedPnlKrw = round2((Number(ledger.realizedPnlKrw) || 0) + trade.netPnlKrw);
    s.lastExitAtMs = nowMs;
    if (ledger.realizedPnlKrw <= C.DAILY_LOSS_LIMIT_KRW && !ledger.halted) {
      ledger.halted = true;
      ledger.haltedAtMs = nowMs;
      ledger.haltReason = 'daily_loss_limit';
    }
    recordSignal(ledger, { at: nowMs, barT: b.t, code, action: 'SELL', reason: exit.reason, pattern: pos.pattern });
    return {
      ...base, action: 'SELL', exitReason: exit.reason, exitTriggerPrice: exit.triggerPrice, exitPrice: trade.exitPrice,
      trade, netPnlKrw: trade.netPnlKrw, realizedPnlKrw: ledger.realizedPnlKrw, halted: ledger.halted, ledgerChanged: true,
    };
  }

  // ── 미보유: 필터 → 패턴 ──
  if (ledger.halted) {
    recordSignal(ledger, { at: nowMs, barT: b.t, code, action: 'HOLD', reason: 'daily_loss_halt', pattern: null });
    return { ...base, action: 'HOLD', reason: 'daily_loss_halt', failed: ['F10'], ledgerChanged: false };
  }

  const order = computeOrderSize(b.c);
  const lastExitAtMs = s.lastExitAtMs;
  const cooldownOk = lastExitAtMs == null ? true : (nowMs - Number(lastExitAtMs) >= C.COOLDOWN_MINUTES * MINUTE_MS);
  const flagsOk = quote ? (quote.tradeStopType === 'TRADING' && quote.tradableStatus === 'tradable' && quote.marketStatus === 'OPEN') : false;
  const vi = viTriggered != null ? viTriggered : (quote && quote.tradeStopType ? quote.tradeStopType !== 'TRADING' : null);
  const filterInput = {
    changePct: quote && typeof quote.changePct === 'number' && Number.isFinite(quote.changePct) ? quote.changePct : null,
    dailyMa20GapPct: isNum(dailyMa20GapPct) ? dailyMa20GapPct : null,
    flagsOk,
    spreadPct: isNum(spreadPct) ? spreadPct : null,
    tradingValueKrw: quote && typeof quote.tradingValueKrw === 'number' && Number.isFinite(quote.tradingValueKrw) && quote.tradingValueKrw >= 0 ? quote.tradingValueKrw : null,
    barMinute,
    viTriggered: vi,
    mtfOk: mtf.ok,
    cooldownOk,
    entryCountToday: Number(s.entryCount) || 0,
    halted: ledger.halted === true,
    dailyRealizedPnlKrw: Number(ledger.realizedPnlKrw) || 0,
    hasPosition: false,
    orderSizeOk: order.ok,
  };
  const filters = evaluateFilters(filterInput);
  if (!filters.pass) {
    const reason = filters.failed.length === 1 ? `filter_${filters.failed[0]}` : 'filter_blocked';
    recordSignal(ledger, { at: nowMs, barT: b.t, code, action: 'HOLD', reason, pattern: null });
    return { ...base, action: 'HOLD', reason, failed: filters.failed, filterChecks: filters.checks, orderSize: order, ledgerChanged: false };
  }

  const pat = evaluateEntryPatterns(confirmed, series, mtf, i);
  if (!pat.pattern) {
    recordSignal(ledger, { at: nowMs, barT: b.t, code, action: 'HOLD', reason: 'no_pattern', pattern: null });
    return { ...base, action: 'HOLD', reason: 'no_pattern', patternChecks: pat.checks, ledgerChanged: false };
  }

  // ── 가상 매수 체결 ──
  const entryPrice = paperBuyFillPrice(b.c);
  const qty = order.qty;
  const dateKey = ledger.date;
  const newCount = (Number(s.entryCount) || 0) + 1;
  s.entryCount = newCount;
  s.lastEntryAtMs = nowMs;
  s.lastEntryBarT = b.t;
  s.lastSignalBarT = b.t;
  const position = {
    id: `pc-${code}-${String(dateKey || '').replace(/-/g, '')}-${newCount}`,
    code,
    name: name || quote?.name || null,
    date: dateKey,
    pattern: pat.pattern,
    breakoutIndex: pat.breakoutIndex,
    qty,
    signalClose: b.c,
    entryPrice,
    notionalKrw: entryPrice * qty,
    entryAtMs: nowMs,
    entryBarT: b.t,
    hardStopPrice: round1(entryPrice * (1 - C.HARD_STOP_PCT / 100)),
    // [Arena 감사 B3] 진입 신호봉의 고·저가가 아닌 체결가에서 시작한다
    maxPrice: entryPrice,
    minPrice: entryPrice,
    mtfWarmupVersion: C.MTF_WARMUP_VERSION,
    engineVersion: C.VERSION,
    status: 'open',
    liveOrder: false,
  };
  ledger.positions[code] = position;
  recordSignal(ledger, { at: nowMs, barT: b.t, code, action: 'BUY', reason: pat.pattern, pattern: pat.pattern });
  return {
    ...base, action: 'BUY', pattern: pat.pattern, entryPrice, qty, notionalKrw: position.notionalKrw,
    hardStopPrice: position.hardStopPrice, position, ledgerChanged: true,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 데이터 어댑터 (읽기 전용 시세 — 주문/계좌 접근 없음)
// ────────────────────────────────────────────────────────────────────────────
async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** [Arena 감사 B1] 주입 fetchImpl 을 "메서드 호출"이 아니라 자유 함수로 호출한다 — native fetch 의 this 결합 Illegal invocation 차단 + 타임아웃 */
async function fetchWithImpl(fetchImpl, url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 네이버 실시간 현재가 (하드 손절·필터용) — https://polling.finance.naver.com/api/realtime/domestic/stock/{code} */
export async function fetchNaverQuote(code) {
  const res = await fetchWithTimeout(`https://polling.finance.naver.com/api/realtime/domestic/stock/${encodeURIComponent(code)}`, { headers: BROWSER_HEADERS }, 5000);
  if (!res.ok) throw new Error(`naver_quote_http_${res.status}`);
  const data = await res.json().catch(() => null);
  const d = data && Array.isArray(data.datas) ? data.datas[0] : null;
  if (!d) throw new Error('naver_quote_empty');
  const num = (v) => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim().replace(/,/g, '');
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const price = num(d.closePriceRaw);
  const change = num(d.compareToPreviousClosePriceRaw);
  const changePct = num(d.fluctuationsRatioRaw);
  return {
    code: String(code),
    name: d.stockName || null,
    price,
    changePct,
    prevClose: price != null && change != null ? price - change : null,
    open: num(d.openPriceRaw),
    high: num(d.highPriceRaw),
    low: num(d.lowPriceRaw),
    tradingValueKrw: num(d.accumulatedTradingValueRaw),
    tradeStopType: d.tradeStopType?.name || null,
    tradableStatus: d.tradableStatus || null,
    marketStatus: d.marketStatus || null,
    exchange: d.stockExchangeType?.code || null, // 'KQ' | 'KS'
    tradedAtKst: d.localTradedAt || null,
    source: 'naver_quote',
  };
}

/** 네이버 당일 1분봉 (비공식 폴백) — 봉 마감 후 약 1분 지연 */
export async function fetchNaverMinuteBars(code) {
  const res = await fetchWithTimeout(`https://api.stock.naver.com/chart/domestic/item/${encodeURIComponent(code)}/minute`, { headers: BROWSER_HEADERS }, 6000);
  if (!res.ok) throw new Error(`naver_minute_http_${res.status}`);
  const arr = await res.json().catch(() => null);
  if (!Array.isArray(arr)) throw new Error('naver_minute_invalid');
  const bars = [];
  for (const row of arr) {
    const t = parseKstCompactDateTime(row?.localDateTime);
    const o = Number(row?.openPrice), h = Number(row?.highPrice), l = Number(row?.lowPrice), c = Number(row?.currentPrice), v = Number(row?.accumulatedTradingVolume);
    if (![t, o, h, l, c, v].every(Number.isFinite)) continue;
    bars.push({ t, o, h, l, c, v: Math.max(0, v) });
  }
  const clean = sanitizeBars(bars);
  if (!clean.length) throw new Error('naver_minute_empty');
  return { source: 'naver', bars: clean };
}

async function getKisDataAuth(env, deps = {}) {
  // [Arena 감사 B1] global fetch 를 그대로 저장하면 auth.fetchImpl(...) 호출 시 this=auth 로 묶여
  //   workerd 가 "Illegal invocation" 으로 거부한다. 반드시 자유 함수(화살표 래퍼)로 감싼다.
  const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));
  for (const mode of ['live', 'paper']) {
    const creds = resolveKisCredentials(env, mode);
    if (!creds.hasCredentials) continue;
    const base = mode === 'live' ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
    const cacheKey = mode === 'live' ? 'kis_token_live' : 'kis_token_paper';
    let token = null;
    const cached = await kvGetJson(env, cacheKey, null);
    if (cached && cached.token && cached.expiresAt && Date.now() < cached.expiresAt - 300000) token = cached.token;
    if (!token) {
      try {
        const r = await fetchWithImpl(fetchImpl, `${base}/oauth2/tokenP`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grant_type: 'client_credentials', appkey: creds.appKey, appsecret: creds.appSecret }),
        }, 8000);
        if (r && r.ok) {
          const d = await r.json().catch(() => null);
          if (d?.access_token) {
            token = d.access_token;
            await kvPutJson(env, cacheKey, { token, expiresAt: Date.now() + 20 * HOUR_MS });
          }
        }
      } catch { /* 토큰 발급 실패 → 다음 모드/폴백 */ }
    }
    if (token) return { mode, creds, token, base, fetchImpl };
  }
  return null;
}

/**
 * KIS 당일 분봉 (FHKST03010200, 공식 1순위) — 1회 최대 30건, 최신 봉 1개는 미확정.
 * sinceT 가 주어지면 그 시각 이하까지 도달하는 즉시 페이징을 멈춘다(증분 수집).
 * 반환: { source:'kis', bars }
 */
export async function fetchKisMinuteBars(code, env, { nowMs = Date.now(), sinceT = null, deps = {}, dateKey = null, maxPages = 16, tailLimit = null } = {}) {
  const auth = await getKisDataAuth(env, deps);
  if (!auth) throw new Error('kis_credentials_missing');
  // dateKey('YYYY-MM-DD') 가 주어지면 그 날짜(전일 소급 조회 — M1 웜업)를 수집한다. 기본은 오늘.
  const targetKey = dateKey || kstDateKey(nowMs);
  const dateCompact = targetKey.replace(/-/g, '');
  const maxPagesEff = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0 ? Math.min(16, Math.floor(Number(maxPages))) : 16;
  const collected = new Map();
  let cursorMinute = KR_CLOSE_MINUTE; // 15:30 부터 역산

  for (let page = 0; page < maxPagesEff; page++) {
    const hh = pad2(Math.floor(cursorMinute / 60));
    const mm = pad2(cursorMinute % 60);
    const url = new URL('/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice', auth.base);
    url.searchParams.set('FID_ETC_CLS_CODE', '');
    url.searchParams.set('FID_COND_MRKT_DIV_CODE', 'J');
    url.searchParams.set('FID_INPUT_ISCD', String(code));
    url.searchParams.set('FID_INPUT_HOUR_1', `${hh}${mm}00`);
    url.searchParams.set('FID_INPUT_DATE_1', dateCompact);
    url.searchParams.set('FID_PW_DATA_INCU_YN', 'N');
    url.searchParams.set('FID_FAKE_TICK_INCU_YN', '');
    const res = await fetchWithImpl(auth.fetchImpl, url.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${auth.token}`,
        appkey: auth.creds.appKey,
        appsecret: auth.creds.appSecret,
        tr_id: 'FHKST03010200',
        custtype: 'P',
      },
    }, 8000);
    if (!res.ok) throw new Error(`kis_minute_http_${res.status}`);
    const data = await res.json().catch(() => null);
    if (!data || String(data.rt_cd) !== '0' || !Array.isArray(data.output2)) throw new Error(`kis_minute_rt_${data?.rt_cd || 'invalid'}`);
    const rows = data.output2;
    if (!rows.length) break;
    let added = 0;
    let oldestT = Infinity;
    for (const row of rows) {
      const dateStr = String(row?.stck_bsop_date || '');
      const timeStr = String(row?.stck_cntg_hour || '');
      if (!dateStr || !timeStr) continue;
      const t = parseKstCompactDateTime(dateStr + timeStr.padEnd(6, '0'));
      if (Number.isFinite(t) && kstDateKey(t) !== targetKey) continue; // 다른 날짜 봉 혼입 차단(당일 조회=전일 봉 제외)
      const o = Number(row?.stck_oprc), h = Number(row?.stck_hgpr), l = Number(row?.stck_lwpr), c = Number(row?.stck_prpr), v = Number(row?.cntg_vol);
      if (![t, o, h, l, c, v].every(Number.isFinite)) continue;
      if (!collected.has(t)) { collected.set(t, { t, o, h, l, c, v: Math.max(0, v) }); added++; }
      if (t < oldestT) oldestT = t;
    }
    if (!Number.isFinite(oldestT)) break;
    if (sinceT != null && oldestT <= sinceT) break;        // 캐시된 최초 봉까지 도달
    if (tailLimit != null && collected.size >= Number(tailLimit)) break; // 최근 N봉만 필요(전일 웜업)
    if (added === 0) break;                                 // 진행 없음(무한 루프 방지)
    const oldestMin = kstMinuteOfDay(oldestT);
    if (oldestMin <= KR_OPEN_MINUTE) break;                 // 09:00 도달
    cursorMinute = oldestMin;                               // 다음 페이지: 가장 오래된 봉 시각 기준 역산
  }
  const bars = Array.from(collected.values()).sort((a, b) => a.t - b.t);
  if (!bars.length) throw new Error('kis_minute_empty');
  return { source: 'kis', bars };
}

/**
 * [M1] 직전 거래일 완성 5분봉 웜업 — SMA20_5 표본 전용(VWAP5 에는 쓰지 않는다).
 *  KIS 1분봉(FHKST03010200)을 오늘보다 이전 날짜로 소급 조회한다(D-1 … D-7, 주말 건너뜀 · 휴장일은 빈 응답 → 더 이전 날짜).
 *  마지막 약 130분(완성 5분봉 20개 이상)만 받아 5분봉으로 합성하고, 결과는
 *  `paper_candle:bars5m_prev:{오늘}:{code}` 에 하루 캐시(TTL 24h). 실패·크레드 부재 시 null(웜업 없이 기존 동작).
 *  반환: { dateKey:'YYYY-MM-DD'(직전 거래일), bars:[{t,c}], source:'kis', cached } | null
 */
export async function fetchPrevTradingDay5mBars(code, env, { nowMs = Date.now(), deps = {} } = {}) {
  const todayKey = kstDateKey(nowMs);
  const cacheKey = `${C.BARS5M_PREV_PREFIX}${todayKey}:${code}`;
  const cached = await kvGetJson(env, cacheKey, null);
  if (cached && typeof cached === 'object') {
    if (Array.isArray(cached.bars5m)) return { dateKey: cached.dateKey || null, bars: cached.bars5m, source: cached.source || 'kis', cached: true };
    if (cached.unavailable === true) return null;   // 짧은 TTL(5분) 내 재시도 폭주 방지
  }
  for (let back = 1; back <= C.PREV_5M_LOOKBACK_DAYS; back++) {
    const candMs = nowMs - back * 24 * HOUR_MS;
    const dow = kstDayOfWeek(candMs);
    if (dow === 0 || dow === 6) continue;             // 주말은 조회하지 않는다
    const candKey = kstDateKey(candMs);
    try {
      const res = await fetchKisMinuteBars(code, env, { nowMs, deps, dateKey: candKey, maxPages: 5, tailLimit: 130 });
      const bars5m = resample5m(res.bars).filter((b) => b.complete).map((b) => ({ t: b.t, c: b.c }));
      if (bars5m.length) {
        await kvPutJson(env, cacheKey, { dateKey: candKey, code, source: 'kis', bars5m, fetchedAt: nowMs }, { expirationTtl: 60 * 60 * 24 });
        return { dateKey: candKey, bars: bars5m, source: 'kis', cached: false };
      }
      // 1분봉 일부만 있어 완성 5분봉 0개 → 더 이전 거래일로 넘어간다
    } catch (e) {
      const msg = String(e?.message || e);
      if (msg.startsWith('kis_credentials_missing')) return null;   // 크레드 없으면 시도 중단(네트워크 호출 0)
      if (msg.startsWith('kis_minute_empty')) continue;             // 휴장일(빈 응답) → 더 이전 거래일
      await kvPutJson(env, cacheKey, { unavailable: true, reason: msg.slice(0, 120), fetchedAt: nowMs }, { expirationTtl: 300 });
      return null;                                                  // HTTP·인증 등 오류 — 이번 틱은 웜업 없음
    }
  }
  await kvPutJson(env, cacheKey, { unavailable: true, reason: 'no_prev_session', fetchedAt: nowMs }, { expirationTtl: 300 });
  return null;
}

/** 1분봉 수집: KIS 당일 분봉(공식) 우선 → 실패 시 네이버 분봉 폴백 */
export async function fetchMinuteBars(code, env, opts = {}) {
  const deps = opts.deps || {};
  let kisErr = null;
  if (deps.skipKis !== true) {
    try {
      return await fetchKisMinuteBars(code, env, opts);
    } catch (e) {
      kisErr = String(e?.message || e).slice(0, 160);
    }
  }
  try {
    const naver = await fetchNaverMinuteBars(code);
    return { ...naver, kisError: kisErr };
  } catch (e) {
    const err = new Error(`minute_bars_unavailable (kis:${kisErr || 'skip'} naver:${String(e?.message || e).slice(0, 120)})`);
    throw err;
  }
}

/** KIS 호가(FHKST01010200) 1호가 스프레드 % — 실패 시 null (F4 fail-closed) */
export async function fetchKisSpreadPct(code, env, { deps = {} } = {}) {
  try {
    const auth = await getKisDataAuth(env, deps);
    if (!auth) return null;
    const url = new URL('/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn', auth.base);
    url.searchParams.set('FID_COND_MRKT_DIV_CODE', 'J');
    url.searchParams.set('FID_INPUT_ISCD', String(code));
    const res = await fetchWithImpl(auth.fetchImpl, url.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${auth.token}`,
        appkey: auth.creds.appKey,
        appsecret: auth.creds.appSecret,
        tr_id: 'FHKST01010200',
        custtype: 'P',
      },
    }, 6000);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || String(data.rt_cd) !== '0') return null;
    const out1 = Array.isArray(data.output1) ? data.output1[0] : data.output1;
    const ask1 = Number(out1?.askp1);
    const bid1 = Number(out1?.bidp1);
    if (!Number.isFinite(ask1) || !Number.isFinite(bid1) || ask1 <= 0 || bid1 <= 0) return null;
    const mid = (ask1 + bid1) / 2;
    if (!(mid > 0)) return null;
    return round3(((ask1 - bid1) / mid) * 100);
  } catch {
    return null;
  }
}

/**
 * F2: 일봉 SMA20 괴리율 % = (현재가 / 일봉 SMA20 − 1) × 100. Yahoo 일봉(3mo) 사용, 완료일 20개(당일 제외).
 * [M2] range=1mo → range=3mo: 연말 휴장 낀 2027-01-04 에 완료 일봉이 20개에 못 미쳐 F2=null 전 종목 차단되는 것을 막는다.
 * 값은 KV 에 일자별 캐시(`paper_candle:daily_sma20:{date}:{code}`). 실패 시 null(F2 fail-closed).
 */
export async function fetchDailySma20Gap(code, quote, env, { nowMs = Date.now(), deps = {} } = {}) {
  const price = positiveNum(quote ? quote.price : null);
  if (!price) return null;
  const dateKey = kstDateKey(nowMs);
  const cacheKey = `${C.DAILY_PREFIX}${dateKey}:${code}`;
  let cached = await kvGetJson(env, cacheKey, null);
  if (!cached || !isNum(cached.sma20)) {
    const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));
    const suffixes = quote?.exchange === 'KS' ? ['.KS'] : (quote?.exchange === 'KQ' ? ['.KQ'] : ['.KQ', '.KS']);
    let sma20 = null;
    for (const suffix of suffixes) {
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(String(code) + suffix)}?range=3mo&interval=1d`;
        const res = await fetchWithImpl(fetchImpl, url, { headers: BROWSER_HEADERS }, 6000);
        if (!res.ok) continue;
        const d = await res.json().catch(() => null);
        const result = d?.chart?.result?.[0];
        const ts = result?.timestamp;
        const closes = result?.indicators?.quote?.[0]?.close;
        if (!Array.isArray(ts) || !Array.isArray(closes)) continue;
        const completed = [];
        for (let k = 0; k < ts.length; k++) {
          const c = closes[k];
          if (!Number.isFinite(c)) continue;
          if (kstDateKey(ts[k] * 1000) === dateKey) continue; // 당일 미완성 일봉 제외
          completed.push(c);
        }
        if (completed.length >= 20) {
          const slice = completed.slice(-20);
          sma20 = avg(slice);
          break;
        }
      } catch { /* 다음 suffix */ }
    }
    if (!isNum(sma20) || sma20 <= 0) return null;
    cached = { sma20: round2(sma20), computedAt: nowMs };
    await kvPutJson(env, cacheKey, cached, { expirationTtl: 60 * 60 * 12 });
  }
  return round2(((price / cached.sma20) - 1) * 100);
}

// ────────────────────────────────────────────────────────────────────────────
// 틱 실행 (KV 원장 로드 → 종목별 평가 → 저장)
// ────────────────────────────────────────────────────────────────────────────
export function defaultTickDeps() {
  return {
    fetchQuote: (code) => fetchNaverQuote(code),
    fetchMinuteBars: (code, env, opts) => fetchMinuteBars(code, env, opts),
    fetchSpreadPct: (code, env, opts) => fetchKisSpreadPct(code, env, opts),
    fetchDailySma20Gap: (code, quote, env, opts) => fetchDailySma20Gap(code, quote, env, opts),
    fetchPrev5mBars: (code, env, opts) => fetchPrevTradingDay5mBars(code, env, opts),
  };
}

export async function loadDayLedger(env, dateKey) {
  const raw = await kvGetJson(env, `${C.LEDGER_PREFIX}${dateKey}`, null);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (!raw.positions || typeof raw.positions !== 'object') raw.positions = {};
    if (!raw.symbols || typeof raw.symbols !== 'object') raw.symbols = {};
    if (!Array.isArray(raw.trades)) raw.trades = [];
    if (!Array.isArray(raw.signals)) raw.signals = [];
    if (!isNum(raw.realizedPnlKrw)) raw.realizedPnlKrw = 0;
    raw.halted = raw.halted === true;
    return raw;
  }
  return null;
}

function parseCodes(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(',');
  const out = [];
  for (const x of arr) {
    const code = String(x || '').trim();
    if (/^\d{6}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out.slice(0, 10);
}

/**
 * POST /api/paper-candle/tick 내부 실행기 — 지정 종목(또는 env.PAPER_CANDLE_CODES) 1회 평가·가상 체결/청산 기록.
 * 실주문 호출 0%. 반환: 요약 JSON.
 */
export async function runPaperCandleTick(env, opts = {}) {
  const started = Date.now();
  const deps = { ...defaultTickDeps(), ...(opts.deps || {}) };
  const nowMs = isNum(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const dateKey = kstDateKey(nowMs);
  const dow = kstDayOfWeek(nowMs);
  const minute = kstMinuteOfDay(nowMs);

  if (opts.ignoreSession !== true) {
    if (dow === 0 || dow === 6) return { ok: true, skipped: 'weekend', date: dateKey, atKst: kstDateTime(nowMs) };
    if (minute < KR_OPEN_MINUTE - 5 || minute > KR_CLOSE_MINUTE) return { ok: true, skipped: 'outside_session', date: dateKey, atKst: kstDateTime(nowMs) };
  }

  let ledger = await loadDayLedger(env, dateKey);
  let isNewLedger = false;
  if (!ledger) { ledger = createDayLedger(dateKey); isNewLedger = true; }

  const requestedCodes = parseCodes(opts.codes != null ? opts.codes : env?.PAPER_CANDLE_CODES);
  const heldCodes = Object.keys(ledger.positions || {});
  const codes = Array.from(new Set([...requestedCodes, ...heldCodes]));
  if (!codes.length) return { ok: true, skipped: 'no_codes', date: dateKey, atKst: kstDateTime(nowMs) };

  const results = [];
  const closedTrades = [];

  for (const code of codes) {
    const errs = [];
    let quote = null;
    try { quote = await deps.fetchQuote(code, env, { nowMs }); } catch (e) { errs.push(`quote:${String(e?.message || e).slice(0, 100)}`); }

    const cacheKey = `${C.BARS_PREFIX}${dateKey}:${code}`;
    const cachedRaw = await kvGetJson(env, cacheKey, null);
    const cachedBars = cachedRaw && Array.isArray(cachedRaw.bars) ? cachedRaw.bars : [];
    // sinceT = 캐시에 있는 마지막 확정봉 시각 — 여기까지 닿으면 페이징을 멈춰 캐시와의 공백을 막는다.
    const sinceT = cachedBars.length ? Number(cachedBars[cachedBars.length - 1].t) : null;

    let bars = cachedBars;
    let source = cachedRaw?.source || 'cache';
    try {
      const fetched = await deps.fetchMinuteBars(code, env, { nowMs, sinceT, quote, deps });
      if (fetched && Array.isArray(fetched.bars) && fetched.bars.length) {
        bars = mergeBars(cachedBars, fetched.bars);
        source = fetched.source || 'unknown';
        if (fetched.kisError) errs.push(`kis_fallback:${String(fetched.kisError).slice(0, 80)}`);
      }
    } catch (e) {
      errs.push(`bars:${String(e?.message || e).slice(0, 120)}`);
    }
    // [Arena 감사 B4] 봉 캐시에는 확정된 봉만 저장한다 — 진행 중(미확정) 봉을 캐시하면 다음 틱의 폴백에서
    //   그 부분 봉이 "확정봉"으로 오인되어 look-ahead 가 된다.
    const cacheableBars = bars.filter((x) => isNum(Number(x.t)) && Number(x.t) + MINUTE_MS <= nowMs);
    const cacheLastT = cacheableBars.length ? cacheableBars[cacheableBars.length - 1].t : null;
    const prevLastT = cachedBars.length ? cachedBars[cachedBars.length - 1].t : null;
    const barsChanged = cacheableBars.length !== cachedBars.length || cacheLastT !== prevLastT;
    if (cacheableBars.length && barsChanged) {
      await kvPutJson(env, cacheKey, { date: dateKey, code, source, updatedAt: nowMs, bars: cacheableBars }, { expirationTtl: 60 * 60 * 48 });
    }

    let spreadPct = null;
    try { spreadPct = await deps.fetchSpreadPct(code, env, { quote, deps }); } catch { spreadPct = null; }
    let dailyGap = null;
    try { dailyGap = await deps.fetchDailySma20Gap(code, quote, env, { nowMs, deps }); } catch { dailyGap = null; }
    // [M1] 직전 거래일 완성 5분봉 웜업(SMA20_5 전용 · 실패 시 null → 기존 동작 그대로)
    let warmup5m = null;
    try {
      const prev = await deps.fetchPrev5mBars(code, env, { nowMs, deps });
      if (prev && Array.isArray(prev.bars) && prev.bars.length) warmup5m = prev.bars;
    } catch { warmup5m = null; }

    const res = processSymbolTick({
      code, name: quote?.name || null, ledger, bars, quote, nowMs,
      spreadPct, dailyMa20GapPct: dailyGap,
      viTriggered: quote?.tradeStopType ? quote.tradeStopType !== 'TRADING' : null,
      warmup5m,
    });
    if (res.action === 'SELL' && res.trade) closedTrades.push(res.trade);
    const { position, trade, ...light } = res;
    results.push({ ...light, source, barsFetched: bars.length, spreadPct, dailyMa20GapPct: dailyGap, mtfWarmupBars: warmup5m ? warmup5m.length : 0, errors: errs });
  }

  ledger.updatedAt = new Date().toISOString();
  await kvPutJson(env, `${C.LEDGER_PREFIX}${dateKey}`, ledger);

  if (isNewLedger) {
    const index = (await kvGetJson(env, C.KEY_LEDGER_INDEX, [])) || [];
    if (!index.includes(dateKey)) {
      index.push(dateKey);
      index.sort();
      await kvPutJson(env, C.KEY_LEDGER_INDEX, index.slice(-400));
    }
    const meta = (await kvGetJson(env, C.KEY_META, null)) || { startedAtMs: nowMs, startedAtKst: kstDateTime(nowMs), tickCount: 0 };
    if (!isNum(meta.startedAtMs)) { meta.startedAtMs = nowMs; meta.startedAtKst = kstDateTime(nowMs); }
    await kvPutJson(env, C.KEY_META, meta);
  }

  if (closedTrades.length) {
    const tradesIndex = (await kvGetJson(env, C.KEY_TRADES_INDEX, [])) || [];
    for (const t of closedTrades) tradesIndex.push(t);
    await kvPutJson(env, C.KEY_TRADES_INDEX, tradesIndex.slice(-500));
  }

  const meta = (await kvGetJson(env, C.KEY_META, null)) || { startedAtMs: nowMs };
  // [M1] 새 규칙(mtfWarmupVersion=1) 관찰 시작 시각 — 게이트 관찰일수는 이 시각부터 센다.
  if (!isNum(meta.mtfWarmupSinceMs)) { meta.mtfWarmupSinceMs = nowMs; meta.mtfWarmupSinceKst = kstDateTime(nowMs); }
  meta.mtfWarmupVersion = C.MTF_WARMUP_VERSION;
  meta.engineVersion = C.VERSION;
  meta.tickCount = (Number(meta.tickCount) || 0) + 1;
  meta.lastTickAtMs = nowMs;
  meta.lastTickAtKst = kstDateTime(nowMs);
  await kvPutJson(env, C.KEY_META, meta);

  const summary = {
    ok: true,
    mode: 'paper_only',
    liveOrderCalls: 0,
    at: nowMs,
    atKst: kstDateTime(nowMs),
    date: dateKey,
    trigger: opts.trigger || 'manual',
    codes,
    results,
    closedTrades: closedTrades.map((t) => ({ id: t.id, code: t.code, pattern: t.pattern, exitReason: t.exitReason, netPnlKrw: t.netPnlKrw, netReturnPct: t.netReturnPct })),
    ledger: {
      realizedPnlKrw: ledger.realizedPnlKrw,
      halted: ledger.halted,
      haltReason: ledger.haltReason,
      openPositions: Object.keys(ledger.positions || {}),
      tradeCount: ledger.trades.length,
    },
    durationMs: Date.now() - started,
  };
  await kvPutJson(env, C.KEY_LAST_TICK, summary);
  return summary;
}

// ────────────────────────────────────────────────────────────────────────────
// 통계 · 검증 게이트
// ────────────────────────────────────────────────────────────────────────────
function sumBy(arr, fn) { let s = 0; for (const x of arr) s += Number(fn(x)) || 0; return s; }

/** 라운드트립 목록 → 승률·PF·MDD·기대값·스트레스 지표 */
export function computeStats(trades) {
  const list = Array.isArray(trades) ? trades.filter((t) => t && typeof t === 'object' && isNum(Number(t.netPnlKrw))) : [];
  const sorted = [...list].sort((a, b) => (Number(a.exitAtMs) || 0) - (Number(b.exitAtMs) || 0));
  const n = sorted.length;
  if (!n) {
    return {
      trades: 0, wins: 0, losses: 0, winRatePct: 0, grossProfitKrw: 0, grossLossKrw: 0, netPnlKrw: 0,
      profitFactor: null, profitFactorInfinite: false, expectancyKrw: 0, expectancyPct: 0,
      maxDrawdownKrw: 0, avgHoldMinutes: null, totalCostKrw: 0, totalSlippageKrw: 0,
      stress: { netSlip2Total: 0, netAll2Total: 0, pfSlip2: null, pfAll2: null, pfSlip2Infinite: false, pfAll2Infinite: false, pass: false },
      byExitReason: {}, byPattern: {}, entryDays: 0,
    };
  }
  let wins = 0, losses = 0, gp = 0, gl = 0;
  let slip2Gp = 0, slip2Gl = 0, all2Gp = 0, all2Gl = 0, slip2Net = 0, all2Net = 0;
  let cum = 0, peak = 0, maxDD = 0;
  for (const t of sorted) {
    const net = Number(t.netPnlKrw);
    const gross = Number(t.grossPnlKrw) || 0;
    const slip = Number(t.slippageKrw) || 0;
    const fee = Number(t.feeKrw) || 0;
    const tax = Number(t.taxKrw) || 0;
    const cost = Number(t.costKrw) || (slip + fee + tax);
    const netSlip2 = gross - 2 * slip - fee - tax;
    const netAll2 = gross - 2 * cost;
    slip2Net += netSlip2; all2Net += netAll2;
    if (netSlip2 > 0) slip2Gp += netSlip2; else if (netSlip2 < 0) slip2Gl += -netSlip2;
    if (netAll2 > 0) all2Gp += netAll2; else if (netAll2 < 0) all2Gl += -netAll2;
    if (net > 0) { wins++; gp += net; } else { losses++; gl += Math.max(0, -net); }
    cum += net;
    if (cum > peak) peak = cum;
    const dd = cum - peak;
    if (dd < maxDD) maxDD = dd;
  }
  const pf = gl > 0 ? round3(gp / gl) : null;
  const pfInf = gl === 0 && gp > 0;
  const pfSlip2 = slip2Gl > 0 ? round3(slip2Gp / slip2Gl) : null;
  const pfAll2 = all2Gl > 0 ? round3(all2Gp / all2Gl) : null;
  const pfSlip2Inf = slip2Gl === 0 && slip2Gp > 0;
  const pfAll2Inf = all2Gl === 0 && all2Gp > 0;
  const stressPass = (pfSlip2Inf || (pfSlip2 != null && pfSlip2 > 1.0)) && (pfAll2Inf || (pfAll2 != null && pfAll2 > 1.0));

  const byExitReason = {}, byPattern = {};
  for (const t of sorted) {
    const er = t.exitReason || 'UNKNOWN';
    byExitReason[er] = byExitReason[er] || { count: 0, netPnlKrw: 0 };
    byExitReason[er].count += 1; byExitReason[er].netPnlKrw += Number(t.netPnlKrw) || 0;
    const pt = t.pattern || 'UNKNOWN';
    byPattern[pt] = byPattern[pt] || { count: 0, netPnlKrw: 0, wins: 0 };
    byPattern[pt].count += 1; byPattern[pt].netPnlKrw += Number(t.netPnlKrw) || 0;
    if (Number(t.netPnlKrw) > 0) byPattern[pt].wins += 1;
  }
  const entryDays = new Set(sorted.map((t) => t.date || (isNum(Number(t.exitAtMs)) ? kstDateKey(Number(t.exitAtMs)) : null)).filter(Boolean)).size;
  const holds = sorted.map((t) => Number(t.holdMinutes)).filter((x) => Number.isFinite(x));

  return {
    trades: n,
    wins,
    losses,
    winRatePct: round2((wins / n) * 100),
    grossProfitKrw: gp,
    grossLossKrw: gl,
    netPnlKrw: round2(sumBy(sorted, (t) => t.netPnlKrw)),
    profitFactor: pf,
    profitFactorInfinite: pfInf,
    expectancyKrw: round2(sumBy(sorted, (t) => t.netPnlKrw) / n),
    expectancyPct: round2(sumBy(sorted, (t) => t.netReturnPct) / n),
    maxDrawdownKrw: round2(maxDD),
    avgHoldMinutes: holds.length ? round1(avg(holds)) : null,
    totalCostKrw: sumBy(sorted, (t) => t.costKrw),
    totalSlippageKrw: sumBy(sorted, (t) => t.slippageKrw),
    stress: { netSlip2Total: round2(slip2Net), netAll2Total: round2(all2Net), pfSlip2, pfAll2, pfSlip2Infinite: pfSlip2Inf, pfAll2Infinite: pfAll2Inf, pass: stressPass },
    byExitReason,
    byPattern,
    entryDays,
    firstTradeAtMs: Number(sorted[0].exitAtMs) || null,
    lastTradeAtMs: Number(sorted[sorted.length - 1].exitAtMs) || null,
  };
}

/** 검증 게이트 진행도(G1~G7) — 자동 판정 가능한 G1·G3·G4·G5 와 수동 항목(G2·G6·G7) 구분 */
export function computeGateProgress({ trades, ledgerDates = [], meta = null, nowMs = Date.now() }) {
  const stats = computeStats(trades);
  const dates = Array.from(new Set(Array.isArray(ledgerDates) ? ledgerDates.filter(Boolean) : [])).sort();
  const startMs = isNum(Number(meta?.startedAtMs)) ? Number(meta.startedAtMs) : (dates.length ? kstDateKeyToMs(dates[0]) : null);
  const observationDays = isNum(startMs) ? Math.max(0, Math.floor((nowMs - startMs) / (24 * HOUR_MS)) + 1) : 0;
  const tradesTarget = C.GATE_TRADES;
  const entryDaysTarget = C.GATE_ENTRY_DAYS;
  const obsTarget = C.GATE_OBSERVATION_DAYS;

  const g1Sample = (observationDays >= obsTarget || stats.trades >= tradesTarget) && stats.entryDays >= entryDaysTarget;
  const g3AssumptionsOk = true; // 체결 가정은 엔진이 강제(신호봉 종가 ± 슬리피지 + 수수료 + 세금)
  const pfOk = stats.profitFactorInfinite || (stats.profitFactor != null && stats.profitFactor >= C.GATE_MIN_PF);
  const g4Perf = stats.trades > 0 && stats.expectancyKrw > 0 && pfOk && stats.maxDrawdownKrw >= C.GATE_MAX_DD_KRW;
  const g5Stress = stats.trades > 0 && stats.stress.pass === true;

  const checks = {
    G1: { pass: g1Sample, label: `표본: 거래 ${stats.trades}/${tradesTarget}건 · 진입일 ${stats.entryDays}/${entryDaysTarget}일 · 관찰 ${observationDays}/${obsTarget}일` },
    G2: { pass: null, label: '기록 위생(신호 누락률 < 5%) — 수동 점검' },
    G3: { pass: g3AssumptionsOk, label: '체결 가정: 신호봉 종가 ± 슬리피지 0.10% + 수수료 0.015%×2 + 세금 0.18%' },
    G4: { pass: g4Perf, label: `성과: 기대값 ${stats.expectancyKrw}원 · PF ${stats.profitFactorInfinite ? 'INF' : (stats.profitFactor ?? '—')} (≥ ${C.GATE_MIN_PF}) · 최대DD ${stats.maxDrawdownKrw}원 (≥ ${C.GATE_MAX_DD_KRW})` },
    G5: { pass: g5Stress, label: `스트레스: 슬리피지 2배 PF ${stats.stress.pfSlip2Infinite ? 'INF' : (stats.stress.pfSlip2 ?? '—')} · 총비용 2배 PF ${stats.stress.pfAll2Infinite ? 'INF' : (stats.stress.pfAll2 ?? '—')} (> 1.0)` },
    G6: { pass: null, label: '통계: 거래 ≥ 30건 · 부트스트랩/MC p ≤ 0.05 · 양(+)폴드 ≥ 50% — 수동 점검' },
    G7: { pass: null, label: '기준선: 랜덤 진입 대비 백분위 ≥ 95% — 수동 점검' },
  };

  let status = 'COLLECTING';
  if (!g1Sample) status = 'COLLECTING';
  else if (g4Perf && g5Stress) status = 'GATE_PASS_PENDING_REVIEW';
  else status = 'QUARANTINE';

  return {
    trades: stats.trades,
    tradesTarget,
    entryDays: stats.entryDays,
    entryDaysTarget,
    observationDays,
    observationDaysTarget: obsTarget,
    progressLabel: `${stats.trades}/${tradesTarget}건 · ${stats.entryDays}/${entryDaysTarget}일 · ${observationDays}/${obsTarget}일`,
    checks,
    automatedPass: g1Sample && g3AssumptionsOk && g4Perf && g5Stress,
    status,
    note: '표본 미달 결과는 참고용이며 ADOPT 표기 금지 · 파라미터는 관찰 개시 후 조정 금지',
  };
}

// ────────────────────────────────────────────────────────────────────────────
// HTTP 핸들러
// ────────────────────────────────────────────────────────────────────────────
function timingSafeStringEqual(a, b) {
  const sa = String(a || ''), sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

/**
 * GET /api/paper-candle/status — 가상 원장·승률·PF·MDD·검증 게이트 진행도 (읽기 전용)
 */
export async function handlePaperCandleStatus(request, env, jsonResponse) {
  const nowMs = Date.now();
  const dateKey = kstDateKey(nowMs);
  const [ledgerDatesRaw, tradesRaw, todayLedger, lastTick, meta] = await Promise.all([
    kvGetJson(env, C.KEY_LEDGER_INDEX, []),
    kvGetJson(env, C.KEY_TRADES_INDEX, []),
    loadDayLedger(env, dateKey),
    kvGetJson(env, C.KEY_LAST_TICK, null),
    kvGetJson(env, C.KEY_META, null),
  ]);
  const ledgerDates = Array.isArray(ledgerDatesRaw) ? ledgerDatesRaw : [];
  const trades = Array.isArray(tradesRaw) ? tradesRaw : [];
  const stats = computeStats(trades);
  // [M1] 게이트는 mtfWarmupVersion=1 코호트만 집계 — v1.0.0(웜업 없음) 기록 2건과 합산 금지.
  const cohortTrades = trades.filter((t) => Number(t?.mtfWarmupVersion) === C.MTF_WARMUP_VERSION);
  const legacyTradesExcluded = trades.length - cohortTrades.length;
  const gateMeta = meta && isNum(Number(meta.mtfWarmupSinceMs)) ? { ...meta, startedAtMs: meta.mtfWarmupSinceMs } : meta;
  const gate = computeGateProgress({ trades: cohortTrades, ledgerDates, meta: gateMeta, nowMs });

  const openPositions = todayLedger ? Object.values(todayLedger.positions || {}).map((p) => ({
    id: p.id, code: p.code, name: p.name, pattern: p.pattern, qty: p.qty, signalClose: p.signalClose,
    entryPrice: p.entryPrice, entryAtKst: isNum(p.entryAtMs) ? kstDateTime(p.entryAtMs) : null,
    hardStopPrice: p.hardStopPrice, maxPrice: p.maxPrice, minPrice: p.minPrice,
  })) : [];

  return jsonResponse({
    ok: true,
    mode: 'paper_only',
    engine: 'paper-candle',
    version: C.VERSION,
    ruleset: {
      engineVersion: C.VERSION,
      mtfWarmupVersion: C.MTF_WARMUP_VERSION,
      gateCohort: `mtfWarmupVersion=${C.MTF_WARMUP_VERSION}`,
      cohortTrades: cohortTrades.length,
      legacyTradesExcluded,
      note: 'M1(전일 5분봉 웜업) 이전 v1.0.0 기록은 새 규칙 게이트에서 제외 — 합산 금지',
    },
    nowKst: kstDateTime(nowMs),
    date: dateKey,
    isolation: { kvPrefix: C.KV_PREFIX, liveOrderCalls: 0, realAccountTouched: false, realTradeEngineUnchanged: true },
    config: {
      slippagePctPerSide: C.SLIPPAGE_PCT,
      feePctPerSide: C.FEE_PCT,
      sellTaxPct: C.SELL_TAX_PCT,
      hardStopPct: C.HARD_STOP_PCT,
      forceExitKst: '15:20',
      entryWindowKst: '09:05 ~ 15:00 (t < 15:00)',
      maxChangePct: C.MAX_CHANGE_PCT,
      maxSpreadPct: C.MAX_SPREAD_PCT,
      minTradingValueKrw: C.MIN_TRADING_VALUE_KRW,
      cooldownMinutes: C.COOLDOWN_MINUTES,
      maxEntriesPerSymbol: C.MAX_ENTRIES_PER_SYMBOL,
      dailyLossLimitKrw: C.DAILY_LOSS_LIMIT_KRW,
      positionSizeKrw: [C.MIN_POSITION_KRW, C.MAX_POSITION_KRW],
      mtfWarmupVersion: C.MTF_WARMUP_VERSION,
      prev5mLookbackDays: C.PREV_5M_LOOKBACK_DAYS,
    },
    today: {
      date: dateKey,
      realizedPnlKrw: todayLedger ? todayLedger.realizedPnlKrw : 0,
      halted: todayLedger ? todayLedger.halted === true : false,
      haltedAtKst: todayLedger && isNum(todayLedger.haltedAtMs) ? kstDateTime(todayLedger.haltedAtMs) : null,
      haltReason: todayLedger ? todayLedger.haltReason : null,
      openPositions,
      trades: todayLedger ? todayLedger.trades : [],
      signalCount: todayLedger ? todayLedger.signals.length : 0,
    },
    stats: {
      ...stats,
      recentTrades: [...trades].sort((a, b) => (Number(b.exitAtMs) || 0) - (Number(a.exitAtMs) || 0)).slice(0, 20),
    },
    gate,
    ledgerDays: ledgerDates.length,
    lastTick: lastTick ? { atKst: lastTick.atKst, trigger: lastTick.trigger, codes: lastTick.codes, results: lastTick.results, closedTrades: lastTick.closedTrades, durationMs: lastTick.durationMs } : null,
    meta: meta ? { startedAtKst: meta.startedAtKst || null, tickCount: meta.tickCount || 0, lastTickAtKst: meta.lastTickAtKst || null, mtfWarmupVersion: isNum(meta.mtfWarmupVersion) ? meta.mtfWarmupVersion : null, mtfWarmupSinceKst: meta.mtfWarmupSinceKst || null } : null,
    updatedAt: new Date(nowMs).toISOString(),
  });
}

/**
 * POST /api/paper-candle/tick — PIN 인증(JWT) 또는 내부 크론 트리거(X-Paper-Candle-Cron: env.PAPER_CANDLE_CRON_TOKEN) 전용.
 * 지정 종목 1회 평가·가상 체결/청산 기록. 실주문 0%.
 */
export async function handlePaperCandleTick(request, env, jsonResponse, depsOverride = null) {
  const cronHeader = request.headers.get('X-Paper-Candle-Cron') || '';
  let authMode = 'none';
  if (cronHeader) {
    const expected = String(env?.PAPER_CANDLE_CRON_TOKEN || '').trim();
    if (!expected || !timingSafeStringEqual(cronHeader, expected)) {
      return jsonResponse({ ok: false, error: 'cron_token_invalid', message: '내부 크론 트리거 토큰이 올바르지 않습니다.' }, 401);
    }
    authMode = 'cron';
  } else {
    // PIN 잠금 활성 + 유효 JWT 필수 (checkPinEnabled: 미설정 428 · 손상 503 · JWT 불일치 401 — fail-closed)
    const pin = await checkPinEnabled(env, request);
    if (!pin.ok) return jsonResponse(pin.body, pin.status);
    authMode = 'pin';
  }

  let body = {};
  try {
    const text = await request.text();
    if (text.length > 4096) return jsonResponse({ ok: false, error: 'payload_too_large' }, 413);
    if (text) body = JSON.parse(text);
  } catch { return jsonResponse({ ok: false, error: 'invalid_json' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonResponse({ ok: false, error: 'invalid_json' }, 400);

  const codes = body.codes != null ? parseCodes(body.codes) : null;
  if (body.codes != null && (!Array.isArray(body.codes) || body.codes.length === 0 || codes.length === 0)) {
    return jsonResponse({ ok: false, error: 'invalid_codes', message: 'codes 는 6자리 종목코드 배열이어야 합니다.' }, 400);
  }

  const out = await runPaperCandleTick(env, { codes: codes || undefined, trigger: `http_${authMode}`, deps: depsOverride || undefined });
  return jsonResponse({ ...out, authMode });
}
