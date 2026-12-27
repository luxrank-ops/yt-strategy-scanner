# Arena 상위모델 교차검증 기록 — 2026-12-27

- 모델: `claude-opus-5-6`, `gpt-6.3-astra` (교차 질의 3라운드)
- 호출: **8회** · 실사용 **$0.770** (상한 $5.00, 누적 원장 `strategy-lab/ledger.jsonl`)
  - claude-opus-5-6 $0.370 / gpt-6.3-astra $0.400
- 원문 응답(파싱 결과): `out/arena/`

## 라운드 1 — 정적 감사 검증 (audit)
| 모델 | 핵심 발견 | 반영 |
|---|---|---|
| Opus 5.6 | `TEXT_PARAM_CONTRADICTION_MISSED`: 본문에 "손절 없음"을 명시했는데 양수 손절 파라미터가 저장된 모순을 감사 코드가 못 잡음 (예: OBV 100일 신고치 전략=손절 없음인데 10%, 거꾸로 윌리엄스 %R=손절 없음인데 1%) | `EXPLICIT_NO_STOP_CONFLICT`(critical) 신설 → 14건 적중 |
| Opus 5.6 | `CORE_INDICATOR_NOT_EXECUTABLE`: MACD·OBV·슈퍼트렌드 등 원 지표 규칙이 실험실 엔진(MA/RSI/거래량)과 매핑되지 않음 | `INDICATOR_LOGIC_PROXY`(warn) 신설 → 65건 적중. 리포트 "해석 주의"에 명시 |
| GPT 6.3 | `AUDIT_COUNT_MISMATCH`/`RULE_REGISTRY_DRIFT`: 프롬프트의 규칙 목록과 집계 코드가 불일치 | `AUDIT_RULE_REGISTRY`(코드·심각도·설명 정본) 도입, `auditLibrary().registryCheck`(미등록 코드·심각도 불일치·합계 불일치) + 테스트 |
| GPT 6.3 | `FALSE_RR_VERIFICATION`: 숫자만 있으면 진입·청산 규칙이 비거나 무손절 명시여도 손익비 "검증됨"으로 표시 | `riskRewardOf().applicable` 추가 — 규칙 결측·무손절 명시는 `verified=false` |
| GPT 6.3 | `DYNAMIC_EXIT_OVERWRITE`: 동적 청산(저점 이탈·색상 전환 등)에 고정 손절·목표를 덮어씀 | `DYNAMIC_EXIT_OVERWRITE`(warn) 신설 → 13건 적중 |
| 공통 | `MARKET_ALL_DEFAULT` 등 info 코드가 개별 요약(`auditSummary.codes`)에서 빠져 보임 | `auditSummary.infoCodes` 분리 기록 |

## 라운드 2 — 백테스트 방법론·게이트·등급·국면·페이퍼 레드팀 (method)
| 모델 | 핵심 발견(blocking) | 반영 |
|---|---|---|
| Opus 5.6 | 워크포워드 폴드가 최종 홀드아웃 OOS와 중첩 → 독립 검증 아님 | **워크포워드를 IS 구간 내부로 제한**(`expandingWalkForward(..., endDate: split.isEndDate)`). 홀드아웃 OOS(마지막 30%)는 탐색·폴드에 미사용 |
| Opus 5.6 / GPT 6.3 | 120전략×270조합 다중검정 보정 없음 (p≤0.05 우연 통과 기대 ≈6개) | **Benjamini-Hochberg FDR q≤0.05** 도입(소프트 차단) → 통과 0/120 |
| Opus 5.6 / GPT 6.3 | 독립 홀드아웃에서 정책 적용 후 거래가 1~2건뿐인데 A·ADOPT | `HOLDOUT_SAMPLE_TOO_SMALL`(스위치 후 <8건) 소프트 차단 → 후보 전원 HOLD(실노출 0) |
| Opus 5.6 | 동일 WF 성과(같은 거래열)인데 MC p가 0.040/0.056으로 갈려 A/격리가 갈림(인덱스별 시드) | MC **시드 고정** + `tradeStreamSignature`로 동일 거래열 `duplicateOf` 통합(104건 중복 식별) → 동일 거래열은 동일 p |
| Opus 5.6 | 국면 게이트 `min()` 구조상 BEAR/HV가 적합 판정이어도 항상 0 — 적합성(소표본 5건)이 위험회피를 결정 | 시장 게이트를 **고정 위험회피 규칙**(BULL 100·SIDEWAYS 75·BEAR 0·HV 0)으로 명시, 전략 적합성은 `min()`으로 추가 축소만 |
| GPT 6.3 | 무손실 PF=99가 평균을 왜곡 | 무손실 표본 PF는 **null(미정의)** → PF 관문 실패 처리 |
| Opus 5.6 | paperInLine 81건이 손실·무거래 전략까지 "일치"로 집계 | 표본<10 `INSUFFICIENT_SAMPLE`(판정불가), 기대≤0 `PERSISTENT_NEGATIVE`(→QUARANTINE 제안) 분리 |
| GPT 6.3 | 등급 컷·TOP20 전액 가중치의 실증 근거 없음 | 등급을 "관찰 등급"으로 명시, `verifiedGrade`(미검증(A) 등) 표기, 실노출 가중치는 ADOPT만 |

## 라운드 3 — 수정 반영 후 최종 검증 (verify)
1차 검증에서 지적된 2건(거래 발생 전략 45→120 증가의 원인 불명, hard 차단이 있는데 HOLD 23개)을 수정·재현·설명한 뒤 재검증:
- 거래 수 증가 원인: 원본 파라미터로 신호가 있던 전략은 45개, 나머지 75개는 RSI 5~10·손절 1% 등 하한 붕괴로 **원본 신호가 0건** → 복원·업그레이드 후 거래가 생긴 것. `baselineNoTradeCount=75`, `tradeSource` 필드 기록.
- HOLD 23개는 모두 하드 차단 0(소프트: FDR q=0.686, 홀드아웃 표본 2건, MC p 5~20% 등). `hardBlockerCounts`/`softBlockerCounts` 분리, `selfChecks`(HOLD인데 하드 차단 0, ADOPT인데 차단 0, 사유 없이 격리 0) 도입.
- 결과: **claude-opus-5-6 verdict `ok`** — "ADOPT 0·실노출 0으로 잔존 blocking 없음(수익성 미입증 → 실노출 전 분류·중복·등급 표기 보완 및 신규 데이터 검증 필요)"
  · **gpt-6.3-astra verdict `ok`** — "제공 데이터 기준 잔존 blocking 없음. FDR 통과 0건·홀드아웃 표본 부족 120건은 HOLD/QUARANTINE 및 실노출 0으로 적절히 통제됨. 실전 채택은 불가."

남은 medium/low 권고(차단 아님, 차기 반영): 고유 거래열(≈16개) 기준 등급·FDR 병기, 등급 상한 표시, 홀드아웃 규칙 동결 후 신규 데이터로만 재검증, 원본 거래 45개 짝 비교 표기.
