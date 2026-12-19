# Drishti Browser AI — Known Limits

Drishti Browser AI operates directly inside your real Google Chrome / Brave browser using Manifest V3 (`chrome.tabs`, `chrome.scripting`, `chrome.debugger`, and `chrome.downloads`). The following platform and design boundaries apply:

1. **No `chrome://` or `chrome-extension://` scripting:** Chrome blocks content/script injection on internal browser pages (`chrome://settings`, `chrome://extensions`, Chrome Web Store, etc.).
2. **PDF Reading & Local `file://` URLs:** Chrome's built-in PDF viewer renders inside an isolated plugin frame (`<embed>`), so `browser_get_text` and `browser_snapshot` return empty DOM text. In Chat mode, Drishti automatically falls back to **Gemini Native PDF (`application/pdf`)** or a **visual viewport screenshot**; for full multi-page local `file://` PDF fetching, enable **Allow access to file URLs** in `chrome://extensions` (or drag-and-drop the file into Chat).
3. **No cross-origin iframes or closed shadow DOM:** Script injection runs with `all_frames: false` in the top document; cross-origin `<iframe>` elements and `mode: 'closed'` Shadow DOM roots are not traversed.
4. **No CAPTCHA / 2FA solving:** Anti-bot challenges (reCAPTCHA, hCaptcha, Cloudflare Turnstile, MFA/OTP prompts) are never bypassed or solved automatically. Use `browser_request_human_help` to pause and hand control to the user.
5. **Screenshots (Viewport + Full-Page CDP):** `browser_screenshot` captures the visible viewport by default (`captureVisibleTab`), and supports `fullPage: true` via CDP `Page.captureScreenshot` (`captureBeyondViewport: true`) when full-page capture is requested.
6. **Batch compare capped at 3 URLs:** `browser_batch_compare` limits concurrent tab comparisons to a maximum of 3 URLs per call to keep tab count, memory, and inline token usage bounded.
