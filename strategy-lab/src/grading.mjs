// strategy-lab/src/grading.mjs — ③ 전략별 자동 등급제 (A/B/C/격리) + 채택 상태(ADOPT/HOLD/QUARANTINE)
// 점수(100): OOS 기대수익(R) 25 + OOS 손익비(PF) 25 + 손익분기 승률 대비 우위 10
//            + 워크포워드 폴드 안정성 15 + 몬테카를로 운빨 안전 15 + 표본 충분성 10
// 상태(status): ADOPT(모든 게이트 통과) · HOLD(하드 차단 없음, 통계 증거 부족 → 실노출 0 보류) · QUARANTINE(하드 차단/저점수)
// 등급(grade): 점수 밴드 A≥78, B≥62, C≥45 (상태와 별개로 "관찰 등급"). 격리면 'QUARANTINE'.
// 노출 우선순위: 점수 순 전체 순위. 상위 20% = TOP20(가중치 1.0), 다음 30% = MID30(0.5), 나머지 = BASE(0.2).
//   단, ADOPT가 아니거나 중복(duplicateOf)이면 실노출 가중치 0.
// 연속 부진(페이퍼 원장 3기간 연속 음수) → 격리 플래그.
import { GRADE_CUTS } from './config.mjs';

const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, Number.isFinite(x) ? x : 0));

/** Benjamini-Hochberg FDR 보정 q-value (다중검정 보정) */
export function benjaminiHochberg(pValues) {
  const n = pValues.length;
  const arr = pValues.map((p, i) => ({ p: Number.isFinite(Number(p)) ? Math.min(1, Math.max(0, Number(p))) : 1, i })).sort((a, b) => a.p - b.p);
  const q = new Array(n).fill(1);
  let prev = 1;
  for (let k = n - 1; k >= 0; k--) {
    const val = Math.min(prev, (arr[k].p * n) / (k + 1));
    q[arr[k].i] = +val.toFixed(4);
    prev = val;
  }
  return q;
}

export function computeComponents({ upgradedOos, wfSummary, mc, riskReward }) {
  const expR = Number(upgradedOos?.expectancyR) || 0;
  const pfRaw = upgradedOos?.profitFactor;
  const pf = pfRaw === null || pfRaw === undefined ? 0 : Number(pfRaw) || 0;
  const win = Number(upgradedOos?.winRatePct) || 0;
  const be = Number(riskReward?.breakevenWinRatePct);
  const edge = Number.isFinite(be) ? win - be : win - 50;
  const cExpectancy = clamp(expR / 0.25) * 25;
  const cProfitFactor = clamp((pf - 1) / 1.0) * 25;
  const cWinEdge = clamp(edge / 15) * 10;
  const cStability = clamp((Number(wfSummary?.positiveFoldRate) || 0) * 0.6 + (Number(wfSummary?.worstExpectancyR) > 0 ? 0.4 : 0)) * 15;
  const pv = Number.isFinite(Number(mc?.pValue)) ? Number(mc.pValue) : 1;
  const cMcSafety = clamp((0.20 - pv) / 0.20) * 15;
  const oosTrades = Number(upgradedOos?.trades) || 0;
  const symShare = Number(upgradedOos?.maxSymbolSharePct) || 0;
  const cSample = clamp(oosTrades / 30) * clamp(1 - Math.max(0, symShare - 50) / 50) * 10;
  const total = cExpectancy + cProfitFactor + cWinEdge + cStability + cMcSafety + cSample;
  return {
    score: +total.toFixed(1),
    components: {
      expectancyR_25: +cExpectancy.toFixed(1),
      profitFactor_25: +cProfitFactor.toFixed(1),
      winRateEdge_10: +cWinEdge.toFixed(1),
      walkForwardStability_15: +cStability.toFixed(1),
      monteCarloSafety_15: +cMcSafety.toFixed(1),
      sampleSufficiency_10: +cSample.toFixed(1),
    },
    winRateEdgePct: +edge.toFixed(1),
  };
}

