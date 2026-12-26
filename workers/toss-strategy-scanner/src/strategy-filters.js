// ============================================================================
// src/strategy-filters.js — 보관함 매매법 quantFilters 실시간 평가기 (v22.0)
// 1차 코드리뷰 지적: 스캐너 evaluateStrategyFit/analyzeStock이 저장된 전략의 quantFilters를
// 전혀 적용하지 않고 fitScore만 계산했다. 기존 점수·정렬은 그대로 두고,
// 각 조건의 PASS/FAIL/UNKNOWN/UNSUPPORTED 판정을 filterEvaluation으로 덧붙인다(하위 호환).
// ============================================================================

const CONDITION_LABEL = {
  rsiMin: 'RSI 하한', rsiMax: 'RSI 상한', volumeRatio: '거래량 배율', maRule: '이평 규칙', buyBandPct: '매수밴드',
  regime60: '60일선 상승 레짐', bullCandle: '양봉 확인', atrDynamic: 'ATR 동적 손절/익절', minAdx: 'ADX 최소값',
};

function status(key, pass, value, expected, source = 'strategy') {
  return { key, label: CONDITION_LABEL[key] || key, status: pass === null ? 'UNKNOWN' : (pass ? 'PASS' : 'FAIL'), value, expected, source };
}

// [v22.0] null/undefined/''를 Number()로 바꿔 0으로 오판하지 않도록 결측은 NaN으로 둔다.
function num(v) {
  if (v === null || v === undefined || v === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * @param st normalizeStrategy()가 끝난 전략 객체
 * @param snap buildStockSnapshot() 결과(또는 raw 스냅샷)
 */
export function evaluateQuantFilters(st, snap) {
  const s = st && typeof st === 'object' ? st : {};
  const r = (snap && snap.raw && typeof snap.raw === 'object') ? snap.raw : (snap || {});
  const price = num(r.price);
  const conditions = [];

  const rsi = num(r.rsi);
  if (s.rsiMin != null) conditions.push(status('rsiMin', Number.isFinite(rsi) ? rsi >= Number(s.rsiMin) : null, Number.isFinite(rsi) ? rsi : null, Number(s.rsiMin)));
  if (s.rsiMax != null) conditions.push(status('rsiMax', Number.isFinite(rsi) ? rsi <= Number(s.rsiMax) : null, Number.isFinite(rsi) ? rsi : null, Number(s.rsiMax)));

  const volRatio = num(r.volRatio);
  if (s.volumeRatio != null) conditions.push(status('volumeRatio', Number.isFinite(volRatio) ? volRatio >= Number(s.volumeRatio) : null, Number.isFinite(volRatio) ? volRatio : null, Number(s.volumeRatio)));

  const ma20 = num(r.ma20), ma60 = num(r.ma60), ma20Prev = num(r.ma20Prev), ma5 = num(r.ma5);
  const hasMA = r.hasMA !== undefined ? Boolean(r.hasMA) : (Number.isFinite(ma5) && Number.isFinite(ma20));
  if (s.maRule) {
    let pass = null, expected = s.maRule;
    if (hasMA && Number.isFinite(price)) {
      if (s.maRule === 'GOLDEN_CROSS') pass = Boolean(r.goldenCross);
      else if (s.maRule === 'MA5_ABOVE_MA20') pass = Boolean(r.aboveMa5Ma20);
      else pass = Number.isFinite(ma20) && ma20 > 0 && Math.abs(((price - ma20) / ma20) * 100) <= Math.max(3.5, Number(s.buyBandPct) * 1.6) && price >= ma20 * 0.96;
    }
    conditions.push(status('maRule', pass, Number.isFinite(price) && Number.isFinite(ma20) ? { price, ma20, goldenCross: Boolean(r.goldenCross), aboveMa5Ma20: Boolean(r.aboveMa5Ma20) } : null, expected));
  }

  if (s.buyBandPct != null) {
    const pass = Number.isFinite(price) && Number.isFinite(ma20) && ma20 > 0 ? Math.abs(((price - ma20) / ma20) * 100) <= Number(s.buyBandPct) : null;
    conditions.push(status('buyBandPct', pass, Number.isFinite(price) && Number.isFinite(ma20) ? Math.round(((price - ma20) / ma20) * 1000) / 10 : null, Number(s.buyBandPct)));
  }

  const qf = s.quantFilters && typeof s.quantFilters === 'object' ? s.quantFilters : null;
  if (qf) {
    if (qf.regime60) {
      const pass = Number.isFinite(price) && Number.isFinite(ma60) && Number.isFinite(ma20) && Number.isFinite(ma20Prev) ? (price > ma60 && ma20 > ma20Prev) : null;
      conditions.push(status('regime60', pass, { price, ma60, ma20, ma20Prev }, true));
    }
    if (qf.bullCandle) {
      // 일봉 캔들 시가/전일 종가가 스냅샷 raw에 없으면 판정 불가로 둔다.
      const open = num(r.lastOpen), prevClose = num(r.prevClose), close = num(r.lastClose ?? r.price);
      const pass = Number.isFinite(open) && Number.isFinite(prevClose) && Number.isFinite(close) ? (close > open && close >= prevClose) : null;
      conditions.push(status('bullCandle', pass, { open: Number.isFinite(open) ? open : null, prevClose: Number.isFinite(prevClose) ? prevClose : null, close: Number.isFinite(close) ? close : null }, true));
    }
    if (qf.atrDynamic) {
      conditions.push({ key: 'atrDynamic', label: CONDITION_LABEL.atrDynamic, status: 'UNSUPPORTED', value: Number.isFinite(num(r.atrPct)) ? num(r.atrPct) : null, expected: true, source: 'exit_rule' });
    }
    if (Number(qf.minAdx) > 0) {
      const adx = num(r.adxVal ?? r.adx);
      conditions.push(status('minAdx', Number.isFinite(adx) ? adx >= Number(qf.minAdx) : null, Number.isFinite(adx) ? adx : null, Number(qf.minAdx)));
    }
  }

  const evaluated = conditions.filter((c) => c.status === 'PASS' || c.status === 'FAIL');
  const failed = conditions.filter((c) => c.status === 'FAIL');
  const unknown = conditions.filter((c) => c.status === 'UNKNOWN');
  const unsupported = conditions.filter((c) => c.status === 'UNSUPPORTED');
  const passable = conditions.filter((c) => c.status !== 'UNSUPPORTED');
  const coveragePct = passable.length ? Math.round((evaluated.length / passable.length) * 100) : 0;

  let eligible = 'no_conditions';
  if (conditions.length) {
    if (failed.length > 0) eligible = 'mismatch';
    else if (unknown.length > 0) eligible = 'unverifiable';
    else if (unsupported.length > 0 && evaluated.length === 0) eligible = 'unverifiable';
    else eligible = 'match';
  }
  return {
    eligible,
    matched: eligible === 'match' && unsupported.length === 0,
    passedCount: evaluated.filter((c) => c.status === 'PASS').length,
    failedCount: failed.length,
    unknownCount: unknown.length,
    unsupportedCount: unsupported.length,
    coveragePct,
    failed: failed.map((c) => c.key),
    unknown: unknown.map((c) => c.key),
    conditions,
  };
}
