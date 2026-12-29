## 변경 요약
-

## 체크리스트
- [ ] **앱 셸(`index.html`·`js/`)을 변경했으면 `sw.js`의 `CACHE_NAME`을 범프했다** (`yt-strategy-scanner-v22.N` → `v22.N+1`) — 홈 화면 PWA 캐시 갱신 필수
- [ ] `node --test tests/pwa-cache-hf-guard.test.mjs` 통과 (CACHE_NAME 형식·버전 정합·APP_SHELL·HF 빈 catch 금지)
- [ ] 거래·PIN·텔레그램 시크릿 등 안전 로직 무변경 확인
