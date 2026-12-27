# 유튜브 매매법 주식 종목 스캐너 (PWA 앱)

GitHub Pages에 올리기만 하면 **PC·모바일 홈 화면에 설치해 쓰는 v7.3 PWA 앱**입니다.

## 포함된 기능
- **100% 캔들 차트(v7.3)**: 양봉 붉은색(`#ef4444`) / 음봉 푸른색(`#2563eb`), 종가만 오는 응답도 자동 OHLC 정규화
- **유튜브 + PDF·이미지·문서 통합 분석 UI** (Word/Excel/PowerPoint, 한글, Markdown, CSV, TXT 등) 및 **자체 성장형 품질 리포트** (v6)
- **40종목 스캔** (코스피 16 · 코스닥 16 · 미국 8) + 상세 전략 PDF/HTML 리포트 저장
- **매매법 보관함**: 서버 동기화 + 불러오기 시 **사용설명법 메모 자동 채움** + 저장 전 중복·유사 매매법 확인 + 초기 시드 백업(`data/strategies-seed-35.json`, 35건)
- **최신 Worker 소스 포함**: `workers/yt-strategy-extractor` (v7.1 `inlineData` 수정본), `workers/toss-strategy-scanner` (v7)

## 매매법 추출 운영 지침
- 여러 유튜브 URL은 줄바꿈·쉼표·공백으로 입력하며, 중복 영상은 한 번만 처리합니다. 각 영상은 별도 매매법으로 추출되고 실패한 영상이 있어도 나머지는 계속 처리합니다.
- 여러 메모는 제목·번호·줄바꿈으로 구분합니다. 영상 URL을 우선하고, 제목·고유 키워드가 명확할 때만 매칭하며 불명확한 메모는 직접 지정할 수 있습니다. 메모가 없는 영상은 영상만으로 분석합니다.
- 결과마다 원본 제목·URL과 반영된 메모를 확인할 수 있습니다. 상세 운영 규칙과 검증 항목은 [운영 지침](OPERATING_GUIDELINES.md)을 참고하세요.
- STEP 1에서 PDF·이미지와 함께 Word(`.docx`/`.doc`), Excel(`.xlsx`/`.xls`), PowerPoint(`.pptx`/`.ppt`), 한글(`.hwp`/`.hwpx`), OpenDocument, Markdown(`.md`), CSV(`.csv`/`.cvs`), TSV, TXT, RTF, JSON/XML/HTML을 첨부할 수 있습니다. 파일은 최대 10개, 파일당 10MB이며 문서 텍스트는 파일당 16,000자까지 분석합니다. 구형 Office 파일은 텍스트를 읽을 수 없는 경우 PDF/TXT로 저장해 주세요.

## 3단계 배포 & 앱 설치
1. **GitHub 저장소 업로드**: 새 저장소(예: `yt-strategy-scanner`)를 만들고 이 폴더의 모든 파일을 `main` 브랜치에 push / 업로드합니다.
2. **Pages 켜기**: GitHub 저장소 **Settings → Pages → Source**에서 **GitHub Actions**를 선택하면 자동 배포(`.github/workflows/deploy-pages.yml`)가 실행됩니다.
3. **휴대폰·PC 앱 설치**: 배포된 주소(`https://<아이디>.github.io/<저장소명>/`)를 Chrome/Safari로 열고 **“홈 화면에 추가”** 또는 **“앱 설치”**를 누릅니다.

## (선택) Arena API 테스트 경로
- 기본 매매법 분석은 기존대로 `POST /api/extract-strategy`(Gemini) 를 씁니다. 기본 경로는 바뀌지 않습니다.
- `ARENA_API_KEY` Secret 을 등록하면 테스트 전용 `POST /api/extract-strategy-arena` 가 열립니다. Arena API(OpenAI 호환 `https://api.arena.ai/v1/chat/completions`)를 같은 프롬프트·같은 JSON 스키마로 호출해 결과를 비교할 수 있습니다.
- 모델은 `ARENA_MODEL` Secret/변수로 지정합니다(미지정 시 `arena-auto`). 예: `gemini-3.8-flash`, `claude-haiku-5-5`.
- Arena API 는 선불 크레딧제입니다. 크레딧이 없으면 402 를 돌려주며 이 경로는 `arena_credits_exhausted` 로 응답합니다(자동 충전·과금 없음).

## (선택) Cloudflare Worker v7.1 재배포
PDF·문서 단독 분석과 멀티모달 분석까지 완전히 켜려면 아래 명령으로 Worker를 재배포하세요(키는 `wrangler secret put`으로만 등록):
```bash
cd workers/yt-strategy-extractor
npx wrangler deploy
```

