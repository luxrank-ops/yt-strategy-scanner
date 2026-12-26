// ==========================================================================
// src/backtest.js — 1년(250거래일) 매매법 과거 수익률 백테스터 & 동적 종목 풀 (v9.0)
// GitHub 검증 오픈소스:
// 1. bennycode/trading-signals (v8.4.1): 고정밀 ATR(14), ADX(14), RSI(14), SMA 지표
// 2. simple-statistics (v8.0.1)        : 평균, 표본표준편차, 연환산 샤프지수 정밀 연산
// 3. MikeMcl/decimal.js (v10.6.0)      : 복리 누적 수익률·자산곡선·MDD 부동소수점 오차 0%
// ==========================================================================

import Decimal from 'decimal.js';
import * as ss from 'simple-statistics';
import { ATR, ADX, RSI, SMA } from 'trading-signals';
import { calculateBacktestConfidence } from './engine-guard.js';

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json,text/plain,*/*',
};

export const FEE_SLIPPAGE_PCT = 0.25; // 왕복 거래세·수수료·슬리피지 현실 반영 (0.25%)
const DEFAULT_MAX_HOLD_DAYS = 20;

// 2025~2026 국내·미국 주도 섹터(방산·조선·전력·K-푸드·AI) 추가 핵심 종목 풀
export const EXPANDED_LEADER_STOCKS = [
  { symbol: '012450.KS', code: '012450', name: '한화에어로스페이스', market: 'KR', exchange: 'KOSPI', sector: '방산' },
  { symbol: '329180.KS', code: '329180', name: 'HD현대중공업', market: 'KR', exchange: 'KOSPI', sector: '조선' },
  { symbol: '064350.KS', code: '064350', name: '현대로템', market: 'KR', exchange: 'KOSPI', sector: '방산' },
  { symbol: '298040.KS', code: '298040', name: '효성중공업', market: 'KR', exchange: 'KOSPI', sector: '전력기기' },
  { symbol: '003230.KS', code: '003230', name: '삼양식품', market: 'KR', exchange: 'KOSPI', sector: 'K-푸드' },
  { symbol: '079550.KS', code: '079550', name: 'LIG넥스원', market: 'KR', exchange: 'KOSPI', sector: '방산' },
  { symbol: '010120.KS', code: '010120', name: 'LS ELECTRIC', market: 'KR', exchange: 'KOSPI', sector: '전력기기' },
  { symbol: '257720.KQ', code: '257720', name: '실리콘투', market: 'KR', exchange: 'KOSDAQ', sector: 'K-뷰티' },
  { symbol: '087010.KQ', code: '087010', name: '펩트론', market: 'KR', exchange: 'KOSDAQ', sector: '바이오' },
  { symbol: 'PLTR', code: 'PLTR', name: 'Palantir', market: 'US', exchange: 'US', sector: 'AI 소프트웨어' },
  { symbol: 'AVGO', code: 'AVGO', name: 'Broadcom', market: 'US', exchange: 'US', sector: 'AI 반도체' },
  { symbol: 'TSM', code: 'TSM', name: 'TSMC', market: 'US', exchange: 'US', sector: '파운드리' },
  { symbol: 'MU', code: 'MU', name: 'Micron', market: 'US', exchange: 'US', sector: 'HBM 메모리' },
  { symbol: 'NFLX', code: 'NFLX', name: 'Netflix', market: 'US', exchange: 'US', sector: '콘텐츠' },
  { symbol: 'IONQ', code: 'IONQ', name: 'IonQ', market: 'US', exchange: 'US', sector: '양자컴퓨팅' },
];

let dynamicCache = { ts: 0, items: [] };

/** 네이버 증권 국내 거래대금 상위 동적 종목 수집 (1시간 메모리 캐시 + 실패 시 리더 풀 안전 폴백) */
export async function fetchDynamicTopStocks() {
  if (dynamicCache.items.length && (Date.now() - dynamicCache.ts) < 3600000) {
    return dynamicCache.items;
  }
  const collected = [];
  try {
    const urls = [
      { url: 'https://m.stock.naver.com/api/stocks/marketValue/KOSPI?page=1&pageSize=12', exchange: 'KOSPI', suffix: '.KS' },
      { url: 'https://m.stock.naver.com/api/stocks/up/KOSDAQ?page=1&pageSize=8', exchange: 'KOSDAQ', suffix: '.KQ' },
    ];
    const responses = await Promise.allSettled(urls.map(async (u) => {
      const r = await fetch(u.url, { headers: BROWSER_HEADERS });
      if (!r.ok) return [];
      const d = await r.json();
      const arr = Array.isArray(d?.stocks) ? d.stocks : [];
      return arr
        .filter((s) => s && /^\d{6}$/.test(String(s.itemCode || '')))
        .map((s) => ({
          symbol: `${s.itemCode}${u.suffix}`,
          code: String(s.itemCode),
          name: String(s.stockName || s.itemCode).slice(0, 30),
          market: 'KR',
          exchange: u.exchange,
          sector: '동적 상위주',
        }));
    }));
    responses.forEach((res) => {
      if (res.status === 'fulfilled' && Array.isArray(res.value)) {
        collected.push(...res.value);
      }
    });
  } catch {
    // 네트워크 실패 시 EXPANDED_LEADER_STOCKS로 안전 폴백
  }
  const merged = [...EXPANDED_LEADER_STOCKS, ...collected];
  dynamicCache = { ts: Date.now(), items: merged };
  return merged;
}

