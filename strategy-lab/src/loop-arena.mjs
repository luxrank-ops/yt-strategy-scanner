// strategy-lab/src/loop-arena.mjs — 진화 루프 Arena 상위모델 호출(설계 + 최종 교차검증)
// - 키: 환경변수 ARENA_API_KEY (Vault 주입, 값 절대 출력·기록 금지)
// - 모든 호출은 ledger.jsonl 에 기록(누적 비용·예산 상한). 402(크레딧 소진) 즉시 중단.
// - 모드:
//     design : 현재 체크포인트·실패 원인·엔진 화이트리스트를 두 모델에 주고 새 가설 JSON을 받아 후보 파일로 정규화
//     verify : ADOPT 후보(들)에 대해 두 모델의 최종 교차검증 verdict(ok|needs_fix) 수집
//
// 사용:
//   node src/loop-arena.mjs --mode design --loop 1 --out out/candidates/loop_1.json --arena-budget 14.77
//   node src/loop-arena.mjs --mode verify --loop 3 --candidate L3-O2 --out out/checkpoints/final-verification.json --arena-budget 14.77
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callArena, parseJsonLoose, readLedger, CreditsExhaustedError, BudgetExceededError } from './arena.mjs';
import { normalizeParams, candidateSignature, SIGNAL_TYPES, TREND_FILTERS, MACD_MODES, REF_MA } from './signals-v2.mjs';
import { GATE, COST_MODEL, GRADE_CUTS } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
const MODELS = ['claude-opus-5-6', 'gpt-6.3-astra'];
const TAG_BY_MODEL = { 'claude-opus-5-6': 'O', 'gpt-6.3-astra': 'G' };

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

const ENGINE_SPEC = `## 실행 가능한 신호 엔진(화이트리스트 DSL — 임의 코드 불가)
params.signalType ∈ [${SIGNAL_TYPES.join(', ')}]
공통 파라미터(숫자): rsiMin, rsiMax(14일 RSI 밴드; 0~100, 폭≥15), volumeRatio(당일거래량/직전20일평균 ≥값; 0=off), trendFilter ∈ [${TREND_FILTERS.join(', ')}](추세 필터: SMA200=종가>SMA200, SMA50_200=종가>SMA200& SMA50>SMA200, EMA50, SMA20_50, NONE), adxMin(0=off), bullCandle(bool: 양봉&전일종가 이상), requireEma20Above(bool), stochMax(0=off; Stochastic %K(14) ≤값)
- TREND_PULLBACK: 추세필터 통과 + 종가가 refMa(${REF_MA.join('/')}, 기본 SMA20)에서 ±buyBandPct%(0.2~10) 이내 + RSI밴드 + 거래량 → 고승률 눌림목
- MACD_CROSS: macdMode ∈ [${MACD_MODES.join(', ')}] (CROSS_ZERO=히스토그램 0 상향돌파, TURN_UP=히스토그램 감소 후 반등, ABOVE_ZERO=히스토그램>0) + 추세필터 + RSI밴드 + 거래량
- BB_REVERSION: 저가/종가가 볼린저 하단(20,2)을 bbTouchPct%(0~5) 이내 터치 & bbReclaim(true면 종가≥하단) + RSI밴드 + (추세필터로 낙폭 과대 방지)
- DONCHIAN_BREAKOUT: 종가 > 직전 breakoutDays(5~120, 20/55/120 중 매핑) 고점 × (1+breakoutPct%) + 추세필터 + RSI밴드 + 거래량
- RSI_REVERSAL: RSI(14)가 rsiMin을 하향→상향 돌파(rsi[i-1]≤rsiMin<rsi[i]) + 추세필터 + 거래량
- SQUEEZE_BREAKOUT: 볼린저 밴드폭의 직전 252일 백분위 ≤ squeezePctile(2~60) + 종가 > 직전 breakoutDays 고점 + 추세필터 + RSI밴드
- MOMENTUM_52W: 종가 ≥ 52주 고점 × (1−nearHighPct%)(0~20) + momentumDays(10~120) 수익률 ≥ momentumMinPct(-20~50) + RSI밴드 + 추세필터
- ENSEMBLE: {"ensemble":{"combine":"AND|OR","members":[{"family":"MACD_CROSS","params":{...}},{"family":"TREND_PULLBACK","params":{...}}]}}(최대 4개; AND=고정밀 고승률, OR=신호 빈도 보강)
청산 파라미터(공통, top-level): stopLossPct(1.5~15), sellTargetPct(1차 목표, ≥stopLossPct×1.25 — 도달 시 50% 분할익절), takeProfitPct(최종 목표 ≥sellTargetPct×1.25), filters.maxHoldDays(3~60), filters.splitBreakeven(bool: 1차 익절 후 본절 손절), filters.trailPct(0 또는 2~25: 종가가 고점 대비 −trailPct%면 청산), filters.closeStop(bool: 종가 손절), filters.atrDynamic(bool: ATR%×atrStopMult 손절, atrTp1Mult/atrTp2Mult 목표).
market ∈ [KR, US, ALL].`;

