# 16:00 KST FVG 3단계 구조 리포트 v2 명세 (2026-12-28)

목표: 룩어헤드 0 · 비용 정확 · 과장(S+/승률 68% 하드코딩) 제거 · 종목별 실측 승률 통계로 고승률 후보 선별 · 390px 모바일 가독성 · 기존 스키마/알림 이동 호환.

## 1. 비용·손익비 수학 (단일 정본 `fvg-winrate.js`)
- 왕복 비용: `ROUND_TRIP_COST_PCT = { KR: 0.41, US: 0.23 }` (수수료+거래세+슬리피지). 기존 백테스트의 0.25% 일괄 차감을 시장별로 교체.
- 분할 구조 최대 보상 = `0.5×0.9R + 0.5×2.0R = 1.45R` (최종 목표 2.0R은 잔여 50% 기준).
- `costR = costPct / riskPct` (1R = entry−stop).
- 비용 후 R:R = `(1.45 − costR) / (1 + costR)`.
- 손익분기 승률(%) = `100 × (1 + costR) / (1.45 + 1)` — 검증: riskPct=5%, KR 0.41% → costR=0.082 → 44.16%; US 0.23% → 42.69%.
- 모든 표시(카드·텔레그램)는 원시 `1:2` 대신 `비용 후 R:R`과 `비용 후 손익분기 승률`을 병기한다.

## 2. 데이터 무결성 (스캐너 `fvg-smc.js`)
- KR은 네이버 KRX 일봉, US는 Yahoo 일봉. 스캔 range를 `6mo` → `2y`로 확장(과거 셋업 표본 확보; `parseRangeDays('2y')=760` 추가).
- `dropUnclosedDailyBars(bars, market, now)`: KR은 KST 오늘 날짜 봉이 KST 15:40 이전이면 마지막 봉 제거; US는 America/New_York 날짜가 오늘이고 ET 16:10 이전이면 제거. 미래 날짜 봉도 제거. 제거 여부·확정 봉 개수·마지막 봉 날짜 반환.
- OHLC 정합성(high<low, ≤0 가격) 봉 제거, 중복 날짜 제거, 65봉 미만 종목은 스캔 제외(요청/성공/제외 수 분리).
- 리포트에 `dataIntegrity: { closedBarOnly:true, partialDropped, markets:{KR:{lastBarDate,barCount,stale}, US:{...}} }` 저장. 마지막 봉이 5일 초과 과거면 stale(휴장/지연) 표시.
- 신호 계산은 확정 봉만 사용. Yahoo null-close 복구 봉은 장중이면 위 규칙으로 제거됨.

## 3. 신호 선택·상태머신 수정 (스캐너 `analyzeSingleStockFvgSmc`)
- 최신→과거 순회에서 후보 덮어쓰기 제거: 활성(RETEST_NOW/LIMIT_WAITING) 최신 후보 우선, 없으면 "가장 최신" 종료 후보 1개만 유지(가장 오래된 후보가 남던 버그 수정).
- 체결 이력 재생: 후보 i 이후 k=i+1..n-1을 백테스트와 동일한 상태머신으로 재생하여
  - 이미 지정가 체결돼 진행 중 → `FILLED_OPEN` (신규 추천 제외)
  - 2R/부분익절 후 본절 스탑·손절 청산 → `STOPPED`
  - 2R 최종 목표 완료 → `TP2_DONE`
  - 체결 전 FVG 하한×0.985 종가 이탈 → `INVALIDATED`, 7거래일 초과 → `EXPIRED`
  우선순위: INVALIDATED → EXPIRED(TTL 초과) → 체결완료/진행(FILLED_OPEN/STOPPED/TP2_DONE, TTL 내) → UNFILLED_SKIP → RETEST_NOW → LIMIT_WAITING.
- 활성 상태(proPassed)는 RETEST_NOW/LIMIT_WAITING만. 기존 테스트(EXPIRED, proPassed=false, maxRewardR=1.45, expectedValueR=null) 유지.
- `proPassed` = snr>=1.4 && (sweep||mss) && c3.close>MA60[i] && RSI[i]<=70 && 활성상태 (기존과 동일, 단 RSI/MSS 계산 불변).
- checklist에 `adx14`(Wilder ADX 14, trading-signals), `emaTrendOk`(EMA20>EMA50 && EMA20 상승기울기) 추가(정보 표시·반론용, 게이트 아님).
- 구조점수 재정규화(최대 100): sweep 20 + mss 22 + snrStrict 20(pro 16) + ma60 15 + rsi 10 + vol 8 + retest 5. `tier`(S+/S/A/WATCH) 제거 → `qualityTier`: A/B/C/관찰.
  - A = proPassed && 활성 && winRateStats.badge==='검증 후보'
  - B = proPassed && 활성 (구조 충족, 통계 미검증)
  - C = corePassed && 활성
  - 관찰 = 그 외
  - 하위호환: `tier` 필드는 `qualityTier` 값을 그대로 저장(A/B/C/관찰).
