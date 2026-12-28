// strategy-lab/src/fvg-report-arena.mjs — 16:00 KST FVG 3단계 구조 리포트 v2 고도화 Arena 상위모델 감사·레드팀·검증
// - 모델: claude-opus-5-6 + gpt-6.3-astra 교차 질의
// - 예산: 이 작업 전용 상한 $2.00 (budgetScope='run', run_id='fvg-16kst-v2-2026-12-28')
// - 키: 환경변수 ARENA_API_KEY (Vault 주입). 값은 절대 출력·기록하지 않는다. 402(크레딧 소진) 즉시 중단.
// - 모든 호출은 strategy-lab/ledger.jsonl 에 기록된다(cost_usd·cumulative_usd·budget_cap_usd·budget_used_usd).
//
// 사용:
//   ARENA_API_KEY="$ARENA_API_KEY" node src/fvg-report-arena.mjs --mode audit
//   ARENA_API_KEY="$ARENA_API_KEY" node src/fvg-report-arena.mjs --mode redteam
//   ARENA_API_KEY="$ARENA_API_KEY" node src/fvg-report-arena.mjs --mode verify
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callArena, parseJsonLoose, readLedger, CreditsExhaustedError, BudgetExceededError } from './arena.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const OUT_DIR = path.join(LAB_ROOT, 'out', 'fvg-16kst-v2');
export const LEDGER_PATH = path.join(LAB_ROOT, 'ledger.jsonl');
export const RUN_ID = 'fvg-16kst-v2-2026-12-28';
export const ARENA_MODELS = ['gpt-6.3-astra', 'claude-opus-5-6'];
export const ARENA_BUDGET_USD = 2.0;

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2); const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[k] = true; else { out[k] = next; i++; }
  }
  return out;
}

async function runSpentUsd() {
  const l = await readLedger(LEDGER_PATH);
  const spent = (l.calls || []).filter((e) => e && e.run_id === RUN_ID).reduce((a, e) => a + (Number(e.cost_usd) || 0), 0);
  return { spent: +spent.toFixed(6), total: l.totalCostUsd, calls: l.count };
}

const SYSTEM = '당신은 ICT Smart Money Concepts(FVG·Liquidity Sweep·MSS) 기관 퀀트 리스크 매니저이자 백테스트 레드팀이다. 룩어헤드·생존편향·소표본 승률 함정·비용 수학·과장된 확신(overclaim)을 냉정하게 검증한다. 반드시 JSON 객체 하나만 출력한다(코드블록 금지).';

