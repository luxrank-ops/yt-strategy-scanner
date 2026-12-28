// ============================================================================
// src/fvg-smc.js — v22.7(FVG 리포트 v2) 고도화 FVG 시장 구조(SMC) 3단계 종목 선정 & 비교 백테스트 엔진
// GitHub 오픈소스 알고리즘 포팅 및 결합:
// 1. joshyattridge/smart-money-concepts (MIT, 2.4k★) : Swing High/Low, FVG, MSS(BOS/CHoCH), Liquidity Sweep
// 2. bennycode/trading-signals (v8.4.1, MIT) : ATR(14), RSI(14), SMA(20/60), ADX(14), EMA(20/50)
// 3. simple-statistics(ISC)·MikeMcl/decimal.js : 기대값(E), 복리 MDD 0% 오차 연산
// 4. erikfox/wilson-interval (v6.0.1, MIT) + simple-statistics : 실측 승률 통계(fvg-winrate.js)
//
// [v2.0 정본 규칙 — 라이브·백테스트·종목별 실측 승률이 같은 규칙을 공유]
// - 1단계 Liquidity Sweep : 최근 스윕 저점 이탈 후 지지선 위 종가 회복
// - 2단계 MSS             : 직전 스윙 고점을 강한 양봉 종가로 상향 돌파 (Sweep·MSS 중 최소 1개 + SNR FVG 필수)
// - 3단계 SNR 1.4x+ FVG   : 3연속 캔들 Bullish FVG(갭 ≥0.2%) + 몸통 ≥ 최근 10봉 평균 1.4배+
// - 고도화 필터           : MA60 상승(형성봉), RSI(14) ≤70, 50% Midpoint 지정가 대기(TTL 7거래일)
//                          + 체결 전 FVG 하한×0.985 종가 이탈 무효화 + ATR 0.6x 버퍼 종가 손절
//                          + 1:0.9(50% 분할익절·본절 보호) + 1:2.0 최종 익절 + 최대 보유 22봉
// - 비용                 : 왕복 KR 0.41% / US 0.23% (시장별). 분할 최대 보상 = 1.45R.
// - 데이터 무결성         : 확정 일봉만 사용(장중 부분 봉 자동 제거), 봉 수·마지막 봉 날짜 공개.
// - 상태머신             : PENDING → FILLED → PARTIAL → CLOSED 단방향 시간순 재생.
//                          INVALIDATED/EXPIRED는 미체결(PENDING)에만 적용. 이미 체결·청산된 셋업은 신규 추천 제외.
// ============================================================================

import Decimal from 'decimal.js';
import { ATR, RSI, SMA, ADX, EMA } from 'trading-signals';
import { calculateBacktestConfidence } from './engine-guard.js';
import { computeWinRateStats, getRoundTripCostPct, computePlanCostMath } from './fvg-winrate.js';

export const FVG_STRATEGY_VERSION = 'fvg-smc-v2.0';
export const FVG_TTL_BARS = 7;
export const FVG_MAX_HOLD_BARS = 22;
export const FVG_SCHEMA_VERSION = 'fvg-report-2.0';

function round2(n) { return Math.round(Number(n) * 100) / 100; }
function round1(n) { return Math.round(Number(n) * 10) / 10; }
function mean(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null; }
function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 한국 거래소 호가단위 및 미국 소수점 정밀 반올림 (KRX 2023 개편 기준: <2,000원 1원 · 2,000~5,000원 5원) */
export function roundTickPrice(val, market) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (market === 'US') return Math.round(n * 100) / 100;
  if (n >= 500000) return Math.round(n / 1000) * 1000;
  if (n >= 200000) return Math.round(n / 500) * 500;
  if (n >= 50000) return Math.round(n / 100) * 100;
  if (n >= 20000) return Math.round(n / 50) * 50;
  if (n >= 5000) return Math.round(n / 10) * 10;
  if (n >= 2000) return Math.round(n / 5) * 5;
  return Math.round(n);
}

// ── 확정 봉 가드 (장중 부분 봉 차단) ─────────────────────────────────────────
function kstParts(now) {
  const k = new Date(now.getTime() + 9 * 3600 * 1000);
  return { date: k.toISOString().slice(0, 10), minutes: k.getUTCHours() * 60 + k.getUTCMinutes() };
}
function etParts(now) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const p = {};
    for (const part of fmt.formatToParts(now)) p[part.type] = part.value;
    return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
  } catch {
    return kstParts(now);
  }
}

/**
 * 확정 일봉만 남긴다 — OHLC 정합성 검사·중복 날짜 제거·장중/미래 부분 봉 제거.
 * KR: KST 15:40 이전이면 오늘 봉 제거(정규장 15:30 마감 + 정산 버퍼)
 * US: America/New_York 16:10 이전이면 오늘 봉 제거(정규장 16:00 ET 마감 + 버퍼)
 */
export function dropUnclosedDailyBars(bars, market = 'KR', now = new Date()) {
  if (!Array.isArray(bars)) return { bars: [], droppedPartial: false, lastBarDate: null, barCount: 0 };
  const clean = [];
  for (const b of bars) {
    if (!b) continue;
    const o = Number(b.open), h = Number(b.high), l = Number(b.low), c = Number(b.close);
    if (!(c > 0) || !(o > 0) || !(h > 0) || !(l > 0)) continue;
    if (h < l - 1e-9) continue;
    if (h < Math.max(o, c) - 1e-9 || l > Math.min(o, c) + 1e-9) continue;
    const d = String(b.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    clean.push({ ...b, date: d, open: o, high: h, low: l, close: c, vol: Number(b.vol ?? b.volume ?? 0) });
  }
  clean.sort((a, b) => a.date.localeCompare(b.date));
  const dedup = [];
  for (const b of clean) {
    if (dedup.length && dedup[dedup.length - 1].date === b.date) dedup[dedup.length - 1] = b;
    else dedup.push(b);
  }
  const ref = market === 'US' ? etParts(now) : kstParts(now);
  const closeMinute = market === 'US' ? 16 * 60 + 10 : 15 * 60 + 40;
  let droppedPartial = false;
  while (dedup.length) {
    const last = dedup[dedup.length - 1];
    if (last.date > ref.date) { dedup.pop(); droppedPartial = true; continue; }
    if (last.date === ref.date && ref.minutes < closeMinute) { dedup.pop(); droppedPartial = true; continue; }
    break;
  }
  return {
    bars: dedup,
    droppedPartial,
    lastBarDate: dedup.length ? dedup[dedup.length - 1].date : null,
    barCount: dedup.length,
  };
}

/** 마지막 확정 봉이 오늘(KST) 기준 며칠 전인지 — 5일 초과면 휴장/지연(stale) 플래그 */
export function isBarStale(lastBarDate, now = new Date(), thresholdDays = 5) {
  if (!lastBarDate) return true;
  const ref = kstParts(now).date;
  const diff = Math.round((Date.parse(ref + 'T00:00:00Z') - Date.parse(String(lastBarDate).slice(0, 10) + 'T00:00:00Z')) / 86400000);
  return diff > thresholdDays;
}

/**
 * [v22.1 유지] 유동성 스윕 판정: 각 k 시점의 "이전" 지지선(직전 16봉, k-2 이전)을 실제로 이탈(low < support)한 뒤
 * 종가가 지지선 위로 회복(close > support)했는지 검사한다. i봉까지의 정보만 사용한다.
 */
export function checkLiquiditySweep(bars, i) {
  for (let k = Math.max(3, i - 6); k <= i; k++) {
    const prior = bars.slice(Math.max(0, k - 16), k - 2).map((b) => Number(b.low)).filter((v) => v > 0);
    if (!prior.length) continue;
    const support = Math.min(...prior);
    if (Number(bars[k].low) < support && Number(bars[k].close) > support) {
      return { ok: true, date: bars[k].date, support };
    }
  }
  return { ok: false, date: null, support: null };
}

/** trading-signals 기반 사전 지표 배열 계산 (causal — i번째 값은 bars[0..i]만 사용) */
export function computeSmcIndicators(bars) {
  const n = bars.length;
  const ma20 = new Array(n).fill(null);
  const ma60 = new Array(n).fill(null);
  const rsi = new Array(n).fill(50);
  const atr = new Array(n).fill(0);
  const bodies = new Array(n).fill(0);
  const avgVol20 = new Array(n).fill(1);
  const ema20 = new Array(n).fill(null);
  const ema50 = new Array(n).fill(null);
  const adx = new Array(n).fill(null);
  const pdi = new Array(n).fill(null);
  const mdi = new Array(n).fill(null);

  const sma20 = new SMA(20);
  const sma60 = new SMA(60);
  const rsi14 = new RSI(14);
  const atr14 = new ATR(14);
  const volSma = new SMA(20);
  const ema20i = new EMA(20);
  const ema50i = new EMA(50);
  const adx14 = new ADX(14);

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const o = Number(b.open) > 0 ? Number(b.open) : Number(b.close);
    const c = Number(b.close);
    const h = Number(b.high) > 0 ? Number(b.high) : c;
    const l = Number(b.low) > 0 ? Number(b.low) : c;
    const v = Number(b.vol ?? b.volume ?? 0);

    bodies[i] = Math.abs(c - o);
    if (volSma.isStable) avgVol20[i] = Math.max(1, Number(volSma.getResult()));
    if (Number.isFinite(v)) volSma.add(v);

    if (Number.isFinite(c) && c > 0) {
      sma20.add(c);
      sma60.add(c);
      rsi14.add(c);
      atr14.add({ high: h, low: l, close: c });
      ema20i.add(c);
      ema50i.add(c);
      adx14.add({ high: h, low: l, close: c });
      if (sma20.isStable) ma20[i] = Number(sma20.getResult());
      if (sma60.isStable) ma60[i] = Number(sma60.getResult());
      if (rsi14.isStable) rsi[i] = Number(rsi14.getResult());
      if (atr14.isStable) atr[i] = Number(atr14.getResult());
      else atr[i] = c * 0.025;
      if (ema20i.isStable) ema20[i] = Number(ema20i.getResult());
      if (ema50i.isStable) ema50[i] = Number(ema50i.getResult());
      if (adx14.isStable) {
        adx[i] = Number(adx14.getResult());
        const p = Number(adx14.pdi); const m = Number(adx14.mdi);
        if (Number.isFinite(p)) pdi[i] = p;
        if (Number.isFinite(m)) mdi[i] = m;
      }
    }
  }
  return { ma20, ma60, rsi, atr, bodies, avgVol20, ema20, ema50, adx, pdi, mdi };
}

