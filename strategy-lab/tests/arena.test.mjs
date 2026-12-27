// strategy-lab/tests/arena.test.mjs — Arena 클라이언트(모의 fetch)·예산 원장·JSON 파서
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callArena, readLedger, budgetStatus, parseJsonLoose, BudgetExceededError, CreditsExhaustedError } from '../src/arena.mjs';

const tmpLedger = () => path.join(os.tmpdir(), `arena-test-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);

function mockFetch(responses) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return { status: r.status, ok: r.status === 200, text: async () => JSON.stringify(r.body) };
  };
  fn.calls = calls;
  return fn;
}

test('정상 호출 → 응답 파싱 + ledger에 비용·누적 기록(키는 로그에 없음)', async () => {
  const ledgerPath = tmpLedger();
  const fetchImpl = mockFetch([{ status: 200, body: { model: 'claude-opus-5-6', choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.0123 } } }]);
  const res = await callArena({ apiKey: 'sk-test-secret', model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'hi' }], maxTokens: 200, tag: 't1', runId: 'r1', ledgerPath, budgetUsd: 5, fetchImpl });
  assert.equal(res.content, '{"ok":true}');
  assert.equal(res.cost, 0.0123);
  assert.equal(fetchImpl.calls[0].url, 'https://api.arena.ai/v1/chat/completions');
  assert.equal(fetchImpl.calls[0].auth, 'Bearer sk-test-secret');
  const raw = await readFile(ledgerPath, 'utf8');
  assert.ok(!raw.includes('sk-test-secret'));
  const e = JSON.parse(raw.trim());
  assert.equal(e.cost_usd, 0.0123);
  assert.equal(e.cumulative_usd, 0.0123);
  assert.equal(e.budget_cap_usd, 5);
  const st = await budgetStatus(ledgerPath, 5);
  assert.equal(st.calls, 1);
  assert.ok(Math.abs(st.remainingUsd - (5 - 0.0123)) < 1e-6);
  await rm(ledgerPath, { force: true });
});

test('예산 상한 초과 시 호출 전 차단(BudgetExceededError)', async () => {
  const ledgerPath = tmpLedger();
  await writeFile(ledgerPath, JSON.stringify({ requested_model: 'm', cost_usd: 5.0 }) + '\n');
  const fetchImpl = mockFetch([{ status: 200, body: {} }]);
  await assert.rejects(() => callArena({ apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'x' }], ledgerPath, budgetUsd: 5, fetchImpl }), BudgetExceededError);
  assert.equal(fetchImpl.calls.length, 0);
  await rm(ledgerPath, { force: true });
});

test('402 크레딧 소진 → 재시도 없이 CreditsExhaustedError', async () => {
  const ledgerPath = tmpLedger();
  const fetchImpl = mockFetch([{ status: 402, body: { error: 'insufficient credits' } }]);
  await assert.rejects(() => callArena({ apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'x' }], ledgerPath, budgetUsd: 5, fetchImpl }), CreditsExhaustedError);
  assert.equal(fetchImpl.calls.length, 1);
  await rm(ledgerPath, { force: true });
});

test('Anthropic response_format 400 → response_format 제거 후 1회 재시도', async () => {
  const ledgerPath = tmpLedger();
  const fetchImpl = mockFetch([
    { status: 400, body: { error: 'response_format additionalProperties must be false' } },
    { status: 200, body: { model: 'claude-opus-5-6', choices: [{ message: { content: '{"ok":1}' }, finish_reason: 'stop' }], usage: { cost: 0.001 } } },
  ]);
  const res = await callArena({ apiKey: 'k', model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'x' }], ledgerPath, budgetUsd: 5, fetchImpl });
  assert.equal(res.content, '{"ok":1}');
  assert.equal(fetchImpl.calls.length, 2);
  assert.ok(fetchImpl.calls[0].body.response_format);
  assert.equal(fetchImpl.calls[1].body.response_format, undefined);
  await rm(ledgerPath, { force: true });
});

test('parseJsonLoose: 코드펜스·앞뒤 잡문·중첩 객체 처리', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('결과: {"a":{"b":[1,2,{"c":"}"}]}} 끝'), { a: { b: [1, 2, { c: '}' }] } });
  assert.deepEqual(parseJsonLoose('[{"x":1}]'), [{ x: 1 }]);
  assert.throws(() => parseJsonLoose('no json here'));
});

test('readLedger: 손상된 줄 무시 + 모델별 합산', async () => {
  const ledgerPath = tmpLedger();
  await mkdir(path.dirname(ledgerPath), { recursive: true });
  await writeFile(ledgerPath, [JSON.stringify({ requested_model: 'a', cost_usd: 0.1 }), 'not-json', JSON.stringify({ requested_model: 'b', cost_usd: 0.2 }), JSON.stringify({ requested_model: 'a', cost_usd: 0.05 })].join('\n') + '\n');
  const l = await readLedger(ledgerPath);
  assert.equal(l.count, 3);
  assert.ok(Math.abs(l.totalCostUsd - 0.35) < 1e-9);
  assert.equal(l.byModel.a, 0.15);
  assert.equal(l.byModel.b, 0.2);
  await rm(ledgerPath, { force: true });
});

test('키 없으면 호출 거부', async () => {
  await assert.rejects(() => callArena({ apiKey: '', model: 'm', messages: [{ role: 'user', content: 'x' }] }), /ARENA_API_KEY/);
});
