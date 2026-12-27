// strategy-lab/tests/walkforward.test.mjs — ② 70/30 분리 + 확장 워크포워드
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSplit, expandingWalkForward, windowIdx, backtestWindow } from '../src/walkforward.mjs';
import { preparePriceData } from '../src/backtest.mjs';
import { classifyRegimeSeries } from '../src/regime.mjs';
import { buildRegimeMaps } from '../src/walkforward.mjs';
import { repairParams } from '../src/upgrade.mjs';
import { syntheticBars, makePriceJson, strategy } from './helpers.mjs';

function setup() {
  const bars = syntheticBars({ days: 620, seed: 33, drift: 0.0012, vol: 0.012, trendBreaks: [{ from: 520, to: 620, drift: -0.002 }] });
  const pj = makePriceJson({ '005930.KS': bars, AAPL: bars, '^KS11': bars, '^GSPC': bars });
  const pd = preparePriceData(pj);
  const regimeBySymbol = buildRegimeMaps(pd, { KR: classifyRegimeSeries(pj.series['^KS11'].bars), US: classifyRegimeSeries(pj.series['^GSPC'].bars) });
  return { pj, pd, regimeBySymbol };
}

test('70/30 분할: IS가 앞 70%, OOS가 뒤 30%, 날짜 경계 겹침 없음', () => {
  const { pd } = setup();
  const ind = pd.series['^KS11'].ind;
  const s = computeSplit(ind, { isRatio: 0.7, warmupBars: 200 });
  assert.equal(s.isRatio, 0.7);
  assert.ok(s.isEndDate < s.oosStartDate);
  assert.equal(s.oosEndDate, ind.dates[ind.dates.length - 1]);
  assert.ok(s.oosBars > 0 && s.isBars > 0);
  assert.ok(Math.abs(s.isBars / (s.isBars + s.oosBars) - 0.7) < 0.01);
  const w = windowIdx(ind, s.isStartDate, s.isEndDate);
  assert.equal(ind.dates[w.startIdx], s.isStartDate);
  assert.equal(ind.dates[w.endIdx], s.isEndDate);
});

test('확장 워크포워드: 각 폴드의 train 종료 < test 시작, 폴드 test 기간은 서로 겹치지 않는다', () => {
  const { pd, regimeBySymbol } = setup();
  const st = strategy('wf1');
  const calls = [];
  const wf = expandingWalkForward({
    strategy: st, priceData: pd, benchmarkInd: pd.series['^KS11'].ind, regimeBySymbol, blocks: 3, warmupBars: 200,
    searchFn: ({ trainStartDate, trainEndDate }) => {
      calls.push({ trainStartDate, trainEndDate });
      return { bestParams: repairParams(st).params, bestIsTrades: [], bestIsMetrics: { expectancyR: 0.1 } };
    },
  });
  assert.equal(wf.folds.length, 3);
  assert.equal(calls.length, 3);
  let prevEnd = null;
  for (const f of wf.folds) {
    assert.ok(f.trainEndDate < f.testStartDate, 'train은 test 이전만');
    assert.ok(f.testStartDate <= f.testEndDate);
    if (prevEnd) assert.ok(f.testStartDate > prevEnd, 'test 블록 비겹침');
    prevEnd = f.testEndDate;
  }
  // 폴드가 갈수록 train 윈도우가 길어진다(확장)
  assert.ok(calls[2].trainEndDate > calls[0].trainEndDate);
  assert.ok(wf.pooled.trades === wf.allTrades.length);
  assert.ok(wf.summary.positiveFoldRate >= 0 && wf.summary.positiveFoldRate <= 1);
  // 모든 거래는 test 블록 안 날짜
  for (const t of wf.allTrades) {
    assert.ok(wf.folds.some((f) => t.entryDate >= f.testStartDate && t.entryDate <= f.testEndDate));
    assert.ok(t.entryIdx === t.signalIdx + 1);
  }
});

test('backtestWindow: 구간 밖 거래는 만들지 않는다(청산 포함)', () => {
  const { pd, regimeBySymbol } = setup();
  const ind = pd.series['005930.KS'].ind;
  const st = strategy('wf2', { market: 'KR' });
  const p = repairParams(st).params;
  const [a, b] = [ind.dates[210], ind.dates[300]];
  const r = backtestWindow({ strategy: st, params: p, priceData: pd, startDate: a, endDate: b, regimeBySymbol });
  for (const t of r.trades) {
    assert.ok(t.entryDate >= a && t.entryDate <= b, `entryDate ${t.entryDate}`);
    assert.ok(t.exitDate <= b, `exitDate ${t.exitDate} > ${b}`);
  }
});
