// tests/strategy-guard.test.mjs — v22.0 파라미터 가드·손익비·실행적격성·Pass2 예산·중복 그룹/병합 미리보기
// (Arena 상위모델 리뷰 + 101건 품질 재채점 감사 2026-12-26 반영)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import {
  parseOptionalNumber,
  resolveParam,
  valueQuotedInSource,
  assessRiskReward,
  detectCollapsedParams,
  buildEffectiveFilters,
  classifyExecutability,
  computePass2Budget,
  normalizeVideoId,
  sourceKeyOf,
  findDuplicateCandidates,
  groupDuplicateStrategies,
  canonicalScore,
  buildMergePreview,
} from '../workers/yt-strategy-extractor/src/strategy-guard.js';

const auditFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/audit-duplicates-2026-12-26.json', import.meta.url), 'utf8'));
const originalFetch = globalThis.fetch;

function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function kv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return { data, async get(k) { return data.has(k) ? data.get(k) : null; }, async put(k, v) { data.set(k, v); } };
}
function req(path, method = 'GET', body) {
  return new Request('https://worker.test' + path, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
}

test('parseOptionalNumber: 결측(null/빈값/0 이하/비수치)과 실제 숫자를 구분한다', () => {
  assert.equal(parseOptionalNumber(null), null);
  assert.equal(parseOptionalNumber(undefined), null);
  assert.equal(parseOptionalNumber(''), null);
  assert.equal(parseOptionalNumber(0), null);
  assert.equal(parseOptionalNumber(-3), null);
  assert.equal(parseOptionalNumber('abc'), null);
  assert.equal(parseOptionalNumber('3%'), 3);
  assert.equal(parseOptionalNumber(' 1.5 % '), 1.5);
  assert.equal(parseOptionalNumber(5), 5);
});

test('resolveParam: 출처(source/llm/default/clamped)와 클램프를 기록한다', () => {
  const missing = resolveParam(undefined, { min: 1, max: 30, fallback: 1.5 });
  assert.deepEqual({ value: missing.value, origin: missing.origin, clamped: missing.clamped }, { value: 1.5, origin: 'default', clamped: false });
  const zero = resolveParam(0, { min: 1, max: 30, fallback: 5 });
  assert.equal(zero.value, 5); assert.equal(zero.origin, 'default');
  const quoted = resolveParam(1, { min: 1, max: 30, fallback: 5, quoted: true });
  assert.equal(quoted.value, 1); assert.equal(quoted.origin, 'source');
  const unquoted = resolveParam(1, { min: 1, max: 30, fallback: 5, quoted: false });
  assert.equal(unquoted.value, 1); assert.equal(unquoted.origin, 'llm');
  const clamped = resolveParam(50, { min: 1, max: 30, fallback: 5 });
  assert.equal(clamped.value, 30); assert.equal(clamped.origin, 'clamped'); assert.equal(clamped.clamped, true);
  assert.equal(resolveParam('3%', { min: 1, max: 30, fallback: 5 }).value, 3);
});

test('valueQuotedInSource: 원문에 키워드와 함께 있는 수치만 인용으로 인정한다', () => {
  assert.equal(valueQuotedInSource('손절 -4%, 1차 익절 +8%', 'stopLossPct', 4), true);
  assert.equal(valueQuotedInSource('손절 -4%, 1차 익절 +8%', 'sellTargetPct', 8), true);
  assert.equal(valueQuotedInSource('거래량이 1.8배 터질 때 매수', 'volumeRatio', 1.8), true);
  assert.equal(valueQuotedInSource('손절 -4%', 'stopLossPct', 5), false);
  assert.equal(valueQuotedInSource('', 'stopLossPct', 4), false);
  // [v22.0 경계 검사] 부분 일치·다른 절의 숫자를 인용으로 오인하지 않는다
  assert.equal(valueQuotedInSource('손절 10%', 'stopLossPct', 1), false);
  assert.equal(valueQuotedInSource('손절 50%', 'stopLossPct', 5), false);
  assert.equal(valueQuotedInSource('15% 손절', 'stopLossPct', 5), false);
  assert.equal(valueQuotedInSource('손절 -4%, 1차 익절 +8%', 'sellTargetPct', 4), false);
});

test('assessRiskReward: 비용 0.35% 반영 손익분기 승률과 경고 레벨', () => {
  const equal = assessRiskReward({ stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2 });
  assert.equal(equal.rr1, 1);
  assert.equal(equal.breakevenWinRatePct, 67.5);
  assert.equal(equal.level, 'high');
  assert.ok(equal.warnings.includes('RR_EQUAL_1TO1'));
  assert.ok(equal.warnings.includes('RR_EQUAL_UNVERIFIED'));

  const day = assessRiskReward({ stopLossPct: 1.5, sellTargetPct: 2.0, takeProfitPct: 3.5, isDayTrading: true });
  assert.equal(day.breakevenWinRatePct, 52.9);
  assert.equal(day.level, 'ok');

  assert.equal(assessRiskReward({ stopLossPct: 5, sellTargetPct: 10, takeProfitPct: 20 }).breakevenWinRatePct, 35.7);
  const swingEqual = assessRiskReward({ stopLossPct: 5, sellTargetPct: 5, takeProfitPct: 10 });
  assert.equal(swingEqual.level, 'warn');
  assert.equal(swingEqual.breakevenWinRatePct, 53.5);

  const unknown = assessRiskReward({ stopLossPct: 0, sellTargetPct: null });
  assert.equal(unknown.level, 'unknown'); assert.equal(unknown.rr1, null);
  assert.equal(unknown.breakevenWinRatePct, null);

  // 원문 근거(source)가 있는 1:1은 미확인 경고가 붙지 않는다
  const sourced = assessRiskReward({ stopLossPct: 3, sellTargetPct: 3, takeProfitPct: 6, paramMeta: { stopLossPct: { origin: 'source' }, sellTargetPct: { origin: 'source' } } });
  assert.equal(sourced.warnings.includes('RR_EQUAL_UNVERIFIED'), false);
  assert.equal(sourced.verified, true);
});

test('detectCollapsedParams/buildEffectiveFilters: 감사 77건 유형의 하한 붕괴를 탐지하고 원본은 바꾸지 않는다', () => {
  const collapsed = { rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5, stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2, tradingStyle: 'DAY_TRADING' };
  const before = JSON.stringify(collapsed);
  const d = detectCollapsedParams(collapsed);
  assert.equal(d.collapsed, true);
  assert.equal(d.count, 7);
  const eff = buildEffectiveFilters(collapsed);
  assert.equal(eff.filters.stopLossPct, 1.5);
  assert.equal(eff.filters.sellTargetPct, 2.0);
  assert.equal(eff.filters.takeProfitPct, 3.5);
  assert.equal(eff.filters.rsiMin, 40);
  assert.equal(eff.filters.rsiMax, 62);
  assert.equal(JSON.stringify(collapsed), before, '입력 객체 불변');
  assert.deepEqual(buildEffectiveFilters(collapsed).filters, eff.filters, '두 번 적용해도 동일');

  const healthySwing = { rsiMin: 30, rsiMax: 70, volumeRatio: 1.5, buyBandPct: 2, stopLossPct: 5, sellTargetPct: 10, takeProfitPct: 20 };
  assert.equal(detectCollapsedParams(healthySwing).collapsed, false);
  assert.deepEqual(buildEffectiveFilters(healthySwing).replaced, []);

  const dayNormal = { rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5, stopLossPct: 5, sellTargetPct: 10, takeProfitPct: 20 };
  assert.equal(detectCollapsedParams(dayNormal).collapsed, true, '3개 이상 하한 일치 → 붕괴');
});

test('classifyExecutability: 실행 가능 / 보완 필요 / 개념 자료 3단계 분류', () => {
  const executable = classifyExecutability({
    entryConditions: ['20일선 지지와 거래량 1.8배 증가 확인', '5일선이 20일선 위 정배열 유지'],
    exitConditions: ['+8% 1차 익절, 잔여 본절 트레일링'],
    avoidConditions: ['실적 발표 전 진입 금지'],
    stopLossPct: 4, sellTargetPct: 8, takeProfitPct: 16,
    timeframe: '일봉 스윙',
    paramMeta: { stopLossPct: { origin: 'source' }, sellTargetPct: { origin: 'source' } },
  });
  assert.equal(executable.level, 'executable');
  assert.deepEqual(executable.blockers, []);

  const concept = classifyExecutability({ entryConditions: ['미확인'], exitConditions: [], stopLossPct: 1, sellTargetPct: 1 });
  assert.equal(concept.level, 'concept_only');
  assert.ok(concept.blockers.includes('ENTRY_RULES_MISSING'));

  const needs = classifyExecutability({
    entryConditions: ['20일선 위 거래량 2배 돌파 매수', '전일 고가 돌파 시 추가 매수'],
    exitConditions: ['1차 익절 +5%'],
    stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
    timeframe: '일봉 스윙',
    paramMeta: { stopLossPct: { origin: 'default' }, sellTargetPct: { origin: 'default' } },
  });
  assert.equal(needs.level, 'needs_params');
  assert.ok(needs.blockers.includes('STOP_DEFAULT_OR_CLAMPED'));
  assert.ok(needs.blockers.includes('RR_EQUAL_1TO1'));
});

test('computePass2Budget: 예약 시간을 남기고 타임아웃을 9000ms로 제한한다', () => {
  assert.equal(computePass2Budget(6499).mode, 'local');
  assert.equal(computePass2Budget(6500).mode, 'full');
  assert.equal(computePass2Budget(6500).timeoutMs, 5500);
  assert.equal(computePass2Budget(20000).timeoutMs, 9000);
  assert.equal(computePass2Budget(20000).reserveMs, 1000);
  assert.equal(computePass2Budget(0).timeoutMs, 0);
});

test('normalizeVideoId/sourceKeyOf: watch·youtu.be·shorts·live URL을 같은 영상으로 정규화한다', () => {
  const id = 'LL_B_R-HCPk';
  for (const u of [`https://www.youtube.com/watch?v=${id}&t=10s`, `https://youtu.be/${id}?si=share`, `https://www.youtube.com/shorts/${id}`, `https://www.youtube.com/live/${id}`, id]) {
    assert.equal(normalizeVideoId(u), id);
  }
  assert.equal(sourceKeyOf({ strategy: { sourceUrl: `https://youtu.be/${id}` } }), 'yt:' + id);
  assert.equal(sourceKeyOf({ video: { url: `https://www.youtube.com/watch?v=${id}` } }), 'yt:' + id);
  assert.equal(sourceKeyOf({ strategy: {} }), '');
});

test('groupDuplicateStrategies: 감사 중복 10그룹 중 8그룹 이상을 검토 후보로 묶는다', () => {
  const items = auditFixture.strategies.map((s) => ({ id: s.id, name: s.name, category: s.category, sourceUrl: s.sourceUrl, strategy: s }));
  const before = JSON.stringify(items);
  const groups = groupDuplicateStrategies(items);
  const covered = new Set(groups.flatMap((g) => g.ids));
  const gOf = new Map();
  groups.forEach((g, gi) => g.ids.forEach((id) => gOf.set(id, gi)));
  const coveredAuditGroups = auditFixture.groups.filter((g) => {
    const idxs = new Set(g.ids.map((id) => gOf.get(id)));
    return idxs.size === 1 && !idxs.has(undefined); // 쌍이 반드시 '같은' 그룹에 있어야 인정
  }).length;
  assert.ok(coveredAuditGroups >= 8, `감사 그룹 커버리지 ${coveredAuditGroups}/10`);
  // 서로 다른 감사 그룹이 한 그룹으로 과병합되지 않는다
  for (const g of groups) {
    const auditGroupsIn = new Set(g.ids.map((id) => auditFixture.groups.find((ag) => ag.ids.includes(id))?.group));
    assert.equal(auditGroupsIn.size, 1, `과병합: ${g.names.join(' / ')}`);
  }
  assert.ok(groups.every((g) => g.bestId && g.ids.includes(g.bestId)));
  assert.ok(groups.some((g) => g.kind === 'strong' || g.kind === 'reference'), '같은 영상 그룹 존재');
  assert.equal(JSON.stringify(items), before, '입력 불변');
  // 입력 순서를 바꿔도 그룹·대표가 같다
  const reversed = groupDuplicateStrategies([...items].reverse());
  const sig = (gs) => gs.map((g) => [...g.ids].sort().join(',') + '>' + g.bestId).sort();
  assert.deepEqual(sig(reversed), sig(groups));
});

test('findDuplicateCandidates: 같은 영상 중복은 strong, 같은 이름 계열은 trader로 잡고 기본값만 같은 전략은 걸러낸다', () => {
  const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB';
  const base = { rsiMin: 40, rsiMax: 62, volumeRatio: 1.2, buyBandPct: 2, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16 };
  const saved = [
    { id: 'old', name: '데이브 구조선 단타 매매전략', strategy: { ...base, entryConditions: ['직전 15분 고점 구조선 돌파 후 리테스트 확인 매수'], exitConditions: ['구조선 이탈 시 손절'], sourceUrl: `https://youtu.be/${A}` } },
    { id: 'other', name: '무관한 돌파 매매법', strategy: { ...base, entryConditions: ['전혀 다른 조건 문장입니다 하나'], exitConditions: ['익절'], sourceUrl: `https://youtu.be/${B}` } },
  ];
  const candidate = { id: 'new', name: '세계 1등 스캘퍼 단타 매매전략', strategy: { ...base, entryConditions: ['직전 15분 고점 구조선 돌파 후 리테스트 확인 매수'], exitConditions: ['구조선 이탈 시 손절'], sourceUrl: `https://www.youtube.com/watch?v=${A}&feature=share` } };
  const found = findDuplicateCandidates(candidate, saved);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'old');
  assert.equal(found[0].sameSource, true);
  assert.equal(found[0].kind, 'strong');

  const sameName = findDuplicateCandidates(
    { id: 'n1', name: '데이비드 폴 MACD 매매법', strategy: { ...base, entryConditions: ['macd 골든크로스 진입'], exitConditions: ['데드크로스 청산'], sourceUrl: `https://youtu.be/${B}` } },
    [{ id: 'n2', name: '데이비드폴 MACD 매매법', strategy: { ...base, entryConditions: ['macd 골든크로스 진입'], exitConditions: ['데드크로스 청산'], sourceUrl: `https://youtu.be/${A}` } }],
  );
  assert.equal(sameName.length, 1);
  assert.equal(sameName[0].kind, 'trader');

  const defaultsOnly = findDuplicateCandidates(
    { id: 'x', name: '아무개 전략', strategy: { ...base, conditionEvidence: Object.fromEntries(Object.keys(base).map((k) => [k, false])) } },
    [{ id: 'y', name: '다른 전략', strategy: { ...base } }],
  );
  assert.equal(defaultsOnly.length, 0, '기본값만 같은 전략은 중복 후보가 아니다');
});