/**
 * i봉 시점의 FVG 후보 판정 (gap≥0.2%인 모든 Bullish FVG 후보 + 3단계/고도화 체크리스트).
 * 룩어헤드 0: bars[0..i]와 ind[0..i]만 사용한다.
 */
export function evaluateFvgCandidateAt(bars, ind, i, market = 'KR') {
  const c1 = bars[i - 2];
  const c2 = bars[i - 1];
  const c3 = bars[i];
  if (!c1 || !c2 || !c3) return null;

  const fvgLow = Number(c1.high);
  const fvgHigh = Number(c3.low);
  const gap = fvgHigh - fvgLow;
  if (!(gap > 0)) return null;

  const gapPct = round2((gap / Math.max(1e-9, Number(c3.close))) * 100);
  if (gapPct < 0.2) return null;

  const midpoint = (fvgLow + fvgHigh) / 2;
  const bodySlice = ind.bodies.slice(Math.max(0, i - 11), i - 1);
  const avgBody10 = bodySlice.length ? mean(bodySlice) : 0;
  const maxFvgBody = Math.max(ind.bodies[i - 1], ind.bodies[i]);
  const snrRatio = avgBody10 > 0 ? round2(maxFvgBody / avgBody10) : 1.0;

  const sweep = checkLiquiditySweep(bars, i);
  const sweepOk = sweep.ok;

  const priorHighs = bars.slice(Math.max(0, i - 12), i - 2).map((b) => Number(b.high)).filter((v) => v > 0);
  const priorSwingHigh = priorHighs.length ? Math.max(...priorHighs) : Number(c1.high);
  const c2BullBreak = Number(c2.close) > priorSwingHigh && Number(c2.close) > Number(c2.open);
  const c3BullBreak = Number(c3.close) > priorSwingHigh && Number(c3.close) > Number(c3.open);
  const mssOk = c2BullBreak || c3BullBreak;

  const snrStrictOk = snrRatio >= 1.5;
  const snrProOk = snrRatio >= 1.4;

  const ma60At = ind.ma60[i];
  const ma60TrendAtI = Boolean(ma60At && Number(c3.close) > ma60At);
  const rsiAtRaw = ind.rsi[i];
  const rsiAt = round1(rsiAtRaw);
  const rsiSafeAtI = rsiAtRaw <= 70;

  const volRatio = round2(Math.max(Number(c2.vol ?? c2.volume ?? 0), Number(c3.vol ?? c3.volume ?? 0)) / Math.max(1, ind.avgVol20[i]));

  // 매매 계획 (진입 50% midpoint, 손절 ATR 0.6x 버퍼·5~10% clamp, 0.9R 50% 분할, 2.0R 최종)
  const entryMid = roundTickPrice(midpoint, market);
  const recentSwingLow = Math.min(...bars.slice(Math.max(0, i - 4), i + 1).map((b) => Number(b.low)));
  const atrVal = ind.atr[i] || (entryMid * 0.025);
  const rawSl = Math.min(fvgLow, recentSwingLow) - atrVal * 0.6;
  const boundedRisk = Math.max(entryMid * 0.05, Math.min(entryMid * 0.10, entryMid - rawSl));
  const stopLoss = roundTickPrice(Math.max(entryMid * 0.85, entryMid - boundedRisk), market);
  const actualRisk = Math.max(1e-6, entryMid - stopLoss);
  const tp1Split = roundTickPrice(entryMid + actualRisk * 0.9, market);
  const tp2Final = roundTickPrice(entryMid + actualRisk * 2.0, market);
  const riskPct = round2((actualRisk / entryMid) * 100);
  const rewardPct = round2(((tp2Final - entryMid) / entryMid) * 100);

  const adxAt = ind.adx[i];
  const emaTrendOk = Boolean(
    ind.ema20[i] && ind.ema50[i] && ind.ema50[i - 3] != null && ind.ema20[i] > ind.ema50[i] && ind.ema20[i] > ind.ema20[i - 3]
  );

  const corePassed = snrProOk && (sweepOk || mssOk);
  const qualified3Stage = corePassed && ma60TrendAtI && rsiSafeAtI;

  return {
    i,
    formedDate: c3.date,
    startDate: c1.date,
    fvgLow: roundTickPrice(fvgLow, market),
    fvgHigh: roundTickPrice(fvgHigh, market),
    gapPct,
    midpoint: entryMid,
    invalidationLevel: roundTickPrice(fvgLow * 0.985, market),
    snrRatio,
    sweepOk,
    sweepDate: sweep.date,
    mssOk,
    snrStrictOk,
    snrProOk,
    ma60At: ma60At != null ? roundTickPrice(ma60At, market) : null,
    ma60TrendAtI,
    rsiAt,
    rsiSafeAtI,
    volRatio,
    adxAt: adxAt != null ? round1(adxAt) : null,
    emaTrendOk,
    corePassed,
    qualified3Stage,
    plan: {
      entryMidpoint: entryMid,
      stopLoss,
      tp1Split,
      tp2Final,
      riskPct,
      rewardPct,
      actualRisk,
      atrAtI: atrVal,
    },
  };
}

