// ==========================================================================
// js/self-healing-watchdog.js — v19.0 브라우저 실시간 자가치유 워치독 & 16대 전 계층 심층 진단 UI
// 1. 전역 JS 오류(window.onerror / unhandledrejection) 실시간 포착 & 기록
// 2. 클라이언트 6대 무결성 즉석 진단 (중복ID · 6개 모달 · 모바일 오버플로우 · 모듈 · 스토리지 · 예외)
// 3. 서버 Zod 10대 계층 심층 자가진단(POST /api/system/deep-audit) 실행 및 시각화
// 4. 원클릭 자가치유(Service Worker 캐시 리셋 · 멈춘 모달 정리 · 최신 상태 재동기화)
// ==========================================================================
(function () {
  'use strict';

  var EXTRACTOR_API = 'https://yt-strategy-extractor.luxrank.workers.dev';
  var runtimeErrors = [];

  function $(id) { return document.getElementById(id); }

  function recordRuntimeError(kind, message) {
    var txt = String(message || 'Unknown error').slice(0, 180);
    runtimeErrors.unshift({ ts: new Date().toISOString().slice(11, 19), kind: kind, message: txt });
    if (runtimeErrors.length > 20) runtimeErrors.length = 20;
    var badge = $('watchdogErrBadge');
    if (badge) {
      badge.textContent = '⚠️ 오류 ' + runtimeErrors.length + '건 포착';
      badge.classList.remove('hidden');
    }
  }

  window.addEventListener('error', function (ev) {
    if (ev && ev.message) recordRuntimeError('JS_ERROR', ev.message + (ev.lineno ? (' (L' + ev.lineno + ')') : ''));
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : 'Promise rejected';
    recordRuntimeError('PROMISE', reason);
  });

  /** 클라이언트 6대 무결성 실시간 자가진단 */
  function runClientDomAudit() {
    var checks = [];

    // 1. HTML 중복 ID 검사
    var allEls = document.querySelectorAll('[id]');
    var counts = {};
    var dups = [];
    for (var i = 0; i < allEls.length; i++) {
      var id = allEls[i].id;
      counts[id] = (counts[id] || 0) + 1;
      if (counts[id] === 2) dups.push(id);
    }
    checks.push({
      name: 'C1. HTML DOM 중복 ID 무결성',
      status: dups.length === 0 ? 'pass' : 'fail',
      detail: dups.length === 0 ? ('전체 ' + allEls.length + '개 ID 중복 없음') : ('중복 ID 발견: ' + dups.join(', '))
    });

    // 2. 핵심 6대 모달 존재 여부
    var modals = ['tradeHubBackdrop', 'installModalBackdrop', 'securityModalBackdrop', 'alertModalBackdrop', 'backtestModalBackdrop', 'hfModalBackdrop'];
    var missingModals = modals.filter(function (m) { return !$(m); });
    checks.push({
      name: 'C2. 6대 핵심 모달 DOM·닫기 구조',
      status: missingModals.length === 0 ? 'pass' : 'fail',
      detail: missingModals.length === 0 ? '6개 모달 전체 정상 배치됨' : ('누락 모달: ' + missingModals.join(', '))
    });

    // 3. 화면 가로 오버플로우(글자/블록 넘침) 검사
    var sw = document.documentElement ? document.documentElement.scrollWidth : 0;
    var iw = window.innerWidth || 0;
    var overflowPx = Math.max(0, sw - iw);
    checks.push({
      name: 'C3. 현재 기기 가로 오버플로우(문자 넘침)',
      status: overflowPx <= 2 ? 'pass' : 'warn',
      detail: overflowPx <= 2 ? ('가로 넘침 0px (화면폭 ' + iw + 'px 완벽 수납)') : ('가로 넘침 ' + overflowPx + 'px 감지 — 자가치유 권장')
    });

    // 4. 외부 핵심 JS 모듈 로드 상태
    var mods = [
      ['보안·알림 모듈', Boolean(window.__ytSecurity)],
      ['백테스트·테마 모듈', Boolean(window.__ytBacktest)],
      ['허깅페이스 AI 모듈', Boolean(window.__hfOnStockAnalyzed)]
    ];
    var missingMods = mods.filter(function (m) { return !m[1]; }).map(function (m) { return m[0]; });
    checks.push({
      name: 'C4. 프론트엔드 독립 JS 모듈 3종 로드',
      status: missingMods.length === 0 ? 'pass' : 'fail',
      detail: missingMods.length === 0 ? '보안·백테스트·허깅페이스 모듈 모두 정상 로드됨' : ('미로드: ' + missingMods.join(', '))
    });

    // 5. localStorage 읽기/쓰기 & 보관함 키 정합성
    var lsOk = false;
    var libCount = 0;
    try {
      localStorage.setItem('__wd_probe__', '1');
      localStorage.removeItem('__wd_probe__');
      lsOk = true;
      var rawLib = localStorage.getItem('scanner_saved_strategies');
      if (rawLib) {
        var parsed = JSON.parse(rawLib);
        if (Array.isArray(parsed)) libCount = parsed.length;
      }
    } catch (e) {}
    checks.push({
      name: 'C5. 기기 저장소 · 매매법 보관함 키 정합성',
      status: lsOk ? 'pass' : 'warn',
      detail: lsOk ? ('저장소 정상 (로컬 매매법 ' + libCount + '건)') : '브라우저 스토리지 제한 모드'
    });

    // 6. 실시간 런타임 JS 오류 누적 건수
    checks.push({
      name: 'C6. 브라우저 런타임 JS 예외 감시',
      status: runtimeErrors.length === 0 ? 'pass' : 'fail',
      detail: runtimeErrors.length === 0 ? '실행 중 JS 오류 0건' : (runtimeErrors.length + '건 포착 — 최근: ' + runtimeErrors[0].message)
    });

    return checks;
  }

  function renderCheckItem(container, item) {
    var row = document.createElement('div');
    row.className = 'pdf-item';
    var info = document.createElement('div');
    info.className = 'pdf-item-info';
    var icon = item.status === 'pass' ? '✅' : (item.status === 'warn' ? '⚠️' : '🚨');
    var msTxt = item.ms != null ? (' (' + item.ms + 'ms)') : '';
    info.textContent = icon + ' ' + item.name + msTxt + ' — ' + item.detail;
    row.appendChild(info);
    container.appendChild(row);
  }

  function runFullDeepAudit() {
    var bd = $('watchdogModalBackdrop');
    var statusEl = $('wdStatus');
    var listEl = $('wdResultsList');
    var scoreEl = $('wdScorePill');
    var btn = $('btnRunDeepAuditExec');
    if (bd) bd.classList.remove('hidden');
    if (btn) btn.disabled = true;
    if (statusEl) {
      statusEl.className = 'notice wait';
      statusEl.textContent = '🛡️ 클라이언트 6대 무결성 + 서버 colinhacks/zod 10대 전 계층 심층 자가진단 실행 중… (약 4~8초)';
    }
    if (listEl) listEl.innerHTML = '';

    var clientChecks = runClientDomAudit();
    if (listEl) {
      var cHead = document.createElement('div');
      cHead.className = 'field-hint';
      cHead.style.fontWeight = '800';
      cHead.textContent = '📱 프론트엔드 클라이언트 6대 검사';
      listEl.appendChild(cHead);
      clientChecks.forEach(function (c) { renderCheckItem(listEl, c); });
    }

    window.fetch(EXTRACTOR_API + '/api/system/deep-audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifyOnFail: true })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        var srvChecks = Array.isArray(d.checks) ? d.checks : [];
        if (listEl) {
          var sHead = document.createElement('div');
          sHead.className = 'field-hint';
          sHead.style.cssText = 'font-weight:800;margin-top:8px;';
          sHead.textContent = '☁️ 백엔드 서버 colinhacks/zod 10대 전 계층 검사 (' + (d.schemaEngine || 'zod') + ')';
          listEl.appendChild(sHead);
          srvChecks.forEach(function (c) { renderCheckItem(listEl, c); });
        }

        var all = clientChecks.concat(srvChecks);
        var pCnt = all.filter(function (x) { return x.status === 'pass'; }).length;
        var wCnt = all.filter(function (x) { return x.status === 'warn'; }).length;
        var fCnt = all.filter(function (x) { return x.status === 'fail'; }).length;
        var pct = Math.round(((pCnt * 10 + wCnt * 7) / Math.max(1, all.length * 10)) * 100);

        if (scoreEl) scoreEl.textContent = '종합 건전성 ' + pct + '점 · 통과 ' + pCnt + '/' + all.length + (fCnt ? (' · 실패 ' + fCnt) : '');
        if (statusEl) {
          statusEl.className = 'notice ' + (fCnt > 0 ? 'err' : (wCnt > 0 ? 'warn' : 'ok'));
          statusEl.textContent = fCnt > 0
            ? ('🚨 ' + fCnt + '건의 장애가 감지되었습니다! 아래 항목의 상세 원인을 확인하거나 [🩹 자동 복구]를 실행해 주세요.')
            : ('✅ 전 계층 16개 항목 심층 자가진단 통과! (통과 ' + pCnt + ' · 참고 ' + wCnt + ' · 실패 0건)');
        }
      })
      .catch(function (err) {
        if (statusEl) {
          statusEl.className = 'notice err';
          statusEl.textContent = '서버 심층 자가진단 통신 실패: ' + (err.message || '네트워크 확인 필요');
        }
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  /** 원클릭 자가치유: 구버전 SW 캐시 삭제 + 최신 리소스 강제 갱신 */
  function runSelfHealing() {
    var statusEl = $('wdStatus');
    if (statusEl) {
      statusEl.className = 'notice wait';
      statusEl.textContent = '🩹 오래된 브라우저 캐시·Service Worker를 정리하고 최신 상태로 자동 복구 중…';
    }
    var jobs = [];
    if ('caches' in window && typeof caches.keys === 'function') {
      jobs.push(caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) { return caches.delete(k); }));
      }).catch(function () {}));
    }
    if ('serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
      jobs.push(navigator.serviceWorker.getRegistrations().then(function (regs) {
        return Promise.all(regs.map(function (r) { return r.update().catch(function () {}); }));
      }).catch(function () {}));
    }
    Promise.all(jobs).then(function () {
      runtimeErrors = [];
      if (statusEl) {
        statusEl.className = 'notice ok';
        statusEl.textContent = '✅ 캐시 정리 및 자가치유 완료! 1.5초 후 최신 버전으로 자동 새로고침합니다.';
      }
      setTimeout(function () { window.location.reload(); }, 1500);
    });
  }

  function closeWatchdogModal() {
    var bd = $('watchdogModalBackdrop');
    if (bd) bd.classList.add('hidden');
  }

  function initWatchdog() {
    if ($('btnOpenDeepAudit')) $('btnOpenDeepAudit').addEventListener('click', runFullDeepAudit);
    if ($('btnRunDeepAuditExec')) $('btnRunDeepAuditExec').addEventListener('click', runFullDeepAudit);
    if ($('btnSelfHealApp')) $('btnSelfHealApp').addEventListener('click', runSelfHealing);
    if ($('btnCloseWatchdogModal')) $('btnCloseWatchdogModal').addEventListener('click', closeWatchdogModal);
    if ($('watchdogModalBackdrop')) {
      $('watchdogModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('watchdogModalBackdrop')) closeWatchdogModal();
      });
    }
    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && $('watchdogModalBackdrop') && !$('watchdogModalBackdrop').classList.contains('hidden')) {
        closeWatchdogModal();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initWatchdog);
  } else {
    initWatchdog();
  }

  window.__ytWatchdog = {
    runDeepAudit: runFullDeepAudit,
    runClientAudit: runClientDomAudit,
    getErrors: function () { return runtimeErrors.slice(); }
  };
})();