/**
 * bennycode/trading-signals 기반 1회 사전 지표 계산 (백테스트·Walk-Forward 고속 탐색 공용)
 * - 종목당 1회만 실행해 SMA(5/20/60), RSI(14), ATR(14), ADX(14), 20일 평균거래량을 배열로 반환
 */
export function precomputeIndicatorSeries(bars) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const ma5Arr = new Array(n).fill(null);
  const ma20Arr = new Array(n).fill(null);
  const ma60Arr = new Array(n).fill(null);
  const rsiArr = new Array(n).fill(50);
  const atrPctArr = new Array(n).fill(2.5);
  const adxArr = new Array(n).fill(20);
  const avgVol20Arr = new Array(n).fill(1);

  const sma5 = new SMA(5);
  const sma20 = new SMA(20);
  const sma60 = new SMA(60);
  const rsi14 = new RSI(14);
  const atr14 = new ATR(14);
  const adx14 = new ADX(14);
  const volSma20 = new SMA(20);

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const c = Number(b.close);
    const h = Number(b.high) > 0 ? Number(b.high) : c;
    const l = Number(b.low) > 0 ? Number(b.low) : c;
    const v = Number(b.vol ?? b.volume ?? 0);

    // 이전 20일 평균 거래량 기록 (당일 거래량 미포함으로 미래참조 차단)
    if (volSma20.isStable) {
      avgVol20Arr[i] = Math.max(1, Number(volSma20.getResult()));
    }
    if (Number.isFinite(v)) volSma20.add(v);

    if (Number.isFinite(c) && c > 0) {
      sma5.add(c);
      sma20.add(c);
      sma60.add(c);
      rsi14.add(c);
      atr14.add({ high: h, low: l, close: c });
      adx14.add({ high: h, low: l, close: c });

      if (sma5.isStable) ma5Arr[i] = Number(sma5.getResult());
      if (sma20.isStable) ma20Arr[i] = Number(sma20.getResult());
      if (sma60.isStable) ma60Arr[i] = Number(sma60.getResult());
      if (rsi14.isStable) rsiArr[i] = Number(rsi14.getResult());
      if (atr14.isStable) atrPctArr[i] = (Number(atr14.getResult()) / c) * 100;
      if (adx14.isStable) adxArr[i] = Number(adx14.getResult());
    }
  }

  return { ma5Arr, ma20Arr, ma60Arr, rsiArr, atrPctArr, adxArr, avgVol20Arr };
}