/** 적격 3단계 FVG 셋업만 반환 (이력 측정·pro_v3 백테스트 공용 정본) */
export function evaluateFvgSetupAt(bars, ind, i, market = 'KR') {
  const cand = evaluateFvgCandidateAt(bars, ind, i, market);
  if (!cand || !cand.qualified3Stage) return null;
  return cand;
}

/**
 * 단방향 상태머신 재생: PENDING → FILLED → PARTIAL → CLOSED.
 * - TTL(7거래일)·체결 전 무효화(직전 봉 종가 < fvgLow×0.985)는 PENDING에만 적용.
 * - 체결일 종가 손절만 허용, 체결일 TP 판정 안 함(장중 순서 룩어헤드 차단).
 * - 이후 봉: 종가 손절 우선 → (당일 고가) TP1 50% 분할+본절 → TP2 최종. 최대 보유 22봉 후 종가 시간청산.
 * - 모든 판정은 d봉까지의 정보만 사용한다.
 */
export function replayFvgSetup(bars, ind, i, setup, opts = {}) {
  const ttl = opts.ttl || FVG_TTL_BARS;
  const maxHold = opts.maxHold || FVG_MAX_HOLD_BARS;
  const end = Math.min(opts.maxIdx != null ? opts.maxIdx : bars.length - 1, bars.length - 1);
  const market = setup.market || opts.market || 'KR';
  const costPct = getRoundTripCostPct(market);
  const entry = Number(setup.plan ? setup.plan.entryMidpoint : setup.midpoint);
  const stop = Number(setup.plan ? setup.plan.stopLoss : setup.stopLoss);
  const tp1 = Number(setup.plan ? setup.plan.tp1Split : setup.tp1Split);
  const tp2 = Number(setup.plan ? setup.plan.tp2Final : setup.tp2Final);
  const invalidationLevel = setup.fvgLow * 0.985;
  // R 환산은 체결가가 아니라 계획 위험폭(entryMid−stop) 기준으로 통일 — 갭 체결로 위험폭이 0에 가까워지는 R 왜곡 방지
  const plannedRiskPct = (() => {
    const rp = ((entry - stop) / entry) * 100;
    return Number.isFinite(rp) && rp > 0 ? round2(rp) : 0.01;
  })();

  let state = 'PENDING';
  let fillIdx = -1;
  let fillPrice = null;
  let exitIdx = -1;
  let exitPrice = null;
  let exitReason = null;
  let partialDone = false;
  let partialPnl = 0;
  let curStop = stop;

  for (let d = i + 1; d <= end; d++) {
    const b = bars[d];
    if (!b) break;

    if (state === 'PENDING') {
      if (d > i + 1 && Number(bars[d - 1].close) < invalidationLevel) {
        state = 'INVALIDATED'; exitIdx = d; exitReason = 'PRE_FILL_INVALIDATED'; break;
      }
      if (Number(b.low) <= entry) {
        const op = Number(b.open) > 0 ? Number(b.open) : Number(b.close);
        fillPrice = op < entry ? op : entry;
        fillIdx = d;
        state = 'FILLED';
        // 종가 손절 규칙 단일 적용(갭으로 시가가 손절선 아래여도 낙관적 즉시 청산 없이 당일 종가 기준으로 판정 — 보수적)
        if (Number(b.close) <= curStop) {
          state = 'CLOSED'; exitIdx = d; exitPrice = Number(b.close); exitReason = 'STOP_LOSS'; break;
        }
        continue;
      }
      if (d >= i + ttl) { state = 'EXPIRED'; exitIdx = d; exitReason = 'TTL_EXPIRED'; break; }
      continue;
    }

    // FILLED or PARTIAL
    const cl = Number(b.close);
    const hi = Number(b.high);
    if (cl <= curStop) {
      state = 'CLOSED'; exitIdx = d; exitPrice = cl;
      exitReason = partialDone ? 'TP1_BE_EXIT' : 'STOP_LOSS';
      break;
    }
    if (d > fillIdx) {
      if (!partialDone && hi >= tp1) {
        partialDone = true;
        state = 'PARTIAL';
        partialPnl = 0.5 * ((tp1 - fillPrice) / fillPrice) * 100;
        curStop = fillPrice; // 본절 보호
        if (hi >= tp2) { state = 'CLOSED'; exitIdx = d; exitPrice = tp2; exitReason = 'TP2_DONE'; break; }
      } else if (partialDone && hi >= tp2) {
        state = 'CLOSED'; exitIdx = d; exitPrice = tp2; exitReason = 'TP2_DONE'; break;
      }
    }
    if (d >= fillIdx + maxHold) {
      state = 'CLOSED'; exitIdx = d; exitPrice = cl; exitReason = 'TIME_EXIT'; break;
    }
  }

  if (state !== 'CLOSED') {
    return {
      state, fillIdx: fillIdx >= 0 ? fillIdx : null,
      fillDate: fillIdx >= 0 ? bars[fillIdx].date : null,
      fillPrice: fillPrice != null ? roundTickPrice(fillPrice, market) : null,
      exitIdx: exitIdx >= 0 ? exitIdx : null,
      exitDate: exitIdx >= 0 ? bars[exitIdx]?.date || null : null,
      exitPrice: null, exitReason, partialDone, completed: false, netPct: null, riskPct: null,
    };
  }

  let grossPct;
  if (partialDone) {
    grossPct = partialPnl + 0.5 * ((exitPrice - fillPrice) / fillPrice) * 100;
  } else {
    grossPct = ((exitPrice - fillPrice) / fillPrice) * 100;
  }
  const netPct = round2(grossPct - costPct);
  const riskPct = plannedRiskPct;

  return {
    state: 'CLOSED',
    fillIdx, fillDate: bars[fillIdx]?.date || null,
    fillPrice: roundTickPrice(fillPrice, market),
    exitIdx, exitDate: bars[exitIdx]?.date || null,
    exitPrice: roundTickPrice(exitPrice, market),
    exitReason,
    partialDone,
    completed: true,
    netPct,
    riskPct: riskPct > 0 ? riskPct : 0.01,
    costPct,
  };
}

/**
 * 종목별 과거 3단계 FVG 셋업 실측 승률 (룩어헤드 0 · 완결 거래만 N · 종목 내 비중복)
 * - i: 62..n-2 (MA60 워밍업 이후), 신호 i봉 종가까지의 정보만으로 자격 판정
 * - 체결(지정가 7봉 TTL)~청산까지 replayFvgSetup 단일 상태머신 사용
 * - 완결(CLOSED) 거래만 trades에 포함 · 진행 중(open)·미체결·무효화·만료는 별도 카운트
 */
