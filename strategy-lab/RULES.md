# strategy-lab 운영 규칙 (RULES)

자가 진화 루프가 매 실행마다 지켜야 하는 규칙의 정본이다. 규칙을 바꾸면 이 문서와 `src/config.mjs`를 같은 커밋에서 함께 고치고, 변경 사유를 커밋 메시지에 남긴다.

## 1. 안전선 (절대 금지)
- **실주문 0건**: 브로커·KIS·증권사 API를 호출하지 않는다. 페이퍼 트레이딩은 가상 체결 원장만 만든다.
- **`main` 직접 머지·라이브 배포·KV 쓰기 0건**: 결과는 항상 새 브랜치 + **Draft PR** + `out/` 리포트로만 낸다. 머지·배포는 사람이 결정한다.
- **라이브 보관함 읽기만**: `GET /api/strategies`(읽기)만 사용한다. POST/DELETE/PATCH 금지.
- 모든 산출물은 재현 가능해야 한다: 스냅샷 `meta.hash`·시세 `fetchedAt`·`runId`를 `out/run-meta.json`에 남긴다.

## 2. Arena 사용 규칙
- 키: 환경변수 `ARENA_API_KEY`(Vault 주입). 값은 로그·리포트·PR에 절대 쓰지 않는다.
- **예산 상한 $5.00/실행**: 모든 호출은 `ledger.jsonl`에 `cost_usd · cumulative_usd · budget_cap_usd`를 기록하고, 누적이 상한을 넘으면 호출을 거부한다(`BudgetExceededError`). 402(크레딧 소진)는 재시도하지 않는다.
- 모델: `claude-opus-5-6`, `gpt-6.3-astra` 교차 질의(둘 다 실패하면 Arena 단계 생략, 파이프라인은 계속).
- 이번 구축 작업(2026-12-27)의 실사용: 8회 **$0.770** (상한 $5.00 이하).

## 3. 데이터·버전 동결 규칙
- 검증 대상: 라이브 Worker `GET /api/strategies` 스냅샷(`data/strategies-snapshot-YYYY-MM-DD.json`). 건수가 화면(미니앱)과 다르면 `src/snapshot.mjs reconcileCounts()`로 차이(기기 localStorage 전용 항목)를 기록한다.
- 시세: `src/fetch-prices.mjs`로 받은 공개 일봉(Yahoo Finance) 캐시. 평가 중에는 네트워크 0회.
- **홀드아웃 OOS(마지막 30%)는 탐색·폴드·게이트 조정에 쓰지 않는다.** 한 번 열람한 규칙으로 다시 조정할 때는 새 데이터(시간 진행)로만 재검증한다.

## 4. 백테스트 규칙 (룩어헤드 차단)
- 신호는 i번 봉 **종가까지의 지표**로 판정 → 체결은 **i+1번 봉 시가**. `entryIdx ≥ signalIdx+1` 위반은 즉시 차단(`LOOKAHEAD_VIOLATION`).
- 같은 봉에서 손절·목표가 함께 닿으면 **손절 먼저**(보수적). 갭 시가는 시가 체결.
- 1차 목표(`sellTargetPct`) 50% 분할익절 → 잔여 50%는 최종 목표(`takeProfitPct`)·손절·최대보유일·기간종료로 청산.
- 비용(`src/config.mjs`): 수수료 0.015%/측 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%/측 → KR 왕복 0.41%, US 0.23%. 스트레스는 슬리피지 2배(거래당 −0.20%p).
- 워크포워드: **IS 구간 내부**에서 확장 윈도우 3블록. 각 블록은 "그 이전 데이터만"으로 파라미터를 고르고(train) 다음 블록(test)에서 검증한다.
- 홀드아웃 분할: 워밍업 200봉 이후 구간을 70% IS / 30% OOS.

