// tests/strategy-category.test.mjs — [v22.19] 자동 카테고리 오분류 수리·memo 방어·OOS 게이트 클라이언트 미러
import test from 'node:test';
import assert from 'node:assert/strict';
import category from '../js/strategy-category.js';

const { determineAutoCategory, safeMemoText, notesText, classifyOosGate, applyLocalQuarantine } = category;

// 실제 보관함에 저장된 두 전략(2026-12-28·12-30)의 형태 그대로 — LLM 기본값 rsiMin 30 / rsiMax 70 / maRule PRICE_NEAR_MA20.
const TD9 = {
  name: '톰 디마크 TD 9 주식 일봉 스윙 전략',
  summary: '오늘 종가가 4봉 전 종가보다 낮은 상태가 9번 이어지면 TD 9로 인식하고 완성된 캔들 종가에 매수하여 10일선 위 마감 시 청산하는 톰 디마크 매매전략.',
  market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, volumeRatio: 1, buyBandPct: 2,
  stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16, timeframe: '일봉 스윙',
  coreLogic: '전설적인 헤지펀드 자문가 톰 디마크의 TD 9 지표를 활용하여, 주가가 연속적으로 하락해 변곡점에 도달했을 때 매수하고 10일선 회복 또는 10봉 경과 시 청산하는 전략입니다.',
  entryConditions: ['오늘 종가가 4봉 전 종가보다 낮게 마감하는 카운트가 9번 연속으로 이어져 TD 9가 완성될 것'],
  exitConditions: ['종가가 10일 이동평균선 위로 마감하면 해당 종가에 청산할 것'],
};

const LIVERMORE = {
  name: '제시 리버모어 피라미딩 전략',
  summary: '박스권 돌파 시 자산의 10%를 먼저 매수하고 수익이 날 때마다 20%, 30%, 40%를 추가 매수(불타기)하는 추세추종 매매법입니다.',
  market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, volumeRatio: 1, buyBandPct: 2,
  stopLossPct: 10, sellTargetPct: 17, takeProfitPct: 30.6, timeframe: '일봉 스윙',
  coreLogic: '보조지표 없이 가격과 거래량만 활용하여, 박스권을 큰 거래량과 함께 돌파하는 순간 초기 진입 후 상승 추세에 따라 비중을 늘려가는 불타기(피라미딩) 전략입니다.',
  entryConditions: ['가격이 오래 갇혀 있던 박스를 큰 거래량과 함께 뚫는 순간 자산의 10%만 먼저 매수'],
  exitConditions: ['마지막 매수가에서 10% 아래로 내려올 때 전부 매도(손절)'],
};

test('RSI 미사용 전략(TD 9)이 LLM 기본값 rsiMin 30·rsiMax 70 때문에 RSI/과매도로 오분류되지 않는다', () => {
  const cat = determineAutoCategory(TD9, '차트 위에 9뜰때 다 매수했더니 43전 43승', [{ title: '메모', text: '9번 연속 하락 카운트' }]);
  assert.equal(cat, '눌림목/스윙');
  assert.notEqual(cat, 'RSI/과매도');
});

test('RSI 미사용 전략(리버모어·박스 돌파)이 RSI/과매도가 아니라 추세/이평선으로 분류된다', () => {
  const cat = determineAutoCategory(LIVERMORE, '소액으로도 가능한 피라미딩 매매법, 주식으로 2조를 번 슈퍼개미의 비법', []);
  assert.equal(cat, '추세/이평선');
  assert.notEqual(cat, 'RSI/과매도');
});

test('RSI 키워드가 원문에 실제로 있는 전략만 RSI/과매도로 분류한다', () => {
  assert.equal(determineAutoCategory({
    name: 'RSI 과매도 평균회귀', summary: 'RSI 30 이하 과매도 구간에서 양봉 반전을 확인한다.',
    maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, timeframe: '일봉 스윙',
  }, 'RSI 과매도 매매법', []), 'RSI/과매도');
  // 숫자 파라미터만 있고 키워드가 없는 전략은 RSI/과매도가 아니다
  const noKeyword = determineAutoCategory({ name: '조용한 전략', summary: '천천히 오르는 종목을 모읍니다.', rsiMin: 30, rsiMax: 70, timeframe: '일봉 스윙' }, '', []);
  assert.notEqual(noKeyword, 'RSI/과매도');
});

