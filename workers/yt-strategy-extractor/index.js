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

    // ── v22.3 원자적 락/직렬화 코디네이터 ──
    // 기존 배포된 DO 클래스를 그대로 쓰되, idFromName('trade-coordinator-v1') 전용 인스턴스에서만
    // 호출된다(레거시 스토리지와 키 프리픽스 'coord:' 분리). 새 클래스/마이그레이션 불필요.
    if (url.pathname.startsWith('/coordinator/') && request.method === 'POST') {
      return await this.handleCoordinator(request, url);
    }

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

  /**
   * [v22.3] KV 비원자성 방어 — DO 단일 스레드 + blockConcurrencyWhile 로 상태 전이를 직렬화한다.
   *  POST /coordinator/claim        { key, owner, ttlMs } → { ok, acquired, expiresAt?, existing?, revision? }
   *  POST /coordinator/release      { key, owner }          → { ok, released }
   *  POST /coordinator/peek         { key }                 → { ok, active, record }
   *  POST /coordinator/lock-check   { key, owner }          → { ok, held }
   *  POST /coordinator/state-record { key, owner, revision } → { ok, held }  (상태 키별 마지막 커밋 revision 기록)
   *  POST /coordinator/idem-begin   { key, owner, fingerprint, ttlMs, meta } → { ok, status: reserved|existing|conflict, existing? }
   *  POST /coordinator/idem-finish  { key, owner, state, patch, expiresAt }  → { ok, updated }
   */
  async handleCoordinator(request, url) {
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: 'invalid_json' }, 400); }
    const owner = String(body?.owner || '').trim().slice(0, 96);
    const storage = this.state?.storage;
    if (!storage || typeof storage.get !== 'function' || typeof storage.put !== 'function') {
      return json({ ok: false, error: 'coordinator_storage_unavailable' }, 503);
    }
    const runSerialized = async (fn) => {
      if (typeof this.state.blockConcurrencyWhile === 'function') {
        let out = null;
        await this.state.blockConcurrencyWhile(async () => { out = await fn(); });
        return out;
      }
      return await fn();
    };
    const maybeSweep = async () => {
      try {
        if (typeof storage.list !== 'function') return;
        const nowMs = Date.now();
        if (this._lastSweepAt && nowMs - this._lastSweepAt < 3600000) return;
        this._lastSweepAt = nowMs;
        const keys = [];
        for (const prefix of ['coord:', 'idem:', 'spend:']) {
          const listed = await storage.list({ prefix, limit: 100 });
          const entries = listed && typeof listed.entries === 'function' ? Array.from(listed.entries()) : [];
          for (const [k, v] of entries) {
            if (v && typeof v === 'object' && Number(v.expiresAt) > 0 && Number(v.expiresAt) < nowMs) keys.push(k);
          }
        }
        if (!keys.length) return;
        // [v22.3] 목록 조회 후 새 예약이 들어올 수 있으므로, 삭제는 직렬화 구간에서 현재 값을 다시 읽어
        // 여전히 만료된 경우에만 수행한다(신규 락·예약 삭제 방지).
        await runSerialized(async () => {
          const now2 = Date.now();
          for (const k of keys) {
            const cur = await storage.get(k);
            if (cur && typeof cur === 'object' && Number(cur.expiresAt) > 0 && Number(cur.expiresAt) < now2) {
              await storage.delete(k);
            }
          }
        });
      } catch { /* 정리는 best-effort */ }
    };
    const pathname = url.pathname;
    const isIdem = pathname === '/coordinator/idem-begin' || pathname === '/coordinator/idem-finish';
    const key = String(body?.key || '').trim();
    const keyRe = isIdem ? /^[A-Za-z0-9_.:-]{8,120}$/ : /^[A-Za-z0-9_:.\-|]{1,180}$/;
    if (!keyRe.test(key)) return json({ ok: false, error: 'invalid_key' }, 400);

    try {
      if (pathname === '/coordinator/claim') {
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const storageKey = 'coord:' + key;
        const ttlMs = Math.min(60000, Math.max(1000, Math.round(Number(body?.ttlMs) || 10000)));
        const result = await runSerialized(async () => {
          const now = Date.now();
          const existing = await storage.get(storageKey);
          if (existing && existing.expiresAt > now && existing.owner && existing.owner !== owner) {
            return { ok: true, acquired: false, existing: { owner: existing.owner, expiresAt: existing.expiresAt } };
          }
          const record = { owner, key, acquiredAt: now, expiresAt: now + ttlMs };
          await storage.put(storageKey, record);
          const out = { ok: true, acquired: true, expiresAt: record.expiresAt };
          // state 락이면 마지막 커밋 revision(+시각)·미확정 커밋(pending)을 함께 돌려준다.
          if (key.startsWith('state:')) {
            const sk = key.slice(6);
            const rev = await storage.get('srev:' + sk);
            if (rev && typeof rev === 'object') {
              out.revision = rev.revision || null;
              out.revisionAt = Number(rev.at) || null;
            } else {
              out.revision = rev === undefined ? null : rev;
              out.revisionAt = null;
            }
            const pend = await storage.get('spend:' + sk);
            // 10분이 지난 미확정 의도(put 실패+abort 실패의 이중 장애 고아)는 없는 것으로 본다.
            const pendActive = pend && typeof pend === 'object' && !(Number(pend.expiresAt) > 0 && Number(pend.expiresAt) < Date.now());
            out.pending = pendActive ? String(pend.revision || '') || null : null;
            out.pendingAt = pendActive && Number(pend.at) > 0 ? Number(pend.at) : null;
          }
          return out;
        });
        await maybeSweep();
        return json(result);
      }
      if (pathname === '/coordinator/release') {
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const storageKey = 'coord:' + key;
        const result = await runSerialized(async () => {
          const existing = await storage.get(storageKey);
          if (existing && existing.owner === owner) {
            await storage.delete(storageKey);
            return { ok: true, released: true };
          }
          return { ok: true, released: false };
        });
        return json(result);
      }
      if (pathname === '/coordinator/peek') {
        const existing = await storage.get('coord:' + key);
        const active = Boolean(existing && existing.expiresAt > Date.now());
        return json({ ok: true, active, record: existing || null });
      }
      if (pathname === '/coordinator/lock-check') {
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const result = await runSerialized(async () => {
          const lock = await storage.get('coord:' + key);
          return { ok: true, held: Boolean(lock && lock.owner === owner && lock.expiresAt > Date.now()) };
        });
        return json(result);
      }
      if (pathname === '/coordinator/state-intent') {
        // 쓰기 직전 fencing + 커밋 의도(pending) 기록을 한 번에 수행한다.
        //  · 이 요청이 검증한 baseRevision 이 직전 미확정 pending 과 같다면 그 pending 는 실제로 KV 에 반영된 것이다
        //    → 먼저 srev 로 승격한 뒤 새 pending 을 기록한다(이전 pending 유실 방지).
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const revision = String(body?.revision || '').trim().slice(0, 64);
        const baseRevision = String(body?.baseRevision || '').trim().slice(0, 64);
        if (!/^[A-Za-z0-9_]+$/.test(key) || !revision) return json({ ok: false, error: 'invalid_request' }, 400);
        const result = await runSerialized(async () => {
          const lock = await storage.get('coord:state:' + key);
          const now = Date.now();
          if (!lock || lock.owner !== owner || !(lock.expiresAt > now)) return { ok: false, error: 'lock_lost', held: false };
          const prevPend = await storage.get('spend:' + key);
          if (prevPend && typeof prevPend === 'object' && prevPend.revision && baseRevision && prevPend.revision === baseRevision) {
            await storage.put('srev:' + key, { revision: prevPend.revision, at: Number(prevPend.at) || now });
          }
          await storage.put('spend:' + key, { revision, owner, baseRevision: baseRevision || null, at: now, expiresAt: now + 600000 });
          return { ok: true, held: true };
        });
        return json(result, result.ok ? 200 : 409);
      }
      if (pathname === '/coordinator/state-abort') {
        // KV put 실패 등으로 쓰기가 취소된 경우, 내 소유의 커밋 의도(pending)만 제거한다.
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        if (!/^[A-Za-z0-9_]+$/.test(key)) return json({ ok: false, error: 'invalid_request' }, 400);
        const result = await runSerialized(async () => {
          const pend = await storage.get('spend:' + key);
          if (pend && typeof pend === 'object' && pend.owner === owner) {
            await storage.delete('spend:' + key);
            return { ok: true, cleared: true };
          }
          return { ok: true, cleared: false };
        });
        return json(result);
      }
      if (pathname === '/coordinator/state-record') {
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const revision = String(body?.revision || '').trim().slice(0, 64);
        if (!/^[A-Za-z0-9_]+$/.test(key) || !revision) return json({ ok: false, error: 'invalid_request' }, 400);
        const result = await runSerialized(async () => {
          const lock = await storage.get('coord:state:' + key);
          const now = Date.now();
          if (!lock || lock.owner !== owner || !(lock.expiresAt > now)) return { ok: false, error: 'lock_lost', held: false };
          await storage.put('srev:' + key, { revision, at: now });
          await storage.delete('spend:' + key);
          return { ok: true, held: true, revision };
        });
        return json(result, result.ok ? 200 : 409);
      }
      if (pathname === '/coordinator/idem-begin') {
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const storageKey = 'idem:' + key;
        const fingerprint = String(body?.fingerprint || '').trim().slice(0, 64);
        const ttlMs = Math.min(7 * 24 * 3600 * 1000, Math.max(5000, Math.round(Number(body?.ttlMs) || 86400000)));
        const meta = body?.meta && typeof body.meta === 'object' ? body.meta : {};
        const result = await runSerialized(async () => {
          const now = Date.now();
          const existing = await storage.get(storageKey);
          if (existing && Number(existing.expiresAt) > now) {
            if (existing.fingerprint && fingerprint && existing.fingerprint !== fingerprint) {
              return { ok: true, status: 'conflict', existing };
            }
            return { ok: true, status: 'existing', existing };
          }
          const record = {
            key, owner, fingerprint, state: 'PENDING',
            code: String(meta.code || '').slice(0, 20),
            market: String(meta.market || '').slice(0, 4),
            exchange: meta.exchange ? String(meta.exchange).slice(0, 8) : null,
            qty: String(meta.qty || '').slice(0, 20),
            price: String(meta.price || '').slice(0, 24),
            mode: String(meta.mode || '').slice(0, 12),
            source: String(meta.source || 'auto').slice(0, 10),
            createdAt: now,
            createdAtIso: new Date(now).toISOString(),
            updatedAt: now,
            expiresAt: now + ttlMs,
          };
          await storage.put(storageKey, record);
          return { ok: true, status: 'reserved', record };
        });
        await maybeSweep();
        return json(result);
      }
      if (pathname === '/coordinator/idem-finish') {
        if (!owner) return json({ ok: false, error: 'missing_owner' }, 400);
        const storageKey = 'idem:' + key;
        const state = String(body?.state || '').trim().toUpperCase();
        if (!/^[A-Z_]{2,16}$/.test(state)) return json({ ok: false, error: 'invalid_state' }, 400);
        const result = await runSerialized(async () => {
          const existing = await storage.get(storageKey);
          if (!existing || existing.owner !== owner) return { ok: true, updated: false };
          if (state === 'RELEASED') {
            await storage.delete(storageKey);
            return { ok: true, updated: true, deleted: true };
          }
          const now = Date.now();
          const next = { ...existing, state, updatedAt: now };
          const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {};
          if (patch.order && typeof patch.order === 'object' && !Array.isArray(patch.order)) next.order = patch.order;
          if (patch.message !== undefined) next.message = String(patch.message || '').slice(0, 240);
          const exp = Number(body?.expiresAt);
          if (Number.isFinite(exp) && exp > 0) next.expiresAt = exp;
          await storage.put(storageKey, next);
          return { ok: true, updated: true, record: next };
        });
        return json(result);
      }
      return json({ ok: false, error: 'not_found' }, 404);
    } catch (e) {
      return json({ ok: false, error: 'coordinator_failed', message: String(e?.message || e).slice(0, 160) }, 500);
    }
  }
}
