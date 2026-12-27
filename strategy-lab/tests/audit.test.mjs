// strategy-lab/tests/audit.test.mjs — 정적 감사(기본값 함정·손익비·RSI 밴드·중복·룩어헤드)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditStrategy, auditLibrary, collapsedFingerprint, riskRewardOf, youtubeIdOf, normalizeKeyText, AUDIT_RULE_REGISTRY } from '../src/audit.mjs';
import { loadSnapshot } from '../src/snapshot.mjs';
import { strategy } from './helpers.mjs';

test('기본값 함정(하한 붕괴) 지문 3개 이상 → collapsed + critical', () => {
  const st = strategy('s1', { rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5, stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2, coreLogic: 'RSI 5~10 구간 매수', entryConditions: ['RSI 5~10 구간에서 매수'], exitConditions: ['1% 익절, 1% 손절'] });
  const cf = collapsedFingerprint(st);
  assert.equal(cf.collapsed, true);
  assert.ok(cf.count >= 3);
  const r = auditStrategy(st);
  const codes = r.issues.map((i) => i.code);
  for (const c of ['COLLAPSED_LOWER_BOUND', 'STOP_LOSS_EQ_1', 'DEFAULT_TRIAD_1_1_2', 'TARGET_EQ_STOP', 'RSI_BAND_IMPOSSIBLE', 'MA_RULE_DEFAULT_MISMATCH']) {
    assert.ok(codes.includes(c), `missing ${c}`);
  }
  assert.ok(r.counts.critical >= 2);
});

test('정상 전략(손익비 1.7, RSI 40~65, 이평 근거) → critical/high 0', () => {
  const st = strategy('s2');
  const r = auditStrategy(st);
  assert.equal(r.counts.critical, 0);
  assert.equal(r.counts.high, 0);
  assert.equal(r.riskReward.rr1, 1.7);
  assert.ok(r.riskReward.breakevenWinRatePct > 30 && r.riskReward.breakevenWinRatePct < 45);
});

test('손익비 역전(tp1<sl)은 RR_BELOW_1, 최종<1차는 TP_FINAL_BELOW_TP1', () => {
  const r = auditStrategy(strategy('s3', { stopLossPct: 6, sellTargetPct: 4, takeProfitPct: 3 }));
  const codes = r.issues.map((i) => i.code);
  assert.ok(codes.includes('RR_BELOW_1'));
  assert.ok(codes.includes('TP_FINAL_BELOW_TP1'));
});

test('RSI 밴드 역전·협소 검출', () => {
  assert.ok(auditStrategy(strategy('s4', { rsiMin: 70, rsiMax: 40 })).issues.some((i) => i.code === 'RSI_BAND_INVERTED'));
  assert.ok(auditStrategy(strategy('s5', { rsiMin: 40, rsiMax: 58 })).issues.some((i) => i.code === 'RSI_BAND_NARROW'));
});

test('룩어헤드·재도장 문구 검출, 안전 문구("다음 봉 시가 매수")는 오탐 없음', () => {
  const bad = auditStrategy(strategy('s6', { entryConditions: ['당일 종가 확인 후 당일 종가 매수'] }));
  assert.ok(bad.issues.some((i) => i.code === 'LOOKAHEAD_PHRASE'));
  const repaint = auditStrategy(strategy('s7', { entryConditions: ['리페인팅 지표 사용'] }));
  assert.ok(repaint.issues.some((i) => i.code === 'LOOKAHEAD_PHRASE'));
  const safe = auditStrategy(strategy('s8', { entryConditions: ['신호 발생 후 다음 봉 시가에 매수'] }));
  assert.ok(!safe.issues.some((i) => i.code === 'LOOKAHEAD_PHRASE'));
});

test('분봉 전략은 일봉 프록시 경고', () => {
  const r = auditStrategy(strategy('s9', { timeframe: '5분봉 단타', isDay: true }));
  assert.ok(r.issues.some((i) => i.code === 'INTRADAY_TIMEFRAME_DAILY_PROXY'));
});