const GATE_SPEC = `## 레드팀 게이트(하드=격리, 소프트=보류 HOLD·실노출 0) — 2026-12-27 4차 교차검증 지적 반영 강화판
- 하드: 룩어헤드 위반 0, WF OOS 거래≥${GATE.minOosTrades} & 전체(IS+WF)≥${GATE.minTotalTrades}, OOS 기대수익(R)>0, OOS PF≥${GATE.minProfitFactor}(무손실 표본=PF 미정의→실패), MC p≤0.20(클러스터 부트스트랩: 같은 진입월을 한 묶음으로 복원추출 — 동시 진입·시장 공통충격 상관 보존), 과최적화 열화(IS→WF OOS 기대 감소율)≤90%, 단일거래 이익기여≤40%, 슬리피지 2배 스트레스 PF>1.0(왕복 +0.20%p), 워크포워드 양(+)폴드≥50%, 독립 홀드아웃(국면 스위치 후) 거래≥8이면 기대수익>0 & PF≥${GATE.minHoldoutProfitFactor}
- 소프트: MC p≤0.05(클러스터), 열화≤75%, BH-FDR q≤0.05(다중검정 가족 = IS-WF 탐색 격자·변이 1,720개 + 정식 후보 누적 전부; 레드팀 지적 반영), 독립 홀드아웃(스위치 후) 거래≥${GATE.minHoldoutPolicyTrades}
- 국면 스위치(고정 위험회피 규칙): 시장게이트 BULL 100% · SIDEWAYS 75% · BEAR 0% · HIGH_VOLATILITY 0% × 전략 적합성(train 거래: SUITABLE 100%/NEUTRAL 50%/UNSUITABLE 0%)
- 비용: 수수료 0.015%/측 + 거래세 0.18%(매도, KR) + 슬리피지 0.10%/측 → KR 왕복 0.41%, US 0.23%; 신호는 i봉 종가 → 체결 i+1봉 시가; 같은 봉 손절/목표 동시 터치 → 손절 먼저.`;

function compactCandidate(r) {
  const wf = r.walkForward?.afterPooled || {};
  const h = r.holdout?.policy || {};
  return {
    id: r.strategyId, name: r.name, family: r.family, market: r.market,
    params: r.params,
    IS: { n: r.is?.metrics?.trades ?? r.is?.trades ?? 0, expR: r.is?.metrics?.expectancyR ?? 0, pf: r.is?.metrics?.profitFactor ?? null, wr: r.is?.metrics?.winRatePct ?? 0 },
    wf: { n: wf.trades ?? 0, wr: wf.winRatePct ?? 0, pf: wf.profitFactor ?? null, expR: wf.expectancyR ?? 0, mdd: wf.mddPct ?? 0, maxSym: wf.maxSymbolSharePct ?? 0, topShare: wf.profitConcentrationPct ?? 0, folds: `${r.walkForward?.summary?.positiveFolds ?? 0}/${r.walkForward?.summary?.folds ?? 0}` },
    holdoutPolicy: { n: h.trades ?? 0, wr: h.winRatePct ?? 0, pf: h.profitFactor ?? null, expR: h.expectancyR ?? 0 },
    mcP: r.monteCarlo?.pValue ?? 1, fdrQ: r.fdrQ ?? 1,
    verdict: r.verdict, status: r.status, grade: r.grade, score: r.score,
    blockers: (r.blockers || []).map((b) => `${b.soft ? 'SOFT' : 'HARD'}:${b.code}`),
  };
}