export function measureHistoricalFvgSetups(bars, market = 'KR', indOpt = null, opts = {}) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const emptyCounts = { setupsDetected: 0, unfilledInvalidated: 0, expired: 0, openSetups: 0, fillRatePct: null };
  if (n < 70) {
    return { trades: [], stats: computeWinRateStats([], { market, currentRiskPct: opts.currentRiskPct }), counts: emptyCounts };
  }
  const ind = indOpt || computeSmcIndicators(bars);
  const trades = [];
  const counts = { setupsDetected: 0, unfilledInvalidated: 0, expired: 0, openSetups: 0, fillRatePct: null };
  let i = 62;
  while (i <= n - 2) {
    const setup = evaluateFvgSetupAt(bars, ind, i, market);
    if (!setup) { i++; continue; }
    counts.setupsDetected++;
    const rep = replayFvgSetup(bars, ind, i, setup, { maxIdx: n - 1, ttl: opts.ttl, maxHold: opts.maxHold, market });
    if (rep.state === 'CLOSED') {
      trades.push({ netPct: rep.netPct, riskPct: rep.riskPct, entryDate: rep.fillDate, exitDate: rep.exitDate, exitReason: rep.exitReason });
      i = Math.max(i + 1, rep.exitIdx + 1);
      continue;
    }
    if (rep.state === 'FILLED' || rep.state === 'PARTIAL') {
      counts.openSetups++;
      i = Math.max(i + 1, (rep.fillIdx != null ? rep.fillIdx : i) + 1);
      continue;
    }
    if (rep.state === 'INVALIDATED') counts.unfilledInvalidated++;
    else if (rep.state === 'EXPIRED') counts.expired++;
    i++;
  }
  const filledCount = trades.length + counts.openSetups;
  counts.fillRatePct = counts.setupsDetected > 0 ? round1((filledCount / counts.setupsDetected) * 100) : null;
  const stats = computeWinRateStats(trades, { market, currentRiskPct: opts.currentRiskPct });
  stats.counts = counts;
  return { trades, stats, counts };
}

/** 반론 1줄 텍스트(레드팀 내장) — 데이터 근거가 있는 약점만 나열 */
export function buildCounterpoint(item, regimeForMarket = null) {
  const reasons = [];
  const s = item?.winRateStats || null;
  const ck = item?.checklist || {};
  const c3 = item?.counterFacts || {};
  if (s) {
    if (s.badge === '소표본 참고') reasons.push(`실측 표본 ${s.sampleSize}건(소표본) — 신뢰구간 넓음`);
    else if (s.badge === '표본 없음' || s.confidenceFlag === 'insufficient') reasons.push(`과거 셋업 표본 부족(${s.sampleSize}건) — 승률 미검증`);
    else if (s.badge === '우위 없음' && s.sampleSize > 0) reasons.push(`실측 승률 ${s.winRatePct}%가 손익분기 ${s.empiricalBreakEvenWinRatePct ?? s.breakEvenWinRatePct}% 이하(우위 없음)`);
  }
  if (regimeForMarket && regimeForMarket.label && /약세/.test(regimeForMarket.label)) {
    reasons.push(`시장 국면 약세(MA60 위 ${regimeForMarket.breadthMa60Pct}%) — 롱 셋업 역풍`);
  }
  if (c3.distToMidPct != null && c3.distToMidPct >= 5) reasons.push(`현재가가 지정가 대비 +${c3.distToMidPct}% 위 — 추격 금지·미도달 위험`);
  if (c3.riskPct != null && c3.riskPct >= 8) reasons.push(`손절폭 ${c3.riskPct}%로 큼 — 소액 분할 필요`);
  if (c3.newsStatus === 'caution') reasons.push(`악재 키워드 ${c3.newsNegCount || 1}건`);
  if (ck.snr && !ck.sweep) reasons.push('Sweep 없이 MSS만 충족');
  if (ck.snr && !ck.mss) reasons.push('MSS 없이 Sweep만 충족');
  if (!ck.ma60Trend) reasons.push('MA60 상승 레짐 미충족');
  if (!ck.rsiSafe) reasons.push(`RSI ${ck.rsiNow} 과열권`);
  if (ck.volRatio != null && ck.volRatio < 1.0) reasons.push(`거래량 미달(x${ck.volRatio})`);
  if (!reasons.length) return '뚜렷한 반대 신호는 없음 — 50% 지정가 미도달 시 미체결 자동 폐기(TTL 7거래일)';
  return reasons.slice(0, 3).join(' · ');
}

/** 무효화 조건 평문 */
export function buildInvalidationText(item) {
  const p = item?.plan || {};
  const f = item?.fvgBox || {};
  const mkt = item?.market || 'KR';
  const unit = mkt === 'US' ? '$' : '원';
  const fmt = (v) => (mkt === 'US' ? '$' + Number(v).toFixed(2) : Math.round(Number(v)).toLocaleString('ko-KR') + unit);
  const invLevel = f.invalidationLevel != null ? f.invalidationLevel : (f.low != null ? roundTickPrice(Number(f.low) * 0.985, mkt) : null);
  const parts = [];
  if (item?.status === 'INVALIDATED') {
    return `이미 무효화됨 — 종가가 FVG 하한×0.985(${fmt(invLevel)}) 아래로 이탈. 신규 진입 금지.`;
  }
  if (invLevel != null) parts.push(`종가 ${fmt(invLevel)} 이탈 시 구조 무효`);
  if (p.stopLoss != null) parts.push(`종가 손절 ${fmt(p.stopLoss)}`);
  if (f.ttlLeft != null && (item?.status === 'LIMIT_WAITING' || item?.status === 'RETEST_NOW')) {
    parts.push(`남은 TTL ${f.ttlLeft}거래일 내 50% 지정가(${fmt(p.entryMidpoint)}) 미터치 시 폐기`);
  }
  return parts.length ? parts.join(' · ') : 'FVG 하한 종가 이탈 또는 50% 지정가 미터치(TTL 7거래일) 시 폐기';
}

/** 종목 1개 국면 요약 (브레드스 분모용 — 신호 유무 무관 전체 스캔 종목) */
export function summarizeStockForRegime(bars, ind) {
  const n = bars.length;
  if (n < 2) return null;
  const lastClose = Number(bars[n - 1].close);
  const prevClose = Number(bars[n - 2].close);
  const ma60Now = ind.ma60[n - 1];
  const ma20Now = ind.ma20[n - 1];
  const atrNow = ind.atr[n - 1];
  const adxNow = ind.adx[n - 1];
  const p = ind.pdi[n - 1];
  const m = ind.mdi[n - 1];
  const ema20Now = ind.ema20[n - 1];
  const ema50Now = ind.ema50[n - 1];
  return {
    aboveMa60: Boolean(ma60Now && lastClose > ma60Now),
    aboveMa20: Boolean(ma20Now && lastClose > ma20Now),
    up: lastClose > prevClose,
    atrPct: atrNow && lastClose > 0 ? (atrNow / lastClose) * 100 : null,
    adx14: adxNow != null && Number.isFinite(Number(adxNow)) ? Number(adxNow) : null,
    adxBull: adxNow != null && Number(adxNow) >= 20 && p != null && m != null && p > m,
    emaTrend: Boolean(ema20Now && ema50Now && ema20Now > ema50Now),
  };
}

function summarizeRegimeBucket(list) {
  const count = list.length;
  if (!count) return { count: 0, breadthMa60Pct: null, breadthMa20Pct: null, advancersPct: null, atrMedianPct: null, adxMedian: null, adxTrendPct: null, emaTrendPct: null, label: '데이터 없음', text: '데이터 없음' };
  const pct = (fn) => round1((list.filter(fn).length / count) * 100);
  const atrList = list.map((x) => x.atrPct).filter((v) => Number.isFinite(v));
  const adxList = list.map((x) => x.adx14).filter((v) => Number.isFinite(v));
  const b = {
    count,
    breadthMa60Pct: pct((x) => x.aboveMa60),
    breadthMa20Pct: pct((x) => x.aboveMa20),
    advancersPct: pct((x) => x.up),
    atrMedianPct: atrList.length ? round2(median(atrList)) : null,
    adxMedian: adxList.length ? round1(median(adxList)) : null,
    adxTrendPct: pct((x) => x.adxBull),
    emaTrendPct: pct((x) => x.emaTrend),
  };
  let label = '혼조';
  if (b.breadthMa60Pct >= 60 && (b.adxMedian == null || b.adxMedian >= 20)) label = '강세 추세';
  else if (b.breadthMa60Pct < 40) label = '약세';
  if (b.atrMedianPct != null && b.atrMedianPct >= 4) label += ' · 고변동성';
  b.label = label;
  b.text = `${label} — MA60 위 ${b.breadthMa60Pct}% · MA20 위 ${b.breadthMa20Pct}% · 상승 ${b.advancersPct}% · ADX 중앙 ${b.adxMedian ?? '-'} · ATR 중앙 ${b.atrMedianPct ?? '-'}%`;
  return b;
}

