/* [v22.19] Shared, dependency-free save-time guards for the PWA (and Node tests).
 *  · determineAutoCategory — 원문 키워드 기반 자동 카테고리(LLM 기본값 rsiMin/rsiMax·maRule 로 RSI/과매도 오분류 방지)
 *  · notesText / safeMemoText — 객체 메모가 '[object Object]' 로 저장되던 결함 방어
 *  · classifyOosGate / applyLocalQuarantine — 저장 전 OOS 백테스트 게이트 클라이언트 미러(서버 intake-gate.evaluateOosGate 와 같은 기준)
 */
(function (root, factory) {
  var api = factory();
  root.YTStrategyCategory = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  var CAT_DAY = '⚡ 단타 매매법';
  var CAT_SWING = '눌림목/스윙';
  var CAT_RSI = 'RSI/과매도';
  var CAT_TREND = '추세/이평선';
  var CAT_ETC = '기타';

  var OOS_HOLD_BADGE = '[HOLD·관찰]';
  var OOS_HOLD_CATEGORY = 'HOLD·관찰';
  var OOS_THRESHOLDS = { minOosTrades: 8, minEntryDays: 10, minOosPf: 1.15, minPf2x: 1.0, isRatio: 0.7 };
  var OOS_REASON_LABELS = {
    OOS_MISSING: 'OOS 백테스트 결과 없음',
    OOS_TIMEOUT: 'OOS 백테스트 타임아웃',
    OOS_FAILED: 'OOS 백테스트 실행 실패',
    OOS_SAMPLE_TOO_SMALL: 'OOS 표본 부족',
    OOS_PF_BELOW_1: 'OOS PF 1.0 미만(명백한 실패)',
    OOS_PF2X_NOT_ABOVE_1: '2배 비용 PF 1.0 이하(명백한 실패)',
    OOS_PF_BELOW_MIN: 'OOS PF 1.15 미만'
  };

  /** 메모 값(문자열·객체·배열)을 안전하게 문자열로. 객체는 text/message/label/memo 만 꺼낸다. */
  function safeMemoText(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return value.map(safeMemoText).filter(Boolean).join(' ');
    if (typeof value === 'object') {
      var pick = value.text !== undefined ? value.text
        : (value.message !== undefined ? value.message
          : (value.label !== undefined ? value.label : (typeof value.memo === 'string' ? value.memo : '')));
      return safeMemoText(pick);
    }
    return '';
  }

  /** 추출 작업 메모(객체 배열 {id,title,text,method} / 문자열 배열) → 평문 텍스트. */
  function notesText(notes) {
    if (!Array.isArray(notes)) return safeMemoText(notes);
    return notes.map(safeMemoText).filter(Boolean).join(' ');
  }

  /**
   * 자동 저장 카테고리 — 원문(이름·요약·핵심 로직·영상 제목·메모)의 명시적 키워드만 근거로 삼는다.
   * v22.19: (strategy.rsiMin > 0 || strategy.rsiMax < 100) 같은 LLM 기본 파라미터와 기본 maRule 로
   *         모든 전략이 'RSI/과매도' 또는 '추세/이평선'으로 빨려가던 버그를 제거했다.
   */
  function determineAutoCategory(strategy, videoTitle, notes) {
    var st = strategy && typeof strategy === 'object' ? strategy : {};
    var nameText = String(st.name || '').toLowerCase();
    var timeframe = String(st.timeframe || '').toLowerCase();
    var listText = function (v) {
      if (Array.isArray(v)) return v.map(function (x) { return typeof x === 'string' ? x : safeMemoText(x); }).join(' ');
      return safeMemoText(v);
    };
    var bodyText = [
      st.summary,
      st.coreLogic,
      listText(st.entryConditions),
      listText(st.exitConditions),
      listText(st.keyIndicators),
      videoTitle,
      notesText(notes)
    ].filter(Boolean).join(' ').toLowerCase();

    // 0) 단타
    if (st.isDayTrading || timeframe === 'day' || timeframe === 'scalping' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') return CAT_DAY;
    if (/단타|스캘핑|데이트레이딩|초단타|당일\s*청산|시초가|분봉|3분|5분|15분/i.test(bodyText + ' ' + timeframe)) return CAT_DAY;

    // 1) 전략 이름에 직접 적힌 분류를 최우선으로 존중
    if (/rsi|과매도|과매수|다이버전스/i.test(nameText)) return CAT_RSI;
    if (/눌림목|스윙|되돌림|pullback/i.test(nameText)) return CAT_SWING;
    if (/돌파|박스|breakout|추세|이평선|이동평균|골든크로스|정배열/i.test(nameText)) return CAT_TREND;

    // 2) 요약·핵심 로직·규칙·영상 제목·메모의 명시적 키워드
    if (/rsi|과매도|과매수|다이버전스/i.test(bodyText)) return CAT_RSI;
    if (/눌림목|스윙|되돌림|pullback|지지/i.test(bodyText)) return CAT_SWING;
    if (/돌파|박스|breakout|추세|이평선|이동평균|골든크로스|정배열/i.test(bodyText)) return CAT_TREND;

    // 3) 키워드가 없으면 timeframe 폴백(예: '일봉 스윙' → 눌림목/스윙)
    if (/스윙/.test(timeframe)) return CAT_SWING;
    return CAT_ETC;
  }

  function oosGateMessage(verdict, reasonCodes, metrics) {
    var labels = (reasonCodes || []).map(function (c) { return OOS_REASON_LABELS[c] || c; }).join(' · ');
    var metricsText = metrics && metrics.trades !== null
      ? ('거래 ' + metrics.trades + '건 · 진입일 ' + (metrics.entryDays === null ? 0 : metrics.entryDays) + '일 · 승률 ' + (metrics.winRate === null ? '-' : metrics.winRate) + '% · PF ' + (metrics.pf === null ? '-' : metrics.pf) + ' · 2배 비용 PF ' + (metrics.pf2x === null ? '-' : metrics.pf2x))
      : '';
    if (verdict === 'ADOPT') return '✅ OOS 검증 통과(ADOPT) — ' + metricsText;
    if (verdict === 'FAIL') return '🔴 OOS 검증 실패(FAIL) — ' + labels + '. ' + (metricsText ? metricsText + '. ' : '') + '[HOLD·관찰]로 격리 저장되어 자동매매·실주문이 차단됩니다.';
    return '🟡 OOS 검증 보류(HOLD·관찰) — ' + labels + '. [HOLD·관찰]로 격리 저장되어 자동매매·실주문이 차단됩니다.';
  }

  /** 서버 intake-gate.evaluateOosGate 와 같은 기준으로 oosBacktest 응답을 판정한다. */
  function classifyOosGate(oosBacktest) {
    var t = OOS_THRESHOLDS;
    var raw = (oosBacktest && typeof oosBacktest === 'object' && !Array.isArray(oosBacktest)) ? oosBacktest : null;
    var reasons = [];
    var timedOut = false;
    var failed = false;
    var num = function (v) {
      if (v === null || v === undefined || v === '') return null;
      var n = Number(v);
      return isFinite(n) ? n : null;
    };
    var metrics = { trades: null, entryDays: null, winRate: null, pf: null, pf2x: null, expectancyR: null, mdd: null, foldsPositive: null };
    if (raw) {
      timedOut = raw.timedOut === true || raw.timeout === true || raw.status === 'timeout' || raw.error === 'timeout';
      failed = raw.ok === false || (typeof raw.error === 'string' && raw.error.trim() !== '') || raw.failed === true;
      var m = (raw.metrics && typeof raw.metrics === 'object') ? raw.metrics : {};
      var pick = function (a, b, c) {
        if (a !== undefined) return a;
        if (b !== undefined) return b;
        return c;
      };
      metrics.trades = num(pick(raw.trades, m.totalTrades, undefined));
      metrics.entryDays = num(pick(raw.entryDays, m.entryDays, undefined));
      metrics.winRate = num(pick(raw.winRate, pick(raw.winRatePct, m.winRatePct, undefined), undefined));
      metrics.pf = num(pick(raw.pf, pick(raw.profitFactor, m.profitFactor, undefined), undefined));
      metrics.pf2x = num(pick(raw.pf2x, m.pf2x, undefined));
      metrics.expectancyR = num(pick(raw.expectancyR, m.expectancyR, undefined));
      metrics.mdd = num(pick(raw.mdd, m.maxDrawdownPct, undefined));
      metrics.foldsPositive = num(pick(raw.foldsPositive, m.foldsPositive, undefined));
    }
    if (!raw) reasons.push('OOS_MISSING');
    else if (timedOut) reasons.push('OOS_TIMEOUT');
    else if (failed) reasons.push('OOS_FAILED');
    else if (metrics.trades === null || metrics.pf === null || metrics.pf2x === null) reasons.push('OOS_FAILED');
    else if (metrics.trades < t.minOosTrades || (metrics.entryDays === null ? 0 : metrics.entryDays) < t.minEntryDays) reasons.push('OOS_SAMPLE_TOO_SMALL');
    else {
      if (metrics.pf < 1.0) reasons.push('OOS_PF_BELOW_1');
      if (metrics.pf2x <= t.minPf2x) reasons.push('OOS_PF2X_NOT_ABOVE_1');
      if (!reasons.length && metrics.pf < t.minOosPf) reasons.push('OOS_PF_BELOW_MIN');
    }
    var clearlyFailed = reasons.indexOf('OOS_PF_BELOW_1') >= 0 || reasons.indexOf('OOS_PF2X_NOT_ABOVE_1') >= 0;
    var verdict = clearlyFailed ? 'FAIL' : (reasons.length ? 'HOLD' : 'ADOPT');
    return {
      verdict: verdict,
      intakeGateVerdict: verdict,
      quarantine: verdict !== 'ADOPT',
      reasonCodes: reasons,
      metrics: metrics,
      thresholds: OOS_THRESHOLDS,
      message: oosGateMessage(verdict, reasons, metrics)
    };
  }

  /** OOS 게이트 탈락 항목을 로컬에서도 [HOLD·관찰] 관찰 전용으로 격리(서버 applyOosQuarantine 과 동일 규칙). */
  function applyLocalQuarantine(item, gate) {
    if (!item || typeof item !== 'object' || !gate || gate.quarantine !== true) return item;
    var current = String(item.name || (item.strategy && item.strategy.name) || '저장된 매매법').replace(/\s+/g, ' ').trim();
    if (current.indexOf(OOS_HOLD_BADGE) !== 0) item.name = (OOS_HOLD_BADGE + ' ' + current).slice(0, 60);
    item.title = item.name;
    item.category = OOS_HOLD_CATEGORY;
    item.observationOnly = true;
    var reasons = ['oos_gate_' + String(gate.verdict).toLowerCase()].concat(gate.reasonCodes || []);
    item.executionPolicy = {
      observationOnly: true,
      blockReason: 'observation_only_blocked',
      reasons: reasons,
      verdict: gate.verdict,
      message: gate.message,
      needsRevalidation: true
    };
    if (item.strategy && typeof item.strategy === 'object') {
      item.strategy.observationOnly = true;
      item.strategy.executionPolicy = { observationOnly: true, blockReason: 'observation_only_blocked', reasons: reasons.slice() };
    }
    item.oosGate = {
      verdict: gate.verdict,
      quarantine: true,
      reasonCodes: gate.reasonCodes,
      metrics: gate.metrics,
      thresholds: gate.thresholds,
      message: gate.message
    };
    return item;
  }

  return {
    CAT_DAY: CAT_DAY,
    CAT_SWING: CAT_SWING,
    CAT_RSI: CAT_RSI,
    CAT_TREND: CAT_TREND,
    CAT_ETC: CAT_ETC,
    OOS_HOLD_BADGE: OOS_HOLD_BADGE,
    OOS_HOLD_CATEGORY: OOS_HOLD_CATEGORY,
    OOS_THRESHOLDS: OOS_THRESHOLDS,
    OOS_REASON_LABELS: OOS_REASON_LABELS,
    safeMemoText: safeMemoText,
    notesText: notesText,
    determineAutoCategory: determineAutoCategory,
    classifyOosGate: classifyOosGate,
    applyLocalQuarantine: applyLocalQuarantine
  };
});