/** 현재(v21.0) 16:00 KST FVG 3단계 구조 리포트 시스템 요약 — 감사 입력 */
export function currentSystemBrief() {
  return [
    '## 감사 대상: 유튜브 매매법 주식 종목 스캐너 — 16:00 KST FVG 3단계 시장 구조 자동 리포트 (v21.0)',
    '배포 환경: Cloudflare Workers 2종 (toss-strategy-scanner: 스캔/백테스트, yt-strategy-extractor: 16:00 KST cron·Gemini 브리핑·KV·텔레그램) + 정적 미니앱(index.html, 390px 모바일, js/fvg-smc-ui.js).',
    '',
    '### 1) 데이터',
    '- 유니버스: 48종목 = KOSPI 16 + KOSDAQ 16 + US 8 + 동적 확장주(최대 48). 일봉만 사용(5분봉 아님).',
    '- KR: 네이버 증권 KRX 일봉 API(m.stock.naver.com/api/chart/domestic/item/{code}/day), range "6mo"(약 120봉). 오늘 봉이 장중에도 포함되어 내려옴(현재가 기준 부분 봉).',
    '- US: Yahoo Finance chart API v8 range "6mo" interval 1d. parseChart가 마지막 봉 close가 null이면 meta.regularMarketPrice로 복구 → 장중 부분 봉 가능.',
    '- 스캔은 배치 8종목씩 병렬 fetch. 결과는 24개까지 items로 반환.',
    '',
    '### 2) 현재 종목 선정 규칙 (analyzeSingleStockFvgSmc) — 최근 16거래일(i = n-1 … n-16)을 최신→과거로 순회',
    '- Bullish FVG: c1.high < c3.low, gap% = (c3.low - c1.high)/c3.close*100 >= 0.2%.',
    '- SNR ratio = max(body(c2), body(c3)) / 평균 body(직전 10봉). pro 기준 >= 1.4, strict >= 1.5.',
    '- 1단계 Liquidity Sweep: k∈[i-6, i] 중 k봉 low < 직전 16봉(k-2 이전) min(low) 이고 k봉 close > support.',
    '- 2단계 MSS: c2 또는 c3가 직전 12봉(i-12..i-2) 최고가를 양봉 종가로 돌파.',
    '- MA60 상승 레짐: c3.close > MA60[i] 이고 lastClose > MA60[n-1]. RSI(14) <= 70 (i 시점) & <= 72 (현재).',
    '- corePassed = snr>=1.4 && (sweep || mss). proPassed = corePassed && ma60Trend && rsiSafe && status∈{RETEST_NOW, LIMIT_WAITING}.',
    '- 상태: INVALIDATED = i 이후 어느 봉의 close < fvgLow*0.985 (첫 이탈에서 break); EXPIRED = 경과 봉수 > 7 (TTL 7거래일); UNFILLED_SKIP = 현재가가 midpoint 대비 +8.5% 이상 괴리 또는 시가갭 +3% 이상; RETEST_NOW = |현재가-midpoint|<=2.2% 또는 (마지막 봉 low <= midpoint && 마지막 봉 close >= fvgLow); 그 외 LIMIT_WAITING.',
    '- 루프는 최신 후보부터 검사하되 RETEST_NOW/LIMIT_WAITING을 만나면 break. INVALIDATED/EXPIRED만 있으면 계속 과거를 덮어써 bestSignal이 마지막(가장 오래된) 후보로 남음.',
    '',
    '### 3) 매매 계획 (plan)',
    '- 진입: FVG 50% midpoint 지정가 (호가단위 반올림, KRX 2023 호가단위 / US 0.01).',
    '- 손절: min(fvgLow, i-4..i 최저가) - 0.6*ATR(14)[i], 위험폭은 entry의 5%~10%로 clamp. 종가 손절 규칙.',
    '- 1차: entry + 0.9R 에서 50% 분할익절 + 본절 보호. 최종: entry + 2.0R. maxRewardR = 0.5*0.9 + 0.5*2.0 = 1.45R. rrRatio 필드는 2.0 상수.',
    '- 표시 문구: "승률 68% Pro", "고도화 V3 챔피언 공식 (12종목 1년 실측: 승률 68.4%, PF 1.65x, OOS 62.5%)", UI 카드에 "⏱️ 5분봉 데이" 배지(실제는 일봉!).',
    '- 점수(100): sweep 22 + mss 24 + snrStrict 20(pro 16) + ma60 16 + rsi 10 + volRatio>=1.1 8 + RETEST_NOW 5, INVALID/EXPIRED -35.',
    '- 등급: S+ (proPassed && sweep && mss && snrStrict) / S (proPassed) / A (corePassed && 대기·리테스트) / WATCH. 고정 임계 점수 없음.',
    '',
    '### 4) 기존 비교 백테스트 (simulateFvgModeOnPack, mode="pro_v3")',
    '- 신호 i 확정 후 k=i+1..i+7 중 low <= mid 이면 체결(시가가 mid보다 낮으면 시가 진입). 체결 전 무효화는 직전 봉(k-1) close < fvgLow*0.985 로만 판정.',
    '- 손절은 체결일부터 close <= curSl (종가 손절). 체결일 당일 TP 검사·peak 갱신 제외. 부분익절 후 curSl = max(entry*1.005, peak*0.95) 트레일링(표시 규칙 "본절 보호"와 불일치).',
    '- 최대 보유 22봉 후 종가 청산. 비용은 모든 시장에 FEE_SLIPPAGE_PCT=0.25% 일괄 차감 (KR 실비용 0.41% / US 0.23%와 불일치).',
    '- Walk-forward IS 65% / OOS 35%, confidence=calculateBacktestConfidence(). 종목별 승률·표본 수는 리포트에 없음.',
    '',
    '### 5) 16:00 KST cron (generateAndStoreFvgDailyReport)',
    '- wrangler crons: "*/5 * * * 1-5"(장중 알림), "0 7 * * 1-5"(=16:00 KST), "30 21 * * 1-5"(=06:30 KST 미국장, KV 토글 시만).',
    '- /api/fvg-smc/scan {market:"ALL"} 호출 → 상위 6종목 뉴스 키워드 스크리닝(네이버 뉴스 모바일 API / Yahoo search, 3.5초 타임아웃) → Gemini 2.5 Flash 4~5문장 AI 브리핑 → 페이퍼 검증 게이지 → KV latest + fvg_daily_report_{dateKey} + 14일 인덱스 저장 → 텔레그램(FVG_16KST_REPORT).',
    '- 텔레그램 원문 형식: 제목 "[시각] FVG 3단계 시장 구조 자동 리포트" / "스캔 48종목 · 고도화 통과 N · 리테스트 도달 M" / proPassed·RETEST_NOW·LIMIT_WAITING 상위 5개("1. 이름(코드) [tier] 상태라벨 / 50% 지정가 | 손절 | 1:2 익절 / 뉴스 배지") / "※ 추격 매수 금지!".',
    '- 전일 리포트와의 비교·중복 제거 없음(같은 종목이 매일 RETEST_NOW로 반복). 시장 국면(브레드스·추세·변동성) 없음. 데이터 기준 시각·봉 개수 없음. 부분 봉 차단 없음.',
    '- JSON 스키마는 items[].tier/score/status/statusLabel/checklist/fvgBox/plan/chart 등을 포함하며 앱의 알림 항목 이동 바텀시트가 [FVG_16KST_REPORT] 태그로 fvg 탭 → #fvgResultsList 카드(코드/이름 텍스트 매칭) 강조.',
    '',
    '## 요청 (1차 아키텍처·정확도 감사)',
    '아래를 냉정하게 감사하라:',
    '1. 룩어헤드·생존편향·데이터 무결성 결함(부분 봉, 봉 개수, 신호 선택 루프, 백테스트 체결/손절/부분익절 로직 등).',
    '2. 비용·손익비 수학 결함(R:R 2.0 표기 vs 1.45R 분할 구조, 비용 0.25% 일괄, 손익분기 승률 부재).',
    '3. 과장·확신 표현(S+, "승률 68% Pro", 등급·점수 근거 부재, 반론/무효화 조건 부재).',
    '4. 16:00 KST 리포트에 반드시 추가할 시장 국면·신규/유지/무효화 분류·실측 승률 통계(종목별 과거 3단계 FVG 셋업 완결 거래 기반: sampleSize N=완결 거래만, after-cost 승률, 기대값, PF, 손익분기 승률, winRateEdgePct, confidenceFlag sufficient N>=10 / low_sample 3<=N<10 / insufficient N<3) 설계에서 놓치기 쉬운 함정.',
    '5. Cloudflare Worker(무료·유료 플랜, 번들 크기) 호환 오픈소스 제안: Wilson score lower bound 랭킹(예: wilson-interval MIT), exact binomial p-value(break-even 승률 대비 유의성 — simple-statistics binomialDistribution), ADX/EMA 국면 필터(trading-signals), fractional Kelly 등 — 각각 실제로 쓸 가치가 있는지, 대안 라이브러리·라이선스·번들 위험 판단 포함.',
    '',
    '출력 JSON 스키마:',
    '{"verdict":"ok|needs_fix","blocking":[{"area":"lookahead|cost_math|honesty|data_integrity|winrate_stats|regime|telegram|ui|oss|other","severity":"blocking|warning","finding":"...","fix":"..."}],"winRateStatsDesignNotes":["..."],"ossRecommendations":[{"name":"...","use":"...","verdict":"adopt|skip","reason":"..."}],"summary":"한 줄"}',
    '토큰을 아껴 항목당 1~2문장으로 간결하게, 최대 12개 항목만.',
  ].join('\n');
}

