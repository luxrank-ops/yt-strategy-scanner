// ==========================================================================
// js/huggingface-ui.js — v18.0 허깅페이스 금융 AI 3대장 프론트엔드 모듈
// 1순위: KR-FinBert-SC / ProsusAI/finbert 실시간 뉴스 호재·악재 감성 카드 & 악재 경고
// 2순위: Chronos 호환 향후 10거래일 확률 주가 밴드 (Chart.js Fan Chart + 도달 확률)
// 3순위: Whisper-large-v3-turbo 음성·오디오 파일 매매법 자동 받아쓰기 (STEP 1)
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

  /* ── 0. 상단 [🤗 HF AI] 설정 모달 ── */
  function refreshHfConfig() {
    window.fetch(EXTRACTOR_API + '/api/hf/config', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.ok) return;
        var lbl = $('hfNavLabel');
        var btn = $('btnHfConfig');
        if (lbl && btn) {
          lbl.textContent = d.configured ? 'HF AI ON' : 'HF AI';
          btn.classList.toggle('ok', Boolean(d.configured));
        }
        var box = $('hfConfigSummary');
        if (box) {
          box.textContent = d.configured
            ? ('✅ Hugging Face API 연동됨 (' + (d.maskedToken || '암호화됨') + ') · 국내 KR-FinBert-SC / 미국 FinBERT / Whisper-v3-turbo 가동 중')
            : '⚡ 현재 [무료 하이브리드 모드]로 작동 중입니다. 무료 HF_TOKEN을 등록하면 서울대 KR-FinBert-SC · ProsusAI/finbert · Whisper-v3-turbo 정밀 추론으로 자동 업그레이드됩니다!';
        }
      })
      .catch(function () {});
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
    window.fetch(EXTRACTOR_API + '/api/hf/sentiment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: st.name, code: st.code, market: mkt })
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var el = $('hfSentBody');
        if (!el || !d || !d.ok) return;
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
      .catch(function () {
        if ($('hfSentBody')) $('hfSentBody').textContent = '뉴스 감성 데이터를 불러오지 못했습니다.';
      });

    /* 2순위 API 호출 */
    window.fetch(EXTRACTOR_API + '/api/hf/forecast', {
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
      .then(function (r) { return r.json(); })
      .then(function (fc) {
        var el = $('hfFcBody');
        if (!el || !fc || !fc.ok || !fc.summary) return;
        window.__lastHfForecast = fc;
        var s = fc.summary;
        var probTxt = '';
        if (s.targetReachProbPct != null) probTxt += ' | 10일내 목표가 도달 확률 ' + s.targetReachProbPct + '%';
        if (s.stopHitProbPct != null) probTxt += ' · 손절 이탈 확률 ' + s.stopHitProbPct + '%';
        el.textContent = '10거래일 예상 범위: 보수 ' + fmtP(s.p10End, mkt) + ' (' + (s.p10Pct >= 0 ? '+' : '') + s.p10Pct + '%) ~ 중앙 ' + fmtP(s.p50End, mkt) + ' ~ 낙관 ' + fmtP(s.p90End, mkt) + ' (+' + s.p90Pct + '%)' + probTxt + ' [' + (fc.engineUsed || '') + ']';
        renderForecastFanChart($('hfForecastCanvas'), fc);
      })
      .catch(function () {
        if ($('hfFcBody')) $('hfFcBody').textContent = '시계열 확률 밴드 계산에 실패했습니다.';
      });
  }

  /* ── 3순위: STEP 1 음성·오디오 매매법 자동 받아쓰기 (Whisper-v3-turbo / Gemini 폴백) ── */
  function handleAudioFileSelected(file) {
    if (!file) return;
    if (Number(file.size || 0) > 8 * 1024 * 1024) {
      if ($('pdfStatus')) {
        $('pdfStatus').className = 'notice err';
        $('pdfStatus').textContent = '음성·오디오 파일은 최대 8MB까지만 지원합니다.';
      }
      return;
    }
    var statusEl = $('pdfStatus');
    if (statusEl) {
      statusEl.className = 'notice wait';
      statusEl.textContent = '🎙️ ‘' + file.name + '’ 음성 파일을 Whisper AI로 한국어 텍스트 변환 중… (약 5~15초)';
    }

    var reader = new FileReader();
    reader.onload = function () {
      var dataUrl = String(reader.result || '');
      var b64 = dataUrl.indexOf(',') >= 0 ? dataUrl.split(',')[1] : dataUrl;
      var mime = file.type || 'audio/mpeg';

      window.fetch(EXTRACTOR_API + '/api/hf/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64: b64, mimeType: mime, fileName: file.name })
      })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
        .then(function (d) {
          var manualWrap = $('manualWrap');
          var manualTa = $('manualTranscript');
          if (manualWrap) manualWrap.open = true;
          if (manualTa) {
            var prev = manualTa.value ? (manualTa.value.trim() + '\n\n') : '';
            manualTa.value = prev + '[🎙️ 음성 받아쓰기: ' + file.name + ']\n' + (d.transcript || '');
          }
          if (statusEl) {
            statusEl.className = 'notice ok';
            statusEl.textContent = (d.message || '🎙️ 음성 텍스트 변환 완료!') + ' (' + (d.engineUsed || '') + ')';
          }
        })
        .catch(function (err) {
          if (statusEl) {
            statusEl.className = 'notice err';
            statusEl.textContent = err.message || '음성 변환에 실패했습니다.';
          }
        });
    };
    reader.readAsDataURL(file);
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
        window.fetch(EXTRACTOR_API + '/api/hf/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hfToken: tok, chronosEndpoint: ep })
        })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
          .then(function (d) {
            if ($('hfTokenInput')) $('hfTokenInput').value = '';
            setHfModalMsg('ok', d.message || '저장 완료!');
            refreshHfConfig();
          })
          .catch(function (err) { setHfModalMsg('err', err.message || '저장 실패'); });
      });
    }

    if ($('btnAudioTranscribe') && $('audioFileInput')) {
      $('btnAudioTranscribe').addEventListener('click', function () { $('audioFileInput').click(); });
      $('audioFileInput').addEventListener('change', function () {
        var f = $('audioFileInput').files && $('audioFileInput').files[0];
        if (f) handleAudioFileSelected(f);
        $('audioFileInput').value = '';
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
