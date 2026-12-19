# Project Status — Drishti Browser AI

- **Version:** `0.1.4` (SSOT verified via `node scripts/version.mjs verify`)
- **Build:** `pnpm -r run build` (all workspace projects including `apps/chrome-extension`, `apps/mcp-server`, `apps/local-bridge`, `apps/web-showcase`)
- **Unit Tests:** `pnpm test` (`46/46` passing across 9 files via Vitest)
- **E2E Smoke Tests:** `pnpm test:e2e` (`4/4` Playwright Chromium checks: `popup.html`, `sidepanel.html`, `options.html`, live HTTP fixture)
- **Core Capabilities:**
  - **Native Messaging + Named Pipe** (`com.drishti.bridge` / `\\.\pipe\drishti-bridge`) across Chrome, Brave, Edge & Chromium with automatic `ws://127.0.0.1:7483` fallback
  - **Persistent `chrome.debugger` sessions** (`CdpSessionManager`, 2s attach timeout, 60s idle auto-detach) for low-latency clicks, `evaluate`, and `printToPDF`
  - **Popup Bridge Power Switch (`Turn OFF` / `Turn ON`):** Persists `bridgeEnabled`, cleanly closes Native Host / WebSocket, stops reconnect loops, and detaches debugger sessions
  - **68 MCP Tools** (`DRISHTI_LAZY_TOOLS=1` core mode + `browser_run` batching + `saveAs`/`{{var}}` interpolation) & full CLI parity (`scripts/drishti-exec.mjs batch`, `doctor`, `wait_idle`) over Named Pipe
  - **Next-Gen Capabilities:** CDP Accessibility Tree (`browser_axtree` + `backendNodeId` click), WebMCP (`browser_webmcp_discover` / `browser_webmcp_call`), Structured Smart Extractor (`browser_extract_structured`), and Live CDP API Capture (`browser_capture_api`)
  - **Visible-Only Compact DOM Snapshots** (`visibleOnly: true`, `120`-char caps, zero hidden-ref duplicates) & `wait_download` async download tracking
  - **Batched Live Benchmark (NPM + GitHub Trending TS + Wikipedia + MDN):** `8` calls, `100%` (`8/8`) pass rate, `4,119` fresh tokens, `21.31 s` total, `8` PNGs + `report.pdf`
  - Persistent SQLite (`node:sqlite`, `schema.sql`) workflow cache, selector cache, TTL task memory, and 5-min undo snapshots
  - Zero-clone `pnpm native:install && pnpm setup:agent` supporting Antigravity, Gemini CLI, OpenCode, Claude Code, Cursor, and OpenAI Codex
- **Known Security/CSP Status:** No `eval()` / `new Function()` or `dangerouslySetInnerHTML` in extension UI/background; auth tokens masked in bridge logs.
