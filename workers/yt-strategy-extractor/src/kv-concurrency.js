// ============================================================================
// src/kv-concurrency.js — Workers KV 비원자성 방어 가드 (v22.3)
//
// Workers KV에는 조건부 쓰기(CAS)·트랜잭션이 없다. 그래서
//   - "조회 → 판단 → 쓰기" 사이에 다른 요청이 끼어드는 경쟁(동시 주문·동시 저장 덮어쓰기)이 생긴다.
//
// 최소 안전 설계:
//  1) 원자적 직렬화: 이미 배포된 Durable Object 바인딩(ANALYZER_MEMORY)의 전용 인스턴스
//     ('trade-coordinator-v1')를 락·직렬화 코디네이터로 사용한다. DO는 단일 스레드이므로
//     blockConcurrencyWhile 안에서 read-modify-write 가 원자적으로 직렬화된다.
//     → 새 DO 클래스/마이그레이션이 필요 없다(기존 클래스의 새 인스턴스 id).
//  2) DO 미바인딩 환경(KV 단독): 최선노력(best-effort) 락 — 소유자 nonce 를 기록하고
//     쓰기 후 잠시 뒤 재조회해 소유권이 유지되는지 검증한다. 경쟁 창을 좁히지만
//     KV의 최종 일관성 때문에 원자성을 보장하지는 못한다. 그래서 실전(live) 주문은
//     DO 코디네이터가 없으면 fail-closed 로 차단한다.
//  3) 상태 쓰기(보관함·자동매매 규칙·가상계좌): DO 락(가능 시) + strict read +
//     쓰기 직전 revision 재검증(낙관적 CAS, 쓰기 전 한 번 더 읽어 바뀌었으면 409).
// ============================================================================

const COORDINATOR_NAME = 'trade-coordinator-v1';
const DEFAULT_VERIFY_DELAY_MS = 60;

