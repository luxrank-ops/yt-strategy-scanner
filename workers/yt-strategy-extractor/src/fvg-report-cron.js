// ============================================================================
// src/fvg-report-cron.js — v21.0 매일 16:00 KST (및 06:30 KST) FVG 시장 구조 자동 리포트 엔진
// - 평일 16:00 KST (07:00 UTC) 한국장 마감 직후 Cloudflare Cron으로 자동 실행
// - 선택 옵션: 평일 06:30 KST (21:30 UTC) 미국장 마감 직후 듀얼 자동 리포트 지원
// - SCANNER_SERVICE (0ms Service Binding) -> FVG SMC Pro 64종목 스캔
// - Gemini 2.5 Flash (v19.9 미국 리전 자동 우회 프록시) -> 16시 시장 구조 총평 3줄 브리핑
// - LEARNING_KV 최근 14일 일자별 아카이브 저장 + AES-GCM 텔레그램 16시 자동 푸시
// ============================================================================

import { fetchGeminiSafe, GEMINI_MODELS } from './gemini-proxy.js';
import { sendTelegramAlert } from './alerts-cron.js';

const FVG_LATEST_KEY = 'fvg_daily_report_latest_v1';
const FVG_INDEX_KEY = 'fvg_daily_report_index_v1';
const FVG_CONFIG_KEY = 'fvg_report_config_v1';
const PAPER_ACC_KEY = 'paper_trade_account_v11';
const SCANNER_FALLBACK_URL = 'https://toss-strategy-scanner.luxrank.workers.dev';

const NEG_NEWS_WORDS = ['유상증자', '어닝쇼크', '적자전환', '횡령', '배임', '거래정지', '소송', '리콜', '하향', '급락', '압수수색', '감자', 'offering', 'downgrade', 'lawsuit', 'miss', 'plunge'];
const POS_NEWS_WORDS = ['수주', '어닝서프라이즈', '신고가', '흑자전환', '목표가 상향', '호실적', '자사주', '배당', '계약', '승인', 'beat', 'upgrade', 'record', 'surge', 'deal'];

function hasKv(env) {
  return Boolean(env?.LEARNING_KV && typeof env.LEARNING_KV.get === 'function' && typeof env.LEARNING_KV.put === 'function');
}

async function kvGet(env, key, fallback) {
  if (!hasKv(env)) return fallback;
  try {
    const raw = await env.LEARNING_KV.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

async function kvPut(env, key, val) {
  if (!hasKv(env)) return false;
  try {
    await env.LEARNING_KV.put(key, JSON.stringify(val));
    return true;
  } catch {
    return false;
  }
}

function getKstDateParts(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const yyyy = kst.getUTCFullYear();
  const mm = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(kst.getUTCDate()).padStart(2, '0');
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mi = String(kst.getUTCMinutes()).padStart(2, '0');
  return { dateKey: `${yyyy}-${mm}-${dd}`, timeKst: `${yyyy}-${mm}-${dd} ${hh}:${mi} KST`, hour: Number(hh) };
}

/** SCANNER_SERVICE 0ms 내부 호출 (Cloudflare Error 1042 원천 차단) */
async function callScannerPost(env, path, payload) {
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'yt-strategy-extractor/21.0' },
    body: JSON.stringify(payload || {}),
  };
  const res = env?.SCANNER_SERVICE
    ? await env.SCANNER_SERVICE.fetch(`https://scanner.internal${path}`, init)
    : await fetch(`${SCANNER_FALLBACK_URL}${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message || data?.error || `Scanner HTTP ${res.status}`);
  return data;
}

/** 추천 ③: 상위 선정 종목의 최신 뉴스 헤드라인 악재 교차 스크리닝 (빠른 1.5초 타임아웃) */
async function quickCheckStockNews(item) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const isKr = item.market === 'KR' && /^\d{6}$/.test(String(item.code || ''));
    const url = isKr
      ? `https://m.stock.naver.com/api/news/stock/${encodeURIComponent(item.code)}?pageSize=6&page=1`
      : `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(item.symbol || item.code)}&newsCount=6&quotesCount=0`;
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: ctrl.signal,
    });
    if (!r.ok) return { status: 'neutral', badge: '📰 뉴스 보통', headlines: [] };
    const d = await r.json();
    let titles = [];
    if (isKr && Array.isArray(d)) {
      d.forEach((grp) => {
        if (Array.isArray(grp?.items)) grp.items.forEach((it) => { if (it?.title) titles.push(String(it.title)); });
      });
    } else if (Array.isArray(d?.news)) {
      titles = d.news.map((n) => String(n?.title || '')).filter(Boolean);
    }
    titles = titles.slice(0, 5);
    let pos = 0;
    let neg = 0;
    for (const t of titles) {
      const low = t.toLowerCase();
      if (NEG_NEWS_WORDS.some((w) => low.includes(w.toLowerCase()))) neg++;
      if (POS_NEWS_WORDS.some((w) => low.includes(w.toLowerCase()))) pos++;
    }
    if (neg >= 1 && neg >= pos) {
      return { status: 'caution', badge: `⚠️ 악재 키워드 ${neg}건 주의`, headlines: titles.slice(0, 2) };
    }
    if (pos >= 1) {
      return { status: 'positive', badge: `🟢 호재 우세 (${pos}건 · 악재 없음)`, headlines: titles.slice(0, 2) };
    }
    return { status: 'clean', badge: '🟢 특이 악재 없음', headlines: titles.slice(0, 2) };
  } catch {
    return { status: 'neutral', badge: '📰 뉴스 조회 생략', headlines: [] };
  } finally {
    clearTimeout(timer);
  }
}