export async function buildDesignPrompt({ loop, state }) {
  const lines = [];
  lines.push(`진화 루프 ${loop}차 — 너의 임무: 지금까지의 실측 실패 원인을 근거로 "구조적으로 서로 다른" 고승률·양(+)기댓값 데이 트레이딩 전략 가설을 ${loop === 1 ? '7~8개' : '6~8개'} 설계하라.`);
  if (loop >= 6) lines.push('※ 이번이 최대 6루프 중 마지막 루프다. 새 가설과 함께, 지금까지 누적된 최선 후보를 실전 스크리너에 "보류(HOLD)·관찰 전용"으로 어떻게 반영할지와 ADOPT까지 더 필요한 검증(신규 데이터·확증 표본 등)을 summary/ensembleRules에 명시하라.');
  lines.push('');
  lines.push('## 현재 상태');
  lines.push(state.baselineText);
  if (state.dataText) { lines.push(''); lines.push(state.dataText); }
  if (state.prevLoop) {
    lines.push('');
    lines.push(`## 직전 루프(loop ${state.prevLoop.loop}) 실측 결과 — 후보 ${state.prevLoop.candidateCount}개: ADOPT ${state.prevLoop.summary.counts.ADOPT} · HOLD ${state.prevLoop.summary.counts.HOLD} · QUARANTINE ${state.prevLoop.summary.counts.QUARANTINE}, FDR통과 ${state.prevLoop.summary.fdrBelow}, MC p≤0.05 ${state.prevLoop.summary.mcPass}`);
    lines.push('하드 차단: ' + JSON.stringify(state.prevLoop.summary.hardBlockerCounts));
    lines.push('소프트 차단: ' + JSON.stringify(state.prevLoop.summary.softBlockerCounts));
    lines.push('후보별 실측(상위 14 · 점수순): ' + JSON.stringify(state.prevLoop.top.map(compactCandidate)));
    if (state.prevLoop.rejected?.length) lines.push('정규화 거부/중복 제외: ' + JSON.stringify(state.prevLoop.rejected.slice(0, 6)));
    lines.push('');
    lines.push(`## 이번 루프에서 요구할 개선`);
    lines.push(state.prevLoop.improvementFocus || '직전 루프의 지배적 차단 사유를 직접 해소하라. 같은 파라미터·같은 거래열의 반복 제안은 중복으로 제거된다.');
    if (state.fdrTestsN) lines.push(`- 누적 다중검정 수 N=${state.fdrTestsN}(이번 루프 후보 포함 시 더 증가). BH-FDR q≤0.05를 통과하려면 가장 좋은 후보의 MC p가 대략 ${(0.05 / (state.fdrTestsN + 8)).toFixed(4)} 이하여야 한다(표본 수·기대R을 키워 MC p를 0에 가깝게). 직전 루프 최고 후보의 부족분을 수치로 확인하고 해결하라.`);
    if (state.scanText) { lines.push(''); lines.push(state.scanText); }
  if (state.prevVerify) {
    lines.push('');
    lines.push(`## 직전 루프(loop ${state.prevVerify.loop}) 교차검증(Opus 5.6 + GPT 6.3) 판정 — verdict=${state.prevVerify.allOk ? 'ok' : 'needs_fix'}`);
    for (const v of state.prevVerify.verdicts || []) {
      lines.push(`- [${v.model}] ${v.verdict}: ${v.summary || ''}`);
      for (const b of (v.blocking || []).slice(0, 6)) lines.push(`  · BLOCKING(${b.area}) ${b.finding} → fix: ${b.fix}`);
      if (v.warnings?.length) lines.push(`  · WARN: ${v.warnings.slice(0, 6).join(' / ')}`);
    }
    lines.push('- 이번 루프 후보는 위 BLOCKING를 직접 해소해야 한다(특히: 홀드아웃 수익성, 탐색 포함 다중검정, 클러스터 상관, 고승률 주장의 근거).');
  }
  }
  lines.push('');
  lines.push(ENGINE_SPEC);
  lines.push('');
  lines.push(GATE_SPEC);
  lines.push('');
  lines.push('## 설계 원칙(반드시 지킬 것)');
  lines.push('- 서로 다른 시장 미시구조를 노려라: 추세눌림(고승률) / 돌파(모멘텀) / 평균회귀(과매도 반등) / 변동성 수축 후 확장 / 앙상블. 8개 중 최소 4개는 서로 다른 signalType을 써라.');
  lines.push('- 고승률 목표: 비용 반영 손익분기 승률보다 최소 +8%p 높게(대개 승률 50~65%), 손익비 1차 ≥1.5·최종 ≥2.5 (또는 트레일링으로 우위비 확보).');
  lines.push('- 표본 목표: WF OOS 거래 ≥15건, 홀드아웃(국면 스위치 후) 거래 ≥8건이 나올 만큼 신호가 자주 나와야 한다(너무 빡빡한 AND 조건 금지: 예: RSI밴드 폭이 25 이상, volumeRatio ≤1.5).');
  lines.push('- 과최적화 금지: 파라미터는 라운드 넘버(5·10·20·30·1.5·2.0 등)로, 논리적 근거를 thesis에 적어라. OOS의 특정 날짜·종목에 맞춘 조정 금지.');
  lines.push('- 모든 필드는 위 화이트리스트 안에서만. 숫자는 범위 내.');
  lines.push('');
  lines.push('## 출력 — JSON 객체 하나만(코드블록 금지). 스키마:');
  lines.push('{"loop":' + loop + ',"diagnosis":"한 문단 진단","hypotheses":[{"id":"L' + loop + '-H1","name":"전략명(한글 40자 이내)","family":"TREND_PULLBACK","market":"ALL","params":{"signalType":"TREND_PULLBACK","trendFilter":"SMA50_200","rsiMin":45,"rsiMax":65,"volumeRatio":1.0,"refMa":"SMA20","buyBandPct":2.0,"stopLossPct":5,"sellTargetPct":8,"takeProfitPct":14,"filters":{"maxHoldDays":20,"splitBreakeven":true,"trailPct":0}},"thesis":"왜 이 구조가 이전 실패를 피하는가(2문장)","expectedWinRatePct":58,"expectedTradesPerMonth":3,"riskNote":"주의점"}],"ensembleRules":[{"name":"...","how":"..."}],"verdict":"ok|needs_fix","summary":"한 줄 요약"}');
  lines.push('ENSEMBLE 예: {"family":"ENSEMBLE","params":{"signalType":"ENSEMBLE","ensemble":{"combine":"AND","members":[{"family":"TREND_PULLBACK","params":{"signalType":"TREND_PULLBACK","trendFilter":"SMA200","rsiMin":40,"rsiMax":60,"buyBandPct":2}},{"family":"MACD_CROSS","params":{"signalType":"MACD_CROSS","macdMode":"TURN_UP","trendFilter":"NONE","rsiMin":0,"rsiMax":100}}]}},"stopLossPct":5,"sellTargetPct":8,"takeProfitPct":14,"filters":{"maxHoldDays":20}}');
  return lines.join('\n');
}

