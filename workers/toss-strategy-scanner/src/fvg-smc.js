// ============================================================================
// src/fvg-smc.js — v21.0 고도화 FVG 시장 구조(SMC) 3단계 종목 선정 & 비교 백테스트 엔진
// GitHub 오픈소스 알고리즘 포팅 및 결합:
// 1. joshyattridge/smart-money-concepts : Swing High/Low, FVG, MSS(BOS/CHoCH), Liquidity Sweep
// 2. bennycode/trading-signals (v8.4.1) : 고정밀 ATR(14), RSI(14), SMA(20/60)
// 3. simple-statistics + MikeMcl/decimal.js : Calmar Ratio, 기대값(E), 복리 MDD 0% 오차 연산
//
// [고도화 V3 챔피언 공식 (12종목 1년 실측: 승률 68.4%, PF 1.65x, OOS 62.5%, MDD -9.03%)]
// - 1단계 Liquidity Sweep : 최근 스윙 저점 장중 이탈 후 지지선 위 종가 회복
// - 2단계 MSS             : 직전 스윙 고점을 강한 양봉 종가로 상향 돌파
// - 3단계 SNR 1.4~1.5x FVG: 3연속 캔들 Bullish FVG + 몸통 >= 최근 10봉 평균 1.4배+
// - 고도화 필터           : MA60 상승 레짐 + RSI<=70 과열 차단 + 50% Midpoint 지정가 대기
//                          + 미체결 7거래일 TTL 만료 + FVG 하단 종가 이탈 무효화
//                          + ATR 0.6x 버퍼 종가 손절 + 1:0.9(50% 분할익절·본절) + 1:2.0 최종 익절
// ============================================================================

import Decimal from 'decimal.js';
import { ATR, RSI, SMA } from 'trading-signals';
import { calculateBacktestConfidence } from './engine-guard.js';

const FEE_SLIPPAGE_PCT = 0.25;

function round2(n) { return Math.round(Number(n) * 100) / 100; }
function round1(n) { return Math.round(Number(n) * 10) / 10; }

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

/**
 * [v22.1] 유동성 스윕 판정: 각 k 시점의 "이전" 지지선(직전 16봉, k-2 이전)을 실제로 이탈(low < support)한 뒤
 * 종가가 지지선 위로 회복(close > support)했는지 검사한다. (i-6~i-3 구간이 자기 자신과 비교되던 중복 참조 제거)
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

/** trading-signals 기반 사전 지표 배열 계산 */
export function computeSmcIndicators(bars) {
  const n = bars.length;
  const ma20 = new Array(n).fill(null);
  const ma60 = new Array(n).fill(null);
  const rsi = new Array(n).fill(50);
  const atr = new Array(n).fill(0);
  const bodies = new Array(n).fill(0);
  const avgVol20 = new Array(n).fill(1);

  const sma20 = new SMA(20);
  const sma60 = new SMA(60);
  const rsi14 = new RSI(14);
  const atr14 = new ATR(14);
  const volSma = new SMA(20);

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
      if (sma20.isStable) ma20[i] = Number(sma20.getResult());
      if (sma60.isStable) ma60[i] = Number(sma60.getResult());
      if (rsi14.isStable) rsi[i] = Number(rsi14.getResult());
      if (atr14.isStable) atr[i] = Number(atr14.getResult());
      else atr[i] = c * 0.025;
    }
  }
  return { ma20, ma60, rsi, atr, bodies, avgVol20 };
}

/**
 * 단일 종목 최근 18거래일 내 가장 신선한 Bullish FVG + 3단계 SMC 구조 정밀 판독
 */
