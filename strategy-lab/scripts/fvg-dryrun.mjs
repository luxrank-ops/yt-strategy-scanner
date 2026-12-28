// strategy-lab/scripts/fvg-dryrun.mjs — FVG 16:00 KST 리포트 v2 실데이터 dry-run
// - 실제 Worker 코드(스캐너 + 추출기 cron)를 Node에서 그대로 실행하고,
//   LIVE KV 쓰기·텔레그램 발송·Gemini 호출은 하지 않는다(인메모리 KV + notifyTelegram:false).
// - 실행 시각 기준 확정 일봉만 사용(장중 부분 봉은 fvg-smc dropUnclosedDailyBars가 자동 제거).
// - 전일 비교용으로 라이브 /api/fvg-report/latest 의 어제 리포트를 읽기 전용으로 가져와 메모리 KV에만 심는다.
//
// 사용:
//   node strategy-lab/scripts/fvg-dryrun.mjs [--out /workspace/reports/fvg-16kst-v2-2026-12-28]
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import scannerWorker from '../../workers/toss-strategy-scanner/index.js';
import { generateAndStoreFvgDailyReport } from '../../workers/yt-strategy-extractor/src/fvg-report-cron.js';
import { formatFvgTelegramReport } from '../../workers/yt-strategy-extractor/src/fvg-report-format.js';
import { rankFvgItems } from '../../workers/toss-strategy-scanner/src/fvg-winrate.js';

const EXTRACTOR_BASE = 'https://yt-strategy-extractor.luxrank.workers.dev';
const DEFAULT_OUT = '/workspace/reports/fvg-16kst-v2-2026-12-28';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2); const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[k] = true; else { out[k] = next; i++; }
  }
  return out;
}

function memoryKv(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, String(v)); },
  };
}

function fmtMoney(v, market) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  return market === 'US' ? '$' + n.toFixed(2) : Math.round(n).toLocaleString('ko-KR') + '원';
}

