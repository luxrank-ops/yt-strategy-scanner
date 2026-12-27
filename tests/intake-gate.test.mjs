import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import {
  autoUpgradeAndValidate,
  auditStrategyCandidate,
  auditDeadSignals,
  findDuplicates,
  paramFingerprint,
  roundTripCostPct,
  evaluateCostAdjusted,
  INTAKE_COST_MODEL,
  INTAKE_ISSUE_REGISTRY,
  snapshotParams,
} from '../workers/yt-strategy-extractor/src/intake-gate.js';

// v22.4 매매법 등록 입구 게이트 — 실제 라이브 KV에는 아무것도 쓰지 않고 인메모리 KV 모의 객체로만 검증한다.

function kv(initial = {}, opts = {}) {
  const data = new Map(Object.entries(initial));
  const failGet = new Set(opts.getFailKeys || []);
  return {
    data,
    async get(k) { if (failGet.has(k)) throw new Error('kv unavailable'); return data.has(k) ? data.get(k) : null; },
    async put(k, v) { data.set(k, v); },
  };
}

function request(path, method = 'GET', body) {
  return new Request('https://worker.test' + path, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

async function call(env, path, method = 'GET', body) {
  const response = await worker.fetch(request(path, method, body), env);
  const data = await response.json();
  return { response, data };
}

const VIDEO_A = 'AAAAAAAAAAA';
const VIDEO_B = 'BBBBBBBBBBB';

function healthyStrategy(overrides = {}) {
  return {
    name: '20일선 눌림목 스윙',
    market: 'KR',
    maRule: 'PRICE_NEAR_MA20',
    rsiMin: 40,
    rsiMax: 62,
    volumeRatio: 1.8,
    buyBandPct: 1.5,
    stopLossPct: 4,
    sellTargetPct: 8.5,
    takeProfitPct: 16,
    timeframe: '일봉 스윙',
    entryConditions: ['20일선 지지와 거래량 1.8배 증가를 확인한다.'],
    exitConditions: ['손절 -4%', '1차 목표 +8.5%에서 절반 익절'],
    coreLogic: '상승 추세 20일선 눌림목에서 거래량 동반 반등을 매수한다.',
    ...overrides,
  };
}

function itemFrom(strategy, extra = {}) {
  return { id: 'new_item', name: strategy.name, category: '기타', memo: '', strategy, ...extra };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 비용 모델·죽은 신호 감사 (순수 함수)
// ─────────────────────────────────────────────────────────────────────────────
test('비용 모델: KR 왕복 0.41% · US 왕복 0.23% (수수료·세금·슬리피지 분해)', () => {
  assert.equal(roundTripCostPct('KR'), 0.41);
  assert.equal(roundTripCostPct('KOSPI'), 0.41);
  assert.equal(roundTripCostPct('US'), 0.23);
  assert.equal(INTAKE_COST_MODEL.krRoundTripPct, 0.41);
  assert.equal(INTAKE_COST_MODEL.usRoundTripPct, 0.23);
  assert.ok(Math.abs(INTAKE_COST_MODEL.commissionPctPerSide * 2 + INTAKE_COST_MODEL.taxSellPctKR + INTAKE_COST_MODEL.slippagePctPerSide * 2 - 0.41) < 1e-9);
});

test('비용 반영 정적 검증: 손익분기 승률은 산술로 계산하고 승률을 하드코딩하지 않는다', () => {
  const kr = evaluateCostAdjusted(healthyStrategy(), { market: 'KR' });
  assert.equal(kr.evaluated, true);
  assert.equal(kr.costPct, 0.41);
  assert.equal(kr.rr1, 2.13); // 8.5 / 4
  assert.equal(kr.breakevenWinRatePct, 35.3); // (4 + 0.41) / (4 + 8.5) × 100
  assert.equal(kr.passed, true);
  assert.equal(Object.prototype.hasOwnProperty.call(kr, 'winRatePct'), false, '승률을 만들어내지 않는다');
  const us = evaluateCostAdjusted(healthyStrategy({ market: 'US' }), { market: 'US' });
  assert.equal(us.costPct, 0.23);
  assert.ok(Math.abs(us.breakevenWinRatePct - ((4 + 0.23) / 12.5) * 100) < 0.11);
});

test('RSI 불가능 밴드는 죽은 신호(critical·fixable)로 감지된다', () => {
  const audit = auditDeadSignals(healthyStrategy({ rsiMin: 5, rsiMax: 10 }));
  const codes = audit.issues.map((i) => i.code);
  assert.ok(codes.includes('RSI_BAND_IMPOSSIBLE'));
  const issue = audit.issues.find((i) => i.code === 'RSI_BAND_IMPOSSIBLE');
  assert.equal(issue.severity, 'critical');
  assert.equal(issue.deadSignal, true);
  assert.equal(issue.fixable, true);
  assert.equal(audit.isDeadSignal, true);

  const inverted = auditDeadSignals(healthyStrategy({ rsiMin: 70, rsiMax: 60 }));
  assert.ok(inverted.issues.some((i) => i.code === 'RSI_BAND_INVERTED' && i.deadSignal === true));
});

test('무손절 문구와 고정 손절 파라미터가 충돌하면 EXPLICIT_NO_STOP_CONFLICT(죽은 신호)로 잡는다', () => {
  const audit = auditDeadSignals(healthyStrategy({
    exitConditions: ['저점 이탈 시 청산 (손절 없음)'],
    coreLogic: '무손절 추세추종 — 지표 이탈로만 청산',
    stopLossPct: 4,
  }));
  const conflict = audit.issues.find((i) => i.code === 'EXPLICIT_NO_STOP_CONFLICT');
  assert.ok(conflict);
  assert.equal(conflict.severity, 'critical');
  assert.equal(conflict.deadSignal, true);
  assert.equal(conflict.fixable, true);
  assert.equal(audit.isDeadSignal, true);
});

test('손절 1% · 손절=익절 · 최종<1차 · 하한 붕괴 · 빈 규칙을 각각 감지한다', () => {
  const sl1 = auditDeadSignals(healthyStrategy({ stopLossPct: 1 }));
  assert.ok(sl1.issues.some((i) => i.code === 'STOP_LOSS_EQ_1' && i.deadSignal === true));

  const eq = auditDeadSignals(healthyStrategy({ stopLossPct: 4, sellTargetPct: 4 }));
  assert.ok(eq.issues.some((i) => i.code === 'TARGET_EQ_STOP' && i.deadSignal === true));

  const tp = auditDeadSignals(healthyStrategy({ sellTargetPct: 8.5, takeProfitPct: 6 }));
  assert.ok(tp.issues.some((i) => i.code === 'TP_FINAL_BELOW_TP1' && i.deadSignal === true));

  const collapsed = auditDeadSignals(healthyStrategy({ rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5, stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2 }));
  assert.ok(collapsed.issues.some((i) => i.code === 'COLLAPSED_LOWER_BOUND' && i.deadSignal === true));

  const empty = auditDeadSignals(healthyStrategy({ entryConditions: [], exitConditions: [], stopLossPct: null, sellTargetPct: null, takeProfitPct: null }));
  const emptyIssues = empty.issues.filter((i) => i.code === 'EMPTY_RULE');
  assert.ok(emptyIssues.length >= 1);
  assert.ok(emptyIssues.every((i) => i.deadSignal === true && i.fixable === false), 'EMPTY_RULE 은 자동 복원 불가');
  assert.equal(empty.isDeadSignal, true);
});

test('모든 감사 코드는 레지스트리에 severity·deadSignal·fixable 이 정의되어 있다', () => {
  const codes = Object.keys(INTAKE_ISSUE_REGISTRY);
  for (const code of ['RSI_BAND_IMPOSSIBLE', 'COLLAPSED_LOWER_BOUND', 'EMPTY_RULE', 'EXPLICIT_NO_STOP_CONFLICT', 'TARGET_EQ_STOP', 'STOP_LOSS_EQ_1']) {
    assert.ok(codes.includes(code), code);
  }
  for (const code of codes) {
    const reg = INTAKE_ISSUE_REGISTRY[code];
    assert.ok(['critical', 'high', 'warn', 'info'].includes(reg.severity), code);
    assert.equal(typeof reg.deadSignal, 'boolean', code);
    assert.equal(typeof reg.fixable, 'boolean', code);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. 중복 감지
// ─────────────────────────────────────────────────────────────────────────────
test('중복 감지: sourceUrl·YouTube videoId 동일(URL 형식이 달라도 같은 영상)', () => {
  const existing = [{ id: 'old', name: '기존 눌림목', category: '기타', strategy: healthyStrategy({ name: '기존 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const cand = itemFrom(healthyStrategy({ name: '새 이름', sourceUrl: `https://www.youtube.com/watch?v=${VIDEO_A}&t=10s` }));
  const dups = findDuplicates(cand, existing);
  assert.equal(dups.length, 1);
  assert.equal(dups[0].id, 'old');
  assert.equal(dups[0].sameSource, true);
  assert.ok(dups[0].kinds.includes('same_source'));
  assert.match(dups[0].reason, /같은 영상 URL/);

  // video 필드의 videoId 만 같아도 중복
  const viaVideo = findDuplicates(itemFrom(healthyStrategy({ name: '다른 규칙', stopLossPct: 7, sellTargetPct: 14, takeProfitPct: 30 }), { video: { videoId: VIDEO_A } }),
    [{ id: 'old2', name: '기존2', strategy: healthyStrategy({ sourceUrl: `https://www.youtube.com/shorts/${VIDEO_A}` }) }]);
  assert.equal(viaVideo.length, 1);
  assert.equal(viaVideo[0].sameSource, true);
});

test('중복 감지: 다른 영상이어도 파라미터 지문(지표·손절·익절·밴드)이 같으면 중복', () => {
  const existing = [{ id: 'old', name: '기존 전략', category: '기타', strategy: healthyStrategy({ name: '기존 전략', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const cand = itemFrom(healthyStrategy({ name: '완전히 다른 제목', coreLogic: '다른 설명 다른 설명 다른 설명', entryConditions: ['다른 진입 조건'], sourceUrl: `https://youtu.be/${VIDEO_B}` }));
  const fp = paramFingerprint(cand.strategy);
  assert.ok(fp);
  assert.equal(fp, paramFingerprint(existing[0].strategy));
  const dups = findDuplicates(cand, existing);
  assert.equal(dups.length, 1);
  assert.ok(dups[0].kinds.includes('param_fingerprint'));
  assert.match(dups[0].reason, /파라미터 지문/);
});

test('중복 감지: 같은 제목·같은 coreLogic·규칙 유사도 중복으로 잡는다', () => {
  const existing = [{ id: 'old', name: '골든크로스 돌파 매매법', category: '기타', strategy: healthyStrategy({ name: '골든크로스 돌파 매매법', coreLogic: '골든크로스 발생 후 거래량과 함께 돌파하면 매수한다.', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const sameName = findDuplicates(itemFrom(healthyStrategy({ name: '골든크로스 돌파 매매법', stopLossPct: 6, sellTargetPct: 12, takeProfitPct: 24, sourceUrl: `https://youtu.be/${VIDEO_B}` })), existing);
  assert.ok(sameName[0].kinds.includes('same_name'));
  const sameLogic = findDuplicates(itemFrom(healthyStrategy({ name: '전혀 다른 이름', coreLogic: '골든크로스 발생 후 거래량과 함께 돌파하면 매수한다.', stopLossPct: 6, sellTargetPct: 12, takeProfitPct: 24, sourceUrl: `https://youtu.be/${VIDEO_B}` })), existing);
  assert.ok(sameLogic[0].kinds.includes('same_logic'));
});

test('중복 감지: 하한 붕괴 기본값 지문은 "같은 전략" 증거로 쓰지 않는다(과탐 방지)', () => {
  const collapsed = healthyStrategy({ rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5, stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2 });
  assert.equal(paramFingerprint(collapsed), null);
  const existing = [{ id: 'a', name: '붕괴1', strategy: { ...collapsed, name: '붕괴1', sourceUrl: `https://youtu.be/${VIDEO_A}` } }];
  const cand = itemFrom({ ...collapsed, name: '붕괴2', sourceUrl: `https://youtu.be/${VIDEO_B}`, entryConditions: ['완전 다른 규칙 하나'], coreLogic: '완전 다른 로직 설명입니다' });
  const dups = findDuplicates(cand, existing);
  assert.equal(dups.filter((d) => d.kinds.includes('param_fingerprint')).length, 0);
});

test('중복 감지: 같은 id 로 갱신할 때는 자기 자신을 중복으로 보지 않는다', () => {
  const mine = { id: 'self1', name: '내 전략', category: '기타', strategy: healthyStrategy({ name: '내 전략', sourceUrl: `https://youtu.be/${VIDEO_A}` }) };
  const dups = findDuplicates(mine, [mine]);
  assert.equal(dups.length, 0);
});

test('auditStrategyCandidate: 중복 목록 + 죽은 신호 + 비용 검증을 한 번에 돌려준다', () => {
  const existing = [{ id: 'old', name: '기존', strategy: healthyStrategy({ sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const res = auditStrategyCandidate(itemFrom(healthyStrategy({ rsiMin: 5, rsiMax: 10, sourceUrl: `https://youtu.be/${VIDEO_A}` })), existing);
  assert.equal(res.duplicates.length, 1);
  assert.equal(res.isDeadSignal, true);
  assert.ok(res.issues.some((i) => i.code === 'RSI_BAND_IMPOSSIBLE'));
  assert.equal(res.market, 'KR');
  assert.equal(res.costPct, 0.41);
  assert.equal(res.costValidation.evaluated, true);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 자동 업그레이드(복원) 루프·등급·추천 액션
// ─────────────────────────────────────────────────────────────────────────────
test('자동 복원 3라운드: 손절 1%·1차 1%·최종 2% 붕괴 후보가 before→after 로 개선되고 원본이 보존된다', () => {
  const broken = healthyStrategy({
    rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
    stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
    sourceUrl: `https://youtu.be/${VIDEO_A}`,
  });
  const res = autoUpgradeAndValidate(itemFrom(broken), { existingStrategies: [], now: 1798300000000 });
  assert.equal(res.repaired, true);
  assert.equal(res.rounds.length, 3, '1라운드 기반 파라미터 → 2라운드 1차 손익비 → 3라운드 최종 익절');
  assert.equal(res.rounds[0].round, 1);
  assert.equal(res.rounds[1].round, 2);
  assert.equal(res.rounds[2].round, 3);
  // 라운드별 변화가 실제로 누적된다
  assert.ok(res.rounds[0].changes.some((c) => c.field === 'stopLossPct' && c.from === 1 && c.to === 5));
  assert.ok(res.rounds[1].changes.some((c) => c.field === 'sellTargetPct' && c.to === 8.5));
  assert.ok(res.rounds[2].changes.some((c) => c.field === 'takeProfitPct' && c.to === 16));
  // before → after
  assert.equal(res.before.stopLossPct, 1);
  assert.equal(res.before.sellTargetPct, 1);
  assert.equal(res.before.takeProfitPct, 2);
  assert.equal(res.after.stopLossPct, 5);
  assert.equal(res.after.sellTargetPct, 8.5);
  assert.equal(res.after.takeProfitPct, 16);
  assert.equal(res.after.rsiMin, 40);
  assert.equal(res.after.rsiMax, 65);
  // 원본 보존
  assert.equal(res.originalStrategy.stopLossPct, 1);
  assert.equal(res.qualityReport.originalParams.stopLossPct, 1);
  assert.equal(res.qualityReport.originalParams.takeProfitPct, 2);
  // 최종 상태
  assert.equal(res.remainingIssues.filter((i) => i.deadSignal).length, 0);
  assert.equal(res.blocked, false);
  assert.equal(res.recommendedAction, 'REPAIR_AND_REGISTER');
  assert.equal(res.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.ok(['A', 'B', 'C'].includes(res.grade));
  assert.equal(res.isDeadSignal, true, '원본은 죽은 신호였다');
  assert.equal(res.qualityReport.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.ok(res.upgradeSuggestion.repairs.length === res.repairs.length && res.repairs.length >= 6);
  assert.ok(res.upgradeSuggestion.after && res.upgradeSuggestion.before);
  assert.equal(res.qualityReport.checkedAt, new Date(1798300000000).toISOString());
  assert.equal(res.strategy.stopLossPct, 5);
});

test('자동 복원: RSI 밴드 불가만 있으면 1라운드에 복원되고 등급 B · OOS 검증 필요', () => {
  const res = autoUpgradeAndValidate(itemFrom(healthyStrategy({ rsiMin: 70, rsiMax: 60 })), { existingStrategies: [] });
  assert.equal(res.rounds.length, 1);
  assert.equal(res.after.rsiMin, 40);
  assert.equal(res.after.rsiMax, 65);
  assert.equal(res.grade, 'B');
  assert.equal(res.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.equal(res.recommendedAction, 'REPAIR_AND_REGISTER');
  assert.equal(res.blocked, false);
});

test('자동 복원: 무손절 충돌은 고정 손절·목표를 제거하고 동적 청산(exitMode=dynamic)으로 되돌려 관찰 등급 C', () => {
  const res = autoUpgradeAndValidate(itemFrom(healthyStrategy({
    exitConditions: ['저점 이탈 시 청산 (손절 없음)'], coreLogic: '무손절 추세추종 — 지표 이탈로만 청산',
  })), { existingStrategies: [] });
  assert.equal(res.repaired, true);
  assert.equal(res.after.exitMode, 'dynamic');
  assert.equal(res.after.stopLossPct, null);
  assert.equal(res.after.sellTargetPct, null);
  assert.equal(res.after.takeProfitPct, null);
  assert.equal(res.remainingIssues.some((i) => i.code === 'EXPLICIT_NO_STOP_CONFLICT'), false);
  assert.equal(res.blocked, false);
  assert.equal(res.recommendedAction, 'REPAIR_AND_REGISTER');
  assert.equal(res.grade, 'C');
  assert.equal(res.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.equal(res.costValidation.applicable, false);
});

test('복원 불가 죽은 신호(EMPTY_RULE)는 blocked · WARN_DEAD_SIGNAL · QUARANTINE', () => {
  const res = autoUpgradeAndValidate(itemFrom(healthyStrategy({ entryConditions: [], exitConditions: [], stopLossPct: null, sellTargetPct: null, takeProfitPct: null })), { existingStrategies: [] });
  assert.equal(res.blocked, true);
  assert.equal(res.reason, 'dead_signal');
  assert.equal(res.recommendedAction, 'WARN_DEAD_SIGNAL');
  assert.equal(res.grade, 'QUARANTINE');
  assert.equal(res.validationStatus, 'BLOCKED_UNREPAIRABLE');
  assert.ok(res.remainingIssues.some((i) => i.code === 'EMPTY_RULE' && i.fixable === false));
});

test('정상 통과 전략은 REGISTER · STATIC_VALID_NEEDS_OOS (복원 없음)', () => {
  const res = autoUpgradeAndValidate(itemFrom(healthyStrategy({ sourceUrl: `https://youtu.be/${VIDEO_B}` })), { existingStrategies: [], market: 'KR' });
  assert.equal(res.repaired, false);
  assert.equal(res.rounds.length, 0);
  assert.equal(res.blocked, false);
  assert.equal(res.recommendedAction, 'REGISTER');
  assert.equal(res.validationStatus, 'STATIC_VALID_NEEDS_OOS');
  assert.equal(res.grade, 'A');
  assert.deepEqual(res.repairs, []);
});

test('중복 후보는 REPAIR_AND_REGISTER 보다 WARN_DUPLICATE 가 우선한다(복원은 계속 제안)', () => {
  const existing = [{ id: 'old', name: '기존 전략', category: '기타', strategy: healthyStrategy({ name: '기존 전략', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const res = autoUpgradeAndValidate(itemFrom(healthyStrategy({ name: '새 추출', rsiMin: 5, rsiMax: 10, sourceUrl: `https://youtu.be/${VIDEO_A}` })), { existingStrategies: existing });
  assert.equal(res.blocked, true);
  assert.equal(res.reason, 'duplicate');
  assert.equal(res.recommendedAction, 'WARN_DUPLICATE');
  assert.equal(res.duplicates.length, 1);
  assert.equal(res.duplicates[0].id, 'old');
  assert.equal(res.repaired, true, '중복이어도 자동 복원 제안은 함께 돌려준다');
  assert.ok(res.upgradeSuggestion.repairs.length > 0);
  assert.ok(res.qualityReport.duplicates.length === 1);
});

test('snapshotParams 는 숫자 문자열을 정규화하고 원본 객체를 바꾸지 않는다', () => {
  const st = healthyStrategy({ stopLossPct: '4', rsiMin: '40' });
  const snap = snapshotParams(st);
  assert.equal(snap.stopLossPct, 4);
  assert.equal(snap.rsiMin, 40);
  assert.equal(st.stopLossPct, '4');
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Worker API — POST /api/strategies/preflight (쓰기 0건)
// ─────────────────────────────────────────────────────────────────────────────
test('POST /api/strategies/preflight: 중복·죽은 신호·자동 복원 제안을 돌려주고 KV 를 전혀 쓰지 않는다', async () => {
  const existing = [{ id: 'old', name: '기존 눌림목', category: '기타', strategy: healthyStrategy({ name: '기존 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const seed = JSON.stringify(existing);
  const store = kv({ saved_strategies: seed });
  const env = { LEARNING_KV: store };
  let puts = 0;
  const origPut = store.put;
  store.put = async (k, v) => { puts += 1; return origPut(k, v); };

  const dupCand = itemFrom(healthyStrategy({ name: '새 눌림목', sourceUrl: `https://www.youtube.com/watch?v=${VIDEO_A}` }), { id: 'cand_dup' });
  const dupRes = await call(env, '/api/strategies/preflight', 'POST', dupCand);
  assert.equal(dupRes.response.status, 200);
  assert.equal(dupRes.data.ok, true);
  assert.equal(dupRes.data.dryRun, true);
  assert.equal(dupRes.data.kvWrites, 0);
  assert.equal(dupRes.data.blocked, true);
  assert.equal(dupRes.data.recommendedAction, 'WARN_DUPLICATE');
  assert.equal(dupRes.data.duplicates.length, 1);
  assert.equal(dupRes.data.duplicates[0].id, 'old');
  assert.ok(dupRes.data.upgradeSuggestion && dupRes.data.upgradeSuggestion.before);
  assert.ok(dupRes.data.qualityReport && dupRes.data.qualityReport.grade);
  assert.equal(puts, 0, 'preflight 는 KV put 을 호출하지 않는다');
  assert.equal(store.data.get('saved_strategies'), seed, '저장된 보관함 문자열이 바이트 단위로 그대로다');

  const deadCand = itemFrom(healthyStrategy({
    name: 'RSI 과매도 평균회귀', rsiMin: 5, rsiMax: 10, stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
    entryConditions: ['RSI 30 이하 과매도 구간에서 양봉 반전을 확인한다.'], exitConditions: ['손절 -1%', '1차 +1% 익절'], coreLogic: 'RSI 과매도 평균회귀 전략',
  }), { id: 'cand_dead' });
  const deadRes = await call(env, '/api/strategies/preflight', 'POST', deadCand);
  assert.equal(deadRes.response.status, 200);
  assert.equal(deadRes.data.isDeadSignal, true);
  assert.equal(deadRes.data.duplicates.length, 0);
  assert.equal(deadRes.data.blocked, false, '자동 복원 가능한 죽은 신호는 차단하지 않고 복원 제안');
  assert.equal(deadRes.data.recommendedAction, 'REPAIR_AND_REGISTER');
  assert.equal(deadRes.data.repaired, true);
  assert.equal(deadRes.data.rounds.length, 3);
  assert.equal(deadRes.data.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.equal(deadRes.data.before.stopLossPct, 1);
  assert.equal(deadRes.data.after.stopLossPct, 5);
  assert.equal(deadRes.data.upgradeSuggestion.after.takeProfitPct, 16);
  assert.equal(puts, 0);
  assert.equal(store.data.get('saved_strategies'), seed);
});

test('POST /api/strategies/preflight: 빈 규칙 후보는 blocked·WARN_DEAD_SIGNAL, 응답에 KV 쓰기 0건', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const res = await call(env, '/api/strategies/preflight', 'POST', itemFrom(healthyStrategy({ entryConditions: [] })));
  assert.equal(res.response.status, 200);
  assert.equal(res.data.blocked, true);
  assert.equal(res.data.recommendedAction, 'WARN_DEAD_SIGNAL');
  assert.equal(res.data.reason, 'dead_signal');
  assert.ok(res.data.issues.some((i) => i.code === 'EMPTY_RULE'));
  assert.equal(store.data.has('saved_strategies'), false, 'KV 에 아무 키도 쓰지 않는다');
});

test('POST /api/strategies/preflight: 자기 id 갱신은 중복으로 보지 않고, 잘못된 요청은 400, KV 조회 실패는 503', async () => {
  const mine = { id: 'self1', name: '내 전략', category: '기타', strategy: healthyStrategy({ name: '내 전략', sourceUrl: `https://youtu.be/${VIDEO_A}` }) };
  const store = kv({ saved_strategies: JSON.stringify([mine]) });
  const res = await call({ LEARNING_KV: store }, '/api/strategies/preflight', 'POST', mine);
  assert.equal(res.response.status, 200);
  assert.equal(res.data.duplicates.length, 0);
  assert.equal(res.data.blocked, false);
  assert.equal(res.data.recommendedAction, 'REGISTER');

  const bad = await call({ LEARNING_KV: store }, '/api/strategies/preflight', 'POST', { memo: '전략 본문이 없는 요청' });
  assert.equal(bad.response.status, 400);
  assert.equal(bad.data.error, 'missing_strategy');

  const failStore = kv({}, { getFailKeys: ['saved_strategies'] });
  const failed = await call({ LEARNING_KV: failStore }, '/api/strategies/preflight', 'POST', mine);
  assert.equal(failed.response.status, 503);
  assert.equal(failed.data.error, 'library_read_failed');

  const corrupt = kv({ saved_strategies: JSON.stringify({ not: 'array' }) });
  const corruptRes = await call({ LEARNING_KV: corrupt }, '/api/strategies/preflight', 'POST', mine);
  assert.equal(corruptRes.response.status, 503);
  assert.equal(corruptRes.data.error, 'library_corrupt');

  const getOnly = await call({ LEARNING_KV: store }, '/api/strategies/preflight', 'GET');
  assert.equal(getOnly.response.status, 405);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Worker API — POST /api/strategies 게이트 (409 intake_blocked / forceRegister / skipIntakeGate)
// ─────────────────────────────────────────────────────────────────────────────
test('POST /api/strategies: 중복이면 forceRegister 없이 409 intake_blocked, 보관함과 KV 는 불변', async () => {
  const existing = [{ id: 'old', name: '기존 눌림목', category: '기타', strategy: healthyStrategy({ name: '기존 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const seed = JSON.stringify(existing);
  const store = kv({ saved_strategies: seed });
  const env = { LEARNING_KV: store };
  const dupCand = itemFrom(healthyStrategy({ name: '새 눌림목', sourceUrl: `https://www.youtube.com/watch?v=${VIDEO_A}` }), { id: 'new_dup' });

  const res = await call(env, '/api/strategies', 'POST', dupCand);
  assert.equal(res.response.status, 409);
  assert.equal(res.data.ok, false);
  assert.equal(res.data.error, 'intake_blocked');
  assert.equal(res.data.reason, 'duplicate');
  assert.equal(res.data.blocked, true);
  assert.equal(res.data.recommendedAction, 'WARN_DUPLICATE');
  assert.equal(res.data.duplicates[0].id, 'old');
  assert.ok(Array.isArray(res.data.issues));
  assert.ok(res.data.upgradeSuggestion);
  assert.ok(res.data.qualityReport);
  assert.equal(res.data.persisted, false);
  assert.equal(store.data.get('saved_strategies'), seed, '409 이면 KV 쓰기 0건');
});

test('POST /api/strategies: 복원 불가 죽은 신호는 409 intake_blocked(dead_signal), forceRegister:true 면 강제 등록', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const deadCand = itemFrom(healthyStrategy({ name: '빈 규칙 전략', entryConditions: [] }), { id: 'dead1' });

  const blocked = await call(env, '/api/strategies', 'POST', deadCand);
  assert.equal(blocked.response.status, 409);
  assert.equal(blocked.data.error, 'intake_blocked');
  assert.equal(blocked.data.reason, 'dead_signal');
  assert.equal(blocked.data.recommendedAction, 'WARN_DEAD_SIGNAL');
  assert.ok(blocked.data.issues.some((i) => i.code === 'EMPTY_RULE'));
  assert.equal(store.data.has('saved_strategies'), false);

  const forced = await call(env, '/api/strategies', 'POST', { ...deadCand, forceRegister: true });
  assert.equal(forced.response.status, 200);
  assert.equal(forced.data.ok, true);
  assert.equal(forced.data.count, 1);
  assert.equal(forced.data.intakeGate.forced, true);
  assert.equal(forced.data.intakeGate.blocked, true);
  assert.equal(forced.data.intakeGate.action, 'WARN_DEAD_SIGNAL');
  assert.ok(forced.data.qualityReport);
  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].intakeGate.forced, true);
  assert.equal(stored[0].qualityReport.grade, 'QUARANTINE');
  assert.equal(stored[0].qualityReport.validationStatus, 'BLOCKED_UNREPAIRABLE');
});

test('POST /api/strategies: 자동 복원된 죽은 신호는 복원 파라미터로 등록되고 원본·qualityReport 가 보존된다', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({
    name: '죽은 RSI 전략', rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
    stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2, sourceUrl: `https://youtu.be/${VIDEO_A}`,
  }), { id: 'repair1' });

  const res = await call(env, '/api/strategies', 'POST', cand);
  assert.equal(res.response.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.autoUpgraded, true);
  assert.equal(res.data.intakeGate.repaired, true);
  assert.equal(res.data.intakeGate.action, 'REPAIR_AND_REGISTER');
  assert.equal(res.data.intakeGate.grade, 'B');
  assert.equal(res.data.intakeGate.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.equal(res.data.qualityReport.repairs.length >= 6, true);
  assert.equal(res.data.qualityReport.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
  assert.equal(res.data.upgradeSuggestion.before.stopLossPct, 1);
  assert.equal(res.data.upgradeSuggestion.after.stopLossPct, 5);

  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].strategy.stopLossPct, 5);
  assert.equal(stored[0].strategy.sellTargetPct, 8.5);
  assert.equal(stored[0].strategy.takeProfitPct, 16);
  assert.equal(stored[0].strategy.rsiMin, 40);
  assert.equal(stored[0].strategy.rsiMax, 65);
  assert.equal(stored[0].qualityReport.originalParams.stopLossPct, 1);
  assert.equal(stored[0].qualityReport.originalParams.sellTargetPct, 1);
  assert.equal(stored[0].qualityReport.originalParams.takeProfitPct, 2);
  assert.equal(stored[0].autoUpgraded, true);

  // GET 응답에도 검증 메타가 그대로 실린다
  const list = await call(env, '/api/strategies', 'GET');
  assert.equal(list.response.status, 200);
  const got = list.data.strategies.find((x) => x.id === 'repair1');
  assert.ok(got.qualityReport);
  assert.equal(got.intakeGate.grade, 'B');
  assert.equal(got.strategy.stopLossPct, 5);
});

test('POST /api/strategies: skipIntakeGate:true 는 기존 클라이언트 우회(메타 없이 그대로 저장)', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '우회 저장', entryConditions: [] }), { id: 'legacy1', skipIntakeGate: true });
  const res = await call(env, '/api/strategies', 'POST', cand);
  assert.equal(res.response.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.intakeGate, null);
  assert.equal(res.data.qualityReport, null);
  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored[0].qualityReport, undefined);
  assert.equal(stored[0].intakeGate, undefined);
  assert.equal(stored[0].strategy.entryConditions.length, 0);
});

test('POST /api/strategies: forceRegister:true 로 중복을 강제 등록하면 intakeGate.forced 와 qualityReport 가 남는다', async () => {
  const existing = [{ id: 'old', name: '기존 눌림목', category: '기타', strategy: healthyStrategy({ name: '기존 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const store = kv({ saved_strategies: JSON.stringify(existing) });
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '새 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }), { id: 'new_dup2' });
  const res = await call(env, '/api/strategies', 'POST', { ...cand, forceRegister: true });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.count, 2);
  assert.equal(res.data.intakeGate.forced, true);
  assert.equal(res.data.intakeGate.blocked, true);
  assert.equal(res.data.intakeGate.duplicateCount, 1);
  assert.deepEqual(res.data.intakeGate.duplicateIds, ['old']);
});

test('POST /api/strategies: applyUpgrade:false 면 복원 제안만 품질 보고서에 남기고 원본 파라미터로 저장한다', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '원본 유지', stopLossPct: 1 }), { id: 'keep_orig', applyUpgrade: false });
  const res = await call(env, '/api/strategies', 'POST', cand);
  assert.equal(res.response.status, 200);
  assert.equal(res.data.autoUpgraded, false);
  assert.equal(res.data.intakeGate.repaired, true);
  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored[0].strategy.stopLossPct, 1);
  assert.equal(stored[0].qualityReport.repairedParams.stopLossPct, 5);
});

test('DELETE /api/strategies/:id: 중복 건 삭제 후 재점검이 통과하고, 응답이 정규화(deleted·removed)되어 있다', async () => {
  const existing = [{ id: 'old', name: '기존 눌림목', category: '기타', strategy: healthyStrategy({ name: '기존 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }) }];
  const store = kv({ saved_strategies: JSON.stringify(existing) });
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '새 눌림목', sourceUrl: `https://youtu.be/${VIDEO_A}` }), { id: 'new_dup3' });

  const before = await call(env, '/api/strategies/preflight', 'POST', cand);
  assert.equal(before.data.blocked, true);

  const del = await call(env, '/api/strategies/old', 'DELETE');
  assert.equal(del.response.status, 200);
  assert.equal(del.data.ok, true);
  assert.equal(del.data.deleted, true);
  assert.equal(del.data.removed, 'old');
  assert.equal(del.data.id, 'old');
  assert.equal(del.data.count, 0);

  const delAgain = await call(env, '/api/strategies/old', 'DELETE');
  assert.equal(delAgain.response.status, 200);
  assert.equal(delAgain.data.deleted, false);
  assert.equal(delAgain.data.removed, null);

  const after = await call(env, '/api/strategies/preflight', 'POST', cand);
  assert.equal(after.data.blocked, false);
  assert.equal(after.data.duplicates.length, 0);
  assert.equal(after.data.recommendedAction, 'REGISTER');

  const saved = await call(env, '/api/strategies', 'POST', cand);
  assert.equal(saved.response.status, 200);
  assert.equal(saved.data.count, 1);
  assert.equal(saved.data.intakeGate.action, 'REGISTER');
  assert.equal(saved.data.intakeGate.repaired, false);
  assert.equal(saved.data.intakeGate.validationStatus, 'STATIC_VALID_NEEDS_OOS');
});

test('GET /: 입구 게이트 라우트가 엔드포인트 목록에 노출된다', async () => {
  const res = await worker.fetch(request('/'), {});
  const data = await res.json();
  assert.ok(data.endpoints.includes('POST /api/strategies/preflight'));
  assert.ok(data.endpoints.includes('POST /api/strategies'));
  assert.ok(data.endpoints.includes('DELETE /api/strategies/:id'));
});