/** Gemini 2.5 Flash로 16시 FVG 시장 구조 리포트 총평 브리핑 작성 */
async function generateFvgAiBriefing(env, scanData, sessionLabel, timeKst) {
  const top5 = (scanData.items || []).slice(0, 5).map((it) => ({
    name: it.name,
    code: it.code,
    tier: it.tier,
    status: it.statusLabel,
    price: it.price,
    entryMidpoint: it.plan?.entryMidpoint,
    stopLoss: it.plan?.stopLoss,
    tp2Final: it.plan?.tp2Final,
    snrRatio: it.checklist?.snrRatio,
    sweep: it.checklist?.sweep,
    mss: it.checklist?.mss,
    news: it.newsCheck?.badge || '',
  }));

  const fallback = top5.length
    ? `[${timeKst} ${sessionLabel} FVG 구조 리포트] 총 ${scanData.scannedCount}종목 스캔 결과, 고도화 3단계(Sweep·MSS·SNR 1.4x+·MA60 상승) 충족 ${scanData.summary?.proQualifiedCount || 0}종목이 포착되었습니다. 추격 매수를 전면 금지하고 제시된 50% Midpoint 지정가 대기 및 1:0.9 분할익절(본절 보호)·1:2.0 최종 익절 규율을 엄수하세요.`
    : `[${timeKst} ${sessionLabel} FVG 구조 리포트] 현재 3단계 시장 구조 조건을 완벽 충족하는 종목이 없습니다. 억지 진입(FOMO)을 피하고 현금을 보존하는 것이 최상의 리스크 관리입니다.`;

  if (!env?.GEMINI_API_KEY || !top5.length) return fallback;

  const prompt = [
    '당신은 ICT Smart Money Concepts(FVG · Liquidity Sweep · MSS · 1:2 손익비) 전문 기관 퀀트 리스크 매니저입니다.',
    `아래 ${timeKst} (${sessionLabel}) 자동 스캔 결과를 바탕으로 개인 트레이더가 감정적 뇌동매매 없이 기계적으로 실행할 수 있는 핵심 브리핑을 한국어로 4~5문장(간결하고 명확하게, 마크다운 기호 없이) 작성하세요.`,
    '반드시 포함할 내용: ① 오늘 FVG 시장 구조 요약 ② 최우선 50% Midpoint 지정가 대기 종목 1~2개 핵심 포인트 ③ 악재/미도달 추격 금지 리스크 경고.',
    '스캔 데이터:',
    JSON.stringify({ summary: scanData.summary, top5 }),
  ].join('\n');

  try {
    const res = await fetchGeminiSafe(env, GEMINI_MODELS[0], {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.25, maxOutputTokens: 700 },
    }, 12000);
    if (res.ok) {
      const parsed = JSON.parse(res.text || '{}');
      const txt = parsed?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim();
      if (txt && txt.length > 30) return txt;
    }
  } catch {
    // 안전 폴백 사용
  }
  return fallback;
}

