// ==========================================
// [yt-strategy-extractor] Cloudflare Worker 진입점 (v7.1)
// 1. 핵심 v7.1 분석 엔진(./src/index.js)을 기본 export로 연결합니다.
// 2. 기존 v3 서버에 존재하던 Durable Object(AnalyzerMemory) 데이터를
//    단 1바이트도 잃지 않고 안전하게 보존하기 위한 클래스를 함께 export합니다.
// ==========================================

export { default } from './src/index.js';

export class AnalyzerMemory {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch() {
    return new Response(
      JSON.stringify({ ok: true, preserved: true, note: 'Legacy AnalyzerMemory preserved safely' }),
      { headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  }
}
