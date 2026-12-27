// strategy-lab/tests/grading-redteam.test.mjs — ③ 등급제 + 레드팀 게이트
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redTeamGate, lookaheadViolations } from '../src/redteam.mjs';
import { computeComponents, gradeStrategy, rankAndGrade, consecutiveUnderperformPeriods } from '../src/grading.mjs';

const goodTrade = (i) => ({ strategyId: 'g1', signalIdx: 10 + i * 2, entryIdx: 11 + i * 2, exitIdx: 13 + i * 2, entryDate: `2025-02-${String((i % 28) + 1).padStart(2, '0')}`, exitDate: `2025-02-${String((i % 28) + 1).padStart(2, '0')}`, retPct: i % 2 === 0 ? 4 : -2, retR: i % 2 === 0 ? 0.8 : -0.4, symbol: i % 2 ? 'A' : 'B' });

function goodInputs() {
  const trades = Array.from({ length: 40 }, (_, i) => goodTrade(i));
  return {
    upgradedOos: { trades: 40, winRatePct: 55, profitFactor: 1.8, expectancyR: 0.22, expectancyPct: 0.8, mddPct: -6, totalReturnPct: 12, profitConcentrationPct: 15, maxSymbolSharePct: 50 },
    upgradedIs: { trades: 60, winRatePct: 55, profitFactor: 1.8, expectancyR: 0.28 },
    upgradedTrades: trades,
    wfSummary: { folds: 3, foldsWithTrades: 3, positiveFolds: 2, positiveFoldRate: 0.67, meanExpectancyR: 0.2, worstExpectancyR: -0.05, totalTrades: 40 },
    mc: { pValue: 0.01, pass: true, p5ExpectancyPct: 0.1 },
    stressOos: { profitFactor: 1.3, expectancyR: 0.1 },
    baselineOos: { trades: 20, expectancyR: 0.05, profitFactor: 1.3 },
    baselineTrades: trades.slice(0, 20),
    fdrQ: 0.01,
    holdoutPolicyTrades: 20,
  };
}

test('레드팀: 좋은 입력은 통과(ADOPT)', () => {
  const g = redTeamGate(goodInputs());
  assert.equal(g.pass, true);
  assert.equal(g.verdict, 'ADOPT');
  assert.equal(g.blockers.length, 0);
  assert.equal(g.checks.length >= 11, true);
});

test('레드팀: 룩어헤드 위반은 즉시 차단', () => {
  const inp = goodInputs();
  inp.upgradedTrades = inp.upgradedTrades.map((t, i) => (i === 3 ? { ...t, entryIdx: t.signalIdx } : t));
  const g = redTeamGate(inp);
  assert.equal(g.pass, false);
  assert.ok(g.blockers.some((b) => b.code === 'LOOKAHEAD_VIOLATION'));
  assert.equal(lookaheadViolations(inp.upgradedTrades).length, 1);
});

test('레드팀: 표본 부족·OOS 음수·PF 낮음·운빨·과최적화·수익왜곡·비용스트레스·폴드불일치 각각 차단', () => {
  const cases = [
    ['SAMPLE_TOO_SMALL', (i) => { i.upgradedOos.trades = 5; }],
    ['OOS_EXPECTANCY_NONPOSITIVE', (i) => { i.upgradedOos.expectancyR = -0.1; }],
    ['OOS_PF_LOW', (i) => { i.upgradedOos.profitFactor = 1.05; }],
    ['MONTE_CARLO_LUCK', (i) => { i.mc.pValue = 0.2; }],
    ['OVERFIT_DEGRADATION', (i) => { i.upgradedIs.expectancyR = 2.0; i.upgradedOos.expectancyR = 0.2; }],
    ['PROFIT_CONCENTRATION', (i) => { i.upgradedOos.profitConcentrationPct = 55; }],
    ['COST_STRESS_FAIL', (i) => { i.stressOos.profitFactor = 0.95; }],
    ['FOLD_CONSISTENCY_LOW', (i) => { i.wfSummary.positiveFoldRate = 0.33; }],
  ];
  for (const [code, mutate] of cases) {
    const inp = goodInputs();
    mutate(inp);
    const g = redTeamGate(inp);
    assert.equal(g.pass, false, code);
    assert.ok(g.blockers.some((b) => b.code === code), `expected ${code}, got ${g.blockers.map((b) => b.code)}`);
  }
});

test('레드팀: 통계 증거 부족은 HOLD(보류), 하드 차단은 기준선 비교로 KEEP_BASELINE/REJECT', () => {
  const holdInp = goodInputs(); holdInp.fdrQ = 0.6; holdInp.holdoutPolicyTrades = 2;
  const h = redTeamGate(holdInp);
  assert.equal(h.pass, false);
  assert.equal(h.verdict, 'HOLD');
  assert.equal(h.hardCount, 0);
  assert.equal(h.softCount >= 2, true);
  assert.ok(h.blockers.every((b) => b.soft));
  const pHigh = goodInputs(); pHigh.mc.pValue = 0.35;
  assert.ok(redTeamGate(pHigh).blockers.some((b) => b.code === 'MONTE_CARLO_LUCK' && !b.soft));
});

