// strategy-lab/src/intraday-arena.mjs — 분봉 단타(5·15분봉 + MTF 3종) Arena 상위모델 설계·레드팀 감사
// - 모델: claude-opus-5-6 + gpt-6.3-astra 교차 질의
// - 예산: 이 작업 전용 상한 $2.50 (budgetScope='run' — ledger.jsonl에서 run_id='intraday-mtf-2026-12-27' 누적만 계산)
// - 키: 환경변수 ARENA_API_KEY (Vault 주입). 값은 절대 출력·기록하지 않는다. 402(크레딧 소진) 즉시 중단.
// - 모든 호출은 strategy-lab/ledger.jsonl 에 기록된다(cost_usd·cumulative_usd·budget_cap_usd·budget_used_usd).
//
// 사용:
//   ARENA_API_KEY=... node src/intraday-arena.mjs --mode design
//   ARENA_API_KEY=... node src/intraday-arena.mjs --mode audit
//   ARENA_API_KEY=... node src/intraday-arena.mjs --mode verify
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callArena, parseJsonLoose, readLedger, CreditsExhaustedError, BudgetExceededError } from './arena.mjs';
import { INTRADAY_STRATEGIES, STRATEGY_IDS } from './signals-intraday.mjs';
import { INTRADAY_GATE } from './backtest-intraday.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const RUN_ID = 'intraday-mtf-2026-12-27';
export const ARENA_MODELS = ['claude-opus-5-6', 'gpt-6.3-astra'];
export const ARENA_BUDGET_USD = 2.5;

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

/** 모델이 제안한 파라미터를 허용 범위로 정규화(임의 코드·과격한 값 차단) */
export const PARAM_BOUNDS = Object.freeze({
  'S5-1': { pullbackLookback: [2, 5, 'int'], touchPct: [0.05, 0.5], volRatio: [1.0, 2.0], stopPct: [0.4, 1.5], targetPct: [1.2, 2.5], tp1Pct: [0, 1.2], trailPct: [0, 1.0], maxHoldBars: [6, 48, 'int'], noEntryFirstBars: [1, 6, 'int'], noEntryLastBars: [3, 12, 'int'], aboveVwap: 'bool' },
  'S5-2': { breakoutLookback: [4, 24, 'int'], retestTolPct: [0.05, 0.4], structureTolPct: [0.1, 0.6], volRatio: [0.8, 2.0], stopPct: [0.4, 1.5], targetPct: [1.2, 2.5], tp1Pct: [0, 1.2], trailPct: [0, 1.0], maxHoldBars: [6, 48, 'int'], noEntryFirstBars: [1, 6, 'int'], noEntryLastBars: [3, 12, 'int'] },
  'S15-1': { squeezePctile: [0.1, 0.4], boxBars: [4, 12, 'int'], minBarInDay: [2, 5, 'int'], morningEnd: ['11:30', '12:00', '13:00'], volRatio: [0.8, 2.0], stopPct: [0.6, 2.0], targetPct: [1.2, 3.0], tp1Pct: [0, 1.5], trailPct: [0, 1.2], maxHoldBars: [4, 16, 'int'], noEntryFirstBars: [1, 2, 'int'], noEntryLastBars: [1, 4, 'int'] },
  'S15-2': { entryWindowBars: [3, 16, 'int'], volRatio: [0, 1.5], stopMode: ['orLow', 'fixed'], stopCapPct: [0.6, 2.0], targetPct: [1.2, 3.0], tp1Pct: [0, 1.5], trailPct: [0, 1.2], maxHoldBars: [4, 20, 'int'], noEntryFirstBars: [1, 2, 'int'], noEntryLastBars: [1, 4, 'int'], requireVwapAbove: 'bool' },
  'MTF-1': { pullbackLookback: [2, 5, 'int'], touchPct: [0.05, 0.5], volRatio: [1.0, 2.0], stopPct: [0.4, 1.5], targetPct: [1.2, 2.5], tp1Pct: [0, 1.2], trailPct: [0, 1.0], maxHoldBars: [6, 48, 'int'], noEntryFirstBars: [1, 6, 'int'], noEntryLastBars: [3, 12, 'int'], requireVwap5: 'bool' },
  'MTF-2': { pullbackLookback: [2, 5, 'int'], touchPct: [0.05, 0.5], volRatio: [1.0, 2.0], stopPct: [0.4, 1.5], targetPct: [1.2, 2.5], tp1Pct: [0.3, 1.0], trailPct: [0.2, 0.8], maxHoldBars: [6, 48, 'int'], noEntryFirstBars: [1, 6, 'int'], noEntryLastBars: [3, 12, 'int'], requireVwap5: 'bool' },
  'MTF-3': { trendMode: ['SMA50_200', 'SMA200', 'SMA20_50'], minRet20Pct: [-10, 10], minBarsIntoDay: [1, 12, 'int'], volRatio: [0.8, 2.0], maxDayGainPct: [1.5, 6.0], stopPct: [0.4, 1.5], targetPct: [1.2, 2.5], tp1Pct: [0, 1.2], trailPct: [0, 1.0], maxHoldBars: [6, 48, 'int'], noEntryFirstBars: [1, 6, 'int'], noEntryLastBars: [3, 12, 'int'], requireVwapAbove: 'bool' },
});