test('중복: 같은 유튜브 URL·같은 이름은 그룹으로 집계', () => {
  const a = strategy('d1', { name: '전략 A', sourceUrl: 'https://www.youtube.com/watch?v=AAAAAAAAAAA' });
  const b = strategy('d2', { name: '전략 A ', sourceUrl: 'https://youtu.be/AAAAAAAAAAA' });
  const c = strategy('d3', { name: '전략 C', sourceUrl: 'https://www.youtube.com/watch?v=CCCCCCCCCCC' });
  const lib = auditLibrary([a, b, c]);
  assert.equal(lib.duplicates.bySourceUrl.length, 1);
  assert.equal(lib.duplicates.byName.length, 1);
  assert.equal(youtubeIdOf('https://youtu.be/AAAAAAAAAAA'), 'AAAAAAAAAAA');
  assert.equal(normalizeKeyText('전략 A '), normalizeKeyText('전략a'));
  const rep = lib.reports.find((r) => r.strategyId === 'd1');
  assert.ok(rep.issues.some((i) => i.code === 'DUPLICATE_SOURCE_URL'));
  const repC = lib.reports.find((r) => r.strategyId === 'd3');
  assert.ok(!repC.issues.some((i) => i.code === 'DUPLICATE_SOURCE_URL'));
});

test('Arena 레드팀 반영: 무손절 명시 모순·지표 대리·동적 청산 덮어쓰기', () => {
  const noStop = auditStrategy(strategy('n1', { stopLossPct: 10, coreLogic: 'OBV 신고치 돌파', exitConditions: ['OBV가 무너지면 청산(가격 손절 없음)'] }));
  assert.ok(noStop.issues.some((i) => i.code === 'EXPLICIT_NO_STOP_CONFLICT' && i.severity === 'critical'));
  assert.ok(noStop.issues.some((i) => i.code === 'INDICATOR_LOGIC_PROXY'));
  assert.equal(noStop.riskReward.verified, false, '무손절 명시 전략의 RR은 verified=false');
  const dyn = auditStrategy(strategy('n2', { exitConditions: ['하이킨아시 색상 전환 시 청산'], coreLogic: 'MACD 추세 추종' }));
  assert.ok(dyn.issues.some((i) => i.code === 'DYNAMIC_EXIT_OVERWRITE'));
  assert.ok(dyn.issues.some((i) => i.code === 'INDICATOR_LOGIC_PROXY'));
  const clean = auditStrategy(strategy('n3'));
  assert.equal(clean.riskReward.verified, true);
  assert.equal(clean.riskReward.applicable, true);
});

test('감사 규칙 레지스트리: 모든 코드가 등록되고 심각도·합계가 일치', async () => {
  const snap = await loadSnapshot();
  const lib = auditLibrary(snap.strategies);
  assert.equal(lib.registryCheck.ok, true, JSON.stringify(lib.registryCheck));
  assert.equal(lib.registryCheck.unknownCodes.length, 0);
  assert.equal(lib.registryCheck.totalsMatch, true);
  for (const [code, meta] of Object.entries(AUDIT_RULE_REGISTRY)) {
    assert.ok(['critical', 'high', 'warn', 'info'].includes(meta.severity), code);
    assert.ok(meta.desc.length > 3, code);
  }
  for (const code of Object.keys(lib.codeCounts)) assert.ok(AUDIT_RULE_REGISTRY[code], `unregistered code ${code}`);
});

test('라이브 스냅샷 120건 전수 감사 — 기대한 규모', async () => {
  const snap = await loadSnapshot();
  assert.equal(snap.strategies.length, 120);
  const lib = auditLibrary(snap.strategies);
  assert.equal(lib.total, 120);
  assert.ok(lib.codeCounts.COLLAPSED_LOWER_BOUND >= 80);
  assert.ok(lib.codeCounts.STOP_LOSS_EQ_1 >= 80);
  assert.ok(lib.codeCounts.RSI_BAND_IMPOSSIBLE >= 70);
  assert.ok(lib.deadSignalStrategies >= 70);
  assert.equal(lib.reports.length, 120);
  assert.ok(riskRewardOf({ stopLossPct: 5, sellTargetPct: 10, takeProfitPct: 20 }, 'KR').breakevenWinRatePct > 30);
});
