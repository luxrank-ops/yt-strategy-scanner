// ============================================================================
// src/fvg-report-format.js — 16:00 KST FVG 3단계 구조 리포트 v2
//   전일 대비 신호 변화 분류(신규 도달/유지/무효화) · 결론 1줄 · 텔레그램 포맷(≤3800자)
// - 하위호환: v21.0 이전 스키마(regime/winRateStats/changeStatus 없음)도 안전하게 렌더한다.
// - 텔레그램은 parse_mode 없이 plain text 발송 → HTML/마크다운 주입 없음. 외부 문자열은 제어문자 제거·길이 제한.
// ============================================================================

export const TELEGRAM_MAX_CHARS = 3800;

const CHANGE_META = {
  NEW: { icon: '🆕', label: '신규 포착' },
  NEW_REACH: { icon: '🆕', label: '신규 도달' },
  MAINTAINED: { icon: '➖', label: '유지' },
  INVALIDATED: { icon: '🔴', label: '무효화' },
  EXPIRED: { icon: '⌛', label: '만료' },
  STOPPED: { icon: '🛑', label: '청산(손절/본절)' },
  TP2_DONE: { icon: '✅', label: '2R 달성' },
  TIME_EXIT: { icon: '⌛', label: '시간청산' },
  FILLED_OPEN: { icon: '📌', label: '체결 진행' },
  UNFILLED_SKIP: { icon: '⏭️', label: '미도달 철회' },
  UPDATED: { icon: '🔄', label: '갱신' },
  UNOBSERVED: { icon: '❔', label: '미관측' },
};

export function changeMeta(status) {
  return CHANGE_META[status] || { icon: '•', label: String(status || '') };
}

const ACTIVE = new Set(['RETEST_NOW', 'LIMIT_WAITING']);

function cleanText(s, max = 60) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function fmtPrice(v, market) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  if (market === 'US') return '$' + n.toFixed(2);
  return Math.round(n).toLocaleString('ko-KR') + '원';
}

/**
 * 전일 리포트와 비교해 changeStatus 부여 + signalChanges 요약.
 * - 전일 활성 종목이 오늘 목록에 없으면 무효화가 아니라 '미관측(unobserved)'으로 분리(Astra 지적 반영).
 */
export function classifyReportChanges(items, prevReport) {
  const list = Array.isArray(items) ? items : [];
  const prevItems = Array.isArray(prevReport?.items) ? prevReport.items : [];
  const prevMap = new Map();
  for (const p of prevItems) {
    if (p && p.code) prevMap.set(String(p.code), p);
  }
  const out = list.map((it) => {
    const prev = prevMap.get(String(it.code));
    let changeStatus = 'NEW';
    if (!prev) {
      if (it.status === 'RETEST_NOW') changeStatus = 'NEW_REACH';
      else if (it.status === 'LIMIT_WAITING') changeStatus = 'NEW';
      else if (it.status === 'INVALIDATED') changeStatus = 'INVALIDATED';
      else if (it.status === 'EXPIRED') changeStatus = 'EXPIRED';
      else if (it.status === 'STOPPED') changeStatus = 'STOPPED';
      else if (it.status === 'TP2_DONE') changeStatus = 'TP2_DONE';
      else if (it.status === 'TIME_EXIT') changeStatus = 'TIME_EXIT';
      else if (it.status === 'FILLED_OPEN') changeStatus = 'FILLED_OPEN';
      else if (it.status === 'UNFILLED_SKIP') changeStatus = 'UNFILLED_SKIP';
      else changeStatus = 'NEW';
    } else if (ACTIVE.has(it.status)) {
      if (it.status === 'RETEST_NOW' && prev.status !== 'RETEST_NOW') changeStatus = 'NEW_REACH';
      else if (String(prev.fvgBox?.formedDate || '') === String(it.fvgBox?.formedDate || '') && prev.fvgBox?.formedDate) changeStatus = 'MAINTAINED';
      else changeStatus = 'NEW';
    } else if (it.status === 'INVALIDATED') changeStatus = 'INVALIDATED';
    else if (it.status === 'EXPIRED') changeStatus = 'EXPIRED';
    else if (it.status === 'STOPPED') changeStatus = 'STOPPED';
    else if (it.status === 'TP2_DONE') changeStatus = 'TP2_DONE';
    else if (it.status === 'TIME_EXIT') changeStatus = 'TIME_EXIT';
    else if (it.status === 'FILLED_OPEN') changeStatus = 'FILLED_OPEN';
    else if (it.status === 'UNFILLED_SKIP') changeStatus = 'UNFILLED_SKIP';
    else changeStatus = 'UPDATED';
    const meta = changeMeta(changeStatus);
    return { ...it, changeStatus, changeLabel: meta.label, changeIcon: meta.icon };
  });

  const currentByCode = new Map(out.map((it) => [String(it.code), it]));
  const signalChanges = {
    newReach: out.filter((it) => it.changeStatus === 'NEW_REACH' || it.changeStatus === 'NEW').map(brief),
    maintained: out.filter((it) => it.changeStatus === 'MAINTAINED').map(brief),
    invalidated: out.filter((it) => ['INVALIDATED', 'STOPPED'].includes(it.changeStatus)).map(brief),
    expired: out.filter((it) => it.changeStatus === 'EXPIRED').map(brief),
    // 전일 활성 → 오늘 목록에 없음: 스캔 누락/순위 이탈일 수 있으므로 무효화와 분리
    unobserved: prevItems
      .filter((p) => p && ACTIVE.has(p.status) && !currentByCode.has(String(p.code)))
      .map((p) => ({ code: p.code, name: p.name, prevStatus: p.status, reason: '목록 밖·스캔 누락(무효화 아님)' })),
  };
  return { items: out, signalChanges };
}