export function normalizeProposedParams(strategyId, proposed) {
  const bounds = PARAM_BOUNDS[strategyId];
  const out = {};
  const issues = [];
  if (!proposed || typeof proposed !== 'object') return { params: {}, issues: ['EMPTY'] };
  for (const [key, rule] of Object.entries(bounds)) {
    if (!(key in proposed)) continue;
    const raw = proposed[key];
    if (rule === 'bool') { out[key] = Boolean(raw); continue; }
    if (Array.isArray(rule)) {
      if (typeof rule[0] === 'string') { if (rule.includes(String(raw))) out[key] = String(raw); else issues.push(`${key}:${raw}→notAllowed`); continue; }
      const num = Number(raw);
      if (!Number.isFinite(num)) { issues.push(`${key}:${raw}→NaN`); continue; }
      let v = Math.min(rule[1], Math.max(rule[0], num));
      if (rule[2] === 'int') v = Math.round(v);
      else v = +v.toFixed(3);
      if (v !== num) issues.push(`${key}:${num}→clamped ${v}`);
      out[key] = v;
    }
  }
  if (out.targetPct !== undefined && out.targetPct < INTRADAY_GATE.minTargetPct) { out.targetPct = INTRADAY_GATE.minTargetPct; issues.push(`targetPct→min ${INTRADAY_GATE.minTargetPct}`); }
  if (out.tp1Pct !== undefined && out.targetPct !== undefined && out.tp1Pct >= out.targetPct) { out.tp1Pct = 0; issues.push('tp1Pct>=targetPct→0'); }
  if (out.tp1Pct === 0) out.trailPct = 0;
  return { params: out, issues };
}

const SYSTEM = '당신은 퀀트 트레이더이자 백테스트 레드팀이다. 분봉 인트라데이 단타 전략의 룩어헤드·생존편향·체결 가정·비용 수학·표본 한계를 냉정하게 검증한다. 반드시 JSON 객체 하나만 출력한다(코드블록 금지).';

function strategySpecText() {
  const lines = [];
  for (const s of INTRADAY_STRATEGIES) {
    lines.push(`### ${s.id} — ${s.name} [${s.timeframe}${s.htf ? ` + HTF ${s.htf}` : ''}${s.exit1m ? ' + 1m 청산' : ''}${s.daily ? ' + 일봉 필터' : ''}]`);
    lines.push(`규칙: ${s.desc}`);
    lines.push(`현재 기본 파라미터: ${JSON.stringify(s.params)}`);
    lines.push(`조정 가능 키/허용범위: ${JSON.stringify(PARAM_BOUNDS[s.id])}`); 
    lines.push('');
  }
  return lines.join('\n');
}