/**
 * 단일 종목 백테스트 시뮬레이션 (v9.0: 기본 모드 + 5대 퀀트 업그레이드 필터 선택 적용 + Walk-Forward 구간 분할 지원)
 */
export function simulateSingleStock(stockMeta, bars, st, opts = {}) {
  const trades = [];
  if (!Array.isArray(bars) || bars.length < 40) return trades;

  const series = opts.series || precomputeIndicatorSeries(bars);
  const { ma5Arr, ma20Arr, ma60Arr, rsiArr, atrPctArr, adxArr, avgVol20Arr } = series;

  const maRule = String(st.maRule || 'PRICE_NEAR_MA20').toUpperCase();
  const rsiMin = Number(st.rsiMin) || 35;
  const rsiMax = Number(st.rsiMax) || 68;
  const volReq = Math.max(0.5, Number(st.volumeRatio) || 1.1);
  const baseStopPct = Math.max(1, Number(st.stopLossPct) || 4.5);
  const baseTp1Pct = Math.max(2, Number(st.sellTargetPct) || 8.5);
  const baseTpFinalPct = Math.max(baseTp1Pct, Number(st.takeProfitPct) || 15);

  const qf = (st.quantFilters && typeof st.quantFilters === 'object') ? st.quantFilters : {};
  const useRegime60 = Boolean(qf.regime60);
  const useBullCandle = Boolean(qf.bullCandle);
  const minAdx = Number(qf.minAdx) > 0 ? Number(qf.minAdx) : 0;
  const useAtrDynamic = Boolean(qf.atrDynamic);
  const atrStopMult = Number(qf.atrStopMult) || 2.3;
  const atrTp1Mult = Number(qf.atrTp1Mult) || 1.6;
  const atrTp2Mult = Number(qf.atrTp2Mult) || 3.8;
  const useSplitBreakeven = Boolean(qf.splitBreakeven);
  const trailPct = Number(qf.trailPct) > 0 ? Number(qf.trailPct) : 0;
  const useCloseStop = Boolean(qf.closeStop);
  const maxHoldDays = Math.max(5, Math.min(40, Number(qf.maxHoldDays) || DEFAULT_MAX_HOLD_DAYS));

  const n = bars.length;
  const minWarmup = useRegime60 ? 62 : 25;
  const startIdx = Math.max(minWarmup, Number.isFinite(opts.startIdx) ? opts.startIdx : minWarmup);
  // [v22.0 IS/OOS 경계 수정] opts.endIdx가 주어지면 진입·청산 모두 endIdx-1 이내로 제한한다.
  // (기존에는 청산이 n-1까지 이어져 In-Sample 거래가 Out-of-Sample 가격을 사용하는 누수가 있었다.)
  const hasEnd = Number.isFinite(opts.endIdx);
  const endIdx = hasEnd ? Math.min(n, opts.endIdx) : n - 1;
  const exitLimit = hasEnd ? Math.min(n - 1, endIdx - 1) : n - 1;
  const lastEntryIdx = hasEnd ? exitLimit : n - 2;
  if (exitLimit < 0 || startIdx >= lastEntryIdx) return trades; // 구간이 워밍업보다 짧으면 거래 0건

  let i = startIdx;
  while (i < lastEntryIdx) {
    const b = bars[i];
    const c = Number(b.close);
    const o = Number(b.open) > 0 ? Number(b.open) : c;
    const prevC = Number(bars[i - 1]?.close) || c;
    const ma5 = ma5Arr[i];
    const ma20 = ma20Arr[i];
    const ma60 = ma60Arr[i];
    const prevMa5 = ma5Arr[i - 1];
    const prevMa20 = ma20Arr[i - 1];
    const ma20Prev5 = i >= 5 ? ma20Arr[i - 5] : null;
    const volRatio = Number(b.vol ?? b.volume ?? 0) / Math.max(1, avgVol20Arr[i]);
    const rsi = rsiArr[i];
    const atrPct = atrPctArr[i];
    const adx = adxArr[i];

    let maPass = false;
    if (ma5 && ma20) {
      if (maRule === 'GOLDEN_CROSS') {
        maPass = Boolean(prevMa5 && prevMa20 && prevMa5 <= prevMa20 && ma5 > ma20);
      } else if (maRule === 'MA5_ABOVE_MA20') {
        maPass = ma5 > ma20 && c >= ma5 * 0.99;
      } else {
        const dist = Math.abs((c - ma20) / ma20) * 100;
        maPass = dist <= 4.5 && c >= ma20 * 0.96;
      }
    }

    // 5대 퀀트 업그레이드 진입 필터
    let filterPass = maPass && rsi >= rsiMin && rsi <= rsiMax && volRatio >= volReq;
    if (filterPass && useRegime60) {
      filterPass = Boolean(ma60 && c > ma60 && ma20 && ma20Prev5 && ma20 > ma20Prev5);
    }
    if (filterPass && useBullCandle) {
      filterPass = (c > o) && (c >= prevC);
    }
    if (filterPass && minAdx > 0) {
      filterPass = adx >= minAdx;
    }

    if (filterPass) {
      const entryIdx = i + 1;
      const entryBar = bars[entryIdx];
      // [v22.1] 진입일 시가가 없으면 당일 종가로 대체하지 않고 신호를 건너뛴다(같은 날 고가·저가로 청산하는 룩어헤드 차단).
      if (!entryBar || !Number.isFinite(Number(entryBar.open)) || !(Number(entryBar.open) > 0)) { i++; continue; }
      const entryPrice = Number(entryBar.open);
      const isDowntrendEntry = Boolean(ma60 && c < ma60);

      let stopPct = baseStopPct;
      let tp1Pct = baseTp1Pct;
      let tpFinalPct = baseTpFinalPct;

      if (useAtrDynamic) {
        stopPct = Math.max(4.2, Math.min(10.5, atrPct * atrStopMult));
        tp1Pct = Math.max(4.0, Math.min(12.0, atrPct * atrTp1Mult));
        tpFinalPct = Math.max(tp1Pct * 1.75, Math.min(24.0, atrPct * atrTp2Mult));
      }

      let curStopPrice = entryPrice * (1 - stopPct / 100);
      const targetPrice = entryPrice * (1 + tp1Pct / 100);
      const finalPrice = entryPrice * (1 + tpFinalPct / 100);

      let exitIdx = Math.min(exitLimit, entryIdx + maxHoldDays);
      let exitReason = `기간만료(${maxHoldDays}일)`;
      let partialDone = false;
      let realizedPct = 0;
      let remainWeight = 1.0;
      let peakPrice = entryPrice;
      let finalExitPrice = Number(bars[exitIdx].close);

      // [v22.0] 시가 진입 당일(entryIdx)의 장중 저가·고가도 손절·익절 검사에 포함한다.
      // [v22.1] 종가 손절 모드는 장중 익절을 먼저 반영하고 당일 종가로 잔여 물량만 손절한다.
      //         비분할 모드는 1차 목표가(targetPrice)에서 전량 청산한다(최종 목표가를 먼저 보던 사후선택 제거).
      for (let d = entryIdx; d <= Math.min(exitLimit, entryIdx + maxHoldDays); d++) {
        const lo = Number(bars[d].low);
        const hi = Number(bars[d].high);
        const cl = Number(bars[d].close);
        const op = Number(bars[d].open) > 0 ? Number(bars[d].open) : cl;
        if (hi > peakPrice) peakPrice = hi;

        // 1) 장중 손절(종가 손절 모드가 아닐 때) — 갭하락으로 시가가 손절가 아래이면 시가 체결.
        if (!useCloseStop) {
          const stopHit = lo > 0 && lo <= curStopPrice;
          if (stopHit) {
            const hitPrice = (op > 0 && op < curStopPrice) ? op : curStopPrice;
            realizedPct += remainWeight * (((hitPrice - entryPrice) / entryPrice) * 100);
            remainWeight = 0;
            exitIdx = d;
            finalExitPrice = hitPrice;
            exitReason = partialDone ? '분할익절 후 본절/트레일링 청산' : '손절 도달';
            break;
          }
        }

        // 2) 장중 익절
        let tpExited = false;
        if (useSplitBreakeven) {
          if (!partialDone && hi >= targetPrice) {
            const fill = (op > 0 && op > targetPrice) ? op : targetPrice;
            realizedPct += 0.5 * (((fill - entryPrice) / entryPrice) * 100);
            remainWeight = 0.5;
            partialDone = true;
            curStopPrice = entryPrice * 1.005; // 잔여 50% 본절(+0.5%) 보호!
          }
          if (partialDone && hi >= finalPrice) {
            realizedPct += remainWeight * tpFinalPct;
            remainWeight = 0;
            exitIdx = d;
            finalExitPrice = finalPrice;
            exitReason = '분할+최종 익절';
            tpExited = true;
            break;
          }
          if (partialDone && trailPct > 0) {
            curStopPrice = Math.max(curStopPrice, peakPrice * (1 - trailPct / 100));
          }
        } else if (hi >= targetPrice) {
          const fill = (op > 0 && op > targetPrice) ? op : targetPrice;
          realizedPct = ((fill - entryPrice) / entryPrice) * 100;
          remainWeight = 0;
          exitIdx = d;
          finalExitPrice = fill;
          exitReason = '1차 익절';
          tpExited = true;
          break;
        }
        if (tpExited) break;

        // 3) 종가 손절(종가 손절 모드) — 당일 익절을 반영한 뒤 남은 물량에만 적용한다.
        if (useCloseStop && cl > 0 && cl <= curStopPrice) {
          realizedPct += remainWeight * (((cl - entryPrice) / entryPrice) * 100);
          remainWeight = 0;
          exitIdx = d;
          finalExitPrice = cl;
          exitReason = partialDone ? '분할익절 후 본절/트레일링 청산' : '손절 도달';
          break;
        }
      }

      if (remainWeight > 0) {
        finalExitPrice = Number(bars[exitIdx].close);
        realizedPct += remainWeight * (((finalExitPrice - entryPrice) / entryPrice) * 100);
        if (partialDone) exitReason = '1차 분할익절 + 기간만료';
      }

      const netRetPct = Math.round((realizedPct - FEE_SLIPPAGE_PCT) * 100) / 100;
      trades.push({
        code: stockMeta.code,
        name: stockMeta.name,
        market: stockMeta.market,
        entryDate: entryBar.date,
        exitDate: bars[exitIdx].date,
        entryPrice: Math.round(entryPrice * 100) / 100,
        exitPrice: Math.round(finalExitPrice * 100) / 100,
        holdDays: exitIdx - entryIdx,
        netRetPct,
        exitReason,
        isDowntrendEntry,
      });

      i = exitIdx + 1;
    } else {
      i++;
    }
  }
  return trades;
}

