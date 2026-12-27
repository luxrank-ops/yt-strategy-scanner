// strategy-lab/src/paper-trading.mjs — ④ 페이퍼 트레이딩(모의 실전) 피드백 루프
// 실주문 없음(절대 브로커 API 호출 안 함). 가상 체결 원장(ledger) 스키마·시뮬레이터·괴리 진단·교정 제안.
//  - 신호: 백테스트 트레이드(또는 스캐너 신호) → 계획 진입가(다음 봉 시가)·손절/목표
//  - 가상 체결: 진입·청산 슬리피지 = 기준 + U(0, jitterMax), 부분 미체결 확률(1−fillProb)
//  - 원장(ledger): fills(체결 단위) + trades(왕복 단위) + periods(월별 손익) + assumptions
//  - 괴리 진단: 백테스트 기대 vs 페이퍼 실적(슬리피지·체결률·승률·기대수익) → 교정 제안(corrections)
import crypto from 'node:crypto';
import { mulberry32 } from './montecarlo.mjs';
import { COST_MODEL, roundTripCostPct } from './config.mjs';
import { computeMetrics } from './backtest.mjs';

export const PAPER_SCHEMA_VERSION = '1.0.0';

export const PAPER_ASSUMPTIONS = Object.freeze({
  commissionPctPerSide: COST_MODEL.commissionPctPerSide,
  taxSellPctKR: COST_MODEL.taxSellPctKR,
  slippagePctPerSide: COST_MODEL.slippagePctPerSide,
  fillProbability: 0.97,
  slippageJitterMaxPct: 0.15,
  startingEquityKrw: 10_000_000,
  note: '가상 체결 전용 — 브로커·실주문 연동 없음',
});

export function paramsHash(params) {
  return crypto.createHash('sha256').update(JSON.stringify(params || {})).digest('hex').slice(0, 16);
}

export function createPaperLedger({ strategyId, params, startingEquityKrw = PAPER_ASSUMPTIONS.startingEquityKrw, createdAt = new Date().toISOString(), assumptions = {} } = {}) {
  return {
    schemaVersion: PAPER_SCHEMA_VERSION,
    strategyId: strategyId || null,
    paramsHash: params ? paramsHash(params) : null,
    startingEquityKrw,
    createdAt,
    assumptions: { ...PAPER_ASSUMPTIONS, ...assumptions },
    trades: [],
    fills: [],
    periods: [],
  };
}

/** 백테스트 트레이드 → 페이퍼 신호(계획) */
export function signalFromTrade(t, strategyId) {
  return {
    tradeId: `${strategyId || t.strategyId || 's'}:${t.symbol}:${t.entryDate}`,
    strategyId: strategyId || t.strategyId || null,
    symbol: t.symbol, signalDate: t.signalDate || null, entryDate: t.entryDate, exitDate: t.exitDate,
    entryPrice: t.entryPrice, exitPrice: t.exitPrice,
    stopPct: t.stopPct, tp1Pct: t.tp1Pct, tp2Pct: t.tp2Pct,
    grossRetPct: t.grossRetPct, exitReason: t.exitReason, holdDays: t.holdDays,
  };
}

/**
 * 가상 체결 시뮬레이터 — 실주문 0건. 신호마다 다음 봉 시가 체결을 가정하고 슬리피지 지터·미체결을 주입.
 */