## 5. 업그레이드 탐색 규칙
- 1단계 `repairParams`: 기본값 함정·모순만 규칙으로 복원(최적화 아님).
- 2단계 `searchUpgrade`: 작은 이산 격자(maRule 3 × RSI밴드 6 × 손절 5 × RR 3 = 270) + 좌표 개선(거래량배수·매수밴드·최대보유·필터 5종 단독). **IS에서만** 평가.
- 목적함수 = `expectancyR × min(PF,3) × log2(1+min(trades,60))`, 표본<10이면 −100+trades. **IS를 전/후반 2구간으로 나눠 둘 다 좋아야 하는 내부 CV 벌점(0.5×min)** 적용.
- 탐색 결과가 규칙 복원(repaired)보다 OOS에서 못하면 그 사실을 리포트에 그대로 적는다(2026-12-27: 탐색 업그레이드는 WF OOS에서 repaired보다 나빴다 → 채택하지 않음).

## 6. 레드팀 게이트 (수치 임계값 — `GATE`)
| 검사 | 하드(격리) | 소프트(보류 HOLD) |
|---|---|---|
| 룩어헤드 위반 | 1건 이상 | — |
| 표본 | WF OOS < 8건 또는 전체(IS+WF) < 24건 | — |
| OOS 기대수익(R) | ≤ 0 | — |
| OOS 손익비(PF) | < 1.15 (무손실 표본 = PF 미정의 → 실패) | — |
| 몬테카를로 p (1,000회, 랜덤 슬리피지 U(0,0.20%), 순서 셔플, 시드 고정) | p > 0.20 | 0.05 < p ≤ 0.20 |
| 과최적화 열화 (IS→OOS 기대수익 감소율) | > 90% | 75% < 열화 ≤ 90% |
| 수익 왜곡(단일 거래 이익기여) | > 40% | — |
| 비용 스트레스(슬리피지 2배 PF) | ≤ 1.0 | — |
| 워크포워드 양(+)폴드 비율 | < 50% | — |
| 다중검정 BH-FDR q (진화 루프: **모든 테스트** = IS-WF 탐색 격자·변이 + 정식 후보 누적, 2026-12-27 강화) | — | q > 0.05 |
| 독립 홀드아웃(국면 스위치 후) 거래 수 | — | < 8건 |
| 독립 홀드아웃 수익성 (표본≥8일 때) | 기대수익 ≤ 0 또는 PF < 1.15 (HOLDOUT_EXPECTANCY_NONPOSITIVE / HOLDOUT_PF_LOW) | — |
| 동일 거래열 중복 | — | 중복이면 대표 1개만 채택 후보 |

- 판정: 하드 0·소프트 0 → **ADOPT**, 하드 0·소프트 ≥1 → **HOLD(보류, 실노출 0)**, 하드 ≥1 → **REJECT/격리**.
- 동일 거래열(같은 종목·진입일·청산일·수익률 순서)은 `duplicateOf`로 묶어 대표 1개만 표시·집계한다.

## 7. 등급제 (③)
- 점수(100) = OOS 기대수익(R) 25 + PF 25 + 손익분기 승률 대비 우위 10 + 워크포워드 폴드 안정성 15 + 몬테카를로 안전 15 + 표본 충분성 10.
- 관찰 등급: A ≥ 78 · B ≥ 62 · C ≥ 45 · 미만/하드 차단 = **격리**. HOLD는 `미검증(등급)`으로 표기.
- 노출 우선순위: 점수 순위 상위 20% `TOP20`(가중치 1.0) · 다음 30% `MID30`(0.5) · 나머지 `BASE`(0.2). **ADOPT가 아니거나 중복이면 실노출 가중치 0**.
- 연속 부진: 페이퍼 원장 월별 손익 3기간 연속 음수 → 격리 사유 `CONSECUTIVE_UNDERPERFORM_3P`.

## 8. 시장 국면 스위치 (①)
- 국면(벤치마크: KR `^KS11`, US `^GSPC`, 당일 종가까지 정보):
  - `HIGH_VOLATILITY`: 20일 실현변동성의 직전 252일 백분위 ≥ 80%
  - `BEAR`: 종가 < SMA200 또는 SMA50 < SMA200 또는 60일 수익률 ≤ −8%
  - `BULL`: 종가 > SMA200 & SMA50 > SMA200 & 60일 수익률 > +2%
  - `SIDEWAYS`: 그 외(워밍업 포함)
