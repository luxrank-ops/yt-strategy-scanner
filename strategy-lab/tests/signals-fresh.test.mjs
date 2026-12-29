// strategy-lab/tests/signals-fresh.test.mjs — 신규 가설(FRESH_*) 5종 신호·청산 모듈 테스트 (2026-12-29)
// - 정의 파일 검증 · 정규화 · 특징 부착(교차단면 순위·거래소 달력·벤치마크 변동성 백분위·잔차 모멘텀)
// - 룩어헤드 차단(신호 i봉 종가 → 체결 i+1봉 시가) · 턴오브먼스 달력 창 · 비용 차감
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FRESH_TYPES, FRESH_DEFAULTS, isFreshType, normalizeFreshParams, ensureFreshExtras, attachFreshFeatures,
  evalFreshEntry, evalFreshExit, evalFreshSignal, simulateFreshSymbol,
} from '../src/signals-fresh.mjs';
import { ensureCanonExtras, attachCanonFeatures, isMonthEnd } from '../src/signals-canon.mjs';
import { preparePriceData } from '../src/backtest.mjs';
import { lookaheadViolations } from '../src/redteam.mjs';
import { TEST_ROOT } from './helpers.mjs';

test('신규 가설 정의 파일: 5개 · id 중복 없음 · FRESH_TYPES 5개 · 출처·규칙·한계 필수 · 파라미터 정규화 무결', async () => {
  assert.equal(FRESH_TYPES.length, 5);
  assert.equal(new Set(FRESH_TYPES).size, 5);
  const doc = JSON.parse(await readFile(path.join(TEST_ROOT, 'candidates', 'arena-fresh-2026-12-29.json'), 'utf8'));
  const list = doc.candidates || [];
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((c) => c.id), ['FR-01', 'FR-02', 'FR-03', 'FR-04', 'FR-05']);
  for (const c of list) {
    const { params, issues } = normalizeFreshParams(c.params);
    assert.equal(issues.length, 0, `${c.id}: ${JSON.stringify(issues)}`);
    assert.ok(isFreshType(params.signalType), c.id);
    assert.ok(FRESH_TYPES.includes(c.params.signalType), c.id);
    assert.ok(typeof c.source === 'string' && c.source.length > 10, `${c.id} 출처 누락`);
    assert.ok(typeof c.thesis === 'string' && c.thesis.length > 10, `${c.id} 가설 누락`);
    assert.ok(typeof c.limitations === 'string' && c.limitations.length > 10, `${c.id} 한계 누락`);
    assert.ok(c.rules && c.rules.length > 20, `${c.id} 규칙 누락`);
  }
  assert.equal(new Set(list.map((c) => c.params.signalType)).size, 5);
});

test('normalizeFreshParams: 알 수 없는 타입 대체 · 범위 밖 숫자 클램프 · 화이트리스트 밖 필드 제거', () => {
  const bad = normalizeFreshParams({ signalType: 'NOPE', volRankMaxPct: 999 });
  assert.equal(bad.params.signalType, 'FRESH_LOWVOL_TREND');
  assert.ok(bad.issues.length >= 1);
  const r = normalizeFreshParams({ signalType: 'fresh_tom_seasonality', holdFirstDays: 99, hack: 'x' });
  assert.equal(r.params.signalType, 'FRESH_TOM_SEASONALITY');
  assert.ok(r.params.holdFirstDays <= 6);
  assert.equal(r.params.hack, undefined);
  for (const t of FRESH_TYPES) {
    const n = normalizeFreshParams({ signalType: t });
    assert.equal(Object.keys(FRESH_DEFAULTS[t]).every((k) => Number.isFinite(n.params[k])), true, t);
  }
});

