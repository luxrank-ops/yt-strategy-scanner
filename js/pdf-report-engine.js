/* ==========================================================================
 * [유튜브 매매법 주식 종목 스캐너] v19.8 네이티브 벡터 한글 PDF 리포트 엔진
 * - GitHub 검증 오픈소스 장착:
 *   1) bpampuch/pdfmake (GitHub 11.5k+ Stars) — 네이티브 벡터 PDF 생성 엔진
 *   2) google/fonts (NanumGothic Regular + Bold TTF) — 한글 벡터 폰트 임베딩
 * - 장점:
 *   · 화면 캡처(스크린샷) 방식이 아니므로 백지·좌측 잘림·스크롤 오프셋 버그 0%
 *   · PC / 모바일 어떤 화면 폭에서도 100% 동일한 A4 증권사 리포트 레이아웃 보장
 *   · PDF 내 한글 텍스트 검색·복사·무한 확대 선명 지원 + 자동 페이지 분할 & 쪽번호
 * ========================================================================== */
(function (global) {
  'use strict';

  var PDFMAKE_CDN = 'https://cdn.jsdelivr.net/npm/pdfmake@0.2.15/build/pdfmake.min.js';
  var FONT_REGULAR_URL = 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/nanumgothic/NanumGothic-Regular.ttf';
  var FONT_BOLD_URL = 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/nanumgothic/NanumGothic-Bold.ttf';

  var cachedFontPromise = null;

  /** 한글 TTF 폰트에 없는 이모지/특수기호만 제거해 네모 깨짐(□)을 원천 차단합니다 */
  function cleanText(val) {
    if (val === undefined || val === null) return '';
    return String(val)
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  /** ArrayBuffer를 pdfmake VFS용 Base64 문자열로 안전 변환합니다 */
  function arrayBufferToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var chunkSize = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += chunkSize) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return btoa(parts.join(''));
  }

  /** 외부 스크립트를 중복 없이 1회만 로드합니다 */
  function loadScriptOnce(src, isReady) {
    return new Promise(function (resolve, reject) {
      try { if (isReady()) { resolve(); return; } } catch (e) {}
      var existing = document.querySelector('script[data-pdfmake-src="' + src + '"]');
      if (existing) {
        existing.addEventListener('load', function () { resolve(); });
        existing.addEventListener('error', function () { reject(new Error('pdfmake 스크립트 로드 실패')); });
        return;
      }
      var sc = document.createElement('script');
      sc.src = src;
      sc.crossOrigin = 'anonymous';
      sc.setAttribute('data-pdfmake-src', src);
      sc.onload = function () { resolve(); };
      sc.onerror = function () { reject(new Error('pdfmake 스크립트 로드 실패')); };
      document.head.appendChild(sc);
    });
  }

  /** pdfmake 엔진 + NanumGothic 한글 TTF(Regular/Bold)를 최초 1회 로드 후 캐시합니다 */
  function ensurePdfMakeReady(onProgress) {
    if (cachedFontPromise) return cachedFontPromise;

    cachedFontPromise = (async function () {
      if (onProgress) onProgress('GitHub pdfmake 벡터 PDF 엔진 불러오는 중…');
      await loadScriptOnce(PDFMAKE_CDN, function () {
        return Boolean(global.pdfMake && typeof global.pdfMake.createPdf === 'function');
      });

      if (!global.pdfMake || typeof global.pdfMake.createPdf !== 'function') {
        throw new Error('pdfMake 객체 초기화 실패');
      }

      if (onProgress) onProgress('한글 벡터 폰트(NanumGothic) 불러오는 중… (최초 1회 캐시)');
      var responses = await Promise.all([
        fetch(FONT_REGULAR_URL, { mode: 'cors' }),
        fetch(FONT_BOLD_URL, { mode: 'cors' })
      ]);
      if (!responses[0].ok || !responses[1].ok) {
        throw new Error('한글 폰트 다운로드 실패 (HTTP ' + responses[0].status + '/' + responses[1].status + ')');
      }
      var buffers = await Promise.all([
        responses[0].arrayBuffer(),
        responses[1].arrayBuffer()
      ]);

      var regB64 = arrayBufferToBase64(buffers[0]);
      var boldB64 = arrayBufferToBase64(buffers[1]);

      var vfs = {
        'NanumGothic-Regular.ttf': regB64,
        'NanumGothic-Bold.ttf': boldB64
      };
      var fonts = {
        NanumGothic: {
          normal: 'NanumGothic-Regular.ttf',
          bold: 'NanumGothic-Bold.ttf',
          italics: 'NanumGothic-Regular.ttf',
          bolditalics: 'NanumGothic-Bold.ttf'
        }
      };

      /* pdfmake 0.2.x 호환: addVirtualFileSystem / vfs 둘 다 안전 등록 */
      if (typeof global.pdfMake.addVirtualFileSystem === 'function') {
        global.pdfMake.addVirtualFileSystem(vfs);
      } else {
        global.pdfMake.vfs = Object.assign({}, global.pdfMake.vfs || {}, vfs);
      }
      if (typeof global.pdfMake.addFonts === 'function') {
        global.pdfMake.addFonts(fonts);
      } else {
        global.pdfMake.fonts = Object.assign({}, global.pdfMake.fonts || {}, fonts);
      }
      return global.pdfMake;
    })().catch(function (err) {
      cachedFontPromise = null;
      throw err;
    });

    return cachedFontPromise;
  }

  /** 공통 증권사 리포트 스타일 정의 */
  function baseStyles() {
    return {
      reportTitle: { fontSize: 17, bold: true, color: '#0f172a', margin: [0, 0, 0, 4] },
      reportSub: { fontSize: 9, color: '#475569', margin: [0, 0, 0, 10] },
      secTitle: { fontSize: 11.5, bold: true, color: '#0f172a', margin: [0, 12, 0, 5] },
      secTitleGreen: { fontSize: 11.5, bold: true, color: '#047857', margin: [0, 10, 0, 5] },
      secTitleAmber: { fontSize: 11.5, bold: true, color: '#b45309', margin: [0, 10, 0, 5] },
      secTitleIndigo: { fontSize: 11.5, bold: true, color: '#4338ca', margin: [0, 10, 0, 5] },
      th: { fontSize: 8.5, bold: true, color: '#334155', fillColor: '#f1f5f9', margin: [4, 4, 4, 4] },
      td: { fontSize: 9, color: '#0f172a', margin: [4, 4, 4, 4] },
      tdBold: { fontSize: 9.5, bold: true, color: '#0f172a', margin: [4, 4, 4, 4] },
      smallLabel: { fontSize: 8.5, bold: true, color: '#065f46', margin: [0, 5, 0, 2] },
      warnLabel: { fontSize: 8.5, bold: true, color: '#991b1b', margin: [0, 5, 0, 2] },
      bulletItem: { fontSize: 8.8, color: '#1e293b', lineHeight: 1.35 },
      disclaimer: { fontSize: 7.8, color: '#64748b', margin: [0, 12, 0, 0] }
    };
  }

  /** 표 테두리 레이아웃 프리셋 */
  var CLEAN_TABLE_LAYOUT = {
    hLineWidth: function () { return 0.6; },
    vLineWidth: function () { return 0.6; },
    hLineColor: function () { return '#cbd5e1'; },
    vLineColor: function () { return '#cbd5e1'; },
    paddingLeft: function () { return 4; },
    paddingRight: function () { return 4; },
    paddingTop: function () { return 3; },
    paddingBottom: function () { return 3; }
  };

  /** 1) 01 임의 종목 정밀진단 벡터 한글 PDF 생성 */
  async function downloadSingleStockVectorPdf(data, activeMatch, helpers) {
    var setNotice = helpers.setNotice || function () {};
    var fmtPrice = helpers.fmtPrice || function (v) { return String(v); };
    var fmtKstFull = helpers.fmtKstFull || function () { return new Date().toISOString().slice(0, 19); };
    var getLatestBarDate = helpers.getLatestBarDate || function () { return ''; };

    var st = data.stock;
    var ind = st.indicators || {};
    var mkt = st.market || 'KR';
    var p = (activeMatch && (activeMatch.macroAdjustedPlan || activeMatch.plan)) || {};
    var fetchedStr = fmtKstFull(data.analyzedAt || data.fetchedAt);
    var lastCandleDate = getLatestBarDate(st.chart);
    var safeStock = String(st.name || st.code || 'stock').replace(/[^A-Za-z0-9가-힣_-]/g, '_');
    var safeStrat = String((activeMatch && activeMatch.name) || '매매전략').replace(/[^A-Za-z0-9가-힣_-]/g, '_').slice(0, 24);
    var fileName = '정밀진단_' + safeStock + '_' + safeStrat + '_' + fetchedStr.slice(0, 10).replace(/-/g, '') + '.pdf';

    var pdfMake = await ensurePdfMakeReady(function (msg) {
      setNotice('saStatus', 'wait', msg);
    });
    setNotice('saStatus', 'wait', '벡터 한글 A4 PDF 리포트 조립 및 저장 중…');

    var chg = Number(st.changePct) || 0;
    var content = [];

    /* 상단 헤더 */
    content.push({
      text: cleanText(st.name + ' (' + (st.code || st.symbol) + ') 정밀진단 매매전략 리포트'),
      style: 'reportTitle'
    });
    content.push({
      canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1.8, lineColor: '#0f172a' }],
      margin: [0, 0, 0, 6]
    });
    content.push({
      text: cleanText(
        '현재가: ' + fmtPrice(st.price, mkt) + ' (' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%)  |  ' +
        (st.exchange || mkt) + (st.sector ? ' · ' + st.sector : '') + '  |  국면: ' + (st.regime || '-') +
        '\n데이터 조회 시각: ' + fetchedStr + ' KST' + (lastCandleDate ? ' (최신 차트 일봉: ' + lastCandleDate + ')' : '')
      ),
      style: 'reportSub'
    });

    /* 섹션 1: 최적 추천 매매법 & 실전 가격표 */
    if (activeMatch) {
      content.push({
        text: cleanText('1. 최적 추천 매매법: ' + activeMatch.name + ' (' + activeMatch.fitScore + '점 / ' + activeMatch.grade + '등급 · ' + (activeMatch.actionVerdict || '') + ')'),
        style: 'secTitleGreen'
      });

      /* 핵심 매매 가격 4컬럼 표 */
      content.push({
        table: {
          widths: ['*', '*', '*', '*'],
          body: [
            [
              { text: '매수 밴드', style: 'th', fillColor: '#ecfdf5', color: '#065f46' },
              { text: '1차 목표가', style: 'th', fillColor: '#ecfdf5', color: '#065f46' },
              { text: '최종 익절가', style: 'th', fillColor: '#ecfdf5', color: '#065f46' },
              { text: '손절 기준 / 손익비', style: 'th', fillColor: '#fef2f2', color: '#991b1b' }
            ],
            [
              { text: cleanText(fmtPrice(p.buyLow, mkt) + ' ~ ' + fmtPrice(p.buyHigh, mkt)), style: 'tdBold', color: '#047857' },
              { text: cleanText(fmtPrice(p.sellTarget, mkt)), style: 'tdBold', color: '#0369a1' },
              { text: cleanText(fmtPrice(p.takeProfit, mkt)), style: 'tdBold', color: '#047857' },
              { text: cleanText(fmtPrice(p.stopLoss, mkt) + (p.rr ? ' (1:' + p.rr + ')' : '')), style: 'tdBold', color: '#dc2626' }
            ]
          ]
        },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 7]
      });

      /* 분할 매수 표 */
      if (Array.isArray(p.splitEntries) && p.splitEntries.length) {
        var splitRows = [[
          { text: '분할 단계', style: 'th' },
          { text: '권장 매수가', style: 'th' },
          { text: '전략 비고', style: 'th' }
        ]];
        p.splitEntries.forEach(function (sp) {
          var stepLabel = cleanText(sp.step || '');
          var hasPct = stepLabel.indexOf('%') >= 0;
          var wt = (!hasPct && sp.weightPct) ? (' (' + sp.weightPct + '%)') : '';
          splitRows.push([
            { text: stepLabel + wt, style: 'tdBold' },
            { text: cleanText(fmtPrice(sp.price, mkt)), style: 'tdBold', color: '#047857' },
            { text: cleanText(sp.note || '분할 진입 구간'), style: 'td' }
          ]);
        });
        content.push({
          table: { widths: [135, 110, '*'], body: splitRows },
          layout: CLEAN_TABLE_LAYOUT,
          margin: [0, 0, 0, 6]
        });
      }

      /* 부합 근거 / 주의 리스크 */
      var reasons = Array.isArray(activeMatch.matchedReasons) ? activeMatch.matchedReasons.map(cleanText).filter(Boolean) : [];
      var cautions = Array.isArray(activeMatch.cautionReasons) ? activeMatch.cautionReasons.map(cleanText).filter(Boolean) : [];
      if (reasons.length) {
        content.push({ text: '[부합 근거]', style: 'smallLabel' });
        content.push({ ul: reasons, style: 'bulletItem', margin: [0, 0, 0, 4] });
      }
      if (cautions.length) {
        content.push({ text: '[주의 · 리스크 요인]', style: 'warnLabel' });
        content.push({ ul: cautions, style: 'bulletItem', margin: [0, 0, 0, 4] });
      }
    }

    /* 섹션 2: 핵심 기술적 지표 & 수급 요약 */
    content.push({ text: '2. 핵심 기술적 지표 & 수급 요약', style: 'secTitle' });
    content.push({
      table: {
        widths: [110, '*', 105, '*'],
        body: [
          [
            { text: '이동평균 (5/20/60)', style: 'th' },
            { text: cleanText(fmtPrice(ind.sma5, mkt) + ' / ' + fmtPrice(ind.sma20, mkt) + ' / ' + fmtPrice(ind.sma60, mkt)), style: 'td' },
            { text: '20일선 이격도', style: 'th' },
            { text: cleanText(ind.distMa20 != null ? (ind.distMa20 + '%') : '-'), style: 'tdBold' }
          ],
          [
            { text: 'RSI(14) / MACD', style: 'th' },
            { text: cleanText((ind.rsi != null ? ind.rsi : '-') + ' / ' + (ind.macd || '-')), style: 'td' },
            { text: 'ADX(14) / 볼린저 %B', style: 'th' },
            { text: cleanText((ind.adx != null ? ind.adx : '-') + ' / ' + (ind.bbPctB != null ? Math.round(ind.bbPctB * 100) + '%' : '-')), style: 'td' }
          ],
          [
            { text: '거래량 배율', style: 'th' },
            { text: cleanText(ind.volumeRatio != null ? (ind.volumeRatio + '배') : '-'), style: 'td' },
            { text: '지지 ~ 저항 / ATR', style: 'th' },
            { text: cleanText(fmtPrice(ind.support20, mkt) + ' ~ ' + fmtPrice(ind.resistance20, mkt) + ' (ATR ' + fmtPrice(ind.atr, mkt) + ')'), style: 'td' }
          ]
        ]
      },
      layout: CLEAN_TABLE_LAYOUT,
      margin: [0, 0, 0, 6]
    });

    if (st.supplyDemand) {
      var sd = st.supplyDemand;
      content.push({
        table: {
          widths: ['*'],
          body: [[{
            text: cleanText(
              '[최근 5일 국내 수급 · ' + (sd.verdict || '집계') + ']  외국인 ' +
              Number(sd.foreign5d || 0).toLocaleString('ko-KR') + '주  |  기관 ' +
              Number(sd.institution5d || 0).toLocaleString('ko-KR') + '주  |  개인 ' +
              Number(sd.individual5d || 0).toLocaleString('ko-KR') + '주'
            ),
            fontSize: 9,
            bold: true,
            color: '#0369a1',
            fillColor: '#f0f9ff',
            margin: [6, 5, 6, 5]
          }]]
        },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 6]
      });
    }

    if (Array.isArray(st.diagnosticNotes) && st.diagnosticNotes.length) {
      content.push({
        ul: st.diagnosticNotes.map(cleanText).filter(Boolean),
        style: 'bulletItem',
        margin: [0, 2, 0, 4]
      });
    }

    /* 섹션 3: 미국 금융 이벤트 영향도 (동적 번호 부여) */
    var nextSecNo = 3;
    if (data.macroAnalysis) {
      var mc = data.macroAnalysis;
      content.push({
        text: cleanText((nextSecNo++) + '. 미국 금융 이벤트 영향도: ' + mc.event.label + ' (' + mc.outcome.label + ')'),
        style: 'secTitleAmber'
      });
      content.push({
        table: {
          widths: ['*', '*', '*'],
          body: [
            [
              { text: '이벤트 민감도', style: 'th', fillColor: '#fffbeb', color: '#b45309' },
              { text: '예상 방향성', style: 'th', fillColor: '#fffbeb', color: '#b45309' },
              { text: '예상 변동폭', style: 'th', fillColor: '#fffbeb', color: '#b45309' }
            ],
            [
              { text: cleanText(mc.impactLevel + ' (' + mc.sensitivityScore + '점)'), style: 'tdBold' },
              { text: cleanText(mc.expectedDirection), style: 'tdBold' },
              { text: cleanText(mc.expectedRange), style: 'tdBold' }
            ]
          ]
        },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 5]
      });
      if (Array.isArray(mc.tacticalNotes) && mc.tacticalNotes.length) {
        content.push({ ul: mc.tacticalNotes.map(cleanText).filter(Boolean), style: 'bulletItem', margin: [0, 2, 0, 4] });
      }
    }

    /* 섹션 3/4: 허깅페이스 AI 뉴스 감성 & Amazon Chronos 10거래일 확률 예측 */
    var hfSent = global.__lastHfSentiment;
    var hfFc = global.__lastHfForecast;
    if ((hfSent && hfSent.ok) || (hfFc && hfFc.ok && hfFc.summary)) {
      content.push({
        text: (nextSecNo++) + '. AI 뉴스 감성 & Amazon Chronos 10거래일 확률 예측',
        style: 'secTitleIndigo',
        pageBreak: 'auto'
      });

      if (hfSent && hfSent.ok) {
        content.push({
          table: {
            widths: ['*'],
            body: [[{
              text: cleanText(
                '[뉴스 감성 AI · ' + (hfSent.modelUsed || '') + ']  ' +
                (hfSent.overallScore >= 0 ? '+' : '') + hfSent.overallScore + '점 · ' + hfSent.verdict +
                '  (호재 ' + (hfSent.counts && hfSent.counts.positive || 0) +
                ' / 중립 ' + (hfSent.counts && hfSent.counts.neutral || 0) +
                ' / 악재 ' + (hfSent.counts && hfSent.counts.negative || 0) + ')'
              ),
              fontSize: 9,
              bold: true,
              color: '#3730a3',
              fillColor: '#eef2ff',
              margin: [6, 5, 6, 5]
            }]]
          },
          layout: CLEAN_TABLE_LAYOUT,
          margin: [0, 0, 0, 5]
        });
        if (Array.isArray(hfSent.articles) && hfSent.articles.length) {
          content.push({
            ul: hfSent.articles.slice(0, 5).map(function (art) {
              return cleanText('[' + art.labelKo + '] ' + art.title);
            }),
            style: 'bulletItem',
            margin: [0, 0, 0, 6]
          });
        }
      }

      if (hfFc && hfFc.ok && hfFc.summary) {
        var s = hfFc.summary;
        content.push({
          table: {
            widths: ['*', '*', '*', '*'],
            body: [
              [
                { text: '보수 시나리오 (P10)', style: 'th', fillColor: '#eef2ff', color: '#3730a3' },
                { text: '중앙 예측 (P50)', style: 'th', fillColor: '#eef2ff', color: '#3730a3' },
                { text: '낙관 시나리오 (P90)', style: 'th', fillColor: '#eef2ff', color: '#3730a3' },
                { text: '10일 내 목표/손절 확률', style: 'th', fillColor: '#eef2ff', color: '#3730a3' }
              ],
              [
                { text: cleanText(fmtPrice(s.p10End, mkt) + ' (' + (s.p10Pct >= 0 ? '+' : '') + s.p10Pct + '%)'), style: 'tdBold', color: '#2563eb' },
                { text: cleanText(fmtPrice(s.p50End, mkt)), style: 'tdBold' },
                { text: cleanText(fmtPrice(s.p90End, mkt) + ' (+' + s.p90Pct + '%)'), style: 'tdBold', color: '#047857' },
                { text: cleanText(s.targetReachProbPct != null ? ('목표 ' + s.targetReachProbPct + '% / 손절 ' + s.stopHitProbPct + '%') : (hfFc.engineUsed || '-')), style: 'tdBold' }
              ]
            ]
          },
          layout: CLEAN_TABLE_LAYOUT,
          margin: [0, 0, 0, 6]
        });
      }
    }

    content.push({
      text: '※ 본 리포트는 기술적 지표·수급·뉴스 감성·시계열 통계 기반 개인 학습·참고 자료이며 투자 권유가 아닙니다. 최종 투자 판단과 책임은 투자자 본인에게 있습니다.',
      style: 'disclaimer'
    });

    var docDefinition = {
      pageSize: 'A4',
      pageMargins: [38, 36, 38, 40],
      defaultStyle: { font: 'NanumGothic', fontSize: 9.5, color: '#0f172a', lineHeight: 1.35 },
      styles: baseStyles(),
      footer: function (currentPage, pageCount) {
        return {
          columns: [
            { text: '유튜브 매매법 주식 종목 스캐너 · Vector PDF Report (pdfmake)', fontSize: 7.5, color: '#94a3b8', margin: [38, 8, 0, 0] },
            { text: currentPage + ' / ' + pageCount, alignment: 'right', fontSize: 8, color: '#64748b', margin: [0, 8, 38, 0] }
          ]
        };
      },
      content: content
    };

    var pdfDoc = pdfMake.createPdf(docDefinition);
    pdfDoc.download(fileName);
    global.__lastPdfExportMeta = {
      engine: 'pdfmake-vector',
      fileName: fileName,
      vectorKorean: true,
      stock: st.name || st.code
    };
    setNotice('saStatus', 'ok', '벡터 한글 A4 PDF 다운로드 완료 (텍스트 복사·무한 확대 지원): ' + fileName);
  }

  /** 2) 02 장마감 수급·시황 & 업그레이드 매매전략 벡터 한글 PDF 생성 */
  async function downloadEodVectorPdf(eodData, aiBriefing, helpers) {
    var setNotice = helpers.setNotice || function () {};
    var fmtPrice = helpers.fmtPrice || function (v) { return String(v); };
    var today = global.dayjs ? global.dayjs().format('YYYY-MM-DD HH:mm') : new Date().toISOString().slice(0, 16).replace('T', ' ');
    var fileName = '업그레이드_매매전략_리포트_' + (global.dayjs ? global.dayjs().format('YYYYMMDD') : new Date().toISOString().slice(0, 10).replace(/-/g, '')) + '.pdf';

    var pdfMake = await ensurePdfMakeReady(function (msg) {
      setNotice('eodStatus', 'wait', msg);
    });
    setNotice('eodStatus', 'wait', '장마감 업그레이드 전략 벡터 PDF 생성 중…');

    var content = [
      { text: '장마감 수급·시황 분석 & 업그레이드 매매전략 리포트', style: 'reportTitle' },
      { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1.8, lineColor: '#0f172a' }], margin: [0, 0, 0, 6] },
      {
        text: cleanText(
          '작성 시각: ' + today + ' KST  |  글로벌 시황: ' + ((eodData.marketOverview && eodData.marketOverview.marketMood) || '-') +
          (eodData.macroSelection ? ('  |  미국 이벤트: ' + eodData.macroSelection.event.label + ' (' + eodData.macroSelection.outcome.label + ')') : '')
        ),
        style: 'reportSub'
      }
    ];

    /* 1. 글로벌 8대 시황 표 */
    content.push({ text: '1. 글로벌 8대 시황 마감 현황', style: 'secTitle' });
    var indices = (eodData.marketOverview && eodData.marketOverview.indices) || [];
    if (indices.length) {
      var idxBody = [[
        { text: '지수 / 지표', style: 'th' },
        { text: '현재가', style: 'th' },
        { text: '등락률', style: 'th' },
        { text: '지수 / 지표', style: 'th' },
        { text: '현재가', style: 'th' },
        { text: '등락률', style: 'th' }
      ]];
      for (var i = 0; i < indices.length; i += 2) {
        var a = indices[i];
        var b = indices[i + 1];
        var ac = Number(a.changePct) || 0;
        var bc = b ? (Number(b.changePct) || 0) : 0;
        idxBody.push([
          { text: cleanText(a.name), style: 'tdBold' },
          { text: cleanText(a.value + (a.unit || '')), style: 'td' },
          { text: (ac >= 0 ? '+' : '') + ac.toFixed(2) + '%', style: 'tdBold', color: ac >= 0 ? '#dc2626' : '#2563eb' },
          { text: b ? cleanText(b.name) : '', style: 'tdBold' },
          { text: b ? cleanText(b.value + (b.unit || '')) : '', style: 'td' },
          { text: b ? ((bc >= 0 ? '+' : '') + bc.toFixed(2) + '%') : '', style: 'tdBold', color: bc >= 0 ? '#dc2626' : '#2563eb' }
        ]);
      }
      content.push({
        table: { widths: ['*', 62, 48, '*', 62, 48], body: idxBody },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 8]
      });
    }

    /* 2. AI 브리핑 */
    if (aiBriefing) {
      content.push({ text: '2. AI + 퀀트 익일 업그레이드 전략 브리핑', style: 'secTitleIndigo' });
      content.push({
        table: {
          widths: ['*'],
          body: [[{
            text: cleanText(aiBriefing),
            fontSize: 9,
            color: '#1e293b',
            fillColor: '#f0f9ff',
            margin: [8, 7, 8, 7],
            lineHeight: 1.45
          }]]
        },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 8]
      });
    }

    /* 3. 보유 종목별 업그레이드 전략 */
    content.push({ text: '3. 보유 종목별 수급 진단 & 업그레이드 매매전략', style: 'secTitleGreen' });
    (eodData.reviews || []).forEach(function (rv) {
      var mkt = rv.market || 'KR';
      var up = rv.upgradedPlan || {};
      var block = [];
      block.push({
        table: {
          widths: ['*', '*', '*', '*'],
          body: [
            [{
              colSpan: 4,
              text: cleanText(rv.name + ' (' + rv.code + ')  —  ' + (up.nextAction || '') + '  |  수익률 ' + (rv.pnlPct >= 0 ? '+' : '') + rv.pnlPct + '%'),
              fontSize: 9.8,
              bold: true,
              color: '#0f172a',
              fillColor: '#ecfdf5',
              margin: [5, 4, 5, 4]
            }, {}, {}, {}],
            [
              { text: '평단가 -> 현재가', style: 'th' },
              { text: '업그레이드 손절가', style: 'th' },
              { text: '1차 목표가', style: 'th' },
              { text: '최종 목표가', style: 'th' }
            ],
            [
              { text: cleanText(fmtPrice(rv.avgPrice, mkt) + ' -> ' + fmtPrice(rv.currentPrice, mkt)), style: 'tdBold' },
              { text: cleanText(fmtPrice(up.stopLoss, mkt)), style: 'tdBold', color: '#dc2626' },
              { text: cleanText(fmtPrice(up.target1, mkt)), style: 'tdBold', color: '#0369a1' },
              { text: cleanText(fmtPrice(up.finalTarget, mkt)), style: 'tdBold', color: '#047857' }
            ],
            [{
              colSpan: 4,
              text: cleanText('적용 매매법: ' + rv.strategyName + '  |  실행 지침: ' + (up.positionAdvice || '-') + (rv.supplyDemand ? ('  |  수급: ' + rv.supplyDemand.verdict) : '')),
              style: 'td'
            }, {}, {}, {}]
          ]
        },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 4]
      });
      if (Array.isArray(up.upgradeReasons) && up.upgradeReasons.length) {
        block.push({ ul: up.upgradeReasons.map(cleanText).filter(Boolean), style: 'bulletItem', margin: [0, 0, 0, 8] });
      }
      content.push({ stack: block, unbreakable: true });
    });

    content.push({
      text: '※ 본 리포트는 기술적 지표·수급·거시 통계 기반 학습·참고 자료이며 투자 권유가 아닙니다. 최종 투자 판단과 책임은 투자자 본인에게 있습니다.',
      style: 'disclaimer'
    });

    var docDefinition = {
      pageSize: 'A4',
      pageMargins: [38, 36, 38, 40],
      defaultStyle: { font: 'NanumGothic', fontSize: 9.5, color: '#0f172a', lineHeight: 1.35 },
      styles: baseStyles(),
      footer: function (currentPage, pageCount) {
        return {
          columns: [
            { text: '유튜브 매매법 주식 종목 스캐너 · EOD Vector PDF (pdfmake)', fontSize: 7.5, color: '#94a3b8', margin: [38, 8, 0, 0] },
            { text: currentPage + ' / ' + pageCount, alignment: 'right', fontSize: 8, color: '#64748b', margin: [0, 8, 38, 0] }
          ]
        };
      },
      content: content
    };

    pdfMake.createPdf(docDefinition).download(fileName);
    global.__lastPdfExportMeta = {
      engine: 'pdfmake-vector-eod',
      fileName: fileName,
      vectorKorean: true
    };
    setNotice('eodStatus', 'ok', '장마감 업그레이드 전략 벡터 한글 PDF 다운로드 완료: ' + fileName);
  }

  /** 3) 05 매일 16시 FVG 시장 구조(SMC) 종목 선정 공식 리포트 벡터 한글 PDF 생성 */
  async function downloadFvgDailyVectorPdf(report, helpers) {
    var setNotice = (helpers && helpers.setNotice) || function () {};
    var fmtMoney = (helpers && helpers.fmtMoney) || function (v) { return String(v); };
    var dk = String(report.dateKey || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '');
    var fileName = 'FVG_16시_종목선정_리포트_' + dk.replace(/-/g, '') + '.pdf';

    var pdfMake = await ensurePdfMakeReady(function (msg) {
      setNotice('fvgStatus', 'wait', msg);
    });
    setNotice('fvgStatus', 'wait', '16시 FVG 시장 구조 벡터 한글 PDF 생성 중…');

    var sm = report.summary || {};
    var content = [
      { text: 'FVG 시장 구조(SMC) 3단계 종목 선정 공식 리포트', style: 'reportTitle' },
      { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1.8, lineColor: '#0f172a' }], margin: [0, 0, 0, 6] },
      {
        text: cleanText(
          '생성 시각: ' + (report.generatedAtKst || '-') + '  |  구분: ' + (report.sessionLabel || '16시 자동 리포트') +
          '\n스캔 종목: ' + (report.scannedCount || 0) + '종목  |  고도화 Pro 통과: ' + (sm.proQualifiedCount || 0) + '종목  |  50% 리테스트 도달: ' + (sm.retestNowCount || 0) + '종목  |  지정가 대기: ' + (sm.limitWaitingCount || 0) + '종목'
        ),
        style: 'reportSub'
      }
    ];

    if (report.aiBriefing) {
      content.push({ text: '1. AI 시장 구조 총평 & 리스크 실행 지침', style: 'secTitleIndigo' });
      content.push({
        table: {
          widths: ['*'],
          body: [[{
            text: cleanText(report.aiBriefing),
            fontSize: 9,
            color: '#1e293b',
            fillColor: '#eef2ff',
            margin: [8, 7, 8, 7],
            lineHeight: 1.45
          }]]
        },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 8]
      });
    }

    content.push({ text: '2. 3단계 정제(Sweep · MSS · SNR 1.4x+ · MA60) 통과 및 지정가 대기 종목', style: 'secTitleGreen' });
    var items = Array.isArray(report.items) ? report.items.slice(0, 12) : [];
    if (items.length) {
      var rows = [[
        { text: '종목 (등급)', style: 'th' },
        { text: '상태 / 뉴스', style: 'th' },
        { text: '50% 지정가', style: 'th' },
        { text: 'SL 종가손절', style: 'th' },
        { text: '1차(1:0.9) / 최종(1:2)', style: 'th' }
      ]];
      items.forEach(function (it) {
        var mkt = it.market || 'KR';
        var p = it.plan || {};
        var ck = it.checklist || {};
        rows.push([
          { text: cleanText(it.name + ' (' + it.code + ')\n[' + it.tier + ' · ' + it.score + '점] SNR ' + (ck.snrRatio || 0) + 'x'), style: 'tdBold' },
          { text: cleanText(it.statusLabel + (it.newsCheck && it.newsCheck.badge ? ('\n' + it.newsCheck.badge) : '')), style: 'td' },
          { text: cleanText(fmtMoney(p.entryMidpoint, mkt)), style: 'tdBold', color: '#0369a1' },
          { text: cleanText(fmtMoney(p.stopLoss, mkt) + ' (-' + p.riskPct + '%)'), style: 'tdBold', color: '#dc2626' },
          { text: cleanText(fmtMoney(p.tp1Split, mkt) + ' / ' + fmtMoney(p.tp2Final, mkt) + ' (+' + p.rewardPct + '%)'), style: 'tdBold', color: '#047857' }
        ]);
      });
      content.push({
        table: { widths: [108, '*', 76, 82, 118], body: rows },
        layout: CLEAN_TABLE_LAYOUT,
        margin: [0, 0, 0, 8]
      });
    } else {
      content.push({ text: '금일 3단계 FVG 시장 구조 조건을 충족한 종목이 없습니다. 현금 보존을 권장합니다.', style: 'td' });
    }

    content.push({
      text: '※ 실행 규율: 추격 매수 금지! FVG 50% Midpoint 미도달 시 주문 철회 규율을 준수하며, 실전 투입 전 B안 페이퍼 트레이딩 30회 사전 검증을 권장합니다. 본 리포트는 학습·참고용이며 투자 권유가 아닙니다.',
      style: 'disclaimer'
    });

    var docDefinition = {
      pageSize: 'A4',
      pageMargins: [34, 34, 34, 38],
      defaultStyle: { font: 'NanumGothic', fontSize: 9, color: '#0f172a', lineHeight: 1.35 },
      styles: baseStyles(),
      footer: function (currentPage, pageCount) {
        return {
          columns: [
            { text: '유튜브 매매법 주식 종목 스캐너 · FVG SMC Pro Daily Report (16:00 KST)', fontSize: 7.5, color: '#94a3b8', margin: [34, 8, 0, 0] },
            { text: currentPage + ' / ' + pageCount, alignment: 'right', fontSize: 8, color: '#64748b', margin: [0, 8, 34, 0] }
          ]
        };
      },
      content: content
    };

    pdfMake.createPdf(docDefinition).download(fileName);
    setNotice('fvgStatus', 'ok', '📄 16시 FVG 공식 벡터 한글 PDF 저장 완료: ' + fileName);
  }

  global.PdfReportEngine = {
    version: '21.0',
    ensurePdfMakeReady: ensurePdfMakeReady,
    downloadSingleStockVectorPdf: downloadSingleStockVectorPdf,
    downloadEodVectorPdf: downloadEodVectorPdf,
    downloadFvgDailyVectorPdf: downloadFvgDailyVectorPdf
  };
})(window);