function rankingTable(items) {
  const rows = rankFvgItems(items, 'composite');
  const lines = [];
  lines.push('# 실데이터 dry-run — FVG v2 종목별 실측 승률 랭킹 (2026-12-28 16:00 KST 기준)');
  lines.push('');
  lines.push('정렬: 표본 N≥10 그룹 우선 → 종합 점수(기댓값·승률·Wilson·표본) → 소표본은 뒤.');
  lines.push('');
  lines.push('| # | 종목(코드) | 시장 | 상태 | 변화 | 등급 | 실측 승률(W/N) | 기댓값% | 기대R | PF | Wilson 하한% | 이론 BE% | 경험 BE% | 분기선 대비%p | 표본 | 배지 | 종합점수 | 50% 지정가 | 손절 | 비용 후 R:R |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  rows.forEach((it, i) => {
    const s = it.winRateStats || {};
    const p = it.plan || {};
    const mkt = it.market === 'US' ? 'US' : 'KR';
    const wr = s.sampleSize != null ? `${s.winRatePct != null ? s.winRatePct + '%' : '-'} (${s.wins}/${s.sampleSize})` : '-';
    lines.push([
      i + 1,
      `${String(it.name).replace(/\|/g, '/')}(${it.code})`,
      mkt,
      it.status,
      it.changeStatus || '-',
      it.qualityTier || it.tier || '-',
      wr,
      s.expectancyPct != null ? (s.expectancyPct >= 0 ? '+' : '') + s.expectancyPct : '-',
      s.expectancyR != null ? (s.expectancyR >= 0 ? '+' : '') + s.expectancyR : '-',
      s.profitFactor != null ? s.profitFactor : '-',
      s.wilsonLowerPct != null ? s.wilsonLowerPct : '-',
      s.breakEvenWinRatePct != null ? s.breakEvenWinRatePct : '-',
      s.empiricalBreakEvenWinRatePct != null ? s.empiricalBreakEvenWinRatePct : '-',
      s.winRateEdgePct != null ? (s.winRateEdgePct >= 0 ? '+' : '') + s.winRateEdgePct : '-',
      s.sampleSize != null ? s.sampleSize : '-',
      s.badge || '-',
      s.rankScore != null ? s.rankScore : '—',
      fmtMoney(p.entryMidpoint, mkt),
      fmtMoney(p.stopLoss, mkt),
      p.rrAfterCost != null ? p.rrAfterCost : '-',
    ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
  });
  lines.push('');
  lines.push('※ 시리즈 표본은 5년 일봉에서 같은 3단계 FVG 규칙 + 50% 중앙가 7봉 TTL + 종가 손절 + 0.9R 50% 분할·본절 + 2.0R + 최대 22봉으로 측정한 완결 거래만 N. 왕복비용 KR 0.41%/US 0.23% 차감. 유니버스가 현재 주도주 고정이라 생존·선택편향이 있고 N≥10은 최소 기준일 뿐 통계적 유의성 보장이 아니다. 투자 권유 아님.');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(args.out || DEFAULT_OUT);
  await mkdir(outDir, { recursive: true });

  // 전일 비교용(읽기 전용) — 라이브 최신 리포트(어제 16:00)를 메모리 KV에만 시드
  let prevReport = null;
  try {
    const r = await fetch(`${EXTRACTOR_BASE}/api/fvg-report/latest`, { headers: { 'User-Agent': 'fvg-dryrun/1.0' } });
    if (r.ok) { const d = await r.json(); prevReport = d.report || null; }
  } catch (e) {
    console.warn('[dryrun] prev report fetch 실패(무시):', String(e?.message || e));
  }
  const kvSeed = {};
  if (prevReport) kvSeed['fvg_daily_report_latest_v1'] = prevReport;

  const kv = memoryKv(kvSeed);
  const env = {
    LEARNING_KV: kv,
    SCANNER_SERVICE: {
      fetch: async (url, init) => scannerWorker.fetch(new Request(String(url).replace('https://scanner.internal', 'https://scanner.local'), init), {}),
    },
    // GEMINI_API_KEY 미주입 → 외부 Gemini 호출 없이 결정론 폴백 브리핑 사용
  };

  console.log('[dryrun] local worker scan 시작 (실데이터, LIVE KV/텔레그램/Gemini 무변경)…');
  const t0 = Date.now();
  const res = await generateAndStoreFvgDailyReport(env, { trigger: 'manual', market: 'ALL', notifyTelegram: false });
  const report = res.report;
  console.log(`[dryrun] 완료 ${(Date.now() - t0) / 1000}s · scanned=${report.scannedCount} · prev=${report.previousDateKey}`);

  const telegram = formatFvgTelegramReport(report);
  const ranking = rankingTable(report.items || []);
  const stamp = report.dateKey || new Date().toISOString().slice(0, 10);
  const files = {
    report: path.join(outDir, `dryrun-report-${stamp}.json`),
    telegram: path.join(outDir, `dryrun-telegram-${stamp}.txt`),
    ranking: path.join(outDir, `dryrun-ranking-${stamp}.md`),
  };
  await writeFile(files.report, JSON.stringify(report, null, 2));
  await writeFile(files.telegram, telegram);
  await writeFile(files.ranking, ranking + '\n');

  console.log('\n===== 결론 =====');
  console.log(JSON.stringify(report.conclusion, null, 1));
  console.log('\n===== 시장 국면 =====');
  console.log(JSON.stringify({ overall: report.regime?.overall, KR: report.regime?.KR?.label, US: report.regime?.US?.label }, null, 1));
  console.log('\n===== 데이터 무결성 =====');
  console.log(JSON.stringify(report.dataIntegrity, null, 1));
  console.log('\n===== 랭킹(상위 12) =====');
  console.log(ranking.split('\n').slice(0, 20).join('\n'));
  console.log('\n===== 텔레그램 미리보기 =====');
  console.log(telegram);
  console.log(`\n[dryrun] 저장: ${files.report}\n         ${files.telegram}\n         ${files.ranking}`);
}

main().catch((e) => { console.error('[dryrun] 실패:', String(e?.message || e)); process.exit(1); });
