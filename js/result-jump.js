// ============================================================================
// js/result-jump.js — v22.8 통합 ‘결과보기 / 이동’ 버튼 헬퍼 (ResultJump)
// - 결과가 나오는 모든 비동기 버튼(분석·스캔·추출·설계·리포트·백테스트·감시·주문)에
//   동일한 결과보기 버튼을 붙이고, 결과가 나오면 그 결과 위치로 즉시 이동시킨다.
// - 상태: idle(아직 결과 없음) → running(⏳ 진행 중…, disabled+aria-busy)
//        → new(✨ 결과보기 NEW · resultSparkle 반짝임) → ready(열람 후)
//        → error(⚠️ 오류 + 사유) — 실패를 성공으로 속이지 않는다.
// - PR #21(.pf-result-btn)의 시각 언어(resultSparkle/resultShimmer)를 그대로 재사용한다.
// - 보안: textContent/createElement 만 사용(innerHTML 금지). 거래·PIN·시크릿 로직과 무관.
// - 안전: 모든 공개 메서드는 try/catch 로 격리되어 앱 로직을 절대 막지 않는다.
// ============================================================================
(function () {
  'use strict';

  var REG = Object.create(null);
  var toastTimer = null;

  function $(sel) {
    if (!sel) return null;
    if (typeof sel === 'string') {
      try { return document.querySelector(sel); } catch (e) { return null; }
    }
    return sel;
  }

  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  }

  function cleanReason(msg) {
    var s = String(msg == null ? '' : msg).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    // [v22.8] 오류 사유의 민감정보(토큰·키·링크·긴 영숫자·헥스·계좌번호 형태) 가리기
    try {
      s = s.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [생략]');
      s = s.replace(/\b(token|api[_-]?key|key|secret|password|passwd|authorization)\s*[=:]\s*\S+/gi, '$1=[생략]');
      s = s.replace(/https?:\/\/\S+/g, '[링크 생략]');
      s = s.replace(/\b[A-Fa-f0-9]{16,}\b/g, '[긴 문자열 생략]');
      s = s.replace(/\b[A-Za-z0-9]{20,}\b/g, '[긴 문자열 생략]');
      s = s.replace(/\b\d[\d\-]{7,}\b/g, '[번호 생략]');
      s = s.replace(/\b[A-Za-z0-9]{2,}[_\-][A-Za-z0-9_\-]{3,}\b/g, '[키/식별자 생략]'); // sk-… · YT_TOKEN 등 구분자 포함 짧은 키
    } catch (e) {}
    if (!s) s = '요청을 처리하지 못했습니다.';
    return s.length > 120 ? (s.slice(0, 117) + '…') : s;
  }

  function toast(message, isError) {
    try {
      var host = document.getElementById('rjToastHost');
      if (!host) {
        host = document.createElement('div');
        host.id = 'rjToastHost';
        host.setAttribute('aria-live', 'polite');
        host.setAttribute('aria-atomic', 'true');
        document.body.appendChild(host);
      }
      while (host.firstChild) host.removeChild(host.firstChild);
      var el = document.createElement('div');
      el.className = 'rj-toast' + (isError ? ' is-error' : '');
      el.setAttribute('role', 'status');
      el.textContent = String(message == null ? '' : message).slice(0, 160);
      host.appendChild(el);
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { try { if (el.parentNode) el.parentNode.removeChild(el); } catch (e) {} }, 3400);
    } catch (e) {}
  }

  function isVisible(el) {
    if (!el) return false;
    try { return !!(el.getClientRects && el.getClientRects().length && (el.offsetWidth || el.offsetHeight)); } catch (e) { return false; }
  }

  function render(entry) {
    var st = entry.state;
    var cfg = entry.cfg;
    var label = cfg.label || '결과보기';
    var name = cfg.name || label;
    var btn = entry.btn, lbl = entry.lbl, badge = entry.badge;
    btn.className = 'btn btn-ghost btn-sm rj-btn is-' + st;
    btn.setAttribute('data-rj-state', st);
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    btn.removeAttribute('title');
    badge.className = 'rj-badge hidden';
    badge.textContent = '';
    if (st === 'idle') {
      lbl.textContent = '📊 ' + label;
      btn.setAttribute('aria-label', name + ' 결과 보기 — 아직 결과가 없습니다');
      if (cfg.hint) btn.title = cfg.hint;
    } else if (st === 'running') {
      lbl.textContent = '⏳ 진행 중…';
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.setAttribute('aria-label', name + ' 결과 처리 중');
    } else if (st === 'new') {
      lbl.textContent = '✨ ' + label;
      badge.className = 'rj-badge rj-new-badge';
      badge.textContent = 'NEW';
      btn.setAttribute('aria-label', name + ' 새 결과 보기');
    } else if (st === 'ready') {
      lbl.textContent = '📊 ' + label;
      btn.setAttribute('aria-label', name + ' 결과 다시 보기');
    } else if (st === 'error') {
      lbl.textContent = '⚠️ ' + label;
      badge.className = 'rj-badge rj-err-badge';
      badge.textContent = '오류';
      btn.title = entry.detail || '오류';
      btn.setAttribute('aria-label', name + ' 오류 결과 보기 — ' + (entry.detail || '오류'));
    }
  }

  function register(cfg) {
    try {
      if (!cfg || !cfg.id) return null;
      if (REG[cfg.id]) return REG[cfg.id]; // 멱등
      var mount = $(cfg.mount);
      if (!mount) return null;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-result-jump', cfg.id);
      var lbl = document.createElement('span');
      lbl.className = 'rj-label';
      var badge = document.createElement('span');
      badge.className = 'rj-badge hidden';
      btn.appendChild(lbl);
      btn.appendChild(badge);
      var entry = { id: cfg.id, cfg: cfg, btn: btn, lbl: lbl, badge: badge, state: 'idle', token: 0, detail: '' };
      REG[cfg.id] = entry;
      btn.addEventListener('click', function (ev) {
        try { if (ev && typeof ev.preventDefault === 'function') ev.preventDefault(); } catch (e) {}
        if (entry.state === 'running') return;
        onClick(entry);
      });
      mount.appendChild(btn);
      render(entry);
      return entry;
    } catch (e) { return null; }
  }

  function start(id) {
    try {
      var e = REG[id];
      if (!e) return null;
      e.token += 1;
      e.detail = '';
      e.state = 'running';
      render(e);
      return e.token;
    } catch (err) { return null; }
  }

  function finish(id, token) {
    try {
      var e = REG[id];
      if (!e) return false;
      if (token == null || token !== e.token) return false; // 늦은(이전) 요청의 응답은 무시
      if (e.state !== 'running') return false;
      e.state = 'new';
      e.detail = '';
      render(e);
      return true;
    } catch (err) { return false; }
  }

  function fail(id, token, msg) {
    try {
      var e = REG[id];
      if (!e) return false;
      if (token == null || token !== e.token) return false;
      if (e.state !== 'running') return false;
      e.state = 'error';
      e.detail = cleanReason(msg);
      render(e);
      return true;
    } catch (err) { return false; }
  }

  function reset(id) {
    try {
      var e = REG[id];
      if (!e) return false;
      e.token += 1; // 진행 중이던 이전 요청의 응답도 무효화
      e.detail = '';
      e.state = 'idle';
      render(e);
      return true;
    } catch (err) { return false; }
  }

  function stateOf(id) {
    return REG[id] ? REG[id].state : null;
  }

  /** 현재 요청 token 이 최신인지 — 핸들러가 늦은 응답으로 결과 DOM/상태를 덮어쓰지 않도록 확인할 때 사용 */
  function isCurrent(id, token) {
    try {
      return Boolean(REG[id] && token != null && REG[id].token === token);
    } catch (e) { return false; }
  }

  function resolveTarget(entry, isError) {
    var cfg = entry.cfg;
    var ref = (isError && cfg.errorTarget) ? cfg.errorTarget : cfg.target;
    var el = null;
    try { el = (typeof ref === 'function') ? ref() : $(ref); } catch (e) { el = null; }
    if (!el && isError && cfg.target) {
      try { el = (typeof cfg.target === 'function') ? cfg.target() : $(cfg.target); } catch (e2) { el = null; }
    }
    if (!el && !isError && cfg.errorTarget) {
      try { el = (typeof cfg.errorTarget === 'function') ? cfg.errorTarget() : $(cfg.errorTarget); } catch (e3) { el = null; }
    }
    return el;
  }

  function scrollScope(el) {
    try {
      if (el.closest) {
        var modal = el.closest('.install-modal, .pf-re-sheet, .alert-nav-sheet');
        if (modal) return modal; // 모달 안에서는 모달 내부만 스크롤(배경 페이지 고정)
      }
    } catch (e) {}
    var p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      try {
        var st = window.getComputedStyle(p);
        if (/(auto|scroll)/.test(st.overflowY || '')) return p;
      } catch (e) {}
      p = p.parentElement;
    }
    return null;
  }

  function scrollToEl(el) {
    var behavior = reducedMotion() ? 'auto' : 'smooth';
    try {
      var r = el.getBoundingClientRect();
      var scope = scrollScope(el);
      if (scope && scope !== document.body && scope !== document.documentElement) {
        var sr = scope.getBoundingClientRect();
        var top = scope.scrollTop + (r.top - sr.top) - 12;
        var max = Math.max(0, scope.scrollHeight - scope.clientHeight);
        top = Math.max(0, Math.min(max, top));
        if (typeof scope.scrollTo === 'function') scope.scrollTo({ top: top, behavior: behavior });
        else scope.scrollTop = top;
      } else {
        var bar = document.querySelector('.topbar');
        var off = (bar ? bar.getBoundingClientRect().height : 0) + 12;
        var y = Math.max(0, window.scrollY + r.top - off);
        try { window.scrollTo({ top: y, behavior: behavior }); } catch (e1) { window.scrollTo(0, y); }
      }
    } catch (e2) {
      try { el.scrollIntoView(); } catch (e3) {}
    }
  }

  function highlight(el) {
    try {
      el.classList.remove('rj-flash');
      void el.offsetWidth; // 애니메이션 재시작
      el.classList.add('rj-flash');
      setTimeout(function () { try { el.classList.remove('rj-flash'); } catch (e) {} }, 2000);
    } catch (e) {}
  }

  function onClick(entry) {
    var cfg = entry.cfg;
    if (entry.state === 'idle') {
      toast(cfg.hint || '먼저 실행 버튼을 눌러 주세요.');
      return;
    }
    if (entry.state === 'running') return;
    var isError = entry.state === 'error';
    var el = resolveTarget(entry, isError);
    if (!el) {
      toast(isError ? ('오류 내용을 표시할 위치를 찾을 수 없습니다. ' + (entry.detail || '')) : '아직 표시할 결과가 없습니다.', isError);
      return; // NEW 유지 — 거짓 열람 처리 금지
    }
    if (!isVisible(el) && cfg.ensureTab && typeof window.__applyAppTab === 'function') {
      try {
        var cur = document.body.getAttribute('data-active-tab');
        if (cur !== cfg.ensureTab) window.__applyAppTab(cfg.ensureTab, false);
      } catch (e) {}
    }
    if (!isVisible(el)) {
      toast(isError ? ('오류 내용을 표시할 수 없습니다. ' + (entry.detail || '')) : (cfg.missing || '아직 표시할 결과가 없습니다.'), isError);
      return; // 이동 실패 시 상태 유지
    }
    scrollToEl(el);
    highlight(el);
    try {
      if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    } catch (e2) {}
    if (isError) {
      toast('오류: ' + (entry.detail || '요청을 처리하지 못했습니다.'), true);
      return; // 오류 상태는 재실행 전까지 유지
    }
    if (entry.state === 'new') {
      entry.state = 'ready';
      render(entry);
    }
    if (typeof cfg.onJump === 'function') { try { cfg.onJump(entry); } catch (e3) {} }
  }

  window.YTResultJump = {
    register: register,
    start: start,
    finish: finish,
    fail: fail,
    reset: reset,
    stateOf: stateOf,
    isCurrent: isCurrent,
    toast: toast,
  };
})();