/** 추천 ④: B안 페이퍼 트레이딩 30회 사전 검증 진척도 계산 */
async function getPaperValidationProgress(env) {
  const acc = await kvGet(env, PAPER_ACC_KEY, null);
  const closed = Array.isArray(acc?.closedTrades) ? acc.closedTrades : [];
  const open = Array.isArray(acc?.positions) ? acc.positions : [];
  const totalSimulated = closed.length + open.length;
  const wins = closed.filter((t) => Number(t?.pnlKrw || t?.pnlPct || 0) > 0).length;
  const winRatePct = closed.length > 0 ? Math.round((wins / closed.length) * 1000) / 10 : null;
  return {
    completedTrades: totalSimulated,
    closedTrades: closed.length,
    targetTrades: 30,
    progressPct: Math.min(100, Math.round((totalSimulated / 30) * 100)),
    realizedWinRatePct: winRatePct,
    readyForLive: closed.length >= 30,
  };
}

/**
 * 16:00 KST (또는 수동/06:30 KST) FVG 시장 구조 자동 리포트 생성 · KV 저장 · 텔레그램 알림
 */
export async function generateAndStoreFvgDailyReport(env, opts = {}) {
  const trigger = opts.trigger || 'manual'; // 'cron_16kst' | 'cron_0630kst' | 'manual'
  const market = opts.market || (trigger === 'cron_0630kst' ? 'US' : 'ALL');
  const sessionLabel = trigger === 'cron_0630kst' ? '미국장 마감(06:30 KST)' : (trigger === 'cron_16kst' ? '정규장 마감(16:00 KST 자동)' : '실시간 수동 생성');
  const { dateKey, timeKst } = getKstDateParts();

  // 미국장 06:30 듀얼 스케줄은 사용자가 활성화한 경우에만 자동 실행
  if (trigger === 'cron_0630kst') {
    const cfg = await kvGet(env, FVG_CONFIG_KEY, { enableUs0630: false });
    if (!cfg.enableUs0630) {
      return { ok: true, skipped: true, reason: 'us_0630_disabled' };
    }
  }

  const scanData = await callScannerPost(env, '/api/fvg-smc/scan', { market });

  // 상위 6개 종목에 대해 최신 뉴스 악재 교차 체크 병렬 수행 (추천 ③)
  const items = Array.isArray(scanData.items) ? scanData.items : [];
  const topTargets = items.slice(0, 6);
  const newsChecks = await Promise.all(topTargets.map((it) => quickCheckStockNews(it)));
  topTargets.forEach((it, idx) => {
    it.newsCheck = newsChecks[idx];
  });

  const [aiBriefing, paperValidation] = await Promise.all([
    generateFvgAiBriefing(env, scanData, sessionLabel, timeKst),
    getPaperValidationProgress(env),
  ]);

  const report = {
    ok: true,
    version: '21.0',
    dateKey,
    generatedAt: new Date().toISOString(),
    generatedAtKst: timeKst,
    trigger,
    sessionLabel,
    market,
    engine: scanData.engine,
    scannedCount: scanData.scannedCount,
    elapsedMs: scanData.elapsedMs,
    summary: scanData.summary,
    aiBriefing,
    paperValidation,
    items,
  };

  // KV에 최신 리포트 + 일자별 아카이브(최근 14일) 저장
  const dateStorageKey = `fvg_daily_report_${dateKey}`;
  await kvPut(env, FVG_LATEST_KEY, report);
  await kvPut(env, dateStorageKey, report);

  const prevIdx = await kvGet(env, FVG_INDEX_KEY, []);
  const idxArr = Array.isArray(prevIdx) ? prevIdx.filter((x) => x && x.dateKey !== dateKey) : [];
  idxArr.unshift({
    dateKey,
    generatedAtKst: timeKst,
    sessionLabel,
    proQualifiedCount: scanData.summary?.proQualifiedCount || 0,
    retestNowCount: scanData.summary?.retestNowCount || 0,
    topNames: items.slice(0, 3).map((x) => x.name),
  });
  await kvPut(env, FVG_INDEX_KEY, idxArr.slice(0, 14));

  // Cron 자동 실행 또는 명시적 알림 요청 시 텔레그램 푸시 발송
  let telegramResult = { sent: false, reason: 'manual_skip' };
  if (trigger !== 'manual' || opts.notifyTelegram) {
    const topLines = items.filter((x) => x.proPassed || x.status === 'RETEST_NOW' || x.status === 'LIMIT_WAITING').slice(0, 5).map((it, i) => {
      const unit = it.market === 'US' ? '$' : '원';
      return `${i + 1}. ${it.name}(${it.code}) [${it.tier}] ${it.statusLabel}\n   · 50% 지정가: ${it.plan.entryMidpoint}${unit} | 손절: ${it.plan.stopLoss}${unit} | 1:2 익절: ${it.plan.tp2Final}${unit}\n   · ${it.newsCheck?.badge || ''}`;
    });
    const tgText = [
      `🎯 [${timeKst}] FVG 3단계 시장 구조 자동 리포트`,
      `스캔 ${scanData.scannedCount}종목 · 고도화 통과 ${scanData.summary?.proQualifiedCount || 0}종목 · 리테스트 도달 ${scanData.summary?.retestNowCount || 0}종목`,
      '',
      ...(topLines.length ? topLines : ['오늘은 3단계 조건을 충족하는 진입 대기 종목이 없습니다. (무포지션 자본 보존 권장)']),
      '',
      '※ 추격 매수 금지! 50% Midpoint 미도달 시 주문 철회 규율 준수',
    ].join('\n');
    telegramResult = await sendTelegramAlert(env, tgText, 'FVG_16KST_REPORT');
  }

  return { ok: true, report, telegramResult };
}