- 노출 = `min(시장 게이트, 전략 적합성)`
  - 시장 게이트(고정 위험회피 규칙): BULL 100% · SIDEWAYS 75% · **BEAR 0% · HIGH_VOLATILITY 0%**
  - 전략 적합성(그 블록의 train 거래로만 판정): SUITABLE(표본≥5·기대R>0·PF≥1)=100% · NEUTRAL=50% · UNSUITABLE=0%

## 9. 페이퍼 트레이딩 루프 (④)
- 스키마 버전 `1.0.0`(가상 체결 전용, 실주문 없음): 신호 → 계획 체결가 → 가상 체결(슬리피지 = 기준 + U(0, 0.15%), 미체결 확률 3%) → 원장(fills/trades/periods) → 백테스트와 괴리 진단.
- 진단: `SLIPPAGE_UNDERESTIMATED`(실측 > 가정 + 0.10%p) · `FILL_RATE_LOW`(<95%) · `WINRATE_DIVERGENCE`(>10%p) · `EXPECTANCY_DIVERGENCE`(−0.1R 미만) · `INSUFFICIENT_SAMPLE`(<10건, 판정불가) · `PERSISTENT_NEGATIVE`(기대≤0) · `IN_LINE`.
- 교정 제안(`corrections`)은 제안일 뿐 자동 적용하지 않는다.

## 10. 정기 실행(스케줄) 규칙 — 등록은 메인/사용자 승인 후
- 워크플로 템플릿: `strategy-lab/github-actions/strategy-lab-evolve.yml` — 머지 후 `.github/workflows/`로 이동하면 활성화(주 1회 일요일 21:00 KST = 12:00 UTC + 수동 dispatch).
- **0토큰 프리체크** 권장: 새 스냅샷 해시·시세 최신일·`main` SHA가 지난 실행과 같으면 evolve를 건너뛴다(변경 없음 → Draft PR 없음).
- 산출물은 GitHub Actions artifact 업로드 + 변경이 있을 때만 Draft PR 생성. 자동 머지·배포·실주문 없음.
- Arena 예산은 워크플로 입력 `arena_budget_usd`(기본 1.0, 최대 5.0)로 제한하고 `ledger.jsonl`을 커밋해 누적 비용을 남긴다.