/**
 * 거래 목록에서 고정밀 성과 지표(승률·PF·기대값·MDD·샤프·소르티노·칼마·자산곡선) 계산
 * [v22.1] 동시 보유를 순차 복리로 합산하던 왜곡을 제거한다:
 *  - 거래당 초기 자본의 30% 고정 투입, 동시 보유 최대 3개(총 노출 90% 상한, 레버리지 금지)
 * [v22.2] 슬롯 배정은 당시 알 수 있는 값(입력 순서)으로만 하고, 당일 청산 대금은 다음 거래일부터 재사용한다.
 */
export function evaluateTradeMetrics(allTrades) {
  const withIdx = (Array.isArray(allTrades) ? allTrades : [])
    .map((t, origIdx) => ({ t, origIdx }))
    .filter((x) => x.t && Number.isFinite(Number(x.t.netRetPct)));
  const sorted = withIdx
    .map((x) => ({ ...x.t, _origIdx: x.origIdx }))
    .sort((a, b) => String(a.exitDate || '').localeCompare(String(b.exitDate || '')));

  const INITIAL = 100;
  const STAKE = 30;           // 거래당 초기 자본의 30% 고정 투입
  const MAX_CONCURRENT = 3;   // 동시 노출 최대 90%
  let cash = new Decimal(INITIAL);
  const open = new Map();     // 거래 인덱스 -> 투입 원금(Decimal)
  const skipped = new Set();  // 슬롯·현금 부족으로 실행 불가한 신호

  const byDate = new Map();
  const bucket = (date) => {
    const key = String(date || '');
    if (!byDate.has(key)) byDate.set(key, { entries: [], exits: [] });
    return byDate.get(key);
  };
  sorted.forEach((tr, idx) => {
    const eDate = String(tr.entryDate || tr.exitDate || '');
    const xDate = String(tr.exitDate || tr.entryDate || '');
    bucket(eDate).entries.push(idx);
    bucket(xDate).exits.push(idx);
  });

  let wins = 0;
  let losses = 0;
  let stopLossCount = 0;
  let downtrendEntryCount = 0;
  let grossProfit = new Decimal(0);
  let grossLoss = new Decimal(0);
  let peak = new Decimal(INITIAL);
  let maxDd = new Decimal(0);
  let maxExposurePct = 0;
  let closedCount = 0;
  const equityCurve = [{ tradeNo: 0, date: '시작', equity: INITIAL }];
  const retSeries = [];
  const executedDates = [];

  const totalStaked = () => Array.from(open.values()).reduce((a, b) => a.plus(b), new Decimal(0));
  const currentEquity = () => cash.plus(totalStaked());

  for (const date of Array.from(byDate.keys()).sort()) {
    const g = byDate.get(date);
    // 1) 당일 진입은 전일 종가 기준 가용 현금·슬롯으로만 배정한다(당일 청산 대금 재사용 금지).
    //    우선순위는 미래 청산일이 아니라 당시 알 수 있는 입력 순서(_origIdx)로 고정한다.
    g.entries.sort((a, b) => (sorted[a]._origIdx - sorted[b]._origIdx));
    for (const idx of g.entries) {
      const tr = sorted[idx];
      const stake = Decimal.min(STAKE, cash);
      if (open.size >= MAX_CONCURRENT || stake.lt(1)) {
        skipped.add(idx);
        tr.capacitySkipped = true;
        continue;
      }
      tr.capacitySkipped = false;
      cash = cash.minus(stake);
      open.set(idx, stake);
      const exposure = totalStaked();
      const expPct = exposure.div(cash.plus(exposure)).mul(100).toNumber();
      if (expPct > maxExposurePct) maxExposurePct = expPct;
    }
    // 2) 당일 청산(장중·종가)은 진입 배정 후에 처리한다. 청산 대금은 종가에 확정돼 다음 거래일부터 쓸 수 있다.
    let releasedToday = new Decimal(0);
    g.exits.sort((a, b) => (sorted[a]._origIdx - sorted[b]._origIdx));
    for (const idx of g.exits) {
      if (skipped.has(idx) || !open.has(idx)) continue;
      const tr = sorted[idx];
      const stake = open.get(idx);
      open.delete(idx);
      const r = new Decimal(Number(tr.netRetPct) || 0);
      const pnl = stake.mul(r).div(100);
      releasedToday = releasedToday.plus(stake).plus(pnl);
      closedCount++;
      retSeries.push(Number(tr.netRetPct));
      executedDates.push(String(tr.exitDate || ''));
      if (r.gt(0)) {
        wins++;
        grossProfit = grossProfit.plus(r);
      } else {
        losses++;
        grossLoss = grossLoss.plus(r.abs());
      }
      if (tr.exitReason === '손절 도달') stopLossCount++;
      if (tr.isDowntrendEntry) downtrendEntryCount++;

      const eq = cash.plus(releasedToday).plus(totalStaked());
      if (eq.gt(peak)) peak = eq;
      const dd = peak.gt(0) ? eq.minus(peak).div(peak).mul(100) : new Decimal(0);
      if (dd.lt(maxDd)) maxDd = dd;
      equityCurve.push({ tradeNo: closedCount, date: tr.exitDate, equity: eq.toDecimalPlaces(2).toNumber() });
    }
    cash = cash.plus(releasedToday);
  }

  const totalTrades = closedCount;
  const capacitySkippedTrades = skipped.size;
  const winRatePct = totalTrades > 0 ? Math.round((wins / totalTrades) * 1000) / 10 : 0;
  const finalEquity = currentEquity();
  const totalReturnPct = finalEquity.minus(INITIAL).toDecimalPlaces(2).toNumber();
  const maxDrawdownPct = maxDd.toDecimalPlaces(2).toNumber();
  const avgReturnPct = retSeries.length > 0 ? Math.round(ss.mean(retSeries) * 100) / 100 : 0;
  const stdDev = retSeries.length >= 2 ? ss.sampleStandardDeviation(retSeries) : 0;

  // [v22.1] 관측 기간(첫 거래~마지막 청산)으로 연환산 거래 빈도를 구해 샤프·소르티노를 보정한다.
  const dateMs = executedDates.map((d) => Date.parse(d)).filter((v) => Number.isFinite(v));
  const spanDays = dateMs.length >= 2 ? Math.max(1, (Math.max(...dateMs) - Math.min(...dateMs)) / 86400000) : 365;
  const years = Math.max(spanDays / 365.25, 1 / 52);
  const tradesPerYear = totalTrades > 0 ? Math.min(252, Math.max(1, totalTrades / years)) : 1;
  const annFactor = Math.sqrt(tradesPerYear);

  const sharpeRatio = stdDev > 0 ? Math.round(((avgReturnPct / stdDev) * annFactor) * 100) / 100 : 0;
  const downsideVals = retSeries.map((r) => Math.min(0, r));
  const downsideDev = downsideVals.length >= 2
    ? Math.sqrt(downsideVals.reduce((a, v) => a + v * v, 0) / downsideVals.length)
    : 0;
  const sortinoRatio = downsideDev > 0 ? Math.round(((avgReturnPct / downsideDev) * annFactor) * 100) / 100 : 0;
  const calmarRatio = maxDrawdownPct < 0 ? Math.round((totalReturnPct / Math.abs(maxDrawdownPct)) * 100) / 100 : (totalReturnPct > 0 ? 99 : 0);

  const profitFactor = grossLoss.gt(0)
    ? grossProfit.div(grossLoss).toDecimalPlaces(2).toNumber()
    : (grossProfit.gt(0) ? 9.99 : 0);
  const stopLossRatePct = totalTrades > 0 ? Math.round((stopLossCount / totalTrades) * 1000) / 10 : 0;
  const downtrendEntryRatePct = totalTrades > 0 ? Math.round((downtrendEntryCount / totalTrades) * 1000) / 10 : 0;
  const avgWinPct = wins > 0 ? Math.round(grossProfit.div(wins).toNumber() * 100) / 100 : 0;
  const avgLossPct = losses > 0 ? Math.round(grossLoss.div(losses).toNumber() * 100) / 100 : 0;

  let grade = 'C';
  let verdict = '시그널 부족 또는 수익성 보완 필요 — 아래 [승률 50%+ 자동 업그레이드 연구하기]로 필터를 최적화해 보세요.';
  if (totalTrades >= 5 && totalReturnPct >= 8 && winRatePct >= 55 && profitFactor >= 1.3 && maxDrawdownPct > -12) {
    grade = 'S';
    verdict = '우수한 실전 검증 전략! 최근 1년 실일봉에서 55%+ 승률과 안정적인 손익비·낙폭(MDD)을 기록했습니다.';
  } else if (totalTrades >= 3 && totalReturnPct > 2 && winRatePct >= 50 && profitFactor >= 1.2) {
    grade = 'A';
    verdict = '승률 50% 이상 + 흑자 수익 구조의 전략입니다. 분할 매수 및 2% 리스크 룰과 병행하면 더욱 안정적입니다.';
  } else if (totalTrades >= 1 && totalReturnPct >= -3) {
    grade = 'B';
    verdict = '보합권 성과입니다. [승률 50%+ 자동 업그레이드 연구]로 상승장 레짐·ATR 손절·본절 트레일링을 적용해 보세요.';
  }

  return {
    metrics: {
      totalTrades,
      capacitySkippedTrades,
      wins,
      losses,
      winRatePct,
      totalReturnPct,
      avgReturnPct,
      avgWinPct,
      avgLossPct,
      maxDrawdownPct,
      profitFactor,
      sharpeRatio,
      sortinoRatio,
      calmarRatio,
      maxExposurePct: Math.round(maxExposurePct * 10) / 10,
      stopLossRatePct,
      downtrendEntryRatePct,
      grade,
      verdict,
    },
    equityCurve: equityCurve.slice(-60),
    recentTrades: sorted.slice(-15).reverse().map(({ _origIdx, ...rest }) => rest),
  };
}

