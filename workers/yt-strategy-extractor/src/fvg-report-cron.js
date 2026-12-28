// ============================================================================
// src/fvg-report-cron.js — v22.7 매일 16:00 KST (및 06:30 KST) FVG 3단계 시장 구조 자동 리포트 엔진 (v2)
// - 평일 16:00 KST (07:00 UTC) 한국장 마감 직후 Cloudflare Cron으로 자동 실행
// - 선택 옵션: 평일 06:30 KST (21:30 UTC) 미국장 마감 직후 듀얼 자동 리포트 지원
// - SCANNER_SERVICE (0ms Service Binding) -> FVG SMC v2 스캔(확정 5년 일봉 · 실측 승률 통계 · 시장 국면)
// - 전일 리포트 대비 신호 변화(신규 도달/유지/무효화) 분류 · Gemini 2.5 Flash 브리핑(검증된 수치 요약만)
// - LEARNING_KV 최근 14일 일자별 아카이브 저장 + AES-GCM 텔레그램 16시 자동 푸시 (fvg-report-format.js)
// ============================================================================

import { fetchGeminiSafe, GEMINI_MODELS } from './gemini-proxy.js';
import { sendTelegramAlert } from './alerts-cron.js';
import { classifyReportChanges, buildConclusion, formatFvgTelegramReport } from './fvg-report-format.js';

