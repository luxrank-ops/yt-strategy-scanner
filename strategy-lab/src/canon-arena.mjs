// strategy-lab/src/canon-arena.mjs — 정통 퀀트 원형 12개 Arena 상위모델 레드팀·설계 검토
// - 키: 환경변수 ARENA_API_KEY (Vault 주입, 값 절대 출력·기록 금지)
// - 이번 작업(Arena 예산 상한 $3.00)은 "이 작업 시작 이후 지출" 기준 — ledger.jsonl 에는 누적액이 이어지므로
//   out/arena/quant-canon-budget.json 에 시작 시점 누적액(startLedgerTotalUsd)을 고정하고 budgetUsd = 시작누적 + 3.00 으로 호출한다.
// - 모든 호출은 ledger.jsonl 에 run_id='quant-canon-2026-12-27' 로 기록. 402(크레딧 소진)·상한 도달 시 즉시 중단.
// - 모드:
//     round1 : 12개 정의·프록시·엔진 규약 감사(룩어헤드·생존편향·일봉 체결 가정·원형 충실도) — 2호출(모델당 1)
//     round2 : 실측 결과를 보고 Top 10 대비 실제 우위가 있는지 냉정 판정 — 2호출
// 사용:
//   ARENA_API_KEY="$ARENA_API_KEY" node src/canon-arena.mjs --mode round1
//   ARENA_API_KEY="$ARENA_API_KEY" node src/canon-arena.mjs --mode round2
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callArena, parseJsonLoose, readLedger, CreditsExhaustedError, BudgetExceededError } from './arena.mjs';
import { GATE, COST_MODEL, GRADE_CUTS } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const RUN_ID = 'quant-canon-2026-12-27';
export const ARENA_RUN_CAP_USD = 3.0;
const MODELS = ['claude-opus-5-6', 'gpt-6.3-astra'];
const SYSTEM = '당신은 퀀트 트레이딩 전략 리서처이자 백테스트 레드팀이다. 룩어헤드·생존편향·체결 가정·과최적화·다중검정을 냉정하게 감사하며, 칭찬보다 결함과 반증을 먼저 적는다. 반드시 JSON 객체 하나만 출력한다.';

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith('--')) continue;
    const k = a.slice(2); const n = argv[i + 1];
    if (n === undefined || n.startsWith('--')) out[k] = true; else { out[k] = n; i++; }
  }
  return out;
}

const MAX_TOKENS = { round1: 5200, round2: 4600 };

/** 잘린 JSON 응답에서 verdict·blocking 객체·warnings 문자열을 건져낸다(토큰 한도로 잘린 경우). */
export function salvageReview(text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  const vm = s.match(/"verdict"\s*:\s*"([^"]+)"/);
  const out = { verdict: vm ? vm[1] : null, blocking: [], warnings: [], summary: null, partial: true };
  const arrStart = s.indexOf('"blocking"');
  if (arrStart >= 0) {
    const b = s.indexOf('[', arrStart);
    if (b >= 0) {
      let depth = 0, inStr = false, esc = false, objStart = -1;
      for (let i = b + 1; i < s.length; i++) {
        const ch = s[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') { if (depth === 0) objStart = i; depth++; }
        else if (ch === '}') { depth--; if (depth === 0 && objStart >= 0) { try { out.blocking.push(JSON.parse(s.slice(objStart, i + 1))); } catch { /* skip */ } objStart = -1; } }
        else if (ch === ']' && depth === 0) break;
      }
    }
  }
  const wStart = s.indexOf('"warnings"');
  if (wStart >= 0) {
    const b = s.indexOf('[', wStart);
    if (b >= 0) {
      const q = /"((?:[^"\\]|\\.)*)"/g;
      let m; const tail = s.slice(b + 1);
      while ((m = q.exec(tail))) { if (m[0].length > 0) { try { out.warnings.push(JSON.parse(m[0])); } catch { out.warnings.push(m[1]); } } if (m.index > 6000) break; }
    }
  }
  return out;
}