export function buildDesignPrompt() {
  const L = [];
  L.push('아래는 내가 구현한 "분봉(5·15분봉) + 혼합(MTF) 단타" 7종 전략의 규칙 골격과 실측 데이터 사실이다. 너의 임무: (1) 각 전략의 파라미터를 허용 범위 안에서 최종 확정하고, (2) 규칙 골격의 결함(룩어헤드·체결 가정·비용 수학·표본·과최적화)을 레드팀 관점에서 지적하라.');
  L.push('');
  L.push('## 실측 데이터 (2026-12-27 Yahoo Finance 공개 chart API 수집, 인증 불필요)');
  L.push('- 5m·15m: 최근 60거래일 (KR 2026-09-30~12-24, US 2026-10-01~12-24). 1m: 최근 8거래일(12-15~12-24)만 Yahoo 한도 제공 → MTF-2 청산 전용(표본 극소). 일봉: 2년(486거래일) → MTF-3 상승 추세 필터(SMA200 계산).');
  L.push('- KR 8종목: 삼성전자(005930.KS)·SK하이닉스(000660.KS)·NAVER(035420.KS)·현대차(005380.KS)·셀트리온(068270.KS)·한화에어로스페이스(012450.KS)·에코프로비엠(247540.KQ)·알테오젠(196170.KQ).');
  L.push('- US 8종목: SPY·QQQ·NVDA·AAPL·TSLA·AMD·MSFT·AMZN.');
  L.push('- 세션: KR 09:00~15:00 KST (Yahoo KR 분봉 제공 범위 — 15:00~15:30 종가 동시호가 미제공), US 09:30~16:00 ET 정규장(반일장 13:00 마감 2일: 11-27·12-24). KR 일부 날짜는 Yahoo 피드 누락(개장봉 없음 등) → ORB·스퀴즈는 개장봉 있는 날만.');
  L.push('- 3분봉: Yahoo 무료 API 미지원(HTTP 400 "interval=3m is not supported"). → MTF-1은 15m 방향 + 5m 진입으로 구현(3분봉 대체 아님을 리포트에 명시).');
  L.push('- 비용(왕복): KR 0.41% = 수수료 0.015%/측 ×2 + 거래세 0.18%(매도) + 슬리피지 0.10%/측 ×2. US 0.23%. 비용 스트레스 = 슬리피지 2배(KR 0.61%, US 0.43%). 비용은 거래별 왕복 차감(부분익절도 단일 왕복).');
  L.push('- 체결: 신호는 i봉 "종가 확정" 시점의 정보(i 포함 과거만)로 판정 → i+1봉 시가 진입. 같은 봉에서 손절·목표 동시 터치 시 손절 먼저. 갭 시가는 시가 체결. 당일 마지막 봉 종가에서 무조건 강제 청산(Zero-Overnight). 부분익절(tp1Pct>0)은 50% 익절 후 스톱을 본절로 이동, 이후 trailPct% 고점 대비 트레일(직전 봉까지의 고점 기준, 장중 저가 터치 시 체결).');
  L.push('- 진입 금지 시간: 장 시작 후 첫 noEntryFirstBars봉, 마감 전 noEntryLastBars봉. 최대 보유 maxHoldBars봉(도달 시 종가 청산).');
  L.push('- 최소 목표수익률 필터(하드): targetPct ≥ 1.2% (비용 전 목표 기준). 1.2% 미만이면 신호 무시.');
  L.push('- MTF 정렬: 5m 봉 i의 종료시각(ts+300초)에 "이미 종료된" 15m 봉(ts15+900 ≤ ts5+300)만 사용. 일봉 필터는 date < 오늘인 직전 완성 일봉만. 15m 방향 조건 = 15m 종가 > 15m VWAP AND 15m EMA9 > EMA21.');
  L.push('- 평가: 같은 조건 워크포워드(거래일 앞 70% IS / 뒤 30% OOS, OOS를 3폴드로 분할), OOS 거래로 클러스터 부트스트랩 MC 1,000회(진입일 클러스터, 추가 랜덤 슬리피지 U(0,0.20%)), 다중검정 BH-FDR(전략×시장범위 ALL/KR/US = 21개 테스트 가족). 게이트: OOS 거래≥8·전체≥24, OOS 기대R>0, OOS PF≥1.15, MC p≤0.20(하드)/0.05(소프트), IS→OOS 열화≤90%(하드)/75%(소프트), 단일거래 이익기여≤40%, 비용 스트레스 PF>1, OOS 폴드 양(+)≥50%, BH-FDR q≤0.05(소프트), 룩어헤드 0, 당일 외 보유 0, targetPct≥1.2%.');
  L.push('');
  L.push('## 7종 규칙 골격');
  L.push(strategySpecText());
  L.push('## 요구사항 (출력은 짧게 — 토큰 한도에 맞춰 간결하게)');
  L.push('1. 각 전략 파라미터를 허용 범위 안의 "라운드 넘버"로 확정하라(데이터 결과를 보지 못한 사전 고정값; 과최적화 금지). KR·US 공통 단일 세트.');
  L.push('2. 규칙 골격의 결함 중 가장 중요한 것 최대 6개만 severity(blocking|warning)로 지적하고 수정안을 1문장으로. 사소한 것 생략.');
  L.push('3. JSON 하나만 출력(코드블록 금지). 스키마: {"params":{"S5-1":{...}전략별 허용 키만...},"ruleIssues":[{"strategy":"S5-1","severity":"blocking|warning","finding":"...","fix":"..."}],"verdict":"ok|needs_fix","summary":"한 줄"}');
  return L.join('\n');
}