const FVG_LATEST_KEY = 'fvg_daily_report_latest_v1';
const FVG_INDEX_KEY = 'fvg_daily_report_index_v1';
const FVG_CONFIG_KEY = 'fvg_report_config_v1';
const PAPER_ACC_KEY = 'paper_trade_account_v11';
const SCANNER_FALLBACK_URL = 'https://toss-strategy-scanner.luxrank.workers.dev';
const REPORT_VERSION = '22.7';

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
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'yt-strategy-extractor/22.7' },
    body: JSON.stringify(payload || {}),
  };
  const res = env?.SCANNER_SERVICE
    ? await env.SCANNER_SERVICE.fetch(`https://scanner.internal${path}`, init)
    : await fetch(`${SCANNER_FALLBACK_URL}${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message || data?.error || `Scanner HTTP ${res.status}`);
  return data;
}

/** 추천 ③: 상위 선정 종목의 최신 뉴스 헤드라인 악재 교차 스크리닝 (빠른 3.5초 타임아웃) */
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
    if (!r.ok) return { status: 'unverified', badge: '📰 뉴스 미확인', headlines: [], negCount: 0, posCount: 0 };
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
      return { status: 'caution', badge: `⚠️ 악재 키워드 ${neg}건 주의`, headlines: titles.slice(0, 2), negCount: neg, posCount: pos };
    }
    if (pos >= 1) {
      return { status: 'positive', badge: `🟢 호재 우세 (${pos}건 · 악재 없음)`, headlines: titles.slice(0, 2), negCount: neg, posCount: pos };
    }
    return { status: 'clean', badge: '🟢 특이 악재 없음', headlines: titles.slice(0, 2), negCount: 0, posCount: 0 };
  } catch {
    return { status: 'unverified', badge: '📰 뉴스 미확인', headlines: [], negCount: 0, posCount: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/** Gemini 2.5 Flash로 16시 FVG 구조 리포트 총평 작성 — 검증된 수치 요약만 허용(예측·확률 단정 금지) */
async function generateFvgAiBriefing(env, scanData, sessionLabel, timeKst, conclusion) {
  const items = Array.isArray(scanData.items) ? scanData.items : [];
  const top5 = items.slice(0, 5).map((it) => ({
    name: it.name,
    code: it.code,
    qualityTier: it.qualityTier || it.tier,
    status: it.status,
    change: it.changeStatus,
    price: it.price,
    entryMidpoint: it.plan?.entryMidpoint,
    stopLoss: it.plan?.stopLoss,
    rrAfterCost: it.plan?.rrAfterCost,
    breakEvenWinRatePct: it.plan?.breakEvenWinRatePct,
    winRate: it.winRateStats ? `${it.winRateStats.winRatePct}%(${it.winRateStats.wins}/${it.winRateStats.sampleSize})` : null,
    badge: it.winRateStats?.badge || '표본 없음',
    expectancyPct: it.winRateStats?.expectancyPct,
  }));
  const counts = conclusion?.counts || {};

  const fallback = `[${timeKst} ${sessionLabel}] 확정 일봉 ${scanData.scannedCount}종목 스캔. 검증 후보 ${counts.verified || 0} · 소표본 참고 ${counts.lowSample || 0} · 활성/관찰 ${counts.active || 0} · 무효화·만료 ${counts.invalidated || 0}. ${conclusion?.headline || ''} 진입은 반드시 50% Midpoint 지정가 대기만 허용하며 추격 매수는 금지합니다. 실측 승률은 5년 완결 셋업 표본 기반이라 생존편향·소표본 한계가 있습니다.`;

  if (!env?.GEMINI_API_KEY || !top5.length) return fallback;

  const prompt = [
    '당신은 ICT Smart Money Concepts(FVG·Liquidity Sweep·MSS) 리스크 매니저입니다.',
    `아래 ${timeKst} (${sessionLabel}) 자동 스캔의 "검증된 수치"만 요약해 한국어 3~4문장(마크다운 기호 없이)으로 작성하세요. 주어지지 않은 수치·승률·확률을 만들지 말고, 예측이나 단정적 표현("확실", "고승률 보장")은 금지합니다.`,
    '포함 내용: ① 결론(검증 후보/소표본/관찰 수) ② 시장 국면(MA60 위 비율·ADX) ③ 최우선 지정가 대기 종목 1~2개와 무효화 조건 ④ 표본·생존편향 한계 1문장.',
    '스캔 데이터:',
    JSON.stringify({ summary: scanData.summary, conclusion, regime: scanData.regime?.overall, dataIntegrity: scanData.dataIntegrity, top5 }),
  ].join('\n');

  try {
    const res = await fetchGeminiSafe(env, GEMINI_MODELS[0], {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 700 },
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
 * 16:00 KST (또는 수동/06:30 KST) FVG 시장 구조 자동 리포트 v2 생성 · KV 저장 · 텔레그램 알림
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

  const [scanData, prevReport] = await Promise.all([
    callScannerPost(env, '/api/fvg-smc/scan', { market }),
    kvGet(env, FVG_LATEST_KEY, null),
  ]);

  // 전일 대비 신호 변화 분류 (신규 도달 / 유지 / 무효화 / 미관측 분리)
  const rawItems = Array.isArray(scanData.items) ? scanData.items : [];
  const { items, signalChanges } = classifyReportChanges(rawItems, prevReport);

  // 상위 6개 종목에 대해 최신 뉴스 악재 교차 체크 병렬 수행
  const topTargets = items.slice(0, 6);
  const newsChecks = await Promise.all(topTargets.map((it) => quickCheckStockNews(it)));
  topTargets.forEach((it, idx) => {
    const nc = newsChecks[idx];
    it.newsCheck = nc;
    if (it.counterFacts) {
      it.counterFacts.newsStatus = nc.status;
      it.counterFacts.newsNegCount = nc.negCount || 0;
    }
    if (nc.status === 'caution' && typeof it.counterpoint === 'string' && !it.counterpoint.includes('악재 키워드')) {
      it.counterpoint = (it.counterpoint.startsWith('뚜렷한 반대 신호') ? '' : it.counterpoint + ' · ') + `악재 키워드 ${nc.negCount || 1}건 주의`;
    }
  });

  const conclusion = buildConclusion({ items });
  const [aiBriefing, paperValidation] = await Promise.all([
    generateFvgAiBriefing(env, { ...scanData, items }, sessionLabel, timeKst, conclusion),
    getPaperValidationProgress(env),
  ]);

  const summary = {
    ...(scanData.summary || {}),
    verifiedCandidateCount: conclusion.counts.verified,
    lowSampleCount: conclusion.counts.lowSample,
    activeCandidateCount: conclusion.counts.active,
    invalidatedOrExpiredCount: conclusion.counts.invalidated,
    newReachCount: conclusion.counts.newReach,
  };

  const report = {
    ok: true,
    schemaVersion: 'fvg-report-2.0',
    version: REPORT_VERSION,
    dateKey,
    generatedAt: new Date().toISOString(),
    generatedAtKst: timeKst,
    trigger,
    sessionLabel,
    market,
    engine: scanData.engine,
    scannedCount: scanData.scannedCount,
    excludedCount: scanData.excludedCount,
    elapsedMs: scanData.elapsedMs,
    summary,
    conclusion,
    regime: scanData.regime || null,
    dataIntegrity: scanData.dataIntegrity || null,
    signalChanges,
    previousDateKey: prevReport?.dateKey || null,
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
    verifiedCandidateCount: conclusion.counts.verified,
    topNames: items.slice(0, 3).map((x) => x.name),
  });
  await kvPut(env, FVG_INDEX_KEY, idxArr.slice(0, 14));

  // Cron 자동 실행 또는 명시적 알림 요청 시 텔레그램 푸시 발송
  let telegramResult = { sent: false, reason: 'manual_skip' };
  if (trigger !== 'manual' || opts.notifyTelegram) {
    const tgText = formatFvgTelegramReport(report);
    telegramResult = await sendTelegramAlert(env, tgText, 'FVG_16KST_REPORT');
    telegramResult.chars = tgText.length;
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
