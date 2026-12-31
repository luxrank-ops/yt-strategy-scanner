// strategy-lab/src/backtest-intraday.mjs — 분봉 단타(당일 청산) 시뮬레이터 + 워크포워드(70/30) + 게이트
// 규약:
//  - 신호는 i번 봉 종가 확정 시점 → 체결은 i+1번 봉 시가(entryIdx = signalIdx + 1). 룩어헤드 위반은 즉시 차단.
//  - 같은 봉에서 손절·목표가 함께 닿으면 보수적으로 "손절 먼저". 갭 시가는 시가 체결.
//  - Zero-Overnight: 당일 마지막 봉 종가에서 무조건 청산(exitDate === entryDate). 진입 불가 시간(장 마감 직전)은 noEntryLastBars.
//  - 비용: config.roundTripCostPct(market=KR 0.41%, US 0.23%) — 수수료 0.015%/측 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%/측.
//          비용 스트레스 = 슬리피지 2배(KR 0.61%, US 0.43%).
//  - 최소 목표수익률 필터: targetPct ≥ 1.2% 를 만족하지 않는 신호는 진입하지 않는다(하드 게이트).
//  - MTF-2는 진입 후 1분봉으로 손절·1차 부분익절(본절 스톱)·트레일링을 관리한다(1분봉 캐시 구간만 실측).
import { computeMetrics } from './backtest.mjs';
import { roundTripCostPct, GATE } from './config.mjs';
import { monteCarloGate, mulberry32 } from './montecarlo.mjs';
import { TF_SECONDS, SIGNAL_FNS, alignHtf, alignDaily, resolveParams } from './signals-intraday.mjs';

export const INTRADAY_GATE = Object.freeze({
  minTargetPct: 1.2,            // 최소 목표수익률(%, 비용 전 목표가 기준) — 하드
  minOosTrades: GATE.minOosTrades,          // OOS ≥ 8
  minTotalTrades: GATE.minTotalTrades,      // 전체 ≥ 24
  minProfitFactor: GATE.minProfitFactor,    // OOS PF ≥ 1.15
  minExpectancyR: 0.0,
  maxMcPValue: GATE.maxMcPValue,            // MC p ≤ 0.05 (soft; 하드 0.20)
  maxMcPHard: 0.20,
  maxDegradation: 0.75, maxDegradationHard: 0.90,
  maxSingleTradeProfitShare: 0.40,
  costStressMultiplier: 2,
  minPositiveFoldRate: 0.50,
  maxFdrQValue: 0.05,
  // 2026-12-27 Arena 1차 레드팀(Opus 5.6·GPT 6.3) 지적 반영: 승인 최소 표본·하드 FDR
  minOosTradesForApproval: 30,  // OOS 거래 ≥ 30 (21검정·하드 p≤0.20의 우연 통과 차단)
  minOosEntryDays: 10,          // OOS 진입일 ≥ 10일
  fdrFamilyM: 18,               // BH-FDR 가족 = 주로 18검정(S5-1·S5-2·S15-1·S15-2·MTF-1·MTF-3 × ALL/KR/US); MTF-2는 참고 전용 사전 제외
});

const HOLD_DAYS_PER_BAR = { '1m': 1 / 390, '5m': 1 / 78, '15m': 1 / 26 };

/**
 * 진입봉(entryIdx 시가) 이후 청산 경로 시뮬 — simulateIntraday와 랜덤 진입 베이스라인이 공유하는 단일 정본.
 * 순서: 시가 갭 → 장중 손절(보수적 먼저) → 목표 → TP1 50% 부분익절 후 본절+비용 스톱 → 트레일 → 최대보유(다음 봉 시가) → 당일 마지막 봉 강제청산.
 */
export function simulateExitPath(ctx, entryIdx, { stopPctEff, targetPct, tp1Pct, trailPct, trailFromStart, maxHoldBars, costPct, tfSec, eodExitOpen = false }) {
  const dayEnd = ctx.dayLast[entryIdx];
  const entryPrice = ctx.o[entryIdx];
  const stopPrice = entryPrice * (1 - stopPctEff / 100);
  const targetPrice = entryPrice * (1 + targetPct / 100);
  const tp1Price = tp1Pct > 0 ? entryPrice * (1 + tp1Pct / 100) : null;
  let stop = stopPrice;
  let tp1Done = false, tp1HitPrice = null;
  let peak = entryPrice;
  let exitIdx = null, exitPrice = null, exitReason = null;
  for (let j = entryIdx; j <= dayEnd; j++) {
    const o = ctx.o[j], h = ctx.h[j], l = ctx.l[j], c = ctx.c[j];
    const trailActive = trailPct > 0 && (tp1Done || trailFromStart);
    const effStop = trailActive ? Math.max(stop, peak * (1 - trailPct / 100)) : stop;
    // 레드팀(GPT 2차) 지적 반영: 보유 중 피드 결측(봉 간격≠주기)은 사후 제외하지 않고,
    // 결측 후 첫 관측봉 시가와 직전 유효 손절가 중 "낮은 값"(롱 기준 더 불리한 값)에서 강제 청산.
    if (j > entryIdx && (ctx.ts[j] - ctx.ts[j - 1]) !== tfSec) { exitIdx = j; exitPrice = Math.min(o, effStop); exitReason = 'GAP_FORCED'; break; }
    // 1) 시가 갭
    if (o <= effStop) { exitIdx = j; exitPrice = o; exitReason = tp1Done ? 'STOP_BE_GAP' : (trailActive ? 'TRAIL_GAP' : 'STOP_GAP'); break; }
    if (o >= targetPrice) { exitIdx = j; exitPrice = o; exitReason = tp1Done ? 'TP2_GAP' : 'TP_GAP'; break; }
    // 2) 장중 손절 먼저(보수적)
    if (l <= effStop) { exitIdx = j; exitPrice = effStop; exitReason = tp1Done ? (trailActive ? 'TRAIL' : 'STOP_BE') : 'STOP'; break; }
    // 3) 최종 목표 — 레드팀(GPT) 지적 반영: TP1이 설정된 전략은 같은 봉에서 최종 목표까지 닿아도 TP1 50%를 먼저 인정(수량 가중 청산)
    if (h >= targetPrice) {
      if (tp1Price !== null && !tp1Done) { tp1Done = true; tp1HitPrice = tp1Price; exitIdx = j; exitPrice = targetPrice; exitReason = 'TP2'; break; }
      exitIdx = j; exitPrice = targetPrice; exitReason = 'TP'; break;
    }
    // 4) 1차 부분익절(50%) → 본절 스톱(레드팀 지적: "본절"은 진입가+왕복비용 이상으로 잡아야 이긴 손실을 피함)
    if (tp1Price !== null && !tp1Done && h >= tp1Price) { tp1Done = true; tp1HitPrice = tp1Price; stop = Math.max(stop, entryPrice * (1 + costPct / 100)); }
    peak = Math.max(peak, h);
    // 5) 최대 보유 봉 → 다음 봉 시가 체결(같은 봉 종가 체결의 낙관 제거). 다음 봉이 없으면 종가.
    if (j - entryIdx >= maxHoldBars) {
      if (j + 1 <= dayEnd && (ctx.ts[j + 1] - ctx.ts[j]) === tfSec) { exitIdx = j + 1; exitPrice = ctx.o[j + 1]; } else { exitIdx = j; exitPrice = c; }
      exitReason = 'MAX_HOLD'; break;
    }
    // 6) Zero-Overnight 강제 청산 — 기본은 당일 마지막 봉 종가(MOC/종가 매도), eodExitOpen이면 보수적으로 그 봉 시가
    if (j === dayEnd) { exitIdx = j; exitPrice = eodExitOpen ? ctx.o[j] : c; exitReason = 'EOD_FORCED'; break; }
  }
  if (exitIdx === null) { exitIdx = dayEnd; exitPrice = eodExitOpen ? ctx.o[dayEnd] : ctx.c[dayEnd]; exitReason = 'EOD_FORCED'; }
  let gapInHold = false;
  for (let j = entryIdx + 1; j <= exitIdx; j++) { if ((ctx.ts[j] - ctx.ts[j - 1]) !== tfSec) { gapInHold = true; break; } }
  if (gapInHold) exitReason = 'GAP_FORCED';
  const r1 = tp1Done ? ((tp1HitPrice / entryPrice) - 1) * 100 : null;
  const r2 = ((exitPrice / entryPrice) - 1) * 100;
  const grossRetPct = tp1Done ? 0.5 * r1 + 0.5 * r2 : r2;
  return { entryPrice, stopPrice, targetPrice, tp1Price, tp1Done, tp1HitPrice, exitIdx, exitPrice, exitReason, grossRetPct, gapInHold };
}