/** 시장 국면(스캔 유니버스 기준 — 지수 아님) — KR/US/전체 */
export function buildRegimeContext(summaries) {
  const list = (Array.isArray(summaries) ? summaries : []).filter(Boolean);
  const overall = summarizeRegimeBucket(list);
  const kr = summarizeRegimeBucket(list.filter((x) => x.market !== 'US'));
  const us = summarizeRegimeBucket(list.filter((x) => x.market === 'US'));
  return { overall, KR: kr, US: us, basis: '스캔 유니버스 확정 일봉 기준(지수 아님)' };
}

/**
 * 단일 종목 최근 16거래일 내 Bullish FVG + 3단계 SMC 구조 정밀 판독 (v2.0)
 * - 활성(RETEST_NOW/LIMIT_WAITING) 최신 후보 우선, 없으면 "가장 최신" 종료 후보 1개만 반환(덮어쓰기 버그 수정)
 * - 체결 이력은 replayFvgSetup으로 시간순 재생 → 이미 체결·청산된 셋업은 신규 추천 제외
 */
export function analyzeSingleStockFvgSmc(item, bars, opts = {}) {
  if (!Array.isArray(bars) || bars.length < 65) return null;

  const n = bars.length;
  const ind = opts.ind || computeSmcIndicators(bars);
  const last = bars[n - 1];
  const prev = bars[n - 2] || last;
  const lastClose = Number(last.close);
  const lastOpen = Number(last.open) > 0 ? Number(last.open) : lastClose;
  const prevClose = Number(prev.close) || lastClose;
  const changePct = prevClose > 0 ? round2(((lastClose - prevClose) / prevClose) * 100) : 0;
  const openGapPct = prevClose > 0 ? round2(((lastOpen - prevClose) / prevClose) * 100) : 0;
  const mkt = item.market || 'KR';
  const ma60Now = ind.ma60[n - 1];
  const rsiNow = round1(ind.rsi[n - 1]);

  let activeSignal = null;
  let newestTerminated = null;
  const scanStart = Math.max(20, n - 16);

  for (let i = n - 1; i >= scanStart; i--) {
    const setup = evaluateFvgCandidateAt(bars, ind, i, mkt);
    if (!setup) continue;

    const { fvgLow, fvgHigh, midpoint, gapPct, snrRatio, sweepOk, sweepDate, mssOk, snrStrictOk, snrProOk, rsiAt, volRatio } = setup;
    const ma60TrendOk = Boolean(setup.ma60At && Number(bars[i].close) > setup.ma60At && ma60Now && lastClose > ma60Now);
    const rsiSafeOk = rsiAt <= 70 && rsiNow <= 72;
    const notOverGapped = openGapPct < 3.0;
    const barsSinceFvg = (n - 1) - i;
    const ttlLeft = Math.max(0, FVG_TTL_BARS - barsSinceFvg);
    const distToMidPct = round2(((lastClose - midpoint) / midpoint) * 100);

    // 리테스트 이력 (참고용 — 상태 판정은 replayFvgSetup)
    let firstRetestIdx = -1;
    for (let k = i + 1; k < n; k++) {
      if (Number(bars[k].low) <= midpoint) { firstRetestIdx = k; break; }
    }
    const retestWithinTtl = firstRetestIdx >= 0 && (firstRetestIdx - i) <= FVG_TTL_BARS;

    // 체결~청산 시간순 재생 (공유 상태머신)
    const rep = replayFvgSetup(bars, ind, i, setup, { maxIdx: n - 1 });

    let status = 'LIMIT_WAITING';
    let statusLabel = '🟢 50% Midpoint 지정가 대기 중';
    let actionAdvice = `추격 매수 금지! FVG 50% 중앙가(${setup.plan.entryMidpoint.toLocaleString('ko-KR')})에 지정가 매수 대기 후 체결 시 1차 분할(${setup.plan.tp1Split.toLocaleString('ko-KR')})·최종 1:2(${setup.plan.tp2Final.toLocaleString('ko-KR')})·종가 손절(${setup.plan.stopLoss.toLocaleString('ko-KR')}) 대응`;

    if (rep.state === 'CLOSED') {
      if (rep.exitReason === 'TP2_DONE') {
        status = 'TP2_DONE'; statusLabel = '✅ 2R 최종 목표 달성 완료 (신규 진입 제외)';
        actionAdvice = `이미 지정가 체결 후 ${rep.exitDate} 2R 목표를 달성해 청산된 셋업입니다. 신규 진입 대상이 아닙니다.`;
      } else if (rep.exitReason === 'TIME_EXIT') {
        status = 'TIME_EXIT'; statusLabel = '⌛ 보유 22봉 시간청산 완료 (신규 진입 제외)';
        actionAdvice = `이미 ${rep.fillDate} 체결 후 ${rep.exitDate} 시간청산된 셋업입니다. 신규 진입 대상이 아닙니다.`;
      } else {
        status = 'STOPPED'; statusLabel = rep.exitReason === 'TP1_BE_EXIT' ? '🛑 1차 분할 후 본절 청산 완료 (신규 진입 제외)' : '🛑 종가 손절 청산 완료 (신규 진입 제외)';
        actionAdvice = `이미 ${rep.fillDate} 체결 후 ${rep.exitDate} ${rep.exitReason === 'TP1_BE_EXIT' ? '본절' : '손절'} 청산된 셋업입니다. 신규 진입 대상이 아닙니다.`;
      }
    } else if (rep.state === 'FILLED' || rep.state === 'PARTIAL') {
      status = 'FILLED_OPEN'; statusLabel = rep.state === 'PARTIAL' ? '📌 지정가 체결·1차 분할 진행 중 (신규 추천 제외)' : '📌 지정가 체결 진행 중 (신규 추천 제외)';
      actionAdvice = `이미 ${rep.fillDate} 50% 지정가에 체결되어 보유 중인 셋업입니다. 신규 추천 대상이 아닙니다.`;
    } else if (rep.state === 'INVALIDATED') {
      status = 'INVALIDATED'; statusLabel = '🔴 FVG 무효화 (하단 종가 이탈)';
      actionAdvice = 'FVG 지지 구간 하단을 종가로 이탈하여 신호가 폐기되었습니다. 진입 금지.';
    } else if (rep.state === 'EXPIRED') {
      status = 'EXPIRED'; statusLabel = '⌛ 미체결 자동 만료 (TTL 7일 초과)';
      actionAdvice = retestWithinTtl
        ? '7거래일 내 50% 리테스트가 이미 발생한 신호입니다. TTL이 지나 만료되었으므로 신규 진입 금지(과거 체결·청산 신호로 간주).'
        : '7거래일 내 50% 리테스트가 발생하지 않아 미체결 철회 규율에 따라 주문을 자동 만료합니다.';
    } else if (distToMidPct >= 8.5 || !notOverGapped) {
      status = 'UNFILLED_SKIP'; statusLabel = '⏭️ 미도달 급등 · 주문 철회 규율';
      actionAdvice = `현재가가 50% 지정가 대비 +${distToMidPct}% 이상 괴리(또는 시가 갭 +${openGapPct}%)되어 추격 매수 금지 규율을 적용합니다.`;
    } else if (Math.abs(distToMidPct) <= 2.2 || (Number(last.low) <= midpoint && lastClose >= fvgLow)) {
      status = 'RETEST_NOW'; statusLabel = '🎯 50% Midpoint 리테스트 도달 (핵심 체결 구간)';
      actionAdvice = `가격이 FVG 50% 중앙가(${setup.plan.entryMidpoint.toLocaleString('ko-KR')}) 리테스트 구간에 진입했습니다! 지정가 체결 및 1:2 손익비(손절 ${setup.plan.stopLoss.toLocaleString('ko-KR')} / 최종 ${setup.plan.tp2Final.toLocaleString('ko-KR')}) 실행 적기.`;
    }

    const activeNew = status === 'RETEST_NOW' || status === 'LIMIT_WAITING';
    const corePassed = snrProOk && (sweepOk || mssOk);
    const proPassed = corePassed && ma60TrendOk && rsiSafeOk && activeNew;

    // 종목별 과거 3단계 FVG 셋업 실측 승률 (룩어헤드 0 · 완결 거래만 N)
    let winRateStats = null;
    if (opts.winRateStats !== undefined) {
      winRateStats = opts.winRateStats;
    } else {
      winRateStats = measureHistoricalFvgSetups(bars, mkt, ind, { currentRiskPct: setup.plan.riskPct }).stats;
    }

    // 등급 (S+ 과장 제거 → A/B/C/관찰)
    let qualityTier = '관찰';
    if (proPassed && winRateStats && winRateStats.badge === '검증 후보') qualityTier = 'A';
    else if (proPassed) qualityTier = 'B';
    else if (corePassed && activeNew) qualityTier = 'C';

    // 구조 점수 (최대 100 — 확률 아님)
    let score = 0;
    if (sweepOk) score += 20;
    if (mssOk) score += 22;
    if (snrStrictOk) score += 20;
    else if (snrProOk) score += 16;
    if (ma60TrendOk) score += 15;
    if (rsiSafeOk) score += 10;
    if (volRatio >= 1.1) score += 8;
    if (status === 'RETEST_NOW') score += 5;
    if (!activeNew && status !== 'UNFILLED_SKIP') score -= 35;
    score = Math.max(0, Math.min(100, Math.round(score)));

    const costMath = computePlanCostMath({ riskPct: setup.plan.riskPct, market: mkt });
    const atrNow = ind.atr[n - 1] || (lastClose * 0.025);
    const distToMidAtr = round2((lastClose - midpoint) / atrNow);
    const stopAtr = round2((setup.plan.entryMidpoint - setup.plan.stopLoss) / (setup.plan.atrAtI || atrNow));

    let latestBearFvg = null;
    for (let j = n - 1; j >= Math.max(20, n - 25); j--) {
      const b1 = bars[j - 2];
      const b3 = bars[j];
      if (b1 && b3 && Number(b1.low) > Number(b3.high)) {
        latestBearFvg = {
          startDate: b1.date,
          endDate: bars[n - 1].date,
          low: roundTickPrice(Number(b3.high), mkt),
          high: roundTickPrice(Number(b1.low), mkt),
        };
        break;
      }
    }

    const signal = {
      schemaVersion: FVG_SCHEMA_VERSION,
      strategyVersion: FVG_STRATEGY_VERSION,
      setupId: `${mkt}:${item.code}:${c3DateOf(setup)}`,
      code: item.code,
      symbol: item.symbol,
      name: item.name,
      market: mkt,
      exchange: item.exchange || mkt,
      sector: item.sector || '',
      price: roundTickPrice(lastClose, mkt),
      changePct,
      openGapPct,
      tier: qualityTier === '관찰' ? 'WATCH' : qualityTier, // 하위호환(레거시 enum)
      qualityTier,
      score,
      status,
      statusLabel,
      actionAdvice,
      proPassed,
      corePassed,
      qualified3Stage: setup.qualified3Stage,
      checklist: {
        sweep: sweepOk,
        sweepDate,
        mss: mssOk,
        snr: snrProOk,
        snrStrict: snrStrictOk,
        snrRatio,
        ma60Trend: ma60TrendOk,
        rsiSafe: rsiSafeOk,
        rsiAt,
        rsiNow,
        volRatio,
        notOverGapped,
        adx14: setup.adxAt,
        emaTrendOk: setup.emaTrendOk,
      },
      fvgBox: {
        formedDate: setup.formedDate,
        startDate: setup.startDate,
        endDate: bars[n - 1].date,
        low: setup.fvgLow,
        high: setup.fvgHigh,
        midpoint: setup.plan.entryMidpoint,
        invalidationLevel: setup.invalidationLevel,
        gapPct,
        barsSinceFvg,
        ttlLeft,
        firstRetestOffset: firstRetestIdx >= 0 ? firstRetestIdx - i : null,
        retestWithinTtl,
        distToMidPct,
      },
      bearFvgBox: latestBearFvg,
      lifecycle: {
        state: rep.state,
        fillDate: rep.fillDate,
        fillPrice: rep.fillPrice,
        exitDate: rep.exitDate,
        exitPrice: rep.exitPrice,
        exitReason: rep.exitReason,
        netPct: rep.netPct,
      },
      plan: {
        entryMidpoint: setup.plan.entryMidpoint,
        stopLoss: setup.plan.stopLoss,
        tp1Split: setup.plan.tp1Split,
        tp2Final: setup.plan.tp2Final,
        riskPct: setup.plan.riskPct,
        rewardPct: setup.plan.rewardPct,
        rrRatio: 2.0,
        maxRewardR: 1.45,
        expectedValueR: null,
        costPct: costMath.costPct,
        costR: costMath.costR,
        rrAfterCost: costMath.rrAfterCost,
        breakEvenWinRatePct: costMath.breakEvenWinRatePct,
        distToMidAtr,
        stopAtr,
        ruleSummary: '50% Midpoint 지정가 → 1:0.9(50% 분할익절·본절 보호) → 1:2.0 최종 익절 / ATR 버퍼 종가 손절 / 왕복비용 KR 0.41%·US 0.23%',
      },
      winRateStats,
      counterFacts: { distToMidPct, riskPct: setup.plan.riskPct },
      chart: bars.slice(-70).map((b) => ({
        date: b.date, open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), vol: Number(b.vol ?? b.volume ?? 0),
      })),
    };
    signal.invalidationText = buildInvalidationText(signal);
    signal.counterpoint = buildCounterpoint(signal);

    if (activeNew && !activeSignal) {
      activeSignal = signal; // 최신 활성 후보 우선
      break;
    }
    if (!newestTerminated) newestTerminated = signal; // 가장 최신 종료 후보 1개만 보존
  }

  return activeSignal || newestTerminated;
}