/** 잘린 JSON에서도 "key": {...} 블록만 균형 중괄호로 건져낸다(토큰 한도 대비). */
export function salvageJsonBlock(text, key) {
  const s = String(text || '');
  const k = s.indexOf(`"${key}"`);
  if (k < 0) return null;
  const colon = s.indexOf(':', k);
  if (colon < 0) return null;
  let start = -1;
  for (let i = colon + 1; i < s.length; i++) { if (s[i] === '{' || s[i] === '[') { start = i; break; } if (s[i] !== ' ' && s[i] !== '\n' && s[i] !== '\r' && s[i] !== '\t') break; }
  if (start < 0) return null;
  const open = s[start], close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

/** 잘린 응답 보수(파싱 실패 시): params/ruleIssues/verdict/summary 개별 추출 */
export function salvageDesign(text) {
  const params = salvageJsonBlock(text, 'params');
  const ruleIssues = salvageJsonBlock(text, 'ruleIssues');
  const v = String(text || '').match(/"verdict"\s*:\s*"(ok|needs_fix)"/);
  const sum = String(text || '').match(/"summary"\s*:\s*"([^"]*)"/);
  if (!params && !ruleIssues) return null;
  return { params: params || {}, ruleIssues: ruleIssues || [], verdict: v ? v[1] : null, summary: sum ? sum[1] : null, partial: true };
}

function slimMetrics(m) {
  if (!m) return null;
  return { trades: m.trades, winRatePct: m.winRatePct, profitFactor: m.profitFactor, expectancyR: m.expectancyR, expectancyPct: m.expectancyPct, mddPct: m.mddPct, avgWinPct: m.avgWinPct, avgLossPct: m.avgLossPct, payoffRatio: m.payoffRatio, totalReturnPct: m.totalReturnPct, profitConcentrationPct: m.profitConcentrationPct, maxSymbolSharePct: m.maxSymbolSharePct, avgHoldDays: m.avgHoldDays };
}