## (v22.4) 매매법 등록 입구 게이트 (자동 업그레이드·중복/죽은신호 알림·삭제)
새 매매법이 보관함에 **등록(저장)되기 전**에 0토큰 결정론 게이트를 거칩니다. 공용 모듈은 `workers/yt-strategy-extractor/src/intake-gate.js`입니다.

- **`POST /api/strategies/preflight`** (읽기 전용 · KV 쓰기 0건): 저장 전 점검.
  - 요청: `{ strategy, name?, category?, memo?, video?, id?, analysis_status? }` (또는 `{ candidate: {...} }`, 또는 전략 객체 자체)
  - 응답: `{ ok, dryRun, kvWrites: 0, recommendedAction, blocked, reason, duplicates, issues, remainingIssues, upgradeSuggestion: { before, after, repairs, rounds, grade, validationStatus, costValidation }, qualityReport, grade, score, validationStatus, costValidation, strategy }`
  - `recommendedAction`: `REGISTER` | `REPAIR_AND_REGISTER` | `WARN_DUPLICATE` | `WARN_DEAD_SIGNAL`
  - 감지 항목: 같은 영상 URL/videoId · 파라미터 지문(지표·손절·익절·밴드) 동일 · 같은 제목/coreLogic · 규칙 유사(strategy-guard 재사용) / `RSI_BAND_IMPOSSIBLE`, `COLLAPSED_LOWER_BOUND`, `EMPTY_RULE`, `EXPLICIT_NO_STOP_CONFLICT`, `TARGET_EQ_STOP`, `STOP_LOSS_EQ_1` 등
  - 자동 복원 루프(최대 3라운드): 기반 파라미터 → 1차 손익비(≥1.7R) → 최종 익절(≥1차×1.8). 원본은 `qualityReport.originalParams`에 보존
  - 비용 반영 정적 검증: KR 왕복 **0.41%**, US 왕복 **0.23%**(수수료 0.015%/측 + 거래세 0.18%(KR 매도) + 슬리피지 0.10%/측). 실측 시세가 없으므로 승률은 만들지 않고 `validationStatus: STATIC_VALID_NEEDS_OOS | STATIC_REPAIRED_NEEDS_OOS | BLOCKED_UNREPAIRABLE`로 정직하게 표기
  - 등급: `A/B/C/QUARANTINE`
- **`POST /api/strategies`** (기본 ON): 게이트 실행 후 중복 또는 복원 불가 죽은 신호이면 저장을 보류하고 **`409 { error: 'intake_blocked', reason, duplicates, issues, upgradeSuggestion, qualityReport }`** 반환.
  - `forceRegister: true` → 경고 확인 후 강제 등록(`intakeGate.forced: true` 기록)
  - `skipIntakeGate: true` → 기존 클라이언트 호환 우회(메타 없음)
  - `applyUpgrade: false` → 복원 제안은 보고서에만 남기고 원본 파라미터로 저장
  - 통과 시 저장 항목에 `qualityReport`·`intakeGate` 메타(원본 파라미터 보존)가 첨부됩니다.
- **`DELETE /api/strategies/:id`**: 게이트의 `[기존 중복 건 삭제]`가 재사용. 응답은 `{ ok, deleted, removed, id, count, categories, persisted }`로 정규화.
- **UI**: 저장/등록 클릭(및 분석 후 자동 등록) 시 먼저 `preflight`를 호출하고, 중복·죽은 신호가 감지되면 커스텀 모달(`#intakeGateBackdrop`, `confirm()/prompt()` 미사용)에 중복 목록·죽은 신호 원인(1줄씩)·`before → after` 복원 제안을 보여주고 `[자동 복원 후 재검증·등록]` / `[이 전략 삭제/취소]` / `[기존 중복 건 삭제]` / `[그래도 등록(강제)]` 버튼을 제공합니다. 목록 카드에는 `검증 완료` / `규칙 복원됨` / `OOS 검증 필요` 배지가 표시됩니다.
- **테스트**: `tests/intake-gate.test.mjs`(단위·API 30개), `tests/strategy-intake-gate-ui.spec.mjs`(Playwright 390px 4개). 실행: `npm test --prefix workers/yt-strategy-extractor` · `node --test tests/strategy-intake-gate-ui.spec.mjs`

## 시드 데이터 복원
앱 내 보관함의 **JSON 가져오기**에서 `data/strategies-seed-35.json`을 선택하면 사용설명법이 포함된 35개 매매법을 언제든 복원할 수 있습니다.