function brief(it) {
  return { code: it.code, name: it.name, status: it.status, changeStatus: it.changeStatus, fvgDate: it.fvgBox?.formedDate || null };
}

export function buildConclusion(report) {
  const items = Array.isArray(report?.items) ? report.items : [];
  const active = items.filter((it) => ACTIVE.has(it.status));
  const verified = items.filter((it) => it.winRateStats?.badge === '검증 후보');
  const lowSample = active.filter((it) => it.winRateStats?.badge === '소표본 참고');
  const invalid = items.filter((it) => ['INVALIDATED', 'EXPIRED', 'STOPPED', 'TIME_EXIT'].includes(it.status));
  const newReach = items.filter((it) => it.changeStatus === 'NEW_REACH');
  const headline = verified.length > 0
    ? `검증 후보 ${verified.length}종목 포착 — 50% 지정가만 허용(추격 금지)`
    : (lowSample.length > 0
      ? `검증 통과 0종목 · 소표본 참고 ${lowSample.length}종목 — 관찰 위주, 소액만`
      : (active.length > 0
        ? `검증 후보 0종목 · 활성 후보 ${active.length}종목(통계 미검증) — 관망 권장`
        : '오늘은 진입 조건을 충족한 종목 없음 — 현금 보존 권장'));
  const counts = {
    verified: verified.length,
    lowSample: lowSample.length,
    active: active.length,
    invalidated: invalid.length,
    newReach: newReach.length,
    total: items.length,
  };
  return { headline, counts };
}

export function formatRegimeLine(regime) {
  if (!regime) return '';
  const o = regime.overall;
  if (!o || !o.count) return '';
  const kr = regime.KR && regime.KR.count ? `KR ${regime.KR.label}(${regime.KR.breadthMa60Pct}%)` : '';
  const us = regime.US && regime.US.count ? `US ${regime.US.label}(${regime.US.breadthMa60Pct}%)` : '';
  const parts = [kr, us].filter(Boolean).join(' · ');
  return `📊 시장 국면(스캔 유니버스): ${o.label} — MA60 위 ${o.breadthMa60Pct}% · ADX 중앙 ${o.adxMedian ?? '-'} · ATR 중앙 ${o.atrMedianPct ?? '-'}%${parts ? ` | ${parts}` : ''}`;
}

export function formatDataLine(di) {
  if (!di || !di.markets) return '';
  const kr = di.markets.KR || {}; const us = di.markets.US || {};
  const bits = [];
  if (kr.lastBarDate) bits.push(`KR ${kr.lastBarDate}${kr.stale ? '(지연)' : ''}`);
  if (us.lastBarDate) bits.push(`US ${us.lastBarDate}${us.stale ? '(지연)' : ''}`);
  return `🗂 데이터: 확정 일봉 ${di.scannedCount || 0}/${di.requestedCount || di.scannedCount || 0}종목 · ${bits.join(' · ')} · 부분봉 제외 ${di.partialDropped || 0}`;
}