function parseReview(text) {
  try { return { parsed: parseJsonLoose(text), partial: false }; } catch (e) { /* salvage */ }
  const salv = salvageReview(text);
  if (salv && (salv.verdict || salv.blocking.length)) return { parsed: salv, partial: true };
  return { parsed: null, partial: false };
}

async function loadBudget(ledgerPath) {
  const bPath = path.join(LAB_ROOT, 'out', 'arena', 'quant-canon-budget.json');
  let doc = null;
  try { doc = JSON.parse(await readFile(bPath, 'utf8')); } catch { doc = null; }
  if (!doc) {
    const ledger = await readLedger(ledgerPath);
    doc = { runId: RUN_ID, startLedgerTotalUsd: ledger.totalCostUsd, startLedgerCalls: ledger.count, capUsd: ARENA_RUN_CAP_USD, budgetUsdAbsolute: +(ledger.totalCostUsd + ARENA_RUN_CAP_USD).toFixed(6), createdAt: new Date().toISOString() };
    await mkdir(path.dirname(bPath), { recursive: true });
    await writeFile(bPath, JSON.stringify(doc, null, 1));
  }
  return doc;
}

function compactBaseline(resultsDoc) {
  const top = (resultsDoc.baselineComparison?.top10 || []).map((s) => ({
    id: s.id, name: s.name, family: s.family, status: s.status, grade: s.grade, score: s.score,
    wf: s.wfOos ? { n: s.wfOos.trades, wr: s.wfOos.winRatePct, pf: s.wfOos.profitFactor, expR: s.wfOos.expectancyR, mdd: s.wfOos.mddPct } : null,
    ho: s.holdoutPolicy ? { n: s.holdoutPolicy.trades, wr: s.holdoutPolicy.winRatePct, pf: s.holdoutPolicy.profitFactor, expR: s.holdoutPolicy.expectancyR } : null,
    mcP: s.monteCarlo?.pValueCluster ?? s.monteCarlo?.pValue ?? null, fdrQ: s.fdrQ,
  }));
  return top;
}

function compactCanonResults(resultsDoc) {
  return (resultsDoc.canonResults || []).map((r) => ({
    id: r.id, name: r.name, family: r.family, status: r.status, grade: r.grade, score: r.score,
    IS: r.is ? { n: r.is.trades, wr: r.is.winRatePct, pf: r.is.profitFactor, expR: r.is.expectancyR } : null,
    wfOos: r.wfOos ? { n: r.wfOos.trades, wr: r.wfOos.winRatePct, pf: r.wfOos.profitFactor, expR: r.wfOos.expectancyR, mdd: r.wfOos.mddPct, avgHold: r.wfOos.avgHoldDays, avgWin: r.wfOos.avgWinPct, avgLoss: r.wfOos.avgLossPct, conc: r.wfOos.profitConcentrationPct, maxSym: r.wfOos.maxSymbolSharePct } : null,
    wfStressPf: r.wfStress?.profitFactor ?? null,
    wfFolds: r.wfSummary ? { positive: r.wfSummary.positiveFolds, folds: r.wfSummary.folds, worst: r.wfSummary.worstExpectancyR } : null,
    holdoutPolicy: r.holdoutPolicy ? { n: r.holdoutPolicy.trades, wr: r.holdoutPolicy.winRatePct, pf: r.holdoutPolicy.profitFactor, expR: r.holdoutPolicy.expectancyR } : null,
    holdoutRaw: r.holdoutRaw ? { n: r.holdoutRaw.trades, wr: r.holdoutRaw.winRatePct, pf: r.holdoutRaw.profitFactor, expR: r.holdoutRaw.expectancyR } : null,
    mcP: r.monteCarlo?.pValue, mcClusters: r.monteCarlo?.clusters, fdrQ: r.fdrQ, fdrQFormalOnly: r.fdrQFormalOnly, fdrQLocalLoop: r.fdrQLocalLoop,
    beWinRatePct: r.riskReward?.breakevenWinRatePct, winEdgePct: r.winRateEdgePct,
    blockers: (r.blockers || []).map((b) => `${b.soft ? 'SOFT' : 'HARD'}:${b.code}`),
    warnings: (r.warnings || []).map((w) => w.code),
  }));
}

