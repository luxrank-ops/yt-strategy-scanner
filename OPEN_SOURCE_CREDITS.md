# Open Source Credits & Integration Guide (v5.0)

`yt-strategy-scanner-v5` integrates the following 4 verified GitHub open-source repositories. Each module is wrapped in a safe adapter with a **pure-JS / built-in fallback**, so the app runs cleanly even before `npm install` or in offline/sandboxed browsers.

## 1. YouTube Transcript & Metadata — `yt-strategy-extractor`
- **Repository**: [ericmmartin/youtube-transcript-plus](https://github.com/ericmmartin/youtube-transcript-plus)
- **Role**: Innertube ANDROID client + `captionTracks` priority + `videoFetch`/`playerFetch`/`transcriptFetch` adapter with caching & retry.
- **Fallback**: Built-in Innertube/watch/oEmbed fetcher automatically runs if the package is not installed or blocked.
- **Install**:
  ```bash
  cd yt-strategy-extractor && npm install
  ```
- **License**: Please check the repository's `LICENSE` file before commercial redistribution.

## 2. Technical Indicators — `toss-strategy-scanner`
- **Repository**: [ixjb94/indicators-js](https://github.com/ixjb94/indicators-js) (`@ixjb94/indicators-js`, zero-dependency ~30KB)
- **Role**: Calculates SMA, EMA, RSI, MACD, **Bollinger Bands (`%B`)**, and **ATR** (volatility-based stop-loss reference) via `src/indicators.js`.
- **Fallback**: Built-in pure-JS formulas compute identical indicators if the package is unavailable.
- **Install**:
  ```bash
  cd toss-strategy-scanner && npm install
  ```
- **License**: Please check the repository's `LICENSE` file before commercial redistribution.

## 3. Toss Securities Open API SDK — `toss-strategy-scanner`
- **Repository**: [nbsp1221/tossinvest-openapi](https://github.com/nbsp1221/tossinvest-openapi) (OpenAPI 1.1.1 SDK, OAuth2 Client Credentials)
- **Role**: Adapter interface in `src/toss-adapter.js`. Activates only when `TOSS_MODE="live"` and both `TOSS_CLIENT_ID` / `TOSS_CLIENT_SECRET` are configured.
- **Fallback**: Automatically stays on `yahoo-finance-live` while waiting for PARTNER approval or when live mode is off.
- **License**: Please check the repository's `LICENSE` file and Toss Securities Open API terms of service.

## 4. Interactive Candlestick Charts — `mini-apps/yt-strategy-scanner/index.html`
- **Repository**: [tradingview/lightweight-charts](https://github.com/tradingview/lightweight-charts)
- **Role**: Optional interactive zoom/pan candlestick chart in the stock detail view with `createPriceLine` overlays for buy band, 1st sell target, stop-loss, and take-profit.
- **Fallback**: Offline, sandboxed, or CDN-blocked environments automatically fall back to the built-in SVG candlestick chart. PDF printing (`@media print`) and standalone HTML report downloads always use the crisp SVG chart.
- **License**: Apache-2.0 (see repository `LICENSE` and TradingView attribution requirements).
