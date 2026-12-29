// ==========================================================================
// js/huggingface-ui.js — v18.0 허깅페이스 금융 AI 프론트엔드 모듈
// 1순위: KR-FinBert-SC / ProsusAI/finbert 실시간 뉴스 호재·악재 감성 카드 & 악재 경고
// 2순위: Chronos 호환 향후 10거래일 확률 주가 밴드 (Chart.js Fan Chart + 도달 확률)
// ==========================================================================
(function () {
  'use strict';

  var EXTRACTOR_API = 'https://yt-strategy-extractor.luxrank.workers.dev';
  var forecastChartInst = null;

  function $(id) { return document.getElementById(id); }
  function isLight() { return document.documentElement.getAttribute('data-theme') === 'light'; }
  function fmtP(val, mkt) {
    var n = Number(val);
    if (!Number.isFinite(n)) return '-';
    return mkt === 'US' ? ('$' + n.toFixed(2)) : (Math.round(n).toLocaleString('ko-KR') + '원');
  }

  function setHfModalMsg(type, msg) {
    var el = $('hfModalStatus');
    if (!el) return;
    if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
    el.className = 'notice ' + (type || 'ok');
    el.textContent = msg;
  }

  /* ── [v22.13] HF 호출 공통 타임아웃(8초) + 실패 문구 헬퍼 ──
     응답이 없거나 실패해도 'Hugging Face 연동 상태 확인 중…'에서 영원히 멈추지 않도록
     모든 HF fetch를 8초 안에 끊고, #hfConfigSummary 등에 실제 이유를 표시한다. */
  var HF_FETCH_TIMEOUT_MS = 8000;

  function hfFetch(url, opts) {
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = null;
    var options = {};
    if (opts) Object.keys(opts).forEach(function (k) { options[k] = opts[k]; });
    if (ctrl) options.signal = ctrl.signal;
    var timeoutPromise = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        try { if (ctrl) ctrl.abort(); } catch (e) {}
        var te = new Error('응답 시간 초과(' + (HF_FETCH_TIMEOUT_MS / 1000) + '초)');
        te.code = 'hf_timeout';
        reject(te);
      }, HF_FETCH_TIMEOUT_MS);
    });
    var fetchPromise = window.fetch(url, options).catch(function () {
      var ne = new Error('네트워크 연결 실패');
      ne.code = 'hf_network';
      throw ne;
    });
    return Promise.race([fetchPromise, timeoutPromise]).then(function (res) {
      clearTimeout(timer);
      return res;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function hfFetchJson(url, opts) {
    return hfFetch(url, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        return { ok: r.ok, status: r.status, data: d };
      });
    });
  }

  function hfErrText(err) {
    if (!err) return '알 수 없는 오류';
    if (err.code === 'hf_timeout') return 'HF 서버 응답 시간 초과(' + (HF_FETCH_TIMEOUT_MS / 1000) + '초)';
    if (err.code === 'hf_network') return 'HF 서버에 연결하지 못했습니다(네트워크 오류)';
    return err.message || String(err);
  }

  function setHfConfigSummary(msg, isErr) {
    var box = $('hfConfigSummary');
    if (!box) return;
    box.className = isErr ? 'notice err' : 'd-v3-box';
    box.textContent = msg;
  }

  /* ── 0. 상단 [🤗 HF AI] 설정 모달 ── */
  var hfConfigReqSeq = 0;
  function refreshHfConfig() {
    var seq = ++hfConfigReqSeq;
    var box0 = $('hfConfigSummary');
    if (box0) { box0.className = 'd-v3-box'; box0.textContent = 'Hugging Face 연동 상태 확인 중…'; }
    hfFetchJson(EXTRACTOR_API + '/api/hf/config', { cache: 'no-store' })
      .then(function (res) {
        if (seq !== hfConfigReqSeq) return;
        var d = res.data;
        if (!res.ok || !d || d.ok === false) {
          var detail = (d && (d.message || d.error)) ? (' · ' + (d.message || d.error)) : '';
          setHfConfigSummary(
            '⚠️ Hugging Face 연동 상태를 확인하지 못했습니다 (HTTP ' + res.status + detail + '). 잠시 후 다시 시도하거나 아래 [저장]으로 HF_TOKEN을 다시 등록해 주세요.',
            true
          );
          return;
        }
        var lbl = $('hfNavLabel');
        var btn = $('btnHfConfig');
        if (lbl && btn) {
          lbl.textContent = d.configured ? 'HF AI ON' : 'HF AI';
          btn.classList.toggle('ok', Boolean(d.configured));
        }
        setHfConfigSummary(
          d.configured
            ? ('✅ Hugging Face API 연동됨 (' + (d.maskedToken || '암호화됨') + ') · 국내 KR-FinBert-SC / 미국 FinBERT 가동 중')
            : '⚡ 현재 [무료 하이브리드 모드]로 작동 중입니다. 무료 HF_TOKEN을 등록하면 서울대 KR-FinBert-SC · ProsusAI/finbert 정밀 추론으로 자동 업그레이드됩니다!',
          false
        );
      })
      .catch(function (err) {
        if (seq !== hfConfigReqSeq) return;
        setHfConfigSummary(
          '⚠️ Hugging Face 연동 상태 확인 실패: ' + hfErrText(err) + '. 잠시 후 다시 시도해 주세요(아래 [저장]으로 HF_TOKEN을 다시 등록할 수도 있습니다).',
          true
        );
      });
  }

  function openHfModal() {
    var bd = $('hfModalBackdrop');
    if (!bd) return;
    setHfModalMsg('', '');
    bd.classList.remove('hidden');
    refreshHfConfig();
  }
  function closeHfModal() {
    var bd = $('hfModalBackdrop');
    if (bd) bd.classList.add('hidden');
  }

  /* ── 1·2순위: 임의 종목 정밀진단 결과 내 허깅페이스 뉴스 감성 + 10일 확률 주가 밴드 자동 삽입 ── */
  function renderForecastFanChart(canvasEl, fc) {
    if (!canvasEl || !window.Chart || !fc || !Array.isArray(fc.series)) return;
    try {
      if (forecastChartInst) forecastChartInst.destroy();
      var light = isLight();
      var tickColor = light ? '#334155' : '#cbd5e1';
      var gridColor = light ? 'rgba(15, 23, 42, 0.10)' : 'rgba(148, 163, 184, 0.16)';

      var labels = ['현재'].concat(fc.series.map(function (s) { return s.date; }));
      var p90 = [fc.currentPrice].concat(fc.series.map(function (s) { return s.p90; }));
      var p50 = [fc.currentPrice].concat(fc.series.map(function (s) { return s.p50; }));
      var p10 = [fc.currentPrice].concat(fc.series.map(function (s) { return s.p10; }));

      forecastChartInst = new window.Chart(canvasEl, {
        type: 'line',
        data: {
          labels: labels,
          datasets: [
            {
              label: '낙관 상단 (P90)',
              data: p90,
              borderColor: 'rgba(56, 189, 248, 0.85)',
              backgroundColor: 'rgba(56, 189, 248, 0.12)',
              borderDash: [4, 4],
              borderWidth: 1.8,
              pointRadius: 2,
              fill: '+2',
              tension: 0.25
            },
            {
              label: '중앙 예상 (P50)',
              data: p50,
              borderColor: '#34d399',
              borderWidth: 2.6,
              pointRadius: 2.5,
              fill: false,
              tension: 0.25
            },
            {
              label: '보수 하단 (P10)',
              data: p10,
              borderColor: 'rgba(248, 113, 113, 0.85)',
              borderDash: [4, 4],
              borderWidth: 1.8,
              pointRadius: 2,
              fill: false,
              tension: 0.25
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            x: { ticks: { color: tickColor, font: { size: 10.5 } }, grid: { display: false } },
            y: { ticks: { color: tickColor, font: { size: 11 } }, grid: { color: gridColor } }
          },
          plugins: {
            legend: { labels: { color: tickColor, font: { size: 11, weight: '700' } } }
          }
        }
      });
      window.__hfForecastChart = forecastChartInst;
    } catch (e) {}
  }

  function injectHuggingFacePanel(data, activeMatch) {
    var saResult = $('saResult');
    if (!saResult || !data || !data.stock) return;

    var old = $('hfSuiteBox');
    if (old && old.parentNode) old.parentNode.removeChild(old);

    var st = data.stock;
    var plan = activeMatch && activeMatch.plan ? activeMatch.plan : {};
    var mkt = st.market || 'KR';
    window.__lastHfSentiment = null;
    window.__lastHfForecast = null;

    var box = document.createElement('div');
    box.id = 'hfSuiteBox';
    box.className = 'd-v3-box';
    box.style.borderColor = 'rgba(129, 140, 248, 0.55)';
    box.style.marginTop = '4px';

    var head = document.createElement('div');
    head.className = 'lib-item-top';
    var h4 = document.createElement('h4');
    h4.style.margin = '0';
    h4.textContent = '🤗 Hugging Face 금융 AI 심층 검증 (뉴스 호재/악재 감성 + 10일 확률 주가 밴드)';
    head.appendChild(h4);
    var cfgLink = document.createElement('button');
    cfgLink.type = 'button';
    cfgLink.className = 'btn btn-ghost btn-sm';
    cfgLink.textContent = '⚙️ HF 토큰 설정';
    cfgLink.addEventListener('click', openHfModal);
    head.appendChild(cfgLink);
    box.appendChild(head);

    var grid = document.createElement('div');
    grid.className = 'sa-two-col';
    grid.style.marginTop = '10px';

    /* 1순위 패널: 뉴스 감성 */
    var sentCard = document.createElement('div');
    sentCard.className = 'sa-ind-item';
    sentCard.style.gap = '6px';
    sentCard.innerHTML = '<strong style="font-size:13px;color:var(--blue);">📰 1순위: 실시간 뉴스 호재/악재 감성 필터</strong><div id="hfSentBody" class="field-hint">최신 뉴스 헤드라인 수집 및 FinBERT 감성 분석 중…</div>';
    grid.appendChild(sentCard);

    /* 2순위 패널: 10일 확률 주가 밴드 */
    var fcCard = document.createElement('div');
    fcCard.className = 'sa-ind-item';
    fcCard.style.gap = '6px';
    fcCard.innerHTML = '<strong style="font-size:13px;color:var(--accent-bright);">🔮 2순위: 향후 10거래일 시계열 확률 주가 밴드</strong><div id="hfFcBody" class="field-hint">1년 시계열 변동성 기반 P10/P50/P90 확률 구간 계산 중…</div><div class="chartjs-wrap" style="height:185px;"><canvas id="hfForecastCanvas"></canvas></div>';
    grid.appendChild(fcCard);

    box.appendChild(grid);
    saResult.appendChild(box);

    /* 1순위 API 호출 */
    hfFetchJson(EXTRACTOR_API + '/api/hf/sentiment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: st.name, code: st.code, market: mkt })
    })
      .then(function (res) {
        var el = $('hfSentBody');
        if (!el) return;
        var d = res.data;
        if (!res.ok || !d || d.ok === false) {
          el.textContent = '⚠️ 뉴스 감성 분석을 불러오지 못했습니다 (HTTP ' + res.status + (d && (d.message || d.error) ? ' · ' + (d.message || d.error) : '') + ').';
          return;
        }
        window.__lastHfSentiment = d;
        el.innerHTML = '';

        var topLine = document.createElement('div');
        topLine.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:4px;';
        var scorePill = document.createElement('span');
        scorePill.className = 'conf-pill';
        scorePill.textContent = '감성 점수 ' + (d.overallScore >= 0 ? '+' : '') + d.overallScore + '점 · ' + d.verdict;
        if (d.isDangerAlert) {
          scorePill.style.background = 'rgba(239,68,68,0.22)';
          scorePill.style.borderColor = 'rgba(248,113,113,0.75)';
          scorePill.style.color = '#fecaca';
        }
        topLine.appendChild(scorePill);
        var cntSpan = document.createElement('span');
        cntSpan.className = 'field-hint';
        cntSpan.textContent = '호재 ' + (d.counts?.positive || 0) + ' · 중립 ' + (d.counts?.neutral || 0) + ' · 악재 ' + (d.counts?.negative || 0) + ' (' + (d.modelUsed || '') + ')';
        topLine.appendChild(cntSpan);
        el.appendChild(topLine);

        if (d.isDangerAlert) {
          var warn = document.createElement('div');
          warn.className = 'notice err';
          warn.style.marginTop = '4px';
          warn.textContent = '🚨 [악재 뉴스 주의] 차트 신호와 별개로 최근 부정 뉴스 비중이 높습니다. 진입 비중 축소 또는 악재 해소 확인을 권장합니다.';
          el.appendChild(warn);
        }

        var list = document.createElement('div');
        list.className = 'pdf-list';
        (d.articles || []).slice(0, 5).forEach(function (art) {
          var row = document.createElement('div');
          row.className = 'pdf-item';
          var a = document.createElement('a');
          a.className = 'pdf-item-info';
          a.href = art.link || '#';
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          var icon = art.label === 'positive' ? '🟢' : (art.label === 'negative' ? '🔴' : '⚪');
          a.textContent = icon + ' [' + art.labelKo + '] ' + art.title;
          row.appendChild(a);
          list.appendChild(row);
        });
        el.appendChild(list);
      })
      .catch(function (err) {
        if ($('hfSentBody')) $('hfSentBody').textContent = '⚠️ 뉴스 감성 데이터를 불러오지 못했습니다: ' + hfErrText(err);
      });

    /* 2순위 API 호출 */
    hfFetchJson(EXTRACTOR_API + '/api/hf/forecast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: st.symbol || st.code,
        code: st.code,
        market: mkt,
        horizon: 10,
        targetPrice: Number(plan.sellTarget) || 0,
        stopLoss: Number(plan.stopLoss) || 0
      })
    })
      .then(function (res) {
        var el = $('hfFcBody');
        if (!el) return;
        var fc = res.data;
        if (!res.ok || !fc || fc.ok === false || !fc.summary) {
          el.textContent = '⚠️ 시계열 확률 밴드를 계산하지 못했습니다 (HTTP ' + res.status + (fc && (fc.message || fc.error) ? ' · ' + (fc.message || fc.error) : '') + ').';
          return;
        }
        window.__lastHfForecast = fc;
        var s = fc.summary;
        var probTxt = '';
        if (s.targetReachProbPct != null) probTxt += ' | 10일내 목표가 도달 확률 ' + s.targetReachProbPct + '%';
        if (s.stopHitProbPct != null) probTxt += ' · 손절 이탈 확률 ' + s.stopHitProbPct + '%';
        el.textContent = '10거래일 예상 범위: 보수 ' + fmtP(s.p10End, mkt) + ' (' + (s.p10Pct >= 0 ? '+' : '') + s.p10Pct + '%) ~ 중앙 ' + fmtP(s.p50End, mkt) + ' ~ 낙관 ' + fmtP(s.p90End, mkt) + ' (+' + s.p90Pct + '%)' + probTxt + ' [' + (fc.engineUsed || '') + ']';
        renderForecastFanChart($('hfForecastCanvas'), fc);
      })
      .catch(function (err) {
        if ($('hfFcBody')) $('hfFcBody').textContent = '⚠️ 시계열 확률 밴드 계산에 실패했습니다: ' + hfErrText(err);
      });
  }

  /* ── 초기화 및 이벤트 바인딩 ── */
  function initHfModule() {
    if ($('btnHfConfig')) $('btnHfConfig').addEventListener('click', openHfModal);
    if ($('btnCloseHfModal')) $('btnCloseHfModal').addEventListener('click', closeHfModal);
    if ($('hfModalBackdrop')) {
      $('hfModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('hfModalBackdrop')) closeHfModal();
      });
    }
    if ($('btnSaveHfCfg')) {
      $('btnSaveHfCfg').addEventListener('click', function () {
        var tok = String($('hfTokenInput') ? $('hfTokenInput').value : '').trim();
        var ep = String($('hfChronosUrlInput') ? $('hfChronosUrlInput').value : '').trim();
        if (!tok && !ep) { setHfModalMsg('warn', 'Hugging Face Access Token(hf_...)을 입력해 주세요.'); return; }
        setHfModalMsg('wait', 'HF_TOKEN을 AES-GCM-256으로 암호화 저장 중…');
        hfFetchJson(EXTRACTOR_API + '/api/hf/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hfToken: tok, chronosEndpoint: ep })
        })
          .then(function (res) {
            var d = res.data || {};
            if (!res.ok) throw new Error(d.message || d.error || ('HTTP ' + res.status));
            if ($('hfTokenInput')) $('hfTokenInput').value = '';
            setHfModalMsg('ok', d.message || '저장 완료!');
            refreshHfConfig();
          })
          .catch(function (err) { setHfModalMsg('err', hfErrText(err) || '저장 실패'); });
      });
    }

    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && $('hfModalBackdrop') && !$('hfModalBackdrop').classList.contains('hidden')) {
        closeHfModal();
      }
    });

    /* 테마 변경 시 팬 차트 컬러 동기화 */
    if (typeof MutationObserver === 'function') {
      new MutationObserver(function () {
        var ch = window.__hfForecastChart;
        if (!ch || !ch.options) return;
        var light = isLight();
        var tc = light ? '#334155' : '#cbd5e1';
        var gc = light ? 'rgba(15, 23, 42, 0.10)' : 'rgba(148, 163, 184, 0.16)';
        try {
          if (ch.options.scales?.x?.ticks) ch.options.scales.x.ticks.color = tc;
          if (ch.options.scales?.y?.ticks) ch.options.scales.y.ticks.color = tc;
          if (ch.options.scales?.y?.grid) ch.options.scales.y.grid.color = gc;
          if (ch.options.plugins?.legend?.labels) ch.options.plugins.legend.labels.color = tc;
          ch.update('none');
        } catch (e) {}
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    refreshHfConfig();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initHfModule);
  } else {
    initHfModule();
  }

  window.__hfOnStockAnalyzed = injectHuggingFacePanel;
})();
