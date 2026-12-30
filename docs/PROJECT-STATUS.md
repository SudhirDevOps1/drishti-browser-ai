# Project Status — Drishti Browser AI

- **Version:** `0.1.4` (SSOT verified via `node scripts/version.mjs verify`)
- **Build:** `pnpm -r run build` (all workspace projects including `apps/chrome-extension`, `apps/mcp-server`, `apps/local-bridge`, `apps/web-showcase`)
- **Unit Tests:** `pnpm test` (`77/77` passing across 14 files via Vitest)
- **E2E Smoke & Fixture Matrix:** `pnpm test:e2e` (`6/6` Playwright Chromium checks: `extension.smoke.mjs` + `fixtures.matrix.mjs` covering cross-origin `<iframe>`, closed Shadow DOM, and `Self-Learning Memory` / `Auto-Heal` UI)
- **Core Capabilities:**
  - **Native Messaging + Named Pipe** (`com.drishti.bridge` / `\\.\pipe\drishti-bridge`) across Chrome, Brave, Edge & Chromium with automatic `ws://127.0.0.1:7483` fallback
  - **Persistent `chrome.debugger` sessions** (`CdpSessionManager`, 2s attach timeout, 60s idle auto-detach) for low-latency clicks, `evaluate`, and `printToPDF`
  - **Popup Bridge Power Switch (`Turn OFF` / `Turn ON`):** Persists `bridgeEnabled`, cleanly closes Native Host / WebSocket, stops reconnect loops, and detaches debugger sessions
  - **71 MCP Tools** (`DRISHTI_LAZY_TOOLS=1` **20-tool** core mode + `browser_run` batching + `saveAs`/`{{var}}` interpolation) & full CLI parity (`scripts/drishti-exec.mjs batch`, `doctor`, `wait_idle`, `smart_extract`, `vitals --deep`, `replay_workflow --auto-heal`) over Named Pipe
  - **Next-Gen Capabilities:** Universal **`browser_smart_extract`** cascade (`jsonld` priority-sorted → `hydration` → noise-filtered `api` → `table` → chrome/spacer-free `cards` → real-DOM `article` Markdown with `## Key Details` + `maxChars` + domain recipe cache), opt-in cross-origin `<iframe>` (`allFrames: true`, `@fN-eM` refs) + CDP `pierce: true` closed Shadow DOM traversal, **0-Token Compiled Workflow Replay** (with optional capped `autoHeal` saving updated selectors to Dexie), **Lightweight Web Vitals** (`browser_vitals`, ~90 tokens; `deep: true` adds CDP `Performance.getMetrics` + `Runtime.getHeapUsage` + long tasks + slow resources), WebMCP (`browser_webmcp_discover` / `browser_webmcp_call`), Structured Smart Extractor (`browser_extract_structured`), and Live CDP API Capture (`browser_capture_api`)
  - **Cross-OS Native Host Installer:** Windows Registry + macOS & Linux POSIX `drishti-native-host.sh` (`0o755`) parity in `scripts/install-native-host.mjs`
  - **Visible-Only Compact DOM Snapshots** (`visibleOnly: true`, `120`-char caps, zero hidden-ref duplicates) & `wait_download` async download tracking
  - **Batched Live Benchmark (NPM + GitHub Trending TS + Wikipedia + MDN):** `8` calls, `100%` (`8/8`) pass rate, `4,119` fresh tokens, `21.31 s` total, `8` PNGs + `report.pdf`
  - Persistent SQLite (`node:sqlite`, `schema.sql`) workflow cache, selector cache, TTL task memory, and 5-min undo snapshots
  - Zero-clone `pnpm native:install && pnpm setup:agent` supporting Antigravity, Gemini CLI, OpenCode, Claude Code, Cursor, and OpenAI Codex
- **Known Security/CSP Status:** No `eval()` / `new Function()` or `dangerouslySetInnerHTML` in extension UI/background; auth tokens masked in bridge logs.