test('단타 전략과 빈 전략 폴백은 기존 규칙을 유지한다', () => {
  assert.equal(determineAutoCategory({ name: '시초가 갭 단타', timeframe: '분봉', rsiMin: 30, rsiMax: 70 }, '', []), '⚡ 단타 매매법');
  assert.equal(determineAutoCategory({ isDayTrading: true, name: '무언가', rsiMin: 30, rsiMax: 70 }, '', []), '⚡ 단타 매매법');
  assert.equal(determineAutoCategory({ name: '무기명', timeframe: '일봉 스윙', maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70 }, '', []), '눌림목/스윙');
  assert.equal(determineAutoCategory({ name: '무기명', timeframe: '월봉', maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70 }, '', []), '기타');
});

test('memo 가 객체·객체 배열이어도 [object Object] 가 되지 않는다', () => {
  assert.equal(safeMemoText({ title: '제목', text: '본문 메모' }), '본문 메모');
  assert.equal(safeMemoText([{ text: '첫 메모' }, { message: '둘째 메모' }]), '첫 메모 둘째 메모');
  assert.equal(notesText([{ id: 'n1', title: '영상 메모', text: '박스 상단 돌파 시 매수', method: 'title' }]), '박스 상단 돌파 시 매수');
  const memo = notesText([{ id: 'n1', title: '영상 메모', text: '메모 본문' }]) || safeMemoText(LIVERMORE.summary);
  assert.equal(memo.includes('[object Object]'), false);
  // 이전 코드: [{...}].join('\n') === '[object Object]' 이었음을 재현
  assert.equal([{ text: 'x' }].join('\n'), '[object Object]');
});

test('classifyOosGate: 서버 evaluateOosGate 와 같은 판정(ADOPT/HOLD/FAIL)을 낸다', () => {
  const good = { ok: true, trades: 32, entryDays: 24, winRate: 54.5, pf: 1.42, pf2x: 1.18, expectancyR: 0.21, mdd: -9.8, foldsPositive: 3 };
  assert.equal(classifyOosGate(good).verdict, 'ADOPT');
  assert.equal(classifyOosGate(good).quarantine, false);

  const weak = { ...good, pf: 1.09, pf2x: 1.02 };
  assert.equal(classifyOosGate(weak).verdict, 'HOLD');
  assert.equal(classifyOosGate(weak).quarantine, true);
  assert.deepEqual(classifyOosGate(weak).reasonCodes, ['OOS_PF_BELOW_MIN']);

  const fail = { ...good, pf: 1.3, pf2x: 0.92 };
  assert.equal(classifyOosGate(fail).verdict, 'FAIL');
  assert.ok(classifyOosGate(fail).reasonCodes.includes('OOS_PF2X_NOT_ABOVE_1'));

  assert.equal(classifyOosGate({ ok: false, error: 'timeout', timedOut: true }).verdict, 'HOLD');
  assert.deepEqual(classifyOosGate({ ok: false, error: 'timeout', timedOut: true }).reasonCodes, ['OOS_TIMEOUT']);
  assert.equal(classifyOosGate(null).verdict, 'HOLD');
  assert.deepEqual(classifyOosGate(null).reasonCodes, ['OOS_MISSING']);
  // 구형 Worker 응답(지표 없음) → 미검증 HOLD
  assert.equal(classifyOosGate({ ok: true, status: 'ok' }).verdict, 'HOLD');
  assert.equal(classifyOosGate({ ...good, trades: 3, entryDays: 2 }).verdict, 'HOLD');
});

test('applyLocalQuarantine: 로컬 항목도 [HOLD·관찰] 접두·카테고리·observationOnly 로 격리한다', () => {
  const gate = classifyOosGate({ ok: true, trades: 32, entryDays: 24, pf: 1.09, pf2x: 1.02 });
  const item = { id: 'x', name: '테스트 전략', category: '눌림목/스윙', strategy: { name: '테스트 전략' } };
  applyLocalQuarantine(item, gate);
  assert.equal(item.name, '[HOLD·관찰] 테스트 전략');
  assert.equal(item.category, 'HOLD·관찰');
  assert.equal(item.observationOnly, true);
  assert.equal(item.executionPolicy.observationOnly, true);
  assert.equal(item.strategy.observationOnly, true);
  // ADOPT 면 아무것도 바꾸지 않는다
  const passItem = { name: '통과', category: '기타', strategy: {} };
  applyLocalQuarantine(passItem, classifyOosGate({ ok: true, trades: 32, entryDays: 24, pf: 1.42, pf2x: 1.18 }));
  assert.equal(passItem.name, '통과');
  assert.equal(passItem.category, '기타');
  assert.equal(passItem.observationOnly, undefined);
});