export function buildAuditPrompt(results) {
  const L = [];
  L.push('아래는 "분봉(5·15분봉) + 혼합(MTF) 단타" 7종 전략의 실측 결과다(워크포워드 70/30, OOS 3폴드, 클러스터 MC 1,000회, BH-FDR 18검정). 너는 독립 레드팀 감사자다.');
  L.push('심사: (1) 룩어헤드·상위시간봉 정렬 오류, (2) 체결 가정(다음 봉 시가·손절/목표 동시 터치), (3) 비용 수학(KR 0.41%·US 0.23% 왕복, 2배 스트레스), (4) 최소 목표수익률 ≥1.2%와 손익분기 승률, (5) 표본·다중검정·과최적화·생존편향, (6) 판정(QUARANTINE)이 데이터로 정당한지.');
  L.push('출력은 짧게, JSON 하나만(코드블록 금지): {"verdict":"ok|needs_fix","blocking":[{"area":"method|data|gate|params|execution","finding":"1문장","fix":"1문장"}],"warnings":["1문장",...],"summary":"한 줄","recommendedAction":"apply|hold|reject"}. blocking 최대 5개.');
  L.push('');
  L.push('## 엔진 불변식');
  L.push('- 신호는 i봉 종가까지의 지표만(EMA·BB·ATR·VWAP=당일 누적·avgVol20=직전 20봉·bbWidthPctile=직전 120봉 백분위). 체결 i+1봉 시가(entryIdx=signalIdx+1 검증 0건 위반).');
  L.push('- 15m 정렬: ts15+900 ≤ ts5+300 인 최신 15m 봉만(당일). 일봉 필터: 직전 완성 일봉(date<오늘)의 SMA50·SMA200.');
  L.push('- 청산: 시가 갭 → 장중 저가≤스톱(손절 먼저) → 고가≥목표 → tp1 50% 후 진입가+비용 스톱 → 직전 봉까지 고점 기준 트레일 → 최대보유(다음 봉 시가) → 당일 마지막 봉 종가 강제청산(Zero-Overnight; 시가 체결 강건성 별도).');
  L.push('- 피드 결측: 다음 봉 간격≠한 주기면 진입 취소, 보유 중 결측 거래는 제외. 같은 봉 손절·목표 동시 터치 실측 0건(S5-1 768거래).');
  L.push('- 비용: net = gross − 왕복비용. retR = net/stopPct. 스트레스=슬리피지 2배 재실행. MC p = 클러스터 부트스트랩 P(기대≤0)(+슬리피지 U(0,0.20%)). BH-FDR p = 귀무가설 중심화 클러스터 부트스트랩 p(진입일).');
  L.push('- 게이트 하드: 룩어헤드 0·당일 외 보유 0·targetPct≥1.2·OOS 거래≥30&진입일≥10·OOS 기대R>0·OOS PF≥1.15·MC p≤0.20·열화≤90%·수익집중도≤40%·스트레스 PF>1·양(+)폴드≥50%·FDR q≤0.05. 소프트: MC p≤0.05·열화≤75%. MTF-2는 참고 전용(FDR 가족 제외).');
  L.push('');
  L.push('## 실측 결과 (전부 QUARANTINE 21/21: ADOPT 0·HOLD 0)');
  const rows = results.tests.map((t) => ({
    id: t.testId, kind: t.kind, f: `${t.timeframe}${t.exit1m ? '+1m' : ''}${t.daily ? '+1d' : ''}`,
    days: `${t.calendar.isDays}/${t.calendar.oosDays}`,
    IS: `${t.is.trades}건 wr${t.is.winRatePct}% expR${t.is.expectancyR}`,
    OOS: `${t.oos.trades}건 wr${t.oos.winRatePct}% PF${t.oos.profitFactor} expR${t.oos.expectancyR} exp%${t.oos.expectancyPct} MDD${t.oos.mddPct}%`,
    sOOS: `PF${t.stressOos.profitFactor}`, mc: `${t.mc.pValue}/${t.pNullCluster.p}`, q: t.fdrQ,
    folds: t.folds.map((f) => `${f.trades}:${f.expectancyR}`).join(','),
    rand: t.randomBaseline?.percentileOfStrategy, eod: t.robustness?.eodExitOpenOos?.expectancyPct,
    cost: t.extras.oos.costShareOfGrossAbsPct, tday: t.extras.oos.avgTradesPerDay, gapEx: t.tradeCounts.gapExcludedAll,
    blk: t.gate.blockers.map((b) => b.code).join(','),
    be: t.breakevenWinRatePct, margin: t.winRateMarginPct,
  }));
  L.push(JSON.stringify(rows));
  L.push('');
  L.push('## 인정하는 한계: 60거래일(분봉)·8거래일(1분봉) 단일 국면 표본 — 승률을 부풀리지 않았고 미달 전략은 QUARANTINE. 유니버스는 현재 거래대금 상위 16종목(선정편향 가능).');
  return L.join('\n');
}