/** 절단된 JSON에서 완결된 hypotheses 배열 원소만 건져낸다(모델 응답이 토큰 한도에서 잘린 경우). */
export function salvageHypotheses(text) {
  const s = String(text || '');
  const key = s.indexOf('"hypotheses"');
  if (key < 0) return null;
  const start = s.indexOf('[', key);
  if (start < 0) return null;
  const out = [];
  let depth = 0, inStr = false, esc = false, objStart = -1;
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) objStart = i; depth++; }
    else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart >= 0) {
        try { out.push(JSON.parse(s.slice(objStart, i + 1))); } catch { /* 손상 원소 건너뜀 */ }
        objStart = -1;
      }
    } else if (ch === ']' && depth === 0) break;
  }
  const sumMatch = s.match(/"summary"\s*:\s*"([^"]*)"/);
  const diagMatch = s.match(/"diagnosis"\s*:\s*"([^"]*)"/);
  return { hypotheses: out, summary: sumMatch ? sumMatch[1] : null, diagnosis: diagMatch ? diagMatch[1] : null, partial: true, verdict: null };
}

export function normalizeHypotheses({ raw, loop, model, startIndex = 0 }) {
  const out = [];
  const rejected = [];
  const hyps = Array.isArray(raw?.hypotheses) ? raw.hypotheses : [];
  const tag = TAG_BY_MODEL[model] || 'X';
  let seq = startIndex;
  for (const h of hyps.slice(0, 10)) {
    const src = { ...(h.signal || {}), ...(h.exit || {}), ...(h.params || {}) };
    const family = String(h.family || src.signalType || '').toUpperCase();
    if (family) src.signalType = family;
    if (h.ensemble && !src.ensemble) src.ensemble = h.ensemble;
    const market = ['KR', 'US', 'ALL'].includes(String(h.market || '').toUpperCase()) ? String(h.market).toUpperCase() : 'ALL';
    const { params, issues } = normalizeParams(src);
    if (!params || !params.signalType) { rejected.push({ name: h.name || null, reason: 'EMPTY_PARAMS' }); continue; }
    seq++;
    out.push({
      id: `L${loop}-${tag}${seq}`, name: String(h.name || `${family} 전략 ${seq}`).slice(0, 80), family: params.signalType, market,
      params, thesis: String(h.thesis || '').slice(0, 600), expectedWinRatePct: Number(h.expectedWinRatePct) || null,
      expectedTradesPerMonth: Number(h.expectedTradesPerMonth) || null, riskNote: String(h.riskNote || '').slice(0, 400),
      sourceModel: model, source: `arena:${model}`, normalizationIssues: issues,
    });
  }
  return { candidates: out, rejected };
}