export function buildRound1Prompt({ defs, baselineTop10 }) {
  const sem = {
    engine: {
      signal: '모든 신호는 i봉 종가까지의 지표만 사용. 원칙: i봉 종가 판정 → i+1봉 시가 체결. 예외 CQ02만 i+1봉 시가 + k×i봉 레인지에 장중 매수스톱(고가≥트리거면 max(시가,트리거) 체결, 미달이면 신호 소멸).',
      stop: '규칙 손절은 장중 터치 시 체결(같은 봉에서 손절·청산신호 동시면 손절 먼저=보수적), 갭은 시가 체결. 진입 시가가 이미 손절가 이하면 셋업 무효(거래 안 함).',
      exit: '청산 신호는 j봉 종가 판정 → j+1봉 시가 체결(보수적). CQ02만 진입 당일 종가 청산. 부분익절 없음(전량 청산). 보유 중 창(window) 끝에 닿으면 END_OF_WINDOW로 그날 종가 청산.',
      cost: '동일 비용 모델: 수수료 0.015%/측 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%/측 → KR 왕복 0.41%, US 0.23%. ALL 후보는 KR 비용. 스트레스는 슬리피지 2배(거래당 +0.20%p).',
      riskUnit: 'R 정규화: 규칙 손절이 있으면 그 손절폭(%) = 1R; 단기(수일) 무손절은 신호일 ATR14% = 1R; 월간 보유 무손절(CQ01/CQ05/CQ06)은 ATR14%×√21 = 1R; CQ02는 0.5×전일레인지 = 1R.',
      crossSection: 'CQ01 상대모멘텀 백분위와 CQ09 RS 대리는 전 유니버스 37종목(한국 27·미국 10) 12개월 수익률(ROC252)을 기준일별로 통합 풀링해 백분위 계산(각 종목은 기준일 이하 마지막 봉의 ROC). 미래 정보 없음.',
      benchRegime: 'CQ12 시장 국면: KR은 ^KS11, US는 ^GSPC 종가 > SMA200(당일 종가까지 정보) → 위험선호. 그 외 = 위험회피.',
      monthEnd: '월간 전략의 "월말"은 달력상 다음 봉의 월이 바뀌는 봉(캘린더 정보, 가격 아님). 데이터 마지막 봉은 월말 판정 불가라 신호 없음.',
      split: '워밍업 200봉 후 IS 70%(2022-10-24~2025-09-19) / 최종 홀드아웃 30%(2025-09-22~2026-12-24). IS 내부 확장 WF 3블록(같은 고정 규칙, 재탐색 없음). 홀드아웃은 선택에 미사용. 국면 스위치(시장게이트 BULL100·SIDEWAYS75·BEAR0·HV0 × train 거래로 판정한 전략 적합성)는 OOS/WF·홀드아웃에 적용.',
      gate: '기존 강화 게이트 v1.1 동일: 하드=룩어헤드0·WF OOS 거래≥8&전체≥24·OOS 기대R>0·PF≥1.15·MC p≤0.20(진입월 클러스터 부트스트랩 1,000회)·열화≤90%·단일거래 이익기여≤40%·비용스트레스 PF>1·양(+)폴드≥50%·홀드아웃(스위치 후) 거래≥8이면 기대R>0&PF≥1.15; 소프트=MC p≤0.05·열화≤75%·BH-FDR q≤0.05·홀드아웃 거래≥8. BH-FDR 1차 가족 = 기존 탐색 격자·변이 1,720 + 기존 정식 후보 87 + 이번 12 = 1,819.',
      breakeven: '정통 원형은 고정 목표가 없어 등급 10점의 손익분기 승률을 실현 손익비 기반 |avgLoss|/(avgWin+|avgLoss|)로 계산(게이트 하드/소프트는 불변).',
      noTuning: '파라미터는 문헌 대표값 고정 — 이 데이터로 최적화하지 않음.',
    },
  };
  const lines = [];
  lines.push('너는 독립 레드팀이다. 아래는 문헌 출처 기반 "정통 퀀트 원형 12개"를 전략 실험실의 강화 게이트(v1.1)에 붙이기 전에 작성된 정의·일봉 프록시·엔진 규약이다.');
  lines.push('임무: (1) 각 원형의 룩어헤드/미래참조 버그, (2) 생존편향·유니버스 편향, (3) 일봉 체결 가정(체결가·손절 순서·당일 종가 청산·월말 판정)의 문제, (4) 원형 대비 프록시 충실도 왜곡, (5) 기존 Top 10과의 비교 공정성, (6) 이 중 Top 10 대비 실제 우위가 나올 만한 원형과 반증 조건을 냉정하게 감사하라.');
  lines.push('blocking(실질 결함)이 하나라도 있으면 verdict="needs_fix", 없으면 "ok".');
  lines.push('출력은 짧게: blocking 최대 6개·warnings 최대 6개, 각 항목 25단어 이내. 중복 지적은 합쳐서 하나로.');
  lines.push('');
  lines.push('## 엔진·평가 규약');
  lines.push(JSON.stringify(sem));
  lines.push('');
  lines.push('## 정통 원형 12개 정의');
  lines.push(JSON.stringify(defs.map((d) => ({ id: d.id, name: d.name, family: d.family, source: d.source, originalRule: d.originalRule, dailyProxy: d.dailyProxy, limitations: d.limitations, params: d.params }))));
  lines.push('');
  lines.push('## 기존 강화 게이트 Top 10 기준선(동일 게이트·동일 데이터·동일 비용, 전부 HOLD·실노출 0)');
  lines.push(JSON.stringify(baselineTop10));
  lines.push('');
  lines.push('## 출력 — JSON 객체 하나만(코드블록 금지, 각 항목 1문장):');
  lines.push('{"verdict":"ok|needs_fix","blocking":[{"id":"CQ..|전체","area":"lookahead|survivorship|execution|proxy|comparison|gate","finding":"...","fix":"..."}],"warnings":["..."],"proxyFidelityConcerns":[{"id":"CQ..","issue":"..."}],"likelyBeatsTop10":[{"id":"CQ..","why":"..."}],"summary":"한 줄"}');
  return lines.join('\n');
}