export function gradeStrategy({ audit, upgradedOos, wfSummary, mc, gate, riskReward, consecutiveUnderperformPeriods = 0, duplicateOf = null }) {
  const { score, components, winRateEdgePct } = computeComponents({ upgradedOos, wfSummary, mc, riskReward });
  const hardBlockers = (gate?.blockers || []).filter((b) => !b.soft).map((b) => b.code);
  const softBlockers = (gate?.blockers || []).filter((b) => b.soft).map((b) => b.code);
  const holdReasons = [...softBlockers];
  const quarantineReasons = [...hardBlockers];
  if (duplicateOf) holdReasons.push('DUPLICATE_TRADE_STREAM');
  if (consecutiveUnderperformPeriods >= 3) quarantineReasons.push('CONSECUTIVE_UNDERPERFORM_3P');
  let status = gate?.verdict === 'ADOPT' ? 'ADOPT' : gate?.verdict === 'HOLD' ? 'HOLD' : 'QUARANTINE';
  if (duplicateOf && status === 'ADOPT') status = 'HOLD';
  let grade;
  if (quarantineReasons.length > 0) grade = 'QUARANTINE';
  else if (score >= GRADE_CUTS.A) grade = 'A';
  else if (score >= GRADE_CUTS.B) grade = 'B';
  else if (score >= GRADE_CUTS.C) grade = 'C';
  else { grade = 'QUARANTINE'; quarantineReasons.push('SCORE_BELOW_C'); }
  if (grade === 'QUARANTINE') status = 'QUARANTINE';
  return {
    strategyId: audit?.strategyId || null,
    name: audit?.name || '',
    score, grade, status,
    quarantine: status === 'QUARANTINE',
    hold: status === 'HOLD',
    quarantineReasons: [...new Set(quarantineReasons)],
    holdReasons: [...new Set(holdReasons)],
    components, winRateEdgePct,
    consecutiveUnderperformPeriods,
    duplicateOf: duplicateOf || null,
  };
}

/**
 * 전체 점수 순위 + 상위 20% 노출 우선순위.
 * - priorityRank: 점수 순 전체 순위(1..N)
 * - exposureTier: 점수 기준 상위 20% TOP20 / 다음 30% MID30 / 나머지 BASE
 * - exposureWeight: ADOPT만 티어 가중치(1.0/0.5/0.2), HOLD·격리·중복은 0
 */
export function rankAndGrade(rows) {
  const ranked = rows.slice().sort((a, b) => b.score - a.score || String(a.strategyId).localeCompare(String(b.strategyId)));
  const total = rows.length;
  const topCount = Math.max(1, Math.ceil(total * 0.2));
  const nextCount = Math.ceil(total * 0.3);
  ranked.forEach((r, i) => {
    r.priorityRank = i + 1;
    if (i < topCount) r.exposureTier = 'TOP20';
    else if (i < topCount + nextCount) r.exposureTier = 'MID30';
    else r.exposureTier = 'BASE';
    const tierWeight = r.exposureTier === 'TOP20' ? 1.0 : r.exposureTier === 'MID30' ? 0.5 : 0.2;
    r.tierWeightBeforeGate = tierWeight;
    r.exposureWeight = r.status === 'ADOPT' && !r.duplicateOf ? tierWeight : 0;
    r.observationOnly = r.status !== 'ADOPT';
  });
  const counts = { A: 0, B: 0, C: 0, QUARANTINE: 0 };
  const statusCounts = { ADOPT: 0, HOLD: 0, QUARANTINE: 0 };
  for (const r of rows) {
    counts[r.grade] = (counts[r.grade] || 0) + 1;
    statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
  }
  const eligible = ranked.filter((r) => r.status === 'ADOPT' && !r.duplicateOf);
  return {
    total, counts, statusCounts, top20Count: topCount, mid30Count: nextCount,
    eligibleCount: eligible.length,
    top20: ranked.slice(0, topCount).map((r) => ({ strategyId: r.strategyId, name: r.name, score: r.score, grade: r.grade, status: r.status, quarantine: r.quarantine, exposureWeight: r.exposureWeight, duplicateOf: r.duplicateOf || null })),
    top20Eligible: eligible.slice(0, topCount).map((r) => ({ strategyId: r.strategyId, name: r.name, score: r.score, grade: r.grade, priorityRank: r.priorityRank, exposureWeight: r.exposureWeight })),
    rows: ranked,
  };
}

/** 페이퍼 원장의 기간별 손익에서 연속 부진 기간 수 계산 */
export function consecutiveUnderperformPeriods(periodResults) {
  let run = 0, maxRun = 0;
  for (const p of periodResults) {
    if (Number(p.netPct) < 0) { run++; maxRun = Math.max(maxRun, run); } else run = 0;
  }
  return { consecutive: run, maxConsecutive: maxRun };
}
