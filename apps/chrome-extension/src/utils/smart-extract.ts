/**
 * Pure helpers for real-time Auto-Extract Cascade (`SMART_EXTRACT`):
 *   1. JSON-LD / Hydration JSON (`__NEXT_DATA__`, `__INITIAL_STATE__`)
 *   2. Live API JSON detection (filters analytics/telemetry noise)
 *   3. Tables & repeated card patterns
 *   4. Defuddle clean Markdown fallback
 */

export type ExtractStrategy = 'jsonld' | 'hydration' | 'api' | 'table' | 'cards' | 'article';

export interface SmartExtractRecipe {
  domain: string;
  strategy: ExtractStrategy;
  selector?: string;
  apiPattern?: string;
  hitCount: number;
  updatedAt: number;
}

const NOISE_API_RE =
  /(google-analytics|googletagmanager|doubleclick|googlesyndication|facebook\.com\/tr|connect\.facebook|clarity\.ms|hotjar|sentry\.io|datadog|mixpanel|segment\.io|amplitude|intercom|posthog|beacon|telemetry|metrics|analytics|collect\?|log_event|\.woff2?|\.ttf|\.png|\.jpe?g|\.webp|\.svg|\.css|\.js(\?|$))/i;

const RECIPE_STORAGE_KEY = 'drishtiSmartExtractRecipes';
const MAX_RECIPES = 200;

export function isNoiseApiUrl(url: string): boolean {
  const s = String(url || '').trim();
  if (!s) return true;
  if (!/^https?:\/\//i.test(s) && !s.startsWith('/')) return true;
  return NOISE_API_RE.test(s);
}

export function extractDataApisFromRequests(
  requests: Array<{ url?: string; method?: string; status?: number; contentType?: string; failed?: boolean }>
): Array<{ url: string; method: string; status: number }> {
  const seen = new Set<string>();
  const out: Array<{ url: string; method: string; status: number }> = [];
  for (const r of requests || []) {
    const url = String(r.url || '');
    if (!url || r.failed) continue;
    if (isNoiseApiUrl(url)) continue;
    const status = typeof r.status === 'number' ? r.status : 0;
    if (status >= 400) continue;
    const ct = String(r.contentType || '').toLowerCase();
    const looksLikeApi =
      ct.includes('json') ||
      /\/(api|graphql|v\d+|rest|search|items|products|feed|data|listing|repos)(\/|\?|$)/i.test(url);
    if (!looksLikeApi) continue;
    const key = url.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url, method: String(r.method || 'GET').toUpperCase(), status });
    if (out.length >= 10) break;
  }
  return out;
}

export function scoreExtractedItems(items: unknown[]): number {
  if (!Array.isArray(items) || items.length === 0) return 0;
  let nonEmptyFields = 0;
  const sample = items.slice(0, 10);
  for (const it of sample) {
    if (it && typeof it === 'object' && !Array.isArray(it)) {
      nonEmptyFields += Object.values(it as Record<string, unknown>).filter(
        (v) => v !== null && v !== undefined && String(v).trim().length > 0
      ).length;
    } else if (it !== null && it !== undefined && String(it).trim().length > 0) {
      nonEmptyFields += 1;
    }
  }
  const avgFields = nonEmptyFields / sample.length;
  if (items.length >= 3 && avgFields >= 2) return Math.min(100, 60 + items.length * 2 + avgFields * 3);
  if (items.length >= 1 && avgFields >= 2) return Math.min(59, 30 + items.length * 4 + avgFields * 3);
  return Math.min(29, items.length * 5);
}

export function parseJsonScriptSafely(raw: string): unknown | null {
  const s = String(raw || '').trim();
  if (!s || s.length > 500_000) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

const HIGH_VALUE_SCHEMA_TYPES = new Set([
  'product',
  'article',
  'newsarticle',
  'blogposting',
  'recipe',
  'jobposting',
  'videoobject',
  'event',
  'book',
  'course',
  'softwareapplication',
]);

export function flattenJsonLd(items: unknown[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (Array.isArray(rec['@graph'])) {
        rec['@graph'].forEach(visit);
        return;
      }
      out.push(rec);
    }
  };
  items.forEach(visit);
  return out;
}