/**
 * 단일 종목·단일 전략 시뮬레이션(주 timeframe 봉 기준 청산).
 * @returns {Array} trades
 */
export function simulateIntraday({ ctx, strategy, params, market, startDate = null, endDate = null, slippageMultiplier = 1, aux = {}, simOpts = {} }) {
  const signalFn = SIGNAL_FNS[strategy.id];
  if (!signalFn) throw new Error(`no signal fn for ${strategy.id}`);
  const tfSec = TF_SECONDS[strategy.timeframe] || 300;
  const eodExitOpen = Boolean(simOpts.eodExitOpen);
  const costPct = roundTripCostPct(market, slippageMultiplier);
  const targetPct = Number(params.targetPct);
  const minTarget = Number(params.minTargetPct ?? INTRADAY_GATE.minTargetPct);
  const trades = [];
  const stats = { gapEntrySkipped: 0, gapInHold: 0 };
  // 최소 목표수익률 필터: 목표가 1.2% 미만인 설정은 거래 0건(게이트에서 하드 차단)
  if (!(targetPct >= minTarget)) return Object.assign(trades, { stats });
  const stopBase = Number(params.stopPct) || 0.8;
  const tp1Pct = Number(params.tp1Pct) || 0;
  const trailPct = Number(params.trailPct) || 0;
  const trailFromStart = Boolean(params.trailFromStart);
  const maxHoldBars = Math.max(1, Math.round(Number(params.maxHoldBars) || 24));
  const noFirst = Math.max(0, Number(params.noEntryFirstBars) || 0);
  const noLast = Math.max(0, Number(params.noEntryLastBars) || 0);
  const n = ctx.n;
  let nextFree = 1;
  for (let i = 1; i < n; i++) {
    if (i < nextFree) continue;
    const d = ctx.date[i];
    if (startDate && d < startDate) continue;
    if (endDate && d > endDate) break;
    const dayEnd = ctx.dayLast[i];
    if (i >= dayEnd) continue;                    // 당일 마지막 봉 → 다음 봉 없음(진입 불가)
    const bidx = ctx.barInDay[i];
    // 진입 금지 시간은 *신호봉*이 아니라 *체결 예정봉(i+1)* 기준으로 검사(레드팀 지적 반영)
    const entryBarInDay = bidx + 1;
    if (entryBarInDay < noFirst) continue;
    if (entryBarInDay > ctx.dayLen[i] - 1 - noLast) continue;
    // 다음 봉이 정확히 한 주기 뒤·같은 날인지 확인(피드 결측을 건너뛰어 수십 분 뒤 시가에 체결되는 것 방지)
    if (ctx.date[i + 1] !== d || (ctx.ts[i + 1] - ctx.ts[i]) !== tfSec) { stats.gapEntrySkipped++; continue; }
    let sig = false;
    try { sig = Boolean(signalFn(ctx, i, params, aux)); } catch { sig = false; }
    if (!sig) continue;

    const entryIdx = i + 1;
    const entryPrice = ctx.o[entryIdx];
    if (!(entryPrice > 0)) continue;
    // 손절폭: ORB(orLow) 모드면 OR 저점까지(상한 stopCapPct), 아니면 고정 stopPct
    // 레드팀(Opus) 지적 반영: 진입가 기준으로 다시 계산해 손절폭 < minStopPct(0.6%)거나 진입가 ≤ OR 저점이면 진입 취소
    let stopPctEff = stopBase;
    if (params.stopMode === 'orLow') {
      const orLow = ctx.l[ctx.dayStart[i]];
      if (entryPrice <= orLow) continue;
      const rawPct = ((entryPrice - orLow) / entryPrice) * 100;
      const cap = Number(params.stopCapPct ?? stopBase);
      const minStop = Number(params.minStopPct ?? 0.6);
      if (rawPct < minStop) continue;
      stopPctEff = Math.max(0.1, Math.min(rawPct, cap));
    }
    const path = simulateExitPath(ctx, entryIdx, { stopPctEff, targetPct, tp1Pct, trailPct, trailFromStart, maxHoldBars, costPct, tfSec, eodExitOpen });
    const { exitIdx, exitPrice, exitReason, tp1Done, tp1HitPrice, grossRetPct, gapInHold, stopPrice, targetPrice } = path;
    if (gapInHold) stats.gapInHold++;
    const netRetPct = grossRetPct - costPct;
    trades.push({
      strategyId: strategy.id, symbol: ctx.symbol, market,
      date: ctx.date[i], signalIdx: i, entryIdx, exitIdx,
      signalTs: ctx.ts[i], entryTs: ctx.ts[entryIdx], exitTs: ctx.ts[exitIdx],
      signalTime: ctx.hm[i], entryTime: ctx.hm[entryIdx], exitTime: ctx.hm[exitIdx],
      entryDate: ctx.date[entryIdx], exitDate: ctx.date[exitIdx],
      signalDate: ctx.date[i],
      entryPrice: +entryPrice.toFixed(4), exitPrice: +exitPrice.toFixed(4),
      stopPrice: +stopPrice.toFixed(4), targetPrice: +targetPrice.toFixed(4), tp1Price: tp1Done ? +tp1HitPrice.toFixed(4) : null,
      stopPct: +stopPctEff.toFixed(3), targetPct: +targetPct.toFixed(3),
      grossRetPct: +grossRetPct.toFixed(3), retPct: +netRetPct.toFixed(3), retR: +(netRetPct / stopPctEff).toFixed(3),
      holdBars: exitIdx - entryIdx, holdDays: +((exitIdx - entryIdx) * (HOLD_DAYS_PER_BAR[strategy.timeframe] || 1 / 78)).toFixed(4),
      exitReason, partial: tp1Done, costPct: +costPct.toFixed(3), exitTf: strategy.timeframe, gapInHold,
    });
    nextFree = exitIdx + 1; // 청산 다음 봉부터 재탐색(중복 보유 금지)
  }
  return Object.assign(trades, { stats });
}