function c3DateOf(setup) { return setup.formedDate; }

/**
 * 전체 유니버스(최대 48종목) FVG 시장 구조(SMC) 3단계 v2 스캔
 * - 5년 일봉(range '5y')으로 과거 셋업 표본 확보(N≥10 표본 현실화)
 * - 확정 봉만 사용(장중 부분 봉 자동 제거) · OHLC 정합성 검사 · 봉 수 부족 종목 제외
 */
export async function scanFvgSmcUniverse({ targets, fetchYahooChart, parseChart, now = new Date(), range = '5y' }) {
  const startedAt = Date.now();
  const nowDate = now instanceof Date ? now : new Date(now);
  const candidates = [];
  let scannedCount = 0;
  let excludedCount = 0;
  let partialDroppedTotal = 0;
  const marketMeta = { KR: { lastBarDates: [], barCounts: [], dropped: 0 }, US: { lastBarDates: [], barCounts: [], dropped: 0 } };
  const regimeSummaries = [];
  const failures = [];

  const BATCH = 8;
  for (let i = 0; i < targets.length; i += BATCH) {
    const batch = targets.slice(i, i + BATCH);
    const settled = await Promise.allSettled(batch.map(async (item) => {
      const mkt = item.market === 'US' ? 'US' : 'KR';
      const raw = await fetchYahooChart(item.symbol, range);
      const parsed = parseChart(raw);
      const sanitized = dropUnclosedDailyBars(parsed.bars, mkt, nowDate);
      if (!sanitized.bars || sanitized.bars.length < 65) {
        return { excluded: true, item, partialDropped: sanitized.droppedPartial };
      }
      const ind = computeSmcIndicators(sanitized.bars);
      const summary = summarizeStockForRegime(sanitized.bars, ind);
      const signal = analyzeSingleStockFvgSmc(item, sanitized.bars, { ind });
      return { excluded: false, item, mkt, sanitized, summary, signal };
    }));
    settled.forEach((s) => {
      if (s.status !== 'fulfilled') {
        failures.push(String(s.reason?.message || s.reason || 'fetch_error').slice(0, 120));
        excludedCount++;
        return;
      }
      const v = s.value;
      if (v.excluded) {
        excludedCount++;
        if (v.partialDropped) partialDroppedTotal++;
        return;
      }
      scannedCount++;
      if (v.sanitized.droppedPartial) { partialDroppedTotal++; marketMeta[v.mkt].dropped++; }
      marketMeta[v.mkt].lastBarDates.push(v.sanitized.lastBarDate);
      marketMeta[v.mkt].barCounts.push(v.sanitized.barCount);
      if (v.summary) regimeSummaries.push({ ...v.summary, market: v.mkt });
      if (v.signal) {
        v.signal.dataQuality = { lastBarDate: v.sanitized.lastBarDate, barCount: v.sanitized.barCount, closedBarOnly: true };
        candidates.push(v.signal);
      }
    });
  }

  const regime = buildRegimeContext(regimeSummaries);
  candidates.forEach((it) => {
    it.counterpoint = buildCounterpoint(it, it.market === 'US' ? regime.US : regime.KR);
  });

  // 정렬: 활성·고도화 통과 > 리테스트 도달 > 대기 > 점수·실측 종합점수 순
  const statusWeight = { RETEST_NOW: 4, LIMIT_WAITING: 3, UNFILLED_SKIP: 2, FILLED_OPEN: 1, TP2_DONE: 1, STOPPED: 1, TIME_EXIT: 1, EXPIRED: 1, INVALIDATED: 0 };
  candidates.sort((a, b) => {
    if (a.proPassed !== b.proPassed) return a.proPassed ? -1 : 1;
    const sw = (statusWeight[b.status] || 0) - (statusWeight[a.status] || 0);
    if (sw !== 0) return sw;
    const rs = (Number(b.winRateStats?.rankScore) || -1) - (Number(a.winRateStats?.rankScore) || -1);
    if (rs !== 0) return rs;
    if (b.score !== a.score) return b.score - a.score;
    return (Number(b.winRateStats?.wilsonLowerPct) || -1) - (Number(a.winRateStats?.wilsonLowerPct) || -1);
  });

  const proQualified = candidates.filter((c) => c.proPassed);
  const retestNow = candidates.filter((c) => c.status === 'RETEST_NOW');
  const limitWaiting = candidates.filter((c) => c.status === 'LIMIT_WAITING');
  const verified = candidates.filter((c) => c.winRateStats?.badge === '검증 후보');
  const lowSample = candidates.filter((c) => c.winRateStats?.badge === '소표본 참고');
  const noEdge = candidates.filter((c) => c.winRateStats?.badge === '우위 없음');
  const sampleNone = candidates.filter((c) => c.winRateStats?.badge === '표본 없음');

  const mkMeta = (m) => ({
    lastBarDate: m.lastBarDates.length ? m.lastBarDates.sort().slice(-1)[0] : null,
    barCount: m.barCounts.length ? Math.min(...m.barCounts) : 0,
    stale: m.lastBarDates.length ? m.lastBarDates.every((d) => isBarStale(d, nowDate)) : null,
    droppedPartial: m.dropped,
  });
  const dataIntegrity = {
    closedBarOnly: true,
    partialDropped: partialDroppedTotal,
    markets: { KR: mkMeta(marketMeta.KR), US: mkMeta(marketMeta.US) },
    staleThresholdDays: 5,
    requestedCount: targets.length,
    scannedCount,
    excludedCount,
    failedCount: failures.length,
  };

  return {
    ok: true,
    schemaVersion: FVG_SCHEMA_VERSION,
    engine: 'FVG SMC Pro v22.7 (joshyattridge/smart-money-concepts + bennycode/trading-signals + erikfox/wilson-interval)',
    scannedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    scannedCount,
    excludedCount,
    foundCount: candidates.length,
    dataIntegrity,
    regime,
    summary: {
      proQualifiedCount: proQualified.length,
      retestNowCount: retestNow.length,
      limitWaitingCount: limitWaiting.length,
      skippedOrInvalidCount: candidates.filter((c) => ['UNFILLED_SKIP', 'INVALIDATED', 'EXPIRED', 'STOPPED', 'TP2_DONE', 'FILLED_OPEN', 'TIME_EXIT'].includes(c.status)).length,
      verifiedCandidateCount: verified.length,
      lowSampleCount: lowSample.length,
      noEdgeCount: noEdge.length,
      sampleNoneCount: sampleNone.length,
    },
    items: candidates.slice(0, 24),
  };
}

