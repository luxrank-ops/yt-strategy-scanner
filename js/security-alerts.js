// ==========================================================================
// js/security-alerts.js — 개인 PIN 보안 잠금 · panva/jose JWT 자동 인증 모듈 (v14.0)
// 1. window.fetch 투명 인터셉터로 yt-strategy-extractor 모든 요청에 Bearer JWT 자동 첨부
// 2. 서버에서 401(auth_required) 반환 시 프리미엄 스페이셜 글래스 PIN 잠금 화면 자동 표시
// 3. 상단 앱바 [🔐 보안 잠금] 버튼으로 PIN 최초 등록 / 변경 / 즉시 잠금 / 잠금 해제 지원
// ==========================================================================
(function () {
  'use strict';

  var EXTRACTOR_HOST = 'yt-strategy-extractor.luxrank.workers.dev';
  var EXTRACTOR_API = 'https://' + EXTRACTOR_HOST;
  var TOKEN_LS_KEY = 'yt_scanner_auth_jwt_v14';

  var authState = {
    enabled: false,
    unlocked: true,
    lockedUntil: null,
    engine: 'panva/jose@6.x'
  };

  function getStoredToken() {
    try { return localStorage.getItem(TOKEN_LS_KEY) || ''; } catch (e) { return ''; }
  }
  function setStoredToken(tok) {
    try {
      if (tok) localStorage.setItem(TOKEN_LS_KEY, String(tok));
      else localStorage.removeItem(TOKEN_LS_KEY);
    } catch (e) {}
  }

  /* ── 1. window.fetch 투명 인증 인터셉터 (기존 코드 무변경으로 전체 API 보호!) ── */
  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function (input, init) {
      var urlStr = '';
      try {
        urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      } catch (e) {}

      var isExtractorCall = urlStr.indexOf(EXTRACTOR_HOST) >= 0;
      var nextInit = init ? Object.assign({}, init) : {};

      if (isExtractorCall) {
        var tok = getStoredToken();
        if (tok) {
          var headers = new Headers(nextInit.headers || (typeof input !== 'string' && input && input.headers ? input.headers : undefined));
          if (!headers.has('Authorization')) {
            headers.set('Authorization', 'Bearer ' + tok);
          }
          nextInit.headers = headers;
        }
      }

      return origFetch(input, isExtractorCall ? nextInit : init).then(function (res) {
        if (isExtractorCall && res && res.status === 401 && urlStr.indexOf('/api/auth/') < 0) {
          authState.enabled = true;
          authState.unlocked = false;
          updateSecurityBadge();
          openSecurityModal('unlock');
        }
        return res;
      });
    };
  }

  /* ── 2. UI 헬퍼 ── */
  function $(id) { return document.getElementById(id); }

  function setSecMsg(type, msg) {
    var el = $('secModalStatus');
    if (!el) return;
    if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
    el.className = 'notice ' + (type || 'ok');
    el.textContent = msg;
  }

  function updateSecurityBadge() {
    var btn = $('btnSecurityLock');
    var label = $('secLockLabel');
    if (!btn || !label) return;
    if (!authState.enabled) {
      label.textContent = '보안 설정';
      btn.classList.remove('ok', 'warn');
      btn.title = '개인 PIN 잠금 및 서버 JWT 보안 설정';
    } else if (authState.unlocked) {
      label.textContent = '보안 ON';
      btn.classList.add('ok');
      btn.classList.remove('warn');
      btn.title = '보안 잠금 활성 및 인증됨 (클릭해 관리/즉시 잠금)';
    } else {
      label.textContent = '잠금됨';
      btn.classList.add('warn');
      btn.classList.remove('ok');
      btn.title = 'PIN을 입력해 잠금을 해제해 주세요';
    }
  }

  function openSecurityModal(mode) {
    var bd = $('securityModalBackdrop');
    if (!bd) return;
    setSecMsg('', '');

    var unlockPane = $('secUnlockPane');
    var setupPane = $('secSetupPane');
    var managePane = $('secManagePane');
    var titleEl = $('secModalTitle');
    var closeBtn = $('btnCloseSecModal');

    var targetMode = mode;
    if (!targetMode) {
      if (!authState.enabled) targetMode = 'setup';
      else if (!authState.unlocked) targetMode = 'unlock';
      else targetMode = 'manage';
    }

    if (unlockPane) unlockPane.classList.toggle('hidden', targetMode !== 'unlock');
    if (setupPane) setupPane.classList.toggle('hidden', targetMode !== 'setup');
    if (managePane) managePane.classList.toggle('hidden', targetMode !== 'manage');

    if (titleEl) {
      if (targetMode === 'unlock') titleEl.textContent = '🔐 개인 보안 잠금 해제';
      else if (targetMode === 'setup') titleEl.textContent = '🛡️ 개인 PIN 보안 잠금 설정';
      else titleEl.textContent = '🔐 보안 잠금 관리 (활성 중)';
    }
    if (closeBtn) closeBtn.classList.remove('hidden');

    bd.classList.remove('hidden');
    setTimeout(function () {
      var focusEl = targetMode === 'unlock' ? $('secUnlockPin') : (targetMode === 'setup' ? $('secNewPin') : $('secChangePin'));
      if (focusEl && focusEl.focus) focusEl.focus();
    }, 60);
  }

  function closeSecurityModal() {
    var bd = $('securityModalBackdrop');
    if (bd) bd.classList.add('hidden');
  }

  /* ── 3. 서버 보안 API 호출 ── */
  function checkAuthStatus(autoPrompt) {
    if (!origFetch) return;
    var headers = {};
    var tok = getStoredToken();
    if (tok) headers['Authorization'] = 'Bearer ' + tok;

    origFetch(EXTRACTOR_API + '/api/auth/status', { headers: headers, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.ok) return;
        authState.enabled = Boolean(d.enabled);
        authState.unlocked = Boolean(d.unlocked);
        authState.lockedUntil = d.lockedUntil || null;
        if (d.authEngine) authState.engine = d.authEngine;
        updateSecurityBadge();
        if (autoPrompt && authState.enabled && !authState.unlocked) {
          openSecurityModal('unlock');
        }
      })
      .catch(function () {});
  }

  function handleSetupPin() {
    var p1 = String($('secNewPin') ? $('secNewPin').value : '').trim();
    var p2 = String($('secNewPinConfirm') ? $('secNewPinConfirm').value : '').trim();
    if (p1.length < 4 || p1.length > 20) {
      setSecMsg('warn', '보안 PIN은 4자 이상 20자 이하로 입력해 주세요.');
      return;
    }
    if (p1 !== p2) {
      setSecMsg('err', '두 번 입력한 PIN이 일치하지 않습니다.');
      return;
    }
    setSecMsg('wait', 'PBKDF2 해싱 및 panva/jose JWT 보안 키 생성 중…');
    window.fetch(EXTRACTOR_API + '/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: p1 })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (d.token) setStoredToken(d.token);
        authState.enabled = true;
        authState.unlocked = true;
        updateSecurityBadge();
        if ($('secNewPin')) $('secNewPin').value = '';
        if ($('secNewPinConfirm')) $('secNewPinConfirm').value = '';
        setSecMsg('ok', d.message || '🔐 보안 잠금이 활성화되었습니다!');
        setTimeout(closeSecurityModal, 1100);
      })
      .catch(function (err) {
        setSecMsg('err', err.message || '보안 설정에 실패했습니다.');
      });
  }

  function handleUnlockPin() {
    var pin = String($('secUnlockPin') ? $('secUnlockPin').value : '').trim();
    if (!pin) {
      setSecMsg('warn', '설정해 둔 PIN을 입력해 주세요.');
      return;
    }
    setSecMsg('wait', '보안 PIN 검증 및 JWT 세션 발급 중…');
    origFetch(EXTRACTOR_API + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pin })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (d.token) setStoredToken(d.token);
        authState.enabled = Boolean(d.enabled);
        authState.unlocked = true;
        updateSecurityBadge();
        if ($('secUnlockPin')) $('secUnlockPin').value = '';
        setSecMsg('ok', '🔓 잠금이 해제되었습니다! 클라우드 데이터를 새로고침합니다.');
        setTimeout(function () {
          closeSecurityModal();
          if ($('btnRefreshTradeCenter')) $('btnRefreshTradeCenter').click();
          if ($('libRefreshBtn')) $('libRefreshBtn').click();
        }, 700);
      })
      .catch(function (err) {
        setSecMsg('err', err.message || 'PIN 인증 실패');
      });
  }

  function handleChangePin() {
    var cur = String($('secManageCurPin') ? $('secManageCurPin').value : '').trim();
    var next = String($('secChangePin') ? $('secChangePin').value : '').trim();
    if (!cur || next.length < 4) {
      setSecMsg('warn', '현재 PIN과 새 PIN(4자 이상)을 모두 입력해 주세요.');
      return;
    }
    setSecMsg('wait', '새 PIN으로 안전하게 변경 중…');
    window.fetch(EXTRACTOR_API + '/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPin: cur, pin: next })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (d.token) setStoredToken(d.token);
        if ($('secManageCurPin')) $('secManageCurPin').value = '';
        if ($('secChangePin')) $('secChangePin').value = '';
        setSecMsg('ok', '✅ PIN이 안전하게 변경되었습니다. (기존 다른 기기 세션 자동 만료)');
      })
      .catch(function (err) {
        setSecMsg('err', err.message || 'PIN 변경 실패');
      });
  }

  function handleDisableLock() {
    var cur = String($('secManageCurPin') ? $('secManageCurPin').value : '').trim();
    if (!cur) {
      setSecMsg('warn', '잠금을 해제하려면 먼저 현재 PIN을 입력해 주세요.');
      return;
    }
    setSecMsg('wait', '현재 PIN 확인 및 잠금 해제 중…');
    window.fetch(EXTRACTOR_API + '/api/auth/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPin: cur })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function () {
        setStoredToken('');
        authState.enabled = false;
        authState.unlocked = true;
        updateSecurityBadge();
        if ($('secManageCurPin')) $('secManageCurPin').value = '';
        setSecMsg('ok', '🔓 개인 보안 잠금이 완전히 해제되었습니다.');
        setTimeout(closeSecurityModal, 900);
      })
      .catch(function (err) {
        setSecMsg('err', err.message || '잠금 해제 실패');
      });
  }

  function handleLockNow() {
    setStoredToken('');
    authState.unlocked = false;
    updateSecurityBadge();
    openSecurityModal('unlock');
    setSecMsg('ok', '🔒 현재 기기를 즉시 잠갔습니다.');
  }

  /* ── 4. 이벤트 바인딩 ── */
  function initSecurityModule() {
    if ($('btnSecurityLock')) $('btnSecurityLock').addEventListener('click', function () { openSecurityModal(); });
    if ($('btnCloseSecModal')) $('btnCloseSecModal').addEventListener('click', closeSecurityModal);
    if ($('securityModalBackdrop')) {
      $('securityModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('securityModalBackdrop')) closeSecurityModal();
      });
    }
    if ($('btnSecSetupConfirm')) $('btnSecSetupConfirm').addEventListener('click', handleSetupPin);
    if ($('btnSecUnlockConfirm')) $('btnSecUnlockConfirm').addEventListener('click', handleUnlockPin);
    if ($('secUnlockPin')) {
      $('secUnlockPin').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); handleUnlockPin(); }
      });
    }
    if ($('btnSecChangeConfirm')) $('btnSecChangeConfirm').addEventListener('click', handleChangePin);
    if ($('btnSecDisableConfirm')) $('btnSecDisableConfirm').addEventListener('click', handleDisableLock);
    if ($('btnSecLockNow')) $('btnSecLockNow').addEventListener('click', handleLockNow);

    /* ── 5. v15.0 텔레그램 알림 & 5분 Cron 자동감시 UI 컨트롤러 ── */
    function setAlertMsg(type, msg) {
      var el = $('alertModalStatus');
      if (!el) return;
      if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
      el.className = 'notice ' + (type || 'ok');
      el.textContent = msg;
    }

    function refreshAlertModalData() {
      window.fetch(EXTRACTOR_API + '/api/alerts/config', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || !d.ok) return;
          var lbl = $('alertNavLabel');
          var btn = $('btnAlertConfig');
          if (lbl && btn) {
            lbl.textContent = d.configured ? '알림 ON' : '실시간 알림';
            btn.classList.toggle('ok', Boolean(d.configured));
          }
          var sum = $('alertCronSummary');
          if (sum) {
            var last = d.lastCronRun;
            var lastTxt = last
              ? ('최근 자동감시: ' + String(last.kst || last.ts || '').slice(0, 19).replace('T', ' ') + (last.skipped ? (' (장 외 대기)') : (' · 가상 ' + (last.checkedPaper || 0) + '건 / C안 ' + (last.checkedRules || 0) + '건 점검, 발동 ' + (last.triggeredCount || 0) + '건')))
              : '아직 실행된 감시 기록이 없습니다. 아래 [지금 즉시 감시 실행]으로 테스트해 보세요.';
            sum.textContent = '📡 ' + (d.cronSchedule || '평일 5분 자동감시') + ' | 텔레그램: ' + (d.configured ? ('연동됨 (' + (d.maskedChatId || 'OK') + ')') : '미연동') + ' | ' + lastTxt;
          }
          var list = $('alertHistoryList');
          if (list) {
            list.innerHTML = '';
            (d.history || []).slice(0, 6).forEach(function (it) {
              var row = document.createElement('div');
              row.className = 'pdf-item';
              var info = document.createElement('div');
              info.className = 'pdf-item-info';
              info.textContent = (it.delivered ? '✅ ' : '📝 ') + '[' + (it.tag || 'ALERT') + '] ' + (it.message || '') + (it.note ? (' (' + it.note + ')') : '');
              row.appendChild(info);
              list.appendChild(row);
            });
          }
        })
        .catch(function () {});
    }

    function openAlertModal() {
      var bd = $('alertModalBackdrop');
      if (!bd) return;
      setAlertMsg('', '');
      bd.classList.remove('hidden');
      refreshAlertModalData();
    }
    function closeAlertModal() {
      var bd = $('alertModalBackdrop');
      if (bd) bd.classList.add('hidden');
    }

    if ($('btnAlertConfig')) $('btnAlertConfig').addEventListener('click', openAlertModal);
    if ($('btnCloseAlertModal')) $('btnCloseAlertModal').addEventListener('click', closeAlertModal);
    if ($('alertModalBackdrop')) {
      $('alertModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('alertModalBackdrop')) closeAlertModal();
      });
    }
    if ($('btnSaveAlertCfg')) {
      $('btnSaveAlertCfg').addEventListener('click', function () {
        var tok = String($('tgBotTokenInput') ? $('tgBotTokenInput').value : '').trim();
        var cid = String($('tgChatIdInput') ? $('tgChatIdInput').value : '').trim();
        if (!tok || !cid) { setAlertMsg('warn', 'Bot Token과 Chat ID를 모두 입력해 주세요.'); return; }
        setAlertMsg('wait', 'AES-GCM 암호화 저장 중…');
        window.fetch(EXTRACTOR_API + '/api/alerts/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ botToken: tok, chatId: cid, enabled: true })
        })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
          .then(function (d) {
            if ($('tgBotTokenInput')) $('tgBotTokenInput').value = '';
            setAlertMsg('ok', d.message || '저장 완료!');
            refreshAlertModalData();
          })
          .catch(function (err) { setAlertMsg('err', err.message || '저장 실패'); });
      });
    }
    if ($('btnSendTestAlert')) {
      $('btnSendTestAlert').addEventListener('click', function () {
        setAlertMsg('wait', '텔레그램 테스트 메시지 발송 중…');
        window.fetch(EXTRACTOR_API + '/api/alerts/test', { method: 'POST' })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
          .then(function (d) {
            setAlertMsg('ok', d.message || '테스트 알림 발송 성공!');
            refreshAlertModalData();
          })
          .catch(function (err) { setAlertMsg('err', err.message || '발송 실패'); });
      });
    }
    if ($('btnRunCronNow')) {
      $('btnRunCronNow').addEventListener('click', function () {
        setAlertMsg('wait', '보유 가상 포지션 및 C안 예약 규칙 실시간 시세 감시 실행 중…');
        window.fetch(EXTRACTOR_API + '/api/alerts/run-now', { method: 'POST' })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
          .then(function (d) {
            setAlertMsg('ok', d.message || '즉시 감시 완료!');
            refreshAlertModalData();
            if ($('btnRefreshTradeCenter')) $('btnRefreshTradeCenter').click();
          })
          .catch(function (err) { setAlertMsg('err', err.message || '감시 실행 실패'); });
      });
    }

    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape') {
        if ($('alertModalBackdrop') && !$('alertModalBackdrop').classList.contains('hidden')) closeAlertModal();
        if ($('securityModalBackdrop') && !$('securityModalBackdrop').classList.contains('hidden')) closeSecurityModal();
      }
    });

    checkAuthStatus(true);
    setTimeout(refreshAlertModalData, 900);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSecurityModule);
  } else {
    initSecurityModule();
  }

  window.__ytSecurity = {
    openModal: openSecurityModal,
    refreshStatus: checkAuthStatus
  };
})();