export function simulatePaperFills({ signals, assumptions = {}, seed = 20261227 }) {
  const cfg = { ...PAPER_ASSUMPTIONS, ...assumptions };
  const rand = mulberry32(seed);
  const fills = [];
  const trades = [];
  let skipped = 0;
  for (const s of signals || []) {
    const id = s.tradeId;
    // 미체결(유동성·호가 부족) 확률
    if (rand() > cfg.fillProbability) {
      skipped++;
      fills.push({ fillId: `${id}:entry`, tradeId: id, strategyId: s.strategyId, symbol: s.symbol, side: 'BUY', plannedPrice: s.entryPrice, filledPrice: null, qty: 0, slippagePct: null, feeKrw: 0, taxKrw: 0, filledAt: s.entryDate, status: 'SKIPPED_NO_FILL' });
      continue;
    }
    const slipEntry = cfg.slippagePctPerSide + rand() * cfg.slippageJitterMaxPct;
    const slipExit = cfg.slippagePctPerSide + rand() * cfg.slippageJitterMaxPct;
    const entryFill = +(s.entryPrice * (1 + slipEntry / 100)).toFixed(4);
    const exitFill = +(s.exitPrice * (1 - slipExit / 100)).toFixed(4);
    const gross = ((exitFill / entryFill) - 1) * 100; // 체결가에 슬리피지가 이미 반영됨
    const tax = s.symbol.endsWith('.KS') || s.symbol.endsWith('.KQ') || /^\d{6}/.test(s.symbol) ? cfg.taxSellPctKR : 0;
    const costPct = cfg.commissionPctPerSide * 2 + tax; // 슬리피지 제외(가격에 1회만 반영)
    const netRetPct = +(gross - costPct).toFixed(3);
    const stopPct = Number(s.stopPct) > 0 ? Number(s.stopPct) : 4.5;
    const notional = Math.round(cfg.startingEquityKrw * 0.2);
    const qty = Math.max(1, Math.floor(notional / entryFill));
    const feeKrw = Math.round(qty * entryFill * (cfg.commissionPctPerSide / 100) + qty * exitFill * (cfg.commissionPctPerSide / 100));
    const taxKrw = Math.round(qty * exitFill * (tax / 100));
    fills.push({ fillId: `${id}:entry`, tradeId: id, strategyId: s.strategyId, symbol: s.symbol, side: 'BUY', plannedPrice: s.entryPrice, filledPrice: entryFill, qty, slippagePct: +slipEntry.toFixed(3), feeKrw: Math.round(feeKrw / 2), taxKrw: 0, filledAt: s.entryDate, status: 'FILLED' });
    fills.push({ fillId: `${id}:exit`, tradeId: id, strategyId: s.strategyId, symbol: s.symbol, side: 'SELL', plannedPrice: s.exitPrice, filledPrice: exitFill, qty, slippagePct: +slipExit.toFixed(3), feeKrw: Math.ceil(feeKrw / 2), taxKrw, filledAt: s.exitDate, status: 'FILLED' });
    trades.push({
      tradeId: id, strategyId: s.strategyId, symbol: s.symbol,
      entryDate: s.entryDate, entryPlanned: s.entryPrice, entryFill,
      exitDate: s.exitDate, exitPlanned: s.exitPrice, exitFill,
      qty, slippageEntryPct: +slipEntry.toFixed(3), slippageExitPct: +slipExit.toFixed(3),
      grossRetPct: +gross.toFixed(3), retPct: netRetPct, retR: +(netRetPct / stopPct).toFixed(3),
      holdDays: s.holdDays, exitReason: s.exitReason, status: 'CLOSED', mode: 'PAPER',
    });
  }
  const total = (signals || []).length;
  return { fills, trades, assumptions: cfg, seed, stats: { signals: total, filled: trades.length, skipped, fillRatePct: total ? +(((total - skipped) / total) * 100).toFixed(2) : 0 } };
}

/** 기간별(월) 손익 집계 */
export function computePeriods(trades) {
  const by = new Map();
  for (const t of trades || []) {
    const period = String(t.exitDate || '').slice(0, 7) || 'unknown';
    if (!by.has(period)) by.set(period, []);
    by.get(period).push(t);
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([period, list]) => {
    let eq = 1;
    for (const t of list) eq *= 1 + 0.2 * (t.retPct / 100);
    return { period, trades: list.length, netPct: +((eq - 1) * 100).toFixed(3), winRatePct: +((list.filter((t) => t.retPct > 0).length / list.length) * 100).toFixed(1) };
  });
}

/** 원장에 트레이드 추가 + 기간 재계산(불변 복사 반환) */
export function appendPaperTrades(ledger, { trades = [], fills = [] }) {
  const next = JSON.parse(JSON.stringify(ledger));
  next.trades.push(...trades);
  next.fills.push(...fills);
  next.periods = computePeriods(next.trades);
  next.updatedAt = new Date().toISOString();
  return next;
}

function consecutiveNeg(periods) {
  let run = 0, maxRun = 0;
  for (const p of periods) { if (Number(p.netPct) < 0) { run++; maxRun = Math.max(maxRun, run); } else run = 0; }
  return { consecutive: run, maxConsecutive: maxRun };
}

/**
 * 백테스트 vs 페이퍼 괴리 진단 및 교정 제안.
 * @param {object} args {paperTrades, backtestTrades, assumptions, periods}
 */
