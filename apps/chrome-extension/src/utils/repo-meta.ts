import { useEffect, useState } from 'react';

export const GITHUB_REPO_URL = 'https://github.com/SudhirDevOps1/drishti-browser-ai';
export const GITHUB_DEV_URL = 'https://github.com/SudhirDevOps1';
export const GITHUB_DEV_HANDLE = '@SudhirDevOps1';
export const GITHUB_ISSUES_URL = 'https://github.com/SudhirDevOps1/drishti-browser-ai/issues';
export const GITHUB_RELEASES_URL = 'https://github.com/SudhirDevOps1/drishti-browser-ai/releases';
export const GITHUB_LICENSE_URL = 'https://github.com/SudhirDevOps1/drishti-browser-ai/blob/main/LICENSE';
export const PROJECT_WEBSITE_URL = 'https://sudhirdevops1.github.io/drishti-browser-ai/';
export const PROJECT_LICENSE_NAME = 'MIT License';
export const PROJECT_VERSION = 'v0.1.4';
export const GITHUB_STARS_API = 'https://api.github.com/repos/SudhirDevOps1/drishti-browser-ai';

const STARS_CACHE_KEY = 'drishtiGitHubStarsCache';
const STARS_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

interface StarsCacheEntry {
  count: number;
  fetchedAt: number;
}

export function formatStarCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 1000) {
    const val = (count / 1000).toFixed(count >= 10000 ? 0 : 1);
    return `${val.replace(/\.0$/, '')}k`;
  }
  return String(Math.floor(count));
}

export function useGitHubStars(): number | null {
  const [stars, setStars] = useState<number | null>(null);

  useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const stored = await chrome.storage.local.get(STARS_CACHE_KEY);
        const cached = stored?.[STARS_CACHE_KEY] as StarsCacheEntry | undefined;
        if (cached && typeof cached.count === 'number') {
          if (active) setStars(cached.count);
          if (Date.now() - (cached.fetchedAt || 0) < STARS_CACHE_TTL_MS) {
            return;
          }
        }
      } catch {
        // Ignore storage read errors
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const resp = await fetch(GITHUB_STARS_API, {
          headers: { Accept: 'application/vnd.github+json' },
          signal: controller.signal,
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as { stargazers_count?: unknown };
        if (typeof data?.stargazers_count === 'number' && Number.isFinite(data.stargazers_count)) {
          const count = Math.floor(data.stargazers_count);
          if (active) setStars(count);
          chrome.storage.local
            .set({ [STARS_CACHE_KEY]: { count, fetchedAt: Date.now() } })
            .catch(() => {});
        }
      } catch {
        // Offline or rate-limited — keep cached or null
      } finally {
        clearTimeout(timer);
      }
    };

    void load();
    return () => {
      active = false;
    };
  }, []);

  return stars;
}