test('실데이터 특징 부착: 교차단면 순위 0~100 · 거래소 달력 월내 순번 · 주말 · 벤치마크 변동성 백분위 · 잔차 모멘텀', async () => {
  const pj = JSON.parse(await readFile(path.join(TEST_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
  const pd = preparePriceData(pj);
  const info = attachFreshFeatures(pd);
  assert.equal(info.universe, pd.universe.length);
  const syms = pd.universe.slice(0, 6);
  for (const sym of syms) {
    const ind = pd.series[sym].ind;
    const fx = ensureFreshExtras(ind);
    const ex = ensureCanonExtras(ind);
    let nRank = 0, nRes = 0, nVolPct = 0, nMonth = 0, nWeekEnd = 0;
    for (let i = 250; i < ind.n; i++) {
      if (fx.vol20RankPct[i] !== null) { assert.ok(fx.vol20RankPct[i] >= 0 && fx.vol20RankPct[i] <= 100); nRank++; }
      if (fx.rsRankPct[i] !== null) assert.ok(fx.rsRankPct[i] >= 0 && fx.rsRankPct[i] <= 100);
      if (fx.resMomRankPct[i] !== null) { nRes++; assert.ok(fx.resMomRankPct[i] >= 0 && fx.resMomRankPct[i] <= 100); }
      if (fx.benchVolPct[i] !== null) { nVolPct++; assert.ok(fx.benchVolPct[i] >= 0 && fx.benchVolPct[i] <= 100); }
      if (fx.calTradingDayOfMonth[i] !== null) {
        nMonth++;
        assert.ok(fx.calTradingDayOfMonth[i] >= 1 && fx.calTradingDayOfMonth[i] <= fx.calTradingDaysInMonth[i]);
      }
      if (fx.calWeekEnd[i] === true) nWeekEnd++;
      // 월말 판정과 거래소 달력 월내 순번 일치(같은 달의 마지막 거래일)
      if (isMonthEnd(ind, i)) assert.equal(fx.calTradingDayOfMonth[i], fx.calTradingDaysInMonth[i]);
    }
    assert.ok(nRank > 100 && nRes > 50 && nVolPct > 100 && nMonth > 200 && nWeekEnd > 50, `${sym} 특징 부족`);
    assert.ok(fx.vol20RankPct.length === ind.n && ex.roc126.length === ind.n);
  }
});

test('실데이터 스냅샷 회귀: 5개 신규 타입 모두 거래 발생 · 룩어헤드 위반 0 · retR/stopPct 유효', async () => {
  const pj = JSON.parse(await readFile(path.join(TEST_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
  const pd = preparePriceData(pj);
  attachCanonFeatures(pd);
  attachFreshFeatures(pd);
  for (const type of FRESH_TYPES) {
    const p = { ...normalizeFreshParams({ signalType: type }).params, id: type };
    let total = 0;
    for (const sym of pd.universe) {
      const ind = pd.series[sym].ind;
      const trades = simulateFreshSymbol(ind, p, { symbol: sym, market: pd.series[sym].market, startIdx: 260, endIdx: ind.n - 1 });
      total += trades.length;
      assert.equal(lookaheadViolations(trades).length, 0, `${type} 룩어헤드 위반`);
      for (const t of trades) {
        assert.ok(Number.isFinite(t.retPct) && Number.isFinite(t.retR) && t.stopPct > 0, `${type} 지표 이상`);
        assert.ok(t.entryIdx >= t.signalIdx + 1, `${type} 체결 < 신호+1`);
      }
    }
    assert.ok(total >= 1, `${type}: 실데이터 거래 0건`);
  }
});

test('턴오브먼스: 진입 신호는 월말 직전 거래일, 청산은 다음 달 3번째 거래일 (달력 규칙 고정)', async () => {
  const pj = JSON.parse(await readFile(path.join(TEST_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
  const pd = preparePriceData(pj);
  attachFreshFeatures(pd);
  const p = { ...normalizeFreshParams({ signalType: 'FRESH_TOM_SEASONALITY' }).params, id: 'FR-03' };
  let checked = 0;
  for (const sym of pd.universe.slice(0, 10)) {
    const ind = pd.series[sym].ind;
    const fx = ensureFreshExtras(ind);
    const trades = simulateFreshSymbol(ind, p, { symbol: sym, market: pd.series[sym].market, startIdx: 260, endIdx: ind.n - 1 });
    for (const t of trades) {
      const si = t.signalIdx;
      assert.equal(fx.calTradingDayOfMonth[si], fx.calTradingDaysInMonth[si] - 1, `${sym} 진입 신호일이 월말 직전 거래일이 아님`);
      assert.equal(t.entryIdx, si + 1);
      if (t.exitReason === 'TOM_WINDOW_EXIT') {
        // 청산 신호일 = 청산 인덱스 − 1 (다음 날 시가 체결), 그 날이 3번째 거래일
        assert.equal(fx.calTradingDayOfMonth[t.exitIdx - 1], 3, `${sym} 청산 신호일이 3번째 거래일이 아님`);
        checked++;
      }
    }
  }
  assert.ok(checked > 0);
});

test('월간 신규 전략(FR-01·02·05)은 월말에만 진입 신호가 난다', async () => {
  const pj = JSON.parse(await readFile(path.join(TEST_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
  const pd = preparePriceData(pj);
  attachFreshFeatures(pd);
  for (const type of ['FRESH_LOWVOL_TREND', 'FRESH_RESIDUAL_MOMENTUM', 'FRESH_DEFENSIVE_REGIME']) {
    const p = { ...normalizeFreshParams({ signalType: type }).params, id: type };
    let hits = 0;
    for (const sym of pd.universe.slice(0, 12)) {
      const ind = pd.series[sym].ind;
      for (let i = 260; i < ind.n; i++) {
        if (evalFreshEntry(ind, i, p)) {
          hits++;
          assert.ok(isMonthEnd(ind, i), `${type} 월말 아닌 날 신호`);
        }
      }
    }
    assert.ok(hits > 0, `${type} 신호 0건`);
  }
});

test('주간 전략(FR-04)은 주 마지막 거래일에만 진입 신호가 난다', async () => {
  const pj = JSON.parse(await readFile(path.join(TEST_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
  const pd = preparePriceData(pj);
  attachFreshFeatures(pd);
  const p = { ...normalizeFreshParams({ signalType: 'FRESH_CS_RS_WEEKLY' }).params, id: 'FR-04' };
  let hits = 0;
  for (const sym of pd.universe.slice(0, 12)) {
    const ind = pd.series[sym].ind;
    const fx = ensureFreshExtras(ind);
    for (let i = 260; i < ind.n; i++) {
      if (evalFreshEntry(ind, i, p)) { hits++; assert.equal(fx.calWeekEnd[i], true, `${sym} 주말 아닌 날 신호`); }
    }
  }
  assert.ok(hits > 0, 'FR-04 신호 0건');
});