async function callModels({ prompt, system, loop, tag, ledgerPath, budgetUsd, maxTokens = 4096 }) {
  const calls = [];
  const responses = [];
  let stopped = null;
  for (const model of MODELS) {
    try {
      const res = await callArena({
        model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        maxTokens, tag: `${tag}-loop${loop}`, runId: `evolution-loop-2026-12-27`, ledgerPath, budgetUsd,
      });
      let parsed = null, parseError = null;
      try { parsed = parseJsonLoose(res.content); } catch (e) {
        parseError = String(e.message || e).slice(0, 300);
        // 토큰 한도로 잘린 응답: 완결된 가설 객체만 건져낸다
        try { const salv = salvageHypotheses(res.content); if (salv && salv.hypotheses.length) { parsed = salv; parseError = null; } } catch { /* salvage 실패 → 원 오류 유지 */ }
      }
      calls.push({ model, tag: `${tag}-loop${loop}`, costUsd: res.cost, finishReason: res.finishReason, at: new Date().toISOString(), contentChars: (res.content || '').length, parseError });
      responses.push({ model, parsed, parseError, content: res.content, cost: res.cost, finishReason: res.finishReason });
    } catch (e) {
      const kind = e instanceof CreditsExhaustedError ? 'CREDITS_EXHAUSTED' : e instanceof BudgetExceededError ? 'BUDGET_EXCEEDED' : 'ERROR';
      calls.push({ model, tag: `${tag}-loop${loop}`, costUsd: 0, error: String(e.message || e).slice(0, 300), errorKind: kind, at: new Date().toISOString() });
      responses.push({ model, error: String(e.message || e).slice(0, 300), errorKind: kind });
      if (kind === 'CREDITS_EXHAUSTED' || kind === 'BUDGET_EXCEEDED') { stopped = kind; break; }
    }
  }
  return { calls, responses, stopped };
}

const SYSTEM = '당신은 퀀트 트레이딩 전략 리서처이자 백테스트 레드팀이다. 과최적화·룩어헤드·선택편향·표본부족을 경계하며, 논리적으로 방어 가능한 규칙만 제안한다. 반드시 JSON 객체 하나만 출력한다.';

export function buildCandidatesFromResponses({ responses, loop }) {
  const candidates = [];
  const rejected = [];
  const modelDiag = [];
  for (const r of responses) {
    let parsed = r.parsed;
    if (!parsed && r.raw) { try { const salv = salvageHypotheses(r.raw); if (salv && salv.hypotheses.length) parsed = salv; } catch { /* ignore */ } }
    if (!parsed) { rejected.push({ model: r.model, reason: r.error ? `HTTP:${r.error}` : `PARSE:${r.parseError}` }); continue; }
    modelDiag.push({ model: r.model, summary: parsed.summary || null, diagnosis: parsed.diagnosis || null, verdict: parsed.verdict || null, partial: Boolean(parsed.partial), ensembleRules: parsed.ensembleRules || null });
    const norm = normalizeHypotheses({ raw: parsed, loop, model: r.model });
    for (const c of norm.candidates) {
      const sig = candidateSignature(c);
      if (candidates.some((x) => candidateSignature(x) === sig)) { rejected.push({ id: c.id, name: c.name, reason: 'DUPLICATE_PARAMS' }); continue; }
      if (candidates.some((x) => x.name === c.name)) { rejected.push({ id: c.id, name: c.name, reason: 'DUPLICATE_NAME' }); continue; }
      candidates.push({ ...c, signature: sig });
    }
    rejected.push(...norm.rejected.map((x) => ({ model: r.model, ...x })));
    if (parsed.partial) rejected.push({ model: r.model, reason: 'PARTIAL_TRUNCATED_RESPONSE_SALVAGED' });
  }
  return { candidates, rejected, modelDiag };
}

