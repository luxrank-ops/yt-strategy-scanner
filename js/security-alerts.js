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
          /* [v22.12] 미니앱 WebView fetch 브리지가 Headers 인스턴스를 보존하지 않을 수 있어
             평문 객체 헤더로 Authorization + 보조 헤더 X-Yt-Auth 를 함께 보낸다.
             (app.py 프록시가 Authorization 이 비면 X-Yt-Auth 를 Authorization 으로 받는다) */
          var srcHeaders = nextInit.headers || (typeof input !== 'string' && input && input.headers ? input.headers : null);
          var plain = {};
          if (srcHeaders) {
            try {
              if (typeof srcHeaders.forEach === 'function') {
                srcHeaders.forEach(function (v, k) { plain[k] = v; });
              } else {
                Object.keys(srcHeaders).forEach(function (k) { plain[k] = srcHeaders[k]; });
              }
            } catch (e) {}
          }
          var hasAuth = false;
          Object.keys(plain).forEach(function (k) { if (String(k).toLowerCase() === 'authorization') hasAuth = true; });
          if (!hasAuth) {
            plain['Authorization'] = 'Bearer ' + tok;
            plain['X-Yt-Auth'] = 'Bearer ' + tok;
          }
          nextInit.headers = plain;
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

  /* [v22.8] 🧭 통합 ‘결과보기’ 버튼(ResultJump) 안전 래퍼 */
  function rjStart(id) { try { return (window.YTResultJump && typeof window.YTResultJump.start === 'function') ? window.YTResultJump.start(id) : null; } catch (e) { return null; } }
  function rjFinish(id, token) { try { if (window.YTResultJump && typeof window.YTResultJump.finish === 'function') return window.YTResultJump.finish(id, token); } catch (e) {} return false; }
  function rjFail(id, token, msg) { try { if (window.YTResultJump && typeof window.YTResultJump.fail === 'function') return window.YTResultJump.fail(id, token, msg); } catch (e) {} return false; }
  function rjIsCurrent(id, token) { try { return Boolean(window.YTResultJump && typeof window.YTResultJump.isCurrent === 'function' && window.YTResultJump.isCurrent(id, token)); } catch (e) { return false; } }
  function rjReset(id) { try { if (window.YTResultJump && typeof window.YTResultJump.reset === 'function') return window.YTResultJump.reset(id); } catch (e) {} return false; }
  function rjStartExclusive(id, group) {
    try { (group || []).forEach(function (x) { if (x !== id) rjReset(x); }); } catch (e) {}
    return rjStart(id);
  }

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
    if (tok) { headers['Authorization'] = 'Bearer ' + tok; headers['X-Yt-Auth'] = 'Bearer ' + tok; }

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
          /* [v22.12] 잠금 해제 직후 열려 있는 KIS 잔고 영역을 바로 다시 조회한다. */
          if (window.__ytKisBridge && typeof window.__ytKisBridge.refreshBalance === 'function') { try { window.__ytKisBridge.refreshBalance(); } catch (e) {} }
          /* [v22.14] 잠금 해제 직후 한투 실계좌 보유종목(#kisLivePositionsPanel)도 바로 다시 조회한다. */
          if (window.__ytKisBridge && typeof window.__ytKisBridge.refreshLivePositions === 'function') { try { window.__ytKisBridge.refreshLivePositions(); } catch (e) {} }
          /* [v22.17] 잠금 해제 직후 📜 체결·손익 내역(#tradeHistorySection · 실전/페이퍼 캔들)도 바로 다시 조회한다. */
          if (window.__ytKisBridge && typeof window.__ytKisBridge.refreshTradeHistory === 'function') { try { window.__ytKisBridge.refreshTradeHistory(); } catch (e) {} }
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

    var alertRefreshSeq = 0;
    function refreshAlertModalData() {
      var reqSeq = ++alertRefreshSeq;
      window.fetch(EXTRACTOR_API + '/api/alerts/config', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (reqSeq !== alertRefreshSeq) return;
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
          var historyKey = '';
          try { historyKey = JSON.stringify((d.history || []).slice(0, 6)); } catch (e) { historyKey = ''; }
          if (list && historyKey && list.getAttribute('data-history-key') === historyKey) {
            /* 같은 이력의 중복 응답은 다시 그리지 않아 클릭 중 DOM 이탈·깜빡임을 막는다 */
            return;
          }
          if (list) {
            list.innerHTML = '';
            list.setAttribute('data-history-key', historyKey);
            (d.history || []).slice(0, 6).forEach(function (it, idx) {
              var row = document.createElement('div');
              row.className = 'pdf-item alert-history-item';
              row.setAttribute('role', 'button');
              row.setAttribute('tabindex', '0');
              row.setAttribute('aria-haspopup', 'dialog');
              row.setAttribute('data-alert-index', String(idx));
              row.setAttribute('data-alert-tag', String((it && it.tag) || 'ALERT'));
              var info = document.createElement('div');
              info.className = 'pdf-item-info';
              var fullText = (it.delivered ? '✅ ' : '📝 ') + '[' + (it.tag || 'ALERT') + '] ' + (it.message || '') + (it.note ? (' (' + it.note + ')') : '');
              info.textContent = fullText;
              row.appendChild(info);
              var kind = classifyAlert(it).kind;
              var affordance = document.createElement('span');
              affordance.className = 'alert-item-affordance';
              affordance.setAttribute('aria-hidden', 'true');
              affordance.textContent = alertAffordanceText(kind) + ' ›';
              row.appendChild(affordance);
              row.setAttribute('aria-label', '알림 ' + fullText + ' — 눌러서 이동할 기능 선택');
              row.addEventListener('click', function (ev) {
                if (ev && ev.preventDefault) ev.preventDefault();
                openAlertNavPicker(it, row);
              });
              row.addEventListener('keydown', function (ev) {
                if (ev && (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar')) {
                  if (ev.preventDefault) ev.preventDefault();
                  openAlertNavPicker(it, row);
                }
              });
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
      var hist = $('alertHistoryList');
      if (hist) { hist.innerHTML = ''; hist.removeAttribute('data-history-key'); } /* 새 이력 로딩 전 이전 행 잔상·중복 재렌더 방지 */
      bd.classList.remove('hidden');
      refreshAlertModalData();
    }
    function closeAlertModal() {
      var navBd = $('alertNavBackdrop');
      if (navBd && !navBd.classList.contains('hidden')) closeAlertNavPicker(false);
      var bd = $('alertModalBackdrop');
      if (bd) bd.classList.add('hidden');
    }

    /* ── 6. v22.6 알림 결과 항목 클릭 → 이동 대상 선택 바텀시트 ── */
    var alertPickerCtx = null;
    var alertPickerTrigger = null;

    function alertSafeText(v, maxLen) {
      var s = String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim();
      if (maxLen && s.length > maxLen) s = s.slice(0, maxLen - 1) + '…';
      return s;
    }

    function normalizeAlertCode(v) {
      return String(v || '').trim().toUpperCase().replace(/\.(KS|KQ)$/, '');
    }

    function classifyAlert(it) {
      var tag = alertSafeText(it && it.tag ? it.tag : 'ALERT', 60) || 'ALERT';
      var message = String((it && it.message) || '').replace(/\r/g, '');
      var tagUpper = tag.toUpperCase();
      var kind = 'other';
      if (/FVG/i.test(tagUpper) || /FVG\s*(3단계|시장\s*구조)/i.test(message)) kind = 'fvg';
      else if (tagUpper === 'TEST' || /실시간\s*알림\s*테스트/.test(message)) kind = 'test';
      else if (/STOP_LOSS|TAKE_PROFIT|(^|_)EXIT|POSITION|VIRTUAL|AUTO_TP|AUTO_SL|PAPER/.test(tagUpper) || /가상\s*자동\s*(익절|손절)|가상\s*포지션/.test(message)) kind = 'position';
      else if (/ENTRY_SIGNAL|C안|RULE|TARGET_HIT|STOP_WARNING|SIGNAL/.test(tagUpper) || /C안\s*(매수권|목표가|손절가|예약)/.test(message)) kind = 'rule';
      return { tag: tag, message: message, kind: kind };
    }

    function extractAlertEntity(it) {
      var msg = String((it && it.message) || '').replace(/\r/g, '');
      var name = '';
      var code = '';
      var strategyName = '';
      var items = [];
      var lines = msg.split('\n');
      lines.forEach(function (rawLine) {
        var line = String(rawLine || '').replace(/^\s*\d+\.\s*/, '').trim();
        if (!line) return;
        var m = line.match(/(?:종목\s*[:：]\s*)?([^\n()\[\]:：]{1,32}?)\s*\(\s*([0-9]{6}|[A-Z]{2,5}(?:\.[A-Z]{1,2})?)\s*\)/);
        if (!m) return;
        var nm = String(m[1] || '').replace(/^종목\s*[:：]\s*/, '').trim();
        var cd = normalizeAlertCode(m[2]);
        if (!nm || /^[\d\s.,:：-]+$/.test(nm)) return;
        if (/^(KST|FVG|MSS|SNR|RSI|ATR|MA60|TP|SL|ETF)$/i.test(cd)) return;
        items.push({ name: nm, code: cd });
      });
      var explicit = msg.match(/종목\s*[:：]\s*([^\n(]{1,32}?)\s*\(\s*([0-9]{6}|[A-Z]{2,5}(?:\.[A-Z]{1,2})?)\s*\)/);
      if (explicit) {
        name = String(explicit[1] || '').trim();
        code = normalizeAlertCode(explicit[2]);
      } else if (items.length) {
        name = items[0].name;
        code = items[0].code;
      }
      var sm = msg.match(/전략\s*[:：]\s*([^\n]+)/);
      if (sm) {
        strategyName = String(sm[1] || '').trim();
        if (strategyName.length > 80) strategyName = strategyName.slice(0, 80);
      }
      return { name: name, code: code, strategyName: strategyName, items: items };
    }

    function entityLabel(entity) {
      if (!entity) return '';
      if (entity.name && entity.code) return entity.name + ' (' + entity.code + ')';
      if (entity.name) return entity.name;
      if (entity.code) return entity.code;
      return '';
    }

    function buildAlertShortTitle(cls, entity) {
      var entTxt = entityLabel(entity);
      if (entTxt) return entTxt;
      if (cls.kind === 'test') return '텔레그램 알림 테스트';
      if (cls.kind === 'fvg') return 'FVG 16시 리포트';
      if (cls.kind === 'rule') return 'C안 예약 규칙 알림';
      if (cls.kind === 'position') return '가상 포지션 알림';
      var first = String(cls.message || '').split('\n')[0] || '';
      first = first.replace(/^[^\[]*\[/, '').replace(/\].*$/, '').trim();
      return alertSafeText(first || cls.tag, 48) || cls.tag;
    }

    function alertAffordanceText(kind) {
      if (kind === 'rule') return '규칙·종목 보기';
      if (kind === 'fvg') return 'FVG 리포트';
      if (kind === 'test') return '설정 확인';
      if (kind === 'position') return '포지션 보기';
      return '이동';
    }

    function buildAlertDestinations(kind, entity) {
      var list = [];
      function add(id, label, sub, recommended) {
        list.push({ id: id, label: label, sub: sub || '', recommended: Boolean(recommended) });
      }
      var entTxt = entityLabel(entity);
      if (kind === 'rule') {
        add('c_rule', '🎯 C안 매수권·예약 규칙 보기', entTxt ? (entTxt + ' 예약 규칙 강조') : 'C안 예약 규칙·감시 현황', true);
        if (entity.code || entity.name) add('stock_detail', '📈 종목 상세·차트 보기', entTxt, false);
        if (entity.strategyName) add('library', '📚 전략 보관함에서 찾기', entity.strategyName, false);
        add('paper_position', '💼 가상 포지션 현황', 'B안 가상 시드 보유 종목', false);
      } else if (kind === 'fvg') {
        add('fvg_report', '📊 FVG 3단계 리포트 보기', entTxt ? (entTxt + ' 카드 강조') : '16시 시장 구조 자동 리포트', true);
        if (entity.code || entity.name) add('stock_detail', '📈 종목 상세 보기', entTxt, false);
        add('scanner_results', '🔎 스캐너 결과 목록', '매매법 스캔 결과 종목 보기', false);
      } else if (kind === 'position') {
        add('paper_position', '💼 가상 포지션·보유 현황', entTxt ? (entTxt + ' 보유 현황 강조') : 'B안 가상 시드 보유 종목', true);
        if (entity.code || entity.name) add('stock_detail', '📈 종목 상세·차트 보기', entTxt, false);
        add('c_rule', '🎯 C안 매수권·예약 규칙 보기', 'C안 예약 규칙·감시 현황', false);
      } else if (kind === 'test') {
        add('telegram_settings', '🔔 텔레그램 알림 설정 확인', 'Bot Token · Chat ID · 자동감시 상태', true);
        add('paper_position', '💼 가상 포지션·감시 현황', 'B안 가상 시드 보유 종목', false);
        add('c_rule', '🎯 C안 매수권·예약 규칙 보기', 'C안 예약 규칙·감시 현황', false);
      } else {
        add('scanner_results', '🔎 매매법 스캐너 결과 열기', '실종목 스캔 결과 목록', false);
        add('paper_position', '💼 가상 포지션 현황', 'B안 가상 시드 보유 종목', false);
        add('telegram_settings', '🔔 텔레그램 알림 설정', 'Bot Token · Chat ID · 자동감시 상태', false);
      }
      return list;
    }

    function showAlertNavToast(message) {
      var text = String(message || '').trim();
      if (!text) return;
      try {
        var host = document.getElementById('alertNavToastHost');
        if (!host) {
          host = document.createElement('div');
          host.id = 'alertNavToastHost';
          host.setAttribute('aria-live', 'polite');
          host.setAttribute('aria-atomic', 'true');
          document.body.appendChild(host);
        }
        while (host.firstChild) host.removeChild(host.firstChild);
        var el = document.createElement('div');
        el.className = 'alert-nav-toast';
        el.setAttribute('role', 'status');
        el.textContent = text;
        host.appendChild(el);
        setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 3200);
      } catch (e) {}
    }

    function applyAlertTab(tab) {
      try {
        if (typeof window.__applyAppTab === 'function') window.__applyAppTab(tab, false);
      } catch (e) {}
    }

    function clearAlertHighlights() {
      var olds = document.querySelectorAll('.alert-nav-highlight');
      Array.prototype.forEach.call(olds, function (el) { try { el.classList.remove('alert-nav-highlight'); } catch (e) {} });
    }

    function scrollAndHighlight(el, block) {
      if (!el) return false;
      clearAlertHighlights();
      try { el.classList.add('alert-nav-highlight'); } catch (e) {}
      try {
        if (el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: block || 'center' });
      } catch (e) {
        try { if (el.scrollIntoView) el.scrollIntoView(); } catch (e2) {}
      }
      setTimeout(function () { try { el.classList.remove('alert-nav-highlight'); } catch (e) {} }, 4200);
      return true;
    }

    function matchRowByEntity(container, entity) {
      if (!container) return null;
      var rows = container.children ? Array.prototype.slice.call(container.children) : [];
      var wantCode = normalizeAlertCode(entity && entity.code);
      var wantName = String((entity && entity.name) || '').trim().toLowerCase();
      for (var i = 0; i < rows.length; i++) {
        var raw = String(rows[i].textContent || '');
        var low = raw.toLowerCase();
        if (wantCode && raw.toUpperCase().indexOf(wantCode) >= 0) return rows[i];
        if (wantName && wantName.length >= 2 && low.indexOf(wantName) >= 0) return rows[i];
      }
      return null;
    }

    function findCardsByEntity(container, selector, entity) {
      if (!container) return null;
      var cards = container.querySelectorAll ? Array.prototype.slice.call(container.querySelectorAll(selector)) : [];
      var wantCode = normalizeAlertCode(entity && entity.code);
      var wantName = String((entity && entity.name) || '').trim().toLowerCase();
      for (var i = 0; i < cards.length; i++) {
        var raw = String(cards[i].textContent || '');
        var low = raw.toLowerCase();
        if (wantCode && raw.toUpperCase().indexOf(wantCode) >= 0) return cards[i];
        if (wantName && wantName.length >= 2 && low.indexOf(wantName) >= 0) return cards[i];
      }
      return null;
    }

    function closestAlertBox(el, selector) {
      try { return el && el.closest ? el.closest(selector) : null; } catch (e) { return null; }
    }

    function navigateAlertDestination(destId, ctx) {
      var entity = (ctx && ctx.entity) || {};
      var label = entityLabel(entity);
      if (destId === 'c_rule') {
        applyAlertTab('portfolio');
        setTimeout(function () {
          var list = $('autoRulesList');
          var box = closestAlertBox(list, '.sa-ind-item') || $('tradeControlCenter');
          var row = matchRowByEntity(list, entity);
          scrollAndHighlight(row || box || $('tradeControlCenter'), 'center');
          if (list && !list.querySelector('.pdf-item') && $('btnRefreshTradeCenter')) {
            try { $('btnRefreshTradeCenter').click(); } catch (e) {}
          }
          showAlertNavToast(label ? (label + ' C안 매수권·예약 규칙을 확인합니다') : 'C안 매수권·예약 규칙을 확인합니다');
        }, 60);
        return;
      }
      if (destId === 'paper_position') {
        applyAlertTab('portfolio');
        setTimeout(function () {
          var list = $('paperPositionsList');
          var box = closestAlertBox(list, '.sa-ind-item') || $('tradeControlCenter');
          var row = matchRowByEntity(list, entity);
          scrollAndHighlight(row || box || $('tradeControlCenter'), 'center');
          showAlertNavToast(label ? (label + ' 가상 포지션 현황을 확인합니다') : '가상 포지션 현황을 확인합니다');
        }, 60);
        return;
      }
      if (destId === 'stock_detail') {
        var bridge = window.__ytAlertNavBridge;
        var res = null;
        if (bridge && typeof bridge.openStockByTicker === 'function') {
          try { res = bridge.openStockByTicker(entity.code, entity.name); } catch (e) { res = null; }
        }
        if (res && res.opened) {
          showAlertNavToast((res.name || label || '종목') + ' 상세·차트를 열었습니다');
          return;
        }
        applyAlertTab('scan');
        setTimeout(function () {
          var card = findCardsByEntity($('resultList'), '.stock-card', entity);
          if (card) {
            scrollAndHighlight(card, 'center');
            showAlertNavToast(label ? (label + ' 스캔 결과 카드를 확인합니다') : '스캔 결과 카드를 확인합니다');
            return;
          }
          applyAlertTab('analyze');
          setTimeout(function () {
            var input = $('saQueryInput');
            var q = entity.code || entity.name || '';
            if (input && q) {
              input.value = q;
              try { input.focus({ preventScroll: true }); } catch (e) { try { input.focus(); } catch (e2) {} }
            }
            scrollAndHighlight($('saCard') || input, 'start');
            showAlertNavToast(q ? (q + ' 정밀진단 입력창으로 이동했습니다 — [정밀 분석]을 눌러 조회하세요') : '정밀진단 화면으로 이동했습니다');
          }, 60);
        }, 60);
        return;
      }
      if (destId === 'library') {
        applyAlertTab('vault');
        setTimeout(function () {
          var q = entity.strategyName || '';
          var bridge = window.__ytAlertNavBridge;
          if (bridge && typeof bridge.focusLibraryStrategy === 'function' && q) {
            try { bridge.focusLibraryStrategy(q); } catch (e) {}
          } else if ($('libSearchInput') && q) {
            $('libSearchInput').value = q;
            try { $('libSearchInput').dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
          }
          var card = findCardsByEntity($('libList'), '.lib-item', { name: q, code: '' });
          scrollAndHighlight(card || $('libraryCard'), card ? 'center' : 'start');
          showAlertNavToast(q ? ('보관함에서 “' + q + '” 전략을 찾습니다') : '매매법 보관함으로 이동했습니다');
        }, 60);
        return;
      }
      if (destId === 'fvg_report') {
        applyAlertTab('fvg');
        var attempts = 0;
        var tryFvg = function () {
          var card = findCardsByEntity($('fvgResultsList'), ':scope > *', entity);
          if (card) {
            scrollAndHighlight(card, 'center');
            showAlertNavToast(label ? (label + ' FVG 3단계 리포트를 확인합니다') : 'FVG 3단계 리포트를 확인합니다');
            return;
          }
          if (attempts === 0 && window.__fvgSmcUi && typeof window.__fvgSmcUi.reload === 'function') {
            try { window.__fvgSmcUi.reload(); } catch (e) {}
          }
          if (attempts < 8) {
            attempts += 1;
            setTimeout(tryFvg, 150);
            return;
          }
          var wrap = $('fvgReportWrap');
          scrollAndHighlight((wrap && !wrap.classList.contains('hidden')) ? wrap : $('fvgSmcCard'), 'center');
          showAlertNavToast('FVG 3단계 시장 구조 리포트를 확인합니다');
        };
        setTimeout(tryFvg, 60);
        return;
      }
      if (destId === 'scanner_results') {
        applyAlertTab('scan');
        setTimeout(function () {
          var card = findCardsByEntity($('resultList'), '.stock-card', entity);
          scrollAndHighlight(card || $('step3Card') || $('resultList'), card ? 'center' : 'start');
          showAlertNavToast(label ? (label + ' 스캐너 결과를 확인합니다') : '스캐너 결과 목록을 확인합니다');
        }, 60);
        return;
      }
      if (destId === 'telegram_settings') {
        var alertBd = $('alertModalBackdrop');
        if (alertBd && alertBd.classList.contains('hidden')) openAlertModal();
        setTimeout(function () {
          var modal = alertBd ? alertBd.querySelector('.install-modal') : null;
          if (modal) { try { modal.scrollTop = 0; } catch (e) {} }
          var summary = $('alertCronSummary');
          var input = $('tgBotTokenInput');
          scrollAndHighlight(summary || input || $('alertModalTitle'), 'start');
          if (input) {
            try { input.focus({ preventScroll: true }); } catch (e) { try { input.focus(); } catch (e2) {} }
          }
          showAlertNavToast('텔레그램 알림 설정·자동감시 상태를 확인합니다');
        }, 60);
        return;
      }
      showAlertNavToast('이동할 화면을 찾지 못했습니다. 현재 화면을 유지합니다.');
    }

    function openAlertNavPicker(it, triggerEl) {
      var cls = classifyAlert(it);
      var entity = extractAlertEntity(it);
      var ctx = { tag: cls.tag, message: cls.message, kind: cls.kind, entity: entity, delivered: Boolean(it && it.delivered), note: String((it && it.note) || '') };
      alertPickerCtx = ctx;
      alertPickerTrigger = triggerEl || document.activeElement || null;

      var badgeRow = $('alertNavBadgeRow');
      if (badgeRow) {
        badgeRow.innerHTML = '';
        var typeBadge = document.createElement('span');
        typeBadge.className = 'conf-pill alert-nav-type-badge';
        typeBadge.textContent = '[' + cls.tag + ']';
        badgeRow.appendChild(typeBadge);
        var statusBadge = document.createElement('span');
        statusBadge.className = 'conf-pill';
        statusBadge.textContent = ctx.delivered ? '✅ 텔레그램 발송' : '📝 로그 기록';
        badgeRow.appendChild(statusBadge);
      }
      var titleEl = $('alertNavTitle');
      if (titleEl) titleEl.textContent = buildAlertShortTitle(cls, entity);
      var subEl = $('alertNavSubtitle');
      if (subEl) {
        var entTxt = entityLabel(entity);
        subEl.textContent = (entTxt ? (entTxt + ' 관련 · ') : '') + '이동할 기능을 선택해 주세요.';
      }
      var listEl = $('alertNavDestList');
      if (listEl) {
        listEl.innerHTML = '';
        buildAlertDestinations(cls.kind, entity).forEach(function (d) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'alert-nav-dest' + (d.recommended ? ' is-recommended' : '');
          btn.setAttribute('data-dest', d.id);
          if (d.recommended) btn.setAttribute('data-recommended', 'true');
          var main = document.createElement('span');
          main.className = 'alert-nav-dest-main';
          var lab = document.createElement('span');
          lab.className = 'alert-nav-dest-label';
          lab.textContent = d.label;
          main.appendChild(lab);
          if (d.sub) {
            var sub = document.createElement('span');
            sub.className = 'alert-nav-dest-sub';
            sub.textContent = d.sub;
            main.appendChild(sub);
          }
          var side = document.createElement('span');
          side.className = 'alert-nav-dest-side';
          if (d.recommended) {
            var rec = document.createElement('span');
            rec.className = 'alert-nav-rec';
            rec.textContent = '추천';
            side.appendChild(rec);
          }
          var chev = document.createElement('span');
          chev.className = 'alert-nav-chev';
          chev.setAttribute('aria-hidden', 'true');
          chev.textContent = '›';
          side.appendChild(chev);
          btn.appendChild(main);
          btn.appendChild(side);
          btn.setAttribute('aria-label', d.label + (d.recommended ? ' (추천)' : '') + (d.sub ? ' — ' + d.sub : ''));
          btn.addEventListener('click', function () { selectAlertDestination(d.id); });
          listEl.appendChild(btn);
        });
      }
      var bd = $('alertNavBackdrop');
      if (bd) bd.classList.remove('hidden');
      setTimeout(function () {
        if (!listEl) return;
        var focusEl = listEl.querySelector('.alert-nav-dest.is-recommended') || listEl.querySelector('.alert-nav-dest') || $('btnCloseAlertNav');
        if (focusEl && focusEl.focus) {
          try { focusEl.focus({ preventScroll: true }); } catch (e) { try { focusEl.focus(); } catch (e2) {} }
        }
      }, 50);
    }

    function closeAlertNavPicker(restoreFocus) {
      var bd = $('alertNavBackdrop');
      if (bd) bd.classList.add('hidden');
      alertPickerCtx = null;
      if (restoreFocus && alertPickerTrigger && alertPickerTrigger.focus) {
        try { alertPickerTrigger.focus({ preventScroll: true }); } catch (e) { try { alertPickerTrigger.focus(); } catch (e2) {} }
      }
      alertPickerTrigger = null;
    }

    function selectAlertDestination(destId) {
      var ctx = alertPickerCtx;
      if (!ctx) return;
      closeAlertNavPicker(false);
      if (destId === 'telegram_settings') {
        navigateAlertDestination(destId, ctx);
        return;
      }
      closeAlertModal();
      setTimeout(function () { navigateAlertDestination(destId, ctx); }, 40);
    }

    if ($('btnAlertConfig')) $('btnAlertConfig').addEventListener('click', openAlertModal);
    if ($('btnCloseAlertModal')) $('btnCloseAlertModal').addEventListener('click', closeAlertModal);
    if ($('alertModalBackdrop')) {
      $('alertModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('alertModalBackdrop')) closeAlertModal();
      });
    }
    if ($('btnCloseAlertNav')) $('btnCloseAlertNav').addEventListener('click', function () { closeAlertNavPicker(true); });
    if ($('btnCloseAlertNavBottom')) $('btnCloseAlertNavBottom').addEventListener('click', function () { closeAlertNavPicker(true); });
    if ($('alertNavBackdrop')) {
      $('alertNavBackdrop').addEventListener('click', function (e) {
        if (e.target === $('alertNavBackdrop')) closeAlertNavPicker(true);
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
        var rjAlertTestTok = rjStartExclusive('alertTest', ['alertTest', 'alertCron']);
        setAlertMsg('wait', '텔레그램 테스트 메시지 발송 중…');
        window.fetch(EXTRACTOR_API + '/api/alerts/test', { method: 'POST' })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
          .then(function (d) {
            if (!rjIsCurrent('alertTest', rjAlertTestTok)) return; /* [v22.8] 늦은 응답은 최신 상태를 덮지 않는다 */
            setAlertMsg('ok', d.message || '테스트 알림 발송 성공!');
            refreshAlertModalData();
            rjFinish('alertTest', rjAlertTestTok);
          })
          .catch(function (err) {
            if (!rjIsCurrent('alertTest', rjAlertTestTok)) return;
            setAlertMsg('err', err.message || '발송 실패');
            rjFail('alertTest', rjAlertTestTok, err.message || '발송 실패');
          });
      });
    }
    if ($('btnRunCronNow')) {
      $('btnRunCronNow').addEventListener('click', function () {
        var rjAlertCronTok = rjStartExclusive('alertCron', ['alertTest', 'alertCron']);
        setAlertMsg('wait', '보유 가상 포지션 및 C안 예약 규칙 실시간 시세 감시 실행 중…');
        window.fetch(EXTRACTOR_API + '/api/alerts/run-now', { method: 'POST' })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
          .then(function (d) {
            if (!rjIsCurrent('alertCron', rjAlertCronTok)) return; /* [v22.8] 늦은 응답은 최신 상태를 덮지 않는다 */
            setAlertMsg('ok', d.message || '즉시 감시 완료!');
            refreshAlertModalData();
            if ($('btnRefreshTradeCenter')) $('btnRefreshTradeCenter').click();
            rjFinish('alertCron', rjAlertCronTok);
          })
          .catch(function (err) {
            if (!rjIsCurrent('alertCron', rjAlertCronTok)) return;
            setAlertMsg('err', err.message || '감시 실행 실패');
            rjFail('alertCron', rjAlertCronTok, err.message || '감시 실행 실패');
          });
      });
    }

    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape') {
        if ($('alertNavBackdrop') && !$('alertNavBackdrop').classList.contains('hidden')) { closeAlertNavPicker(true); return; }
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
