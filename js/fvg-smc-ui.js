// ============================================================================
// js/fvg-smc-ui.js — v22.7(FVG 리포트 v2.0) 05 FVG 시장 구조(SMC) 종목 선정 & 매일 16시 자동 리포트 UI
// GitHub 오픈소스 장착:
// 1. tradingview/lightweight-charts (ISeriesPrimitive Rectangle FVG Zone Plugin)
// 2. bpampuch/pdfmake + NanumGothic (js/pdf-report-engine.js 벡터 한글 PDF 연동)
// 3. erikfox/wilson-interval + simple-statistics (서버 fvg-winrate.js) — 실측 승률·Wilson 하한·손익분기
// v2.0 반영:
// - 결론 1줄 · 시장 국면(브레드스/ADX/ATR) · 확정 일봉 데이터 기준 · 신규 도달/유지/무효화 태그
// - 종목별 실측 승률 XX%(W/N)·비용 후 기댓값·PF·손익분기 대비 우위·배지(검증 후보/소표본 참고/우위 없음/표본 없음)
// - 정렬(종합/실측 승률/기댓값·PF/손익비 R:R) + 필터(표본 N≥10만, 기댓값(+)만) — 기본 OFF(알림 이동 강조 호환)
// - 무효화 조건 · 반론 1줄 · 하위호환(통계 없는 구 리포트 안전 렌더) · 모든 외부 문자열 textContent(XSS 안전)
// ============================================================================
(function () {
  'use strict';

  var SCANNER_API = 'https://toss-strategy-scanner.luxrank.workers.dev';
  var EXTRACTOR_API = 'https://yt-strategy-extractor.luxrank.workers.dev';

  var currentReport = null;
  var fvgChartInstance = null;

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
  var FVG_RJ_GROUP = ['fvgReport', 'fvgSingle', 'fvgBacktest'];

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  function fmtMoney(val, market) {
    var n = Number(val);
    if (!Number.isFinite(n)) return '-';
    if (market === 'US') return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return Math.round(n).toLocaleString('ko-KR') + '원';
  }

  function pctStr(v, digits) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '-';
    var s = n.toFixed(digits == null ? 2 : digits);
    return (n >= 0 ? '+' : '') + s;
  }

  function setFvgNotice(id, type, msg) {
    var el = $(id);
    if (!el) return;
    if (!msg) { el.className = 'notice hidden'; el.textContent = ''; return; }
    el.className = 'notice ' + (type || 'ok');
    el.textContent = msg;
  }

  function badgeColors(badge) {
    if (badge === '검증 후보') return { bg: 'rgba(16,185,129,0.22)', fg: 'var(--fg-mint)', bd: 'rgba(52,211,153,0.6)' };
    if (badge === '소표본 참고') return { bg: 'rgba(251,191,36,0.18)', fg: 'var(--fg-gold)', bd: 'rgba(251,191,36,0.5)' };
    if (badge === '우위 없음') return { bg: 'rgba(248,113,113,0.16)', fg: 'var(--fg-rose)', bd: 'rgba(248,113,113,0.45)' };
    return { bg: 'rgba(148,163,184,0.16)', fg: 'var(--fg-slate2)', bd: 'rgba(148,163,184,0.4)' };
  }

  function changeMeta(changeStatus) {
    var map = {
      NEW: ['🆕', '신규 포착'], NEW_REACH: ['🆕', '신규 도달'], MAINTAINED: ['➖', '유지'],
      INVALIDATED: ['🔴', '무효화'], EXPIRED: ['⌛', '만료'], STOPPED: ['🛑', '청산(손절/본절)'],
      TP2_DONE: ['✅', '2R 달성'], TIME_EXIT: ['⌛', '시간청산'], FILLED_OPEN: ['📌', '체결 진행'],
      UNFILLED_SKIP: ['⏭️', '미도달 철회'], UPDATED: ['🔄', '갱신']
    };
    return map[changeStatus] || null;
  }

  function statOf(it) { return (it && it.winRateStats) || null; }
  function nOf(it) { var s = statOf(it); return s ? (Number(s.sampleSize) || 0) : 0; }

  function sortOrder(items, sortKey) {
    var arr = (items || []).slice();
    function num(v, d) { var n = Number(v); return Number.isFinite(n) ? n : d; }
    function group(it) { return nOf(it) >= 10 ? 1 : 0; }
    function key(it) {
      var s = statOf(it) || {};
      var p = it.plan || {};
      if (sortKey === 'winrate') return [num(s.wilsonLowerPct, -1), num(s.winRatePct, -1), num(s.rankScore, -1)];
      if (sortKey === 'expectancy') return [num(s.expectancyPct, -999), num(s.profitFactor, -1), num(s.rankScore, -1)];
      if (sortKey === 'rr') return [num(p.rrAfterCost != null ? p.rrAfterCost : s.rrAfterCost, -1), num(s.expectancyPct, -999), num(s.rankScore, -1)];
      return [num(s.rankScore, -1), num(s.wilsonLowerPct, -1), num(s.winRateEdgePct, -999), num(it.score, 0)];
    }
    arr.sort(function (a, b) {
      var g = group(b) - group(a);
      if (g !== 0) return g;
      var ka = key(a), kb = key(b);
      for (var i = 0; i < ka.length; i++) { if (kb[i] !== ka[i]) return kb[i] - ka[i]; }
      return 0;
    });
    return arr;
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
      attached: function (param) { chartRef = param.chart; seriesRef = param.series; },
      detached: function () { chartRef = null; seriesRef = null; },
      updateAllViews: function () {
        if (!chartRef || !seriesRef) return;
        try {
          var ts = chartRef.timeScale();
          coords.x1 = ts.timeToCoordinate(p1.time);
          coords.x2 = ts.timeToCoordinate(p2.time);
          coords.y1 = seriesRef.priceToCoordinate(p1.price);
          coords.y2 = seriesRef.priceToCoordinate(p2.price);
        } catch (e) { coords.x1 = null; }
      },
      paneViews: function () { return [paneView]; }
    };
  }

  /** TradingView 인터랙티브 FVG 박스 차트 + 우측 상단 3단계 현황판 렌더링 */
  function renderFvgTradingViewChart(item) {
    var box = $('fvgChartPanel');
    var container = $('fvgTvChartContainer');
    var titleEl = $('fvgChartTitle');
    var hudEl = $('fvgChartHud');
    if (!box || !container || !item || !Array.isArray(item.chart) || !item.chart.length) return;

    box.classList.remove('hidden');
    if (titleEl) {
      titleEl.textContent = '📊 ' + item.name + ' (' + item.code + ') — FVG Zone & 실행 라인 (' + (item.statusLabel || item.status || '') + ')';
    }

    if (hudEl) {
      hudEl.innerHTML = '';
      var ck = item.checklist || {};
      var rows = [
        ['1. Liquidity Sweep', ck.sweep ? 'OK ✅' : '대기 ⏳', ck.sweep],
        ['2. MSS 구조전환', ck.mss ? 'OK ✅' : '대기 ⏳', ck.mss],
        ['3. SNR 변동성(' + (ck.snrRatio || 0) + 'x)', ck.snr ? 'OK ✅' : '미달 ⚠️', ck.snr],
        ['4. MA60 상승레짐', ck.ma60Trend ? 'OK ✅' : '주의 ⚠️', ck.ma60Trend],
        ['5. RSI 과열방지(' + (ck.rsiNow != null ? ck.rsiNow : '-') + ')', ck.rsiSafe ? 'OK ✅' : '과열 ⚠️', ck.rsiSafe]
      ];
      if (ck.adx14 != null) rows.push(['6. ADX(14) 추세(' + ck.adx14 + ')', ck.adx14 >= 20 ? '추세 ✅' : '약함 ⚠️', ck.adx14 >= 20]);
      rows.forEach(function (r) {
        var line = document.createElement('div');
        line.style.cssText = 'display:flex;justify-content:space-between;gap:10px;font-size:11px;line-height:1.5;';
        var k = document.createElement('span');
        k.textContent = r[0];
        var v = document.createElement('strong');
        // #fvgChartHud 는 다크/라이트 모두 짙은 배경(rgba(11,17,32,.88))이므로 밝은 색을 유지한다
        v.style.color = r[2] ? '#34d399' : '#fbbf24';
        v.textContent = r[1];
        line.appendChild(k);
        line.appendChild(v);
        hudEl.appendChild(line);
      });
    }

    if (!window.LightweightCharts || typeof window.LightweightCharts.createChart !== 'function') {
      container.textContent = '차트 라이브러리 로딩 중입니다. 잠시 후 다시 클릭해 주세요.';
      return;
    }

    try {
      if (fvgChartInstance) { fvgChartInstance.remove(); fvgChartInstance = null; }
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
        ? chart.addCandlestickSeries({ upColor: '#ef4444', downColor: '#3b82f6', borderVisible: false, wickUpColor: '#ef4444', wickDownColor: '#3b82f6' })
        : chart.addSeries(window.LightweightCharts.CandlestickSeries, { upColor: '#ef4444', downColor: '#3b82f6', borderVisible: false, wickUpColor: '#ef4444', wickDownColor: '#3b82f6' });

      var seriesData = item.chart
        .filter(function (b) { return b && b.date && Number.isFinite(Number(b.close)); })
        .map(function (b) {
          return { time: String(b.date).slice(0, 10), open: Number(b.open) || Number(b.close), high: Number(b.high) || Number(b.close), low: Number(b.low) || Number(b.close), close: Number(b.close) };
        });

      candleSeries.setData(seriesData);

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
            'rgba(16, 185, 129, 0.24)', 'rgba(52, 211, 153, 0.9)', 'Bullish FVG (' + item.fvgBox.gapPct + '%)'
          );
          candleSeries.attachPrimitive(bullPrim);
        }
        if (item.bearFvgBox && firstTime && lastTime) {
          var bStart = validDates[item.bearFvgBox.startDate] ? item.bearFvgBox.startDate : firstTime;
          var bearPrim = createFvgRectanglePrimitive(
            { time: bStart, price: Number(item.bearFvgBox.low) },
            { time: lastTime, price: Number(item.bearFvgBox.high) },
            'rgba(239, 68, 68, 0.16)', 'rgba(248, 113, 113, 0.78)', 'Bearish FVG'
          );
          candleSeries.attachPrimitive(bearPrim);
        }
      }

      var p = item.plan || {};
      if (p.entryMidpoint) candleSeries.createPriceLine({ price: Number(p.entryMidpoint), color: '#38bdf8', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: '50% Midpoint 지정가' });
      if (p.stopLoss) candleSeries.createPriceLine({ price: Number(p.stopLoss), color: '#f87171', lineWidth: 2, lineStyle: 0, axisLabelVisible: true, title: 'SL 종가손절 (-' + p.riskPct + '%)' });
      if (p.tp1Split) candleSeries.createPriceLine({ price: Number(p.tp1Split), color: '#fbbf24', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '1차 50% 분할·본절 (1:0.9)' });
      if (p.tp2Final) candleSeries.createPriceLine({ price: Number(p.tp2Final), color: '#34d399', lineWidth: 2, lineStyle: 0, axisLabelVisible: true, title: 'TP 최종 1:2 익절 (+' + p.rewardPct + '%)' });

      chart.timeScale().fitContent();
      fvgChartInstance = chart;
      window.__fvgTvChart = chart;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      container.textContent = '차트 렌더링 중 오류: ' + (e && e.message ? e.message : e);
    }
  }

  /** B안 페이퍼 트레이딩 30회 사전 검증 진척도 게이지 렌더링 */
  function renderPaperGate(pv) {
    var box = $('fvgPaperGateBox');
    if (!box || !pv) return;
    box.classList.remove('hidden');
    var bar = $('fvgPaperBarFill');
    var txt = $('fvgPaperGateText');
    if (bar) bar.style.width = Math.min(100, Number(pv.progressPct) || 0) + '%';
    if (txt) {
      var wr = pv.realizedWinRatePct != null ? (' · 페이퍼 승률 ' + pv.realizedWinRatePct + '%') : '';
      txt.textContent = pv.readyForLive
        ? ('✅ 페이퍼 사전 검증 완료 (' + pv.completedTrades + ' / ' + pv.targetTrades + '회' + wr + ')')
        : ('🧪 페이퍼 사전 검증: ' + pv.completedTrades + ' / ' + pv.targetTrades + '회 진행 중 (' + pv.progressPct + '%' + wr + ') — 실전 투입 전 검증 권장');
    }
  }

  function renderReportHeader(report) {
    var di = report.dataIntegrity || null;
    var metaEl = $('fvgReportMeta');
    if (metaEl) {
      var statuses = Array.isArray(report.items) ? report.items : [];
      var activeNew = statuses.filter(function (x) { return x.status === 'RETEST_NOW' || x.status === 'LIMIT_WAITING'; }).length;
      var verified = statuses.filter(function (x) { return x.winRateStats && x.winRateStats.badge === '검증 후보'; }).length;
      var parts = [
        '🕒 ' + (report.generatedAtKst || report.scannedAt || '-'),
        report.sessionLabel || '실시간 스캔',
        '확정 일봉 ' + (report.scannedCount || 0) + '종목',
        '활성 후보 ' + activeNew + ' · 검증 후보 ' + verified
      ];
      if (di) {
        parts.push('부분봉 제외 ' + (di.partialDropped || 0));
        if (di.markets) {
          var mk = [];
          if (di.markets.KR && di.markets.KR.lastBarDate) mk.push('KR ' + di.markets.KR.lastBarDate + (di.markets.KR.stale ? '(지연)' : ''));
          if (di.markets.US && di.markets.US.lastBarDate) mk.push('US ' + di.markets.US.lastBarDate + (di.markets.US.stale ? '(지연)' : ''));
          if (mk.length) parts.push(mk.join(' · '));
        }
      }
      metaEl.textContent = parts.join(' | ');
    }

    var concEl = $('fvgConclusionBox');
    if (concEl) {
      if (report.conclusion && report.conclusion.headline) {
        concEl.classList.remove('hidden');
        var c = report.conclusion.counts || {};
        concEl.textContent = '🎯 결론: ' + report.conclusion.headline + ' — 검증 후보 ' + (c.verified || 0) + ' · 소표본 참고 ' + (c.lowSample || 0) + ' · 활성/관찰 ' + (c.active || 0) + ' · 무효화·만료 ' + (c.invalidated || 0) + ' · 신규 도달 ' + (c.newReach || 0);
      } else {
        concEl.classList.add('hidden');
        concEl.textContent = '';
      }
    }

    var regEl = $('fvgRegimeBox');
    if (regEl) {
      var rg = report.regime;
      if (rg && rg.overall && rg.overall.count) {
        regEl.classList.remove('hidden');
        regEl.innerHTML = '';
        function addRegLine(label, b) {
          if (!b || !b.count) return;
          var d = document.createElement('div');
          d.textContent = label + ': ' + (b.text || '');
          regEl.appendChild(d);
        }
        addRegLine('📊 시장 국면(스캔 유니버스)', rg.overall);
        addRegLine('KR', rg.KR);
        addRegLine('US', rg.US);
      } else {
        regEl.classList.add('hidden');
        regEl.textContent = '';
      }
    }

    var controls = $('fvgReportControls');
    if (controls) controls.classList.toggle('hidden', !(Array.isArray(report.items) && report.items.length));
  }

  function addPill(parent, text, style) {
    var sp = document.createElement('span');
    sp.className = 'conf-pill';
    if (style) sp.style.cssText = style;
    sp.textContent = text;
    parent.appendChild(sp);
    return sp;
  }

  function buildFvgCard(it, idx) {
    var mkt = it.market || 'KR';
    var p = it.plan || {};
    var ck = it.checklist || {};
    var s = statOf(it);
    var card = document.createElement('div');
    card.className = 'd-v3-box';
    card.setAttribute('data-code', String(it.code || ''));
    card.style.margin = '0';
    card.style.borderColor = it.status === 'RETEST_NOW'
      ? 'rgba(52, 211, 153, 0.72)'
      : (it.proPassed ? 'rgba(56, 189, 248, 0.55)' : 'var(--line-strong)');

    // 상단: 종목명 + 등급 + 변화/상태 + 뉴스
    var top = document.createElement('div');
    top.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;';
    var left = document.createElement('div');
    left.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
    var nameEl = document.createElement('strong');
    nameEl.style.fontSize = '14px';
    nameEl.textContent = (it.name || '') + ' (' + (it.code || '') + ') · ' + fmtMoney(it.price, mkt) + ' (' + (it.changePct >= 0 ? '+' : '') + (it.changePct != null ? it.changePct : 0) + '%)';
    left.appendChild(nameEl);

    addPill(left, '일봉', 'background:rgba(99,102,241,0.2);color:var(--fg-indigosoft);border:1px solid rgba(129,140,248,0.4);font-size:10px;font-weight:800;padding:2px 7px;border-radius:10px;');

    var tierVal = it.qualityTier || it.tier || '-';
    var tierCol = tierVal === 'A' ? 'var(--fg-mint)' : (tierVal === 'B' ? 'var(--fg-sky)' : (tierVal === 'C' ? 'var(--fg-gold)' : 'var(--fg-slate2)'));
    addPill(left, '등급 ' + tierVal + (it.score != null ? ' · 구조점수 ' + it.score : ''), 'color:' + tierCol + ';');

    var cm = changeMeta(it.changeStatus);
    if (cm) addPill(left, cm[0] + ' ' + cm[1], 'background:rgba(56,189,248,0.14);color:var(--fg-cyansoft);font-size:10px;');

    if (it.newsCheck && it.newsCheck.badge) {
      var nb = document.createElement('span');
      nb.className = 'sc-chip';
      nb.textContent = it.newsCheck.badge;
      left.appendChild(nb);
    }

    var statusBadge = document.createElement('span');
    statusBadge.className = 'conf-pill';
    var stActive = it.status === 'RETEST_NOW' || it.status === 'LIMIT_WAITING';
    statusBadge.style.background = it.status === 'RETEST_NOW' ? 'rgba(16,185,129,0.22)' : (it.status === 'LIMIT_WAITING' ? 'rgba(56,189,248,0.18)' : 'rgba(248,113,113,0.18)');
    statusBadge.style.color = it.status === 'RETEST_NOW' ? 'var(--fg-mint)' : (it.status === 'LIMIT_WAITING' ? 'var(--fg-sky)' : 'var(--fg-rose)');
    statusBadge.textContent = it.statusLabel || it.status || '';
    top.appendChild(left);
    top.appendChild(statusBadge);
    card.appendChild(top);

    // 실측 승률 통계 블록 (v2) — 구 리포트(통계 없음)는 안내만 표시
    var statsBox = document.createElement('div');
    statsBox.className = 'fvg-stats-box';
    statsBox.style.cssText = 'border:1px solid rgba(148,163,184,0.28);border-radius:10px;padding:8px 10px;margin-bottom:8px;background:rgba(15,23,42,0.35);';
    if (s) {
      var bc = badgeColors(s.badge);
      var sHead = document.createElement('div');
      sHead.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:5px;';
      var badgeEl = document.createElement('span');
      badgeEl.className = 'conf-pill fvg-badge';
      badgeEl.style.cssText = 'background:' + bc.bg + ';color:' + bc.fg + ';border:1px solid ' + bc.bd + ';font-weight:800;font-size:11px;';
      badgeEl.textContent = s.badge || '표본 없음';
      sHead.appendChild(badgeEl);

      var wrTxt = document.createElement('strong');
      wrTxt.style.fontSize = '12.5px';
      wrTxt.style.color = bc.fg;
      if (s.sampleSize >= 3) wrTxt.textContent = '실측 승률 ' + s.winRatePct + '% (' + s.wins + '/' + s.sampleSize + ')';
      else if (s.sampleSize > 0) wrTxt.textContent = '표본 부족 (' + s.wins + '/' + s.sampleSize + ')';
      else wrTxt.textContent = '실측 승률 표본 없음 (0건)';
      sHead.appendChild(wrTxt);

      if (s.sampleSize >= 10 && s.rankScore != null) {
        var rs = document.createElement('span');
        rs.className = 'sc-chip';
        rs.textContent = '종합 ' + s.rankScore + '점';
        sHead.appendChild(rs);
      }
      statsBox.appendChild(sHead);

      var metric = document.createElement('div');
      metric.style.cssText = 'font-size:11.5px;line-height:1.55;';
      var mparts = [];
      mparts.push('기댓값 ' + pctStr(s.expectancyPct) + '%');
      mparts.push('PF ' + (s.profitFactor != null ? s.profitFactor : '-'));
      mparts.push('분기선 대비 ' + (s.winRateEdgePct != null ? pctStr(s.winRateEdgePct, 1) + '%p' : '-'));
      mparts.push('Wilson 하한 ' + (s.wilsonLowerPct != null ? s.wilsonLowerPct + '%' : '-'));
      metric.textContent = mparts.join(' · ');
      statsBox.appendChild(metric);

      var note = document.createElement('div');
      note.className = 'field-hint';
      note.style.cssText = 'font-size:10.5px;margin-top:3px;';
      note.textContent = '손익분기(이론) ' + (s.breakEvenWinRatePct != null ? s.breakEvenWinRatePct + '%' : '-') + ' · 실측 경험 분기선(R 기준) ' + (s.empiricalBreakEvenWinRatePct != null ? s.empiricalBreakEvenWinRatePct + '%' : '-') + (s.sampleSize > 0 ? ' · N=' + s.sampleSize + ' 완결 거래' : '') + ' · ' + (s.confidenceNote || '');
      statsBox.appendChild(note);
      var asm = document.createElement('div');
      asm.className = 'field-hint';
      asm.style.cssText = 'font-size:10px;margin-top:2px;opacity:0.85;';
      asm.textContent = '기댓값·PF=순% 기준 · 체결 가정: 신호봉 종가 확정→다음 봉 50% 지정가, 종가 손절은 당일 종가 청산 · TP1 봉은 다음 봉부터 본절 적용';
      statsBox.appendChild(asm);
    } else {
      var noStat = document.createElement('div');
      noStat.className = 'field-hint';
      noStat.style.fontSize = '11px';
      noStat.textContent = '실측 승률 통계 없음 (이전 버전 리포트) — v2 리포트 생성 시 종목별 5년 완결 거래 승률이 표시됩니다.';
      statsBox.appendChild(noStat);
    }
    card.appendChild(statsBox);

    // 3단계 + 고도화 체크리스트 칩
    var chips = document.createElement('div');
    chips.className = 'sc-chips';
    chips.style.marginBottom = '8px';
    [
      (ck.sweep ? '✅ 1.Sweep' : '⏳ 1.Sweep'),
      (ck.mss ? '✅ 2.MSS' : '⏳ 2.MSS'),
      (ck.snr ? '✅ 3.SNR ' + ck.snrRatio + 'x' : '⚠️ 3.SNR ' + ck.snrRatio + 'x'),
      (ck.ma60Trend ? '✅ MA60 상승' : '⚠️ MA60 하단'),
      (ck.rsiSafe ? '✅ RSI ' + (ck.rsiAt != null ? ck.rsiAt : ck.rsiNow) : '⚠️ RSI 과열 ' + ck.rsiNow),
      (it.fvgBox ? 'FVG ' + fmtMoney(it.fvgBox.low, mkt) + '~' + fmtMoney(it.fvgBox.high, mkt) + ' (남은 TTL ' + it.fvgBox.ttlLeft + '일)' : 'FVG 정보 없음')
    ].forEach(function (txt) {
      var sp = document.createElement('span');
      sp.className = 'sc-chip';
      sp.textContent = txt;
      chips.appendChild(sp);
    });
    if (ck.adx14 != null) {
      var adx = document.createElement('span');
      adx.className = 'sc-chip';
      adx.textContent = 'ADX(14) ' + ck.adx14 + (ck.emaTrendOk ? ' · EMA 상승' : '');
      chips.appendChild(adx);
    }
    card.appendChild(chips);

    // 50% Midpoint 지정가 / 손절 / 1차 분할 / 최종 익절 4열 그리드
    var pGrid = document.createElement('div');
    pGrid.className = 'sa-ind-grid';
    pGrid.style.marginBottom = '6px';
    function addP(grid, k, v, col) {
      var b = document.createElement('div');
      b.className = 'sa-ind-item';
      var ke = document.createElement('span'); ke.className = 'sa-ind-k'; ke.textContent = k;
      var ve = document.createElement('span'); ve.className = 'sa-ind-v'; ve.textContent = v;
      if (col) ve.style.color = col;
      b.appendChild(ke); b.appendChild(ve);
      grid.appendChild(b);
    }
    addP(pGrid, '50% Midpoint 지정가', fmtMoney(p.entryMidpoint, mkt) + ' (괴리 ' + (it.fvgBox && it.fvgBox.distToMidPct >= 0 ? '+' : '') + (it.fvgBox ? it.fvgBox.distToMidPct : 0) + '%)', 'var(--fg-blue)');
    addP(pGrid, 'SL 종가 손절 (ATR 버퍼)', fmtMoney(p.stopLoss, mkt) + ' (-' + (p.riskPct != null ? p.riskPct : '-') + '%)', 'var(--fg-red)');
    addP(pGrid, '1차 50% 분할·본절 (0.9R)', fmtMoney(p.tp1Split, mkt), 'var(--fg-amber)');
    addP(pGrid, '최종 2.0R 고정 익절', fmtMoney(p.tp2Final, mkt) + ' (+' + (p.rewardPct != null ? p.rewardPct : '-') + '%)', 'var(--fg-green)');
    card.appendChild(pGrid);

    var v2Grid = document.createElement('div');
    v2Grid.className = 'sa-ind-grid';
    v2Grid.style.marginBottom = '8px';
    addP(v2Grid, '비용 후 R:R (1.45R 구조)', p.rrAfterCost != null ? ('1 : ' + p.rrAfterCost) : '-', 'var(--fg-indigo)');
    addP(v2Grid, '비용 후 손익분기(이론)', p.breakEvenWinRatePct != null ? (p.breakEvenWinRatePct + '%') : '-', 'var(--fg-indigo)');
    addP(v2Grid, 'ATR 거리 (지정가/손절)', (p.distToMidAtr != null ? p.distToMidAtr : '-') + ' / ' + (p.stopAtr != null ? p.stopAtr : '-') + ' ATR');
    addP(v2Grid, '왕복 비용', (p.costPct != null ? p.costPct : (mkt === 'US' ? 0.23 : 0.41)) + '% (' + mkt + ')');
    card.appendChild(v2Grid);

    if (it.invalidationText) {
      var inv = document.createElement('p');
      inv.className = 'field-hint';
      inv.style.cssText = 'margin-bottom:4px;color:var(--fg-rose);';
      inv.textContent = '⛔ 무효화 조건: ' + it.invalidationText;
      card.appendChild(inv);
    }
    if (it.counterpoint) {
      var cp = document.createElement('p');
      cp.className = 'field-hint';
      cp.style.cssText = 'margin-bottom:6px;color:var(--fg-gold);';
      cp.textContent = '⚠️ 반론: ' + it.counterpoint;
      card.appendChild(cp);
    }

    if (it.actionAdvice) {
      var adv = document.createElement('p');
      adv.className = 'field-hint';
      adv.style.marginBottom = '8px';
      adv.textContent = '📌 ' + it.actionAdvice;
      card.appendChild(adv);
    }

    // 기존 앱 6대 기능 시너지 버튼 바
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
        code: it.code, symbol: it.symbol, name: it.name, market: mkt,
        price: p.entryMidpoint || it.price,
        buyLow: (it.fvgBox && it.fvgBox.low) || p.entryMidpoint,
        buyHigh: p.entryMidpoint || it.price,
        sellTarget: p.tp1Split, takeProfit: p.tp2Final, stopLoss: p.stopLoss,
        strategyName: 'FVG SMC v2 (' + tierVal + ')', strategyType: 'DAY_TRADING', isDayTrading: true, timeframe: '1d'
      };
    }

    var btnA = document.createElement('button');
    btnA.type = 'button';
    btnA.className = 'trade-abc-btn trade-btn-a';
    btnA.textContent = '⚡ A안: 50% 지정가 토스';
    btnA.addEventListener('click', function () {
      if (window.__ytSynergyBridge && window.__ytSynergyBridge.openTradeHub) window.__ytSynergyBridge.openTradeHub(buildTradePayload(), 'A');
    });
    var btnB = document.createElement('button');
    btnB.type = 'button';
    btnB.className = 'trade-abc-btn trade-btn-b';
    btnB.textContent = '🧪 B안: 페이퍼 검증';
    btnB.addEventListener('click', function () {
      if (window.__ytSynergyBridge && window.__ytSynergyBridge.openTradeHub) window.__ytSynergyBridge.openTradeHub(buildTradePayload(), 'B');
    });
    var btnC = document.createElement('button');
    btnC.type = 'button';
    btnC.className = 'trade-abc-btn trade-btn-c';
    btnC.textContent = '🤖 C안: KIS 1:2 자동';
    btnC.addEventListener('click', function () {
      if (window.__ytSynergyBridge && window.__ytSynergyBridge.openTradeHub) window.__ytSynergyBridge.openTradeHub(buildTradePayload(), 'C');
    });
    var diagBtn = document.createElement('button');
    diagBtn.type = 'button';
    diagBtn.className = 'btn btn-ghost btn-sm';
    diagBtn.textContent = '🔍 01 정밀진단 + Chronos 확률';
    diagBtn.addEventListener('click', function () {
      if (window.__ytSynergyBridge && window.__ytSynergyBridge.analyzeStock) window.__ytSynergyBridge.analyzeStock(it.symbol || it.code || it.name);
    });

    actRow.appendChild(btnA);
    actRow.appendChild(btnB);
    actRow.appendChild(btnC);
    actRow.appendChild(diagBtn);
    card.appendChild(actRow);

    return card;
  }

  /** 활성 정렬·필터 상태로 #fvgResultsList 렌더 */
  function renderFvgList() {
    var list = $('fvgResultsList');
    if (!list || !currentReport) return;
    var items = Array.isArray(currentReport.items) ? currentReport.items.slice() : [];

    var sortSel = $('fvgSortSelect');
    var sortKey = sortSel ? sortSel.value : 'composite';
    var onlySample = Boolean($('fvgFilterSample') && $('fvgFilterSample').checked);
    var onlyPositive = Boolean($('fvgFilterPositive') && $('fvgFilterPositive').checked);

    var filtered = items.filter(function (it) {
      var s = statOf(it);
      if (onlySample && !(s && Number(s.sampleSize) >= 10)) return false;
      if (onlyPositive && !(s && Number(s.expectancyPct) > 0)) return false;
      return true;
    });
    var sorted = sortOrder(filtered, sortKey);

    list.innerHTML = '';
    if (!sorted.length) {
      var empty = document.createElement('div');
      empty.className = 'd-v3-box';
      empty.textContent = items.length
        ? '선택한 필터(표본 N≥10 · 기댓값 양수)를 충족하는 종목이 없습니다 — 필터를 해제하거나 관망하세요.'
        : '현재 3단계 FVG 시장 구조 조건을 충족하는 종목이 없습니다. 억지 진입(FOMO)을 피하고 다음 16시 리포트를 기다리는 것이 최고의 리스크 관리입니다.';
      list.appendChild(empty);
      return;
    }

    sorted.forEach(function (it, idx) {
      list.appendChild(buildFvgCard(it, idx));
      if (idx === 0) renderFvgTradingViewChart(it);
    });
  }

  /** FVG 선정 종목 리포트 렌더링 (헤더 + 리스트) */
  function renderFvgReport(report) {
    if (!report) return;
    currentReport = report;

    var wrap = $('fvgReportWrap');
    if (wrap) wrap.classList.remove('hidden');

    renderReportHeader(report);

    if ($('bentoFvgVal')) {
      var items = Array.isArray(report.items) ? report.items : [];
      var verifiedN = items.filter(function (x) { return x.winRateStats && x.winRateStats.badge === '검증 후보'; }).length;
      $('bentoFvgVal').textContent = '검증 후보 ' + verifiedN + ' · 활성 ' + ((report.summary && report.summary.activeCandidateCount) || items.filter(function (x) { return x.status === 'RETEST_NOW' || x.status === 'LIMIT_WAITING'; }).length) + '종목';
    }
    if ($('bentoFvgSub')) {
      $('bentoFvgSub').textContent = (report.generatedAtKst ? report.generatedAtKst.slice(5, 16) : '16:00 KST') + ' · 확정 일봉 · 실측 승률 병기';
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

    var controls = $('fvgReportControls');
    if (controls) controls.classList.toggle('hidden', !(Array.isArray(report.items) && report.items.length));

    renderFvgList();
  }

  /** 14일 아카이브 드롭다운 갱신 */
  function renderArchiveSelect(archive) {
    var sel = $('fvgArchiveSelect');
    if (!sel) return;
    sel.innerHTML = '';
    if (!Array.isArray(archive) || !archive.length) {
      var opt0 = document.createElement('option');
      opt0.value = '';
      opt0.textContent = '저장된 16시 리포트 없음 (지금 생성해 보세요)';
      sel.appendChild(opt0);
      return;
    }
    archive.forEach(function (a) {
      var opt = document.createElement('option');
      opt.value = a.dateKey;
      opt.textContent = a.dateKey + ' (' + (a.sessionLabel || '16시') + ' · 활성 ' + (a.retestNowCount || 0) + ' · 검증 ' + (a.verifiedCandidateCount || 0) + ')';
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
        if (d.config && $('fvgUs0630Toggle')) $('fvgUs0630Toggle').checked = Boolean(d.config.enableUs0630);
        if (d.hasReport && d.report) renderFvgReport(d.report);
      })
      .catch(function () {});
  }

  /** 수동 즉시 16시 리포트 생성·KV 저장 */
  function runFvgReportNow() {
    var btn = $('btnRunFvgReportNow');
    var market = $('fvgMarketSelect') ? $('fvgMarketSelect').value : 'ALL';
    if (btn) btn.disabled = true;
    var rjFvgTok = rjStartExclusive('fvgReport', FVG_RJ_GROUP);
    setFvgNotice('fvgStatus', 'wait', '🎯 확정 일봉 5년 FVG 3단계 구조(Sweep·MSS·SNR 1.4x+·MA60·RSI) + 종목별 실측 승률 + 뉴스 악재 교차 스캔 및 AI 리포트 생성 중…');

    window.fetch(EXTRACTOR_API + '/api/fvg-report/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ market: market, notifyTelegram: false })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (!rjIsCurrent('fvgReport', rjFvgTok)) return; /* [v22.8] 늦은 응답은 최신 결과를 덮지 않는다 */
        if (d && d.report) {
          var c = (d.report.conclusion && d.report.conclusion.counts) || {};
          setFvgNotice('fvgStatus', 'ok', '🎯 FVG v2 리포트 생성 및 클라우드 저장 완료! (검증 후보 ' + (c.verified || 0) + ' · 소표본 참고 ' + (c.lowSample || 0) + ' · 활성 ' + (c.active || 0) + '종목)');
          renderFvgReport(d.report);
          loadLatest16KstReport();
          rjFinish('fvgReport', rjFvgTok);
        } else {
          rjFail('fvgReport', rjFvgTok, 'FVG 리포트 응답에 report가 없습니다.');
        }
      })
      .catch(function (err) {
        if (!rjIsCurrent('fvgReport', rjFvgTok)) return;
        setFvgNotice('fvgStatus', 'err', (err && err.message) ? err.message : 'FVG 리포트 생성 실패');
        rjFail('fvgReport', rjFvgTok, (err && err.message) ? err.message : 'FVG 리포트 생성 실패');
      })
      .finally(function () { if (btn) btn.disabled = false; });
  }

  /** 단일 종목 FVG 즉시 조회 */
  function runSingleFvgCheck() {
    var q = String($('fvgSingleInput') ? $('fvgSingleInput').value : '').trim();
    if (!q) {
      setFvgNotice('fvgStatus', 'warn', '진단할 종목명·코드·티커를 입력해 주세요 (예: 삼성전자, 한화에어로스페이스, NVDA).');
      return;
    }
    var rjFvgSingleTok = rjStartExclusive('fvgSingle', FVG_RJ_GROUP);
    setFvgNotice('fvgStatus', 'wait', '‘' + q + '’ 확정 일봉 FVG 3단계 구조(Sweep · MSS · SNR 1.4x · 실측 승률) 분석 중…');
    window.fetch(SCANNER_API + '/api/fvg-smc/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (!rjIsCurrent('fvgSingle', rjFvgSingleTok)) return; /* [v22.8] 늦은 응답은 최신 결과를 덮지 않는다 */
        var found = Array.isArray(d.items) && d.items.length;
        setFvgNotice('fvgStatus', found ? 'ok' : 'warn', found
          ? ('‘' + d.items[0].name + '’ Bullish FVG 포착! ' + d.items[0].statusLabel)
          : ('‘' + q + '’ 최근 16거래일 내 유효한 상승형 Bullish FVG 구조가 형성되지 않았습니다.'));
        if (found) {
          var items = d.items;
          var verified = items.filter(function (x) { return x.winRateStats && x.winRateStats.badge === '검증 후보'; }).length;
          renderFvgReport({
            generatedAtKst: new Date().toLocaleString('ko-KR'),
            sessionLabel: '단일 종목 즉시 FVG 진단 (' + q + ')',
            scannedCount: 1,
            summary: d.summary,
            conclusion: { headline: '단일 종목 즉시 진단 결과', counts: { verified: verified, lowSample: 0, active: items.length, invalidated: 0, newReach: 0 } },
            regime: d.regime,
            dataIntegrity: d.dataIntegrity,
            items: items
          });
        }
        rjFinish('fvgSingle', rjFvgSingleTok);
      })
      .catch(function (err) {
        if (!rjIsCurrent('fvgSingle', rjFvgSingleTok)) return;
        setFvgNotice('fvgStatus', 'err', (err && err.message) ? err.message : '종목 FVG 조회 실패');
        rjFail('fvgSingle', rjFvgSingleTok, (err && err.message) ? err.message : '종목 FVG 조회 실패');
      });
  }

  /** 단순 FVG vs 3단계 FVG vs 고도화 Pro 5년 비교 백테스트 */
  function runFvgCompareBacktest() {
    var btn = $('btnRunFvgBacktest');
    var box = $('fvgCompareBox');
    if (btn) btn.disabled = true;
    var rjFvgBtTok = rjStartExclusive('fvgBacktest', FVG_RJ_GROUP);
    setFvgNotice('fvgStatus', 'wait', '📈 단순 FVG vs 3단계 FVG vs 고도화 Pro 최근 5년(12종목) 확정 일봉 비교 검증 중…');

    window.fetch(SCANNER_API + '/api/fvg-smc/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ market: $('fvgMarketSelect') ? $('fvgMarketSelect').value : 'ALL' })
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error); return d; }); })
      .then(function (d) {
        if (!rjIsCurrent('fvgBacktest', rjFvgBtTok)) return; /* [v22.8] 늦은 응답은 최신 결과를 덮지 않는다 */
        if (!d || !d.comparison) throw new Error('비교 데이터 없음');
        var c = d.comparison;
        setFvgNotice('fvgStatus', 'ok', '📈 FVG 3종 5년 비교 완료! 노이즈 매매 ' + c.improvement.noiseReductionPct + '% 절감 · 승률 ' + c.naive.winRatePct + '% → ' + c.proV3.winRatePct + '% (미공개 OOS ' + c.walkForwardPro.outOfSample.winRatePct + '%, 비용 KR 0.41%/US 0.23% 반영)');
        if (!box) { rjFail('fvgBacktest', rjFvgBtTok, '비교 결과 영역을 찾을 수 없습니다.'); return; }
        box.classList.remove('hidden');
        box.innerHTML = '';

        var h = document.createElement('div');
        h.style.cssText = 'font-weight:800;font-size:13px;color:var(--fg-mint);margin-bottom:8px;';
        h.textContent = '📊 실제 5년(' + d.testedStocksCount + '종목) 단순 FVG vs 3단계 FVG vs 고도화 FVG Pro 비교 결과 (왕복비용 반영)';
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
        addCol('③ 고도화 FVG Pro v2 (상태머신·비용)', c.proV3, 'rgba(52,211,153,0.75)');
        addCol('🛡️ Walk-Forward 미공개(OOS 뒤35%)', c.walkForwardPro.outOfSample, 'rgba(56,189,248,0.65)');
        box.appendChild(grid);
        rjFinish('fvgBacktest', rjFvgBtTok);
      })
      .catch(function (err) {
        if (!rjIsCurrent('fvgBacktest', rjFvgBtTok)) return;
        setFvgNotice('fvgStatus', 'err', (err && err.message) ? err.message : 'FVG 비교 백테스트 실패');
        rjFail('fvgBacktest', rjFvgBtTok, (err && err.message) ? err.message : 'FVG 비교 백테스트 실패');
      })
      .finally(function () { if (btn) btn.disabled = false; });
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
    if ($('fvgSortSelect')) $('fvgSortSelect').addEventListener('change', renderFvgList);
    if ($('fvgFilterSample')) $('fvgFilterSample').addEventListener('change', renderFvgList);
    if ($('fvgFilterPositive')) $('fvgFilterPositive').addEventListener('change', renderFvgList);
    if ($('btnDownloadFvgPdf')) {
      $('btnDownloadFvgPdf').addEventListener('click', function () {
        if (!currentReport) {
          setFvgNotice('fvgStatus', 'warn', '먼저 16시 FVG 리포트를 불러오거나 생성해 주세요.');
          return;
        }
        if (window.PdfReportEngine && typeof window.PdfReportEngine.downloadFvgDailyVectorPdf === 'function') {
          window.PdfReportEngine.downloadFvgDailyVectorPdf(currentReport, { setNotice: setFvgNotice, fmtMoney: fmtMoney });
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

  window.__fvgSmcUi = { reload: loadLatest16KstReport, runNow: runFvgReportNow, rerender: renderFvgList };
})();
