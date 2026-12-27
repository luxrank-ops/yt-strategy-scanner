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
      const entryPrice = Number(entryBar.open) > 0 ? Number(entryBar.open) : Number(entryBar.close);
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
      for (let d = entryIdx; d <= Math.min(exitLimit, entryIdx + maxHoldDays); d++) {
        const lo = Number(bars[d].low);
        const hi = Number(bars[d].high);
        const cl = Number(bars[d].close);
        const op = Number(bars[d].open) > 0 ? Number(bars[d].open) : cl;
        if (hi > peakPrice) peakPrice = hi;

        const stopHit = useCloseStop ? (cl > 0 && cl <= curStopPrice) : (lo > 0 && lo <= curStopPrice);
        if (stopHit) {
          // [v22.0] 갭하락으로 시가가 손절가 아래이면 시가에 체결된 것으로 계산한다(손절가 과대 체결 방지).
          const hitPrice = useCloseStop ? cl : ((op > 0 && op < curStopPrice) ? op : curStopPrice);
          realizedPct += remainWeight * (((hitPrice - entryPrice) / entryPrice) * 100);
          remainWeight = 0;
          exitIdx = d;
          finalExitPrice = hitPrice;
          exitReason = partialDone ? '분할익절 후 본절/트레일링 청산' : '손절 도달';
          break;
        }

        if (useSplitBreakeven) {
          if (!partialDone && hi >= targetPrice) {
            realizedPct += 0.5 * tp1Pct;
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
            break;
          }
          if (partialDone && trailPct > 0) {
            curStopPrice = Math.max(curStopPrice, peakPrice * (1 - trailPct / 100));
          }
        } else {
          if (hi >= finalPrice) {
            realizedPct = tpFinalPct;
            remainWeight = 0;
            exitIdx = d;
            finalExitPrice = finalPrice;
            exitReason = '최종 익절';
            break;
          }
          if (hi >= targetPrice) {
            realizedPct = tp1Pct;
            remainWeight = 0;
            exitIdx = d;
            finalExitPrice = targetPrice;
            exitReason = '1차 익절';
            break;
          }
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

/** 거래 목록에서 고정밀 성과 지표(승률·PF·기대값·MDD·샤프지수·자산곡선) 계산 */
export function evaluateTradeMetrics(allTrades) {
  const sorted = [...allTrades].sort((a, b) => String(a.exitDate).localeCompare(String(b.exitDate)));
  let equity = new Decimal(100);
  let peak = new Decimal(100);
  let maxDd = new Decimal(0);
  let grossProfit = new Decimal(0);
  let grossLoss = new Decimal(0);
  let wins = 0;
  let losses = 0;
  let stopLossCount = 0;
  let downtrendEntryCount = 0;

  const equityCurve = [{ tradeNo: 0, date: '시작', equity: 100 }];
  const retSeries = [];

  sorted.forEach((tr, idx) => {
    const rDec = new Decimal(tr.netRetPct);
    retSeries.push(tr.netRetPct);
    if (tr.exitReason === '손절 도달') stopLossCount++;
    if (tr.isDowntrendEntry) downtrendEntryCount++;

    if (rDec.gt(0)) {
      wins++;
      grossProfit = grossProfit.plus(rDec);
    } else {
      losses++;
      grossLoss = grossLoss.plus(rDec.abs());
    }
    const portfolioImpact = rDec.mul(0.3).div(100);
    equity = equity.mul(new Decimal(1).plus(portfolioImpact));
    if (equity.gt(peak)) peak = equity;
    const dd = peak.gt(0) ? equity.minus(peak).div(peak).mul(100) : new Decimal(0);
    if (dd.lt(maxDd)) maxDd = dd;

    equityCurve.push({
      tradeNo: idx + 1,
      date: tr.exitDate,
      equity: equity.toDecimalPlaces(2).toNumber(),
    });
  });

  const totalTrades = sorted.length;
  const winRatePct = totalTrades > 0 ? Math.round((wins / totalTrades) * 1000) / 10 : 0;
  const totalReturnPct = equity.minus(100).toDecimalPlaces(2).toNumber();
  const maxDrawdownPct = maxDd.toDecimalPlaces(2).toNumber();
  const avgReturnPct = retSeries.length > 0 ? Math.round(ss.mean(retSeries) * 100) / 100 : 0;
  const stdDev = retSeries.length >= 2 ? ss.sampleStandardDeviation(retSeries) : 0;
  const sharpeRatio = stdDev > 0 ? Math.round(((avgReturnPct / stdDev) * Math.sqrt(Math.min(52, totalTrades))) * 100) / 100 : 0;
  const profitFactor = grossLoss.gt(0)
    ? grossProfit.div(grossLoss).toDecimalPlaces(2).toNumber()
    : (grossProfit.gt(0) ? 9.99 : 0);
  const stopLossRatePct = totalTrades > 0 ? Math.round((stopLossCount / totalTrades) * 1000) / 10 : 0;
  const downtrendEntryRatePct = totalTrades > 0 ? Math.round((downtrendEntryCount / totalTrades) * 1000) / 10 : 0;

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
      wins,
      losses,
      winRatePct,
      totalReturnPct,
      avgReturnPct,
      maxDrawdownPct,
      profitFactor,
      sharpeRatio,
      stopLossRatePct,
      downtrendEntryRatePct,
      grade,
      verdict,
    },
    equityCurve: equityCurve.slice(-60),
    recentTrades: sorted.slice(-15).reverse(),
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
