// ==========================================================================
// src/optimizer.js — v20.0 승률 50%+ 자동 업그레이드 연구소 (Walk-Forward Optimizer)
// GitHub 퀀트 표준 결합:
// 1. bennycode/trading-signals : ATR(14), ADX(14), RSI(14), SMA(5/20/60) 정밀 지표
// 2. algomaschine/algomaschine-kit & TonyMa1/walk-forward-backtester 원리:
//    - In-Sample(앞 65%) 탐색 + Out-of-Sample(뒤 35% 미공개 구간) Walk-Forward 검증
//    - 4-Gate Quant Overfitting Guard (승률 ≥ 52%, PF ≥ 1.25, 기대값 > 0, OOS 승률 ≥ 50%)
// ==========================================================================

import {
  precomputeIndicatorSeries,
  simulateSingleStock,
  evaluateTradeMetrics,
} from './backtest.js';

const MA_RULE_KO = {
  PRICE_NEAR_MA20: '20일선 눌림목',
  MA5_ABOVE_MA20: '5·20일선 정배열 돌파',
  GOLDEN_CROSS: '5·20일선 골든크로스',
};

/** 기존 매매법의 패배 원인을 실측 수치로 자동 진단합니다 */
function buildBaselineDiagnostics(baseMetrics, strategy) {
  const notes = [];
  if (baseMetrics.winRatePct < 50) {
    notes.push(`현재 승률 ${baseMetrics.winRatePct}%로 50% 미만입니다.`);
  }
  if (baseMetrics.stopLossRatePct >= 40) {
    notes.push(`전체 거래의 ${baseMetrics.stopLossRatePct}%가 손절로 마감됨 → 고정 -${strategy.stopLossPct}% 장중 저가 손절이 변동성 노이즈에 자주 털리고 있습니다.`);
  }
  if (baseMetrics.downtrendEntryRatePct >= 25) {
    notes.push(`전체 진입의 ${baseMetrics.downtrendEntryRatePct}%가 60일선 아래 하락장(역배열)에서 발생 → 상승 레짐 필터가 시급합니다.`);
  }
  if (Number(strategy.sellTargetPct) > Number(strategy.stopLossPct) * 1.9) {
    notes.push(`손절(-${strategy.stopLossPct}%) 대비 1차 익절(+${strategy.sellTargetPct}%) 거리가 멀어 본절 보호 없이 수익 반납이 잦습니다.`);
  }
  if (baseMetrics.profitFactor < 1.1) {
    notes.push(`수익팩터(PF)가 ${baseMetrics.profitFactor}x로 낮아 승률뿐 아니라 손익비·기대값 동시 개선이 필요합니다.`);
  }
  if (!notes.length) {
    notes.push('현재도 양호한 편이지만, 5대 퀀트 필터와 Walk-Forward 검증으로 승률과 안정성을 한 단계 더 높일 수 있습니다.');
  }
  return notes;
}