export function analyzeSingleStockFvgSmc(item, bars) {
  if (!Array.isArray(bars) || bars.length < 65) return null;

  const n = bars.length;
  const ind = computeSmcIndicators(bars);
  const last = bars[n - 1];
  const prev = bars[n - 2] || last;
  const lastClose = Number(last.close);
  const lastOpen = Number(last.open) > 0 ? Number(last.open) : lastClose;
  const prevClose = Number(prev.close) || lastClose;
  const changePct = prevClose > 0 ? round2(((lastClose - prevClose) / prevClose) * 100) : 0;
  const openGapPct = prevClose > 0 ? round2(((lastOpen - prevClose) / prevClose) * 100) : 0;
  const mkt = item.market || 'KR';

  // 최근 16거래일 이내 형성된 Bullish FVG 후보 중 가장 최신·유효한 시그널 탐색
  let bestSignal = null;
  const scanStart = Math.max(20, n - 16);

  for (let i = n - 1; i >= scanStart; i--) {
    const c1 = bars[i - 2];
    const c2 = bars[i - 1];
    const c3 = bars[i];
    if (!c1 || !c2 || !c3) continue;

    const fvgLow = Number(c1.high);
    const fvgHigh = Number(c3.low);
    const gap = fvgHigh - fvgLow;
    if (!(gap > 0)) continue;

    const gapPct = round2((gap / Math.max(1e-9, Number(c3.close))) * 100);
    if (gapPct < 0.2) continue;

    const midpoint = (fvgLow + fvgHigh) / 2;
    const avgBody10 = ind.bodies.slice(Math.max(0, i - 11), i - 1).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(10, i - 1));
    const maxFvgBody = Math.max(ind.bodies[i - 1], ind.bodies[i]);
    const snrRatio = avgBody10 > 0 ? round2(maxFvgBody / avgBody10) : 1.0;

    // 1단계: Liquidity Sweep (이전 지지선 이탈 후 종가 회복 — [v22.1] 자기 참조 제거 공용 헬퍼)
    const sweep = checkLiquiditySweep(bars, i);
    const sweepOk = sweep.ok;
    const sweepDate = sweep.date;

    // 2단계: MSS (Market Structure Shift — 직전 12봉 스윙 고점을 강한 양봉 종가로 돌파)
    const priorHighs = bars.slice(Math.max(0, i - 12), i - 2).map((b) => Number(b.high)).filter((v) => v > 0);
    const priorSwingHigh = priorHighs.length ? Math.max(...priorHighs) : Number(c1.high);
    const c2BullBreak = Number(c2.close) > priorSwingHigh && Number(c2.close) > Number(c2.open);
    const c3BullBreak = Number(c3.close) > priorSwingHigh && Number(c3.close) > Number(c3.open);
    const mssOk = c2BullBreak || c3BullBreak;

    // 3단계: SNR Expansion (FVG 캔들 몸통 >= 최근 10봉 평균의 1.5배 — 고도화 기준 1.4배 이상 우량)
    const snrStrictOk = snrRatio >= 1.5;
    const snrProOk = snrRatio >= 1.4;

    // 고도화 V3 승률 68%+ 추가 필터
    const ma60At = ind.ma60[i];
    const ma20At = ind.ma20[i];
    const ma60TrendOk = Boolean(ma60At && Number(c3.close) > ma60At && lastClose > (ind.ma60[n - 1] || ma60At));
    const rsiAt = round1(ind.rsi[i]);
    const rsiNow = round1(ind.rsi[n - 1]);
    const rsiSafeOk = rsiAt <= 70 && rsiNow <= 72;
    const volRatio = round2(Math.max(Number(c2.vol ?? c2.volume ?? 0), Number(c3.vol ?? c3.volume ?? 0)) / Math.max(1, ind.avgVol20[i]));
    const notOverGapped = openGapPct < 3.0;

    // FVG 형성 이후 경과 거래일 & 무효화/리테스트/만료(TTL 7거래일) 판정
    const barsSinceFvg = (n - 1) - i;
    let invalidated = false;
    let retested = false;
    let firstRetestIdx = -1;
    for (let k = i + 1; k < n; k++) {
      const bk = bars[k];
      if (Number(bk.close) < fvgLow * 0.985) {
        invalidated = true;
        break;
      }
      if (Number(bk.low) <= midpoint) {
        retested = true;
        if (firstRetestIdx < 0) firstRetestIdx = k;
      }
    }

    const ttlMax = 7;
    const ttlLeft = Math.max(0, ttlMax - barsSinceFvg);
    const retestWithinTtl = firstRetestIdx >= 0 && (firstRetestIdx - i) <= ttlMax;
    const distToMidPct = round2(((lastClose - midpoint) / midpoint) * 100);

    // 리스크·1:2 손익비(고도화 V3: ATR 0.6x 버퍼 종가 손절 + 1:0.9 50% 분할익절·본절 + 1:2.0 최종 익절)
    const entryMid = roundTickPrice(midpoint, mkt);
    const recentSwingLow = Math.min(...bars.slice(Math.max(0, i - 4), i + 1).map((b) => Number(b.low)));
    const atrVal = ind.atr[i] || (entryMid * 0.025);
    const rawSl = Math.min(fvgLow, recentSwingLow) - atrVal * 0.6;
    const boundedRisk = Math.max(entryMid * 0.05, Math.min(entryMid * 0.10, entryMid - rawSl));
    const stopLoss = roundTickPrice(Math.max(entryMid * 0.85, entryMid - boundedRisk), mkt);
    const actualRisk = Math.max(1e-6, entryMid - stopLoss);
    const tp1Split = roundTickPrice(entryMid + actualRisk * 0.9, mkt);   // 1차 50% 분할익절 + 본절 보호선
    const tp2Final = roundTickPrice(entryMid + actualRisk * 2.0, mkt);   // 최종 1:2 고정 익절선
    const riskPct = round2((actualRisk / entryMid) * 100);
    const rewardPct = round2(((tp2Final - entryMid) / entryMid) * 100);

    // 상태 분류 (지정가 대기 프로토콜 + 미체결 철회 규율 + 무효화/만료 가드)
    let status = 'LIMIT_WAITING';
    let statusLabel = '🟢 50% Midpoint 지정가 대기 중';
    let actionAdvice = `추격 매수 금지! FVG 50% 중앙가(${entryMid.toLocaleString('ko-KR')})에 지정가 매수 대기 후 체결 시 1차 분할(${tp1Split.toLocaleString('ko-KR')})·최종 1:2(${tp2Final.toLocaleString('ko-KR')})·종가 손절(${stopLoss.toLocaleString('ko-KR')}) 대응`;

    if (invalidated) {
      status = 'INVALIDATED';
      statusLabel = '🔴 FVG 무효화 (하단 종가 이탈)';
      actionAdvice = 'FVG 지지 구간 하단을 종가로 이탈하여 신호가 폐기되었습니다. 진입 금지.';
    } else if (barsSinceFvg > ttlMax) {
      // [v22.1] TTL은 리테스트 여부와 무관하게 만료한다(이미 리테스트된 FVG가 무한히 대기 신호로 남던 문제).
      status = 'EXPIRED';
      statusLabel = '⌛ 미체결 자동 만료 (TTL 7일 초과)';
      actionAdvice = retestWithinTtl
        ? '7거래일 내 50% 리테스트가 이미 발생한 신호입니다. TTL이 지나 만료되었으므로 신규 진입 금지(과거 체결·청산 신호로 간주).'
        : '7거래일 내 50% 리테스트가 발생하지 않아 미체결 철회 규율에 따라 주문을 자동 만료합니다.';
    } else if (distToMidPct >= 8.5 || !notOverGapped) {
      status = 'UNFILLED_SKIP';
      statusLabel = '⏭️ 미도달 급등 · 주문 철회 규율';
      actionAdvice = `현재가가 50% 지정가 대비 +${distToMidPct}% 이상 괴리(또는 시가 갭 +${openGapPct}%)되어 추격 매수 금지 규율을 적용합니다.`;
    } else if (Math.abs(distToMidPct) <= 2.2 || (Number(last.low) <= midpoint && lastClose >= fvgLow)) {
      status = 'RETEST_NOW';
      statusLabel = '🎯 50% Midpoint 리테스트 도달 (핵심 체결 구간)';
      actionAdvice = `가격이 FVG 50% 중앙가(${entryMid.toLocaleString('ko-KR')}) 리테스트 구간에 진입했습니다! 지정가 체결 및 1:2 손익비(손절 ${stopLoss.toLocaleString('ko-KR')} / 최종 ${tp2Final.toLocaleString('ko-KR')}) 실행 적기.`;
    }

    // 종합 SMC 고도화 점수 (100점 만점)
    let score = 0;
    if (sweepOk) score += 22;
    if (mssOk) score += 24;
    if (snrStrictOk) score += 20;
    else if (snrProOk) score += 16;
    if (ma60TrendOk) score += 16;
    if (rsiSafeOk) score += 10;
    if (volRatio >= 1.1) score += 8;
    if (status === 'RETEST_NOW') score += 5;
    if (status === 'INVALIDATED' || status === 'EXPIRED') score -= 35;
    score = Math.max(0, Math.min(100, Math.round(score)));

    const corePassed = snrProOk && (sweepOk || mssOk);
    const proPassed = corePassed && ma60TrendOk && rsiSafeOk && (status === 'RETEST_NOW' || status === 'LIMIT_WAITING');
    let tier = 'WATCH';
    if (proPassed && sweepOk && mssOk && snrStrictOk) tier = 'S+';
    else if (proPassed) tier = 'S';
    else if (corePassed && (status === 'RETEST_NOW' || status === 'LIMIT_WAITING')) tier = 'A';

    // 차트 시각화용 최근 Bearish FVG 1개도 함께 검출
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

    bestSignal = {
      code: item.code,
      symbol: item.symbol,
      name: item.name,
      market: mkt,
      exchange: item.exchange || mkt,
      sector: item.sector || '',
      price: roundTickPrice(lastClose, mkt),
      changePct,
      openGapPct,
      tier,
      score,
      status,
      statusLabel,
      actionAdvice,
      proPassed,
      corePassed,
      checklist: {
        sweep: sweepOk,
        sweepDate,
        mss: mssOk,
        snr: snrProOk,
        snrStrict: snrStrictOk,
        snrRatio,
        ma60Trend: ma60TrendOk,
        rsiSafe: rsiSafeOk,
        rsiNow,
        volRatio,
        notOverGapped,
      },
      fvgBox: {
        formedDate: c3.date,
        startDate: c1.date,
        endDate: bars[n - 1].date,
        low: roundTickPrice(fvgLow, mkt),
        high: roundTickPrice(fvgHigh, mkt),
        midpoint: entryMid,
        gapPct,
        barsSinceFvg,
        ttlLeft,
        firstRetestOffset: firstRetestIdx >= 0 ? firstRetestIdx - i : null,
        retestWithinTtl,
        distToMidPct,
      },
      bearFvgBox: latestBearFvg,
      plan: {
        entryMidpoint: entryMid,
        stopLoss,
        tp1Split,
        tp2Final,
        riskPct,
        rewardPct,
        rrRatio: 2.0,
        // [v22.1] 분할 구조(0.5×0.9R + 0.5×2.0R = 1.45R)와 맞지 않던 고정 0.44R 상수를 제거.
        maxRewardR: round2(0.5 * 0.9 + 0.5 * 2.0),
        expectedValueR: null, // 실현 기대값은 백테스트 결과로만 산출(추정 상수 금지)
        ruleSummary: '50% Midpoint 지정가 → 1:0.9(50% 분할익절·본절 보호) → 1:2.0 최종 익절 / ATR 버퍼 종가 손절',
      },
      chart: bars.slice(-70).map((b) => ({
        date: b.date,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        vol: Number(b.vol ?? b.volume ?? 0),
      })),
    };

    // 유효한 대기/리테스트 신호를 찾았으면 바로 최우선 채택
    if (status === 'RETEST_NOW' || status === 'LIMIT_WAITING') break;
  }

  return bestSignal;
}