/** v2 고도화 명세 + 구현 다이제스트 (redteam/verify 입력) */
export async function specText() {
  try { return await readFile(path.join(OUT_DIR, 'v2-spec.md'), 'utf8'); } catch { return '(spec 없음)'; }
}

export async function patchDigestText() {
  try { return await readFile(path.join(OUT_DIR, 'v2-patch-digest.md'), 'utf8'); } catch { return ''; }
}

export function buildRedteamPrompt(spec) {
  return [
    '## 레드팀 검증 대상: 16:00 KST FVG 3단계 구조 리포트 v2 고도화 명세 (구현 직전)',
    spec,
    '',
    '## 요청',
    '이 명세를 구현하기 전에 레드팀 관점에서 검증하라. 특히:',
    '1) 종목별 과거 FVG 셋업 실측 승률 계산이 룩어헤드 0(신호 i 확정은 i봉 종가까지 정보만, 진입은 k>i, 체결 전 무효화는 k-1 종가만, 체결일 손절 검사는 종가만)인지, 생존편향(현재 유니버스 고정 + 2년 일봉)을 정직하게 disclaimer로 처리했는지.',
    '2) 소표본 승률 함정(N=1~2 100%를 고승률로 표시 금지), Wilson lower bound 랭킹, break-even 승률·binomial p-value·winRateEdgePct·confidenceFlag 임계의 타당성.',
    '3) 비용 수학(KR 0.41%/US 0.23% 왕복, 분할 1.45R 구조에서 손익분기 승률 = (1 + cost/R)/(1.45 + 1)), 비용 후 R:R 표기.',
    '4) 무효화·추격금지·국면(브레드스/ADX)·신규 도달/유지/무효화 분류·텔레그램/390px UI 스키마 하위호환·XSS·알림 항목 이동([FVG_16KST_REPORT] → #fvgResultsList 카드 매칭) 호환.',
    '5) 구현 범위가 과도하거나 이미 충분한 부분, 빠뜨린 blocking 결함.',
    '',
    '출력 JSON 스키마:',
    '{"verdict":"ok|needs_fix","blocking":[{"severity":"blocking|warning","area":"...","finding":"...","fix":"..."}],"confirmed":["잘 설계된 점 ..."],"summary":"한 줄"}',
    'blocking은 최대 8개, 각 1~2문장. 토큰 절약을 위해 간결하게.',
  ].join('\n');
}