/** 32~36개 퀀트 업그레이드 후보 공간 생성 (과적합 방지를 위해 보편적·구조적 필터 조합 중심) */
function buildCandidateGrid(baseStrategy) {
  const baseMa = String(baseStrategy.maRule || 'PRICE_NEAR_MA20').toUpperCase();
  const baseRsiMin = Math.max(25, Math.min(55, Number(baseStrategy.rsiMin) || 38));
  const baseRsiMax = Math.max(baseRsiMin + 12, Math.min(78, Number(baseStrategy.rsiMax) || 68));
  const baseVol = Math.max(0.8, Math.min(2.2, Number(baseStrategy.volumeRatio) || 1.1));

  // 기존 maRule을 우선 유지하되, 골든크로스/돌파가 표본 부족·저승률이면 20일선 상승 눌림 전환 후보도 함께 탐색
  const maChoices = baseMa === 'PRICE_NEAR_MA20'
    ? ['PRICE_NEAR_MA20', 'MA5_ABOVE_MA20']
    : [baseMa, 'PRICE_NEAR_MA20'];

  const archetypes = [
    {
      tag: '상승 레짐 + ATR 동적 손절 + 50% 분할·본절 보호',
      shortTitle: '추세·본절 수호형',
      quantFilters: { regime60: true, bullCandle: true, atrDynamic: true, atrStopMult: 2.3, atrTp1Mult: 1.5, atrTp2Mult: 3.6, splitBreakeven: true, trailPct: 5.0, closeStop: true, minAdx: 0 },
      stopLossPct: 6.0, sellTargetPct: 5.5, takeProfitPct: 14.0,
    },
    {
      tag: '60일선 상승 레짐 + 50% 분할·본절 + 넓은 ATR 손절',
      shortTitle: '고승률 스윙 안정형',
      quantFilters: { regime60: true, bullCandle: true, atrDynamic: true, atrStopMult: 2.6, atrTp1Mult: 1.4, atrTp2Mult: 3.4, splitBreakeven: true, trailPct: 4.5, closeStop: true, minAdx: 0 },
      stopLossPct: 6.5, sellTargetPct: 5.0, takeProfitPct: 13.0,
    },
    {
      tag: '상승 레짐 + 종가 손절 + 50% 분할익절(고정 비율)',
      shortTitle: '깔끔한 분할익절형',
      quantFilters: { regime60: true, bullCandle: true, atrDynamic: false, splitBreakeven: true, trailPct: 5.0, closeStop: true, minAdx: 0 },
      stopLossPct: 5.5, sellTargetPct: 5.0, takeProfitPct: 13.5,
    },
    {
      tag: '상승 레짐 + ADX(18+) 강추세 + 50% 분할·본절 보호',
      shortTitle: '강추세 선별형',
      quantFilters: { regime60: true, bullCandle: true, atrDynamic: true, atrStopMult: 2.4, atrTp1Mult: 1.6, atrTp2Mult: 4.0, splitBreakeven: true, trailPct: 5.5, closeStop: true, minAdx: 18 },
      stopLossPct: 6.0, sellTargetPct: 6.0, takeProfitPct: 16.0,
    },
    {
      tag: '60일선 상승 레짐 + 50% 분할익절 (양봉 조건 완화·기회 확대)',
      shortTitle: '기회 확대 균형형',
      quantFilters: { regime60: true, bullCandle: false, atrDynamic: true, atrStopMult: 2.4, atrTp1Mult: 1.5, atrTp2Mult: 3.6, splitBreakeven: true, trailPct: 5.0, closeStop: true, minAdx: 0 },
      stopLossPct: 6.0, sellTargetPct: 5.5, takeProfitPct: 14.0,
    },
    {
      tag: '양봉 반전 확인 + 종가 손절 + 50% 분할익절 (횡보장 대응)',
      shortTitle: '반전 확인 대응형',
      quantFilters: { regime60: false, bullCandle: true, atrDynamic: true, atrStopMult: 2.5, atrTp1Mult: 1.4, atrTp2Mult: 3.5, splitBreakeven: true, trailPct: 4.5, closeStop: true, minAdx: 0 },
      stopLossPct: 6.0, sellTargetPct: 5.0, takeProfitPct: 13.0,
    },
  ];

  const paramVariants = [
    { rsiMin: Math.max(35, baseRsiMin), rsiMax: Math.min(68, Math.max(58, baseRsiMax)), volumeRatio: Math.min(baseVol, 1.0) },
    { rsiMin: 40, rsiMax: 66, volumeRatio: 0.9 },
    { rsiMin: 44, rsiMax: 70, volumeRatio: 1.1 },
  ];

  const candidates = [];
  for (const maRule of maChoices) {
    for (const arch of archetypes) {
      for (const pv of paramVariants) {
        candidates.push({
          maRule,
          archetypeTag: arch.tag,
          shortTitle: arch.shortTitle,
          strategy: {
            ...baseStrategy,
            name: `${String(baseStrategy.name || '매매법').replace(/\s*\[업그레이드[^\]]*\]/g, '').slice(0, 26)} [업그레이드·${arch.shortTitle}]`,
            maRule,
            rsiMin: pv.rsiMin,
            rsiMax: pv.rsiMax,
            volumeRatio: pv.volumeRatio,
            stopLossPct: arch.stopLossPct,
            sellTargetPct: arch.sellTargetPct,
            takeProfitPct: arch.takeProfitPct,
            quantFilters: { ...arch.quantFilters },
          },
        });
      }
    }
  }
  return candidates;
}

/**
 * [v22.1] 종목별 봉 개수가 달라도 같은 날짜를 기준으로 IS/OOS을 나누도록 공통 분할 인덱스를 계산한다.
 * (종목별 floor(n*0.65) 분할은 종목 간 IS/OOS 구간이 달력상 겹치는 록어헤드를 만들었다.)
 */
