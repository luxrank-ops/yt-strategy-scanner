// src/toss-adapter.js — nbsp1221/tossinvest-openapi 어댑터 (OAuth2 Client Credentials)
// TOSS_MODE === 'live' && TOSS_CLIENT_ID && TOSS_CLIENT_SECRET 조건일 때만 활성 시도.
// PARTNER 자격 대기 중이거나 미설치/실패 시 자동으로 yahoo-finance-live 폴백.

let cachedSdk = undefined;

async function loadTossSdk() {
  if (cachedSdk !== undefined) return cachedSdk;
  try {
    const mod = await import('tossinvest-openapi');
    cachedSdk = mod?.default || mod || null;
  } catch {
    cachedSdk = null;
  }
  return cachedSdk;
}

export function getTossStatus(env) {
  const hasCredentials = Boolean(env?.TOSS_CLIENT_ID && env?.TOSS_CLIENT_SECRET);
  const requestedLive = String(env?.TOSS_MODE || '').trim().toLowerCase() === 'live';
  return {
    hasTossCredentials: hasCredentials,
    tossMode: requestedLive && hasCredentials ? 'live-requested' : 'yahoo-fallback',
    activeDataSource: requestedLive && hasCredentials ? 'tossinvest-openapi' : 'yahoo-finance-live',
  };
}

export async function fetchBarsViaToss(item, env) {
  const status = getTossStatus(env);
  if (status.tossMode !== 'live-requested') return null;

  const sdk = await loadTossSdk();
  if (!sdk || typeof sdk.createClient !== 'function') {
    return null; // 패키지 미설치 시 조용히 Yahoo Finance 폴백
  }
  try {
    const client = sdk.createClient({
      clientId: env.TOSS_CLIENT_ID,
      clientSecret: env.TOSS_CLIENT_SECRET,
    });
    if (typeof client?.market?.getDailyCandles !== 'function') return null;
    const raw = await client.market.getDailyCandles({ symbol: item.code, count: 60 });
    if (!Array.isArray(raw) || !raw.length) return null;
    return {
      meta: { regularMarketPrice: Number(raw[raw.length - 1].close) || undefined },
      bars: raw.map((b) => ({
        date: String(b.date || '').slice(0, 10),
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        vol: Number(b.volume ?? b.vol ?? 0) || 0,
      })),
      source: 'tossinvest-openapi',
    };
  } catch {
    return null;
  }
}