/** 1분봉 인덱스 맵(date → {start,end}) */
export function oneMinDayMap(ctx1m) {
  const map = new Map();
  for (const d of ctx1m.days) map.set(d.date, { start: d.start, end: d.end });
  return map;
}

/**
 * MTF-2 전용: 진입 후 1분봉으로 손절·1차 부분익절(본절)·트레일링 청산.
 * 진입가는 5분봉 다음 봉 시가(entry ts) — 1분봉의 같은 시각 봉 시가와 동일 시점.
 */
export function simulateIntraday1mExit({ ctx, ctx1m, strategy, params, market, startDate = null, endDate = null, slippageMultiplier = 1, aux = {}, dayMap1m = null, simOpts = {} }) {
  const signalFn = SIGNAL_FNS[strategy.id];
  const tfSec5 = TF_SECONDS[strategy.timeframe] || 300;
  const eodExitOpen = Boolean(simOpts.eodExitOpen);
  const costPct = roundTripCostPct(market, slippageMultiplier);
  const targetPct = Number(params.targetPct);
  const minTarget = Number(params.minTargetPct ?? INTRADAY_GATE.minTargetPct);
  const trades = [];
  const stats = { gapEntrySkipped: 0, gapInHold: 0 };
  if (!(targetPct >= minTarget)) return Object.assign(trades, { stats });
  const stopPct = Number(params.stopPct) || 0.8;
  const tp1Pct = Number(params.tp1Pct) || 0;
  const trailPct = Number(params.trailPct) || 0;
  const trailFromStart = Boolean(params.trailFromStart);
  const maxHoldMin = Math.max(1, Math.round(Number(params.maxHoldBars) || 24)) * 5;
  const noFirst = Math.max(0, Number(params.noEntryFirstBars) || 0);
  const noLast = Math.max(0, Number(params.noEntryLastBars) || 0);
  const dmap = dayMap1m || oneMinDayMap(ctx1m);
  const n = ctx.n;
  let nextFree = 1;
  for (let i = 1; i < n; i++) {
    if (i < nextFree) continue;
    const d = ctx.date[i];
    if (startDate && d < startDate) continue;
    if (endDate && d > endDate) break;
    if (!dmap.has(d)) continue;                    // 1분봉 캐시가 없는 날은 건너뜀(Yahoo 1m 8거래일 한도)
    const dayEnd = ctx.dayLast[i];
    if (i >= dayEnd) continue;
    const bidx = ctx.barInDay[i];
    const entryBarInDay = bidx + 1;
    if (entryBarInDay < noFirst) continue;
    if (entryBarInDay > ctx.dayLen[i] - 1 - noLast) continue;
    if (ctx.date[i + 1] !== d || (ctx.ts[i + 1] - ctx.ts[i]) !== tfSec5) { stats.gapEntrySkipped++; continue; }
    let sig = false;
    try { sig = Boolean(signalFn(ctx, i, params, aux)); } catch { sig = false; }
    if (!sig) continue;

    const entryIdx = i + 1;
    const entryPrice = ctx.o[entryIdx];
    const entryTs = ctx.ts[entryIdx];
    const mday = dmap.get(d);
    let m0 = -1;
    for (let m = mday.start; m <= mday.end; m++) { if (ctx1m.ts[m] >= entryTs) { m0 = m; break; } }
    if (m0 < 0) continue;

    const stopPrice = entryPrice * (1 - stopPct / 100);
    const targetPrice = entryPrice * (1 + targetPct / 100);
    const tp1Price = tp1Pct > 0 ? entryPrice * (1 + tp1Pct / 100) : null;
    let stop = stopPrice, tp1Done = false, tp1HitPrice = null, peak = entryPrice;
    let exitM = null, exitPrice = null, exitReason = null;
    for (let m = m0; m <= mday.end; m++) {
      const o = ctx1m.o[m], h = ctx1m.h[m], l = ctx1m.l[m], c = ctx1m.c[m];
      const trailActive = trailPct > 0 && (tp1Done || trailFromStart);
      const effStop = trailActive ? Math.max(stop, peak * (1 - trailPct / 100)) : stop;
      // 보유 중 1분봉 피드 결측 → 첫 관측봉 시가와 직전 유효 손절가 중 낮은 값(더 불리)에서 강제 청산(사후 제외 금지)
      if (m > m0 && (ctx1m.ts[m] - ctx1m.ts[m - 1]) !== 60) { exitM = m; exitPrice = Math.min(o, effStop); exitReason = 'GAP_FORCED'; break; }
      if (m > m0) {
        if (o <= effStop) { exitM = m; exitPrice = o; exitReason = tp1Done ? (trailActive ? 'TRAIL_GAP' : 'STOP_BE_GAP') : 'STOP_GAP'; break; }
        if (o >= targetPrice) { exitM = m; exitPrice = o; exitReason = tp1Done ? 'TP2_GAP' : 'TP_GAP'; break; }
      }
      if (l <= effStop) { exitM = m; exitPrice = effStop; exitReason = tp1Done ? (trailActive ? 'TRAIL' : 'STOP_BE') : 'STOP'; break; }
      if (h >= targetPrice) {
        if (tp1Price !== null && !tp1Done) { tp1Done = true; tp1HitPrice = tp1Price; exitM = m; exitPrice = targetPrice; exitReason = 'TP2'; break; }
        exitM = m; exitPrice = targetPrice; exitReason = tp1Done ? 'TP2' : 'TP'; break;
      }
      if (tp1Price !== null && !tp1Done && h >= tp1Price) { tp1Done = true; tp1HitPrice = tp1Price; stop = Math.max(stop, entryPrice * (1 + costPct / 100)); }
      peak = Math.max(peak, h);
      const heldMin = (ctx1m.ts[m] + 60 - entryTs) / 60;
      if (heldMin >= maxHoldMin) {
        if (m + 1 <= mday.end && (ctx1m.ts[m + 1] - ctx1m.ts[m]) === 60) { exitM = m + 1; exitPrice = ctx1m.o[m + 1]; } else { exitM = m; exitPrice = c; }
        exitReason = 'MAX_HOLD'; break;
      }
      if (m === mday.end) { exitM = m; exitPrice = eodExitOpen ? o : c; exitReason = 'EOD_FORCED'; break; }
    }
    if (exitM === null) { exitM = mday.end; exitPrice = eodExitOpen ? ctx1m.o[mday.end] : ctx1m.c[mday.end]; exitReason = 'EOD_FORCED'; }
    let gapInHold = false;
    for (let m = m0 + 1; m <= exitM; m++) { if ((ctx1m.ts[m] - ctx1m.ts[m - 1]) !== 60) { gapInHold = true; break; } }
    if (gapInHold) { stats.gapInHold++; exitReason = 'GAP_FORCED'; }
    const exitTs = ctx1m.ts[exitM] + 60;
    // 5분봉 인덱스(참고용): 청산 시각을 포함하는 5m 봉
    let exitIdx = entryIdx;
    for (let j = entryIdx; j <= dayEnd; j++) { if (ctx.ts[j] <= ctx1m.ts[exitM]) exitIdx = j; else break; }
    const r1 = tp1Done ? ((tp1HitPrice / entryPrice) - 1) * 100 : null;
    const r2 = ((exitPrice / entryPrice) - 1) * 100;
    const grossRetPct = tp1Done ? 0.5 * r1 + 0.5 * r2 : r2;
    const netRetPct = grossRetPct - costPct;
    trades.push({
      strategyId: strategy.id, symbol: ctx.symbol, market,
      date: ctx.date[i], signalIdx: i, entryIdx, exitIdx,
      signalTs: ctx.ts[i], entryTs, exitTs,
      signalTime: ctx.hm[i], entryTime: ctx.hm[entryIdx], exitTime: ctx1m.hm[exitM],
      entryDate: ctx.date[entryIdx], exitDate: ctx1m.date[exitM],
      signalDate: ctx.date[i],
      entryPrice: +entryPrice.toFixed(4), exitPrice: +exitPrice.toFixed(4),
      stopPrice: +stopPrice.toFixed(4), targetPrice: +targetPrice.toFixed(4), tp1Price: tp1Done ? +tp1HitPrice.toFixed(4) : null,
      stopPct: +stopPct.toFixed(3), targetPct: +targetPct.toFixed(3),
      grossRetPct: +grossRetPct.toFixed(3), retPct: +netRetPct.toFixed(3), retR: +(netRetPct / stopPct).toFixed(3),
      holdBars: exitIdx - entryIdx, holdDays: +(((exitTs - entryTs) / 60) / 390).toFixed(4),
      exitReason, partial: tp1Done, costPct: +costPct.toFixed(3), exitTf: '1m', gapInHold,
    });
    nextFree = exitIdx + 1;
  }
  return Object.assign(trades, { stats });
}