function winRateLine(s) {
  if (!s || !s.sampleSize) return '실측 승률: 표본 없음(최근 5년 완결 셋업 0건)';
  const wr = s.sampleSize < 3 ? `표본 부족(${s.wins}/${s.sampleSize})` : `실측 승률 ${s.winRatePct}%(${s.wins}/${s.sampleSize})`;
  const exp = s.expectancyPct != null ? `${s.expectancyPct >= 0 ? '+' : ''}${s.expectancyPct}%` : '-';
  const pf = s.profitFactor != null ? s.profitFactor : '-';
  const edge = s.winRateEdgePct != null ? `${s.winRateEdgePct >= 0 ? '+' : ''}${s.winRateEdgePct}%p` : '-';
  return `${wr} · 기댓값 ${exp} · PF ${pf} · 분기선 대비 ${edge} · ${s.badge} (기댓값·PF=순% 기준, 분기선=경험 BE R 기준)`;
}

function topItemBlock(it, idx) {
  const mkt = it.market === 'US' ? 'US' : 'KR';
  const p = it.plan || {};
  const cm = changeMeta(it.changeStatus || (it.status === 'RETEST_NOW' ? 'NEW_REACH' : 'NEW'));
  const lines = [];
  const dist = it.fvgBox?.distToMidPct != null ? ` (지정가 대비 ${it.fvgBox.distToMidPct >= 0 ? '+' : ''}${it.fvgBox.distToMidPct}%)` : '';
  lines.push(`${idx + 1}. ${cleanText(it.name, 24)}(${cleanText(it.code, 12)}) · 등급 ${cleanText(it.qualityTier || it.tier || '-', 6)} · ${cm.icon} ${cm.label}${dist}`);
  lines.push(`   ↳ 진입 ${fmtPrice(p.entryMidpoint, mkt)} | 손절 ${fmtPrice(p.stopLoss, mkt)}(-${p.riskPct}%) | 비용 후 R:R ${p.rrAfterCost ?? '-'} | 손익분기 ${p.breakEvenWinRatePct ?? '-'}%`);
  lines.push(`   ↳ ${winRateLine(it.winRateStats)}`);
  if (it.invalidationText) lines.push(`   ⛔ 무효화: ${cleanText(it.invalidationText, 110)}`);
  if (it.counterpoint) lines.push(`   ⚠️ 반론: ${cleanText(it.counterpoint, 110)}`);
  return lines;
}

function verifiedCandidateBlock(it, idx) {
  const mkt = it.market === 'US' ? 'US' : 'KR';
  const p = it.plan || {};
  const s = it.winRateStats || {};
  return `${idx + 1}. ${cleanText(it.name, 24)}(${cleanText(it.code, 12)}) · 실측 ${s.winRatePct}%(${s.wins}/${s.sampleSize}) · Wilson하한 ${s.wilsonLowerPct}% · 기댓값 ${s.expectancyPct >= 0 ? '+' : ''}${s.expectancyPct}% · PF ${s.profitFactor ?? '-'} · 종합 ${s.rankScore}점 · ${fmtPrice(p.entryMidpoint, mkt)} 지정가`;
}

function truncateLines(lines, max) {
  const out = [];
  let len = 0;
  for (const line of lines) {
    const t = String(line);
    if (len + t.length + 1 > max) break;
    out.push(t);
    len += t.length + 1;
  }
  return out.join('\n');
}

/**
 * 16:00 KST 텔레그램 메시지 (≤3800자, plain text)
 * 결론 1줄 → 시장 국면 → 데이터 기준 → 핵심 Top → 실측 승률형 상위 후보 → 관망/무효화 → 안내
 */