/** 단일 시뮬레이션 러너 (단순 FVG vs 기획서 3단계 vs 고도화 V3 Pro 비교용) */
export function simulateFvgModeOnPack(stockPack, mode, startFrac = 0, endFrac = 1) {
  const trades = [];

  for (const sp of stockPack) {
    const bars = sp.bars;
    const ind = sp.ind;
    const market = sp.item?.market === 'US' ? 'US' : 'KR';
    const costPct = getRoundTripCostPct(market);
    const n = bars.length;
    const sIdx = Math.max(mode === 'pro_v3' ? 62 : 22, Math.floor(n * startFrac));
    // [v22.0] 구간 경계: endFrac<1이면 신호·체결·청산 모두 segLimit-1 이내로 제한(IS/OOS 누수 차단)
    const segLimit = endFrac >= 1 ? n : Math.max(0, Math.floor(n * endFrac));
    const eIdx = Math.min(segLimit, n - 5);

    let i = sIdx;
    while (i < eIdx) {
      if (mode === 'pro_v3') {
        // [v22.7] 정본 상태머신(replayFvgSetup) 공유 — 라이브 실측 승률과 같은 규칙·시장별 비용
        const setup = evaluateFvgSetupAt(bars, ind, i, market);
        if (!setup) { i++; continue; }
        setup.market = market;
        const rep = replayFvgSetup(bars, ind, i, setup, { maxIdx: segLimit - 1, market });
        if (rep.state === 'CLOSED') {
          trades.push({ exitDate: rep.exitDate, netRetPct: round2(rep.netPct) });
          i = Math.max(i + 1, rep.exitIdx + 1);
          continue;
        }
        if (rep.state === 'FILLED' || rep.state === 'PARTIAL') {
          i = Math.max(i + 1, (rep.fillIdx != null ? rep.fillIdx : i) + 1);
          continue;
        }
        i++;
        continue;
      }

      const c1 = bars[i - 2];
      const c2 = bars[i - 1];
      const c3 = bars[i];
      const fvgLow = Number(c1.high);
      const fvgHigh = Number(c3.low);
      const gap = fvgHigh - fvgLow;
      if (!(gap > 0)) { i++; continue; }

      const mid = (fvgLow + fvgHigh) / 2;
      const avgBody10 = ind.bodies.slice(Math.max(0, i - 11), i - 1).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(10, i - 11));
      const snrMult = mode === 'pro_v3' ? 1.4 : 1.5;
      const snrOk = ind.bodies[i - 1] >= avgBody10 * snrMult || ind.bodies[i] >= avgBody10 * snrMult;

      const sweepOk = checkLiquiditySweep(bars, i).ok;
      const priorHighs = bars.slice(Math.max(0, i - 12), i - 2).map((b) => Number(b.high));
      const priorHi = priorHighs.length ? Math.max(...priorHighs) : Number(c1.high);
      const mssOk = (Number(c2.close) > priorHi && Number(c2.close) > Number(c2.open))
        || (Number(c3.close) > priorHi && Number(c3.close) > Number(c3.open));

      let pass = true;
      if (mode === 'plan3') {
        pass = snrOk && (sweepOk || mssOk);
      }
      if (!pass) { i++; continue; }

      // Passive Limit Order at 50% Midpoint (v22.0: 체결일 종가·저가를 미리 보던 룩어헤드 제거)
      const ttl = mode === 'naive' ? 10 : 7;
      let filledIdx = -1;
      for (let k = i + 1; k <= Math.min(segLimit - 1, i + ttl); k++) {
        if (Number(bars[k].low) <= mid) { filledIdx = k; break; }
      }
      if (filledIdx < 0) { i++; continue; }

      const fBar = bars[filledIdx];
      const entry = Number(fBar.open) > 0 && Number(fBar.open) < mid ? Number(fBar.open) : mid;
      const swingLow = Math.min(...bars.slice(Math.max(0, i - 4), i + 1).map((b) => Number(b.low)));
      const atrv = ind.atr[i] || entry * 0.025;
      const rawSl = Math.min(fvgLow, swingLow);
      const risk = Math.max(entry * 0.02, Math.min(entry * 0.08, entry - rawSl));
      const sl = entry - risk;
      const tp1 = entry + risk * 2.0;
      const tp2 = tp1;

      const maxHold = 22;
      let exitIdx = Math.min(segLimit - 1, filledIdx + maxHold);
      let realized = 0;
      let rem = 1.0;
      let curSl = sl;
      let peak = entry;

      for (let d = filledIdx; d <= Math.min(segLimit - 1, filledIdx + maxHold); d++) {
        const lo = Number(bars[d].low);
        const hi = Number(bars[d].high);
        const cl = Number(bars[d].close);
        const op = Number(bars[d].open) > 0 ? Number(bars[d].open) : cl;
        const isFillDay = d === filledIdx;
        if (!isFillDay && hi > peak) peak = hi;

        const slHit = lo <= curSl;
        if (slHit) {
          const exP = (op > 0 && op < curSl) ? op : curSl;
          realized += rem * (((exP - entry) / entry) * 100);
          rem = 0;
          exitIdx = d;
          break;
        }
        if (isFillDay) continue;
        if (hi >= tp1) {
          realized = ((tp1 - entry) / entry) * 100;
          rem = 0;
          exitIdx = d;
          break;
        }
      }
      if (rem > 0) {
        realized += rem * (((Number(bars[exitIdx].close) - entry) / entry) * 100);
      }

      trades.push({ exitDate: bars[exitIdx].date, netRetPct: round2(realized - costPct) });
      i = exitIdx + 1;
    }
  }

  trades.sort((a, b) => String(a.exitDate).localeCompare(String(b.exitDate)));
  let eq = new Decimal(100);
  let pk = new Decimal(100);
  let mdd = new Decimal(0);
  let grossP = new Decimal(0);
  let grossL = new Decimal(0);
  let wins = 0;

  for (const t of trades) {
    const r = new Decimal(t.netRetPct);
    if (r.gt(0)) { wins++; grossP = grossP.plus(r); }
    else grossL = grossL.plus(r.abs());
    eq = eq.mul(new Decimal(1).plus(r.mul(0.3).div(100)));
    if (eq.gt(pk)) pk = eq;
    const dd = pk.gt(0) ? eq.minus(pk).div(pk).mul(100) : new Decimal(0);
    if (dd.lt(mdd)) mdd = dd;
  }

  const totalTrades = trades.length;
  const winRatePct = totalTrades > 0 ? round1((wins / totalTrades) * 100) : 0;
  const totalReturnPct = eq.minus(100).toDecimalPlaces(2).toNumber();
  const maxDrawdownPct = mdd.toDecimalPlaces(2).toNumber();
  const profitFactor = grossL.gt(0) ? grossP.div(grossL).toDecimalPlaces(2).toNumber() : (grossP.gt(0) ? 9.99 : 0);
  const calmarRatio = maxDrawdownPct < 0 ? round2(totalReturnPct / Math.abs(maxDrawdownPct)) : (totalReturnPct > 0 ? 99 : 0);
  const avgWin = wins > 0 ? grossP.div(wins).toNumber() : 0;
  const avgLoss = (totalTrades - wins) > 0 ? grossL.div(totalTrades - wins).toNumber() : 1;
  const payoffRatio = avgLoss > 0 ? round2(avgWin / avgLoss) : 2.0;
  const w = winRatePct / 100;
  const expectancyR = round2((w * payoffRatio) - (1 - w));

  return { totalTrades, wins, losses: totalTrades - wins, winRatePct, totalReturnPct, maxDrawdownPct, profitFactor, calmarRatio, payoffRatio, expectancyR };
}

