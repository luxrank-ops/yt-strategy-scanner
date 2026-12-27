// strategy-lab/tests/montecarlo.test.mjs — ② 몬테카를로 1,000회 게이트
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monteCarloGate, mulberry32 } from '../src/montecarlo.mjs';

const tradesFrom = (rets) => rets.map((r, i) => ({ retPct: r, exitDate: `2025-01-${String((i % 28) + 1).padStart(2, '0')}`, exitIdx: i }));

test('mulberry32는 시드 고정 시 결정론적', () => {
  const a = mulberry32(123), b = mulberry32(123);
  const seqA = Array.from({ length: 5 }, () => a());
  const seqB = Array.from({ length: 5 }, () => b());
  assert.deepEqual(seqA, seqB);
  assert.ok(seqA.every((x) => x >= 0 && x < 1));
});

test('1,000회 기본 실행·결정론·분위수 순서', () => {
  const trades = tradesFrom(Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? 7 : -2.5)));
  const a = monteCarloGate(trades);
  const b = monteCarloGate(trades);
  assert.equal(a.runs, 1000);
  assert.equal(a.valid, true);
  assert.deepEqual(a, b, '같은 시드 → 같은 결과');
  assert.ok(a.p5ExpectancyPct <= a.p50ExpectancyPct && a.p50ExpectancyPct <= a.p95ExpectancyPct);
  assert.ok(a.pValue >= 0 && a.pValue <= 1);
  assert.ok(a.mddP95Pct <= 0);
});

test('강한 양의 엣지(승률 50%, +9/-1.5)는 통과, 전패 전략은 탈락', () => {
  const good = tradesFrom(Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 9 : -1.5)));
  const g = monteCarloGate(good, { runs: 1000, seed: 1 });
  assert.equal(g.pass, true);
  assert.ok(g.pValue <= 0.05);
  const bad = tradesFrom(Array.from({ length: 60 }, (_, i) => (i % 5 === 0 ? 3 : -2)));
  const b = monteCarloGate(bad, { runs: 1000, seed: 1 });
  assert.equal(b.pass, false);
  assert.ok(b.pValue > 0.05);
});

test('운빨(소수 대박 거래 1건이 전체를 떠받침)은 pValue가 높아 탈락', () => {
  // 29패 -2%, 1승 +90% → 평균 양수지만 부트스트랩에서 0승 표본이 자주 나온다
  const lucky = tradesFrom([90, ...Array(29).fill(-2)]);
  const r = monteCarloGate(lucky, { runs: 1000, seed: 7 });
  assert.ok(r.pValue > 0.05, `pValue=${r.pValue}`);
  assert.equal(r.pass, false);
});

test('표본 2건 미만은 invalid', () => {
  const r = monteCarloGate(tradesFrom([5]));
  assert.equal(r.valid, false);
  assert.equal(r.pass, false);
});

test('랜덤 추가 슬리피지 옵션이 클수록 기대수익이 낮아진다', () => {
  const trades = tradesFrom(Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? 3.0 : -2.5)));
  const low = monteCarloGate(trades, { runs: 400, seed: 3, extraSlippageMaxPct: 0.05 });
  const high = monteCarloGate(trades, { runs: 400, seed: 3, extraSlippageMaxPct: 1.0 });
  assert.ok(high.p50ExpectancyPct < low.p50ExpectancyPct);
});