- `invalidationText`: 예) "종가 14,300원(FVG 하한×0.985) 이탈 또는 5거래일 내 50% 지정가(14,750원) 미터치 시 폐기 · 종가 손절 14,200원".
- `counterpoint`: 데이터 근거 1줄(소표본/우위 없음/국면 역풍/체크리스트 미달 항목/괴리 과대/악재 키워드/손절폭 과대). 없으면 "뚜렷한 반대 신호 없음(50% 지정가 미도달 시 미체결 폐기)".
- `plan` 추가 필드: `costPct`, `costR`, `rrAfterCost`, `breakEvenWinRatePct`, `maxRewardR=1.45`, `atrDistanceToMid` = (entry−? ) `distToMidAtr = (price−mid)/ATR[n-1]`, `stopAtr = (entry−stop)/ATR[i]`. 기존 필드 유지.

## 4. 종목별 실측 FVG 셋업 승률 (`measureFvgSetups` + `computeWinRateStats`)
- 입력: 확정 일봉 2년, 시장, `currentRiskPct`.
- 후보 자격(단일 정본, 룩어헤드 0): i봉 종가까지의 정보만 사용 — Bullish FVG(gap≥0.2%) && snr≥1.4 && (sweep||mss) && c3.close>MA60[i] && RSI(14)[i]≤70. i는 62..n−2. (v3 백테스트 `pro_v3`와 동일 규칙으로 통일: 볼륨 게이트 제거, gap 0.2% 통일.)
- 거래 시뮬레이션(완결 거래만 N에 집계, 종목 내 비중복: 청산/만료 후 i=exitIdx+1 재개):
  - 진입: mid = (c1.high+c3.low)/2 지정가. k=i+1..i+7 사이 low≤mid면 체결(시가<mid면 시가). 체결 전 무효화는 k−1 종가 < fvgLow×0.985.
  - 손절: min(fvgLow, i−4..i 최저가) − 0.6×ATR[i], 위험폭 entry의 5~10% clamp. 종가 손절.
  - 1차: entry+0.9R에서 50% 익절 후 스탑을 entry(본절)로 이동. 최종: entry+2.0R. 체결일 당일 TP 판정 안 함(장중 순서 룩어헤드 방지).
  - 최대 보유 22봉 후 종가 청산. 청산 전 남은 포지션(미완결)은 N에서 제외하고 `openSetups`로 별도 공개. 미체결·무효화도 N에서 제외(`unfilledSetups` 공개).
  - 순손익 = 가중 gross% − 왕복비용%(KR 0.41 / US 0.23). win = netPct > 0.
- 통계 필드(`winRateStats`):
  - `sampleSize`(N 완결 거래), `wins`, `losses`, `winRatePct`, `avgWinPct`, `avgLossPct`(음수), `payoffRatio`, `expectancyPct`, `expectancyR`, `profitFactor`(손실 0이면 null), `breakEvenWinRatePct`, `winRateEdgePct = winRatePct − breakEvenWinRatePct`, `wilsonLowerPct`/`wilsonUpperPct`(95%, wilson-interval), `binomialPValue`(단측 exact, simple-statistics binomialDistribution, 참고용), `confidenceFlag`(N≥10 sufficient / 3≤N<10 low_sample / N<3 insufficient), `badge`('검증 후보' = sufficient && edge>0 && expectancyPct>0 / '소표본 참고' = 1≤N<10 && edge>0 && expectancyPct>0 / '우위 없음' = N≥1 && (edge≤0 || expectancyPct≤0) / '표본 없음' = N=0), `rankScore`(0~100: 35×clamp(edge/10) + 30×clamp(expectancyR/0.4) + 20×clamp((wilsonLower−BE)/15) + 15×min(N,10)/10; N=0 → 0), `kelly`(N≥10일 때만: fullKellyPct = (p − (1−p)/payoff)×100, fractionalKellyPct = min(1.0, max(0, 0.25×fullKelly))% — 권장 1회 리스크 상한 1%; N<10 → null), `method` 요약 문자열.
  - BE 산식은 현재 플랜 riskPct 기준(없으면 측정 평균 riskPct).
- disclaimer: 유니버스가 현재 주도주 고정(생존·선택편향), 2년 일봉 한정, 표본<N 임계는 최소 기준이며 통계적 유의성 보장 아님.