// ---------- 캘린더 분할(70/30) + OOS 3폴드 ----------
export function splitCalendar(dates, isRatio = 0.7, folds = 3) {
  const n = dates.length;
  const isCount = Math.max(1, Math.floor(n * isRatio));
  const isDates = dates.slice(0, isCount);
  const oosDates = dates.slice(isCount);
  const per = Math.max(1, Math.floor(oosDates.length / folds));
  const blocks = [];
  for (let k = 0; k < folds; k++) {
    const s = oosDates[k * per];
    const e = k === folds - 1 ? oosDates[oosDates.length - 1] : oosDates[(k + 1) * per - 1];
    if (s && e) blocks.push({ fold: k + 1, startDate: s, endDate: e });
  }
  return {
    isStartDate: dates[0] || null, isEndDate: isDates[isDates.length - 1] || null,
    oosStartDate: oosDates[0] || null, oosEndDate: dates[n - 1] || null,
    isDays: isCount, oosDays: n - isCount, isRatio, blocks, dates,
  };
}

// ---------- 보조 지표 ----------
export function intradayExtras(trades, costPct, tradingDays) {
  const n = trades.length;
  if (!n) return { avgTradesPerDay: 0, totalCostPct: 0, costShareOfGrossAbsPct: 0, costVsAvgWinPct: 0, avgHoldBars: 0, distinctDays: 0 };
  const grossAbs = trades.reduce((a, t) => a + Math.abs(t.grossRetPct), 0);
  const totalCost = trades.reduce((a, t) => a + (Number(t.costPct) || 0), 0); // 거래별 비용 합산(KR/US 혼합 스코프에서도 정확히 일치)
  const wins = trades.filter((t) => t.retPct > 0);
  const avgWin = wins.length ? wins.reduce((a, t) => a + t.retPct, 0) / wins.length : 0;
  const avgCost = totalCost / n;
  const days = new Set(trades.map((t) => t.entryDate));
  return {
    avgTradesPerDay: +(n / Math.max(1, tradingDays)).toFixed(2),
    totalCostPct: +totalCost.toFixed(2),
    costShareOfGrossAbsPct: grossAbs > 0 ? +((totalCost / grossAbs) * 100).toFixed(1) : 0,
    costVsAvgWinPct: avgWin > 0 ? +((avgCost / avgWin) * 100).toFixed(1) : 0,
    avgHoldBars: +(trades.reduce((a, t) => a + (t.holdBars || 0), 0) / n).toFixed(1),
    distinctDays: days.size,
    daysTradedPct: tradingDays > 0 ? +((days.size / tradingDays) * 100).toFixed(1) : 0,
  };
}

export function breakevenWinRate(metrics) {
  const aw = Number(metrics?.avgWinPct) || 0, al = Math.abs(Number(metrics?.avgLossPct) || 0);
  if (aw + al <= 0) return null;
  return (al / (aw + al)) * 100;
}

export function lookaheadViolations(trades, tfSeconds = 300) {
  const bad = [];
  for (const t of trades || []) {
    let ok = Number.isFinite(t.entryIdx) && Number.isFinite(t.signalIdx) && t.entryIdx >= t.signalIdx + 1;
    if (ok && Number.isFinite(t.signalTs) && Number.isFinite(t.entryTs)) ok = t.entryTs >= t.signalTs + tfSeconds;
    if (!ok) bad.push(t);
  }
  return bad;
}

export function overnightViolations(trades) {
  return (trades || []).filter((t) => t.exitDate !== t.entryDate || (Number.isFinite(t.entryTs) && Number.isFinite(t.exitTs) && t.exitTs > t.entryTs + 6.6 * 3600));
}