export function buildRound2Prompt({ resultsDoc }) {
  const rows = compactCanonResults(resultsDoc);
  const top10 = compactBaseline(resultsDoc);
  const lines = [];
  lines.push('너는 독립 교차검증자(레드팀)다. 문헌 출처 기반 정통 퀀트 원형 12개를 전략 실험실 강화 게이트(v1.1)에 동일 조건(37종목×5년·동일 비용·WF 3블록·홀드아웃 30%·진입월 클러스터 MC 1,000회·BH-FDR 가족 N=1,819)으로 실측한 결과다.');
  lines.push('임무: (1) 12개 중 기존 Top 10(L2-O1 등) 대비 실제 우위가 있는 전략이 있는지 냉정하게 판정, (2) 결과 수치가 신뢰할 만한지(룩어헤드·생존편향·체결 가정·다중검정·유니버스), (3) ADOPT 가능 후보가 있는지, (4) 있다면 무엇이 필요하고 없다면 그 결론을 어떻게 표기해야 하는지.');
  lines.push('수치 주의: 승률·PF·기대R은 모두 강화 게이트의 동일 지표다. 정통 원형은 고정 목표가 없어 손익분기 승률(beWinRatePct)은 실현 손익비 기반, 기대R은 전략별 위험단위(손절폭/ATR/월간 ATR×√21/0.5×전일레인지) 기준이다. ALL 후보는 KR 왕복비용 0.41%.');
  lines.push('blocking(실질 결함)이 하나라도 있으면 verdict="needs_fix", 없으면 "ok".');
  lines.push('출력은 짧게: blocking 최대 5개·warnings 최대 5개·beatsTop10 최대 4개, 각 항목 25단어 이내.');
  lines.push('');
  lines.push('## 정통 원형 12개 실측 결과');
  lines.push(JSON.stringify(rows));
  lines.push('');
  lines.push('## 보강 감사(1차 지적 반영): 국면 스위치 전 raw WF · 동시보유 · END_OF_WINDOW 제외 · 동일유니버스 등가중 BH');
  const corr = resultsDoc.corroboration || {};
  lines.push(JSON.stringify({
    equalWeightBuyHold: corr.equalWeightBuyHold || null,
    perStrategy: (corr.perStrategy || []).map((a) => ({
      id: a.id, rawNoPolicy: a.wfRawNoRegimePolicy ? { n: a.wfRawNoRegimePolicy.trades, pf: a.wfRawNoRegimePolicy.profitFactor, expR: a.wfRawNoRegimePolicy.expectancyR, mdd: a.wfRawNoRegimePolicy.mddPct } : null,
      afterPolicy: a.wfAfterPolicy ? { n: a.wfAfterPolicy.trades, pf: a.wfAfterPolicy.profitFactor, expR: a.wfAfterPolicy.expectancyR, mdd: a.wfAfterPolicy.mddPct } : null,
      exEndOfWindow: a.wfExEndOfWindow ? { n: a.wfExEndOfWindow.trades, pf: a.wfExEndOfWindow.profitFactor, expR: a.wfExEndOfWindow.expectancyR } : null,
      concurrencyMax: a.concurrency?.max, avgConcurrentWhenActive: a.concurrency?.avgWhenActive, excludedByRegime: a.wfExcludedByRegime, scaledByRegime: a.wfScaledByRegime,
    })),
  }));
  lines.push('');
  lines.push('## 기존 Top 10 기준선');
  lines.push(JSON.stringify(top10));
  lines.push('');
  lines.push('## 출력 — JSON 객체 하나만(코드블록 금지, 각 항목 1문장):');
  lines.push('{"verdict":"ok|needs_fix","blocking":[{"id":"CQ..|전체","area":"lookahead|survivorship|execution|proxy|comparison|gate|statistics","finding":"...","fix":"..."}],"warnings":["..."],"beatsTop10":[{"id":"CQ..","why":"...","caveat":"..."}],"bestCanonId":"CQ..","comparisonVerdict":"canon_better|comparable|inferior","recommendedStatus":"ADOPT|HOLD|QUARANTINE","summary":"한 줄","whatWouldChangeVerdict":"..."}');
  return lines.join('\n');
}

