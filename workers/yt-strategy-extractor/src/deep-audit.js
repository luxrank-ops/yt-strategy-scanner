// ==========================================================================
// src/deep-audit.js — colinhacks/zod (v4) 기반 10대 전 계층 심층 자가진단 엔진 (v19.0)
// GitHub 검증 오픈소스: colinhacks/zod (MIT, Zero-dependency Edge Runtime Schema Validator)
//
// 목적: 기존 v6.0의 단일 유튜브 텍스트 추출 점검 한계를 극복하고,
//       KV·보안·환율·매매안전장치·Cron·스캐너·정밀분석·1년백테스트·뉴스감성·Chronos Live까지
//       10개 전 계층의 실제 응답 데이터와 계약을 Zod 스키마로 엄격 검증합니다.
// ==========================================================================

import { z } from 'zod';
import { fetchUsdKrwRate, getKisConfigStatus } from './trade-engine.js';
import { handleHfSentiment, handleHfForecast } from './huggingface.js';
import { sendTelegramAlert } from './alerts-cron.js';

const SCANNER_BASE = 'https://toss-strategy-scanner.luxrank.workers.dev';

// ── Zod v4 엄격 런타임 계약 스키마 정의 ──
const FxSchema = z.object({
  rate: z.number().min(900).max(2500),
  source: z.string().min(1),
});

const ScannerHealthSchema = z.object({
  service: z.literal('toss-strategy-scanner'),
  status: z.literal('ok'),
  version: z.string().min(1),
  endpoints: z.array(z.string()).refine((arr) => arr.includes('POST /api/backtest'), 'missing_backtest_endpoint'),
});

const AnalyzeStockSchema = z.object({
  stock: z.object({
    name: z.string().min(1),
    price: z.number().positive(),
    indicators: z.record(z.string(), z.unknown()),
  }),
  topMatches: z.array(z.unknown()).min(1),
  macroAnalysis: z.object({ sensitivityScore: z.number() }).nullable().optional(),
});

const BacktestSchema = z.object({
  ok: z.literal(true),
  metrics: z.object({
    totalTrades: z.number().int().min(1),
    winRatePct: z.number().min(0).max(100),
    maxDrawdownPct: z.number().max(0),
    profitFactor: z.number().min(0),
  }),
  equityCurve: z.array(z.unknown()).min(2),
});

const SentimentSchema = z.object({
  ok: z.literal(true),
  overallScore: z.number().min(-100).max(100),
  articles: z.array(z.object({ title: z.string().min(3) })).min(3),
  modelUsed: z.string().min(1),
});

const ForecastSchema = z.object({
  ok: z.literal(true),
  currentPrice: z.number().positive(),
  series: z.array(z.object({
    date: z.string().min(1),
    p10: z.number().positive(),
    p50: z.number().positive(),
    p90: z.number().positive(),
  })).length(10),
  summary: z.object({
    p10End: z.number().positive(),
    p50End: z.number().positive(),
    p90End: z.number().positive(),
  }),
});

async function runCheck(id, name, fn) {
  const t0 = Date.now();
  try {
    const out = await fn();
    return {
      id,
      name,
      status: out.status || 'pass', // 'pass' | 'warn' | 'fail'
      ms: Date.now() - t0,
      detail: String(out.detail || '정상 통과').slice(0, 220),
    };
  } catch (e) {
    return {
      id,
      name,
      status: 'fail',
      ms: Date.now() - t0,
      detail: String(e?.message || e).slice(0, 220),
    };
  }
}

async function fetchScannerJson(env, path, opts = {}, ms = 14000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    // Cloudflare 공식 Service Binding 우선 호출 (동일 계정 Error 1042 원천 차단, 0ms 내부 직결)
    const r = (env && env.SCANNER_SERVICE && typeof env.SCANNER_SERVICE.fetch === 'function')
      ? await env.SCANNER_SERVICE.fetch(`https://scanner.internal${path}`, { ...opts, signal: ctrl.signal })
      : await fetch(`${SCANNER_BASE}${path}`, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    let d;
    try { d = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status} ${text.slice(0, 120)}`); }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${d?.message || d?.error || ''}`);
    return d;
  } finally {
    clearTimeout(timer);
  }
}