export function minTargetViolations(trades, minTargetPct = INTRADAY_GATE.minTargetPct) {
  return (trades || []).filter((t) => !(Number(t.targetPct) >= minTargetPct - 1e-9));
}

// ---------- 귀무가설 중심화 클러스터 부트스트랩 p값 (GPT 레드팀 지적: 단순 P(기대≤0) 부트스트랩은 H0 검정 p가 아니다) ----------
//  거래 수익률에서 표본평균을 빼 중심화한 잔차를 진입일 클러스터 단위로 복원추출해 평균을 계산,
//  p = P(잔차 평균 ≥ 관측 평균). 다중검정(BH-FDR)의 p값은 이 값을 쓴다.
export function nullCenteredClusterP(trades, { runs = 2000, seed = 20261227, clusterBy = 'entryDate' } = {}) {
  const list = (trades || []).filter((t) => Number.isFinite(Number(t.retPct)));
  const n = list.length;
  if (n < 3) return { p: 1, valid: false, runs, observedMeanPct: n ? +(list.reduce((a, t) => a + Number(t.retPct), 0) / n).toFixed(3) : 0, clusters: 0 };
  const rets = list.map((t) => Number(t.retPct));
  const mean = rets.reduce((a, b) => a + b, 0) / n;
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const key = clusterBy === 'entryDate' ? String(list[i].entryDate || i).slice(0, 10) : String(list[i][clusterBy] ?? i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rets[i] - mean);
  }
  const clusters = [...groups.values()];
  const C = clusters.length;
  if (C < 3) return { p: 1, valid: false, runs, observedMeanPct: +mean.toFixed(3), clusters: C };
  const rand = mulberry32((seed ^ 0x51ed270b) >>> 0);
  let ge = 0;
  for (let r = 0; r < runs; r++) {
    let sum = 0, cnt = 0;
    for (let c = 0; c < C; c++) {
      const cl = clusters[Math.floor(rand() * C)];
      for (let k = 0; k < cl.length; k++) { sum += cl[k]; cnt++; }
    }
    if (sum / cnt >= mean) ge++;
  }
  return { p: +((ge + 1) / (runs + 1)).toFixed(4), valid: true, runs, observedMeanPct: +mean.toFixed(3), clusters: C, method: 'null-centered cluster bootstrap (entryDate)' };
}

// ---------- 랜덤 진입 베이스라인 (두 레드팀 모델 지적: 같은 종목·같은 날·같은 청산규칙의 무작위 진입 대비 초과수익) ----------
export function randomEntryBaseline({ strategy, symbols, auxBySymbol, datasets, tfKey, split, oosTrades, runs = 200, seed = 20261227 }) {
  const tfSec = TF_SECONDS[strategy.timeframe] || 300;
  const rand = mulberry32((seed ^ 0x1b873593) >>> 0);
  // 종목·날짜별 진입 허용 봉 풀(신호 조건 없이 "시간대"만 같은 무작위 진입)
  const dayPools = {};
  for (const sym of symbols) {
    const { ctx, params } = auxBySymbol[sym];
    const tfSecSym = tfSec;
    const noFirst = Math.max(0, Number(params.noEntryFirstBars) || 0);
    const noLast = Math.max(0, Number(params.noEntryLastBars) || 0);
    const m = new Map();
    for (let i = 1; i < ctx.n - 1; i++) {
      const d = ctx.date[i];
      if (d < split.oosStartDate || d > split.oosEndDate) continue;
      if (strategy.exit1m && !(datasets.ctx1mDayMap[sym] && datasets.ctx1mDayMap[sym].has(d))) continue;
      const dayEnd = ctx.dayLast[i];
      if (i >= dayEnd) continue;
      const eb = ctx.barInDay[i] + 1;
      if (eb < noFirst || eb > ctx.dayLen[i] - 1 - noLast) continue;
      if (ctx.date[i + 1] !== d || (ctx.ts[i + 1] - ctx.ts[i]) !== tfSecSym) continue;
      if (!m.has(d)) m.set(d, []);
      m.get(d).push(i);
    }
    dayPools[sym] = m;
  }
  if (!oosTrades.length) return { runs, valid: false, meanPct: null, percentileOfStrategy: null, pValue: 1 };
  const statMean = oosTrades.reduce((a, t) => a + t.retPct, 0) / oosTrades.length;
  const sample = oosTrades.slice(0, 250);
  const runMeans = [];
  for (let r = 0; r < runs; r++) {
    let sum = 0, cnt = 0;
    for (const t of sample) {
      const { ctx, params } = auxBySymbol[t.symbol];
      const pool = dayPools[t.symbol]?.get(t.entryDate);
      if (!pool || !pool.length) continue;
      const i = pool[Math.floor(rand() * pool.length)];
      const entryIdx = i + 1;
      const costPct = t.costPct;
      const path = simulateExitPath(ctx, entryIdx, {
        stopPctEff: Number(params.stopPct) || 0.8, targetPct: Number(params.targetPct), tp1Pct: Number(params.tp1Pct) || 0,
        trailPct: Number(params.trailPct) || 0, trailFromStart: Boolean(params.trailFromStart), maxHoldBars: Math.max(1, Math.round(Number(params.maxHoldBars) || 24)),
        costPct, tfSec, eodExitOpen: false,
      });
      if (path.gapInHold) continue;
      sum += path.grossRetPct - costPct; cnt++;
    }
    if (cnt > 0) runMeans.push(sum / cnt);
  }
  if (!runMeans.length) return { runs, valid: false, meanPct: null, percentileOfStrategy: null, pValue: 1 };
  const meanPct = runMeans.reduce((a, b) => a + b, 0) / runMeans.length;
  const below = runMeans.filter((m) => m < statMean).length;
  const ge = runMeans.filter((m) => m >= statMean).length;
  return {
    runs: runMeans.length, valid: true, strategyMeanPct: +statMean.toFixed(3), meanPct: +meanPct.toFixed(3),
    percentileOfStrategy: +((below / runMeans.length) * 100).toFixed(1), pValue: +((ge + 1) / (runMeans.length + 1)).toFixed(4),
    note: '같은 종목·같은 날·같은 진입 허용 시간대·같은 청산규칙(고정 손절/목표·트레일·최대보유)의 무작위 진입 평균(200회 이상). 신호의 조건부 우위만 측정.',
  };
}