test('buildMergePreview: 대표 규칙 유지·누락 보충·충돌 보고 (원본 불변)', () => {
  const best = { id: 'b', strategy: { entryConditions: ['A 조건 하나', 'B 조건 둘'], exitConditions: ['손절 -5%'], stopLossPct: 5, sellTargetPct: 10, takeProfitPct: 20 } };
  const other = { id: 'o', strategy: { entryConditions: ['C 조건 셋'], exitConditions: ['익절 +10%'], stopLossPct: 3, sellTargetPct: 10, takeProfitPct: 20 } };
  const before = JSON.stringify([best, other]);
  const res = buildMergePreview(best, [other]);
  assert.deepEqual(res.preview.mergedFromIds, ['b', 'o']);
  assert.ok(res.preview.entryConditions.includes('C 조건 셋'));
  assert.ok(res.conflicts.some((c) => c.field === 'stopLossPct' && c.best === 5 && c.other === 3));
  assert.equal(JSON.stringify([best, other]), before);
});

test('추출 응답: Pass 2가 기본값을 그대로 돌려줘도 출처(default)를 승계해 실행 가능으로 오분류하지 않는다', async () => {
  const pass1 = { name: '20일선 눌림목 스윙', summary: '눌림목 매수', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, timeframe: '일봉 스윙', entryConditions: ['20일선 지지 확인 후 분할 매수', '거래량 1.5배 증가'], exitConditions: ['+12% 익절'] };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : (input.url || String(input)));
    if (url.hostname === 'generativelanguage.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const prompt = body.contents?.[0]?.parts?.[0]?.text || '';
      if (prompt.includes('Pass 2')) return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ refinedStrategy: { ...pass1, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16 }, qualityAudit: { checkedItems: ['검수'] } }) }] } }] });
      return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(pass1) }] } }] });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') return json({ title: '테스트 영상', author_name: '테스트 채널', thumbnail_url: '' });
    if (url.hostname === 'www.youtube.com') return new Response('', { status: 404 });
    if (url.hostname === 'www.googleapis.com') return json({ items: [] });
    return new Response('', { status: 404 });
  };
  try {
    const res = await worker.fetch(req('/api/extract-strategy', 'POST', { url: 'https://youtu.be/CCCCCCCCCCC', manualTranscript: '20일선 지지에서 분할 매수, 거래량 1.5배 확인' }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.qualityAudit.mode, 'llm');
    assert.equal(data.strategy.stopLossPct, 5);
    assert.equal(data.strategy.paramMeta.stopLossPct.origin, 'default', 'Pass 1 기본값 출처가 Pass 2 후에도 유지');
    assert.equal(data.strategy.executability.level, 'needs_params');
    assert.ok(data.strategy.executability.blockers.includes('STOP_DEFAULT_OR_CLAMPED'));
  } finally { globalThis.fetch = originalFetch; }
});