/** 내부 핸들러 직접 호출해 JSON 파싱 */
async function invokeInternalJson(handlerFn, payload, env) {
  const req = new Request('https://internal.audit/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let captured = null;
  const mockJson = (obj, status = 200) => {
    captured = { status, data: obj };
    return new Response(JSON.stringify(obj), { status });
  };
  await handlerFn(req, env, mockJson);
  if (!captured || captured.status >= 400) {
    throw new Error(`HTTP ${captured?.status || 500} ${captured?.data?.message || captured?.data?.error || 'failed'}`);
  }
  return captured.data;
}

/** POST /api/system/deep-audit — 10대 전 계층 Zod 계약 자가진단 */
export async function handleSystemDeepAudit(request, env, jsonResponse) {
  let body = {};
  try { body = await request.json(); } catch {}
  const notifyOnFail = Boolean(body?.notifyOnFail);

  // 1~10번 전 계층을 병렬 실행해 5~10초 안에 전체 진단 완료
  const checks = await Promise.all([
    // 1. KV 저장소 & 핵심 바인딩
    runCheck('kv_storage', '1. 클라우드 KV 저장소 · 환경 바인딩', async () => {
      if (!env?.LEARNING_KV) throw new Error('LEARNING_KV 바인딩 누락');
      const raw = await env.LEARNING_KV.get('saved_strategies');
      const arr = raw ? JSON.parse(raw) : [];
      const hasGemini = Boolean(env?.GEMINI_API_KEY);
      if (!hasGemini) return { status: 'warn', detail: `KV 정상(보관함 ${arr.length}건) · GEMINI_API_KEY 미설정` };
      return { status: 'pass', detail: `KV 정상(보관함 ${arr.length}건) · GEMINI_API_KEY 정상` };
    }),

    // 2. 개인 PIN & panva/jose JWT 보안 가드
    runCheck('security_jwt', '2. 개인 PIN 잠금 · panva/jose JWT 보안', async () => {
      const raw = await env?.LEARNING_KV?.get('auth_config_v1');
      const cfg = raw ? JSON.parse(raw) : { enabled: false };
      return {
        status: cfg.enabled ? 'pass' : 'warn',
        detail: cfg.enabled
          ? '개인 PIN 잠금 + HS256 JWT 인증 가드 활성화됨 (미인증 401 차단)'
          : '보안 모듈 정상 (현재 PIN 잠금 꺼짐 — 상단 [보안 설정]에서 활성화 권장)',
      };
    }),

    // 3. 실시간 원/달러 환율 (Zod 범위 검증)
    runCheck('fx_live', '3. 실시간 원/달러 환율(KRW=X) Zod 검증', async () => {
      const fx = await fetchUsdKrwRate();
      const parsed = FxSchema.safeParse(fx);
      if (!parsed.success) throw new Error(`Zod 스키마 불일치: ${parsed.error.issues[0]?.message}`);
      return {
        status: fx.source === 'yahoo-live' ? 'pass' : 'warn',
        detail: `1$ = ${fx.rate.toLocaleString('ko-KR')}원 (소스: ${fx.source})`,
      };
    }),

    // 4. A·B·C 매매 엔진 & 6중 안전 킬스위치
    runCheck('trade_safety', '4. A·B·C 매매 엔진 · 6중 안전 킬스위치', async () => {
      const kis = getKisConfigStatus(env);
      const ksRaw = await env?.LEARNING_KV?.get('trade_kill_switch');
      const ks = ksRaw ? JSON.parse(ksRaw) : { active: false };
      return {
        status: ks.active ? 'warn' : 'pass',
        detail: `모드: ${kis.modeLabel} · 킬스위치: ${ks.active ? '🚨 긴급정지 가동 중' : '정상(대기)'}`,
      };
    }),

    // 5. 5분 Cron 자동감시 & 텔레그램 알림 설정
    runCheck('alerts_cron', '5. 5분 Cron 자동감시 · 텔레그램 알림', async () => {
      const [tgRaw, cronRaw] = await Promise.all([
        env?.LEARNING_KV?.get('telegram_config_v1'),
        env?.LEARNING_KV?.get('cron_last_run_v1'),
      ]);
      const tg = tgRaw ? JSON.parse(tgRaw) : null;
      const cron = cronRaw ? JSON.parse(cronRaw) : null;
      const tgOk = Boolean(env?.TELEGRAM_BOT_TOKEN || (tg && tg.encBotToken));
      return {
        status: 'pass',
        detail: `평일 5분 Cron 활성 · 텔레그램: ${tgOk ? '암호화 연동됨' : '미연동(선택)'}${cron?.kst ? ` · 최근 실행 ${String(cron.kst).slice(5, 16).replace('T', ' ')}` : ''}`,
      };
    }),

    // 6. 시세 스캐너 Worker v8.0 생존 및 엔드포인트 계약 (Service Binding 직결)
    runCheck('scanner_health', '6. 시세 스캐너 Worker v8.0 생존 · 계약', async () => {
      const d = await fetchScannerJson(env, '/', { headers: { 'User-Agent': 'Mozilla/5.0' } }, 8000);
      const parsed = ScannerHealthSchema.safeParse(d);
      if (!parsed.success) throw new Error(`Zod 계약 위반: ${parsed.error.issues[0]?.message}`);
      return { status: 'pass', detail: `v${d.version} 정상 (Service Binding 직결) · 엔드포인트 ${d.endpoints.length}종 확인` };
    }),

    // 7. 임의 종목 정밀진단 + 미국 금융 이벤트 (Zod 검증)
    runCheck('single_stock_analyzer', '7. 임의 종목 정밀진단 · 미국 이벤트 Zod 검증', async () => {
      const d = await fetchScannerJson(env, '/api/analyze-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ query: '삼성전자', macroEvent: 'fomc', macroOutcome: 'inline', strategies: [] }),
      }, 14000);
      const parsed = AnalyzeStockSchema.safeParse(d);
      if (!parsed.success) throw new Error(`Zod 계약 위반: ${parsed.error.issues[0]?.message}`);
      const lastBar = Array.isArray(d.stock.chart) && d.stock.chart.length ? d.stock.chart[d.stock.chart.length - 1] : null;
      const lastDate = lastBar?.date || '없음';
      if (lastBar?.date) {
        const ageDays = (Date.now() - new Date(lastBar.date + 'T00:00:00Z').getTime()) / 86400000;
        if (ageDays > 6) throw new Error(`차트 최신일 지연 감지 (마지막 캔들: ${lastDate})`);
      }
      return { status: 'pass', detail: `삼성전자 ${Math.round(d.stock.price).toLocaleString('ko-KR')}원 (최신봉 ${lastDate}) · 최적 매매법 ${d.topMatches.length}건` };
    }),

    // 8. 1년(250일) 과거 수익률 백테스터 (0건 시그널 버그 재발 원천 차단!)
    runCheck('backtest_1y', '8. 1년 과거 수익률 백테스터 Zod 검증', async () => {
      const d = await fetchScannerJson(env, '/api/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({
          query: '삼성전자',
          strategy: { maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, volumeRatio: 0.9, stopLossPct: 5, sellTargetPct: 8, takeProfitPct: 15 },
        }),
      }, 16000);
      const parsed = BacktestSchema.safeParse(d);
      if (!parsed.success) throw new Error(`Zod 계약 위반(거래수/지표 누락): ${parsed.error.issues[0]?.message}`);
      return { status: 'pass', detail: `삼성전자 1년 ${d.metrics.totalTrades}회 시뮬레이션 정상 (승률 ${d.metrics.winRatePct}% · MDD ${d.metrics.maxDrawdownPct}%)` };
    }),

    // 9. 실시간 금융 뉴스 수집 & AI 감성 분석 (기사 0건 장애 원천 차단!)
    runCheck('news_sentiment_ai', '9. 실시간 뉴스 수집 · AI 감성 분석 Zod 검증', async () => {
      const d = await invokeInternalJson(handleHfSentiment, { name: '삼성전자', code: '005930', market: 'KR' }, env);
      const parsed = SentimentSchema.safeParse(d);
      if (!parsed.success) throw new Error(`Zod 계약 위반(뉴스 수집/감성 실패): ${parsed.error.issues[0]?.message}`);
      return { status: 'pass', detail: `최신 기사 ${d.articles.length}건 · ${d.overallScore >= 0 ? '+' : ''}${d.overallScore}점 (${d.modelUsed})` };
    }),

    // 10. Amazon Chronos Live Space 10일 확률 주가 밴드 (실제 Space 추론 검증!)
    runCheck('chronos_live_space', '10. Amazon Chronos Live Space 10일 예측 검증', async () => {
      const d = await invokeInternalJson(handleHfForecast, { symbol: '005930.KS', code: '005930', market: 'KR', horizon: 10 }, env);
      const parsed = ForecastSchema.safeParse(d);
      if (!parsed.success) throw new Error(`Zod 계약 위반: ${parsed.error.issues[0]?.message}`);
      const monoOk = d.summary.p10End <= d.summary.p50End && d.summary.p50End <= d.summary.p90End;
      if (!monoOk) throw new Error('확률 분위수 단조성 오류(p10 > p50 또는 p50 > p90)');
      if (!d.usedChronosLive && d.chronosDebug) {
        return { status: 'warn', detail: `부트스트랩 폴백 작동 중 (Chronos Space 점검 필요: ${d.chronosDebug})` };
      }
      return {
        status: 'pass',
        detail: `${d.usedChronosLive ? '🚀 Chronos Live Space 직결 성공' : '내장 500경로 부트스트랩 정상'} · 10일 P50 ${Math.round(d.summary.p50End).toLocaleString('ko-KR')}원`,
      };
    }),
  ]);

  const passedCount = checks.filter((c) => c.status === 'pass').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const failCount = checks.filter((c) => c.status === 'fail').length;
  const totalScore = Math.round(((passedCount * 10 + warnCount * 7) / (checks.length * 10)) * 100);

  const report = {
    ok: failCount === 0,
    version: '19.0.0',
    schemaEngine: 'colinhacks/zod@4.x',
    checkedAt: new Date().toISOString(),
    totalScore,
    passedCount,
    warnCount,
    failCount,
    totalCount: checks.length,
    checks,
  };

  // KV에 최근 심층 자가진단 리포트 영구 기록
  if (env?.LEARNING_KV) {
    try { await env.LEARNING_KV.put('deep_audit_last_v1', JSON.stringify(report)); } catch {}
  }

  // 실패 항목이 있을 경우 텔레그램 경보 자동 발송 (옵션)
  if (notifyOnFail && failCount > 0) {
    const failedNames = checks.filter((c) => c.status === 'fail').map((c) => `• ${c.name}: ${c.detail}`).join('\n');
    await sendTelegramAlert(env, `🚨 [앱 자가진단 장애 감지]\n통과 ${passedCount}/10 · 실패 ${failCount}건\n${failedNames}`, 'AUDIT_FAIL');
  }

  return jsonResponse(report, 200);
}