// ---------- 게이트 ----------
export function intradayGate({ oosMetrics, isMetrics, stressOos, folds, mc, allTrades, fdrQ = null, minTargetPct = INTRADAY_GATE.minTargetPct, targetPct = null, lookaheadBad = 0, overnightBad = 0, minTargetBad = 0, oosDistinctDays = null, referenceOnly = false }) {
  const blockers = [];
  const checks = [];
  const push = (code, pass, detail, soft = false) => {
    checks.push({ code, pass, detail, soft });
    if (!pass) blockers.push({ code, detail, soft });
  };
  // 하드 1) 룩어헤드
  push('LOOKAHEAD_VIOLATION', lookaheadBad === 0, `${lookaheadBad}건 위반 / 거래 ${allTrades.length}건`);
  // 하드 2) Zero-Overnight
  push('OVERNIGHT_VIOLATION', overnightBad === 0, `${overnightBad}건 당일 외 보유`);
  // 하드 3) 최소 목표수익률 필터 ≥ 1.2%
  push('MIN_TARGET_BELOW_1_2', minTargetBad === 0 && (targetPct === null || Number(targetPct) >= minTargetPct - 1e-9), `targetPct=${targetPct ?? 'n/a'} (≥${minTargetPct}%), 위반 거래 ${minTargetBad}건`);
  // 하드 4) 표본
  const oosN = oosMetrics?.trades || 0;
  const totalN = oosN + (isMetrics?.trades || 0);
  push('SAMPLE_TOO_SMALL', oosN >= INTRADAY_GATE.minOosTrades && totalN >= INTRADAY_GATE.minTotalTrades, `OOS ${oosN}건(≥${INTRADAY_GATE.minOosTrades}), 전체 ${totalN}건(≥${INTRADAY_GATE.minTotalTrades})`);
  // 하드 5) OOS 기대수익·PF
  const expR = Number(oosMetrics?.expectancyR) || 0;
  push('OOS_EXPECTANCY_NONPOSITIVE', expR > INTRADAY_GATE.minExpectancyR, `OOS 기대 ${expR}R (>0)`);
  const pf = oosMetrics?.profitFactor;
  push('OOS_PF_LOW', pf !== null && pf !== undefined && pf >= INTRADAY_GATE.minProfitFactor, `OOS PF ${pf ?? '미정의'} (≥${INTRADAY_GATE.minProfitFactor})`);
  // 하드 6) MC 운빨
  const pv = Number(mc?.pValue ?? 1);
  push('MONTE_CARLO_LUCK', pv <= INTRADAY_GATE.maxMcPHard, `P(기대≤0)=${pv} (하드 ≤${INTRADAY_GATE.maxMcPHard}, ${mc?.runs ?? '?'}회)`, pv <= INTRADAY_GATE.maxMcPValue);
  // 하드 7) 과최적화 열화
  const isExp = Number(isMetrics?.expectancyR) || 0;
  const degradation = isExp > 0.05 ? (isExp - expR) / isExp : 1;
  push('OVERFIT_DEGRADATION', !(isExp > 0.05 && degradation > INTRADAY_GATE.maxDegradationHard), `IS ${isExp}R → OOS ${expR}R (감소율 ${(degradation * 100).toFixed(1)}%)`, !(isExp > 0.05 && degradation > INTRADAY_GATE.maxDegradation));
  // 하드 8) 수익 왜곡
  const topShare = Number(oosMetrics?.profitConcentrationPct) || 0;
  push('PROFIT_CONCENTRATION', topShare <= INTRADAY_GATE.maxSingleTradeProfitShare * 100, `최대 단일거래 이익기여 ${topShare}% (≤${INTRADAY_GATE.maxSingleTradeProfitShare * 100}%)`);
  // 하드 9) 비용 스트레스
  const stressPf = stressOos?.profitFactor;
  push('COST_STRESS_FAIL', stressPf !== null && stressPf !== undefined && stressPf > 1.0, `슬리피지 ${INTRADAY_GATE.costStressMultiplier}배 OOS PF ${stressPf ?? '미정의'} (>1)`);
  // 하드 10) 폴드 일관성
  const withTrades = (folds || []).filter((f) => f.trades > 0);
  const pos = withTrades.filter((f) => f.positive).length;
  const foldRate = withTrades.length ? pos / withTrades.length : 0;
  push('FOLD_CONSISTENCY_LOW', foldRate >= INTRADAY_GATE.minPositiveFoldRate, `양(+)폴드 ${pos}/${withTrades.length} (${(foldRate * 100).toFixed(0)}%, ≥${INTRADAY_GATE.minPositiveFoldRate * 100}%)`);
  // 하드 11) 승인 최소 표본(레드팀 1차 지적: OOS 8건·하드 p≤0.20은 21검정에서 우연 통과 4개)
  const daysN = oosDistinctDays === null ? new Set((allTrades || []).map((t) => t.entryDate)).size : Number(oosDistinctDays);
  push('INSUFFICIENT_SAMPLE_FOR_APPROVAL', oosN >= INTRADAY_GATE.minOosTradesForApproval && daysN >= INTRADAY_GATE.minOosEntryDays, `승인 요구: OOS 거래≥${INTRADAY_GATE.minOosTradesForApproval}(실측 ${oosN}), OOS 진입일≥${INTRADAY_GATE.minOosEntryDays}(실측 ${daysN})`);
  // 하드 12) 참고 전용 표본(MTF-2 1분봉 8거래일)
  if (referenceOnly) push('REFERENCE_ONLY_SAMPLE', false, '참고 전용 표본(1분봉 8거래일) — 채택 판정·FDR 가족에서 제외');
  // 다중검정 BH-FDR — 레드팀 지적 반영으로 소프트→하드 상향. 참고 전용(MTF-2)은 사전 제외(FDR_NOT_EVALUATED)
  const q = fdrQ === null ? 1 : Number(fdrQ);
  if (referenceOnly) checks.push({ code: 'FDR_NOT_EVALUATED', pass: true, detail: '참고 전용 — BH-FDR 가족(주요 18검정)에서 사전 제외' });
  else push('MULTIPLE_TESTING_FDR', q <= INTRADAY_GATE.maxFdrQValue, `BH-FDR q=${q} (≤${INTRADAY_GATE.maxFdrQValue}, 가족 m=${INTRADAY_GATE.fdrFamilyM ?? 18})`, false);

  const hard = blockers.filter((b) => !b.soft);
  const soft = blockers.filter((b) => b.soft);
  const verdict = blockers.length === 0 ? 'ADOPT' : (hard.length === 0 ? 'HOLD' : 'QUARANTINE');
  return { pass: blockers.length === 0, verdict, blockers, checks, hardCount: hard.length, softCount: soft.length, degradation: +degradation.toFixed(3), foldRate: +foldRate.toFixed(2), breakevenWinRatePct: breakevenWinRate(oosMetrics) };
}