/** 결정적 64비트(2×32bit FNV-1a) 해시 — revision·지문 비교용(암호학적 용도 아님). */
export function hashText(text) {
  const s = String(text ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Durable Object 코디네이터 바인딩 존재 여부 */
export function hasCoordinator(env) {
  const ns = env && env.ANALYZER_MEMORY;
  return Boolean(ns && typeof ns.idFromName === 'function' && typeof ns.get === 'function');
}

async function coordinatorRequest(env, path, payload, timeoutMs = 3000) {
  if (!hasCoordinator(env)) return { ok: false, available: false, error: 'coordinator_not_bound' };
  let timer = null;
  try {
    const ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const id = env.ANALYZER_MEMORY.idFromName(COORDINATOR_NAME);
    const stub = env.ANALYZER_MEMORY.get(id);
    const res = await stub.fetch(`https://trade-coordinator.internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return { ok: false, available: true, error: `coordinator_http_${res.status}`, httpStatus: res.status };
    }
    // 409 lock_lost 같은 구조화된 거절도 본문의 error/held 를 그대로 전달한다.
    return { ...data, ok: res.ok && data.ok !== false, available: true, httpStatus: res.status };
  } catch (e) {
    return { ok: false, available: true, error: String(e?.message || e).slice(0, 120) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** DO 원자적 락 획득. 반환: { ok, available, acquired, existing?, revision?, error? } */
export async function claimCoordinatorLock(env, key, owner, ttlMs) {
  return coordinatorRequest(env, '/coordinator/claim', { key, owner, ttlMs });
}

export async function releaseCoordinatorLock(env, key, owner) {
  if (!hasCoordinator(env)) return;
  try { await coordinatorRequest(env, '/coordinator/release', { key, owner }); } catch { /* best-effort */ }
}

/** DO 락이 아직 내 소유(미만료)인지 확인한다(fencing — 만료 후 커밋 방지). */
export async function checkCoordinatorLock(env, key, owner) {
  return coordinatorRequest(env, '/coordinator/lock-check', { key, owner });
}

/** 상태 키별 마지막 커밋 revision 을 DO 에 기록한다(다른 지역 KV 지연 읽기 감지용). */
export async function recordStateRevision(env, key, owner, revision) {
  return coordinatorRequest(env, '/coordinator/state-record', { key, owner, revision });
}

/** 쓰기 직전 fencing(락 소유 확인) + 커밋 의도(pending revision) 원자 기록. baseRevision 은 이 요청이 검증한 KV revision. */
export async function stateCommitIntent(env, key, owner, revision, baseRevision = null) {
  return coordinatorRequest(env, '/coordinator/state-intent', { key, owner, revision, baseRevision });
}

/** KV put 이 실패해 취소된 커밋 의도(pending) 제거 — 내 소유인 경우만. */
export async function stateAbort(env, key, owner) {
  return coordinatorRequest(env, '/coordinator/state-abort', { key, owner });
}

/** DO 원자 멱등성 저널: 예약(begin) / 마감(finish). */
export async function idemBegin(env, key, owner, fingerprint, ttlMs, meta) {
  return coordinatorRequest(env, '/coordinator/idem-begin', { key, owner, fingerprint, ttlMs, meta });
}

export async function idemFinish(env, key, owner, state, patch = {}, expiresAt = null) {
  return coordinatorRequest(env, '/coordinator/idem-finish', { key, owner, state, patch, expiresAt });
}

/** KV 원문 strict 조회 — 키 부재 / 조회 실패 / JSON 손상을 구분한다. */
export async function readRawStrict(kv, key) {
  if (!kv || typeof kv.get !== 'function') {
    return { ok: true, exists: false, raw: null, value: null, revision: 'absent', hasStore: false };
  }
  let raw;
  try {
    raw = await kv.get(key);
  } catch (e) {
    return { ok: false, exists: false, raw: null, value: null, error: String(e?.message || e).slice(0, 120) };
  }
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, exists: false, raw: null, value: null, revision: 'absent', hasStore: true };
  }
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  try {
    return { ok: true, exists: true, raw: text, value: JSON.parse(text), revision: hashText(text), hasStore: true };
  } catch (e) {
    return { ok: false, exists: true, corrupt: true, raw: text, value: null, revision: hashText(text), error: 'invalid_json' };
  }
}

function lockRecordActive(rec, now, ttlMs) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.released === true) return false;
  const expiresAt = Number(rec.expiresAt) > 0
    ? Number(rec.expiresAt)
    : (Number(rec.ts) > 0 ? Number(rec.ts) + ttlMs : 0);
  return expiresAt > now;
}

/**
 * KV 최선노력 락(DO 미바인딩 시 폴백).
 * 조회 → 활성 락 확인 → 소유자 nonce 기록 → (settle) → 재조회로 소유권 확인.
 * KV에는 원자적 CAS가 없으므로 경쟁을 좁히는 완화책일 뿐 보장은 아니다.
 */
export async function claimKvLock(kv, key, owner, ttlMs, opts = {}) {
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return { ok: true, acquired: true, backend: 'none', atomicity: 'none' };
  }
  const now = Date.now();
  const first = await readRawStrict(kv, key);
  if (!first.ok) return { ok: false, acquired: false, backend: 'kv', error: 'lock_read_failed' };
  if (first.exists && lockRecordActive(first.value, now, ttlMs)) {
    return { ok: true, acquired: false, backend: 'kv', existing: first.value };
  }
  const record = { owner, ts: now, expiresAt: now + ttlMs, key };
  try {
    await kv.put(key, JSON.stringify(record));
  } catch (e) {
    return { ok: false, acquired: false, backend: 'kv', error: 'lock_write_failed' };
  }
  const delay = Number.isFinite(opts.verifyDelayMs)
    ? Math.max(0, Math.min(1000, opts.verifyDelayMs))
    : DEFAULT_VERIFY_DELAY_MS;
  if (delay > 0) await sleep(delay);
  const verify = await readRawStrict(kv, key);
  if (!verify.ok) return { ok: false, acquired: false, backend: 'kv', error: 'lock_verify_failed' };
  if (!verify.exists || !verify.value || verify.value.owner !== owner) {
    return { ok: true, acquired: false, backend: 'kv', lostRace: true, existing: verify.value || null };
  }
  return { ok: true, acquired: true, backend: 'kv', atomicity: 'best_effort' };
}

export async function releaseKvLock(kv, key, owner) {
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') return { ok: true };
  try {
    const cur = await readRawStrict(kv, key);
    if (cur.ok && cur.exists && cur.value && cur.value.owner === owner) {
      await kv.put(key, JSON.stringify({ owner, ts: 0, released: true, releasedAt: Date.now() }));
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/** 주문 락 해제 — DO가 있으면 DO, 없으면 KV 레코드를 해제 표시한다. */
export async function releaseOrderLock(env, key, owner) {
  if (hasCoordinator(env)) {
    await releaseCoordinatorLock(env, key, owner);
    return;
  }
  await releaseKvLock(env && env.LEARNING_KV, key, owner);
}

/**
 * 상태(JSON) read-modify-write 가드.
 *  - DO 락(가능 시)으로 같은 키의 직렬화를 보장.
 *  - strict read 로 조회 실패·JSON 손상을 구분.
 *  - 쓰기 직전 revision 을 다시 읽어 비교(낙관적 CAS) — 바뀌었으면 409 용 state_conflict.
 * mutate({ value, exists, raw, revision }) 은 아래 중 하나를 반환한다.
 *   - 쓰기: { write: true, value: <새 값>, ...부가 필드 }
 *   - 쓰기 없음(검증 실패 응답 등): { write: false, ...부가 필드 }
 * 반환: mutate 결과 + { guard: { lock, wrote, verified } } 또는 가드 오류
 *   { ok:false, error: 'state_busy'|'state_read_failed'|'state_corrupt'|'state_conflict'|'state_write_failed'|
 *     'state_store_unavailable'|'state_coordinator_unavailable'|'state_lock_lost' }
 *
 * 방어 순서(DO 바인딩 시):
 *  1. DO 락 획득(원자적) + DO 에 기록된 마지막 커밋 revision 수신
 *  2. KV strict 읽기 → revision 이 DO 마지막 커밋과 다르면(다른 지역 지연 읽기) 1회 재읽기 후 불일치면 충돌
 *  3. mutation → 쓰기 직전 KV revision 재검증(같은 지역 내 경쟁 감지)
 *  4. 쓰기 직전 DO lock-check(fencing — TTL 만료/교체된 소유자의 커밋 거부)
 *  5. KV put → DO 에 새 revision 기록(재시도 1회)
 */
export async function withStateMutation(env, key, fallback, mutate, opts = {}) {
  const kv = env && env.LEARNING_KV;
  const owner = `state-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let lockBackend = 'none';
  let lockRevision = null;
  let lockRevisionAt = null;
  let lockPending = null;
  let lockPendingAt = null;
  if (opts.useLock !== false && hasCoordinator(env)) {
    const ttl = Math.max(2000, Math.min(60000, Number(opts.lockTtlMs) || 10000));
    const waitMs = Math.max(0, Number(opts.lockWaitMs ?? 1200));
    const deadline = Date.now() + waitMs;
    for (;;) {
      const r = await claimCoordinatorLock(env, `state:${key}`, owner, ttl);
      if (r.ok && r.acquired) {
        lockBackend = 'do';
        lockRevision = r.revision !== undefined ? r.revision : null;
        lockRevisionAt = Number(r.revisionAt) > 0 ? Number(r.revisionAt) : null;
        lockPending = r.pending !== undefined ? r.pending : null;
        lockPendingAt = Number(r.pendingAt) > 0 ? Number(r.pendingAt) : null;
        break;
      }
      // [v22.3] DO 가 바인딩된데 호출이 실패하면 다른 요청이 락을 쥐고 있을 수 있으므로 fail-closed.
      if (!r.ok) return { ok: false, error: 'state_coordinator_unavailable', detail: r.error || '' };
      if (Date.now() >= deadline) {
        return { ok: false, error: 'state_busy', message: '같은 데이터를 다른 요청이 수정 중입니다. 잠시 후 다시 시도해 주세요.' };
      }
      await sleep(40);
    }
  }
  try {
    // [v22.3] 초기화처럼 손상 상태를 명시적으로 덮어쓰기로 복구하는 작업만 allowCorrupt 로 허용한다.
    const toCorruptSnap = (s) => ({ ok: true, exists: true, corrupt: true, raw: s.raw, value: null, revision: s.revision, hasStore: true });
    const snapRaw = await readRawStrict(kv, key);
    let snap = snapRaw.ok ? snapRaw : (snapRaw.corrupt && opts.allowCorrupt ? toCorruptSnap(snapRaw) : null);
    if (!snap) {
      return { ok: false, error: snapRaw.corrupt ? 'state_corrupt' : 'state_read_failed', detail: snapRaw.error || '' };
    }
    // DO 락(원자적)을 잡았는데 KV 읽기가 DO 의 최신 커밋/미확정 커밋 revision 과 다르면 다른 지역의 지연 읽기다 — 덮어쓰지 않는다.
    //  · pending 이 있으면 pending 만이 최신 후보다(이전 committed 를 허용하면 지연 읽기로 최신 변경이 유실된다).
    //  · 시간이 지났다는 이유로 불일치를 허용하지 않는다(fail-closed). 일관성 보장이 없는 KV 를 임의로 새 기준으로 채택하면 변경이 유실된다.
    if (lockBackend === 'do') {
      const accepted = lockPending ? [lockPending] : (lockRevision ? [lockRevision] : []);
      if (accepted.length && !accepted.includes(snap.revision)) {
        const rereadRaw = await readRawStrict(kv, key);
        const reread = rereadRaw.ok ? rereadRaw : (rereadRaw.corrupt && opts.allowCorrupt ? toCorruptSnap(rereadRaw) : null);
        if (!reread) {
          return { ok: false, error: rereadRaw.corrupt ? 'state_corrupt' : 'state_read_failed' };
        }
        if (accepted.includes(reread.revision)) {
          snap = reread;
        } else {
          return {
            ok: false,
            error: 'state_conflict',
            message: '다른 지역의 최신 변경이 아직 이 워커에 동기화되지 않았습니다. 잠시 후 새로고침하여 다시 시도해 주세요.',
          };
        }
      }
    }
    const baseValue = snap.exists ? snap.value : (typeof fallback === 'function' ? fallback() : fallback);
    const out = await mutate({ value: baseValue, exists: snap.exists, raw: snap.raw, revision: snap.revision });
    if (!out || out.write !== true) {
      return { ...(out || {}), guard: { lock: lockBackend, wrote: false, verified: false } };
    }
    if (!kv || typeof kv.put !== 'function') {
      return { ok: false, error: 'state_store_unavailable' };
    }
    const again = await readRawStrict(kv, key);
    if (!again.ok && !(opts.allowCorrupt && again.corrupt)) {
      return { ok: false, error: again.corrupt ? 'state_corrupt' : 'state_read_failed' };
    }
    if (again.revision !== snap.revision) {
      return {
        ok: false,
        error: 'state_conflict',
        message: '같은 데이터를 다른 요청이 먼저 수정했습니다. 최신 상태를 새로고침한 뒤 다시 시도해 주세요.',
      };
    }
    const serialized = out.serialized || JSON.stringify(out.value);
    const newRevision = hashText(serialized);
    // fencing + 커밋 의도(pending) 기록: 락 TTL 만료·교체된 소유자는 여기서 거부된다. state-record 가 실패해도
    // 다음 요청이 pending 과 일치하는 KV 를 보고 회복할 수 있어 영구 교착이 없다.
    if (lockBackend === 'do') {
      const intent = await stateCommitIntent(env, key, owner, newRevision, snap.revision);
      if (!intent.ok) {
        if (intent.error === 'lock_lost' || intent.held === false) {
          return { ok: false, error: 'state_lock_lost', message: '처리 중 락이 만료되어 다른 요청이 끼어들 수 있어 저장을 취소했습니다. 다시 시도해 주세요.' };
        }
        return { ok: false, error: 'state_coordinator_unavailable', detail: intent.error || '' };
      }
      if (!intent.held) {
        return { ok: false, error: 'state_lock_lost', message: '처리 중 락이 만료되어 다른 요청이 끼어들 수 있어 저장을 취소했습니다. 다시 시도해 주세요.' };
      }
    }
    try {
      await kv.put(key, serialized);
    } catch (e) {
      // put 실패로 쓰기가 취소됐으면 커밋 의도(pending)를 지워 다음 요청이 곧바로 진행할 수 있게 한다(best-effort).
      if (lockBackend === 'do') {
        try { await stateAbort(env, key, owner); } catch { /* 실패 시 유예 시간 후 회복 */ }
      }
      return { ok: false, error: 'state_write_failed', detail: String(e?.message || e).slice(0, 200) };
    }
    let revisionRecorded = false;
    if (lockBackend === 'do') {
      for (let attempt = 0; attempt < 3 && !revisionRecorded; attempt += 1) {
        const rec = await recordStateRevision(env, key, owner, newRevision);
        if (rec.ok) revisionRecorded = true;
      }
    }
    return { ...out, ok: out.ok !== false, guard: { lock: lockBackend, wrote: true, verified: true, revisionRecorded } };
  } finally {
    if (lockBackend === 'do') await releaseCoordinatorLock(env, `state:${key}`, owner);
  }
}