## 5. 시장 국면 (`buildRegimeContext`)
- 스캔한 모든 종목(신호 유무 무관)의 확정 일봉에서: MA60 상회 비율, MA20 상회 비율, 상승 종목 비율, ATR% 중앙값, Wilder ADX(14) 중앙값, ADX≥20 & +DI>−DI 비율, EMA20>EMA50 비율.
- 라벨: breadthMa60≥60% & adxMedian≥20 → '강세 추세', breadthMa60<40% → '약세', 그 외 '혼조'; atrMedianPct≥4% → '고변동성' 병기. 시장별(KR/US) + 전체.
- 각 종목 `counterpoint`에서 국면 역풍(해당 시장 약세 + 롱 셋업) 경고.

## 6. 전일 대비 신호 변화 (`classifyReportChanges` — extractor)
- kv 이전 리포트 items와 비교: `changeStatus` = NEW / NEW_REACH / MAINTAINED(동일 fvg formedDate 유지) / INVALIDATED / EXPIRED / STOPPED / TP2_DONE / FILLED_OPEN / UNFILLED_SKIP / UPDATED.
- `signalChanges: { newReach:[], maintained:[], invalidated:[] }` 요약(전일 활성 → 오늘 비활성/누락 포함).
- 텔레그램/UI에서 같은 셋업 반복 RETEST_NOW를 신규로 오인하지 않게 [유지] 태그.

## 7. 16:00 KST 텔레그램 (extractor `fvg-report-format.js`)
순서: 제목(시각) → 결론 1줄(신규/검증/관찰/무효화 수) → 시장 국면 1줄 → 데이터 기준 1줄(KR/US 마지막 확정 봉 날짜·봉 수·부분봉 제외) → 핵심 Top(최대 3, 신규 도달 우선; 진입/손절/비용 후 R:R/손익분기/실측 승률(W/N)/기대값/PF/무효화/반론/변화 태그) → `🎯 실측 승률형 상위 후보`(badge==='검증 후보'만, rankScore순 최대 3; 0개면 "오늘 기준 충족 종목 없음 — 소표본·기댓값 미달로 관망 권장") → 관망/대기·무효화 요약 1~2줄 → 안내(전체 리포트 앱 FVG 탭, 50% 지정가·추격 금지·투자 권유 아님·생존/소표본 한계). 3800자 상한.

## 8. 390px 앱 UI (`index.html`, `js/fvg-smc-ui.js`)
- 상단: 국면 배너(`#fvgRegimeBox`) + 결론 박스(`#fvgConclusionBox`) + 데이터 기준 줄. 기존 메타/AI 브리핑/페이퍼 게이트 유지.
- 컨트롤: 정렬 select(`#fvgSortSelect`: 종합 점수(기댓값·승률) / 실측 승률순 / 기댓값·PF순 / 손익비(R:R)순) + 토글 2개(`#fvgFilterSample`: 표본 N≥10만 보기, `#fvgFilterPositive`: 기댓값(+)만 보기). 기본값: 정렬=종합, 필터 OFF(알림 이동 강조와 호환).
- 카드: 일봉 배지(‘5분봉 데이’ 오표기 제거), qualityTier 배지, 상태·변화 태그, 실측 승률 XX%(W/N) + 배지(검증 후보/소표본 참고/우위 없음/표본 없음) + 비용 후 기댓값/ PF / 손익분기 대비 %p / Wilson 하한, 4열 그리드(진입·손절·TP1·TP2 + 비용 후 R:R·손익분기 승률·ATR 거리), 무효화 조건, 반론, 기존 A/B/C/진단/차트 버튼 유지.
- 하위호환: winRateStats/regime/qualityTier 없는 이전 리포트는 '통계 없음' 표시·필터 미적용·기존 tier 표시로 안전 렌더. XSS: 모든 외부 문자열 textContent. 알림 바텀시트 [FVG_16KST_REPORT] → fvg 탭 → #fvgResultsList 카드 텍스트 매칭·강조 유지.

## 9. OSS 장착 (GitHub 실조사)
- `wilson-interval@6.0.1` (MIT, erikfox/wilson-interval, 2026-12-25 push, 0 deps 6.6KB ESM) → Wilson 95% 하한·상한 랭킹.
- `simple-statistics@8.0.1` (ISC, 이미 의존성) → binomialDistribution으로 단측 exact binomial p-value(참고용).
- `trading-signals@8.4.1` (MIT, 이미 의존성, bennycode/trading-signals) → ADX(14)·EMA(20/50) 국면 확인.
- `joshyattridge/smart-money-concepts` (MIT, 2.4k★) → 기존 포팅 로직 유지(이미 Sweep/MSS/FVG).
- 채택 안 함: msn0/wilson-score-interval(2023년 이후 정지, erikfox가 더 최신), Python 전용 quantstats/optuna/smart-money-concepts 직접 의존, Cf Worker 번들 부담 큰 @stdlib 통계, 별도 Kelly 패키지(공식 3줄 인라인).

