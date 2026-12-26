/* Save-time strategy comparison. This module does not change or merge saved items. */
(function (root, factory) {
  var inputs = root.YTStrategyInputs || (typeof module === 'object' && module.exports ? require('./strategy-inputs.js') : null);
  var api = factory(inputs);
  root.YTStrategyDuplicates = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis === 'object' ? globalThis : this, function (inputs) {
  'use strict';

  var fields = {
    market: { label: '시장', hint: /시장|코스피|코스닥|국내|미국|nasdaq|nyse|kospi|kosdaq/i },
    timeframe: { label: '매매 기간', hint: /주기|타임프레임|기간|일봉|분봉|단타|스윙|장기|timeframe|intraday|swing/i },
    maRule: { label: '이평 조건', hint: /이평|이동평균|ma\s*\d|골든크로스|정배열|눌림목|20일선|5일선|moving\s*average/i },
    rsiMin: { label: 'RSI 최소', hint: /rsi|상대강도/i },
    rsiMax: { label: 'RSI 최대', hint: /rsi|상대강도/i },
    volumeRatio: { label: '거래량', hint: /거래량|거래대금|volume/i },
    buyBandPct: { label: '매수 밴드', hint: /매수\s*밴드|진입\s*밴드|매수\s*범위|buy\s*band/i },
    stopLossPct: { label: '손절', hint: /손절|손실제한|스탑로스|stop.?loss|stop.?out/i },
    sellTargetPct: { label: '1차 매도', hint: /1차\s*(?:매도|익절|목표)|첫\s*매도|partial|tp\s*1|take.?profit.?1/i },
    takeProfitPct: { label: '최종 익절', hint: /최종\s*(?:익절|목표)|2차\s*(?:매도|익절)|익절|take.?profit|tp\s*2/i },
    entryConditions: { label: '진입 조건', hint: /진입|매수\s*조건|entry|trigger/i },
    exitConditions: { label: '청산 조건', hint: /청산|매도\s*조건|exit/i },
    quantFilters: { label: '정량 필터', hint: /정량|퀀트|필터|quant/i }
  };
  var keys = Object.keys(fields);
  var numericKeys = ['volumeRatio', 'buyBandPct', 'stopLossPct', 'sellTargetPct', 'takeProfitPct'];
  var compareKeys = ['market', 'timeframe', 'maRule', 'rsi', 'volumeRatio', 'buyBandPct', 'stopLossPct', 'sellTargetPct', 'takeProfitPct', 'entryConditions', 'exitConditions', 'quantFilters'];
  var unknown = /미확인|확인\s*(?:되지|불가|못|안)|불명|알\s*수\s*없|명시(?:되지|되어\s*있지)|언급(?:되지|이\s*없)|없음|정보\s*부족|원문\s*없|추정|기본값|기본\s*수치|가정|추측|fallback|unknown|unverified|not\s*(?:specified|provided|available)|default|assum/i;
  var confirmed = /확정|원문에\s*(?:직접|명시)|명시된|직접\s*언급|confirmed|explicit/i;
  var generalUnknown = /자막.*(?:미확보|없|확보하지)|제목.*(?:정보만|만으로)|최소\s*입력만|원문.*(?:없|미확보|부족)|근거.*(?:없|부족)|수치.*(?:추정|기본값)/i;
  var allMarkets = /전체\s*시장|전\s*시장|모든\s*시장|국내외|국내.*미국|한국.*미국|코스피.*코스닥.*미국|all\s*markets|both.*(?:korea|us)/i;
  var marketLabels = { ALL: '전체', KR: '국내', KOSPI: '코스피', KOSDAQ: '코스닥', US: '미국' };
  var maLabels = { PRICE_NEAR_MA20: '20일선 눌림목', MA5_ABOVE_MA20: '5일선 > 20일선 정배열', GOLDEN_CROSS: '단기 골든크로스' };
  var timeframeLabels = { swing: '일봉 스윙', intraday: '분봉 단타', long: '중장기' };
  var common = { volumeRatio: [1.2, 1.3, 1.5, 2], buyBandPct: [1.5, 2], stopLossPct: [3, 4, 4.5, 5], sellTargetPct: [8, 8.5, 10], takeProfitPct: [15, 16, 20] };
  var terms = [
    ['20일선', /20\s*일선|ma\s*20|20\s*day/i], ['5일선', /5\s*일선|ma\s*5|5\s*day/i], ['60일선', /60\s*일선|ma\s*60|60\s*day/i], ['200일선', /200\s*일선|ma\s*200|200\s*day/i],
    ['RSI', /rsi|상대강도/i], ['VWAP', /vwap/i], ['MACD', /macd/i], ['볼린저', /볼린저|bollinger/i], ['거래량', /거래량|volume/i], ['돌파', /돌파|breakout/i], ['눌림목', /눌림목|눌림|pullback/i], ['지지', /지지|support/i], ['저항', /저항|resistance/i], ['골든크로스', /골든크로스|golden\s*cross/i], ['데드크로스', /데드크로스|death\s*cross/i], ['갭', /갭|gap/i], ['캔들', /캔들|candle/i], ['분할매수', /분할\s*매수|split\s*buy/i], ['추세선', /추세선|trend\s*line/i], ['박스권', /박스권|횡보|range/i], ['과매도', /과매도|oversold/i], ['과매수', /과매수|overbought/i]
  ];

  function text(value) { return typeof value === 'string' ? value.trim() : ''; }
  function number(value) { if (value === null || value === undefined || value === '') return null; var n = Number(value); return Number.isFinite(n) ? n : null; }
  function norm(value) { return text(value).normalize('NFKC').toLowerCase().replace(/\([^)]*(?:추정|미확인|기본값)[^)]*\)/g, '').replace(/[^\p{L}\p{N}]/gu, ''); }
  function asItem(value) { return value && typeof value === 'object' && value.strategy && typeof value.strategy === 'object' ? value : { strategy: value || {} }; }
  function market(value) { var v = text(value).toUpperCase(); return Object.prototype.hasOwnProperty.call(marketLabels, v) ? v : ''; }
  function ma(value) {
    var v = text(value).toUpperCase();
    if (Object.prototype.hasOwnProperty.call(maLabels, v)) return v;
    if (/PULLBACK|NEAR|눌림/.test(v)) return 'PRICE_NEAR_MA20';
    if (/BREAKOUT|ABOVE|정배열|돌파/.test(v)) return 'MA5_ABOVE_MA20';
    if (/GOLDEN|골든|CROSS/.test(v)) return 'GOLDEN_CROSS';
    return '';
  }
  function timeframe(value) {
    var v = text(value).toLowerCase();
    if (!v || unknown.test(v)) return '';
    if (/분봉|단타|intraday|day.?trad|scalp/.test(v)) return 'intraday';
    if (/중장기|장기|long.?term/.test(v)) return 'long';
    if (/스윙|일봉|daily|swing/.test(v)) return 'swing';
    return norm(v);
  }
  function notesText(notes) {
    if (!Array.isArray(notes)) return [];
    return notes.map(function (note) { return typeof note === 'string' ? note : (note && (note.text || note.message || note.label || '')); }).filter(Boolean);
  }
  function normalizeEvidence(value) {
    var out = {};
    if (!value || typeof value !== 'object') return out;
    keys.forEach(function (key) { if (typeof value[key] === 'boolean') out[key] = value[key]; });
    return out;
  }
  function ruleList(value) {
    if (!Array.isArray(value)) return [];
    return value.map(function (rule) { return text(rule); }).filter(function (rule) { return rule && !unknown.test(rule); });
  }
  function quant(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
    var active = Object.keys(value).sort().filter(function (key) { var v = value[key]; return v !== false && v !== null && v !== undefined && v !== '' && v !== 0; });
    if (!active.length) return '';
    return JSON.stringify(active.map(function (key) { return [key, value[key]]; }));
  }
  function fieldValue(st, key) {
    if (key === 'market') return market(st.market);
    if (key === 'timeframe') return timeframe(st.timeframe);
    if (key === 'maRule') return ma(st.maRule) || ma(st.maRuleAlias);
    if (key === 'rsi') { var min = number(st.rsiMin), max = number(st.rsiMax); return min !== null && max !== null ? min + '~' + max : ''; }
    if (key === 'rsiMin' || key === 'rsiMax' || numericKeys.indexOf(key) >= 0) return number(st[key]);
    if (key === 'entryConditions' || key === 'exitConditions') return ruleList(st[key]);
    if (key === 'quantFilters') return quant(st.quantFilters);
    return st[key];
  }
  function fieldKnown(item, key) {
    var st = item.strategy || {};
    var evidence = st.conditionEvidence && typeof st.conditionEvidence === 'object' ? st.conditionEvidence : null;
    if (key === 'rsi') return fieldKnown(item, 'rsiMin') && fieldKnown(item, 'rsiMax');
    var value = fieldValue(st, key);
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return false;
    if (evidence && typeof evidence[key] === 'boolean') return evidence[key];
    if (key === 'market' && value === 'ALL') return false;
    var notes = notesText(item.analysis_status && item.analysis_status.notes);
    var missing = Array.isArray(st.missingInfo) ? st.missingInfo : [];
    var hint = fields[key] && fields[key].hint;
    if (hint && missing.concat(notes).some(function (line) { return hint.test(String(line)) && unknown.test(String(line)); })) return false;
    if (key === 'timeframe' && unknown.test(text(st.timeframe))) return false;
    return true;
  }

  function evidenceFromStrategy(strategy, notes, sourceText) {
    var st = strategy && typeof strategy === 'object' ? strategy : {};
    var rawNotes = notesText(notes).concat(notesText(st.notes));
    var missing = Array.isArray(st.missingInfo) ? st.missingInfo.map(String) : [];
    var general = rawNotes.some(function (line) { return generalUnknown.test(line) && !keys.some(function (key) { return fields[key].hint.test(line); }); });
    var evidence = {};
    keys.forEach(function (key) {
      var value = fieldValue(st, key);
      var present = value !== null && value !== undefined && value !== '' && (!Array.isArray(value) || value.length > 0);
      var hint = fields[key].hint;
      var related = rawNotes.filter(function (line) { return hint.test(line); });
      var missingField = missing.some(function (line) { return hint.test(line) && unknown.test(line); });
      var uncertainField = related.some(function (line) { return unknown.test(line) && !confirmed.test(line); });
      var confirmedField = related.some(function (line) { return confirmed.test(line); });
      if (key === 'market' && value === 'ALL' && !allMarkets.test(String(sourceText || ''))) present = false;
      if (key === 'timeframe' && unknown.test(text(st.timeframe))) present = false;
      evidence[key] = Boolean(present && !missingField && !uncertainField && (!general || confirmedField));
    });
    return evidence;
  }

  function sourceKey(item) {
    var st = item.strategy || {}, video = item.video || {};
    var id = text(video.videoId);
    if (inputs && typeof inputs.parseYouTubeId === 'function') {
      if (id && inputs.parseYouTubeId(id)) return 'yt:' + inputs.parseYouTubeId(id);
      var fromUrl = inputs.parseYouTubeId(st.sourceUrl) || inputs.parseYouTubeId(item.sourceUrl) || inputs.parseYouTubeId(video.inputUrl) || inputs.parseYouTubeId(video.url);
      if (fromUrl) return 'yt:' + fromUrl;
    } else if (/^[A-Za-z0-9_-]{6,20}$/.test(id)) return 'yt:' + id;
    var raw = text(st.sourceUrl) || text(item.sourceUrl) || text(video.inputUrl) || text(video.url);
    if (!raw) return '';
    try { var url = new URL(raw); if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''; url.hash = ''; return url.href.replace(/\/$/, ''); } catch (e) { return ''; }
  }

  function ruleTokens(rules) {
    var found = new Set();
    rules.forEach(function (rule) { terms.forEach(function (term) { if (term[1].test(rule)) found.add(term[0]); }); });
    return found;
  }
  function ruleOverlap(a, b) {
    var left = a.map(norm).filter(Boolean), right = b.map(norm).filter(Boolean);
    if (left.some(function (rule) { return right.indexOf(rule) >= 0; })) return 3;
    var l = ruleTokens(a), r = ruleTokens(b), count = 0;
    l.forEach(function (term) { if (r.has(term)) count++; });
    return count;
  }
  function equal(key, a, b) {
    if (key === 'entryConditions' || key === 'exitConditions') return ruleOverlap(a, b) >= 2;
    return a === b;
  }
  function display(key, value) {
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return '미확인';
    if (key === 'market') return marketLabels[value] || value;
    if (key === 'maRule') return maLabels[value] || value;
    if (key === 'timeframe') return timeframeLabels[value] || value;
    if (key === 'rsi') return value;
    if (key === 'volumeRatio') return value + '배';
    if (key === 'buyBandPct') return '±' + value + '%';
    if (key === 'stopLossPct') return '-' + value + '%';
    if (key === 'sellTargetPct' || key === 'takeProfitPct') return '+' + value + '%';
    if (key === 'entryConditions' || key === 'exitConditions') return value.join(' · ');
    if (key === 'quantFilters') return '사용';
    return String(value);
  }
  function label(key) { return key === 'rsi' ? 'RSI' : fields[key].label; }
  function differences(a, b, sameSource) {
    var result = [];
    compareKeys.forEach(function (key) {
      var av = fieldValue(a.strategy, key), bv = fieldValue(b.strategy, key);
      var ak = fieldKnown(a, key), bk = fieldKnown(b, key);
      if (ak && bk && !equal(key, av, bv)) {
        if (key === 'entryConditions' || key === 'exitConditions' || key === 'quantFilters') result.push({ key: key, label: label(key), current: '설정이 다름', existing: '설정이 다름' });
        else result.push({ key: key, label: label(key), current: display(key, av), existing: display(key, bv) });
      } else if (sameSource && (ak || bk) && !equal(key, av, bv) && (numericKeys.indexOf(key) >= 0 || key === 'rsi' || key === 'quantFilters') && av !== '' && bv !== '') {
        result.push({ key: key, label: label(key), current: display(key, av) + (ak ? '' : ' (확인 필요)'), existing: display(key, bv) + (bk ? '' : ' (확인 필요)') });
      } else if (sameSource && key === 'quantFilters' && (ak || bk) && !equal(key, av, bv)) {
        result.push({ key: key, label: label(key), current: av ? '사용' : '미사용', existing: bv ? '사용' : '미사용' });
      }
    });
    return result;
  }
  function distinctive(key, value) {
    if (key === 'rsi') return ['30~70', '30~65', '35~65', '40~60', '40~62', '40~65'].indexOf(value) < 0;
    return common[key] && common[key].indexOf(value) < 0;
  }

  function compare(candidate, saved) {
    var a = asItem(candidate), b = asItem(saved);
    if (!a.strategy || !b.strategy || (a.id && b.id && a.id === b.id)) return null;
    var sourceA = sourceKey(a), sourceB = sourceKey(b), sameSource = Boolean(sourceA && sourceA === sourceB);
    var diffs = differences(a, b, sameSource);
    var knownPairs = 0, numericEqual = 0, distinct = 0, maEqual = false;
    ['maRule', 'rsi'].concat(numericKeys).forEach(function (key) {
      if (!fieldKnown(a, key) || !fieldKnown(b, key)) return;
      knownPairs++;
      if (!equal(key, fieldValue(a.strategy, key), fieldValue(b.strategy, key))) return;
      if (key === 'maRule') maEqual = true;
      else { numericEqual++; if (distinctive(key, fieldValue(a.strategy, key))) distinct++; }
    });
    var entryOverlap = fieldKnown(a, 'entryConditions') && fieldKnown(b, 'entryConditions') ? ruleOverlap(fieldValue(a.strategy, 'entryConditions'), fieldValue(b.strategy, 'entryConditions')) : 0;
    var score = knownPairs + numericEqual * 2 + distinct * 2 + entryOverlap * 3;
    if (sameSource) {
      var exact = !diffs.length && (knownPairs >= 2 || entryOverlap >= 2);
      return { item: b, kind: exact ? 'duplicate' : 'similar', reason: exact ? '같은 출처 · 주요 조건 일치' : (diffs.length ? '같은 출처 · 조건 차이 확인' : '같은 출처 · 비교 가능한 조건 부족'), differences: diffs, score: score + 100 };
    }
    var marketConflict = fieldKnown(a, 'market') && fieldKnown(b, 'market') && fieldValue(a.strategy, 'market') !== fieldValue(b.strategy, 'market');
    var timeConflict = fieldKnown(a, 'timeframe') && fieldKnown(b, 'timeframe') && fieldValue(a.strategy, 'timeframe') !== fieldValue(b.strategy, 'timeframe');
    if (marketConflict || timeConflict) return null;
    var numericConflicts = diffs.filter(function (d) { return d.key === 'rsi' || numericKeys.indexOf(d.key) >= 0; }).length;
    var strongRules = entryOverlap >= 2 && (maEqual || numericEqual >= 2);
    var strongNumbers = maEqual && numericEqual >= 3 && distinct >= 1 && numericConflicts <= 2;
    var strongDistinct = numericEqual >= 4 && distinct >= 2 && numericConflicts <= 1;
    if (!strongRules && !strongNumbers && !strongDistinct) return null;
    var sourceLabel = sourceA && sourceB ? '다른 출처' : '출처 정보 일부 없음';
    return { item: b, kind: 'similar', reason: sourceLabel + (diffs.length ? ' · 주요 조건 유사' : ' · 주요 조건 일치'), differences: diffs, score: score };
  }

  function findDuplicates(candidate, items) {
    if (!Array.isArray(items)) return [];
    return items.map(function (item) { return item && item.strategy ? compare(candidate, item) : null; }).filter(Boolean).sort(function (a, b) {
      if (a.kind !== b.kind) return a.kind === 'duplicate' ? -1 : 1;
      return b.score - a.score;
    });
  }

  /** [v22.1] 자동 저장된 자기 사본은 저장 시 중복 경고 대상에서 제외한다(편집 후 자기 복사본과의 차이 표시 방지). */
  function excludeAutoSaved(items, autoSavedId) {
    if (!Array.isArray(items)) return [];
    if (!autoSavedId) return items.slice();
    return items.filter(function (item) { return !(item && item.id && String(item.id) === String(autoSavedId)); });
  }

  return { evidenceFromStrategy: evidenceFromStrategy, normalizeEvidence: normalizeEvidence, findDuplicates: findDuplicates, excludeAutoSaved: excludeAutoSaved, sourceKey: sourceKey, fieldLabel: label };
});