async function runReparse(args) {
  const loop = Number(args.loop || 1);
  const outPath = args.out || path.join(LAB_ROOT, 'out', 'candidates', `loop_${loop}.json`);
  const rawPath = args.raw || outPath.replace(/\.json$/, '.raw.json');
  const prev = JSON.parse(await readFile(outPath, 'utf8'));
  const responses = JSON.parse(await readFile(rawPath, 'utf8'));
  const { candidates, rejected, modelDiag } = buildCandidatesFromResponses({ responses, loop });
  const doc = { ...prev, generatedAt: new Date().toISOString(), reparsed: true, modelDiagnosis: modelDiag, candidateCount: candidates.length, candidates, rejected };
  await writeFile(outPath, JSON.stringify(doc, null, 1));
  console.log(JSON.stringify({ loop, outPath, candidates: candidates.length, rejected: rejected.length }, null, 1));
}

async function runDesign(args) {
  const loop = Number(args.loop || 1);
  const outPath = args.out || path.join(LAB_ROOT, 'out', 'candidates', `loop_${loop}.json`);
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const budgetUsd = Number(args['arena-budget'] || 14.77);

  // 상태 파일: state.json(진화 오케스트레이터가 관리) 또는 체크포인트에서 구성
  let state;
  if (args.state) state = JSON.parse(await readFile(args.state, 'utf8'));
  else {
    const stPath = path.join(LAB_ROOT, 'out', 'evolution-state.json');
    state = JSON.parse(await readFile(stPath, 'utf8'));
  }
  const prompt = await buildDesignPrompt({ loop, state });

  if (!process.env.ARENA_API_KEY) throw new Error('ARENA_API_KEY 없음');
  const { calls, responses, stopped } = await callModels({ prompt, system: SYSTEM, loop, tag: 'evolution-design', ledgerPath, budgetUsd, maxTokens: 6000 });

  const candidates = [];
  const rejected = [];
  const modelDiag = [];
  for (const r of responses) {
    if (!r.parsed) { rejected.push({ model: r.model, reason: r.error ? `HTTP:${r.error}` : `PARSE:${r.parseError}` }); continue; }
    modelDiag.push({ model: r.model, summary: r.parsed.summary || null, diagnosis: r.parsed.diagnosis || null, verdict: r.parsed.verdict || null, ensembleRules: r.parsed.ensembleRules || null });
    const norm = normalizeHypotheses({ raw: r.parsed, loop, model: r.model });
    for (const c of norm.candidates) {
      const sig = candidateSignature(c);
      if (candidates.some((x) => candidateSignature(x) === sig)) { rejected.push({ id: c.id, name: c.name, reason: 'DUPLICATE_PARAMS' }); continue; }
      if (candidates.some((x) => x.name === c.name)) { rejected.push({ id: c.id, name: c.name, reason: 'DUPLICATE_NAME' }); continue; }
      candidates.push({ ...c, signature: sig });
    }
    rejected.push(...norm.rejected.map((x) => ({ model: r.model, ...x })));
  }

  const doc = {
    loop, generatedAt: new Date().toISOString(), mode: 'arena-design', models: MODELS,
    promptChars: prompt.length, arenaCalls: calls, stopped, modelDiagnosis: modelDiag,
    candidateCount: candidates.length, candidates, rejected,
    note: 'Arena 상위모델이 설계한 가설을 화이트리스트 DSL로 정규화한 후보. 평가는 loop-eval.mjs(실측).',
  };
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(doc, null, 1));
  // 원문 응답 보관(감사용)
  const rawPath = outPath.replace(/\.json$/, '.raw.json');
  await writeFile(rawPath, JSON.stringify(responses.map((r) => ({ model: r.model, parsed: r.parsed, parseError: r.parseError, raw: r.content })), null, 1));
  console.log(JSON.stringify({ loop, outPath, candidates: candidates.length, rejected: rejected.length, calls, stopped }, null, 1));
}

