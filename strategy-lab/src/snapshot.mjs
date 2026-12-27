// strategy-lab/src/snapshot.mjs — 등록 매매법 스냅샷 로더·정규화기
// - 정본(canonical) 데이터는 라이브 Worker `GET /api/strategies` (LEARNING_KV saved_strategies).
// - 테스트/진화는 커밋된 스냅샷(기본: data/strategies-snapshot-2026-12-27.json)을 읽어 네트워크 0회로 재현한다.
// - 미니앱은 localStorage(기기 전용 항목)와 서버 보관함을 id 기준으로 합쳐 보여주므로
//   화면 건수와 서버 count가 다를 수 있다 → reconcileCounts()로 근거를 남긴다.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const DEFAULT_SNAPSHOT = path.join(LAB_ROOT, 'data', 'strategies-snapshot-2026-12-27.json');
export const LIVE_STRATEGIES_URL = 'https://yt-strategy-extractor.luxrank.workers.dev/api/strategies';

const KEEP_STRATEGY_FIELDS = [
  'name', 'sourceUrl', 'sourceVideoTitle', 'market', 'maRule', 'maRuleAlias',
  'rsiMin', 'rsiMax', 'volumeRatio', 'buyBandPct', 'stopLossPct', 'sellTargetPct', 'takeProfitPct',
  'timeframe', 'tradingStyle', 'isDayTrading', 'coreLogic', 'entryConditions', 'exitConditions',
  'avoidConditions', 'positionSizing', 'confidenceScore', 'missingInfo', 'conditionEvidence',
  'quantFilters', 'keyIndicators', 'riskManagement', 'keyRulesQuotes', 'paramMeta',
];

const round3 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) / 1000 : v);
const asNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[%\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const arr = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x.slice(0, 400) : x)).slice(0, 12) : []);

/** 저장 항목에서 감사·백테스트에 필요한 필드만 남긴다(자막 원문 등 장문은 제외). */
export function compactStrategyItem(item) {
  const s = item?.strategy && typeof item.strategy === 'object' ? item.strategy : {};
  const out = {};
  for (const k of KEEP_STRATEGY_FIELDS) {
    if (s[k] === undefined || s[k] === null) continue;
    const v = s[k];
    if (Array.isArray(v)) out[k] = k === 'missingInfo' ? v.slice(0, 8) : arr(v);
    else if (typeof v === 'string') out[k] = v.slice(0, 600);
    else if (typeof v === 'object') out[k] = v;
    else out[k] = v;
  }
  return {
    id: String(item.id || ''),
    name: String(item.name || out.name || '(이름 없음)').slice(0, 200),
    category: String(item.category || '').slice(0, 80),
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
    strategy: out,
  };
}