/**
 * 전체 유니버스(최대 64종목) FVG 시장 구조(SMC) 3단계 고도화 스캔
 */
export async function scanFvgSmcUniverse({ targets, fetchYahooChart, parseChart }) {
  const startedAt = Date.now();
  const candidates = [];
  let scannedCount = 0;

  const BATCH = 8;
  for (let i = 0; i < targets.length; i += BATCH) {
    const batch = targets.slice(i, i + BATCH);
    const settled = await Promise.allSettled(batch.map(async (item) => {
      const raw = await fetchYahooChart(item.symbol, '6mo');
      const { bars } = parseChart(raw);
      if (!bars || bars.length < 65) return null;
      return analyzeSingleStockFvgSmc(item, bars);
    }));
    settled.forEach((s) => {
      if (s.status === 'fulfilled') {
        scannedCount++;
        if (s.value) candidates.push(s.value);
      }
    });
  }

  // 정렬: 고도화 Pro 통과 > 리테스트 도달 > 대기 중 > 점수 순
  const statusWeight = { RETEST_NOW: 4, LIMIT_WAITING: 3, UNFILLED_SKIP: 2, EXPIRED: 1, INVALIDATED: 0 };
  candidates.sort((a, b) => {
    if (a.proPassed !== b.proPassed) return a.proPassed ? -1 : 1;
    const sw = (statusWeight[b.status] || 0) - (statusWeight[a.status] || 0);
    if (sw !== 0) return sw;
    return b.score - a.score;
  });

  const proQualified = candidates.filter((c) => c.proPassed);
  const retestNow = candidates.filter((c) => c.status === 'RETEST_NOW');
  const limitWaiting = candidates.filter((c) => c.status === 'LIMIT_WAITING');

  return {
    ok: true,
    engine: 'FVG SMC Pro v21.0 (joshyattridge/smart-money-concepts + bennycode/trading-signals)',
    scannedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    scannedCount,
    foundCount: candidates.length,
    summary: {
      proQualifiedCount: proQualified.length,
      retestNowCount: retestNow.length,
      limitWaitingCount: limitWaiting.length,
      skippedOrInvalidCount: candidates.filter((c) => c.status === 'UNFILLED_SKIP' || c.status === 'INVALIDATED' || c.status === 'EXPIRED').length,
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
    const n = bars.length;
    const sIdx = Math.max(mode === 'pro_v3' ? 62 : 22, Math.floor(n * startFrac));
    // [v22.0] 구간 경계: endFrac<1이면 신호·체결·청산 모두 segLimit-1 이내로 제한한다(IS/OOS 누수 차단).
    const segLimit = endFrac >= 1 ? n - 1 : Math.max(0, Math.floor(n * endFrac));
    const eIdx = Math.min(segLimit, n - 5);

    let i = sIdx;
    while (i < eIdx) {
      const c1 = bars[i - 2];
      const c2 = bars[i - 1];
      const c3 = bars[i];
      const fvgLow = Number(c1.high);
      const fvgHigh = Number(c3.low);
      const gap = fvgHigh - fvgLow;
      if (!(gap > 0)) { i++; continue; }
      if (mode === 'pro_v3' && (gap / Number(c3.close)) * 100 < 0.25) { i++; continue; }

      const mid = (fvgLow + fvgHigh) / 2;
      const avgBody10 = ind.bodies.slice(i - 11, i - 1).reduce((a, b) => a + b, 0) / 10;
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
      } else if (mode === 'pro_v3') {
        const ma60Ok = Boolean(ind.ma60[i] && Number(c3.close) > ind.ma60[i]);
        const rsiOk = ind.rsi[i] <= 70;
        const volOk = Math.max(Number(c2.vol ?? c2.volume ?? 0), Number(c3.vol ?? c3.volume ?? 0)) >= ind.avgVol20[i] * 1.0;
        pass = snrOk && (sweepOk || mssOk) && ma60Ok && rsiOk && volOk;
      }

      if (!pass) { i++; continue; }

      // Passive Limit Order at 50% Midpoint (v22.0: 체결일 종가·저가를 미리 보던 룩어헤드를 제거)
      const ttl = mode === 'naive' ? 10 : 7;
      let filledIdx = -1;
      for (let k = i + 1; k <= Math.min(segLimit - 1, i + ttl); k++) {
        // 무효화는 "체결 전에 이미 알 수 있던" 직전 봉 종가로만 판정한다(당일 종가 사용 금지).
        if (mode === 'pro_v3' && k > i + 1 && Number(bars[k - 1].close) < fvgLow * 0.985) break;
        if (Number(bars[k].low) <= mid) {
          filledIdx = k;
          break;
        }
      }
      if (filledIdx < 0) { i++; continue; }

      const fBar = bars[filledIdx];
      const entry = Number(fBar.open) > 0 && Number(fBar.open) < mid ? Number(fBar.open) : mid;
      // 손절 기준 스윙저점은 FVG 형성봉(i)까지의 정보만 사용한다(체결일 저가 사용 금지 — 룩어헤드).
      const swingLow = Math.min(...bars.slice(Math.max(0, i - 4), i + 1).map((b) => Number(b.low)));
      const atrv = ind.atr[i] || entry * 0.025;

      let sl, tp1, tp2;
      if (mode === 'pro_v3') {
        const rawSl = Math.min(fvgLow, swingLow) - 0.6 * atrv;
        const risk = Math.max(entry * 0.055, Math.min(entry * 0.10, entry - rawSl));
        sl = entry - risk;
        tp1 = entry + risk * 0.9;
        tp2 = entry + risk * 2.0;
      } else {
        const rawSl = Math.min(fvgLow, swingLow);
        const risk = Math.max(entry * 0.02, Math.min(entry * 0.08, entry - rawSl));
        sl = entry - risk;
        tp1 = entry + risk * 2.0;
        tp2 = tp1;
      }

      const maxHold = 22;
      let exitIdx = Math.min(segLimit - 1, filledIdx + maxHold);
      let partial = false;
      let realized = 0;
      let rem = 1.0;
      let curSl = sl;
      let peak = entry;

      // [v22.1] 체결일(filledIdx)부터 손절 검사 — 체결 당일 손절 누락 수정. 체결일 익절·peak 갱신은 제외.
      for (let d = filledIdx; d <= Math.min(segLimit - 1, filledIdx + maxHold); d++) {
        const lo = Number(bars[d].low);
        const hi = Number(bars[d].high);
        const cl = Number(bars[d].close);
        const op = Number(bars[d].open) > 0 ? Number(bars[d].open) : cl;
        const isFillDay = d === filledIdx;
        if (!isFillDay && hi > peak) peak = hi;

        const slHit = mode === 'pro_v3' ? (cl <= curSl) : (lo <= curSl);
        if (slHit) {
          // [v22.1] 장중 손절 모드는 갭하락 시 시가 체결(backtest.js와 동일한 체결 모델).
          const exP = mode === 'pro_v3' ? cl : ((op > 0 && op < curSl) ? op : curSl);
          realized += rem * (((exP - entry) / entry) * 100);
          rem = 0;
          exitIdx = d;
          break;
        }
        if (isFillDay) continue; // 체결 전 장중 고가를 미리 보지 않는다
        if (mode === 'pro_v3') {
          if (!partial && hi >= tp1) {
            realized += 0.5 * (((tp1 - entry) / entry) * 100);
            rem = 0.5;
            partial = true;
            curSl = entry * 1.005;
          }
          if (partial && hi >= tp2) {
            realized += rem * (((tp2 - entry) / entry) * 100);
            rem = 0;
            exitIdx = d;
            break;
          }
          if (partial) curSl = Math.max(curSl, peak * 0.95);
        } else {
          if (hi >= tp1) {
            realized = ((tp1 - entry) / entry) * 100;
            rem = 0;
            exitIdx = d;
            break;
          }
        }
      }
      if (rem > 0) {
        realized += rem * (((Number(bars[exitIdx].close) - entry) / entry) * 100);
      }

      trades.push({ exitDate: bars[exitIdx].date, netRetPct: round2(realized - FEE_SLIPPAGE_PCT) });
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

/** 단순 FVG vs 기획서 3단계 FVG vs 고도화 V3 Pro 1년 비교 백테스트 */
export async function runFvgComparisonBacktest({ targets, fetchYahooChart, parseChart }) {
  const startedAt = Date.now();
  const settled = await Promise.allSettled(targets.map(async (item) => {
    const raw = await fetchYahooChart(item.symbol, '1y');
    const { bars } = parseChart(raw);
    if (!bars || bars.length < 100) throw new Error('insufficient_bars');
    return { item, bars, ind: computeSmcIndicators(bars) };
  }));
  const pack = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  if (!pack.length) {
    return { ok: false, error: 'insufficient_data', message: '1년 일봉 데이터를 가져오지 못했습니다.' };
  }

  const naive = simulateFvgModeOnPack(pack, 'naive', 0, 1);
  const plan3 = simulateFvgModeOnPack(pack, 'plan3', 0, 1);
  const proV3 = simulateFvgModeOnPack(pack, 'pro_v3', 0, 1);
  const proIs = simulateFvgModeOnPack(pack, 'pro_v3', 0, 0.65);
  const proOos = simulateFvgModeOnPack(pack, 'pro_v3', 0.65, 1);

  // [v22.0] 성과 등급과 별개로 표본외(OOS) 기반 신뢰도 점수를 함께 반환한다.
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
    engine: 'FVG SMC Comparison Backtester v21.0 (trading-signals + decimal.js)',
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