/** 1년 과거 수익률 종합 백테스트 실행 */
export async function runStrategyBacktest({ targets, strategy, fetchYahooChart, parseChart }) {
  const allTrades = [];
  const testedStocks = [];

  const settled = await Promise.allSettled(targets.map(async (item) => {
    const raw = await fetchYahooChart(item.symbol, '1y');
    const { bars } = parseChart(raw);
    if (!bars || bars.length < 40) throw new Error('insufficient_1y_bars');
    const trades = simulateSingleStock(item, bars, strategy);
    return { item, barCount: bars.length, trades };
  }));

  settled.forEach((s) => {
    if (s.status === 'fulfilled') {
      testedStocks.push({ code: s.value.item.code, name: s.value.item.name, barCount: s.value.barCount, tradesCount: s.value.trades.length });
      allTrades.push(...s.value.trades);
    }
  });

  const evaluated = evaluateTradeMetrics(allTrades);
  const qf = strategy.quantFilters || {};
  const activeFilters = [];
  if (qf.regime60) activeFilters.push('60일선 상승 레짐');
  if (qf.bullCandle) activeFilters.push('양봉 확인 진입');
  if (qf.atrDynamic) activeFilters.push('ATR 동적 손절/익절');
  if (qf.splitBreakeven) activeFilters.push('50% 분할익절+본절 보호');
  if (qf.closeStop) activeFilters.push('종가 기준 손절');
  if (Number(qf.minAdx) > 0) activeFilters.push(`ADX≥${qf.minAdx}`);

  // [v22.0] 수익률과 별개로 "이 숫자를 믿어도 되는가"를 신뢰도 점수로 분리 표기한다.
  // 단일 기간 백테스트는 표본외(OOS) 분리가 없으므로 정직하게 UNVERIFIED(상한 49)로 남긴다.
  const dataCompletenessPct = targets.length ? Math.round((testedStocks.length / targets.length) * 100) : 0;
  const confidence = calculateBacktestConfidence(evaluated.metrics, {
    lookaheadFree: true,
    executionModel: true,
    costsApplied: true,
    oosTrades: 0,
    filterCoveragePct: activeFilters.length ? 80 : 60,
    dataCompletenessPct,
  });

  return {
    ok: true,
    engine: 'bennycode/trading-signals@8.4.1 + simple-statistics@8.0.1 + MikeMcl/decimal.js@10.6.0',
    period: '최근 1년 (약 250거래일 · 왕복 수수료/슬리피지 0.25% 반영)',
    strategyName: strategy.name || '사용자 조건 매매법',
    activeQuantFilters: activeFilters,
    testedStocksCount: testedStocks.length,
    testedStocks,
    metrics: evaluated.metrics,
    confidence,
    equityCurve: evaluated.equityCurve,
    recentTrades: evaluated.recentTrades,
  };
}