/** 스냅샷 파일 작성(라이브 응답 → 컴팩트 스냅샷). */
export async function writeSnapshotFromLive({ url = LIVE_STRATEGIES_URL, outPath = DEFAULT_SNAPSHOT, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`live strategies HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data.strategies) ? data.strategies : [];
  const strategies = list.map(compactStrategyItem);
  const snapshot = {
    meta: {
      source: url,
      fetchedAt: new Date().toISOString(),
      liveStorageCount: Number(data?.storage?.count ?? list.length),
      liveStorageBytes: Number(data?.storage?.bytes ?? 0),
      count: strategies.length,
      categories: data.categories || [],
      hash: sha256(JSON.stringify(strategies)),
      note: '라이브 Worker LEARNING_KV(saved_strategies) 스냅샷. 장문 자막(manualTranscript)은 제외.',
    },
    strategies,
  };
  await writeFile(outPath, JSON.stringify(snapshot));
  return snapshot;
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** 스냅샷/리스트에서 전략 정규화(플랫). */
export function normalizeStrategy(item, idx = 0) {
  const s = item?.strategy && typeof item.strategy === 'object' ? item.strategy : {};
  const num = (k, def) => {
    const n = asNum(s[k]);
    return n === null ? def : round3(n);
  };
  const tf = String(s.timeframe || '');
  const isDay = Boolean(s.isDayTrading) || /단타|분봉|스캘핑|5분|1분|시간봉|4시간/i.test(tf + ' ' + String(item?.name || ''));
  return {
    idx,
    id: String(item?.id || `strategy-${idx}`),
    name: String(item?.name || s.name || '(이름 없음)'),
    category: String(item?.category || ''),
    createdAt: item?.createdAt || null,
    updatedAt: item?.updatedAt || null,
    sourceUrl: String(s.sourceUrl || ''),
    sourceVideoTitle: String(s.sourceVideoTitle || ''),
    market: String(s.market || 'ALL').toUpperCase(),
    timeframe: tf,
    isDay,
    maRule: String(s.maRule || 'PRICE_NEAR_MA20').toUpperCase(),
    rsiMin: num('rsiMin', 0),
    rsiMax: num('rsiMax', 100),
    volumeRatio: num('volumeRatio', 1),
    buyBandPct: num('buyBandPct', 2),
    stopLossPct: num('stopLossPct', 0),
    sellTargetPct: num('sellTargetPct', 0),
    takeProfitPct: num('takeProfitPct', 0),
    confidenceScore: num('confidenceScore', null),
    quantFilters: s.quantFilters && typeof s.quantFilters === 'object' ? s.quantFilters : null,
    coreLogic: String(s.coreLogic || ''),
    entryConditions: Array.isArray(s.entryConditions) ? s.entryConditions : [],
    exitConditions: Array.isArray(s.exitConditions) ? s.exitConditions : [],
    avoidConditions: Array.isArray(s.avoidConditions) ? s.avoidConditions : [],
    missingInfo: Array.isArray(s.missingInfo) ? s.missingInfo : [],
    conditionEvidence: s.conditionEvidence && typeof s.conditionEvidence === 'object' ? s.conditionEvidence : null,
    hasParamMeta: Boolean(s.paramMeta && typeof s.paramMeta === 'object'),
    raw: s,
  };
}

export async function loadSnapshot(snapshotPath = DEFAULT_SNAPSHOT) {
  const raw = JSON.parse(await readFile(snapshotPath, 'utf8'));
  const items = Array.isArray(raw) ? raw : raw.strategies || [];
  return {
    meta: Array.isArray(raw) ? { count: items.length, hash: sha256(JSON.stringify(items)) } : raw.meta || {},
    strategies: items.map(normalizeStrategy),
    rawItems: items,
  };
}

/**
 * 서버 보관함 count와 화면(미니앱) 건수 불일치 설명.
 * 미니앱 syncLibraryFromServer()는 서버 목록을 localStorage에 id로 병합(서버에 없는 기기 전용 항목 유지).
 */
export function reconcileCounts({ serverCount, uiCount }) {
  const diff = Number(uiCount) - Number(serverCount);
  return {
    serverCount: Number(serverCount),
    uiCount: Number(uiCount),
    diff,
    explanation: diff === 0
      ? '서버 보관함과 화면 건수가 일치합니다.'
      : `화면(${uiCount}) - 서버(${serverCount}) = ${diff}. 미니앱은 기기 localStorage(scanner_saved_strategies)의 서버 미전송 항목을 id 기준으로 합쳐 표시하므로, 차이는 서버에 저장되지 않은 기기 전용 항목 수입니다.`,
    recommendation: diff > 0
      ? '기기 전용 항목을 서버로 올리려면 미니앱에서 해당 전략을 다시 저장(서버 POST 성공 확인)하거나, 기기 localStorage 내보내기 후 POST /api/strategies 로 일괄 동기화해야 합니다.'
      : '',
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? path.resolve(LAB_ROOT, args[outIdx + 1]) : DEFAULT_SNAPSHOT;
  const snap = await writeSnapshotFromLive({ outPath });
  console.log(JSON.stringify({ outPath, count: snap.meta.count, liveStorageCount: snap.meta.liveStorageCount, hash: snap.meta.hash }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
