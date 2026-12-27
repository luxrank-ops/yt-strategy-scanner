// strategy-lab/src/redteam.mjs — 레드팀 게이트: 표본 부족·과최적화·수익 왜곡·룩어헤드 차단
// 차단은 두 단계로 나눈다(Arena 레드팀 지적 반영):
//  - hard(차단 → 격리/REJECT): 룩어헤드·표본부족·OOS기대≤0·PF낮음·수익왜곡·비용스트레스·폴드불일치·MC p>20%·열화>90%
//  - soft(보류 → HOLD, 실노출 0): MC p 5~20%·IS→OOS 열화 75~90%·다중검정 FDR q>5%·독립 홀드아웃 표본<8
// 개선안은 모든 검사를 통과해야 ADOPT(채택)된다. 자동 실주문·자동 머지 없음.
import { GATE } from './config.mjs';

/** 룩어헤드 자체 점검 — 모든 거래가 신호 다음 봉 체결인지 */
export function lookaheadViolations(trades) {
  const bad = [];
  for (const t of trades || []) {
    if (!(Number.isFinite(t.entryIdx) && Number.isFinite(t.signalIdx)) || t.entryIdx < t.signalIdx + 1) bad.push(t);
  }
  return bad;
}

export function redTeamGate({ upgradedOos, upgradedIs, upgradedTrades, wfSummary, mc, stressOos, baselineOos, fdrQ = null, holdoutPolicyTrades = null, holdoutExpectancyR = null, holdoutProfitFactor = null }) {
  const blockers = [];
  const warnings = [];
  const checks = [];
  const push = (code, pass, detail, soft = false) => {
    checks.push({ code, pass, detail, soft });
    if (!pass) blockers.push({ code, detail, soft });
  };

  // 1) 룩어헤드 (hard)
  const bad = lookaheadViolations(upgradedTrades);
  push('LOOKAHEAD_VIOLATION', bad.length === 0, `${bad.length}건 위반 / 거래 ${upgradedTrades?.length || 0}건`);

  // 2) 표본 (hard)
  const oosN = upgradedOos?.trades || 0;
  const totalN = oosN + (upgradedIs?.trades || 0);
  push('SAMPLE_TOO_SMALL', oosN >= GATE.minOosTrades && totalN >= GATE.minTotalTrades, `WF OOS ${oosN}건(≥${GATE.minOosTrades}), 전체 ${totalN}건(≥${GATE.minTotalTrades})`);

  // 3) OOS 기대수익·손익비 (hard)
  const expR = upgradedOos?.expectancyR || 0;
  push('OOS_EXPECTANCY_NONPOSITIVE', expR > GATE.minExpectancyR, `OOS 기대수익 ${expR}R (>${GATE.minExpectancyR})`);
  const pf = upgradedOos?.profitFactor;
  push('OOS_PF_LOW', pf !== null && pf >= GATE.minProfitFactor, `OOS PF ${pf === null ? '미정의(무손실 표본)' : pf} (≥${GATE.minProfitFactor})`);

  // 4) 몬테카를로 운빨: p>20% hard, 5~20% soft
  const pv = Number(mc?.pValue ?? 1);
  const mcPass = pv <= GATE.maxMcPValue;
  push('MONTE_CARLO_LUCK', mcPass, `P(기대≤0)=${pv} (≤${GATE.maxMcPValue}, ${mc?.runs ?? '?'}회)`, pv <= 0.20);

  // 5) 과최적화(IS→OOS 열화): 75% 초과면 실패, 90% 초과면 hard
  const isExp = upgradedIs?.expectancyR || 0;
  const degradation = isExp > 0 ? (isExp - expR) / isExp : 1;
  const degOk = !(isExp > 0.05 && degradation > GATE.maxDegradation);
  push('OVERFIT_DEGRADATION', degOk, `IS ${isExp}R → OOS ${expR}R (감소율 ${(degradation * 100).toFixed(1)}%)`, degradation <= 0.90);

  // 6) 수익 왜곡 (hard)
  const topShare = upgradedOos?.profitConcentrationPct || 0;
  push('PROFIT_CONCENTRATION', topShare <= GATE.maxSingleTradeProfitShare * 100, `최대 단일거래 이익기여 ${topShare}% (≤${GATE.maxSingleTradeProfitShare * 100}%)`);

  // 7) 비용 스트레스 (hard)
  const stressPf = stressOos?.profitFactor;
  push('COST_STRESS_FAIL', stressPf !== null && stressPf > 1.0, `슬리피지 ${GATE.costStressMultiplier}배 PF ${stressPf === null ? '미정의' : stressPf} (>1)`);

  // 8) 폴드 일관성 (hard)
  const foldRate = Number(wfSummary?.positiveFoldRate || 0);
  push('FOLD_CONSISTENCY_LOW', foldRate >= GATE.minPositiveFoldRate, `양(+)폴드 ${(foldRate * 100).toFixed(0)}% (≥${GATE.minPositiveFoldRate * 100}%)`);

  // 9) 다중검정 보정(BH-FDR) — soft(보류)
  const q = fdrQ === null ? 1 : Number(fdrQ);
  push('MULTIPLE_TESTING_FDR', q <= GATE.maxFdrQValue, `BH-FDR q=${q} (≤${GATE.maxFdrQValue}) — 120개 전략 다중검정 보정`, true);

  // 10) 독립 홀드아웃(70/30, 국면 스위치 적용 후) 표본 — soft(보류)
  const hN = holdoutPolicyTrades === null ? 0 : Number(holdoutPolicyTrades);
  push('HOLDOUT_SAMPLE_TOO_SMALL', hN >= GATE.minHoldoutPolicyTrades, `독립 홀드아웃(스위치 후) 거래 ${hN}건 (≥${GATE.minHoldoutPolicyTrades})`, true);
  // 11) 독립 홀드아웃 수익성 — 2026-12-27 레드팀 지적 반영(표본이 최소치 이상일 때만 하드 차단)
  if (hN >= GATE.minHoldoutPolicyTrades && holdoutExpectancyR !== null && holdoutExpectancyR !== undefined) {
    push('HOLDOUT_EXPECTANCY_NONPOSITIVE', Number(holdoutExpectancyR) > GATE.minHoldoutExpectancyR, `독립 홀드아웃(스위치 후) 기대수익 ${holdoutExpectancyR}R (>${GATE.minHoldoutExpectancyR})`);
  }
  if (hN >= GATE.minHoldoutPolicyTrades && holdoutProfitFactor !== undefined && (holdoutExpectancyR !== null && holdoutExpectancyR !== undefined)) {
    const hpf = holdoutProfitFactor === null ? null : Number(holdoutProfitFactor);
    push('HOLDOUT_PF_LOW', hpf !== null && hpf >= GATE.minHoldoutProfitFactor, `독립 홀드아웃(스위치 후) PF ${hpf === null ? '미정의(무손실 표본)' : hpf} (≥${GATE.minHoldoutProfitFactor})`);
  }

  // 경고
  if ((upgradedOos?.maxSymbolSharePct || 0) > GATE.maxSingleSymbolShare * 100) {
    warnings.push({ code: 'SYMBOL_CONCENTRATION', detail: `단일 종목 거래비중 ${upgradedOos.maxSymbolSharePct}%` });
  }
  if (baselineOos) {
    const baseExp = baselineOos.expectancyR || 0;
    const noGain = expR <= baseExp && baseExp > 0;
    checks.push({ code: 'IMPROVEMENT_OVER_BASELINE', pass: !noGain, detail: `baseline OOS ${baseExp}R → upgraded OOS ${expR}R` });
    if (noGain) warnings.push({ code: 'NO_GAIN_VS_BASELINE', detail: '개선안 OOS 기대수익이 원본과 같거나 낮음 → 원본 유지 검토' });
  }

  const hard = blockers.filter((b) => !b.soft);
  const soft = blockers.filter((b) => b.soft);
  const pass = blockers.length === 0;
  const baselineOk = baselineOos && (baselineOos.expectancyR || 0) > 0 && (baselineOos.profitFactor || 0) >= GATE.minProfitFactor;
  const verdict = pass ? 'ADOPT' : (hard.length === 0 ? 'HOLD' : (baselineOk ? 'KEEP_BASELINE' : 'REJECT'));
  return { pass, verdict, blockers, warnings, checks, hardCount: hard.length, softCount: soft.length };
}