/** 잘린 감사/검증 응답 보수 */
export function salvageVerdict(text) {
  const s = String(text || '');
  const blocking = salvageJsonBlock(s, 'blocking') || [];
  const warnings = salvageJsonBlock(s, 'warnings') || [];
  const v = s.match(/"verdict"\s*:\s*"(ok|needs_fix)"/);
  const sum = s.match(/"summary"\s*:\s*"([^"]*)"/);
  const act = s.match(/"recommendedAction"\s*:\s*"([^"]*)"/);
  if (!v && !blocking.length) return null;
  return { verdict: v ? v[1] : null, blocking, warnings, summary: sum ? sum[1] : null, recommendedAction: act ? act[1] : null, partial: true };
}

async function callBoth({ prompt, tag, maxTokens, maxTokensByModel = {}, ledgerPath, budgetUsd, runId }) {
  const calls = [], responses = [];
  let stopped = null;
  for (const model of ARENA_MODELS) {
    try {
      const res = await callArena({ model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }], maxTokens: maxTokensByModel[model] || maxTokens, tag, runId, ledgerPath, budgetUsd, budgetScope: 'run' });
      let parsed = null, parseError = null, salvaged = false;
      try { parsed = parseJsonLoose(res.content); } catch (e) {
        parseError = String(e.message || e).slice(0, 200);
        if (tag.includes('design')) { const s = salvageDesign(res.content); if (s) { parsed = s; salvaged = true; } }
        if (!parsed && (tag.includes('audit') || tag.includes('verify'))) { const s = salvageVerdict(res.content); if (s) { parsed = s; salvaged = true; } }
      }
      calls.push({ model, tag, costUsd: res.cost, finishReason: res.finishReason, at: new Date().toISOString(), contentChars: (res.content || '').length, parseError, salvaged });
      responses.push({ model, parsed, parseError, content: res.content, cost: res.cost, finishReason: res.finishReason });
    } catch (e) {
      const kind = e instanceof CreditsExhaustedError ? 'CREDITS_EXHAUSTED' : e instanceof BudgetExceededError ? 'BUDGET_EXCEEDED' : 'ERROR';
      calls.push({ model, tag, costUsd: 0, error: String(e.message || e).slice(0, 200), errorKind: kind, at: new Date().toISOString() });
      responses.push({ model, error: String(e.message || e).slice(0, 200), errorKind: kind });
      if (kind === 'CREDITS_EXHAUSTED' || kind === 'BUDGET_EXCEEDED') { stopped = kind; break; }
    }
  }
  return { calls, responses, stopped };
}