export function computeCommonSplitIdx(stockPack) {
  const dates = new Set();
  for (const sp of stockPack) for (const b of sp.bars) if (b && b.date) dates.add(String(b.date));
  const sortedDates = Array.from(dates).sort();
  if (sortedDates.length < 20) return null;
  const splitDate = sortedDates[Math.floor(sortedDates.length * 0.65)];
  const map = new Map();
  for (const sp of stockPack) {
    const n = sp.bars.length;
    let idx = sp.bars.findIndex((b) => String(b && b.date) >= splitDate);
    // 분할일 이후 봉이 없는 종목은 전부 In-Sample(OOS 거래 0건)로 둔다.
    if (idx < 0) idx = n;
    else idx = Math.max(66, idx);
    map.set(sp, idx);
  }
  return map;
}

// [v22.1] baseline과 모든 후보가 같은 시작 인덱스(60일선 워밍업 포함)에서 평가되도록 고정한다.
export const COMMON_START_IDX = 62;

/** 데이터셋 전체 · In-Sample(앞 65%) · Out-of-Sample(뒤 35%) 동시 시뮬레이션 */
function runWalkForwardEval(stockPack, strategy, commonSplit = null) {
  const fullTrades = [];
  const isTrades = [];
  const oosTrades = [];
  const splitMap = commonSplit || computeCommonSplitIdx(stockPack);

  for (const sp of stockPack) {
    const n = sp.bars.length;
    const splitIdx = (splitMap && splitMap.get(sp)) || Math.max(66, Math.floor(n * 0.65));

    fullTrades.push(...simulateSingleStock(sp.item, sp.bars, strategy, { series: sp.series, startIdx: COMMON_START_IDX }));
    isTrades.push(...simulateSingleStock(sp.item, sp.bars, strategy, { series: sp.series, startIdx: COMMON_START_IDX, endIdx: splitIdx }));
    oosTrades.push(...simulateSingleStock(sp.item, sp.bars, strategy, { series: sp.series, startIdx: splitIdx }));
  }

  return {
    full: evaluateTradeMetrics(fullTrades),
    inSample: evaluateTradeMetrics(isTrades).metrics,
    outOfSample: evaluateTradeMetrics(oosTrades).metrics,
  };
}

/** 변경된 조건 diff 목록 생성 */
function buildStrategyChanges(base, upgraded) {
  const changes = [];
  if (base.maRule !== upgraded.maRule) {
    changes.push(`이평 규칙: ${MA_RULE_KO[base.maRule] || base.maRule} → ${MA_RULE_KO[upgraded.maRule] || upgraded.maRule}`);
  }
  if (base.rsiMin !== upgraded.rsiMin || base.rsiMax !== upgraded.rsiMax) {
    changes.push(`RSI 구간: ${base.rsiMin}~${base.rsiMax} → ${upgraded.rsiMin}~${upgraded.rsiMax}`);
  }
  if (Number(base.volumeRatio) !== Number(upgraded.volumeRatio)) {
    changes.push(`거래량 배율: ${base.volumeRatio}x → ${upgraded.volumeRatio}x`);
  }
  changes.push(`손절/1차/최종: -${base.stopLossPct}%/+${base.sellTargetPct}%/+${base.takeProfitPct}% → -${upgraded.stopLossPct}%/+${upgraded.sellTargetPct}%/+${upgraded.takeProfitPct}%`);

  const qf = upgraded.quantFilters || {};
  const added = [];
  if (qf.regime60) added.push('60일선 상승 레짐');
  if (qf.bullCandle) added.push('양봉 반전 확인');
  if (qf.atrDynamic) added.push(`ATR(${qf.atrStopMult}x) 동적 손절·익절`);
  if (qf.splitBreakeven) added.push(`1차 50% 분할익절 + 본절(+0.5%) 트레일링`);
  if (qf.closeStop) added.push('종가 이탈 손절');
  if (Number(qf.minAdx) > 0) added.push(`ADX≥${qf.minAdx} 강추세`);
  if (added.length) changes.push(`장착된 퀀트 보호막: ${added.join(' + ')}`);
  return changes;
}

/**
 * 승률 50%+ Walk-Forward 자동 최적화 메인 실행기
 */