## 10. 검증
- 단위: 비용 수학(BE 44.16/42.69), Wilson(14/20 > 1/1), confidenceFlag/badge/rankScore, binomial p, Kelly, measureFvgSetups 룩어헤드·미완결 제외·비용 차이, closed-bar 가드, 상태머신(체결 후 재추천 금지·후보 덮어쓰기 버그), telegram 포맷(0개 폴백·3800자·과장문구 부재), change 분류, 구 리포트 하위호환.
- Playwright 390px: 정렬·필터·배지·알림 이동 강조·XSS·콘솔 에러 0·스크린샷.
- 실데이터 dry-run: 오늘 확정 일봉으로 새 코드 로컬 실행(KV·텔레그램 실전송 없음) → 텔레그램 미리보기·승률 랭킹표.

## 11. 1차 레드팀(Astra·Opus) 반영 후 확정 변경 (구현 정본)
- **표본 확대**: 스캔·비교백테스트 range `2y` → **`5y`**(`parseRangeDays('5y')=1900`, Naver KRX 일봉 1,088봉·Yahoo 1,255봉 실측). 2년에서는 전 종목 N≤8로 '검증 후보'가 0이었으나 5년에서 N 10~21 확보.
- **상태머신 단방향 시간순**: PENDING→FILLED→PARTIAL→CLOSED. TTL(7)·무효화는 PENDING에만 적용하고 이미 체결된 포지션은 최대 22봉 보유·청산 상태(FILLED_OPEN/STOPPED/TP2_DONE/TIME_EXIT)로 분류해 신규 추천에서 제외(기존 EXPIRED 오분류 제거).
- **갭 체결 보정**: 시가가 지정가보다 낮으면 시가 체결, 시가 ≤ 손절이면 즉시 손절(0R − 비용). R 환산은 체결가가 아니라 계획 위험폭(entryMid−stop) 기준 — 위험폭 0.01% 붕괴로 기대R이 19R로 튀던 왜곡 제거.
- **손익분기 이중화**: `breakEvenWinRatePct`(이론: (1+costR)/2.45, 스티어링 정의) + `empiricalBreakEvenWinRatePct`(|avgLossR|/(avgWinR+|avgLossR|)×100). `winRateEdgePct=winRate−이론BE`, `empiricalEdgePct=winRate−경험BE`. 배지·Wilson 조건은 **둘 중 보수적(작은) 우위 + Wilson 하한 > 경험BE** 사용.
- **배지**: `검증 후보`(N≥10·양쪽 우위>0·기댓값>0·Wilson하한>경험BE) / `소표본 참고`(1≤N<10·우위>0·기댓값>0) / `우위 없음` / `표본 없음`. `rankScore`는 N≥10만 산출(N<10 null), 모든 통계 정렬은 N≥10 그룹 우선.
- **Kelly 보류·p-value 참고용**: 이항 p-value는 실측 경험BE 기준 참고용(`binomialPValueNote`에 다중비교 미보정·독립 가정 명시), 배지·랭킹 게이트 미사용. Kelly는 v2 미도입.
- **신호 변화**: 전일 활성 종목이 오늘 목록에 없으면 무효화가 아니라 `unobserved`(미관측)로 분리. `setupId=market:code:formedDate`, `schemaVersion:'fvg-report-2.0'`.
- **핵심 Top**: 활성 후보 중 통계적 우위(검증 후보>소표본 참고)만 Top 3. 없으면 "통계적 우위 활성 후보 없음 — 관망 권장 (구조 참고: …· 통계 미검증)".
- **확정 봉 가드**: KR 15:40 KST·US 16:10 ET 이전 오늘 봉 제거, OHLC 불량·중복 제거, 65봉 미만 종목 제외·요청/성공/제외 수 분리, 5일 초과 마지막 봉 stale 표시.
- **레드팀 지적 반영 테스트**: prefix invariance(지표·셋업 전 항목 full vs bars[0..i] 동일), 상태머신 6케이스(갭 즉시손절·TTL·체결일 종가손절·TP1_BE·TP2·체결일 TP 미판정), 완결 거래만 N·open 제외, KR/US 0.18%p 비용차, Wilson 14/20>1/1, N=1 100% 소표본, 50% 12승8패=우위 없음, 텔레그램 순서·3800자·XSS 꺾쇠 제거·구스키마 하위호환.