export async function handleGetFvgReportLatest(env, jsonResponse) {
  const [latest, archive, config, paperValidation] = await Promise.all([
    kvGet(env, FVG_LATEST_KEY, null),
    kvGet(env, FVG_INDEX_KEY, []),
    kvGet(env, FVG_CONFIG_KEY, { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' }),
    getPaperValidationProgress(env),
  ]);
  return jsonResponse({
    ok: true,
    hasReport: Boolean(latest),
    report: latest,
    archive: Array.isArray(archive) ? archive : [],
    config,
    paperValidation,
  });
}

export async function handleGetFvgReportByDate(dateKey, env, jsonResponse) {
  const clean = String(dateKey || '').replace(/[^0-9-]/g, '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    return jsonResponse({ error: 'invalid_date', message: 'YYYY-MM-DD 형식의 날짜를 입력해 주세요.' }, 400);
  }
  const rep = await kvGet(env, `fvg_daily_report_${clean}`, null);
  if (!rep) return jsonResponse({ error: 'not_found', message: `${clean} 날짜의 저장된 16시 리포트가 없습니다.` }, 404);
  return jsonResponse({ ok: true, report: rep });
}

export async function handleRunFvgReportNow(request, env, jsonResponse) {
  let body = {};
  try { body = await request.json(); } catch {}
  const res = await generateAndStoreFvgDailyReport(env, {
    trigger: 'manual',
    market: body?.market || 'ALL',
    notifyTelegram: Boolean(body?.notifyTelegram),
  });
  return jsonResponse(res);
}

export async function handleSaveFvgReportConfig(request, env, jsonResponse) {
  let body = {};
  try { body = await request.json(); } catch {}
  const next = {
    enableUs0630: Boolean(body?.enableUs0630),
    scheduleLabel: body?.enableUs0630
      ? '평일 16:00 KST(한국장) + 06:30 KST(미국장) 듀얼 자동 생성'
      : '평일 매일 16:00 KST 자동 생성',
    updatedAt: new Date().toISOString(),
  };
  await kvPut(env, FVG_CONFIG_KEY, next);
  return jsonResponse({ ok: true, config: next });
}