export async function runWinRateOptimizer({ targets, strategy, targetWinRate = 52, fetchYahooChart, parseChart }) {
  const startedAt = Date.now();
  const minWinGate = Math.max(50, Math.min(75, Number(targetWinRate) || 52));

  // 1. 종목별 1년치 일봉 1회 수집 + trading-signals 지표 사전 계산
  const settled = await Promise.allSettled(targets.map(async (item) => {
    const raw = await fetchYahooChart(item.symbol, '1y');
    const { bars } = parseChart(raw);
    if (!bars || bars.length < 80) throw new Error('insufficient_bars');
    return { item, bars, series: precomputeIndicatorSeries(bars) };
  }));

  const stockPack = settled
    .filter((s) => s.status === 'fulfilled')
    .map((s) => s.value);

  if (!stockPack.length) {
    return { ok: false, error: 'insufficient_data', message: '1년 일봉 데이터(최소 80거래일 이상)를 가져오지 못했습니다.' };
  }

  // [v22.1] 공통 분할 날짜(IS/OOS)를 한 번만 계산해 baseline과 모든 후보에 동일하게 적용한다.
  const commonSplit = computeCommonSplitIdx(stockPack);

  // 2. 현재 원본 매매법 기준선(Baseline) 실측 (runWalkForwardEval: inSample/outOfSample은 지표 객체, full은 {metrics,...})
  const baselineEval = runWalkForwardEval(stockPack, strategy, commonSplit);
  const baseFullM = baselineEval.full.metrics;
  const baseM = baselineEval.inSample;
  const baselineDiagnostics = buildBaselineDiagnostics(baseFullM, strategy);

  // 단일 종목이면 표본이 적으므로 최소 거래 수 관문을 자동 완화 (선택 기준이 In-Sample이므로 표본도 In-Sample 기준)
  const minTradesGate = stockPack.length <= 2 ? 3 : 6;

  // 3. 36개 퀀트 업그레이드 조합 전수 탐색 + Walk-Forward 과적합 검문
  const grid = buildCandidateGrid(strategy);
  const evaluated = [];

  for (const cand of grid) {
    const ev = runWalkForwardEval(stockPack, cand.strategy, commonSplit);
    const fm = ev.full.metrics;
    const isM = ev.inSample;
    const oosM = ev.outOfSample;

    // [v22.0 과적합 가드] 후보 선택·점수는 In-Sample만으로 계산한다.
    // (기존에는 OOS 승률·PF를 compositeScore에 넣고 그 OOS를 "미공개 검증"으로 제시해 룩어헤드 선택이 됐다.)
    const sel = isM;
    const gateWin = sel.winRatePct >= minWinGate;
    const gatePf = sel.profitFactor >= 1.25 && sel.avgReturnPct > 0;
    const gateTrades = sel.totalTrades >= minTradesGate;
    // OOS 표본이 2건 미만이면 '실패'가 아니라 '판정 불가(null)'로 둔다.
    // [v22.1] 승률만 보던 OOS 관문에 수익팩터(≥1)와 평균수익(>0)을 추가한다(승률 50%인 손실 전략 통과 방지).
    const gateOos = oosM.totalTrades >= 2
      ? (oosM.winRatePct >= 50 && oosM.profitFactor >= 1 && oosM.avgReturnPct > 0)
      : null;
    const isGatesPassed = gateWin && gatePf && gateTrades; // 선택 기준(IS 전용)
    const allGatesPassed = isGatesPassed && gateOos === true; // 보고용 4대 관문 라벨

    // 종합 퀀트 점수 (In-Sample 성과 + 기존 규칙 보존 가점만 사용 — OOS는 점수에 넣지 않는다)
    const sameMaBonus = cand.maRule === String(strategy.maRule || '').toUpperCase() ? 6 : 0;
    const compositeScore =
      (isGatesPassed ? 100 : 0) +
      (gateWin ? 25 : 0) +
      (gatePf ? 25 : 0) +
      (gateTrades ? 10 : -20) +
      sel.winRatePct * 0.65 +
      Math.min(4, sel.profitFactor) * 14 +
      sel.totalReturnPct * 0.8 +
      (sel.maxDrawdownPct * 0.35) +
      sameMaBonus;

    evaluated.push({
      cand,
      ev,
      fm: isM,
      fullM: fm,
      isM,
      oosM,
      gates: {
        allPassed: allGatesPassed,
        isGatesPassed,
        winRateOk: gateWin,
        profitFactorOk: gatePf,
        minTradesOk: gateTrades,
        walkForwardOosOk: gateOos,
      },
      compositeScore: Math.round(compositeScore * 10) / 10,
    });
  }

  evaluated.sort((a, b) => b.compositeScore - a.compositeScore);

  // 아키텍처 다양성 확보: 같은 shortTitle 중복을 피해 Top 3 선정
  const picked = [];
  const seenKey = new Set();
  for (const row of evaluated) {
    const key = `${row.cand.maRule}|${row.cand.shortTitle}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    picked.push(row);
    if (picked.length >= 3) break;
  }

  const topCandidates = picked.map((row, idx) => {
    const fm = row.isM; // 선택 기준과 동일한 In-Sample 지표
    const fullM = row.fullM;
    const winDelta = Math.round((fm.winRatePct - baseM.winRatePct) * 10) / 10;
    const retDelta = Math.round((fm.totalReturnPct - baseM.totalReturnPct) * 100) / 100;
    const pfDelta = Math.round((fm.profitFactor - baseM.profitFactor) * 100) / 100;
    const mddDelta = Math.round((fm.maxDrawdownPct - baseM.maxDrawdownPct) * 100) / 100;

    const qf = row.cand.strategy.quantFilters || {};
    const appliedBadges = [];
    if (qf.regime60) appliedBadges.push('60일선 상승 레짐');
    if (qf.bullCandle) appliedBadges.push('양봉 확인 진입');
    if (qf.atrDynamic) appliedBadges.push('ATR 동적 손절/익절');
    if (qf.splitBreakeven) appliedBadges.push('50% 분할+본절 보호');
    if (qf.closeStop) appliedBadges.push('종가 손절');
    if (Number(qf.minAdx) > 0) appliedBadges.push(`ADX≥${qf.minAdx}`);

    const explanation = row.gates.allPassed
      ? `4대 과적합 관문 모두 통과! 승률이 ${baseM.winRatePct}% → ${fm.winRatePct}% (${winDelta >= 0 ? '+' : ''}${winDelta}%p)로 상향되었고, 미공개 실전(Walk-Forward OOS) 구간에서도 승률 ${row.oosM.winRatePct}% · 수익팩터 ${row.oosM.profitFactor}x를 검증했습니다.`
      : `현재 테스트 구간에서 가장 높은 개선안입니다 (승률 ${baseM.winRatePct}% → ${fm.winRatePct}%, PF ${fm.profitFactor}x). 일부 관문 미달 항목을 참고해 종목 풀을 넓혀 재검증해 보세요.`;

    return {
      rank: idx + 1,
      title: row.cand.shortTitle,
      archetypeTag: row.cand.archetypeTag,
      allGatesPassed: row.gates.allPassed,
      gates: row.gates,
      appliedBadges,
      changes: buildStrategyChanges(strategy, row.cand.strategy),
      explanation,
      metrics: fm,
      fullSampleMetrics: fullM,
      selection: { basis: 'in_sample_only', oosUsedForSelection: false },
      delta: {
        winRatePct: winDelta,
        totalReturnPct: retDelta,
        profitFactor: pfDelta,
        maxDrawdownPct: mddDelta,
      },
      walkForward: {
        inSample: {
          trades: row.isM.totalTrades,
          winRatePct: row.isM.winRatePct,
          profitFactor: row.isM.profitFactor,
          totalReturnPct: row.isM.totalReturnPct,
        },
        outOfSample: {
          trades: row.oosM.totalTrades,
          winRatePct: row.oosM.winRatePct,
          profitFactor: row.oosM.profitFactor,
          totalReturnPct: row.oosM.totalReturnPct,
        },
      },
      upgradedStrategy: row.cand.strategy,
      equityCurve: row.ev.full.equityCurve,
    };
  });

  const passedCount = evaluated.filter((r) => r.gates.allPassed).length;

  return {
    ok: true,
    engine: 'Walk-Forward Quant Optimizer v20.0 (trading-signals@8.4.1 + simple-statistics@8.0.1 + decimal.js@10.6.0)',
    elapsedMs: Date.now() - startedAt,
    testedStocksCount: stockPack.length,
    testedStocks: stockPack.map((s) => ({ code: s.item.code, name: s.item.name, barCount: s.bars.length })),
    searchedCombinations: grid.length,
    passed4GateCount: passedCount,
    targetWinRatePct: minWinGate,
    selectionPolicy: 'In-Sample 지표로만 후보를 선정하고 Out-of-Sample은 미공개 검증(보고 전용)으로 분리합니다 (v22.0).',
    baseline: {
      strategyName: strategy.name || '현재 매매법',
      metrics: baseM,
      fullSampleMetrics: baseFullM,
      inSampleWinRatePct: baselineEval.inSample.winRatePct,
      outOfSampleWinRatePct: baselineEval.outOfSample.winRatePct,
      diagnostics: baselineDiagnostics,
    },
    candidates: topCandidates,
  };
}