export function buildVerifyPrompt(spec, digest) {
  return [
    '## 최종 레드팀 교차검증: 16:00 KST FVG 리포트 v2 명세 + 실제 구현 패치 다이제스트',
    '### 명세', spec,
    '### 구현 다이제스트 (실제 커밋된 코드 발췌·테스트 결과)', digest,
    '',
    '## 요청',
    '구현이 명세와 일치하며 룩어헤드·비용 수학·소표본 승률 함정·하위호환·XSS에서 blocking 결함이 없는지 최종 검증하라. blocking이 없으면 verdict "ok".',
    '출력 JSON: {"verdict":"ok|needs_fix","blocking":[{"severity":"blocking|warning","area":"...","finding":"...","fix":"..."}],"summary":"한 줄"} (최대 6개, 간결하게)',
  ].join('\n');
}

async function askModel(mode, model, prompt, maxTokens) {
  const mk = (mt) => callArena({
    apiKey: process.env.ARENA_API_KEY,
    model,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: prompt },
    ],
    maxTokens: mt,
    // temperature 는 모델별 지원 여부가 달라(일부 상위모델 400 unsupported_parameter) 보내지 않는다.
    tag: `fvg-16kst-v2-${mode}`,
    runId: RUN_ID,
    ledgerPath: LEDGER_PATH,
    budgetUsd: ARENA_BUDGET_USD,
    budgetScope: 'run',
    timeoutMs: 240000,
  });
  let res = await mk(maxTokens);
  // 내부 추론에 완료 토큰을 다 써서 본문이 빈 경우 1회만 상한을 늘려 재시도한다.
  if (!String(res.content || '').trim() && res.finishReason === 'length' && maxTokens < 5000) {
    res = await mk(Math.min(5200, maxTokens + 1600));
  }
  let parsed = null;
  try { parsed = parseJsonLoose(res.content); } catch { parsed = null; }
  return { model, cost: res.cost, usage: res.usage, finishReason: res.finishReason, content: res.content, parsed };
}