// ── Worker 통합: sanitizeStrategy 가드 + 보관함 GET/POST/미리보기 ──────────────────
function mockGeminiExtraction(strategy, memo) {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : (input.url || String(input)));
    if (url.hostname === 'generativelanguage.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const prompt = body.contents?.[0]?.parts?.[0]?.text || '';
      if (prompt.includes('Pass 2')) return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ qualityAudit: { checkedItems: [] } }) }] } }] });
      return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(strategy) }] } }] });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') return json({ title: '테스트 영상', author_name: '테스트 채널', thumbnail_url: '' });
    if (url.hostname === 'www.youtube.com') return new Response('', { status: 404 });
    if (url.hostname === 'www.googleapis.com') return json({ items: [] });
    return new Response('', { status: 404 });
  };
}

test('추출 응답: 결측 손절/익절은 기본값으로 보정하고 paramMeta·riskCheck·executability를 남긴다', async () => {
  mockGeminiExtraction({ name: '20일선 눌림목 스윙', summary: '눌림목 매수', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.5, timeframe: '일봉 스윙', entryConditions: ['20일선 지지 확인 후 분할 매수', '거래량 1.5배 증가'], exitConditions: ['+12% 익절'] });
  try {
    const res = await worker.fetch(req('/api/extract-strategy', 'POST', { url: 'https://youtu.be/AAAAAAAAAAA', manualTranscript: '20일선 지지에서 분할 매수, 거래량 1.5배 확인' }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(res.status, 200);
    const st = data.strategy;
    assert.equal(st.stopLossPct, 5, '결측 손절은 1이 아니라 스윙 기본 5%');
    assert.equal(st.sellTargetPct, 8.5);
    assert.equal(st.takeProfitPct, 16);
    assert.equal(st.paramMeta.stopLossPct.origin, 'default');
    assert.equal(st.paramMeta.rsiMin.origin, 'llm', '값은 있으나 원문 인용 없음');
    assert.equal(st.paramMeta.volumeRatio.origin, 'source', '원문에 "거래량 1.5배" 인용 존재');
    assert.equal(typeof st.riskCheck.breakevenWinRatePct, 'number');
    assert.ok(['executable', 'needs_params'].includes(st.executability.level));
    assert.ok(['done', 'skipped_budget', 'local', 'timeout', 'failed'].includes(data.reviewStatus));
    assert.equal(data.qualityAudit.reviewStatus, data.reviewStatus);
  } finally { globalThis.fetch = originalFetch; }
});

test('추출 응답: 원문에 근거 없는 1:1 손절/익절은 RR_EQUAL_UNVERIFIED 경고와 needs_params로 표시된다', async () => {
  mockGeminiExtraction({
    name: '단타 1:1 전략', summary: '단타', market: 'KR', timeframe: '5분봉 단타', isDayTrading: true,
    stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
    entryConditions: ['5분봉 시가 돌파 매수', '거래량 급증 확인'], exitConditions: ['+1% 익절'],
  });
  try {
    const res = await worker.fetch(req('/api/extract-strategy', 'POST', { url: 'https://youtu.be/BBBBBBBBBBB', manualTranscript: '5분봉 시가 돌파 매수, 거래량 급증 확인, 익절 규칙은 말하지 않음' }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(data.strategy.stopLossPct, 1);
    assert.equal(data.strategy.paramMeta.stopLossPct.origin, 'llm');
    assert.ok(data.strategy.riskCheck.warnings.includes('RR_EQUAL_1TO1'));
    assert.ok(data.strategy.riskCheck.warnings.includes('RR_EQUAL_UNVERIFIED'));
    assert.equal(data.strategy.riskCheck.level, 'high');
    assert.equal(data.strategy.executability.level, 'needs_params');
    assert.ok(data.strategy.executability.blockers.includes('RR_EQUAL_1TO1'));
  } finally { globalThis.fetch = originalFetch; }
});

test('GET /api/strategies: paramHealth·effectiveFilters·executability·duplicates를 읽기 전용으로 덧붙인다(KV 불변)', async () => {
  const byId = Object.fromEntries(auditFixture.strategies.map((s) => [s.id, s]));
  const collapsedSrc = auditFixture.strategies.find((s) => detectCollapsedParams(s).collapsed);
  assert.ok(collapsedSrc, '감사 픽스처에 하한 붕괴 전략이 있어야 한다');
  const [sameA, sameB] = auditFixture.groups[0].ids;
  const seed = [
    { id: 'g1', name: byId[sameA].name, category: '단타/돌파', strategy: { ...byId[sameA] }, createdAt: '2026-12-26T00:00:00.000Z' },
    { id: 'g2', name: byId[sameB].name, category: '단타/돌파', strategy: { ...byId[sameB] }, createdAt: '2026-12-26T00:00:00.000Z' },
    { id: 'c1', name: collapsedSrc.name, category: '기타', strategy: { ...collapsedSrc }, createdAt: '2026-12-26T00:00:00.000Z' },
  ];
  const store = kv({ saved_strategies: seed });
  const before = store.data.get('saved_strategies');
  const res = await worker.fetch(req('/api/strategies'), { LEARNING_KV: store });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.strategies.length, 3);
  assert.equal(data.health.total, 3);
  assert.ok(data.health.collapsedParams >= 1);
  assert.ok(data.duplicates.groupCount >= 1);
  const g1 = data.strategies.find((x) => x.id === 'g1');
  assert.ok(g1.executability && g1.paramHealth && g1.effectiveFilters && g1.riskCheck);
  const c1 = data.strategies.find((x) => x.id === 'c1');
  assert.equal(c1.paramHealth.collapsed, true);
  assert.equal(c1.effectiveFilters.stopLossPct, 1.5);
  assert.equal(store.data.get('saved_strategies'), before, 'GET은 KV를 변경하지 않는다');
});

test('POST /api/strategies: duplicatePolicy rejectExact는 같은 영상 중복을 409로 거부하고 기본 warn은 경고만 남긴다', async () => {
  const A = 'AAAAAAAAAAA';
  const base = { rsiMin: 40, rsiMax: 62, volumeRatio: 1.8, buyBandPct: 2, stopLossPct: 4, sellTargetPct: 8.5, takeProfitPct: 16, entryConditions: ['20일선 지지와 거래량 증가를 확인한다.'], exitConditions: ['손절 -4%'] };
  const seed = [{ id: 'old', name: '기존 전략', category: '기타', strategy: { ...base, sourceUrl: `https://youtu.be/${A}` }, createdAt: '2026-12-26T00:00:00.000Z' }];
  const store = kv({ saved_strategies: seed });
  const env = { LEARNING_KV: store };
  // v22.4 입구 게이트 도입 후에도 이 테스트는 기존 duplicatePolicy(warn/rejectExact) 동작을 검증하므로 게이트를 우회한다.
  const dup = { id: 'new', name: '새 전략', category: '기타', skipIntakeGate: true, strategy: { ...base, sourceUrl: `https://www.youtube.com/watch?v=${A}` } };

  const warn = await worker.fetch(req('/api/strategies', 'POST', dup), env);
  const warnData = await warn.json();
  assert.equal(warn.status, 200);
  assert.equal(warnData.duplicateCandidates.length, 1);
  assert.equal(warnData.duplicateCandidates[0].kind, 'strong');
  assert.equal(warnData.count, 2, 'warn 정책은 저장을 계속한다');

  const rejectStore = kv({ saved_strategies: seed });
  const rejected = await worker.fetch(req('/api/strategies', 'POST', { ...dup, id: 'new2', duplicatePolicy: 'rejectExact' }), { LEARNING_KV: rejectStore });
  const rejData = await rejected.json();
  assert.equal(rejected.status, 409);
  assert.equal(rejData.error, 'duplicate_detected');
  assert.equal(rejData.duplicate.id, 'old');
  assert.equal(JSON.parse(rejectStore.data.get('saved_strategies')).length, 1, '거부 시 저장 목록 불변');
});

test('POST /api/strategies/duplicates/preview·merge: 읽기 전용 미리보기만 제공한다', async () => {
  const items = auditFixture.strategies.map((s) => ({ id: s.id, name: s.name, category: s.category, strategy: { ...s } }));
  const store = kv({ saved_strategies: items });
  const before = store.data.get('saved_strategies');
  const preview = await worker.fetch(req('/api/strategies/duplicates/preview', 'POST', {}), { LEARNING_KV: store });
  const pd = await preview.json();
  assert.equal(preview.status, 200);
  assert.ok(pd.groupCount >= 8);
  assert.equal(store.data.get('saved_strategies'), before);

  const firstGroup = pd.groups[0];
  const merge = await worker.fetch(req('/api/strategies/merge', 'POST', { ids: firstGroup.ids }), { LEARNING_KV: store });
  const md = await merge.json();
  assert.equal(merge.status, 200);
  assert.equal(md.dryRun, true);
  assert.equal(md.bestId, firstGroup.bestId);
  assert.ok(Array.isArray(md.conflicts));
  assert.equal(store.data.get('saved_strategies'), before, 'merge 미리보기는 KV를 변경하지 않는다');

  const bad = await worker.fetch(req('/api/strategies/merge', 'POST', { ids: ['only-one'] }), { LEARNING_KV: store });
  assert.equal(bad.status, 400);
});

// ── v22.1 Loop 1: 결측 파라미터 보정·중복 id 병합 안전성 ──────────────────────
test('buildEffectiveFilters(v22.1): null·빈 문자열·음수 파라미터는 0이 아니라 기본값으로 보정한다', () => {
  const s = { rsiMin: 30, rsiMax: 70, volumeRatio: 1.5, buyBandPct: 2, stopLossPct: null, sellTargetPct: '', takeProfitPct: -1 };
  const eff = buildEffectiveFilters(s);
  assert.equal(eff.filters.stopLossPct, 5);
  assert.equal(eff.filters.sellTargetPct, 8.5);
  assert.equal(eff.filters.takeProfitPct, 16);
  assert.ok(eff.replaced.some((r) => r.field === 'stopLossPct' && r.from === null && r.to === 5));
  assert.ok(eff.needsReview, '결측 보정은 검토 대상으로 표시');
});

test('groupDuplicateStrategies(v22.1): id가 중복되거나 누락돼도 무관한 전략을 한 그룹으로 묶지 않는다', () => {
  const dupIds = groupDuplicateStrategies([
    { id: 'x', name: 'Alpha 돌파', strategy: { entryConditions: ['20일선 돌파 진입'], exitConditions: ['손절'] } },
    { id: 'x', name: 'Beta 역추세', strategy: { entryConditions: ['RSI 과매도 반등 진입'], exitConditions: ['익절'] } },
  ]);
  assert.equal(dupIds.length, 0, 'id만 같은 무관 전략은 병합하지 않는다');
  const noIds = groupDuplicateStrategies([
    { name: 'Gamma 눌림목', strategy: { entryConditions: ['5일선 눌림 진입'], exitConditions: ['손절'] } },
    { name: 'Delta 모멘텀', strategy: { entryConditions: ['거래량 급증 돌파 진입'], exitConditions: ['익절'] } },
  ]);
  assert.equal(noIds.length, 0, 'id 누락 항목도 무관하면 병합하지 않는다');
});
