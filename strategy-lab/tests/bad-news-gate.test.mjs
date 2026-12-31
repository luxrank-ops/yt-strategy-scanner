// strategy-lab/tests/bad-news-gate.test.mjs — 공시·악재 확인 fail-closed 게이트 (2026-12-31)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyDisclosure, evaluateBadNewsGate, applyBadNewsGate, describeBadNewsGate,
  DISCLOSURE_RULES, SEVERITY_LABEL,
} from '../src/bad-news-gate.mjs';

test('규칙표: 자본잠식은 해제·해소 공시를 제외하고, 공개매수 critical·합병/분할 major 를 포함한다', () => {
  assert.ok(DISCLOSURE_RULES.length >= 6);
  assert.equal(classifyDisclosure('자본잠식 해제').severity, 'none');
  assert.equal(classifyDisclosure('자본 잠식 해소 공시').severity, 'none');
  assert.equal(classifyDisclosure('자본잠식 결정').severity, 'major');
  assert.equal(classifyDisclosure('공개매수 신고서 제출').severity, 'critical');
  assert.equal(classifyDisclosure('공개매수 결과 보고서').severity, 'none');
  assert.equal(classifyDisclosure('회사합병 결정').severity, 'major');
  assert.equal(classifyDisclosure('종속회사 합병 결정').severity, 'none');
  assert.equal(classifyDisclosure('주식분할 결정').severity, 'major');
  assert.equal(classifyDisclosure('매매거래정지 해제').severity, 'none');
  assert.equal(classifyDisclosure('매매거래정지').severity, 'major');
  assert.equal(classifyDisclosure('횡령 혐의 무혐의').severity, 'none');
  assert.equal(classifyDisclosure('배임·횡령 혐의 발생').severity, 'critical');
  assert.equal(classifyDisclosure('오늘의 시황').severity, 'none');
  assert.equal(classifyDisclosure('').matched, false);
  assert.equal(SEVERITY_LABEL.critical, '중대 악재');
});

test('fail-closed: checked=false 또는 하위 조회 하나라도 실패면 badNewsChecked=false', () => {
  const unchecked = evaluateBadNewsGate({ titles: [], checked: false });
  assert.equal(unchecked.badNewsChecked, false);
  assert.equal(unchecked.watchReason, '지정 여부 미확인');

  // 공시 조회는 성공했어도 KIND 지정목록 하위 조회가 실패 → 확인 미완료
  const kindFail = evaluateBadNewsGate({
    titles: ['오늘의 시황'], checked: true,
    subChecks: { disclosureLookup: true, kindDesignation: false },
  });
  assert.equal(kindFail.badNewsChecked, false);
  assert.equal(kindFail.kindChecked, false);

  // 하위 조회 목록이 비어 있거나(확인 미제시) 누락·null 이면 미확인(fail-closed)
  const noSub = evaluateBadNewsGate({ titles: [], checked: true });
  assert.equal(noSub.badNewsChecked, false);
  const missingSub = evaluateBadNewsGate({ titles: [], checked: true, subChecks: { disclosureLookup: true } });
  assert.equal(missingSub.badNewsChecked, true); // 제시된 하위 조회가 모두 true면 확인 완료
  const subFail = evaluateBadNewsGate({ titles: [], checked: true, subChecks: { disclosureLookup: true, kindDesignation: null } });
  assert.equal(subFail.badNewsChecked, false);

  const allOk = evaluateBadNewsGate({ titles: ['오늘의 시황'], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } });
  assert.equal(allOk.badNewsChecked, true);
  assert.equal(allOk.watchReason, null);
  assert.equal(allOk.badNewsSeverity, 'none');
});

test('진입 검토 강등: 미확인 → 관망(지정 여부 미확인), major/medium → 관망(악재 확인 필요), critical → 제외(중대 악재)', () => {
  const cand = { actionLabel: '진입 검토 가능(갭 확인 전)', panicClass: 'candidate', panicClassLabel: '후보' };

  const gUnchecked = evaluateBadNewsGate({ titles: [], checked: false });
  const d1 = applyBadNewsGate(cand, gUnchecked);
  assert.equal(d1.actionLabel, '관망(지정 여부 미확인)');
  assert.equal(d1.panicClass, 'watch');
  assert.equal(d1.degraded, true);
  assert.equal(d1.reason, 'not_checked_fail_closed');

  const gMajor = evaluateBadNewsGate({ titles: ['자본잠식 결정'], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } });
  const d2 = applyBadNewsGate(cand, gMajor);
  assert.equal(d2.actionLabel, '관망(악재 확인 필요)');
  assert.equal(d2.panicClass, 'watch');
  assert.equal(d2.reason, 'bad_news');

  const gCritical = evaluateBadNewsGate({ titles: ['공개매수 신고'], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } });
  const d3 = applyBadNewsGate(cand, gCritical);
  assert.equal(d3.actionLabel, '제외(중대 악재)');
  assert.equal(d3.panicClass, 'excluded');

  const gClean = evaluateBadNewsGate({ titles: ['자본잠식 해제'], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } });
  const d4 = applyBadNewsGate(cand, gClean);
  assert.equal(d4.actionLabel, '진입 검토 가능(갭 확인 전)');
  assert.equal(d4.panicClass, 'candidate');
  assert.equal(d4.degraded, false);

  // 진입 검토가 아닌 라벨(관찰 등)은 건드리지 않는다
  const other = applyBadNewsGate({ actionLabel: '관찰', panicClass: 'watch' }, gMajor);
  assert.equal(other.actionLabel, '관찰');
  assert.equal(other.degraded, false);
});

test('멱등: 등급 재계산 뒤 같은 게이트를 다시 적용해도 강등이 유지된다(실행 순서 의존 제거)', () => {
  const gMajor = evaluateBadNewsGate({ titles: ['회사합병 결정'], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } });
  const once = applyBadNewsGate({ actionLabel: '진입 검토 가능(갭 확인 전)', panicClass: 'candidate' }, gMajor);
  const twice = applyBadNewsGate(once, gMajor);
  assert.deepEqual(twice, once);
  const gUnchecked = evaluateBadNewsGate({ titles: [], checked: true, subChecks: { kindDesignation: false } });
  const u1 = applyBadNewsGate({ actionLabel: '진입 검토 가능(갭 확인 전)', panicClass: 'candidate' }, gUnchecked);
  assert.deepEqual(applyBadNewsGate(u1, gUnchecked), u1);
  // critical 은 이미 제외된 라벨에도 유지
  const gCrit = evaluateBadNewsGate({ titles: ['배임·횡령 혐의'], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } });
  const c1 = applyBadNewsGate({ actionLabel: '관망(악재 확인 필요)', panicClass: 'watch' }, gCrit);
  assert.equal(c1.actionLabel, '제외(중대 악재)');
});

test('describeBadNewsGate: 공간·리포트 표시용 요약', () => {
  assert.match(describeBadNewsGate(evaluateBadNewsGate({ checked: false })), /지정 여부 미확인/);
  assert.match(describeBadNewsGate(evaluateBadNewsGate({ titles: ['매매거래정지'], checked: true })), /악재 확인 필요/);
  assert.match(describeBadNewsGate(evaluateBadNewsGate({ titles: ['공개매수 신고'], checked: true })), /^제외/);
  assert.match(describeBadNewsGate(evaluateBadNewsGate({ titles: [], checked: true })), /지정 여부 미확인/);
  assert.match(describeBadNewsGate(evaluateBadNewsGate({ titles: [], checked: true, subChecks: { disclosureLookup: true, kindDesignation: true } })), /악재 없음\(조회 완료\)/);
});