## 11. 변경 기록
- 2026-12-27 v1.0: 최초 수립. Arena 1차 정적감사·방법론 레드팀 → 하드/소프트 분리, BH-FDR, 워크포워드 IS 내부 제한, 중복 거래열 통합, PF 미정의 처리, 감사 규칙 레지스트리/신규 3규칙 반영 → 2차 검증(양 모델 verdict ok·잔존 blocking 0).
- 2026-12-27 v1.1 (진화 루프 6차): 4차 교차검증(양 모델 needs_fix) 지적 반영 — (1) 홀드아웃 수익성 하드 게이트 추가(표본≥8일 때), (2) BH-FDR 1차 가족을 **모든 테스트**(IS-WF 탐색 격자 1,480 + 무작위 변이 240 + 정식 후보 누적)로 확대(정식 후보만의 q는 `fdrQFormalOnly` 참고), (3) 몬테카를로를 **클러스터 부트스트랩(진입월)** 으로 교체(`monteCarloGate(..., {clusterBy:'entryMonth'})`), (4) 슬리피지 2배 스트레스를 거래당 +0.20%p로 정정, (5) `computeMetrics` 수익집중도 계산 버그 수정, (6) 확장 유니버스(37종목·5년)와 확장 시그널 DSL(`src/signals-v2.mjs`: TREND_PULLBACK·MACD_CROSS·BB_REVERSION·DONCHIAN_BREAKOUT·RSI_REVERSAL·SQUEEZE_BREAKOUT·MOMENTUM_52W·ENSEMBLE) 도입. 이 기준으로 루프 1~6 재판정 결과 ADOPT 0·HOLD 22·QUARANTINE 65.
- 2026-12-27 v1.1 확장(정통 퀀트 원형 12개): 규칙 기준 변경 없음 — `candidates/quant-canon-12.json`(출처·원 규칙·일봉 프록시·한계 명시, 파라미터 문헌 대표값 고정) + `src/signals-canon.mjs`(CANON_* 12종, `backtest.mjs` 는 CANON_* 일 때만 위임). 정통 규칙은 고정 손절·목표 구조가 아니므로 등급 100점 중 승률우위 10점 구성요소의 손익분기 승률만 실현 손익비 기반(`breakevenMode:'realizedPayoff'`)으로 계산한다(하드/소프트 게이트는 동일). R 위험단위: 규칙 손절폭 / 단기 무손절 ATR14% / 월간 무손절 ATR14%×√21 / CQ02 0.5×전일레인지. BH-FDR 가족 = 기존 1,807 + 신규 12 = **1,819**. 실측: ADOPT 0·HOLD 7·QUARANTINE 5, Arena 1·2차 needs_fix, 실사용 $0.851415(상한 $3.00). 리포트 `out/quant-canon-report-2026-12-27.md`.
- 2026-12-29 v1.1 확장(신규 가설 5개 FRESH_*): 규칙 기준 변경 없음 — `candidates/arena-fresh-2026-12-29.json`(저변동성×추세·잔차 모멘텀·턴오브먼스 계절성·횡단면 위험조정 상대강도(주간)·변동성 관리 방어적 국면전환; 문헌 출처·기계적 규칙·한계 명시, 파라미터 문헌 대표값 고정) + `src/signals-fresh.mjs`(FRESH_* 5종, `backtest.mjs` 는 FRESH_* 일 때만 위임) + `src/fresh-eval.mjs`. MC **10,000회**(진입월 클러스터 부트스트랩)로 강화, 기존 최선 L5-O5·CQ03 도 같은 조건 재평가. BH-FDR 가족 = 기존 1,819 + 신규 5 = **1,824**. Arena 1차 설계 호출은 HTTP 402(계정 잔액 부족)로 거부 → RULES §2에 따라 Arena 단계 생략(내부 설계·내부 레드팀 대체), 실사용 **$0**. 실측: ADOPT 0·HOLD 3(FR-01 98.4 A·FR-02 87.6 A·FR-04 90.5 A — 모두 소프트 FDR만)·QUARANTINE 2(FR-03·FR-05). 리포트 `out/arena-fresh-report-2026-12-29.md`.
- 2026-12-29 v1.1 확장 후속(Arena $10 충전 → 레드팀 2모델 교차감사 + 연속 MTM 감사): **규칙·게이트 임계값 변경 없음**. `src/mtm-eval.mjs` 신규(EOW 연장·연속 시뮬레이션·일별 MTM 포트폴리오 — 감사 전용) → `out/mtm-audit.json`. Arena `gpt-6.3-astra`·`claude-opus-5-6` 레드팀 교차감사 실사용 **$0.705626**(상한 $1.00, 4회 호출) → `out/arena/arena-fresh-redteam.json`. 두 모델 만장일치 `verdict=needs_fix`·HOLD·ADOPT 0·1순위 FR-01·2순위 FR-02·FR-04 강등(연속 정책 PF 2.27·MTM Sharpe 0.61·MDD −30.14%). 공통 지적: 생존편향(PIT), 진입월 클러스터 부트스트랩의 검정 타당성(노출 일치 B&H 대비 알파 블록 부트스트랩 필요), 20% 순차복리의 이론노출 180~220%, MTM 일별 재조정 비용 누락, **BH-FDR \"q≤0.05 구조적 불가\" 서술 정정**(k순위 p_(k)≤0.05·k/N — p=1e-4 4개 이상이면 통과 가능). `src/arena.mjs` max_tokens 클램프 8,192→16,384(claude 사고 토큰 잘림 대응). 리포트 `out/arena-fresh-report-2026-12-29.md` §5-2·§11.
