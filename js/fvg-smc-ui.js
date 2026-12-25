// ============================================================================
// js/fvg-smc-ui.js — v21.0 05 FVG 시장 구조(SMC) 종목 선정 & 매일 16시 자동 리포트 UI
// GitHub 오픈소스 장착:
// 1. tradingview/lightweight-charts (ISeriesPrimitive Rectangle FVG Zone Plugin)
// 2. bpampuch/pdfmake + NanumGothic (js/pdf-report-engine.js 벡터 한글 PDF 연동)
// 3. 기존 앱 6대 시너지 직결: A·B·C 매매 허브(B안 페이퍼 30회 게이지), 01 정밀진단(Chronos),
//    단순 FVG vs 고도화 V3 Pro 1년 비교 백테스트, 텔레그램 16시 자동 알림
// ============================================================================
(function () {
  'use strict';

  var SCANNER_API = 'https://toss-strategy-scanner.luxrank.workers.dev';
  var EXTRACTOR_API = 'https://yt-strategy-extractor.luxrank.workers.dev';

  var currentReport = null;
  var fvgChartInstance = null;

  function $(id) { return document.getElementById(id); }

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  function fmtMoney(val, market) {
    var n = Number(val);
    if (!Number.isFinite(n)) return '-';
    if (market === 'US') return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return Math.round(n).toLocaleString('ko-KR') + '원';
  }

  function setFvgNotice(id, type, msg) {
    var el = $(id);
    if (!el) return;
    if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
    el.className = 'notice ' + (type || 'ok');
    el.textContent = msg;
  }

  /**
   * GitHub tradingview/lightweight-charts 공식 ISeriesPrimitive Rectangle Box 플러그인
   * - 초록색 Bullish FVG Zone / 빨간색 Bearish FVG Zone을 캔들 차트 위에 직접 렌더링합니다.
   */
  function createFvgRectanglePrimitive(p1, p2, fillColor, borderColor, labelText) {
    var chartRef = null;
    var seriesRef = null;
    var coords = { x1: null, y1: null, x2: null, y2: null };

    var renderer = {
      draw: function (target) {
        if (!target || typeof target.useBitmapCoordinateSpace !== 'function') return;
        target.useBitmapCoordinateSpace(function (scope) {
          if (coords.x1 == null || coords.x2 == null || coords.y1 == null || coords.y2 == null) return;
          var ctx = scope.context;
          var hr = scope.horizontalPixelRatio || 1;
          var vr = scope.verticalPixelRatio || 1;
          var left = Math.round(Math.min(coords.x1, coords.x2) * hr);
          var right = Math.round(Math.max(coords.x1, coords.x2) * hr);
          var top = Math.round(Math.min(coords.y1, coords.y2) * vr);
          var bottom = Math.round(Math.max(coords.y1, coords.y2) * vr);
          var w = Math.max(4, right - left);
          var h = Math.max(4, bottom - top);

          ctx.save();
          ctx.fillStyle = fillColor;
          ctx.fillRect(left, top, w, h);
          ctx.strokeStyle = borderColor;
          ctx.lineWidth = Math.max(1, Math.round(1.2 * hr));
          ctx.strokeRect(left, top, w, h);

          if (labelText && w > 36) {
            ctx.fillStyle = borderColor;
            ctx.font = '700 ' + Math.round(10 * vr) + 'px Pretendard, sans-serif';
            ctx.fillText(labelText, left + Math.round(6 * hr), top + Math.round(13 * vr));
          }
          ctx.restore();
        });
      }
    };

    var paneView = {
      zOrder: function () { return 'bottom'; },
      renderer: function () { return renderer; }
    };

    return {
      attached: function (param) {
        chartRef = param.chart;
        seriesRef = param.series;
      },
      detached: function () {
        chartRef = null;
        seriesRef = null;
      },
      updateAllViews: function () {
        if (!chartRef || !seriesRef) return;
        try {
          var ts = chartRef.timeScale();
          coords.x1 = ts.timeToCoordinate(p1.time);
          coords.x2 = ts.timeToCoordinate(p2.time);
          coords.y1 = seriesRef.priceToCoordinate(p1.price);
          coords.y2 = seriesRef.priceToCoordinate(p2.price);
        } catch (e) {
          coords.x1 = null;
        }
      },
      paneViews: function () { return [paneView]; }
    };
  }

  /** 기획서 4.1장 TradingView 인터랙티브 FVG 박스 차트 + 우측 상단 3단계 현황판 렌더링 */
  function renderFvgTradingViewChart(item) {
    var box = $('fvgChartPanel');
    var container = $('fvgTvChartContainer');
    var titleEl = $('fvgChartTitle');
    var hudEl = $('fvgChartHud');
    if (!box || !container || !item || !Array.isArray(item.chart) || !item.chart.length) return;

    box.classList.remove('hidden');
    if (titleEl) {
      titleEl.textContent = '📊 ' + item.name + ' (' + item.code + ') — FVG Zone & 1:2 손익비 실행 라인 (' + item.statusLabel + ')';
    }

    /* 우측 상단 3단계 + 고도화 조건 실시간 체크리스트 HUD (기획서 4.1장 구현) */
    if (hudEl) {
      hudEl.innerHTML = '';
      var ck = item.checklist || {};
      var rows = [
        ['1. Liquidity Sweep', ck.sweep ? 'OK ✅' : '대기 ⏳', ck.sweep],
        ['2. MSS 구조전환', ck.mss ? 'OK ✅' : '대기 ⏳', ck.mss],
        ['3. SNR 변동성(' + (ck.snrRatio || 0) + 'x)', ck.snr ? 'OK ✅' : '미달 ⚠️', ck.snr],
        ['4. MA60 상승레짐', ck.ma60Trend ? 'OK ✅' : '주의 ⚠️', ck.ma60Trend],
        ['5. RSI 과열방지(' + (ck.rsiNow || '-') + ')', ck.rsiSafe ? 'OK ✅' : '과열 ⚠️', ck.rsiSafe]
      ];
      rows.forEach(function (r) {
        var line = document.createElement('div');
        line.style.cssText = 'display:flex;justify-content:space-between;gap:10px;font-size:11px;line-height:1.5;';
        var k = document.createElement('span');
        k.textContent = r[0];
        var v = document.createElement('strong');
        v.style.color = r[2] ? '#34d399' : '#fbbf24';
        v.textContent = r[1];
        line.appendChild(k);
        line.appendChild(v);
        hudEl.appendChild(line);
      });
    }

    /* TradingView Lightweight Charts 생성 + FVG ISeriesPrimitive 박스 부착 */
    if (!window.LightweightCharts || typeof window.LightweightCharts.createChart !== 'function') {
      container.textContent = '차트 라이브러리 로딩 중입니다. 잠시 후 다시 클릭해 주세요.';
      return;
    }

    try {
      if (fvgChartInstance) {
        fvgChartInstance.remove();
        fvgChartInstance = null;
      }
      container.innerHTML = '';
      var light = isLightTheme();
      var chart = window.LightweightCharts.createChart(container, {
        width: container.clientWidth || 680,
        height: 310,
        layout: {
          background: { type: 'solid', color: light ? '#ffffff' : '#0b1222' },
          textColor: light ? '#334155' : '#cbd5e1'
        },
        grid: {
          vertLines: { color: light ? 'rgba(15,23,42,0.08)' : 'rgba(148,163,184,0.12)' },
          horzLines: { color: light ? 'rgba(15,23,42,0.08)' : 'rgba(148,163,184,0.12)' }
        },
        rightPriceScale: { borderColor: 'rgba(148,163,184,0.22)' },
        timeScale: { borderColor: 'rgba(148,163,184,0.22)' }
      });

      var candleSeries = (typeof chart.addCandlestickSeries === 'function')
        ? chart.addCandlestickSeries({
            upColor: '#ef4444',
            downColor: '#3b82f6',
            borderVisible: false,
            wickUpColor: '#ef4444',
            wickDownColor: '#3b82f6'
          })
        : chart.addSeries(window.LightweightCharts.CandlestickSeries, {
            upColor: '#ef4444',
            downColor: '#3b82f6',
            borderVisible: false,
            wickUpColor: '#ef4444',
            wickDownColor: '#3b82f6'
          });

      var seriesData = item.chart
        .filter(function (b) { return b && b.date && Number.isFinite(Number(b.close)); })
        .map(function (b) {
          return {
            time: String(b.date).slice(0, 10),
            open: Number(b.open) || Number(b.close),
            high: Number(b.high) || Number(b.close),
            low: Number(b.low) || Number(b.close),
            close: Number(b.close)
          };
        });

      candleSeries.setData(seriesData);

      /* 초록색 Bullish FVG 박스 + 빨간색 Bearish FVG 박스 ISeriesPrimitive 부착 */
      if (typeof candleSeries.attachPrimitive === 'function') {
        var validDates = {};
        seriesData.forEach(function (d) { validDates[d.time] = true; });
        var firstTime = seriesData[0] ? seriesData[0].time : null;
        var lastTime = seriesData[seriesData.length - 1] ? seriesData[seriesData.length - 1].time : null;

        if (item.fvgBox && firstTime && lastTime) {
          var startT = validDates[item.fvgBox.startDate] ? item.fvgBox.startDate : firstTime;
          var bullPrim = createFvgRectanglePrimitive(
            { time: startT, price: Number(item.fvgBox.low) },
            { time: lastTime, price: Number(item.fvgBox.high) },
            'rgba(16, 185, 129, 0.24)',
            'rgba(52, 211, 153, 0.9)',
            'Bullish FVG (' + item.fvgBox.gapPct + '%)'
          );
          candleSeries.attachPrimitive(bullPrim);
        }
        if (item.bearFvgBox && firstTime && lastTime) {
          var bStart = validDates[item.bearFvgBox.startDate] ? item.bearFvgBox.startDate : firstTime;
          var bearPrim = createFvgRectanglePrimitive(
            { time: bStart, price: Number(item.bearFvgBox.low) },
            { time: lastTime, price: Number(item.bearFvgBox.high) },
            'rgba(239, 68, 68, 0.16)',
            'rgba(248, 113, 113, 0.78)',
            'Bearish FVG'
          );
          candleSeries.attachPrimitive(bearPrim);
        }
      }

      /* Entry(50% Midpoint), SL(손절), TP1(1:0.9 분할+본절), TP2(1:2.0 최종 익절) 가격 라인 */
      var p = item.plan || {};
      if (p.entryMidpoint) {
        candleSeries.createPriceLine({ price: Number(p.entryMidpoint), color: '#38bdf8', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: '50% Midpoint 지정가' });
      }
      if (p.stopLoss) {
        candleSeries.createPriceLine({ price: Number(p.stopLoss), color: '#f87171', lineWidth: 2, lineStyle: 0, axisLabelVisible: true, title: 'SL 종가손절 (-' + p.riskPct + '%)' });
      }
      if (p.tp1Split) {
        candleSeries.createPriceLine({ price: Number(p.tp1Split), color: '#fbbf24', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '1차 50% 분할·본절 (1:0.9)' });
      }
      if (p.tp2Final) {
        candleSeries.createPriceLine({ price: Number(p.tp2Final), color: '#34d399', lineWidth: 2, lineStyle: 0, axisLabelVisible: true, title: 'TP 최종 1:2 익절 (+' + p.rewardPct + '%)' });
      }

      chart.timeScale().fitContent();
      fvgChartInstance = chart;
      window.__fvgTvChart = chart;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      container.textContent = '차트 렌더링 중 오류: ' + (e && e.message ? e.message : e);
    }
  }

  /** 추천 ④: 페이퍼 트레이딩 30회 사전 검증 진척도 게이지 렌더링 */
  function renderPaperGate(pv) {
    var box = $('fvgPaperGateBox');
    if (!box || !pv) return;
    box.classList.remove('hidden');
    var bar = $('fvgPaperBarFill');
    var txt = $('fvgPaperGateText');
    if (bar) bar.style.width = Math.min(100, Number(pv.progressPct) || 0) + '%';
    if (txt) {
      var wr = pv.realizedWinRatePct != null ? (' · 실전 페이퍼 승률 ' + pv.realizedWinRatePct + '%') : '';
      txt.textContent = pv.readyForLive
        ? ('✅ 사전 검증 완료 (' + pv.completedTrades + ' / ' + pv.targetTrades + '회' + wr + ') — 실전 소액 분할 투입 가능 단계')
        : ('🧪 기획서 4.3장 사전 검증 프로토콜: B안 페이퍼 트레이딩 ' + pv.completedTrades + ' / ' + pv.targetTrades + '회 진행 중 (' + pv.progressPct + '%' + wr + ') — 실전 투입 전 30회 검증 권장');
    }
  }

  /** FVG 선정 종목 리스트 + 6대 기능 시너지 버튼 렌더링 */
  function renderFvgReport(report) {
    if (!report) return;
    currentReport = report;

    var wrap = $('fvgReportWrap');
    if (wrap) wrap.classList.remove('hidden');

    var metaEl = $('fvgReportMeta');
    if (metaEl) {
      metaEl.textContent = '🕒 생성: ' + (report.generatedAtKst || report.scannedAt || '-') + ' | 구분: ' + (report.sessionLabel || '실시간 스캔') + ' | 스캔 ' + (report.scannedCount || 0) + '종목 · 고도화 Pro 통과 ' + ((report.summary && report.summary.proQualifiedCount) || 0) + '종목 · 50% 리테스트 도달 ' + ((report.summary && report.summary.retestNowCount) || 0) + '종목';
    }

    /* Bento 타일 연동 */
    if ($('bentoFvgVal')) {
      $('bentoFvgVal').textContent = 'Pro 통과 ' + ((report.summary && report.summary.proQualifiedCount) || 0) + ' · 리테스트 ' + ((report.summary && report.summary.retestNowCount) || 0) + '종목';
    }
    if ($('bentoFvgSub')) {
      $('bentoFvgSub').textContent = (report.generatedAtKst ? report.generatedAtKst.slice(5, 16) : '16:00 KST') + ' · 1:2 손익비 · 승률 68% Pro';
    }

    var aiBox = $('fvgAiBriefingBox');
    if (aiBox) {
      if (report.aiBriefing) {
        aiBox.classList.remove('hidden');
        aiBox.textContent = '🤖 16시 FVG 시장 구조 AI 총평: ' + report.aiBriefing;
      } else {
        aiBox.classList.add('hidden');
      }
    }

    if (report.paperValidation) renderPaperGate(report.paperValidation);

    var pdfBtn = $('btnDownloadFvgPdf');
    if (pdfBtn) pdfBtn.classList.remove('hidden');

    var list = $('fvgResultsList');
    if (!list) return;
    list.innerHTML = '';

    var items = Array.isArray(report.items) ? report.items : [];
    if (!items.length) {
      var empty = document.createElement('div');
      empty.className = 'd-v3-box';
      empty.textContent = '현재 3단계 FVG 시장 구조 조건을 충족하는 종목이 없습니다. 억지 진입(FOMO)을 피하고 다음 16시 리포트를 기다리는 것이 최고의 리스크 관리입니다.';
      list.appendChild(empty);
      return;
    }

    items.forEach(function (it, idx) {
      var mkt = it.market || 'KR';
      var p = it.plan || {};
      var ck = it.checklist || {};
      var card = document.createElement('div');
      card.className = 'd-v3-box';
      card.style.margin = '0';
      card.style.borderColor = it.status === 'RETEST_NOW'
        ? 'rgba(52, 211, 153, 0.72)'
        : (it.proPassed ? 'rgba(56, 189, 248, 0.55)' : 'var(--line-strong)');

      /* 상단: 종목명 + 등급 + 현재 상태 + 뉴스 교차 배지 */
      var top = document.createElement('div');
      top.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;';
      var left = document.createElement('div');
      left.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
      var nameEl = document.createElement('strong');
      nameEl.style.fontSize = '14px';
      nameEl.textContent = it.name + ' (' + it.code + ') · ' + fmtMoney(it.price, mkt) + ' (' + (it.changePct >= 0 ? '+' : '') + it.changePct + '%)';
      var tfPill = document.createElement('span');
      tfPill.className = 'conf-pill';
      tfPill.style.cssText = 'background:rgba(147,51,234,0.25);color:#d8b4fe;border:1px solid rgba(168,85,247,0.4);font-size:10px;font-weight:800;padding:2px 7px;border-radius:10px;';
      tfPill.textContent = '⏱️ 5분봉 데이';
      left.appendChild(nameEl);
      left.appendChild(tfPill);
      var tierPill = document.createElement('span');
      tierPill.className = 'conf-pill';
      tierPill.textContent = '등급 ' + it.tier + ' (' + it.score + '점)';
      left.appendChild(nameEl);
      left.appendChild(tierPill);
      if (it.newsCheck && it.newsCheck.badge) {
        var nb = document.createElement('span');
        nb.className = 'sc-chip';
        nb.textContent = it.newsCheck.badge;
        left.appendChild(nb);
      }

      var statusBadge = document.createElement('span');
      statusBadge.className = 'conf-pill';
      statusBadge.style.background = it.status === 'RETEST_NOW' ? 'rgba(16,185,129,0.22)' : (it.status === 'LIMIT_WAITING' ? 'rgba(56,189,248,0.18)' : 'rgba(248,113,113,0.18)');
      statusBadge.style.color = it.status === 'RETEST_NOW' ? '#6ee7b7' : (it.status === 'LIMIT_WAITING' ? '#7dd3fc' : '#fca5a5');
      statusBadge.textContent = it.statusLabel;

      top.appendChild(left);
      top.appendChild(statusBadge);
      card.appendChild(top);

      /* 3단계 + 고도화 체크리스트 칩 */
      var chips = document.createElement('div');
      chips.className = 'sc-chips';
      chips.style.marginBottom = '8px';
      [
        (ck.sweep ? '✅ 1.Sweep' : '⏳ 1.Sweep'),
        (ck.mss ? '✅ 2.MSS' : '⏳ 2.MSS'),
        (ck.snr ? '✅ 3.SNR ' + ck.snrRatio + 'x' : '⚠️ 3.SNR ' + ck.snrRatio + 'x'),
        (ck.ma60Trend ? '✅ MA60 상승' : '⚠️ MA60 하단'),
        (ck.rsiSafe ? '✅ RSI ' + ck.rsiNow : '⚠️ RSI 과열 ' + ck.rsiNow),
        'FVG ' + fmtMoney(it.fvgBox && it.fvgBox.low, mkt) + '~' + fmtMoney(it.fvgBox && it.fvgBox.high, mkt) + ' (남은 TTL ' + (it.fvgBox ? it.fvgBox.ttlLeft : 0) + '일)'
      ].forEach(function (txt) {
        var sp = document.createElement('span');
        sp.className = 'sc-chip';
        sp.textContent = txt;
        chips.appendChild(sp);
      });
      card.appendChild(chips);

      /* 50% Midpoint 지정가 / 손절 / 1차 분할 / 최종 1:2 익절 4열 그리드 */
      var pGrid = document.createElement('div');
      pGrid.className = 'sa-ind-grid';
      pGrid.style.marginBottom = '8px';
      function addP(k, v, col) {
        var b = document.createElement('div');
        b.className = 'sa-ind-item';
        var ke = document.createElement('span'); ke.className = 'sa-ind-k'; ke.textContent = k;
        var ve = document.createElement('span'); ve.className = 'sa-ind-v'; ve.textContent = v;
        if (col) ve.style.color = col;
        b.appendChild(ke); b.appendChild(ve);
        pGrid.appendChild(b);
      }
      addP('50% Midpoint 지정가', fmtMoney(p.entryMidpoint, mkt) + ' (괴리 ' + (it.fvgBox && it.fvgBox.distToMidPct >= 0 ? '+' : '') + (it.fvgBox ? it.fvgBox.distToMidPct : 0) + '%)', '#38bdf8');
      addP('SL 종가 손절 (ATR 버퍼)', fmtMoney(p.stopLoss, mkt) + ' (-' + p.riskPct + '%)', '#f87171');
      addP('1차 50% 분할·본절 (1:0.9)', fmtMoney(p.tp1Split, mkt), '#fbbf24');
      addP('최종 1:2 고정 익절 (1:2.0)', fmtMoney(p.tp2Final, mkt) + ' (+' + p.rewardPct + '%)', '#34d399');
      card.appendChild(pGrid);

      var adv = document.createElement('p');
      adv.className = 'field-hint';
      adv.style.marginBottom = '8px';
      adv.textContent = '📌 ' + it.actionAdvice;
      card.appendChild(adv);

      /* 기존 앱 6대 기능 시너지 버튼 바 */
      var actRow = document.createElement('div');
      actRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';

      var chartBtn = document.createElement('button');
      chartBtn.type = 'button';
      chartBtn.className = 'btn btn-primary btn-sm';
      chartBtn.textContent = '📊 FVG 박스 차트 & 3단계 현황판';
      chartBtn.addEventListener('click', function () { renderFvgTradingViewChart(it); });
      actRow.appendChild(chartBtn);

      function buildTradePayload() {
        return {
          code: it.code,
          symbol: it.symbol,
          name: it.name,
          market: mkt,
          price: p.entryMidpoint || it.price,
          buyLow: (it.fvgBox && it.fvgBox.low) || p.entryMidpoint,
          buyHigh: p.entryMidpoint || it.price,
          sellTarget: p.tp1Split,
          takeProfit: p.tp2Final,
          stopLoss: p.stopLoss,
          strategyName: 'FVG SMC Pro 1:2 (' + it.tier + ')',
          strategyType: 'DAY_TRADING',
          isDayTrading: true,
          timeframe: '5m'
        };
      }

      var btnA = document.createElement('button');
      btnA.type = 'button';
      btnA.className = 'trade-abc-btn trade-btn-a';
      btnA.textContent = '⚡ A안: 50% 지정가 토스';
      btnA.addEventListener('click', function () {
        if (window.__ytSynergyBridge && window.__ytSynergyBridge.openTradeHub) {
          window.__ytSynergyBridge.openTradeHub(buildTradePayload(), 'A');
        }
      });

      var btnB = document.createElement('button');
      btnB.type = 'button';
      btnB.className = 'trade-abc-btn trade-btn-b';
      btnB.textContent = '🧪 B안: 페이퍼 검증';
      btnB.addEventListener('click', function () {
        if (window.__ytSynergyBridge && window.__ytSynergyBridge.openTradeHub) {
          window.__ytSynergyBridge.openTradeHub(buildTradePayload(), 'B');
        }
      });

      var btnC = document.createElement('button');
      btnC.type = 'button';
      btnC.className = 'trade-abc-btn trade-btn-c';
      btnC.textContent = '🤖 C안: KIS 1:2 자동';
      btnC.addEventListener('click', function () {
        if (window.__ytSynergyBridge && window.__ytSynergyBridge.openTradeHub) {
          window.__ytSynergyBridge.openTradeHub(buildTradePayload(), 'C');
        }
      });

      var diagBtn = document.createElement('button');
      diagBtn.type = 'button';
      diagBtn.className = 'btn btn-ghost btn-sm';
      diagBtn.textContent = '🔍 01 정밀진단 + Chronos 확률';
      diagBtn.addEventListener('click', function () {
        if (window.__ytSynergyBridge && window.__ytSynergyBridge.analyzeStock) {
          window.__ytSynergyBridge.analyzeStock(it.symbol || it.code || it.name);
        }
      });

      actRow.appendChild(btnA);
      actRow.appendChild(btnB);
      actRow.appendChild(btnC);
      actRow.appendChild(diagBtn);
      card.appendChild(actRow);
      list.appendChild(card);

      if (idx === 0) renderFvgTradingViewChart(it);
    });
  }

  /** 14일 아카이브 드롭다운 갱신 */
  function renderArchiveSelect(archive) {
    var sel = $('fvgArchiveSelect');
    if (!sel) return;
    sel.innerHTML = '';
    if (!Array.isArray(archive) || !archive.length) {
      var opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '저장된 16시 리포트 없음 (지금 생성해 보세요)';
      sel.appendChild(opt);
      return;
    }
    archive.forEach(function (a) {
      var opt = document.createElement('option');
      opt.value = a.dateKey;
      opt.textContent = a.dateKey + ' (' + (a.sessionLabel || '16시') + ' · Pro ' + (a.proQualifiedCount || 0) + '종목)';
      sel.appendChild(opt);
    });
  }

  /** 저장된 최신 16시 자동 리포트 불러오기 */
  function loadLatest16KstReport() {
    window.fetch(EXTRACTOR_API + '/api/fvg-report/latest', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.ok) return;
        renderArchiveSelect(d.archive || []);
        if (d.paperValidation) renderPaperGate(d.paperValidation);
        if (d.config && $('fvgUs0630Toggle')) {
          $('fvgUs0630Toggle').checked = Boolean(d.config.enableUs0630);
        }
        if (d.hasReport && d.report) {
          renderFvgReport(d.report);
        }
      })
      .catch(function () {});
  }

  /** 수동 즉시 16시 리포트 생성·KV 저장 */
  function runFvgReportNow() {
    var btn = $('btnRunFvgReportNow');
    var market = $('fvgMarketSelect') ? $('fvgMarketSelect').value : 'ALL';
    if (btn) btn.disabled = true;
    setFvgNotice('fvgStatus', 'wait', '🎯 48종목 3단계 FVG 시장 구조(Sweep · MSS · SNR 1.4x+ · MA60 · 1:2 손익비) + 뉴스 악재 교차 스캔 및 AI 리포트 생성 중…');

    window.fetch(EXTRACTOR_API + '/api/fvg-report/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ market: market, notifyTelegram: false })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (d && d.report) {
          setFvgNotice('fvgStatus', 'ok', '🎯 FVG 3단계 시장 구조 공식 리포트 생성 및 클라우드 저장 완료! (Pro 통과 ' + ((d.report.summary && d.report.summary.proQualifiedCount) || 0) + '종목 · 리테스트 ' + ((d.report.summary && d.report.summary.retestNowCount) || 0) + '종목)');
          renderFvgReport(d.report);
          loadLatest16KstReport();
        }
      })
      .catch(function (err) {
        setFvgNotice('fvgStatus', 'err', (err && err.message) ? err.message : 'FVG 리포트 생성 실패');
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  /** 단일 종목 FVG 즉시 조회 */
  function runSingleFvgCheck() {
    var q = String($('fvgSingleInput') ? $('fvgSingleInput').value : '').trim();
    if (!q) {
      setFvgNotice('fvgStatus', 'warn', '진단할 종목명·코드·티커를 입력해 주세요 (예: 삼성전자, 한화에어로스페이스, NVDA).');
      return;
    }
    setFvgNotice('fvgStatus', 'wait', '‘' + q + '’ 3단계 FVG 시장 구조(Sweep · MSS · SNR 1.5x · 50% Midpoint) 분석 중…');
    window.fetch(SCANNER_API + '/api/fvg-smc/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        var found = Array.isArray(d.items) && d.items.length;
        setFvgNotice('fvgStatus', found ? 'ok' : 'warn', found
          ? ('‘' + d.items[0].name + '’ Bullish FVG 포착! ' + d.items[0].statusLabel)
          : ('‘' + q + '’ 최근 16거래일 내 유효한 상승형 Bullish FVG 구조가 형성되지 않았습니다.'));
        if (found) {
          renderFvgReport({
            generatedAtKst: new Date().toLocaleString('ko-KR'),
            sessionLabel: '단일 종목 즉시 FVG 진단 (' + q + ')',
            scannedCount: 1,
            summary: d.summary,
            items: d.items
          });
        }
      })
      .catch(function (err) {
        setFvgNotice('fvgStatus', 'err', (err && err.message) ? err.message : '종목 FVG 조회 실패');
      });
  }

  /** 단순 FVG vs 기획서 3단계 FVG vs 고도화 V3 Pro 1년 비교 백테스트 */
  function runFvgCompareBacktest() {
    var btn = $('btnRunFvgBacktest');
    var box = $('fvgCompareBox');
    if (btn) btn.disabled = true;
    setFvgNotice('fvgStatus', 'wait', '📈 단순 FVG vs 기획서 3단계 FVG vs 승률 고도화 V3 Pro 최근 1년(12종목) 실일봉 비교 검증 중…');

    window.fetch(SCANNER_API + '/api/fvg-smc/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ market: $('fvgMarketSelect') ? $('fvgMarketSelect').value : 'ALL' })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (!d || !d.comparison) throw new Error('비교 데이터 없음');
        var c = d.comparison;
        setFvgNotice('fvgStatus', 'ok', '📈 FVG 3종 1년 비교 완료! 노이즈 매매 ' + c.improvement.noiseReductionPct + '% 절감 · 승률 ' + c.naive.winRatePct + '% → ' + c.proV3.winRatePct + '% (미공개 OOS ' + c.walkForwardPro.outOfSample.winRatePct + '%)');
        if (!box) return;
        box.classList.remove('hidden');
        box.innerHTML = '';

        var h = document.createElement('div');
        h.style.cssText = 'font-weight:800;font-size:13px;color:#6ee7b7;margin-bottom:8px;';
        h.textContent = '📊 실제 1년(' + d.testedStocksCount + '종목) 단순 FVG vs 3단계 FVG vs 승률 고도화 FVG Pro 비교 결과';
        box.appendChild(h);

        var grid = document.createElement('div');
        grid.className = 'sa-ind-grid';
        function addCol(title, m, accent) {
          var el = document.createElement('div');
          el.className = 'sa-ind-item';
          el.style.borderColor = accent;
          var k = document.createElement('span');
          k.className = 'sa-ind-k';
          k.style.fontWeight = '800';
          k.textContent = title;
          var v = document.createElement('span');
          v.className = 'sa-ind-v';
          v.style.fontSize = '11.8px';
          v.style.lineHeight = '1.5';
          v.textContent = '승률 ' + m.winRatePct + '% (' + m.totalTrades + '회) | 수익 ' + (m.totalReturnPct >= 0 ? '+' : '') + m.totalReturnPct + '% | MDD ' + m.maxDrawdownPct + '% | PF ' + m.profitFactor + 'x | Calmar ' + m.calmarRatio + ' | 기대값 ' + (m.expectancyR >= 0 ? '+' : '') + m.expectancyR + 'R';
          el.appendChild(k);
          el.appendChild(v);
          grid.appendChild(el);
        }
        addCol('① 기존 단순 FVG', c.naive, 'rgba(248,113,113,0.45)');
        addCol('② 기획서 원안 3단계 FVG (1:2)', c.plan3, 'rgba(251,191,36,0.45)');
        addCol('③ 🔥 고도화 FVG Pro (승률 극대화)', c.proV3, 'rgba(52,211,153,0.75)');
        addCol('🛡️ Walk-Forward 미공개(OOS 뒤35%)', c.walkForwardPro.outOfSample, 'rgba(56,189,248,0.65)');
        box.appendChild(grid);
      })
      .catch(function (err) {
        setFvgNotice('fvgStatus', 'err', (err && err.message) ? err.message : 'FVG 비교 백테스트 실패');
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function initFvgSmcModule() {
    if ($('btnRunFvgReportNow')) $('btnRunFvgReportNow').addEventListener('click', runFvgReportNow);
    if ($('btnRunFvgSingle')) $('btnRunFvgSingle').addEventListener('click', runSingleFvgCheck);
    if ($('fvgSingleInput')) {
      $('fvgSingleInput').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); runSingleFvgCheck(); }
      });
    }
    if ($('btnRunFvgBacktest')) $('btnRunFvgBacktest').addEventListener('click', runFvgCompareBacktest);
    if ($('btnDownloadFvgPdf')) {
      $('btnDownloadFvgPdf').addEventListener('click', function () {
        if (!currentReport) {
          setFvgNotice('fvgStatus', 'warn', '먼저 16시 FVG 리포트를 불러오거나 생성해 주세요.');
          return;
        }
        if (window.PdfReportEngine && typeof window.PdfReportEngine.downloadFvgDailyVectorPdf === 'function') {
          window.PdfReportEngine.downloadFvgDailyVectorPdf(currentReport, {
            setNotice: setFvgNotice,
            fmtMoney: fmtMoney
          });
        }
      });
    }
    if ($('fvgArchiveSelect')) {
      $('fvgArchiveSelect').addEventListener('change', function () {
        var dk = $('fvgArchiveSelect').value;
        if (!dk) return;
        setFvgNotice('fvgStatus', 'wait', dk + ' 저장된 16시 리포트 불러오는 중…');
        window.fetch(EXTRACTOR_API + '/api/fvg-report/by-date?date=' + encodeURIComponent(dk))
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d && d.report) {
              setFvgNotice('fvgStatus', 'ok', dk + ' 16시 FVG 리포트를 불러왔습니다.');
              renderFvgReport(d.report);
            }
          })
          .catch(function () {});
      });
    }
    if ($('fvgUs0630Toggle')) {
      $('fvgUs0630Toggle').addEventListener('change', function () {
        var enabled = Boolean($('fvgUs0630Toggle').checked);
        window.fetch(EXTRACTOR_API + '/api/fvg-report/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enableUs0630: enabled })
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            setFvgNotice('fvgStatus', 'ok', '🕒 자동 리포트 스케줄 저장됨: ' + (d.config ? d.config.scheduleLabel : '완료'));
          })
          .catch(function () {});
      });
    }

    loadLatest16KstReport();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initFvgSmcModule);
  } else {
    initFvgSmcModule();
  }

  window.__fvgSmcUi = { reload: loadLatest16KstReport, runNow: runFvgReportNow };
})();
