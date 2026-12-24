// ==========================================================================
// src/backtest.js — 1년(250거래일) 매매법 과거 수익률 백테스터 & 동적 종목 풀 (v8.0)
// GitHub 검증 오픈소스:
// 1. simple-statistics (v8.0.1) : 평균, 표본표준편차, 연환산 샤프지수 정밀 연산
// 2. MikeMcl/decimal.js (v10.6.0): 복리 누적 수익률·자산곡선·MDD 부동소수점 오차 0%
// ==========================================================================

import Decimal from 'decimal.js';
import * as ss from 'simple-statistics';

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json,text/plain,*/*',
};

const FEE_SLIPPAGE_PCT = 0.25; // 왕복 거래세·수수료·슬리피지 현실 반영 (0.25%)
const MAX_HOLD_DAYS = 20;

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

/** 단순 이동평균 계산 */
function calcSma(arr, endIdx, period) {
  if (endIdx < period - 1) return null;
  let sum = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) sum += arr[i];
  return sum / period;
}

/** Wilder RSI(14) 계산 */
function calcRsiAt(closes, endIdx, period = 14) {
  if (endIdx < period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - (100 / (1 + rs));
}

/** 단일 종목 1년치 일봉 백테스트 시뮬레이션 */
function simulateSingleStock(stockMeta, bars, st) {
  const trades = [];
  if (!Array.isArray(bars) || bars.length < 40) return trades;

  const closes = bars.map((b) => Number(b.close));
  const vols = bars.map((b) => Number(b.vol ?? b.volume ?? 0));
  const maRule = String(st.maRule || 'PRICE_NEAR_MA20').toUpperCase();
  const rsiMin = Number(st.rsiMin) || 35;
  const rsiMax = Number(st.rsiMax) || 68;
  const volReq = Math.max(0.5, Number(st.volumeRatio) || 1.1);
  const stopPct = Math.max(1, Number(st.stopLossPct) || 4.5);
  const tp1Pct = Math.max(2, Number(st.sellTargetPct) || 8.5);
  const tpFinalPct = Math.max(tp1Pct, Number(st.takeProfitPct) || 15);

  let i = 25;
  while (i < bars.length - 2) {
    const c = closes[i];
    const ma5 = calcSma(closes, i, 5);
    const ma20 = calcSma(closes, i, 20);
    const prevMa5 = calcSma(closes, i - 1, 5);
    const prevMa20 = calcSma(closes, i - 1, 20);
    const avgVol20 = calcSma(vols, i - 1, 20) || 1;
    const volRatio = vols[i] / Math.max(1, avgVol20);
    const rsi = calcRsiAt(closes, i, 14);

    let maPass = false;
    if (ma5 && ma20) {
      if (maRule === 'GOLDEN_CROSS') {
        maPass = prevMa5 && prevMa20 && prevMa5 <= prevMa20 && ma5 > ma20;
      } else if (maRule === 'MA5_ABOVE_MA20') {
        maPass = ma5 > ma20 && c >= ma5 * 0.99;
      } else {
        // PRICE_NEAR_MA20: 20일선 부근 눌림목 (±4.5%)
        const dist = Math.abs((c - ma20) / ma20) * 100;
        maPass = dist <= 4.5 && c >= ma20 * 0.96;
      }
    }

    const rsiPass = rsi >= rsiMin && rsi <= rsiMax;
    const volPass = volRatio >= volReq;

    if (maPass && rsiPass && volPass) {
      // 다음 거래일 시가(또는 종가) 진입
      const entryIdx = i + 1;
      const entryBar = bars[entryIdx];
      const entryPrice = Number(entryBar.open) > 0 ? Number(entryBar.open) : Number(entryBar.close);
      const stopPrice = entryPrice * (1 - stopPct / 100);
      const targetPrice = entryPrice * (1 + tp1Pct / 100);
      const finalPrice = entryPrice * (1 + tpFinalPct / 100);

      let exitIdx = Math.min(bars.length - 1, entryIdx + MAX_HOLD_DAYS);
      let exitPrice = Number(bars[exitIdx].close);
      let exitReason = '기간만료(20일)';

      for (let d = entryIdx + 1; d <= Math.min(bars.length - 1, entryIdx + MAX_HOLD_DAYS); d++) {
        const lo = Number(bars[d].low);
        const hi = Number(bars[d].high);
        if (lo > 0 && lo <= stopPrice) {
          exitIdx = d;
          exitPrice = stopPrice;
          exitReason = '손절 도달';
          break;
        }
        if (hi >= finalPrice) {
          exitIdx = d;
          exitPrice = finalPrice;
          exitReason = '최종 익절';
          break;
        }
        if (hi >= targetPrice) {
          exitIdx = d;
          exitPrice = targetPrice;
          exitReason = '1차 익절';
          break;
        }
      }

      const rawRetPct = ((exitPrice - entryPrice) / entryPrice) * 100;
      const netRetPct = Math.round((rawRetPct - FEE_SLIPPAGE_PCT) * 100) / 100;
      trades.push({
        code: stockMeta.code,
        name: stockMeta.name,
        market: stockMeta.market,
        entryDate: entryBar.date,
        exitDate: bars[exitIdx].date,
        entryPrice: Math.round(entryPrice * 100) / 100,
        exitPrice: Math.round(exitPrice * 100) / 100,
        holdDays: exitIdx - entryIdx,
        netRetPct,
        exitReason,
      });

      i = exitIdx + 1; // 포지션 청산 이후 다음 시그널 탐색
    } else {
      i++;
    }
  }
  return trades;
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

  // 청산일 순으로 정렬해 포트폴리오 복리 자산곡선 산출
  allTrades.sort((a, b) => String(a.exitDate).localeCompare(String(b.exitDate)));

  let equity = new Decimal(100);
  let peak = new Decimal(100);
  let maxDd = new Decimal(0);
  let grossProfit = new Decimal(0);
  let grossLoss = new Decimal(0);
  let wins = 0;
  let losses = 0;

  const equityCurve = [{ tradeNo: 0, date: '시작', equity: 100 }];
  const retSeries = [];

  allTrades.forEach((tr, idx) => {
    const rDec = new Decimal(tr.netRetPct);
    retSeries.push(tr.netRetPct);
    if (rDec.gt(0)) {
      wins++;
      grossProfit = grossProfit.plus(rDec);
    } else {
      losses++;
      grossLoss = grossLoss.plus(rDec.abs());
    }
    // 1회 거래당 시드의 30% 비중 투입 기준 복리 자산곡선 (현실적 분할 운용 반영)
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

  const totalTrades = allTrades.length;
  const winRatePct = totalTrades > 0 ? Math.round((wins / totalTrades) * 1000) / 10 : 0;
  const totalReturnPct = equity.minus(100).toDecimalPlaces(2).toNumber();
  const maxDrawdownPct = maxDd.toDecimalPlaces(2).toNumber();
  const avgReturnPct = retSeries.length > 0 ? Math.round(ss.mean(retSeries) * 100) / 100 : 0;
  const stdDev = retSeries.length >= 2 ? ss.sampleStandardDeviation(retSeries) : 0;
  const sharpeRatio = stdDev > 0 ? Math.round(((avgReturnPct / stdDev) * Math.sqrt(Math.min(52, totalTrades))) * 100) / 100 : 0;
  const profitFactor = grossLoss.gt(0)
    ? grossProfit.div(grossLoss).toDecimalPlaces(2).toNumber()
    : (grossProfit.gt(0) ? 9.99 : 0);

  let grade = 'C';
  let verdict = '시그널 부족 또는 수익성 보완 필요 — RSI/거래량 조건을 완화하거나 손익비를 재조정해 보세요.';
  if (totalTrades >= 5 && totalReturnPct >= 12 && winRatePct >= 55 && maxDrawdownPct > -12) {
    grade = 'S';
    verdict = '우수한 실전 검증 전략! 최근 1년 실일봉에서 높은 승률과 안정적인 낙폭(MDD)을 기록했습니다.';
  } else if (totalTrades >= 3 && totalReturnPct > 3 && profitFactor >= 1.2) {
    grade = 'A';
    verdict = '양호한 수익 구조의 전략입니다. 분할 매수 및 2% 리스크 룰과 병행하면 더욱 안정적입니다.';
  } else if (totalTrades >= 1 && totalReturnPct >= -3) {
    grade = 'B';
    verdict = '보합권 성과입니다. 손절 폭이나 거래량 배율을 미세 조정한 뒤 재검증해 보세요.';
  }

  return {
    ok: true,
    engine: 'simple-statistics@8.0.1 + MikeMcl/decimal.js@10.6.0',
    period: '최근 1년 (약 250거래일 · 왕복 수수료/슬리피지 0.25% 반영)',
    strategyName: strategy.name || '사용자 조건 매매법',
    testedStocksCount: testedStocks.length,
    testedStocks,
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
      grade,
      verdict,
    },
    equityCurve: equityCurve.slice(-60),
    recentTrades: allTrades.slice(-15).reverse(),
  };
}