const PLACEHOLDER_IMG_RE =
  /(spacer\.png|blank\.gif|pixel\.gif|1x1|\/avatar\/|data:image\/svg|youtubeicon|w=\d+&blur=|transparent\.png|loading\.gif)/i;

export function isPlaceholderImageUrl(url: string): boolean {
  const s = String(url || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return true;
  return PLACEHOLDER_IMG_RE.test(s);
}

export function isUsableLinkUrl(url: string): boolean {
  const s = String(url || '').trim();
  if (!s || s === '#') return false;
  if (/^(javascript:|mailto:|tel:|data:)/i.test(s)) return false;
  return true;
}

const LOW_VALUE_SCHEMA_TYPES = new Set(['breadcrumblist', 'website', 'organization', 'mobileapplication', 'searchaction']);

function jsonLdPriorityRank(item: Record<string, unknown>): number {
  const rawType = item['@type'];
  const types = (Array.isArray(rawType) ? rawType : [rawType]).map((t) => String(t || '').toLowerCase());
  if (types.some((t) => HIGH_VALUE_SCHEMA_TYPES.has(t))) return 0;
  if (types.some((t) => LOW_VALUE_SCHEMA_TYPES.has(t))) return 2;
  return 1;
}

export function sortJsonLdByPriority(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [...items].sort((a, b) => jsonLdPriorityRank(a) - jsonLdPriorityRank(b));
}

export function scoreJsonLdItems(items: Array<Record<string, unknown>>): number {
  if (!items.length) return 0;
  let score = scoreExtractedItems(items);
  for (const item of items) {
    const rawType = item['@type'];
    const types = Array.isArray(rawType) ? rawType : [rawType];
    if (types.some((t) => HIGH_VALUE_SCHEMA_TYPES.has(String(t || '').toLowerCase()))) {
      score = Math.max(score, 92);
      break;
    }
  }
  return Math.min(100, score);
}

export function pickBestCandidate<T extends { strategy: ExtractStrategy; score: number }>(
  candidates: T[]
): T | null {
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => b.score - a.score)[0];
}

export function compactJsonPreview(value: unknown, maxItems = 25): unknown {
  if (Array.isArray(value)) return value.slice(0, maxItems);
  return value;
}

export async function getSmartExtractRecipe(domain: string): Promise<SmartExtractRecipe | null> {
  if (!domain || typeof chrome === 'undefined' || !chrome.storage?.local) return null;
  try {
    const res = await chrome.storage.local.get([RECIPE_STORAGE_KEY]);
    const map = (res[RECIPE_STORAGE_KEY] || {}) as Record<string, SmartExtractRecipe>;
    return map[domain] || null;
  } catch {
    return null;
  }
}

export async function saveSmartExtractRecipe(
  domain: string,
  strategy: ExtractStrategy,
  meta: { selector?: string; apiPattern?: string } = {}
): Promise<void> {
  if (!domain || typeof chrome === 'undefined' || !chrome.storage?.local) return;
  try {
    const res = await chrome.storage.local.get([RECIPE_STORAGE_KEY]);
    const map = { ...((res[RECIPE_STORAGE_KEY] || {}) as Record<string, SmartExtractRecipe>) };
    const prev = map[domain];
    map[domain] = {
      domain,
      strategy,
      selector: meta.selector ?? prev?.selector,
      apiPattern: meta.apiPattern ?? prev?.apiPattern,
      hitCount: (prev?.hitCount || 0) + 1,
      updatedAt: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > MAX_RECIPES) {
      keys
        .sort((a, b) => (map[a].updatedAt || 0) - (map[b].updatedAt || 0))
        .slice(0, keys.length - MAX_RECIPES)
        .forEach((k) => delete map[k]);
    }
    await chrome.storage.local.set({ [RECIPE_STORAGE_KEY]: map });
  } catch {
    // Non-fatal cache write
  }
}