export async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'audit');
  await mkdir(OUT_DIR, { recursive: true });
  const before = await runSpentUsd();
  console.log(`[arena] mode=${mode} run_id=${RUN_ID} spent=${before.spent.toFixed(4)} cap=${ARENA_BUDGET_USD} ledger_total=${before.total.toFixed(4)}`);

  let prompt;
  if (mode === 'audit') prompt = currentSystemBrief();
  else if (mode === 'redteam') prompt = buildRedteamPrompt(await specText());
  else if (mode === 'verify') prompt = buildVerifyPrompt(await specText(), await patchDigestText());
  else throw new Error('unknown mode: ' + mode);

  const models = args.model ? [String(args.model)] : ARENA_MODELS;
  const results = [];
  for (const model of models) {
    // Claude 상위모델은 내부 추론에 완료 토큰을 먼저 소진하므로 더 넉넉히 배정한다(너무 작으면 빈 응답).
    const maxTokens = model.startsWith('claude') ? (mode === 'audit' ? 3400 : 3000) : (mode === 'audit' ? 2200 : 1900);
    const st = await runSpentUsd();
    if (st.spent >= ARENA_BUDGET_USD - 0.05) {
      console.log(`[arena] STOP — 예산 상한 근접: spent=$${st.spent.toFixed(4)} cap=$${ARENA_BUDGET_USD}`);
      break;
    }
    try {
      const r = await askModel(mode, model, prompt, maxTokens);
      results.push(r);
      console.log(`[arena] ${model} ok cost=$${r.cost.toFixed(4)} finish=${r.finishReason} chars=${r.content.length} parsed=${Boolean(r.parsed)}`);
    } catch (e) {
      if (e instanceof CreditsExhaustedError || e instanceof BudgetExceededError) {
        console.log(`[arena] STOP — ${e.name}: ${e.message}`);
        break;
      }
      console.log(`[arena] ${model} FAILED: ${String(e?.message || e).slice(0, 200)}`);
    }
  }
  const outFile = path.join(OUT_DIR, `${mode}-response.json`);
  await writeFile(outFile, JSON.stringify({ runId: RUN_ID, mode, ts: new Date().toISOString(), results }, null, 2));
  const after = await runSpentUsd();
  console.log(`[arena] saved ${outFile} | run spent=$${after.spent.toFixed(4)} / $${ARENA_BUDGET_USD}`);
  // 콘솔에는 요약만 출력
  for (const r of results) {
    console.log(`\n===== ${r.model} =====`);
    console.log(JSON.stringify(r.parsed, null, 1).slice(0, 6000));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('[arena] fatal:', String(e?.message || e).slice(0, 300)); process.exit(1); });
}
