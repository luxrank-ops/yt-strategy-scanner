# FVG 16:00 KST 리포트 v2 — Arena 상위모델 검증 기록 (2026-12-28)

예산 상한: $2.00 (run_id `fvg-16kst-v2-2026-12-28`, `strategy-lab/ledger.jsonl` 기록). 실제 사용: **$0.6759** (7 calls).

## 모델·호출
| 라운드 | 모델 | 결과 | 비용 |
|---|---|---|---|
| audit | claude-opus-5-6 | needs_fix (blocking 7) | $0.0590 (빈 응답 1차 시도분) + $0.0688 |
| audit | gpt-6.3-astra | needs_fix (blocking 7) | $0.1123 |
| redteam | gpt-6.3-astra | needs_fix (blocking 8) | $0.1202 |
| redteam | claude-opus-5-6 | needs_fix (blocking 5+) | $0.0943 |
| verify | gpt-6.3-astra | needs_fix (blocking 2 → 반영 완료) | $0.1105 |
| verify | claude-opus-5-6 | **ok** (경고만) | $0.1107 |

응답 원문: `audit-response.json`, `redteam-response.json`, `verify-response.json`.

## 1차 감사 → 명세 반영 핵심
1. 부분 봉(장중 KR·Yahoo regularMarketPrice 복구 봉) → `dropUnclosedDailyBars`(KR 15:40 KST/US 16:10 ET)·OHLC 정합성·stale.
2. 후보 덮어쓰기로 가장 오래된 후보가 남던 루프 → 최신 활성 우선·최신 종료 후보 1개 보존.
3. 이미 체결·청산된 셋업 재추천 → 단방향 상태머신 재생(FILLED_OPEN/STOPPED/TP2_DONE/TIME_EXIT 신규 제외).
4. 비용 0.25% 일괄 → KR 0.41%/US 0.23%, 분할 최대 1.45R 구조 기반 비용 후 R:R·이론 BE.
5. '5분봉 데이'·'승률 68% Pro'·S+ → 일봉 표기·A/B/C/관찰·실측 통계 기반 등급·과장 문구 제거.
6. 생존·선택편향·다중비교 → 고정 면책(유니버스 고정·5년 일봉·OOS 미검증) 카드·텔레그램·JSON 명시.
7. 미관측을 무효화로 오집계 → `unobserved` 분리, `setupId=market:code:formedDate`·schemaVersion.

## 레드팀(명세) → 구현 반영
- 이론 BE(전승 +1.45R 가정)와 실측 경험 BE 분리, 배지는 둘 다 우위 + Wilson 하한>경험 BE.
- N<10 `rankScore=null`, 통계 정렬 N≥10 그룹 우선, N<3 % 대신 표본 부족.
- prefix-invariance 테스트(지표·셋업 full vs bars[0..i] 동일) 추가.
- 상태머신: TTL·무효화는 PENDING 전용, 체결일 TP 미판정, 동일 봉 충돌 보수 처리.
- Kelly·이항 p-value 게이트 보류(p-value는 경험 BE 기준 참고용 표기·다중비교 미보정 명시).
- 2년→5년 확장으로 N 확보(한화에어로스페이스 19표본 등; 2년에서는 전 종목 N≤8).

## 최종 구현 검증(3라운드)
- Opus 5.6 `verdict: ok` — blocking 0.
- Astra blocking 2건: ① 갭 체결 0R−비용 즉시청산 제거(당일 종가 손절 단일 적용) ② 체결 가정 명시(executionAssumption·method·UI 문구) → 반영 후 테스트·dry-run 재실행.
- 경고: 단위 표기(PF·기댓값=순% 기준, 경험 BE=R 기준), confidenceNote에 다중비교 미보정·OOS 미검증 병기, TIME_EXIT 변화 분류 단위 테스트 추가.
