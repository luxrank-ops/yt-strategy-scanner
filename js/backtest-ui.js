// ==========================================================================
// js/backtest-ui.js — v20.0 1년 과거 수익률 백테스터 + 승률 50%+ Walk-Forward 자동 업그레이드 연구소
// GitHub 검증 오픈소스:
// - chartjs/Chart.js + tradingview/lightweight-charts (듀얼 테마 실시간 동기화)
// - bennycode/trading-signals + simple-statistics + decimal.js (백엔드 4대 관문 과적합 차단)
// ==========================================================================
(function () {
  'use strict';

  var SCANNER_API = 'https://toss-strategy-scanner.luxrank.workers.dev';
  var btChartInstance = null;
  var activeQuantFilters = null;

  function $(id) { return document.getElementById(id); }

  /* [v22.8] 🧭 통합 ‘결과보기’ 버튼(ResultJump) 안전 래퍼 */
  function rjStart(id) { try { return (window.YTResultJump && typeof window.YTResultJump.start === 'function') ? window.YTResultJump.start(id) : null; } catch (e) { return null; } }
  function rjFinish(id, token) { try { if (window.YTResultJump && typeof window.YTResultJump.finish === 'function') return window.YTResultJump.finish(id, token); } catch (e) {} return false; }
  function rjFail(id, token, msg) { try { if (window.YTResultJump && typeof window.YTResultJump.fail === 'function') return window.YTResultJump.fail(id, token, msg); } catch (e) {} return false; }
  function rjReset(id) { try { if (window.YTResultJump && typeof window.YTResultJump.reset === 'function') return window.YTResultJump.reset(id); } catch (e) {} return false; }
  function rjIsCurrent(id, token) { try { return Boolean(window.YTResultJump && typeof window.YTResultJump.isCurrent === 'function' && window.YTResultJump.isCurrent(id, token)); } catch (e) { return false; } }

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  function readCurrentStrategyFromDom() {
    var bridged = (window.__ytStrategyBridge && typeof window.__ytStrategyBridge.getStrategy === 'function')
      ? window.__ytStrategyBridge.getStrategy()
      : null;
    if (bridged) {
      if (activeQuantFilters && !bridged.quantFilters) {
        bridged.quantFilters = activeQuantFilters;
      }
      return bridged;
    }
    return {
      name: '현재 설정 매매법',
      market: ($('marketSelect') && $('marketSelect').value) || 'ALL',
      maRule: ($('maRuleSelect') && $('maRuleSelect').value) || 'PRICE_NEAR_MA20',
      rsiMin: Number($('rsiMin') ? $('rsiMin').value : 40) || 40,
      rsiMax: Number($('rsiMax') ? $('rsiMax').value : 62) || 62,
      volumeRatio: Number($('volumeRatio') ? $('volumeRatio').value : 1.3) || 1.3,
      buyBandPct: Number($('buyBandPct') ? $('buyBandPct').value : 1.5) || 1.5,
      stopLossPct: Number($('stopLossPct') ? $('stopLossPct').value : 4.5) || 4.5,
      sellTargetPct: Number($('sellTargetPct') ? $('sellTargetPct').value : 8.5) || 8.5,
      takeProfitPct: Number($('takeProfitPct') ? $('takeProfitPct').value : 16) || 16,
      quantFilters: activeQuantFilters || null
    };
  }

  function setBoxNotice(elId, type, msg) {
    var el = $(elId);
    if (!el) return;
    if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
    el.className = 'notice ' + (type || 'ok');
    el.textContent = msg;
  }

  function setBtStatus(type, msg) { setBoxNotice('btStatus', type, msg); }
  function setOptStatus(type, msg) { setBoxNotice('btOptStatus', type, msg); }

  /* [v22.21] 업그레이드 버튼 결과 피드백 — 위치로 자동 스크롤 + 하이라이트(반짝임) */
  function flashResultEl(el, ms) {
    if (!el || !el.classList) return;
    try {
      el.classList.remove('rj-flash');
      void el.offsetWidth;
      el.classList.add('rj-flash');
      setTimeout(function () { try { el.classList.remove('rj-flash'); } catch (e) {} }, ms || 2200);
    } catch (e) {}
  }

  function scrollAndFlash(el, block) {
    if (!el) return;
    try { el.scrollIntoView({ behavior: 'smooth', block: block || 'center' }); } catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
    flashResultEl(el);
  }

  /* ⚡ 적용·재검증 완료 → 승률 KPI 그리드가 모달 상단에 오도록 스크롤해 KPI·#btOptStatus 가 함께 보이게 하고 둘 다 반짝임으로 표시 */
  function scrollInsideModalTo(el, offset) {
    if (!el) return;
    var scope = null;
    try { scope = el.closest && el.closest('.install-modal, .pf-re-sheet, .alert-nav-sheet'); } catch (e) {}
    if (scope && typeof scope.scrollTo === 'function') {
      try {
        var sr = scope.getBoundingClientRect();
        var r = el.getBoundingClientRect();
        var top = scope.scrollTop + (r.top - sr.top) - (offset == null ? 12 : offset);
        var max = Math.max(0, scope.scrollHeight - scope.clientHeight);
        top = Math.max(0, Math.min(max, top));
        scope.scrollTo({ top: top, behavior: 'smooth' });
        return;
      } catch (e) {}
    }
    try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e2) { try { el.scrollIntoView(); } catch (e3) {} }
  }

  function scrollAndFlashBacktestResult() {
    var win = $('btKpiWin');
    var status = $('btOptStatus');
    if (win) {
      var itemBox = (win.closest && win.closest('.sa-ind-item')) || win;
      var grid = (win.closest && win.closest('.sa-ind-grid')) || itemBox;
      flashResultEl(win);
      flashResultEl(itemBox);
      scrollInsideModalTo(grid, 12);
    } else if (status) {
      scrollAndFlash(status);
    }
    if (status) flashResultEl(status);
  }

  function renderBacktestChart(curve) {
    var canvas = $('btEquityCanvas');
    if (!canvas || !window.Chart) return;
    try {
      if (btChartInstance) btChartInstance.destroy();
      var light = isLightTheme();
      var tickColor = light ? '#334155' : '#cbd5e1';
      var gridColor = light ? 'rgba(15, 23, 42, 0.10)' : 'rgba(148, 163, 184, 0.16)';
      var labels = (curve || []).map(function (pt) { return pt.date; });
      var values = (curve || []).map(function (pt) { return pt.equity; });

      btChartInstance = new window.Chart(canvas, {
        type: 'line',
        data: {
          labels: labels,
          datasets: [{
            label: '누적 자산 곡선 (시작=100, 수수료 0.25% 반영)',
            data: values,
            borderColor: '#10b981',
            backgroundColor: 'rgba(16, 185, 129, 0.16)',
            borderWidth: 2.5,
            pointRadius: 2,
            fill: true,
            tension: 0.25
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            x: { ticks: { color: tickColor, maxTicksLimit: 7, font: { size: 10.5 } }, grid: { display: false } },
            y: { ticks: { color: tickColor, font: { size: 11 } }, grid: { color: gridColor } }
          },
          plugins: {
            legend: { labels: { color: tickColor, font: { size: 11.5, weight: '700' } } }
          }
        }
      });
      window.__btEquityChart = btChartInstance;
    } catch (e) {}
  }

  function renderActiveFiltersRow(activeFilters) {
    var row = $('btActiveFiltersRow');
    if (!row) return;
    row.innerHTML = '';
    if (!Array.isArray(activeFilters) || !activeFilters.length) {
      row.classList.add('hidden');
      return;
    }
    row.classList.remove('hidden');
    var label = document.createElement('span');
    label.className = 'conf-pill';
    label.textContent = '🛡️ 적용 중인 퀀트 보호막';
    row.appendChild(label);

    activeFilters.forEach(function (txt) {
      var chip = document.createElement('span');
      chip.className = 'sc-chip';
      chip.textContent = txt;
      row.appendChild(chip);
    });

    var clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn btn-ghost btn-sm';
    clearBtn.textContent = '기본 모드로 되돌리기';
    clearBtn.addEventListener('click', function () {
      activeQuantFilters = null;
      if (window.__ytStrategyBridge && typeof window.__ytStrategyBridge.clearQuantFilters === 'function') {
        window.__ytStrategyBridge.clearQuantFilters();
      }
      runBacktest();
    });
    row.appendChild(clearBtn);
  }

  function renderBacktestResult(data) {
    var wrap = $('btResultWrap');
    if (!wrap || !data || !data.metrics) return;
    var m = data.metrics;
    wrap.classList.remove('hidden');

    if ($('btGradeBadge')) $('btGradeBadge').textContent = '검증 등급 ' + m.grade + ' · ' + data.testedStocksCount + '종목 · ' + data.period;
    if ($('btVerdictBox')) $('btVerdictBox').textContent = '🔬 ' + m.verdict;
    if ($('btKpiWin')) {
      $('btKpiWin').textContent = m.winRatePct + '% (' + m.wins + '승 ' + m.losses + '패)';
      $('btKpiWin').style.color = m.winRatePct >= 50 ? 'var(--fg-green)' : 'var(--fg-red)';
    }
    if ($('btKpiRet')) {
      $('btKpiRet').textContent = (m.totalReturnPct >= 0 ? '+' : '') + m.totalReturnPct + '%';
      $('btKpiRet').style.color = m.totalReturnPct >= 0 ? 'var(--fg-green)' : 'var(--fg-red)';
    }
    if ($('btKpiMdd')) $('btKpiMdd').textContent = m.maxDrawdownPct + '%';
    if ($('btKpiPf')) {
      $('btKpiPf').textContent = m.profitFactor + 'x';
      $('btKpiPf').style.color = m.profitFactor >= 1.25 ? 'var(--fg-green)' : (m.profitFactor >= 1.0 ? 'var(--fg-amber)' : 'var(--fg-red)');
    }
    if ($('btKpiSharpe')) $('btKpiSharpe').textContent = String(m.sharpeRatio);
    if ($('btKpiSortino')) $('btKpiSortino').textContent = m.sortinoRatio != null ? String(m.sortinoRatio) : '-';
    if ($('btKpiCalmar')) $('btKpiCalmar').textContent = m.calmarRatio != null ? String(m.calmarRatio) : '-';
    if ($('btKpiTrades')) {
      var skippedNote = Number(m.capacitySkippedTrades) > 0 ? ' · 노출 초과 제외 ' + m.capacitySkippedTrades + '회' : '';
      $('btKpiTrades').textContent = m.totalTrades + '회 (평균 ' + (m.avgReturnPct >= 0 ? '+' : '') + m.avgReturnPct + '%)' + skippedNote;
    }

    // [v22.1] 백테스트 신뢰도 점수(수익률과 분리한 '이 숫자를 믿어도 되는가') 안전 표시
    var confBox = $('btConfidenceBox');
    if (confBox) {
      confBox.textContent = '';
      var conf = data.confidence && typeof data.confidence === 'object' ? data.confidence : null;
      if (conf) {
        confBox.classList.remove('hidden');
        var confHead = document.createElement('h4');
        confHead.textContent = '백테스트 신뢰도 ' + conf.score + '/100점 · ' + (conf.label || conf.validationStatus || '');
        confBox.appendChild(confHead);
        var confLine = document.createElement('p');
        confLine.className = 'field-hint';
        var cmeta = conf.meta || {};
        // [v22.2] 미제공(null/undefined) 값과 실제 0을 구분해 표시한다.
        var numText = function (v, suffix) { return (v === null || v === undefined || !Number.isFinite(Number(v))) ? '-' : (Number(v) + (suffix || '')); };
        var scoreText = (conf.score === null || conf.score === undefined || !Number.isFinite(Number(conf.score))) ? '-' : String(conf.score);
        confHead.textContent = '백테스트 신뢰도 ' + scoreText + '/100점 · ' + (conf.label || conf.validationStatus || '');
        confLine.textContent = '상태 ' + (conf.validationStatus || '-') + ' · 표본외 거래 ' + numText(cmeta.oosTrades, '건')
          + ' · 필터 반영 ' + numText(cmeta.filterCoveragePct, '%')
          + ' · 데이터 충족 ' + numText(cmeta.dataCompletenessPct, '%')
          + (Array.isArray(conf.invalidReasons) && conf.invalidReasons.length ? ' · 사유: ' + conf.invalidReasons.join(', ') : '');
        confBox.appendChild(confLine);
      } else {
        confBox.classList.add('hidden');
      }
    }

    renderActiveFiltersRow(data.activeQuantFilters || []);

    /* 승률 50% 미만일 때 연구소 배너를 자동 강조 안내 */
    var banner = $('btOptBanner');
    var bTitle = $('btOptBannerTitle');
    var bSub = $('btOptBannerSub');
    if (banner && bTitle && bSub) {
      if (m.winRatePct < 50 || m.profitFactor < 1.2) {
        banner.style.borderColor = 'rgba(251, 191, 36, 0.72)';
        bTitle.style.color = 'var(--fg-goldsoft)';
        bTitle.textContent = '🚨 현재 승률 ' + m.winRatePct + '% (50% 미만) — 지금 [승률 50%+ 자동 업그레이드 연구]로 보강해 보세요!';
        bSub.textContent = '하락장 진입·고정 손절 털림을 제거하는 36개 퀀트 조합을 자동 탐색해 Walk-Forward 미공개 구간(OOS)까지 검증합니다.';
      } else {
        banner.style.borderColor = 'rgba(52, 211, 153, 0.55)';
        bTitle.style.color = 'var(--fg-mint)';
        bTitle.textContent = '✅ 현재 승률 ' + m.winRatePct + '% 달성! 더 안정적인 상위 업그레이드 조건을 탐색할 수 있습니다.';
        bSub.textContent = '60일선 상승 레짐 · 양봉 확인 · ATR 동적 손절 · 50% 분할익절+본절 보호 조합을 Walk-Forward로 추가 검증합니다.';
      }
    }

    renderBacktestChart(data.equityCurve || []);

    var list = $('btTradesList');
    if (list) {
      list.innerHTML = '';
      var trades = Array.isArray(data.recentTrades) ? data.recentTrades : [];
      if (!trades.length) {
        var empty = document.createElement('p');
        empty.className = 'field-hint';
        empty.textContent = '최근 1년간 현재 조건에 부합하는 진입 시그널이 없었습니다. RSI 범위나 거래량 배율을 완화해 보세요.';
        list.appendChild(empty);
      } else {
        trades.forEach(function (tr) {
          var row = document.createElement('div');
          row.className = 'pdf-item';
          var info = document.createElement('div');
          info.className = 'pdf-item-info';
          var sign = tr.netRetPct >= 0 ? '+' : '';
          info.textContent = (tr.netRetPct >= 0 ? '🟢 ' : '🔴 ') + tr.name + ' (' + tr.entryDate + ' → ' + tr.exitDate + ', ' + tr.holdDays + '일) | ' + sign + tr.netRetPct + '% [' + tr.exitReason + ']';
          row.appendChild(info);
          list.appendChild(row);
        });
      }
    }
  }

  /** v20.0 승률 50%+ 자동 업그레이드 Top 3 후보 카드 렌더링 (XSS 안전 DOM 조립) */
  function renderOptimizerResults(data) {
    var wrap = $('btOptWrap');
    var diagBox = $('btOptDiagBox');
    var sumEl = $('btOptSummary');
    var cardsEl = $('btOptCards');
    if (!wrap || !data || !data.baseline) return;

    wrap.classList.remove('hidden');

    /* 1. 기존 매매법 패배 원인 실측 진단 */
    if (diagBox) {
      diagBox.innerHTML = '';
      var h = document.createElement('div');
      h.style.cssText = 'font-weight:800;font-size:12.5px;color:var(--fg-rose);margin-bottom:4px;';
      h.textContent = '🔎 기존 매매법 패배 원인 실측 진단 (승률 ' + data.baseline.metrics.winRatePct + '% · PF ' + data.baseline.metrics.profitFactor + 'x · 손절 비율 ' + (data.baseline.metrics.stopLossRatePct || 0) + '%)';
      diagBox.appendChild(h);
      var ul = document.createElement('ul');
      ul.style.cssText = 'margin:0;padding-left:16px;font-size:11.8px;line-height:1.5;';
      (data.baseline.diagnostics || []).forEach(function (line) {
        var li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
      });
      diagBox.appendChild(ul);
    }

    if (sumEl) {
      sumEl.textContent = '⚙️ ' + data.searchedCombinations + '개 퀀트 조합 전수 탐색 완료 (' + data.elapsedMs + 'ms) · 4대 과적합 관문 통과 ' + data.passed4GateCount + '건 · 최상위 Top ' + (data.candidates || []).length + ' 제안';
    }

    if (!cardsEl) return;
    cardsEl.innerHTML = '';

    var baseM = data.baseline.metrics;
    (data.candidates || []).forEach(function (cand) {
      var card = document.createElement('div');
      card.className = 'd-v3-box';
      card.style.margin = '0';
      card.style.borderColor = cand.allGatesPassed ? 'rgba(52, 211, 153, 0.62)' : 'rgba(251, 191, 36, 0.55)';

      /* 상단 제목 + 4대 관문 통과 배지 */
      var top = document.createElement('div');
      top.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;';
      var ttl = document.createElement('strong');
      ttl.style.fontSize = '13.5px';
      ttl.textContent = '#' + cand.rank + ' ' + cand.title + ' — ' + cand.archetypeTag;
      var gatePill = document.createElement('span');
      gatePill.className = 'conf-pill';
      gatePill.style.background = cand.allGatesPassed ? 'rgba(16,185,129,0.2)' : 'rgba(245,158,11,0.2)';
      gatePill.style.color = cand.allGatesPassed ? 'var(--fg-mint)' : 'var(--fg-goldsoft)';
      gatePill.textContent = cand.allGatesPassed ? '✅ 4대 과적합 관문 통과' : '⚠️ 조건부 최선안 (표본/관문 일부 주의)';
      top.appendChild(ttl);
      top.appendChild(gatePill);
      card.appendChild(top);

      /* Before -> After 4대 지표 비교 그리드 */
      var grid = document.createElement('div');
      grid.className = 'sa-ind-grid';
      grid.style.marginBottom = '6px';

      function addMetricBox(label, text, color) {
        var box = document.createElement('div');
        box.className = 'sa-ind-item';
        var k = document.createElement('span');
        k.className = 'sa-ind-k';
        k.textContent = label;
        var v = document.createElement('span');
        v.className = 'sa-ind-v';
        v.style.fontSize = '12.2px';
        if (color) v.style.color = color;
        v.textContent = text;
        box.appendChild(k);
        box.appendChild(v);
        grid.appendChild(box);
      }

      var wd = cand.delta.winRatePct;
      addMetricBox('승률 변화', baseM.winRatePct + '% → ' + cand.metrics.winRatePct + '% (' + (wd >= 0 ? '+' : '') + wd + '%p)', cand.metrics.winRatePct >= 50 ? 'var(--fg-green)' : 'var(--fg-amber)');
      addMetricBox('수익팩터 (PF)', baseM.profitFactor + 'x → ' + cand.metrics.profitFactor + 'x', cand.metrics.profitFactor >= 1.25 ? 'var(--fg-green)' : 'var(--fg-amber)');
      addMetricBox('누적 수익률 / MDD', (cand.metrics.totalReturnPct >= 0 ? '+' : '') + cand.metrics.totalReturnPct + '% / ' + cand.metrics.maxDrawdownPct + '%', cand.metrics.totalReturnPct >= 0 ? 'var(--fg-green)' : 'var(--fg-red)');
      addMetricBox('Walk-Forward OOS (미공개 뒤35%)', '승률 ' + cand.walkForward.outOfSample.winRatePct + '% · PF ' + cand.walkForward.outOfSample.profitFactor + 'x (' + cand.walkForward.outOfSample.trades + '회)', cand.walkForward.outOfSample.winRatePct >= 50 ? 'var(--fg-blue)' : 'var(--fg-amber)');
      card.appendChild(grid);

      /* 장착된 퀀트 보호막 칩 */
      var chips = document.createElement('div');
      chips.className = 'sc-chips';
      chips.style.marginBottom = '6px';
      (cand.appliedBadges || []).forEach(function (b) {
        var sp = document.createElement('span');
        sp.className = 'sc-chip';
        sp.textContent = '🛡️ ' + b;
        chips.appendChild(sp);
      });
      card.appendChild(chips);

      /* 해설 + 변경 내역 */
      var exp = document.createElement('p');
      exp.className = 'field-hint';
      exp.style.marginBottom = '4px';
      exp.textContent = '💡 ' + cand.explanation;
      card.appendChild(exp);

      var chUl = document.createElement('ul');
      chUl.style.cssText = 'margin:4px 0 8px;padding-left:16px;font-size:11.5px;color:var(--text-1);';
      (cand.changes || []).forEach(function (ch) {
        var li = document.createElement('li');
        li.textContent = ch;
        chUl.appendChild(li);
      });
      card.appendChild(chUl);

      /* 원클릭 적용 & 보관함 저장 버튼 [v22.21 — 로딩 표시·버튼 바로 아래 인라인 상태·거짓 성공 제거·실패 사유 표시] */
      var acts = document.createElement('div');
      acts.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';

      var applyLabel = '⚡ 이 업그레이드 조건 즉시 적용 & 재검증';
      var saveLabel = '💾 업그레이드 매매법 보관함 별도 저장';

      var fb = document.createElement('div');
      fb.className = 'field-hint bt-opt-feedback';
      fb.setAttribute('role', 'status');
      fb.setAttribute('aria-live', 'polite');
      fb.style.cssText = 'flex-basis:100%;margin:4px 0 0;font-weight:700;line-height:1.45;overflow-wrap:anywhere;';

      function setOptFeedback(type, msg) {
        if (!msg) { fb.textContent = ''; fb.style.color = ''; return; }
        fb.textContent = msg;
        fb.style.color = type === 'ok' ? 'var(--fg-green)' : (type === 'err' ? 'var(--fg-red)' : (type === 'warn' ? 'var(--fg-amber)' : 'var(--fg-indigosoft)'));
      }

      var cardBusy = false;
      var pendingUpgradeItemId = null;

      function updateSavedViaModal(ev) {
        var detail = ev && ev.detail;
        if (!detail || detail.id !== pendingUpgradeItemId) return;
        window.removeEventListener('yt:upgrade-opt-saved', updateSavedViaModal);
        var r = detail.res || {};
        if (r.ok === true) {
          var verdict = r.intake_gate_verdict || null;
          var quarantined = Boolean(verdict && verdict !== 'ADOPT');
          var okLine = '✅ 보관함 [' + ((r.item && r.item.category) || '기타') + '] 저장 완료 (원본 보존)'
            + (quarantined ? ' · ' + ((r.oosGate && r.oosGate.message) || ('OOS ' + verdict)) : ' · OOS 통과(ADOPT)')
            + ' — ' + ((r.item && r.item.name) || cand.upgradedStrategy.name);
          saveBtn.disabled = true;
          saveBtn.textContent = '✅ 보관함 저장 완료';
          setOptFeedback(quarantined ? 'warn' : 'ok', okLine);
          setOptStatus(quarantined ? 'warn' : 'ok', '💾 ' + okLine);
          scrollAndFlash($('btOptStatus'));
        } else if (r.blocked === true) {
          setOptFeedback('err', '⛔ 보관함에 저장되지 않았습니다 — 사유: ' + (r.reason || '등록 전 점검 차단'));
          setOptStatus('err', '⛔ 보관함 저장 보류 — ' + (r.reason || '등록 전 점검 차단'));
        } else {
          setOptFeedback('err', '⛔ 보관함 저장 실패 — ' + (r.reason || '서버 응답을 확인하지 못했습니다'));
          setOptStatus('err', '⛔ 보관함 저장 실패 — ' + (r.reason || '서버 응답을 확인하지 못했습니다'));
        }
      }

      var applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn btn-primary btn-sm';
      applyBtn.textContent = applyLabel;
      applyBtn.addEventListener('click', function () {
        if (cardBusy) return;
        cardBusy = true;
        applyBtn.disabled = true;
        saveBtn.disabled = true;
        applyBtn.textContent = '⏳ 적용·재검증 중…';
        activeQuantFilters = cand.upgradedStrategy.quantFilters || null;
        try {
          if (window.__ytStrategyBridge && typeof window.__ytStrategyBridge.applyUpgradedStrategy === 'function') {
            window.__ytStrategyBridge.applyUpgradedStrategy(cand.upgradedStrategy);
          }
        } catch (e) {}
        setOptStatus('wait', '⚡ #' + cand.rank + ' [' + cand.title + '] 조건을 스캐너와 백테스터에 즉시 적용했습니다! 상향된 성과로 재검증합니다.');
        setOptFeedback('wait', '⏳ #' + cand.rank + ' 조건 적용 완료 · 1년 백테스트 재검증 중… (보통 1~4초)');
        /* runBacktest 가 결과 Promise 를 돌려주므로 완료를 기다려 버튼 바로 아래에 결과를 표시한다. */
        Promise.resolve(runBacktest()).then(function (res) {
          cardBusy = false;
          applyBtn.disabled = false;
          saveBtn.disabled = false;
          applyBtn.textContent = applyLabel;
          if (!res || res.stale) { setOptFeedback('', ''); return; }
          if (res.ok) {
            var m = (res.data && res.data.metrics) || {};
            var summary = '✅ #' + cand.rank + ' 적용·재검증 완료! 승률 ' + (m.winRatePct != null ? m.winRatePct + '%' : '-')
              + ' (' + (m.wins != null ? m.wins : 0) + '승 ' + (m.losses != null ? m.losses : 0) + '패)'
              + ' · PF ' + (m.profitFactor != null ? m.profitFactor + 'x' : '-')
              + ' · 거래 ' + (m.totalTrades != null ? m.totalTrades + '회' : '-')
              + ' · MDD ' + (m.maxDrawdownPct != null ? m.maxDrawdownPct + '%' : '-');
            setOptFeedback('ok', summary);
            setOptStatus('ok', summary);
            scrollAndFlashBacktestResult();
          } else {
            var failMsg = res.error || '재검증 백테스트 실패';
            setOptFeedback('err', '⛔ 조건은 적용됐지만 재검증 백테스트가 실패했습니다 — ' + failMsg);
            setOptStatus('err', '⛔ 재검증 백테스트 실패 — ' + failMsg);
            scrollAndFlash($('btOptStatus'));
          }
        }).catch(function (err) {
          cardBusy = false;
          applyBtn.disabled = false;
          saveBtn.disabled = false;
          applyBtn.textContent = applyLabel;
          var em = (err && err.message) ? err.message : '재검증 처리 중 오류';
          setOptFeedback('err', '⛔ 재검증 처리 중 오류 — ' + em);
          setOptStatus('err', '⛔ 재검증 처리 중 오류 — ' + em);
        });
      });

      var saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-ghost btn-sm';
      saveBtn.textContent = saveLabel;
      saveBtn.addEventListener('click', function () {
        if (cardBusy) return;
        cardBusy = true;
        applyBtn.disabled = true;
        saveBtn.disabled = true;
        saveBtn.textContent = '⏳ 등록 전 점검·OOS 검증 중…';
        setOptStatus('wait', '💾 업그레이드 매매법 등록 전 점검(중복·죽은 신호)과 저장 전 OOS 검증을 진행하고 있습니다…');
        setOptFeedback('wait', '⏳ 등록 전 점검(중복·죽은 신호) → 저장 전 OOS 검증 → 보관함 저장 순서로 진행합니다…');
        var memo = 'Walk-Forward 검증: 승률 ' + baseM.winRatePct + '%→' + cand.metrics.winRatePct + '% (OOS ' + cand.walkForward.outOfSample.winRatePct + '%), PF ' + cand.metrics.profitFactor + 'x · ' + cand.archetypeTag;
        var bridge = window.__ytStrategyBridge;
        if (!bridge || typeof bridge.saveUpgradedToLibrary !== 'function') {
          cardBusy = false;
          applyBtn.disabled = false;
          saveBtn.disabled = false;
          saveBtn.textContent = saveLabel;
          setOptFeedback('err', '⛔ 저장 모듈을 찾지 못해 보관함에 저장하지 못했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.');
          setOptStatus('err', '⛔ 보관함 저장 실패 — 저장 모듈을 찾지 못했습니다');
          return;
        }
        Promise.resolve()
          .then(function () { return bridge.saveUpgradedToLibrary(cand.upgradedStrategy, memo); })
          .then(function (res) {
            res = res || {};
            cardBusy = false;
            applyBtn.disabled = false;
            /* res.ok === true 일 때만 저장 완료로 표시한다(차단·실패를 성공으로 바꾸지 않는다). */
            if (res.ok === true) {
              var verdict = res.intake_gate_verdict || null;
              var quarantined = Boolean(verdict && verdict !== 'ADOPT');
              var catName = (res.item && res.item.category) || '업그레이드 검증';
              var okLine = '✅ 보관함 [' + catName + '] 저장 완료 (원본 보존)'
                + (quarantined ? ' · ' + ((res.oosGate && res.oosGate.message) || ('OOS ' + verdict)) : ' · OOS 통과(ADOPT)')
                + ' — ' + ((res.item && res.item.name) || cand.upgradedStrategy.name);
              saveBtn.disabled = true;
              saveBtn.textContent = '✅ 보관함 저장 완료';
              setOptFeedback(quarantined ? 'warn' : 'ok', okLine);
              setOptStatus(quarantined ? 'warn' : 'ok', '💾 ' + okLine);
              scrollAndFlash($('btOptStatus'));
              return;
            }
            saveBtn.disabled = false;
            saveBtn.textContent = saveLabel;
            if (res.blocked === true) {
              var reason = res.reason || '등록 전 점검에서 차단되었습니다';
              setOptFeedback('err', '⛔ 보관함에 저장되지 않았습니다 — 사유: ' + reason + ' → 열린 [🚧 등록 전 점검] 창에서 [자동 복원 후 재검증·등록]을 누르면 새 매매법으로 등록됩니다.');
              setOptStatus('err', '⛔ 보관함 저장 보류 — 등록 전 점검 차단: ' + reason);
              if (res.item && res.item.id) {
                pendingUpgradeItemId = res.item.id;
                window.addEventListener('yt:upgrade-opt-saved', updateSavedViaModal);
              }
            } else {
              var failReason = res.reason || '저장 결과를 확인하지 못했습니다';
              setOptFeedback('err', '⛔ 보관함 저장 실패 — ' + failReason);
              setOptStatus('err', '⛔ 보관함 저장 실패 — ' + failReason);
            }
          })
          .catch(function (err) {
            cardBusy = false;
            applyBtn.disabled = false;
            saveBtn.disabled = false;
            saveBtn.textContent = saveLabel;
            var em = (err && err.message) ? err.message : '알 수 없는 오류';
            setOptFeedback('err', '⛔ 보관함 저장 중 오류 — ' + em);
            setOptStatus('err', '⛔ 보관함 저장 중 오류 — ' + em);
          });
      });

      acts.appendChild(applyBtn);
      acts.appendChild(saveBtn);
      card.appendChild(acts);
      card.appendChild(fb);
      cardsEl.appendChild(card);
    });
  }

  function runWinRateUpgradeResearch() {
    var query = String($('btQueryInput') ? $('btQueryInput').value : '').trim();
    var targetWinRate = Number($('btTargetWinSelect') ? $('btTargetWinSelect').value : 52) || 52;
    var st = readCurrentStrategyFromDom();
    /* 원본 기준선 비교를 위해 기존 quantFilters 없는 순수 전략 기준과 비교하거나 현재 상태 전달 */
    var btn = $('btnRunWinRateOpt');
    if (btn) btn.disabled = true;
    var rjOptTok = rjStart('btopt');
    setOptStatus('wait', '🧬 36개 퀀트 업그레이드 조합 + Walk-Forward 미공개 구간(OOS) 과적합 검증 실행 중…');

    window.fetch(SCANNER_API + '/api/backtest/optimize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: query, strategy: st, targetWinRate: targetWinRate })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (!rjIsCurrent('btopt', rjOptTok)) return; /* [v22.8] 늦은 응답은 최신 결과를 덮지 않는다 */
        var top = d.candidates && d.candidates[0];
        setOptStatus('ok', top
          ? ('🧬 승률 업그레이드 연구 완료! 최우수안 승률 ' + d.baseline.metrics.winRatePct + '% → ' + top.metrics.winRatePct + '% (미공개 OOS ' + top.walkForward.outOfSample.winRatePct + '% · PF ' + top.metrics.profitFactor + 'x)')
          : '업그레이드 탐색을 완료했습니다.');
        renderOptimizerResults(d);
        rjFinish('btopt', rjOptTok);
      })
      .catch(function (err) {
        if (!rjIsCurrent('btopt', rjOptTok)) return;
        var optMsg = (err && err.message) ? err.message : '승률 업그레이드 연구 실행 실패';
        setOptStatus('err', optMsg);
        rjFail('btopt', rjOptTok, optMsg);
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function runBacktest(optionalQuery) {
    var query = optionalQuery !== undefined ? String(optionalQuery).trim() : String($('btQueryInput') ? $('btQueryInput').value : '').trim();
    var st = readCurrentStrategyFromDom();
    var btn = $('btnRunBacktestExec');
    if (btn) btn.disabled = true;
    var rjBtTok = rjStart('bt');
    setBtStatus('wait', (query ? ('‘' + query + '’') : '대표 주도주 8종목') + ' 최근 1년(250거래일) 실일봉 백테스트 시뮬레이션 중…');

    return window.fetch(SCANNER_API + '/api/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: query, strategy: st })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (!rjIsCurrent('bt', rjBtTok)) return { ok: false, stale: true }; /* [v22.8] 늦은 응답은 최신 결과를 덮지 않는다 */
        setBtStatus('ok', '📈 1년 과거 수익률 백테스트 완료! 총 ' + (d.metrics ? d.metrics.totalTrades : 0) + '회 시뮬레이션 (승률 ' + (d.metrics ? d.metrics.winRatePct : 0) + '%)');
        renderBacktestResult(d);
        rjFinish('bt', rjBtTok);
        return { ok: true, data: d };
      })
      .catch(function (err) {
        if (!rjIsCurrent('bt', rjBtTok)) return { ok: false, stale: true };
        var btMsg = (err && err.message) ? err.message : '백테스트 실행 실패';
        setBtStatus('err', btMsg);
        rjFail('bt', rjBtTok, btMsg);
        return { ok: false, error: btMsg };
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function openBacktestModal(prefillQuery) {
    var bd = $('backtestModalBackdrop');
    if (!bd) return;
    if ($('btQueryInput') && prefillQuery !== undefined) $('btQueryInput').value = prefillQuery;
    if ($('btOptWrap')) $('btOptWrap').classList.add('hidden');
    setOptStatus('', '');
    rjReset('btopt');
    bd.classList.remove('hidden');
    runBacktest(prefillQuery);
  }

  function closeBacktestModal() {
    var bd = $('backtestModalBackdrop');
    if (bd) bd.classList.add('hidden');
  }

  /* ── v17.0 다크/라이트 테마 전환 시 모든 Chart.js 그래프 컬러 실시간 자동 동기화 ── */
  function syncAllChartsTheme() {
    var light = isLightTheme();
    var tickColor = light ? '#334155' : '#cbd5e1';
    var gridColor = light ? 'rgba(15, 23, 42, 0.10)' : 'rgba(148, 163, 184, 0.16)';

    ['__saMacroChart', '__eodPnlChart', '__btEquityChart'].forEach(function (k) {
      var ch = window[k];
      if (!ch || !ch.options) return;
      try {
        if (ch.options.scales) {
          ['x', 'y'].forEach(function (axis) {
            if (ch.options.scales[axis]) {
              if (ch.options.scales[axis].ticks) ch.options.scales[axis].ticks.color = tickColor;
              if (ch.options.scales[axis].grid && ch.options.scales[axis].grid.display !== false) {
                ch.options.scales[axis].grid.color = gridColor;
              }
            }
          });
        }
        if (ch.options.plugins && ch.options.plugins.legend && ch.options.plugins.legend.labels) {
          ch.options.plugins.legend.labels.color = tickColor;
        }
        ch.update('none');
      } catch (e) {}
    });

    if (window.__saTvChart && typeof window.__saTvChart.applyOptions === 'function') {
      try {
        window.__saTvChart.applyOptions({
          layout: { textColor: tickColor },
          grid: { vertLines: { color: gridColor }, horzLines: { color: gridColor } }
        });
      } catch (e) {}
    }
  }

  function initBacktestModule() {
    if ($('btnOpenBacktest')) $('btnOpenBacktest').addEventListener('click', function () { openBacktestModal(''); });
    if ($('btnCloseBacktestModal')) $('btnCloseBacktestModal').addEventListener('click', closeBacktestModal);
    if ($('backtestModalBackdrop')) {
      $('backtestModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('backtestModalBackdrop')) closeBacktestModal();
      });
    }
    if ($('btnRunBacktestExec')) $('btnRunBacktestExec').addEventListener('click', function () { runBacktest(); });
    if ($('btnRunWinRateOpt')) $('btnRunWinRateOpt').addEventListener('click', runWinRateUpgradeResearch);
    if ($('btQueryInput')) {
      $('btQueryInput').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); runBacktest(); }
      });
    }
    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && $('backtestModalBackdrop') && !$('backtestModalBackdrop').classList.contains('hidden')) {
        closeBacktestModal();
      }
    });

    if (typeof MutationObserver === 'function') {
      new MutationObserver(syncAllChartsTheme).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme']
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBacktestModule);
  } else {
    initBacktestModule();
  }

  window.__ytBacktest = {
    open: openBacktestModal,
    runOptimize: runWinRateUpgradeResearch,
    syncChartsTheme: syncAllChartsTheme
  };
})();