async function runDesign(args) {
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const budgetUsd = Number(args['arena-budget'] || ARENA_BUDGET_USD);
  const outDir = path.join(LAB_ROOT, 'out', 'arena-intraday');
  await mkdir(outDir, { recursive: true });
  const prompt = buildDesignPrompt();
  const { calls, responses, stopped } = await callBoth({ prompt, tag: 'intraday-mtf-design', maxTokens: 3000, maxTokensByModel: { 'claude-opus-5-6': 5200, 'gpt-6.3-astra': 3000 }, ledgerPath, budgetUsd, runId: RUN_ID });
  // 파라미터 합의: 두 모델 제안을 각각 정규화해 저장. 엔진 반영은 run-intraday-mtf.mjs --params (사람이 고른 최종안).
  const proposals = {};
  const normalized = {};
  for (const r of responses) {
    if (!r.parsed) continue;
    proposals[r.model] = r.parsed.params || {};
    const norm = {};
    for (const id of STRATEGY_IDS) norm[id] = normalizeProposedParams(id, proposals[r.model][id]);
    normalized[r.model] = norm;
  }
  const doc = { generatedAt: new Date().toISOString(), mode: 'design', models: ARENA_MODELS, runId: RUN_ID, promptChars: prompt.length, arenaCalls: calls, stopped, responses: responses.map((r) => ({ model: r.model, parsed: r.parsed, parseError: r.parseError, raw: r.content })), normalized };
  const outPath = path.join(outDir, 'design.json');
  await writeFile(outPath, JSON.stringify(doc, null, 1));
  console.log(JSON.stringify({ outPath, calls, stopped, models: responses.map((r) => ({ model: r.model, ok: !!r.parsed, verdict: r.parsed?.verdict, issues: r.parsed?.ruleIssues?.length ?? null })) }, null, 1));
}

async function runAudit(args) {
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const budgetUsd = Number(args['arena-budget'] || ARENA_BUDGET_USD);
  const resultsPath = args.results || path.join(LAB_ROOT, 'out', 'intraday-mtf-results.json');
  const results = JSON.parse(await readFile(resultsPath, 'utf8'));
  const outDir = path.join(LAB_ROOT, 'out', 'arena-intraday');
  await mkdir(outDir, { recursive: true });
  const prompt = buildAuditPrompt(results);
  const { calls, responses, stopped } = await callBoth({ prompt, tag: `intraday-mtf-audit${args.round ? `-r${args.round}` : ''}`, maxTokens: 2400, maxTokensByModel: { 'claude-opus-5-6': 5200, 'gpt-6.3-astra': 2600 }, ledgerPath, budgetUsd, runId: RUN_ID });
  const doc = { generatedAt: new Date().toISOString(), mode: 'audit', round: Number(args.round || 1), models: ARENA_MODELS, runId: RUN_ID, promptChars: prompt.length, arenaCalls: calls, stopped, verdicts: responses.map((r) => ({ model: r.model, parsed: r.parsed, parseError: r.parseError, raw: r.content })) };
  const outPath = path.join(outDir, `audit${args.round ? `-r${args.round}` : '-r1'}.json`);
  await writeFile(outPath, JSON.stringify(doc, null, 1));
  console.log(JSON.stringify({ outPath, calls, stopped, verdicts: responses.map((r) => ({ model: r.model, ok: !!r.parsed, verdict: r.parsed?.verdict, blocking: r.parsed?.blocking?.length ?? null })) }, null, 1));
}