async function callModels({ prompt, tag, ledgerPath, budgetUsd, maxTokens }) {
  const calls = []; const responses = []; let stopped = null;
  for (const model of MODELS) {
    try {
      const res = await callArena({
        model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
        maxTokens, tag, runId: RUN_ID, ledgerPath, budgetUsd,
      });
      let parsed = null, parseError = null, partial = false;
      const pr = parseReview(res.content);
      parsed = pr.parsed; partial = pr.partial;
      if (!parsed) parseError = 'unparseable'; 
      calls.push({ model, tag, costUsd: res.cost, finishReason: res.finishReason, at: new Date().toISOString(), contentChars: (res.content || '').length, parseError, partial });
      responses.push({ model, parsed, parseError, raw: res.content, cost: res.cost, finishReason: res.finishReason, partial });
    } catch (e) {
      const kind = e instanceof CreditsExhaustedError ? 'CREDITS_EXHAUSTED' : e instanceof BudgetExceededError ? 'BUDGET_EXCEEDED' : 'ERROR';
      calls.push({ model, tag, costUsd: 0, error: String(e.message || e).slice(0, 300), errorKind: kind, at: new Date().toISOString() });
      responses.push({ model, error: String(e.message || e).slice(0, 300), errorKind: kind });
      if (kind === 'CREDITS_EXHAUSTED' || kind === 'BUDGET_EXCEEDED') { stopped = kind; break; }
    }
  }
  return { calls, responses, stopped };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'round1');
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const outDir = path.join(LAB_ROOT, 'out', 'arena');
  const budget = await loadBudget(ledgerPath);
  const budgetUsd = budget.budgetUsdAbsolute;
  const spentBefore = (await readLedger(ledgerPath)).calls.filter((e) => e.run_id === RUN_ID).reduce((a, e) => a + (Number(e.cost_usd) || 0), 0);
  if (spentBefore >= ARENA_RUN_CAP_USD) throw new BudgetExceededError(`이번 작업 Arena 상한 도달: 누적 $${spentBefore.toFixed(4)} ≥ 상한 $${ARENA_RUN_CAP_USD.toFixed(2)}`);
  if (!process.env.ARENA_API_KEY) throw new Error('ARENA_API_KEY 환경변수가 없습니다');

  let prompt, outName;
  if (mode === 'round1') {
    const defsDoc = JSON.parse(await readFile(path.join(LAB_ROOT, 'candidates', 'quant-canon-12.json'), 'utf8'));
    let baselineTop10 = [];
    try { baselineTop10 = compactBaseline(JSON.parse(await readFile(path.join(LAB_ROOT, 'out', 'quant-canon-results.json'), 'utf8'))); } catch { /* 결과 파일 없으면 빈 기준선 */ }
    prompt = buildRound1Prompt({ defs: defsDoc.candidates, baselineTop10 });
    outName = 'quant-canon-round1';
  } else if (mode === 'round2') {
    const resultsDoc = JSON.parse(await readFile(path.join(LAB_ROOT, 'out', 'quant-canon-results.json'), 'utf8'));
    prompt = buildRound2Prompt({ resultsDoc });
    outName = 'quant-canon-round2';
  } else throw new Error(`unknown mode ${mode}`);

  const { calls, responses, stopped } = await callModels({ prompt, tag: `quant-canon-${mode}`, ledgerPath, budgetUsd, maxTokens: Number(args['max-tokens'] || MAX_TOKENS[mode] || 5000) });
  const verdicts = responses.map((r) => ({
    model: r.model, verdict: r.parsed?.verdict || null, partial: Boolean(r.partial),
    blocking: r.parsed?.blocking || [], warnings: r.parsed?.warnings || [],
    proxyFidelityConcerns: r.parsed?.proxyFidelityConcerns || null, likelyBeatsTop10: r.parsed?.likelyBeatsTop10 || null,
    beatsTop10: r.parsed?.beatsTop10 || null, bestCanonId: r.parsed?.bestCanonId || null,
    comparisonVerdict: r.parsed?.comparisonVerdict || null, recommendedStatus: r.parsed?.recommendedStatus || null,
    whatWouldChangeVerdict: r.parsed?.whatWouldChangeVerdict || null,
    summary: r.parsed?.summary || null, error: r.error || r.parseError || null,
  }));
  const allOk = verdicts.length === MODELS.length && verdicts.every((v) => v.verdict === 'ok');
  const doc = {
    mode, generatedAt: new Date().toISOString(), runId: RUN_ID, models: MODELS, promptChars: prompt.length,
    arenaCalls: calls, stopped, verdicts, allOk,
    budget: { startLedgerTotalUsd: budget.startLedgerTotalUsd, capUsd: ARENA_RUN_CAP_USD, budgetUsdAbsolute: budgetUsd },
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, `${outName}.json`), JSON.stringify(doc, null, 1));
  await writeFile(path.join(outDir, `${outName}.raw.json`), JSON.stringify(responses.map((r) => ({ model: r.model, parsed: r.parsed, parseError: r.parseError, raw: r.raw })), null, 1));
  const spentNow = (await readLedger(ledgerPath)).calls.filter((e) => e.run_id === RUN_ID).reduce((a, e) => a + (Number(e.cost_usd) || 0), 0);
  console.log(JSON.stringify({ mode, out: path.join(outDir, `${outName}.json`), allOk, verdicts: verdicts.map((v) => ({ model: v.model, verdict: v.verdict, blocking: v.blocking.length, summary: v.summary })), calls, stopped, runSpentUsd: +spentNow.toFixed(6), capUsd: ARENA_RUN_CAP_USD }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
