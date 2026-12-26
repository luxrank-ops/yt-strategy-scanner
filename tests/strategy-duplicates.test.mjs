import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/strategy-inputs.js';
import duplicates from '../js/strategy-duplicates.js';

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const base = { market: 'KR', timeframe: '일봉 스윙', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.8, buyBandPct: 1.5, stopLossPct: 4, sellTargetPct: 8.5, takeProfitPct: 16, entryConditions: ['20일선 지지와 거래량 증가를 확인한다.'] };
function item(id, strategy = {}, source = '', name = '') { return { id, name: name || id, strategy: { ...base, ...strategy }, video: source ? { url: source } : null }; }
function find(candidate, saved) { return duplicates.findDuplicates(candidate, saved); }

function unknownDefaults() {
  return duplicates.evidenceFromStrategy({}, []);
}

test('same video and rules are a duplicate regardless of URL format, name, memo or category', () => {
  const saved = { ...item('old', {}, `https://www.youtube.com/watch?v=${A}`, '기존 이름'), memo: '기존 메모', category: '기타' };
  const candidate = { ...item('new', { name: '새 이름' }, `https://youtu.be/${A}?si=share`, '새 이름'), memo: '다른 메모', category: '단타' };
  const result = find(candidate, [saved]);
  assert.equal(result.length, 1);
  assert.equal(result[0].kind, 'duplicate');
  assert.equal(result[0].item, saved);
  assert.deepEqual(result[0].differences, []);
  assert.match(result[0].reason, /같은 출처/);
});

test('same source with changed conditions is similar and explains differences', () => {
  const saved = item('old', {}, `https://youtu.be/${A}`);
  const candidate = item('new', { stopLossPct: 7, rsiMax: 65 }, `https://www.youtube.com/shorts/${A}`);
  const result = find(candidate, [saved]);
  assert.equal(result[0].kind, 'similar');
  assert.deepEqual(result[0].differences.map((d) => d.key), ['rsi', 'stopLossPct']);
  assert.deepEqual(result[0].differences.find((d) => d.key === 'stopLossPct'), { key: 'stopLossPct', label: '손절', current: '-7%', existing: '-4%' });
});

test('different sources with meaningful rules or distinctive conditions are similar, not exact', () => {
  const saved = item('old', {}, `https://youtu.be/${A}`);
  const candidate = item('new', { stopLossPct: 7, entryConditions: ['20일선 지지와 거래량 증가를 확인합니다.'] }, `https://youtu.be/${B}`);
  const result = find(candidate, [saved]);
  assert.equal(result[0].kind, 'similar');
  assert.match(result[0].reason, /다른 출처/);
  assert.equal(result[0].differences.find((d) => d.key === 'stopLossPct').existing, '-4%');
});

test('names, generic defaults and unrelated source content alone do not create a match', () => {
  const defaults = { market: 'ALL', timeframe: '', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.3, buyBandPct: 1.5, stopLossPct: 4.5, sellTargetPct: 8.5, takeProfitPct: 16, entryConditions: [], conditionEvidence: unknownDefaults() };
  const saved = item('old', defaults, `https://youtu.be/${A}`, '같은 이름');
  const candidate = item('new', defaults, `https://youtu.be/${B}`, '같은 이름');
  assert.deepEqual(find(candidate, [saved]), []);
  const noSource = item('manual', { ...defaults, conditionEvidence: undefined }, '', '같은 이름');
  assert.deepEqual(find(item('another', { ...defaults, conditionEvidence: undefined }, '', '같은 이름'), [noSource]), []);
});

test('explicit market and timeframe conflicts are not cross-source matches', () => {
  const saved = item('old', {}, `https://youtu.be/${A}`);
  assert.deepEqual(find(item('new', { market: 'US' }, `https://youtu.be/${B}`), [saved]), []);
  assert.deepEqual(find(item('new', { timeframe: '분봉 단타' }, `https://youtu.be/${B}`), [saved]), []);
});

test('missing or estimated values are not treated as confirmed evidence', () => {
  const evidence = duplicates.evidenceFromStrategy({ market: 'ALL', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, stopLossPct: 5, timeframe: '일봉 스윙 (추정)', missingInfo: ['손절 수치 미확인'] }, [{ level: '추정', text: 'RSI 범위는 추정입니다.' }]);
  assert.equal(evidence.market, false);
  assert.equal(evidence.timeframe, false);
  assert.equal(evidence.rsiMin, false);
  assert.equal(evidence.stopLossPct, false);
  assert.equal(evidence.maRule, true);
  const explicitAll = duplicates.evidenceFromStrategy({ market: 'ALL' }, [], '국내와 미국 전체 시장에 적용합니다.');
  assert.equal(explicitAll.market, true);
  assert.deepEqual(duplicates.normalizeEvidence({ rsiMin: true, stopLossPct: false, extra: true }), { rsiMin: true, stopLossPct: false });
});

test('same source with no comparable rules is similar rather than exact', () => {
  const saved = item('old', { conditionEvidence: unknownDefaults() }, `https://youtu.be/${A}`);
  const candidate = item('new', { conditionEvidence: unknownDefaults() }, `https://youtu.be/${A}`);
  const result = find(candidate, [saved]);
  assert.equal(result[0].kind, 'similar');
  assert.match(result[0].reason, /비교 가능한 조건 부족/);
});

test('numeric strings normalize, and exact matches sort ahead of similar ones', () => {
  const exact = item('exact', {}, `https://youtu.be/${A}`);
  const similar = item('similar', { stopLossPct: 7 }, `https://youtu.be/${A}`);
  const candidate = item('new', { rsiMin: '40', volumeRatio: '1.8' }, `https://youtu.be/${A}`);
  const results = find(candidate, [similar, exact]);
  assert.deepEqual(results.map((m) => [m.item.id, m.kind]), [['exact', 'duplicate'], ['similar', 'similar']]);
  assert.equal(find(exact, [exact]).length, 0);
});

test('source aliases and non-YouTube source URLs are handled without mutating items', () => {
  const saved = item('old', {}, 'https://example.com/strategy#part');
  const candidate = item('new', {}, 'https://example.com/strategy#other');
  const before = JSON.stringify([saved, candidate]);
  assert.equal(duplicates.sourceKey(saved), 'https://example.com/strategy');
  assert.equal(find(candidate, [saved])[0].kind, 'duplicate');
  assert.equal(JSON.stringify([saved, candidate]), before);
  assert.equal(duplicates.sourceKey({ strategy: {}, video: { videoId: A } }), 'yt:' + A);
});

test('excludeAutoSaved: 방금 자동 저장한 자기 사본은 중복 후보에서 제외한다', () => {
  const saved = [item('auto-1', {}, `https://youtu.be/${A}`, '자동 저장본'), item('user-1', { stopLossPct: 5 }, `https://youtu.be/${B}`, '사용자 저장')];
  const pool = duplicates.excludeAutoSaved(saved, 'auto-1');
  assert.equal(pool.length, 1);
  assert.equal(pool[0].id, 'user-1');
  assert.equal(duplicates.excludeAutoSaved(saved, null).length, 2);
  assert.equal(duplicates.excludeAutoSaved(null, 'auto-1').length, 0);
});