// ---------- 한 (전략 × 시장범위) 평가 ----------
export function calendarFor(strategy, datasets, scope) {
  const set = new Set();
  const ctxSet = strategy.timeframe === '15m' ? Object.values(datasets.ctx15m) : Object.values(datasets.ctx5m);
  for (const c of ctxSet) {
    if (scope !== 'ALL' && c.market !== scope) continue;
    for (const d of c.days) {
      if (strategy.exit1m) {
        const m = datasets.ctx1m[c.symbol];
        if (!m || !m.days.some((x) => x.date === d.date)) continue;
      }
      set.add(d.date);
    }
  }
  return [...set].sort();
}

/**
 * 전략 1개 × 시장범위(ALL/KR/US) 평가.
 * @param {object} args {strategy, overlay, datasets, scope, isRatio=0.7, mcRuns=1000, seed=20261227}
 */
export function evaluateIntradayTest({ strategy, overlay = {}, datasets, scope = 'ALL', isRatio = 0.7, mcRuns = 1000, seed = 20261227, simOpts = {} }) {
  const tfKey = strategy.timeframe === '15m' ? 'ctx15m' : 'ctx5m';
  const symbols = Object.keys(datasets[tfKey]).filter((s) => scope === 'ALL' || datasets[tfKey][s].market === scope);
  // 분할 경계는 모든 스코프가 같은 달력(ALL 합집합)으로 고정 — KR+US 거래 합집합 = ALL 거래가 되도록(레드팀 대사 지적)
  const datesAll = calendarFor(strategy, datasets, 'ALL');
  const dates = datesAll;
  const scopeDates = calendarFor(strategy, datasets, scope);
  const split = splitCalendar(dates, isRatio, 3);
  const scopeIsDays = scopeDates.filter((d) => d <= split.isEndDate).length;
  const scopeOosDays = scopeDates.filter((d) => d >= split.oosStartDate).length;

  // 종목별 aux (HTF 정렬·일봉 필터) — 파라미터는 시장별로 다를 수 있어 시장 단위로 미리 계산
  const auxBySymbol = {};
  for (const sym of symbols) {
    const ctx = datasets[tfKey][sym];
    const market = ctx.market;
    const params = resolveParams(strategy, market, overlay);
    const aux = {};
    if (strategy.htf === '15m') {
      aux.htf = datasets.ctx15m[sym];
      aux.htfIdx = alignHtf(datasets.ctx15m[sym], ctx, 900, 300);
    }
    if (strategy.daily) {
      const dctx = datasets.daily[sym];
      aux.dailyOk = dctx ? alignDaily(dctx, ctx, params.trendMode || 'SMA50_200', params.minRet20Pct ?? null) : new Array(ctx.n).fill(false);
    }
    auxBySymbol[sym] = { params, aux, ctx };
  }

  const runAll = (slippageMultiplier, startDate = null, endDate = null, simOpts = {}) => {
    const out = [];
    let gapExcluded = 0, gapEntrySkipped = 0;
    for (const sym of symbols) {
      const { ctx, params, aux } = auxBySymbol[sym];
      const common = { ctx, strategy, params, market: ctx.market, startDate, endDate, slippageMultiplier, aux, simOpts };
      const t = strategy.exit1m
        ? simulateIntraday1mExit({ ...common, ctx1m: datasets.ctx1m[sym], dayMap1m: datasets.ctx1mDayMap[sym] })
        : simulateIntraday(common);
      const st = t.stats || { gapInHold: 0, gapEntrySkipped: 0 };
      gapEntrySkipped += st.gapEntrySkipped;
      for (const tr of t) { if (tr.gapInHold) gapExcluded++; out.push(tr); }
    }
    out.sort((a, b) => a.entryTs - b.entryTs || String(a.symbol).localeCompare(String(b.symbol)));
    return Object.assign(out, { gapExcluded, gapEntrySkipped });
  };

  const allTrades = runAll(1, null, null, simOpts);
  const gapExcludedAll = allTrades.gapExcluded; // 보유 중 결측 → GAP_FORCED(결측 후 첫 관측봉 시가 청산)으로 보존, 건수만 기록
  const isTrades = allTrades.filter((t) => t.entryDate <= split.isEndDate);
  const oosTrades = allTrades.filter((t) => t.entryDate >= split.oosStartDate);
  const stressAll = runAll(INTRADAY_GATE.costStressMultiplier);
  const stressOosTrades = stressAll.filter((t) => t.entryDate >= split.oosStartDate);
  const isMetrics = computeMetrics(isTrades, { startDate: split.isStartDate, endDate: split.isEndDate });
  const oosMetrics = computeMetrics(oosTrades, { startDate: split.oosStartDate, endDate: split.oosEndDate });
  const stressOos = computeMetrics(stressOosTrades, { startDate: split.oosStartDate, endDate: split.oosEndDate });

  const folds = split.blocks.map((b) => {
    const tr = runAll(1, b.startDate, b.endDate);
    const m = computeMetrics(tr, { startDate: b.startDate, endDate: b.endDate });
    return { fold: b.fold, startDate: b.startDate, endDate: b.endDate, trades: m.trades, expectancyR: m.expectancyR, expectancyPct: m.expectancyPct, profitFactor: m.profitFactor, winRatePct: m.winRatePct, mddPct: m.mddPct, totalReturnPct: m.totalReturnPct, positive: m.trades > 0 && m.expectancyR > 0 };
  });
  const wfSummary = {
    folds: folds.length, foldsWithTrades: folds.filter((f) => f.trades > 0).length,
    positiveFolds: folds.filter((f) => f.positive).length,
    positiveFoldRate: folds.filter((f) => f.trades > 0).length ? +(folds.filter((f) => f.positive).length / folds.filter((f) => f.trades > 0).length).toFixed(2) : 0,
    worstExpectancyR: folds.filter((f) => f.trades > 0).length ? Math.min(...folds.filter((f) => f.trades > 0).map((f) => f.expectancyR)) : 0,
  };

  const mc = monteCarloGate(oosTrades, { runs: mcRuns, seed, extraSlippageMaxPct: 0.20, positionWeight: 0.2, clusterBy: 'entryDate' });
  // 귀무가설 중심화 클러스터 부트스트랩 p (BH-FDR 입력) — GPT 레드팀 지적 반영
  const pNull = nullCenteredClusterP(oosTrades, { runs: Math.max(2000, mcRuns), seed, clusterBy: 'entryDate' });
  // 랜덤 진입 베이스라인(같은 종목·날·시간대·청산규칙) — 두 모델 공통 지적 반영
  const randomBaseline = randomEntryBaseline({ strategy, symbols, auxBySymbol, datasets, tfKey, split, oosTrades, runs: 200, seed });
  // 강건성: 당일 강제청산 체결가를 마지막 봉 종가 대신 마지막 봉 시가(보수적)로 바꿔 재실행
  const eodAll = runAll(1, null, null, { ...simOpts, eodExitOpen: true });
  const eodOos = eodAll.filter((t) => t.entryDate >= split.oosStartDate);
  const eodOosMetrics = computeMetrics(eodOos, { startDate: split.oosStartDate, endDate: split.oosEndDate });
  const robustness = { eodExitOpenOos: { trades: eodOosMetrics.trades, winRatePct: eodOosMetrics.winRatePct, expectancyR: eodOosMetrics.expectancyR, expectancyPct: eodOosMetrics.expectancyPct, profitFactor: eodOosMetrics.profitFactor } };
  const oosDistinctDays = new Set(oosTrades.map((t) => t.entryDate)).size;
  const referenceOnly = Boolean(strategy.referenceOnly);
  const oosGrossExpectancyPct = oosTrades.length ? +(oosTrades.reduce((a, t) => a + t.grossRetPct, 0) / oosTrades.length).toFixed(3) : 0;
  const avgStopPctOos = oosTrades.length ? +(oosTrades.reduce((a, t) => a + t.stopPct, 0) / oosTrades.length).toFixed(3) : null;
  const avgCostPctOos = oosTrades.length ? +(oosTrades.reduce((a, t) => a + t.costPct, 0) / oosTrades.length).toFixed(3) : null;
  const diagnostics = {
    oosGrossExpectancyPct, avgStopPctOos, avgCostPctOos,
    expectancyRWithCostDenom: avgStopPctOos ? +(oosMetrics.expectancyPct / (avgStopPctOos + (avgCostPctOos || 0))).toFixed(3) : null,
    note: 'expectancyR(기본)=net/stopPct(명목 손절폭). expectancyRWithCostDenom=net/(stopPct+왕복비용) — 비용 포함 실제 위험 기준 보수적 R.',
  };

  // 시장별 비용(혼합 스코프면 거래별 costPct 평균)
  const avgCostPct = allTrades.length ? allTrades.reduce((a, t) => a + t.costPct, 0) / allTrades.length : roundTripCostPct(scope === 'US' ? 'US' : 'KR', 1);
  const costPctMain = roundTripCostPct(scope === 'US' ? 'US' : 'KR', 1);
  const extrasOos = intradayExtras(oosTrades, avgCostPct, scopeOosDays);
  const extrasIs = intradayExtras(isTrades, avgCostPct, scopeIsDays);
  // 총비용 2배(수수료·세금·슬리피지 전부 2배) 스트레스 — GPT 레드팀 지적(슬리피지 2배와 구분): 동일 거래 경로에서 net − costPct
  const stress2xOosTrades = oosTrades.map((t) => ({ ...t, retPct: +(t.retPct - t.costPct).toFixed(3), retR: +((t.retPct - t.costPct) / t.stopPct).toFixed(3), grossRetPct: t.grossRetPct, costPct: t.costPct * 2 }));
  const stress2xOos = computeMetrics(stress2xOosTrades, { startDate: split.oosStartDate, endDate: split.oosEndDate });

  const lookaheadBad = lookaheadViolations(allTrades, strategy.timeframe === '15m' ? 900 : 300).length;
  const overnightBad = overnightViolations(allTrades).length;
  const minTargetBad = minTargetViolations(allTrades).length;
  const targetParam = strategy.timeframe === '15m' && !strategy.daily && !strategy.htf ? (scope === 'US' ? resolveParams(strategy, 'US', overlay).targetPct : resolveParams(strategy, 'KR', overlay).targetPct)
    : (scope === 'US' ? resolveParams(strategy, 'US', overlay).targetPct : resolveParams(strategy, 'KR', overlay).targetPct);

  const gate = intradayGate({ oosMetrics, isMetrics, stressOos, folds, mc, allTrades, fdrQ: null, targetPct: targetParam, lookaheadBad, overnightBad, minTargetBad, oosDistinctDays, referenceOnly });

  const mddPct = oosMetrics.mddPct;
  return {
    testId: `${strategy.id}:${scope}`,
    strategyId: strategy.id, strategyName: strategy.name, kind: strategy.kind, timeframe: strategy.timeframe, htf: strategy.htf, exit1m: strategy.exit1m, daily: strategy.daily, scope,
    referenceOnly,
    symbols: symbols.length, universe: symbols,
    paramsKR: resolveParams(strategy, 'KR', overlay), paramsUS: resolveParams(strategy, 'US', overlay),
    calendar: { startDate: split.isStartDate, isEndDate: split.isEndDate, oosStartDate: split.oosStartDate, oosEndDate: split.oosEndDate, isDays: scopeIsDays, oosDays: scopeOosDays, totalDays: dates.length, scopeTotalDays: scopeDates.length, isRatio, splitCalendar: 'ALL 합집합 달력 고정(KR·US 동일 경계)' },
    is: isMetrics, oos: oosMetrics, stressOos, stress2xOos, folds, wfSummary, mc, pNullCluster: pNull, randomBaseline, robustness,
    oosDistinctDays,
    diagnostics,
    extras: { is: extrasIs, oos: extrasOos, avgCostPct: +avgCostPct.toFixed(3), costPctKR: roundTripCostPct('KR', 1), costPctUS: roundTripCostPct('US', 1), stressCostKR: roundTripCostPct('KR', 2), stressCostUS: roundTripCostPct('US', 2) },
    lookaheadBad, overnightBad, minTargetBad,
    gate, fdrQ: null,
    tradeCounts: { all: allTrades.length, is: isTrades.length, oos: oosTrades.length, stressOos: stressOosTrades.length, gapForcedAll: gapExcludedAll, gapEntrySkipped: allTrades.gapEntrySkipped || 0 },
    sampleTrades: oosTrades.slice(0, 12),
    _oosTrades: oosTrades, _allTrades: allTrades,
  };
}

/** datasets 빌더: 캐시 문서 4종 → 컨텍스트 맵 */
export function buildDatasets({ doc5m, doc15m, doc1m, doc1d, buildContext, buildDailyContext }) {
  const ctx5m = {}, ctx15m = {}, ctx1m = {}, ctx1mDayMap = {}, daily = {};
  for (const sym of Object.keys(doc5m.series)) ctx5m[sym] = buildContext(doc5m, sym);
  for (const sym of Object.keys(doc15m.series)) ctx15m[sym] = buildContext(doc15m, sym);
  for (const sym of Object.keys(doc1m.series)) {
    ctx1m[sym] = buildContext(doc1m, sym);
    const m = new Map();
    for (const d of ctx1m[sym].days) m.set(d.date, { start: d.start, end: d.end });
    ctx1mDayMap[sym] = m;
  }
  for (const sym of Object.keys(doc5m.series)) {
    const market = doc5m.series[sym].market;
    daily[sym] = buildDailyContext(doc1d, sym, market);
  }
  return { ctx5m, ctx15m, ctx1m, ctx1mDayMap, daily };
}