test('레드팀: 기준선이 좋으면 KEEP_BASELINE, 나쁘면 REJECT', () => {
  const inp = goodInputs();
  inp.upgradedOos.profitFactor = 1.0;
  const keep = redTeamGate(inp);
  assert.equal(keep.verdict, 'KEEP_BASELINE');
  inp.baselineOos = { trades: 20, expectancyR: -0.2, profitFactor: 0.6 };
  assert.equal(redTeamGate(inp).verdict, 'REJECT');
});

test('등급 점수는 0~100, 컴포넌트 합 일치', () => {
  const c = computeComponents({ upgradedOos: goodInputs().upgradedOos, wfSummary: goodInputs().wfSummary, mc: { pValue: 0.01 }, riskReward: { breakevenWinRatePct: 40 } });
  const sum = Object.values(c.components).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - c.score) <= 0.6);
  assert.ok(c.score >= 0 && c.score <= 100);
  assert.equal(c.winRateEdgePct, 15);
  const zero = computeComponents({ upgradedOos: { trades: 0, winRatePct: 0, profitFactor: 0, expectancyR: 0 }, wfSummary: { positiveFoldRate: 0, worstExpectancyR: -1 }, mc: { pValue: 1 }, riskReward: { breakevenWinRatePct: 40 } });
  assert.equal(zero.score, 0);
});

test('gradeStrategy: 게이트 통과+고점수 → A, 탈락 → QUARANTINE, 연속부진 → 격리', () => {
  const gatePass = { pass: true, verdict: 'ADOPT', blockers: [], warnings: [] };
  const gateFail = { pass: false, verdict: 'REJECT', blockers: [{ code: 'MONTE_CARLO_LUCK', soft: false }], warnings: [] };
  const gateHold = { pass: false, verdict: 'HOLD', blockers: [{ code: 'MULTIPLE_TESTING_FDR', soft: true }], warnings: [] };
  const base = { audit: { strategyId: 's', name: 'n' }, upgradedOos: goodInputs().upgradedOos, wfSummary: goodInputs().wfSummary, mc: { pValue: 0.01 }, riskReward: { breakevenWinRatePct: 40 } };
  const a = gradeStrategy({ ...base, gate: gatePass });
  assert.equal(a.grade, 'A');
  assert.equal(a.quarantine, false);
  assert.equal(a.status, 'ADOPT');
  const hd = gradeStrategy({ ...base, gate: gateHold });
  assert.equal(hd.status, 'HOLD');
  assert.equal(hd.grade, 'A');
  assert.ok(hd.holdReasons.includes('MULTIPLE_TESTING_FDR'));
  const dup = gradeStrategy({ ...base, gate: gatePass, duplicateOf: 'canon' });
  assert.equal(dup.status, 'HOLD');
  assert.ok(dup.holdReasons.includes('DUPLICATE_TRADE_STREAM'));
  const q = gradeStrategy({ ...base, gate: gateFail });
  assert.equal(q.grade, 'QUARANTINE');
  assert.ok(q.quarantineReasons.includes('MONTE_CARLO_LUCK'));
  const q2 = gradeStrategy({ ...base, gate: gatePass, consecutiveUnderperformPeriods: 3 });
  assert.equal(q2.grade, 'QUARANTINE');
  assert.ok(q2.quarantineReasons.includes('CONSECUTIVE_UNDERPERFORM_3P'));
  // 낮은 점수는 C 또는 격리
  const low = gradeStrategy({ ...base, gate: gatePass, upgradedOos: { trades: 10, winRatePct: 40, profitFactor: 1.1, expectancyR: 0.03 }, mc: { pValue: 0.04 } });
  assert.ok(['C', 'QUARANTINE'].includes(low.grade));
});

test('rankAndGrade: 상위 20% 노출 우선순위 + 격리 가중치 0', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ strategyId: `s${i}`, name: `n${i}`, score: 90 - i * 8, grade: i < 3 ? 'A' : i < 6 ? 'B' : 'QUARANTINE', quarantine: i >= 6, status: i >= 6 ? 'QUARANTINE' : 'ADOPT' }));
  const r = rankAndGrade(rows);
  assert.equal(r.total, 10);
  assert.equal(r.top20Count, 2);
  assert.equal(r.top20.length, 2);
  assert.equal(r.rows[0].priorityRank, 1);
  assert.equal(r.rows[0].exposureTier, 'TOP20');
  assert.equal(r.rows[0].exposureWeight, 1);
  assert.equal(r.rows[9].exposureWeight, 0);
  assert.equal(r.rows[9].quarantine, true);
  assert.equal(r.statusCounts.ADOPT, 6);
  assert.equal(r.top20Eligible.length, 2);
  // 격리 전략이 상위 20%에 있으면 가중치 0
  const rows2 = rows.map((x, i) => (i === 0 ? { ...x, status: 'HOLD', quarantine: false } : x));
  const r2 = rankAndGrade(rows2);
  assert.equal(r2.rows[0].exposureWeight, 0);
  assert.equal(r2.rows[0].status, 'HOLD');
  assert.equal(r2.top20Eligible.every((e) => e.strategyId !== 's0'), true);
  assert.equal(r2.top20Eligible.length, 2);
});

test('연속 부진 기간 계산', () => {
  assert.equal(consecutiveUnderperformPeriods([{ netPct: 1 }, { netPct: -1 }, { netPct: -2 }, { netPct: -0.5 }, { netPct: 2 }]).maxConsecutive, 3);
  assert.equal(consecutiveUnderperformPeriods([{ netPct: 1 }, { netPct: 2 }]).consecutive, 0);
});
