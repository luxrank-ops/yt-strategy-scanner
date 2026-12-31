// strategy-lab/src/bad-news-gate.mjs — 공시·악재 확인 fail-closed 게이트
// 2026-12-31 TD9 고도화 반영: 첨부 `TD9 백테스트 세부 코드`의 fetch_bad_news.py 규칙·fail-closed 원칙을
// 저장소에 공시/악재 확인 모듈이 없어 독립 유틸로 이식했다.
//
// 원칙 1(fail-closed): 공시 조회가 성공해도 하위 조회(KIND 지정목록 등)가 하나라도 실패·미확인이면
//   `bad_news_checked` 는 false 다. 확인되지 않은 것은 통과가 아니며, 진입 검토 종목은
//   '관망(지정 여부 미확인)'으로 강등한다.
// 원칙 2(해제·해소 공시 제외): 자본잠식 해제·거래정지 해제 같은 '해소' 공시는 악재로 잡지 않는다.
// 원칙 3(가격 결정 이벤트): 공개매수는 critical(제외), 합병·분할 결정은 major(관망)로 규칙표에 포함.
// 원칙 4(멱등): 등급 재계산이 악재 강등을 덮어쓰지 않도록, 재계산 뒤에도 같은 게이트를 다시 적용하면
//   같은 결과가 나온다(applyBadNewsGate 는 순수 함수·멱등).
//
// 순수 모듈(네트워크·KV 없음). 공시 제목 배열만 받아 판정한다.

/** 심각도 순위(클수록 위험) */
export const SEVERITY_RANK = Object.freeze({ none: 0, medium: 1, major: 2, critical: 3 });

/** 심각도 한글 라벨 */
export const SEVERITY_LABEL = Object.freeze({
  none: '해당 없음', medium: '주의', major: '악재', critical: '중대 악재',
});

/**
 * 공시 제목 규칙표: [항목, 심각도, 포함 정규식, 제외 정규식]
 * 제외 정규식은 '해제·해소·결과·종료·철회' 등 악재가 아닌 공시를 걸러낸다.
 */
export const DISCLOSURE_RULES = Object.freeze([
  Object.freeze({ category: '자본잠식', severity: 'major', include: /자본잠식/, exclude: /해제|해소/ }),
  Object.freeze({ category: '공개매수', severity: 'critical', include: /공개매수(신고|공고|개시|신청)/, exclude: /결과|종료|철회/ }),
  Object.freeze({ category: '합병·분할', severity: 'major', include: /(합병|분할)결정|합병계약체결/, exclude: /종속회사|자회사|철회/ }),
  Object.freeze({ category: '횡령·배임', severity: 'critical', include: /횡령|배임/, exclude: /혐의없음|무혐의|해제/ }),
  Object.freeze({ category: '거래정지·관리종목', severity: 'major', include: /매매거래정지|거래정지|관리종목|투자주의환기종목/, exclude: /해제|해소/ }),
  Object.freeze({ category: '영업정지', severity: 'major', include: /영업정지|영업중단/, exclude: /해제|종료|재개/ }),
  Object.freeze({ category: '상장폐지', severity: 'critical', include: /상장폐지|상장적격성/, exclude: /해제|철회|사유발생|우려/ }),
  Object.freeze({ category: '유상증자·전환사채', severity: 'medium', include: /유상증자|전환사채|신주인수권부사채|교환사채/, exclude: /철회|취소|청약률|발행가액확정/ }),
]);

/** 공시 제목 정규화: 공백 제거(‘자본 잠식’ 같은 띄어쓰기 변형 대응) */
export function normalizeDisclosureTitle(title) {
  return String(title || '').replace(/\s+/g, '');
}

/**
 * 공시 제목 1건 분류.
 * @returns {{matched:boolean, category:string|null, severity:'none'|'medium'|'major'|'critical', label:string, matches:Array}}
 */
export function classifyDisclosure(title) {
  const text = normalizeDisclosureTitle(title);
  const matches = [];
  if (text) {
    for (const rule of DISCLOSURE_RULES) {
      if (rule.include.test(text) && !(rule.exclude && rule.exclude.test(text))) {
        matches.push({ category: rule.category, severity: rule.severity });
      }
    }
  }
  if (!matches.length) {
    return { matched: false, category: null, severity: 'none', label: SEVERITY_LABEL.none, matches: [] };
  }
  matches.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  const worst = matches[0];
  return { matched: true, category: worst.category, severity: worst.severity, label: SEVERITY_LABEL[worst.severity], matches };
}

