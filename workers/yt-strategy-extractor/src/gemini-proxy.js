// ============================================================================
// [yt-strategy-extractor] Gemini API 지역 차단 자동 우회 공통 모듈 (v19.9)
// - Cloudflare Edge가 홍콩(HKG) 등 Gemini 미지원 PoP로 라우팅되어
//   HTTP 400 "User location is not supported for the API use."가 발생하면
//   미국 서부(wnam) -> 미국 동부(enam) Durable Object로 즉시 자동 우회합니다.
// - API 키는 URL 쿼리가 아닌 x-goog-api-key 헤더로만 안전하게 전달합니다.
// ============================================================================

export const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
];

const REGION_BLOCK_RE = /User location is not supported|FAILED_PRECONDITION/i;

async function fetchDirectWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callViaRegionalDO(env, regionHint, doName, model, bodyObj, timeoutMs) {
  if (!env?.ANALYZER_MEMORY) return null;
  const id = env.ANALYZER_MEMORY.idFromName(doName);
  const stub = env.ANALYZER_MEMORY.get(id, { locationHint: regionHint });
  return await stub.fetch('https://gemini-proxy.internal/proxy-gemini', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, body: bodyObj, timeoutMs }),
  });
}

/**
 * Gemini generateContent 안전 호출기
 * - 1차: 현재 Edge에서 직결 시도 (한국 ICN 등 지원 PoP에서는 최저 지연)
 * - 2차: 지역 차단(400 User location is not supported) 감지 시 미국 서부(wnam) DO 자동 우회
 * - 3차: 필요 시 미국 동부(enam) DO 2차 우회
 */
export async function fetchGeminiSafe(env, model, bodyObj, timeoutMs = 20000) {
  const apiKey = env?.GEMINI_API_KEY || '';
  if (!apiKey) {
    return { ok: false, status: 503, text: 'GEMINI_API_KEY가 설정되지 않았습니다.', route: 'none' };
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  // 1차: 직접 호출
  const res = await fetchDirectWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(bodyObj),
  }, timeoutMs);

  const txt = await res.text().catch(() => '');
  if (res.ok) {
    return { ok: true, status: res.status, text: txt, route: 'direct' };
  }

  // 지역 차단(홍콩 PoP 등) 감지 시 미국 서부 -> 동부 Durable Object로 즉시 우회
  if (res.status === 400 && REGION_BLOCK_RE.test(txt) && env?.ANALYZER_MEMORY) {
    const regions = [
      { hint: 'wnam', name: 'gemini-us-west-proxy-v1' },
      { hint: 'enam', name: 'gemini-us-east-proxy-v1' },
    ];
    let lastStatus = res.status;
    let lastText = txt;
    for (const rg of regions) {
      try {
        const doRes = await callViaRegionalDO(env, rg.hint, rg.name, model, bodyObj, timeoutMs);
        if (!doRes) continue;
        const doTxt = await doRes.text().catch(() => '');
        if (doRes.ok) {
          return { ok: true, status: doRes.status, text: doTxt, route: `do-${rg.hint}` };
        }
        lastStatus = doRes.status;
        lastText = doTxt;
        if (!(doRes.status === 400 && REGION_BLOCK_RE.test(doTxt))) {
          return { ok: false, status: doRes.status, text: doTxt, route: `do-${rg.hint}` };
        }
      } catch (e) {
        lastText = String(e?.message || e);
      }
    }
    return { ok: false, status: lastStatus, text: lastText, route: 'do-failed' };
  }

  return { ok: false, status: res.status, text: txt, route: 'direct' };
}