export function formatFvgTelegramReport(report) {
  const r = report || {};
  const items = Array.isArray(r.items) ? r.items : [];
  const conclusion = r.conclusion || buildConclusion(r);
  const lines = [];

  lines.push(`🎯 [${r.generatedAtKst || r.dateKey || ''}] FVG 3단계 시장 구조 리포트 v2`);
  lines.push(`결론: ${conclusion.headline}`);
  lines.push(` · 검증 후보 ${conclusion.counts.verified} · 소표본 참고 ${conclusion.counts.lowSample} · 활성/관찰 ${conclusion.counts.active} · 무효화·만료 ${conclusion.counts.invalidated} · 신규 도달 ${conclusion.counts.newReach}`);
  const regLine = formatRegimeLine(r.regime);
  if (regLine) lines.push(regLine);
  const dataLine = formatDataLine(r.dataIntegrity);
  if (dataLine) lines.push(dataLine);
  lines.push('');

  // 핵심 Top: 활성 후보 중 통계적 우위가 있는 것(검증 후보 > 소표본 참고)만 — '우위 없음'은 Top에 넣지 않는다
  const active = items.filter((it) => ACTIVE.has(it.status));
  const badgeRank = (it) => { const b = it.winRateStats?.badge; return b === '검증 후보' ? 3 : (b === '소표본 참고' ? 2 : (b === '우위 없음' ? 1 : 0)); };
  const strongActive = active.filter((it) => badgeRank(it) >= 2);
  strongActive.sort((a, b) => {
    const br = badgeRank(b) - badgeRank(a);
    if (br !== 0) return br;
    const ra = a.changeStatus === 'NEW_REACH' ? 1 : 0;
    const rb = b.changeStatus === 'NEW_REACH' ? 1 : 0;
    if (rb !== ra) return rb - ra;
    const ea = Number(a.winRateStats?.expectancyPct ?? -999); const eb = Number(b.winRateStats?.expectancyPct ?? -999);
    if (eb !== ea) return eb - ea;
    return (Number(b.winRateStats?.rankScore) || -1) - (Number(a.winRateStats?.rankScore) || -1) || (Number(b.score) || 0) - (Number(a.score) || 0);
  });
  const tops = strongActive.slice(0, 3);
  if (tops.length) {
    lines.push('🔥 핵심 Top (통계적 우위 활성 후보 · 진입은 50% 지정가만 · 추격 금지)');
    tops.forEach((it, idx) => lines.push(...topItemBlock(it, idx)));
  } else {
    const refList = active.slice(0, 2).map((it) => `${cleanText(it.name, 16)}(${cleanText(it.code, 10)})`).join(', ');
    lines.push(`🔥 핵심 Top: 통계적 우위(기댓값>0) 활성 후보 없음 — 관망 권장${refList ? ` (구조 참고: ${refList} · 통계 미검증)` : ''}`);
  }
  lines.push('');

  // 실측 승률형 상위 후보: badge==='검증 후보'만
  const verified = items.filter((it) => it.winRateStats?.badge === '검증 후보')
    .sort((a, b) => (Number(b.winRateStats?.rankScore) || 0) - (Number(a.winRateStats?.rankScore) || 0))
    .slice(0, 3);
  lines.push('🎯 실측 승률형 상위 후보 (표본 N≥10 · 기댓값>0 · Wilson 하한>실측 손익분기)');
  if (verified.length) {
    verified.forEach((it, idx) => lines.push(verifiedCandidateBlock(it, idx)));
  } else {
    lines.push('오늘 기준 충족 종목 없음 — 소표본/기댓값 미달로 관망 권장');
  }
  lines.push('');

  // 관망/대기 · 무효화 요약
  const waiting = items.filter((it) => it.status === 'LIMIT_WAITING');
  const maintained = items.filter((it) => it.changeStatus === 'MAINTAINED').length;
  if (waiting.length || active.length) {
    const names = waiting.slice(0, 4).map((it) => cleanText(it.name, 16)).join(', ');
    lines.push(`👀 지정가 대기 ${waiting.length}종목(유지 ${maintained})${names ? ` — ${names}${waiting.length > 4 ? ' 외' : ''}` : ''}`);
  }
  const inv = items.filter((it) => ['INVALIDATED', 'EXPIRED', 'STOPPED', 'TIME_EXIT'].includes(it.status));
  const invNames = inv.slice(0, 4).map((it) => `${cleanText(it.name, 16)}(${changeMeta(it.changeStatus || (it.status === 'INVALIDATED' ? 'INVALIDATED' : it.status === 'EXPIRED' ? 'EXPIRED' : 'STOPPED')).label})`).join(', ');
  lines.push(inv.length ? `🔴 무효화·만료 ${inv.length}종목 — ${invNames}${inv.length > 4 ? ' 외' : ''}` : '🔴 무효화·만료 0종목');
  const unobserved = r.signalChanges?.unobserved?.length || 0;
  if (unobserved) lines.push(`❔ 전일 활성 중 미관측(스캔 누락) ${unobserved}종목 — 무효화 아님`);
  lines.push('');

  lines.push('※ 확정 일봉 종가 기준 · 비용 왕복 KR 0.41%/US 0.23% 반영 · 유니버스 고정(생존편향)·소표본 한계 있음 · 투자 권유 아님');
  lines.push('전체 리포트: 앱 > FVG 3단계 리포트 탭');

  return truncateLines(lines, TELEGRAM_MAX_CHARS - 40);
}
