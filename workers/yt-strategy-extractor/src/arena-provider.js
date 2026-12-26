// ============================================================================
// [yt-strategy-extractor] Arena API (api.arena.ai) 테스트·옵션 공급자 (v19.10)
// - 기존 Gemini 기본 경로(env.GEMINI_API_KEY)는 그대로 유지한다.
//   이 모듈은 env.ARENA_API_KEY 가 등록된 경우에만 선택 라우트
//   POST /api/extract-strategy-arena (provider:'arena') 에서만 쓰인다.
// - Arena API 는 OpenAI 호환 POST https://api.arena.ai/v1/chat/completions 를 제공한다.
//   (Auth: Authorization: Bearer <key>. Anthropic 호환은 https://api.arena.ai + /v1/messages)
// - 요청 본문은 기존 Gemini generateContent 형식을 그대로 받아 OpenAI chat messages 로
//   변환해 보내고, 응답은 Gemini 응답 형식({candidates:[{content:{parts:[{text}]}}]})으로
//   되돌려 기존 callGemini/parseJsonLoose 가 수정 없이 읽도록 맞춘다.
// - 과금 방어: max_tokens 를 항상 보낸다(미지정 시 422 billing_unbounded_request).
//   Arena 는 선불 크레딧제이며 402(크레딧 소진)를 돌려주면 재시도하지 않는다.
// ============================================================================

export const ARENA_API_BASE = 'https://api.arena.ai/v1';

/** 라우터 모델. env.ARENA_MODEL 로 직접 모델 ID(예: gemini-3.8-flash, claude-haiku-5-5)를 지정한다. */
export const ARENA_DEFAULT_MODEL = 'arena-auto';
export const ARENA_MODELS = [ARENA_DEFAULT_MODEL];

export function hasArenaKey(env) {
  return Boolean(env && typeof env.ARENA_API_KEY === 'string' && env.ARENA_API_KEY.trim());
}

export function arenaModel(env) {
  return String((env && env.ARENA_MODEL) || ARENA_DEFAULT_MODEL).trim().slice(0, 120) || ARENA_DEFAULT_MODEL;
}

/** Gemini generateContent 요청 본문 → OpenAI Chat Completions 요청 본문 */
export function geminiBodyToChat(bodyObj, model) {
  const messages = [];
  const sysText = (bodyObj?.systemInstruction?.parts || [])
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (sysText) messages.push({ role: 'system', content: sysText });

  for (const c of Array.isArray(bodyObj?.contents) ? bodyObj.contents : []) {
    const role = c?.role === 'model' ? 'assistant' : 'user';
    const texts = [];
    const images = [];
    for (const p of Array.isArray(c?.parts) ? c.parts : []) {
      if (typeof p?.text === 'string' && p.text) texts.push(p.text);
      if (p?.inlineData?.data) {
        images.push(`data:${p.inlineData.mimeType || 'image/png'};base64,${p.inlineData.data}`);
      }
    }
    if (images.length) {
      const content = [];
      if (texts.length) content.push({ type: 'text', text: texts.join('\n') });
      for (const url of images) content.push({ type: 'image_url', image_url: { url } });
      messages.push({ role, content });
    } else {
      messages.push({ role, content: texts.join('\n') });
    }
  }

  const gc = bodyObj?.generationConfig || {};
  const maxTokens = Number(gc.maxOutputTokens);
  const out = {
    model,
    messages,
    max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.min(Math.round(maxTokens), 8192) : 2048,
  };
  if (typeof gc.temperature === 'number' && Number.isFinite(gc.temperature)) {
    out.temperature = Math.min(1, Math.max(0, gc.temperature));
  }
  if (gc.responseMimeType === 'application/json') {
    out.response_format = { type: 'json_object' };
  }
  return out;
}

/** OpenAI Chat Completions 응답 → Gemini generateContent 응답 형식 */
export function chatToGeminiBody(data) {
  const choice = data?.choices?.[0] || {};
  const content = choice?.message?.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
  }
  const usage = data?.usage || {};
  const promptTokens = Number(usage.prompt_tokens) || 0;
  const completionTokens = Number(usage.completion_tokens) || 0;
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        finishReason: choice?.finish_reason || null,
      },
    ],
    usageMetadata: {
      promptTokenCount: promptTokens,
      candidatesTokenCount: completionTokens,
      totalTokenCount: Number(usage.total_tokens) || promptTokens + completionTokens,
    },
    modelVersion: data?.model || '',
    arena: {
      model: data?.model || '',
      costUsd: usage?.cost ?? null,
      reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
      finishReason: choice?.finish_reason || null,
    },
  };
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Arena Chat Completions 호출기 (Gemini 형식 본문을 받아 Gemini 형식 텍스트를 돌려준다)
 * 반환: { ok, status, text, route }
 */
export async function fetchArenaSafe(env, model, bodyObj, timeoutMs = 20000) {
  const apiKey = String((env && env.ARENA_API_KEY) || '').trim();
  if (!apiKey) {
    return { ok: false, status: 503, text: 'ARENA_API_KEY가 설정되지 않았습니다.', route: 'none' };
  }
  const useModel = String(model || arenaModel(env)).trim() || ARENA_DEFAULT_MODEL;
  const payload = geminiBodyToChat(bodyObj, useModel);
  const url = `${ARENA_API_BASE}/chat/completions`;

  const post = async (bodyPayload) => {
    let res;
    try {
      res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(bodyPayload),
      }, timeoutMs);
    } catch (e) {
      const msg = String(e?.name === 'AbortError' ? 'timeout' : (e?.message || e));
      return { ok: false, status: 504, text: `Arena ${useModel} request failed: ${msg}`, route: 'arena-error' };
    }
    const raw = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text: raw, route: `arena:${useModel}` };
  };

  let res = await post(payload);
  // Anthropic 계열 모델은 response_format(json_object) → output_config.format.schema 변환 시
  // 'additionalProperties must be false' 400 을 돌려준다. 이 경우 response_format 없이 1회만 재시도한다.
  if (!res.ok && res.status === 400 && payload.response_format && /response_format|output_config\.format|json_object|additionalProperties/i.test(res.text)) {
    const retryPayload = { ...payload };
    delete retryPayload.response_format;
    res = await post(retryPayload);
  }

  const raw = res.text;
  if (!res.ok) {
    return { ok: false, status: res.status, text: String(raw || '').slice(0, 1200), route: `arena:${useModel}` };
  }
  try {
    const data = JSON.parse(raw);
    return { ok: true, status: res.status, text: JSON.stringify(chatToGeminiBody(data)), route: `arena:${useModel}` };
  } catch {
    return { ok: false, status: 502, text: `Arena ${useModel} invalid JSON response`, route: `arena:${useModel}` };
  }
}