export function reconcilePaperVsBacktest({ paperTrades, backtestTrades, assumptions = {}, periods = null, fillStats = null }) {
  const cfg = { ...PAPER_ASSUMPTIONS, ...assumptions };
  const paper = paperTrades || [];
  const bt = backtestTrades || [];
  const pm = computeMetrics(paper);
  const bm = computeMetrics(bt);
  const slips = paper.flatMap((t) => [t.slippageEntryPct, t.slippageExitPct]).filter(Number.isFinite);
  const avgSlip = slips.length ? slips.reduce((a, b) => a + b, 0) / slips.length : null;
  const fillRatePct = fillStats ? Number(fillStats.fillRatePct) : (paper.length ? 100 : 0);
  const gaps = {
    slippageGapPct: avgSlip !== null ? +(avgSlip - cfg.slippagePctPerSide).toFixed(3) : null,
    winRateGapPct: +(pm.winRatePct - bm.winRatePct).toFixed(1),
    expectancyGapR: +(pm.expectancyR - bm.expectancyR).toFixed(3),
    profitFactorGap: +(Math.min(99, pm.profitFactor) - Math.min(99, bm.profitFactor)).toFixed(2),
  };
  const diagnoses = [];
  const corrections = [];
  if (gaps.slippageGapPct !== null && gaps.slippageGapPct > 0.10) {
    diagnoses.push('SLIPPAGE_UNDERESTIMATED');
    corrections.push({ target: 'assumptions.slippagePctPerSide', from: cfg.slippagePctPerSide, to: +(avgSlip + 0.05).toFixed(3), reason: `실측 평균 슬리피지 ${avgSlip.toFixed(3)}%가 가정(${cfg.slippagePctPerSide}%)+0.10%p보다 높음` });
  }
  if (Math.abs(gaps.winRateGapPct) > 10) {
    diagnoses.push('WINRATE_DIVERGENCE');
    corrections.push({ target: 'strategyReview', action: 'RE_AUDIT', reason: `페이퍼 승률 ${pm.winRatePct}% vs 백테스트 ${bm.winRatePct}% (${gaps.winRateGapPct}pp 차이) — 국면 변화·신호 재현성 점검` });
  }
  if (gaps.expectancyGapR < -0.1) {
    diagnoses.push('EXPECTANCY_DIVERGENCE');
    corrections.push({ target: 'grade', action: 'DOWNGRADE_OR_QUARANTINE', reason: `페이퍼 기대수익 ${pm.expectancyR}R vs 백테스트 ${bm.expectancyR}R (${gaps.expectancyGapR}R) — 실전 괴리` });
  }
  if (paper.length < 10) {
    diagnoses.push('INSUFFICIENT_SAMPLE');
  } else if (fillRatePct < 95) {
    diagnoses.push('FILL_RATE_LOW');
    corrections.push({ target: 'entryPolicy', action: 'TIGHTEN_LIQUIDITY', reason: `체결률 ${fillRatePct}% (<95%) — 유동성·호가 조건 강화 또는 시장가 슬리피지 여유 확대` });
  }
  if (!diagnoses.length) diagnoses.push(pm.expectancyPct > 0 ? 'IN_LINE' : 'PERSISTENT_NEGATIVE');
  if (diagnoses.includes('PERSISTENT_NEGATIVE')) corrections.push({ target: 'grade', action: 'QUARANTINE', reason: `페이퍼 기대수익 ${pm.expectancyPct}% — 백테스트와 일치하나 지속 부진` });
  const consec = periods ? consecutiveNeg(periods) : null;
  if (consec && consec.consecutive >= 3) {
    corrections.push({ target: 'grade', action: 'QUARANTINE', reason: `${consec.consecutive}기간 연속 손실` });
  }
  return {
    paper: { trades: pm.trades, winRatePct: pm.winRatePct, expectancyR: pm.expectancyR, profitFactor: Math.min(99, pm.profitFactor), totalReturnPct: pm.totalReturnPct, mddPct: pm.mddPct, avgSlippagePct: avgSlip !== null ? +avgSlip.toFixed(3) : null },
    backtest: { trades: bm.trades, winRatePct: bm.winRatePct, expectancyR: bm.expectancyR, profitFactor: Math.min(99, bm.profitFactor), totalReturnPct: bm.totalReturnPct, mddPct: bm.mddPct },
    gaps, diagnoses, corrections,
    consecutiveUnderperform: consec,
    fillRatePct,
  };
}
