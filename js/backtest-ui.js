// ==========================================================================
// js/backtest-ui.js — v16.0 1년 과거 수익률 백테스터 UI + v17.0 다크/라이트 차트 테마 동기화 모듈
// GitHub 검증 오픈소스: chartjs/Chart.js + tradingview/lightweight-charts
// ==========================================================================
(function () {
  'use strict';

  var SCANNER_API = 'https://toss-strategy-scanner.luxrank.workers.dev';
  var btChartInstance = null;

  function $(id) { return document.getElementById(id); }

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  function readCurrentStrategyFromDom() {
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
      takeProfitPct: Number($('takeProfitPct') ? $('takeProfitPct').value : 16) || 16
    };
  }

  function setBtStatus(type, msg) {
    var el = $('btStatus');
    if (!el) return;
    if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
    el.className = 'notice ' + (type || 'ok');
    el.textContent = msg;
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

  function renderBacktestResult(data) {
    var wrap = $('btResultWrap');
    if (!wrap || !data || !data.metrics) return;
    var m = data.metrics;
    wrap.classList.remove('hidden');

    if ($('btGradeBadge')) $('btGradeBadge').textContent = '검증 등급 ' + m.grade + ' · ' + data.testedStocksCount + '종목 · ' + data.period;
    if ($('btVerdictBox')) $('btVerdictBox').textContent = '🔬 ' + m.verdict;
    if ($('btKpiWin')) $('btKpiWin').textContent = m.winRatePct + '% (' + m.wins + '승 ' + m.losses + '패)';
    if ($('btKpiRet')) {
      $('btKpiRet').textContent = (m.totalReturnPct >= 0 ? '+' : '') + m.totalReturnPct + '%';
      $('btKpiRet').style.color = m.totalReturnPct >= 0 ? '#34d399' : '#f87171';
    }
    if ($('btKpiMdd')) $('btKpiMdd').textContent = m.maxDrawdownPct + '%';
    if ($('btKpiPf')) $('btKpiPf').textContent = m.profitFactor + 'x';
    if ($('btKpiSharpe')) $('btKpiSharpe').textContent = String(m.sharpeRatio);
    if ($('btKpiTrades')) $('btKpiTrades').textContent = m.totalTrades + '회 (평균 ' + (m.avgReturnPct >= 0 ? '+' : '') + m.avgReturnPct + '%)';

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

  function runBacktest(optionalQuery) {
    var query = optionalQuery !== undefined ? String(optionalQuery).trim() : String($('btQueryInput') ? $('btQueryInput').value : '').trim();
    var st = readCurrentStrategyFromDom();
    var btn = $('btnRunBacktestExec');
    if (btn) btn.disabled = true;
    setBtStatus('wait', (query ? ('‘' + query + '’') : '대표 주도주 8종목') + ' 최근 1년(250거래일) 실일봉 백테스트 시뮬레이션 중…');

    window.fetch(SCANNER_API + '/api/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: query, strategy: st })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        setBtStatus('ok', '📈 1년 과거 수익률 백테스트 완료! 총 ' + (d.metrics ? d.metrics.totalTrades : 0) + '회 시뮬레이션 (승률 ' + (d.metrics ? d.metrics.winRatePct : 0) + '%)');
        renderBacktestResult(d);
      })
      .catch(function (err) {
        setBtStatus('err', err.message || '백테스트 실행 실패');
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function openBacktestModal(prefillQuery) {
    var bd = $('backtestModalBackdrop');
    if (!bd) return;
    if ($('btQueryInput') && prefillQuery !== undefined) $('btQueryInput').value = prefillQuery;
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

    /* TradingView lightweight-charts 캔들 차트 축·격자 컬러 실시간 동기화 */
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

    /* data-theme 속성 변경 감지 → 모든 Chart.js 즉시 동기화 */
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

  window.__ytBacktest = { open: openBacktestModal, syncChartsTheme: syncAllChartsTheme };
})();