async function runVerify(args) {
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const budgetUsd = Number(args['arena-budget'] || ARENA_BUDGET_USD);
  const auditPath = args.audit || path.join(LAB_ROOT, 'out', 'arena-intraday', 'audit-r1.json');
  const resultsPath = args.results || path.join(LAB_ROOT, 'out', 'intraday-mtf-results.json');
  const audit = JSON.parse(await readFile(auditPath, 'utf8'));
  const results = JSON.parse(await readFile(resultsPath, 'utf8'));
  const outDir = path.join(LAB_ROOT, 'out', 'arena-intraday');
  await mkdir(outDir, { recursive: true });
  const L = [];
  L.push('너는 독립 레드팀 감사자다. 아래는 1차 감사(blocking 지적)와 그에 대한 조치 결과다. blocking이 모두 해소됐으면 verdict "ok", 미해소·신규 차단 사유가 있으면 "needs_fix".');
  L.push('출력 JSON 하나만: {"verdict":"ok|needs_fix","resolved":[{"finding":"...","status":"resolved|unresolved","note":"..."}],"blocking":[{"area":"...","finding":"...","fix":"..."}],"warnings":["..."],"summary":"한 줄","recommendedAction":"apply|hold|reject"}');
  L.push('');
  L.push('## 1차 감사 지적');
  L.push(JSON.stringify(audit.verdicts.map((v) => ({ model: v.model, verdict: v.parsed?.verdict, blocking: v.parsed?.blocking || [], warnings: v.parsed?.warnings || [] }))));
  L.push('');
  L.push('## 조치 내역');
  L.push(String(args.fixes || '(커밋된 수정 내역·재실행 결과 요약을 인자로 전달)'));
  L.push('');
  L.push('## 재실행 결과 요약(수정 후)');
  L.push(JSON.stringify(results.tests.map((t) => ({
    id: t.testId, kind: t.kind, IS: { n: t.is.trades, wr: t.is.winRatePct, expR: t.is.expectancyR },
    OOS: { n: t.oos.trades, wr: t.oos.winRatePct, pf: t.oos.profitFactor, expR: t.oos.expectancyR, expPct: t.oos.expectancyPct, mdd: t.oos.mddPct, avgWin: t.oos.avgWinPct, avgLoss: t.oos.avgLossPct, topShare: t.oos.profitConcentrationPct },
    stressSlip2xPF: t.stressOos.profitFactor, stressTotalCost2xPF: t.stress2xOos?.profitFactor, mcP: t.mc.pValue, pNull: t.pNullCluster?.p, fdrQ: t.fdrQ,
    folds: t.folds.map((f) => `${f.trades}:${f.expectancyR}`).join(','), gapForced: t.tradeCounts.gapForcedAll, randPct: t.randomBaseline?.percentileOfStrategy,
    eodOpenExpPct: t.robustness?.eodExitOpenOos?.expectancyPct, be: t.breakevenWinRatePct, margin: t.winRateMarginPct,
    verdict: t.gate.verdict, blockers: t.gate.blockers.map((b) => `${b.soft ? 'SOFT' : 'HARD'}:${b.code}`),
  }))));
  const { calls, responses, stopped } = await callBoth({ prompt: L.join('\n'), tag: 'intraday-mtf-verify', maxTokens: 2000, maxTokensByModel: { 'claude-opus-5-6': 4200, 'gpt-6.3-astra': 2400 }, ledgerPath, budgetUsd, runId: RUN_ID });
  const doc = { generatedAt: new Date().toISOString(), mode: 'verify', models: ARENA_MODELS, runId: RUN_ID, arenaCalls: calls, stopped, verdicts: responses.map((r) => ({ model: r.model, parsed: r.parsed, parseError: r.parseError, raw: r.content })) };
  const outPath = path.join(outDir, 'verify.json');
  await writeFile(outPath, JSON.stringify(doc, null, 1));
  console.log(JSON.stringify({ outPath, calls, stopped, verdicts: responses.map((r) => ({ model: r.model, verdict: r.parsed?.verdict })) }, null, 1));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'design');
  if (mode === 'design') await runDesign(args);
  else if (mode === 'audit') await runAudit(args);
  else if (mode === 'verify') await runVerify(args);
  else if (mode === 'budget') {
    const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
    const l = await readLedger(ledgerPath);
    const mine = l.calls.filter((e) => e.run_id === RUN_ID);
    console.log(JSON.stringify({ ledgerPath, totalCalls: l.count, totalCostUsd: l.totalCostUsd, runCalls: mine.length, runCostUsd: +mine.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6), capUsd: ARENA_BUDGET_USD, remainingUsd: +(ARENA_BUDGET_USD - mine.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0)).toFixed(6) }, null, 1));
  } else throw new Error(`unknown mode ${mode}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
