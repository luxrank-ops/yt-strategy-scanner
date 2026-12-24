// ==========================================
// [yt-strategy-extractor] Cloudflare Worker 진입점 (v19.9)
// 1. 핵심 v19.9 분석 엔진(./src/index.js)을 기본 export로 연결합니다.
// 2. 기존 v3 서버에 존재하던 Durable Object(AnalyzerMemory) 데이터를
//    단 1바이트도 잃지 않고 안전하게 보존하며, 홍콩 등 미지원 Edge PoP 발생 시
//    미국(wnam/enam) 지역에서 Gemini API를 대리 호출하는 보안 프록시(/proxy-gemini)를 제공합니다.
// ==========================================

export { default } from './src/index.js';

export class AnalyzerMemory {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    // 미국 리전(wnam/enam) 보안 Gemini 프록시 (기존 스토리지에는 일절 접근하지 않음)
    if (url.pathname === '/proxy-gemini' && request.method === 'POST') {
      try {
        const apiKey = this.env?.GEMINI_API_KEY || '';
        if (!apiKey) {
          return new Response(JSON.stringify({ error: 'missing_gemini_key' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        }
        const payload = await request.json();
        const model = String(payload?.model || 'gemini-2.5-flash').replace(/[^a-zA-Z0-9._-]/g, '');
        const timeoutMs = Math.min(25000, Math.max(4000, Number(payload?.timeoutMs) || 20000));
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify(payload?.body || {}),
            signal: ctrl.signal,
          });
          const bodyText = await res.text().catch(() => '');
          return new Response(bodyText, {
            status: res.status,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        return new Response(
          JSON.stringify({ error: 'proxy_failed', message: String(e?.message || e).slice(0, 240) }),
          { status: 502, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
        );
      }
    }

    return new Response(
      JSON.stringify({ ok: true, preserved: true, note: 'Legacy AnalyzerMemory preserved safely' }),
      { headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  }
}
