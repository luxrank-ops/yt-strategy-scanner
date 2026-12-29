// strategy-lab/src/arena.mjs — Arena API(api.arena.ai) 상위모델 진단 클라이언트 + 예산 원장
// - 키는 환경변수 ARENA_API_KEY 로만 받는다(Vault 주입). 절대 로그·출력하지 않는다.
// - 모든 호출은 ledger.jsonl 에 비용·누적액을 기록하고, 누적이 예산 상한(기본 $5.00)을 넘으면 호출을 거부한다.
// - 402(크레딧 소진)는 재시도하지 않고 즉시 중단.
// - Anthropic 계열의 response_format 400 은 response_format 제거 후 1회 재시도.
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export const ARENA_API_URL = 'https://api.arena.ai/v1/chat/completions';
export const DEFAULT_BUDGET_USD = 5.0;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export class BudgetExceededError extends Error {
  constructor(message) { super(message); this.name = 'BudgetExceededError'; }
}
export class CreditsExhaustedError extends Error {
  constructor(message) { super(message); this.name = 'CreditsExhaustedError'; }
}

export async function readLedger(ledgerPath) {
  let text = '';
  try { text = await readFile(ledgerPath, 'utf8'); } catch { return { calls: [], totalCostUsd: 0, byModel: {} }; }
  const calls = [];
  let total = 0;
  const byModel = {};
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const e = JSON.parse(s);
      calls.push(e);
      const c = Number(e.cost_usd) || 0;
      total += c;
      const m = e.requested_model || e.model || 'unknown';
      byModel[m] = +( (byModel[m] || 0) + c ).toFixed(6);
    } catch { /* 손상된 줄 무시 */ }
  }
  return { calls, totalCostUsd: +total.toFixed(6), byModel, count: calls.length };
}

/** 대화 메시지 → Arena Chat Completions 호출. 성공 시 {content, usage, cost, model, finishReason}
 *  budgetScope: 'all'(기본, ledger 전체 누적) | 'run'(같은 runId의 누적만 예산으로 계산 — 다른 작업과 회계 분리) */
export async function callArena({
  apiKey = process.env.ARENA_API_KEY,
  model,
  messages,
  maxTokens = 3000,
  temperature,
  tag = '',
  runId = null,
  ledgerPath,
  budgetUsd = DEFAULT_BUDGET_USD,
  budgetScope = 'all',
  timeoutMs = 240000,
  fetchImpl = fetch,
} = {}) {
  if (!apiKey || !String(apiKey).trim()) throw new Error('ARENA_API_KEY 환경변수가 없습니다.');
  if (!model) throw new Error('model required');
  if (!Array.isArray(messages) || !messages.length) throw new Error('messages required');

  const before = ledgerPath ? await readLedger(ledgerPath) : { totalCostUsd: 0, calls: [] };
  const spentBefore = budgetScope === 'run'
    ? +(before.calls || []).filter((e) => e && e.run_id === runId).reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6)
    : before.totalCostUsd;
  if (spentBefore >= budgetUsd) {
    throw new BudgetExceededError(`Arena 예산 상한 도달: 누적 $${spentBefore.toFixed(4)} ≥ 상한 $${budgetUsd.toFixed(2)} (scope=${budgetScope})`);
  }
  const payload = { model, messages, max_tokens: Math.max(64, Math.min(16384, Number(maxTokens) || 3000)) }; // 2026-12-29: claude-opus-5-6 이 사고(thinking) 토큰까지 completion 에 포함해 8,192 로 잘리던 문제 — 상한 16,384 로 확대
  if (typeof temperature === 'number') payload.temperature = temperature;

  let attempts = 0, status = 0, raw = '', json = null;
  let useResponseFormat = true;
  while (attempts < 4) {
    attempts++;
    const body = { ...payload };
    if (useResponseFormat) body.response_format = { type: 'json_object' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(ARENA_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(apiKey).trim()}`, 'User-Agent': UA, Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      status = res.status;
      raw = await res.text().catch(() => '');
    } catch (e) {
      status = 0; raw = String(e?.message || e);
      if (attempts < 4) { await new Promise((r) => setTimeout(r, 2000)); continue; }
      break;
    } finally { clearTimeout(timer); }

    if (status === 402) throw new CreditsExhaustedError(`Arena 크레딧 소진(402): ${raw.slice(0, 300)}`);
    if (status === 429) {
      const wait = Math.min(40, 5 * attempts);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (status === 400 && useResponseFormat && /response_format|output_config|json_object|additionalProperties|temperature/i.test(raw)) {
      useResponseFormat = false;
      continue;
    }
    if (status >= 500) { await new Promise((r) => setTimeout(r, 2500)); continue; }
    if (status === 200) { try { json = JSON.parse(raw); } catch { json = null; } }
    break;
  }
  if (status !== 200 || !json) throw new Error(`Arena HTTP ${status}: ${String(raw).slice(0, 400)}`);

  const choice = (json.choices || [{}])[0] || {};
  let content = choice.message?.content ?? '';
  if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  const usage = json.usage || {};
  const cost = Number.isFinite(Number(usage.cost)) ? Number(usage.cost) : 0;
  const cumulative = +(before.totalCostUsd + cost).toFixed(6);
  const budgetUsed = +(spentBefore + cost).toFixed(6);
  const entry = {
    ts: new Date().toISOString(), tag, run_id: runId,
    requested_model: model, returned_model: json.model || model, status, attempts,
    finish_reason: choice.finish_reason || null,
    prompt_tokens: usage.prompt_tokens ?? null, completion_tokens: usage.completion_tokens ?? null,
    reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? null,
    cost_usd: cost, cumulative_usd: cumulative, budget_cap_usd: budgetUsd, budget_remaining_usd: +(budgetUsd - budgetUsed).toFixed(6),
    budget_scope: budgetScope, budget_used_usd: budgetUsed,
    content_chars: content.length,
  };
  if (ledgerPath) {
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    await appendFile(ledgerPath, JSON.stringify(entry) + '\n');
    if (budgetUsed > budgetUsd) throw new BudgetExceededError(`Arena 예산 초과: 누적 $${budgetUsed.toFixed(4)} > 상한 $${budgetUsd}`);
  }
  return { content, usage, cost, cumulative, model: json.model || model, finishReason: choice.finish_reason || null, entry };
}

/** 코드블록·앞뒤 잡문이 섞인 JSON 문자열에서 첫 JSON 값 추출 */
export function parseJsonLoose(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  try { return JSON.parse(t); } catch { /* 다음 시도 */ }
  const candidates = [t.indexOf('{'), t.indexOf('[')].filter((i) => i >= 0).sort((a, b) => a - b);
  if (!candidates.length) throw new Error('JSON 없음: ' + t.slice(0, 200));
  const sliced = t.slice(candidates[0]);
  // 균형 잡힌 첫 객체/배열만 잘라 파싱
  const open = sliced[0], close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = 0; i < sliced.length; i++) {
    const ch = sliced[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) return JSON.parse(sliced.slice(0, i + 1)); }
  }
  return JSON.parse(sliced);
}

/** 예산 확인(호출 전) */
export async function budgetStatus(ledgerPath, budgetUsd = DEFAULT_BUDGET_USD) {
  const l = await readLedger(ledgerPath);
  return { spentUsd: l.totalCostUsd, capUsd: budgetUsd, remainingUsd: +(budgetUsd - l.totalCostUsd).toFixed(4), calls: l.count, byModel: l.byModel };
}