/**
 * 악재 확인 게이트(fail-closed).
 * @param {object} input
 * @param {string[]} [input.titles] 공시 제목 목록(최근 N일)
 * @param {boolean} [input.checked] 공시 조회 자체가 성공했는지
 * @param {object} [input.subChecks] 하위 조회별 성공 여부 예: { disclosureLookup: true, kindDesignation: true }
 *   목록이 비어 있거나 하나라도 true 가 아니면(누락·false·미확인 포함) 확인 미완료 → bad_news_checked=false.
 * @returns {object} badNewsSeverity, badNewsLabel, badNewsFlags, badNewsChecked, kindChecked, watchReason
 */
export function evaluateBadNewsGate({ titles = [], checked = false, subChecks = {} } = {}) {
  const list = Array.isArray(titles) ? titles : [];
  const flags = [];
  let worst = 'none';
  for (const title of list) {
    const c = classifyDisclosure(title);
    if (c.matched) {
      flags.push(c.category);
      if (SEVERITY_RANK[c.severity] > SEVERITY_RANK[worst]) worst = c.severity;
    }
  }
  const subEntries = subChecks && typeof subChecks === 'object' ? Object.entries(subChecks) : [];
  // fail-closed: 하위 조회 목록이 비어 있거나(확인 항목 미제시) 하나라도 true 가 아니면 확인 미완료.
  const allSubOk = subEntries.length > 0 && subEntries.every(([, ok]) => ok === true);
  const badNewsChecked = checked === true && allSubOk;
  const kindChecked = Object.prototype.hasOwnProperty.call(subChecks || {}, 'kindDesignation')
    ? subChecks.kindDesignation === true : null;
  const watchReason = worst === 'critical' ? null
    : (worst === 'major' || worst === 'medium') ? '악재 확인 필요'
      : (!badNewsChecked ? '지정 여부 미확인' : null);
  return {
    badNewsSeverity: worst,
    badNewsLabel: SEVERITY_LABEL[worst],
    badNewsFlags: flags,
    badNewsChecked,
    kindChecked,
    watchReason,
    failClosed: true,
  };
}

/**
 * 진입 검토 라벨에 게이트 결과를 반영(등급 재계산 뒤에도 다시 호출해 강등을 보존).
 * 순수·멱등: 같은 게이트로 두 번 적용해도 결과가 같다.
 * @param {object} candidate {actionLabel, panicClass, panicClassLabel}
 * @param {object} gate evaluateBadNewsGate() 결과
 */
export function applyBadNewsGate(candidate = {}, gate = {}) {
  const actionLabel = String(candidate.actionLabel || '');
  const sev = gate.badNewsSeverity || 'none';
  const checked = gate.badNewsChecked === true;
  const base = {
    actionLabel,
    panicClass: candidate.panicClass ?? null,
    panicClassLabel: candidate.panicClassLabel ?? null,
    degraded: false,
    reason: null,
  };
  const examinable = actionLabel.startsWith('진입 검토') || actionLabel.startsWith('관망(') || actionLabel.startsWith('제외(');
  if (!examinable) return base;
  if (sev === 'critical') {
    return { ...base, actionLabel: '제외(중대 악재)', panicClass: 'excluded', panicClassLabel: '제외',
      degraded: true, reason: 'critical_news' };
  }
  // 이미 '제외'로 강등된 라벨은 더 약한 게이트로 덮어쓰지 않는다(강등 보존).
  if (actionLabel.startsWith('제외(')) return base;
  if (sev === 'major' || sev === 'medium') {
    return { ...base, actionLabel: '관망(악재 확인 필요)', panicClass: 'watch', panicClassLabel: '관망',
      degraded: true, reason: 'bad_news' };
  }
  if (!checked) {
    // Unchecked sub-checks (e.g. KIND designation lookup failed) are watch, never a pass.
    if (actionLabel === '관망(악재 확인 필요)') return base; // 더 강한 악재 강등 유지
    return { ...base, actionLabel: '관망(지정 여부 미확인)', panicClass: 'watch', panicClassLabel: '관망',
      degraded: true, reason: 'not_checked_fail_closed' };
  }
  return base;
}

/** 게이트 결과 요약 한 줄(공간·리포트 표시용) */
export function describeBadNewsGate(gate = {}) {
  const sev = gate.badNewsSeverity || 'none';
  const flags = (gate.badNewsFlags || []).join('·');
  if (sev === 'critical') return `제외 · ${flags || '중대 악재'}`;
  if (sev === 'major' || sev === 'medium') return `악재 확인 필요 · ${flags}`;
  if (gate.badNewsChecked !== true) return '지정 여부 미확인 (확인 미완료 — 통과 아님)';
  return '악재 없음(조회 완료)';
}