async function runVerify(args) {
  const loop = Number(args.loop || 1);
  const ckPath = args.checkpoint || path.join(LAB_ROOT, 'out', 'checkpoints', `loop_${loop}.json`);
  const outPath = args.out || path.join(LAB_ROOT, 'out', 'checkpoints', 'final-verification.json');
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const budgetUsd = Number(args['arena-budget'] || 14.77);
  const ck = JSON.parse(await readFile(ckPath, 'utf8'));
  const adoptIds = String(args.candidates || '').split(',').map((s) => s.trim()).filter(Boolean);
  const chosen = ck.results.filter((r) => (adoptIds.length ? adoptIds.includes(r.strategyId) : r.status === 'ADOPT'));
  if (!chosen.length) throw new Error('검증할 ADOPT 후보가 없습니다. --candidates 로 지정하세요.');

  const slimM = (m) => (m ? { trades: m.trades, winRatePct: m.winRatePct, profitFactor: m.profitFactor, expectancyR: m.expectancyR, expectancyPct: m.expectancyPct, mddPct: m.mddPct, avgWinPct: m.avgWinPct, avgLossPct: m.avgLossPct, payoffRatio: m.payoffRatio, maxSymbolSharePct: m.maxSymbolSharePct, profitConcentrationPct: m.profitConcentrationPct, avgHoldDays: m.avgHoldDays } : null);
  const payload = {
    data: ck.data, constants: ck.constants, loop: ck.loop,
    searchMultiplicity: {
      formalFamily: `진화 루프 1~${ck.loop}차 정식 게이트 후보 전략 누적(SCAN 탐색점 제외)`,
      fdrTestsN: ck.fdrTestsN, fdrTestsNWithScan: ck.fdrTestsNWithScan,
      isWfScanConfigs: (ck.fdrTestsNWithScan || 0) - (ck.fdrTestsN || 0),
      note: 'BH-FDR 1차 가족은 RULES의 "120개 전략" 가족과 같은 정의(정식 평가 후보 전략 누적)로 계산했고, IS 내부 워크포워드 전용 탐색 격자점(SCAN)은 후보 생성 탐색으로서 1차 가족에서 제외하되 후보별 fdrQWithScanSensitivity(모든 SCAN 테스트를 다중검정에 포함한 보수적 q)를 함께 제공한다.',
    },
    caveats: [
      '이 후보들은 IS 내부 워크포워드까지만 사용해 탐색했고, 최종 홀드아웃(마지막 30%)은 선택에 전혀 쓰지 않았다(처음 계산은 이번 정식 평가).',
      'ADOPT 후보 다수는 MACD_CROSS 고원(같은 구조의 파라미터 변형)에서 나왔으므로 서로 독립된 발견이 아니라 상관된 군집이다.',
      '승률은 49~53%로 비용 반영 손익분기 승률(40~44%)보다 +6~9%p 높은 수준이며, 일부 후보의 홀드아웃(국면 스위치 후) 기대수익은 0 부근 또는 소폭 음수다.',
      '실주문 0 · 라이브 배포 0 · main 머지 0. 결과는 스캐너 추천 번들 반영 후보일 뿐이다.',
    ],
    candidates: chosen.map((r) => ({
      id: r.strategyId, name: r.name, family: r.family, market: r.market, params: r.params, thesis: r.thesis,
      source: r.source || null, sourceModel: r.sourceModel || null,
      IS: slimM(r.is?.metrics), walkForward: { summary: r.walkForward.summary, afterPooled: slimM(r.walkForward.afterPooled), afterStress: slimM(r.walkForward.afterStress), folds: (r.walkForward.folds || []).map((f) => ({ fold: f.fold, testStartDate: f.testStartDate, testEndDate: f.testEndDate, n: f.afterTradeCount, expR: f.after?.expectancyR ?? null, wr: f.after?.winRatePct ?? null, pf: f.after?.profitFactor ?? null, excluded: f.excluded, scaled: f.scaled })) },
      holdout: { raw: slimM(r.holdout.raw), policy: slimM(r.holdout.policy), excludedByRegime: r.holdout.regime.excludedTrades, scaledByRegime: r.holdout.regime.scaledTrades },
      monteCarlo: { pValue: r.monteCarlo?.pValue, runs: r.monteCarlo?.runs, pass: r.monteCarlo?.pass, p5ExpectancyPct: r.monteCarlo?.p5ExpectancyPct, probPFlt1: r.monteCarlo?.probPFlt1, mddP95Pct: r.monteCarlo?.mddP95Pct },
      fdrQ: r.fdrQ, fdrQWithScanSensitivity: r.fdrQWithScanSensitivity, fdrTestsN: r.fdrTestsN, fdrTestsNWithScan: r.fdrTestsNWithScan,
      riskReward: r.riskReward,
      gate: { verdict: r.verdict, pass: r.gatePass, blockers: r.blockers, warnings: r.warnings, checksFailed: (r.gateChecks || []).filter((c) => !c.pass).map((c) => c.code) },
      grade: r.grade, score: r.score, components: r.components,
      tradeSignature: r.tradeSignature, duplicateOf: r.duplicateOf,
    })),
  };
  const prompt = `아래는 진화 루프 ${loop}차에서 레드팀 게이트를 통과해 ADOPT 후보가 된 매매법의 실측 검증 결과다. 너는 독립 교차검증자(레드팀)다.
심사할 것: (1) 룩어헤드·과최적화·선택편향·다중검정(FDR 가족 정의) 문제, (2) 표본부족·수익왜곡·비용 가정·홀드아웃 일반화, (3) 게이트 통과가 정당한지(게이트 우회·기준 완화), (4) "고승률·양(+)기댓값" 주장이 데이터로 지지되는지.
disclosure: 탐색 단계에서 IS 내부 워크포워드만으로 1,728개 격자/변이 설정을 훑어 후보를 생성했고, BH-FDR 1차 가족은 정식 평가 후보(누적 ${ck.fdrTestsN}개)만 셌다. SCAN 탐색점까지 다중검정에 넣은 보수적 q(fdrQWithScanSensitivity)도 후보별로 함께 제공했다. 이 처리를 blocking으로 봐야 하는지, 또는 개별 후보의 결함(홀드아웃 기대≤0, 승률 수준 등)이 blocking인지 냉정하게 판정하라.
blocking이 하나도 없으면 verdict "ok", 하나라도 실질적 차단 사유가 있으면 "needs_fix".
출력은 짧게(각 finding 1문장). 반드시 JSON 하나만: {"verdict":"ok|needs_fix","blocking":[{"area":"method|data|gate|params|execution","finding":"...","fix":"..."}],"warnings":["..."],"summary":"한 줄","recommendedAction":"apply|hold|reject"}
DATA=${JSON.stringify(payload)}`;
  const { calls, responses, stopped } = await callModels({ prompt, system: SYSTEM, loop, tag: 'evolution-verify', ledgerPath, budgetUsd, maxTokens: 8000 });
  const verdicts = responses.map((r) => ({ model: r.model, verdict: r.parsed?.verdict || null, blocking: r.parsed?.blocking || [], warnings: r.parsed?.warnings || [], summary: r.parsed?.summary || null, recommendedAction: r.parsed?.recommendedAction || null, error: r.error || r.parseError || null }));
  const allOk = verdicts.length === MODELS.length && verdicts.every((v) => v.verdict === 'ok');
  const doc = { loop, generatedAt: new Date().toISOString(), mode: 'arena-verify', models: MODELS, candidateIds: chosen.map((r) => r.strategyId), arenaCalls: calls, stopped, verdicts, allOk, promptChars: prompt.length };
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(doc, null, 1));
  console.log(JSON.stringify({ outPath, allOk, verdicts: verdicts.map((v) => ({ model: v.model, verdict: v.verdict, blocking: v.blocking.length })), calls, stopped }, null, 1));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'design');
  if (mode === 'design') await runDesign(args);
  else if (mode === 'verify') await runVerify(args);
  else if (mode === 'reparse') await runReparse(args);
  else throw new Error(`unknown mode ${mode}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
