## 1차 감사 지적 → 조치 (모두 반영·재실행 완료)
1. [양 모델] 유효 p값: BH-FDR 입력을 "귀무가설 중심화 클러스터 부트스트랩 p(진입일 클러스터, 2,000회)"로 교체(pNullCluster). 클러스터 MC p(P(기대≤0), 슬리피지 U(0,0.20%), 1,000회)와 probPFlt1은 별도 필드로 분리. FDR 가족은 사전 확정 18검정(S5-1·S5-2·S15-1·S15-2·MTF-1·MTF-3 × ALL/KR/US), MTF-2 3검정은 참고 전용으로 사전 제외(FDR_NOT_EVALUATED — 미검정과 기각 실패 구분). 18검정 원시 p·순위·q 전부 results.json에 기록(전부 q=1).
2. [GPT] ALL vs KR+US 대사 불일치: 분할 경계를 ALL 합집합 달력으로 모든 스코프에 동일 적용 → 재실행 후 7전략 전부 ALL IS/OOS 거래수 = KR+US, OOS 총비용 차이 0.00%p (reconciliation 필드).
3. [GPT] 비용 스트레스: 슬리피지 2배(KR 0.61%·US 0.43%)와 별도로 총비용 2배(왕복 KR 0.82%·US 0.46%, 동일 거래경로 net−cost) 스트레스 추가(stress2xOos). 비용 구성: 수수료 0.015%×2 + 거래세 0.18%(매도·KR) + 슬리피지 0.10%×2.
4. [GPT] 보유 중 피드 결측 거래의 사후 제외(선택편향): 제외 대신 결측 후 첫 관측봉 시가에서 보수적 강제청산(GAP_FORCED)으로 보존. 진입 직전 결측(다음 봉 간격≠주기)은 진입 취소(총 116건 skip).
5. [GPT] TP1과 최종 목표 동시 도달 시 수량 가중: 같은 봉에서 최종 목표 도달 시 TP1 50%를 먼저 인정(0.5×tp1 + 0.5×target). TP1 후 본절 스톱은 진입가+왕복비용으로 설정(Opus 지적). 트레일은 직전 봉까지의 고점 기준. 같은 봉 손절·목표 동시 터치 실측: S5-1 768건 중 0건.
6. [Opus] MTF-2: 참고 전용(채택 판정·FDR 제외) + 같은 진입의 5분 청산 vs 1분 청산 비교 추가(mtf2ExitCompare). maxHold = maxHoldBars×5분 고정.
7. [Opus] S15-2 ORB: 진입가 ≤ OR 저점 또는 손절폭 <0.6%면 진입 취소, 손절폭은 실제 진입가 기준 재계산.
8. [양 모델] 랜덤 진입 베이스라인 추가(randomBaseline): 같은 종목·날·허용 시간대·같은 청산규칙의 무작위 진입 200회 평균 대비 백분위·p.
9. [양 모델] 통계 게이트 강화: 하드 p≤0.20 → BH-FDR q≤0.05 하드, OOS 거래≥30 & 진입일≥10 하드.
10. 강건성: 당일 강제청산 체결가를 종가 → 시가(보수적)로 바꾼 재실행(eodExitOpenOos) 병기.
11. 손익분기 승률: 이론치(고정 목표·손절, tp1 없음) = (stop+cost)/(target−cost+stop+cost): KR 48.5% · US 41.9% (stop 0.9·target 1.8·비용 0.41/0.23). 실현치(평균 순이익·순손실)도 테스트별 breakevenWinRatePct·winRateMarginPct로 출력. OOS_EXPECTANCY_NONPOSITIVE가 이와 동치인 하드 게이트.
12. 미해결(한계로 명시): 유니버스는 현재 거래대금 상위 16종목 고정(시점별 point-in-time 유니버스 아님 — 선정/생존편향 존재). 무료 Yahoo 분봉으로 과거 거래대금·상폐 이력 복원 불가. OOS 19거래일(MTF-2 3일) 단일 국면 — "이 표본에서 엣지 미확인"까지만 주장.

## 전략별 파라미터(사전 고정 합의값: Opus·GPT 제안 평균/일치)
S5-1: stop 0.9 / target 1.8 / tp1 0 / trail 0 / maxHold 30 / volRatio 1.3 / touch 0.2 / aboveVwap true
S5-2: stop 0.9 / target 1.8 / maxHold 30 / breakoutLookback 12 / retestTol 0.2 / structureTol 0.3 / volRatio 1.2
S15-1: stop 1.0 / target 2.0 / maxHold 10 / squeezePctile 0.25 / boxBars 8 / morningEnd 12:00 / volRatio 1.1
S15-2: stop orLow cap 1.1 / target 2.0 / maxHold 12 / entryWindowBars 8 / volRatio 1.1 / requireVwapAbove true / minStop 0.6
MTF-1: stop 0.9 / target 1.8 / maxHold 30 / volRatio 1.3 / touch 0.2 / requireVwap5 true
MTF-2(1m 청산): stop 0.9 / target 1.8 / tp1 1.0 / trail 0.5 / maxHold 30 (참고 전용)
MTF-3: stop 0.9 / target 1.8 / maxHold 30 / trendMode SMA50_200 / minRet20 0 / volRatio 1.2 / maxDayGain 3

## 핵심 결론: 21/21 QUARANTINE 유지 (ADOPT 0·HOLD 0). 18검정 OOS 기대R 전부 음수(예외 2건은 표본 7건·16건의 참고 전용/미달).

## 2차 검증 지적 반영 (재실행)
- [GPT] GAP_FORCED 보수화: 결측 후 첫 관측봉 시가와 직전 유효 손절가(트레일 포함) 중 낮은 값(min)에서 청산하도록 수정 → 12건 재계산(전 테스트 합계).
- [Opus] 문구 정정: "18검정 OOS 기대R 전부 음수" → "18검정 중 17개 음수, 1개 양수(S15-1:US +0.13R, 7건 → SAMPLE_TOO_SMALL·INSUFFICIENT_SAMPLE 하드 차단)". MTF-2:US(+0.086R, 16건, 3클러스터)는 참고 전용(FDR 가족 제외, 진입일 3개라 p 신뢰 불가).
- [Opus] 당일 강제청산 시가 체결은 "보수적"이 아니라 "대체 체결 가정"으로 표기(판정 불변 확인).
- [양 모델] 남은 한계(해결 불가, 문서화): 유니버스는 현재 거래대금 상위 16종목 고정(시점별 point-in-time 복원 불가 — 무료 Yahoo 분봉으로 과거 거래대금/상폐 이력 없음). OOS 19거래일(MTF-2 3일) 단일 국면. → 주장은 "이 표본에서 엣지 미확인" 및 채택 0(QUARANTINE)으로 한정. 과거 데이터 확보가 불가능하므로 전향(forward) 스냅샷 저장·페이퍼 검증을 다음 단계로 제시.