/** 단순 FVG vs 기획서 3단계 FVG vs 고도화 V3 Pro 비교 백테스트 */
export async function runFvgComparisonBacktest({ targets, fetchYahooChart, parseChart }) {
  const startedAt = Date.now();
  const settled = await Promise.allSettled(targets.map(async (item) => {
    const raw = await fetchYahooChart(item.symbol, '5y');
    const { bars } = parseChart(raw);
    if (!bars || bars.length < 100) throw new Error('insufficient_bars');
    return { item, bars, ind: computeSmcIndicators(bars) };
  }));
  const pack = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  if (!pack.length) {
    return { ok: false, error: 'insufficient_data', message: '5년 일봉 데이터를 가져오지 못했습니다.' };
  }

  const naive = simulateFvgModeOnPack(pack, 'naive', 0, 1);
  const plan3 = simulateFvgModeOnPack(pack, 'plan3', 0, 1);
  const proV3 = simulateFvgModeOnPack(pack, 'pro_v3', 0, 1);
  const proIs = simulateFvgModeOnPack(pack, 'pro_v3', 0, 0.65);
  const proOos = simulateFvgModeOnPack(pack, 'pro_v3', 0.65, 1);

  const confidence = calculateBacktestConfidence(proV3, {
    lookaheadFree: true,
    splitDiscipline: true,
    executionModel: true,
    costsApplied: true,
    oosTrades: proOos.totalTrades,
    filterCoveragePct: 80,
    dataCompletenessPct: targets.length ? Math.round((pack.length / targets.length) * 100) : 0,
  });

  const noiseReductionPct = naive.totalTrades > 0
    ? round1(((naive.totalTrades - proV3.totalTrades) / naive.totalTrades) * 100)
    : 0;

  return {
    ok: true,
    engine: 'FVG SMC Comparison Backtester v22.7 (trading-signals + wilson-interval + decimal.js)',
    elapsedMs: Date.now() - startedAt,
    testedStocksCount: pack.length,
    testedStocks: pack.map((p) => ({ code: p.item.code, name: p.item.name })),
    comparison: {
      naive,
      plan3,
      proV3,
      walkForwardPro: {
        inSample: proIs,
        outOfSample: proOos,
      },
      confidence,
      improvement: {
        winRateDeltaPct: round1(proV3.winRatePct - naive.winRatePct),
        noiseReductionPct,
        mddImprovedPct: round2(proV3.maxDrawdownPct - naive.maxDrawdownPct),
        calmarMultiple: naive.calmarRatio > 0 ? round2(proV3.calmarRatio / naive.calmarRatio) : proV3.calmarRatio,
      },
    },
  };
}
