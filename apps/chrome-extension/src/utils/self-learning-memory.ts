import { getDrishtiDb, type LearnedStepRow } from './drishti-db';

export type LearnedStepHint = LearnedStepRow;

export interface LearnedMemoryEntry {
  id: string;
  domain: string;
  goalKey: string;
  goalSample: string;
  steps: LearnedStepHint[];
  avoidSelectors: string[];
  successCount: number;
  failCount: number;
  lastUsedAt: number;
}

const LEGACY_STORAGE_KEY = 'drishtiLearnedMemory';
const MIGRATED_FLAG_KEY = 'drishtiLearnedMemoryMigratedV1';
const MAX_WORKFLOWS = 5000;
const MAX_FAILED_SELECTORS = 2000;
const MAX_STEPS_PER_ENTRY = 8;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'to', 'on', 'in', 'of', 'for', 'and', 'or', 'is', 'are', 'my',
  'me', 'kro', 'karo', 'kardo', 'krdo', 'par', 'pe', 'se', 'ko', 'ka', 'ki', 'ke',
  'ye', 'yeh', 'wo', 'woh', 'hai', 'hain', 'ek', 'please', 'pls', 'open', 'go',
]);

export function extractDomain(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function normalizeGoalKey(goal: string): string {
  const tokens = goal
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  return Array.from(new Set(tokens)).sort().slice(0, 8).join(' ');
}

function goalSimilarity(a: string, b: string): number {
  const setA = new Set(a.split(/\s+/).filter(Boolean));
  const setB = new Set(b.split(/\s+/).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap += 1;
  }
  return overlap / Math.max(setA.size, setB.size);
}

let migrationPromise: Promise<void> | null = null;

async function ensureMigratedToIndexedDb(): Promise<void> {
  if (migrationPromise) return migrationPromise;
  migrationPromise = (async () => {
    const db = getDrishtiDb();
    if (!db) return;
    try {
      const flags = await chrome.storage.local.get([MIGRATED_FLAG_KEY, LEGACY_STORAGE_KEY]);
      if (flags?.[MIGRATED_FLAG_KEY]) return;
      const legacy = Array.isArray(flags?.[LEGACY_STORAGE_KEY])
        ? (flags[LEGACY_STORAGE_KEY] as LearnedMemoryEntry[])
        : [];
      for (const entry of legacy) {
        if (entry.goalKey && entry.goalKey !== '__domain__' && Array.isArray(entry.steps) && entry.steps.length > 0) {
          const existing = await db.learnedWorkflows.where({ domain: entry.domain || '', goalKey: entry.goalKey }).first();
          if (!existing) {
            await db.learnedWorkflows.add({
              domain: entry.domain || '',
              goalKey: entry.goalKey,
              goalSample: entry.goalSample || entry.goalKey,
              steps: entry.steps.slice(0, MAX_STEPS_PER_ENTRY),
              successCount: Math.max(1, entry.successCount || 1),
              failCount: entry.failCount || 0,
              lastUsedAt: entry.lastUsedAt || Date.now(),
            });
          }
        }
        if (entry.domain && Array.isArray(entry.avoidSelectors)) {
          for (const sel of entry.avoidSelectors) {
            if (!sel) continue;
            const existing = await db.failedSelectors.where({ domain: entry.domain, selector: sel }).first();
            if (!existing) {
              await db.failedSelectors.add({
                domain: entry.domain,
                selector: sel,
                failCount: Math.max(1, entry.failCount || 1),
                lastUsedAt: entry.lastUsedAt || Date.now(),
              });
            }
          }
        }
      }
      await chrome.storage.local.set({ [MIGRATED_FLAG_KEY]: true });
    } catch {
      // Non-fatal migration error
    }
  })();
  return migrationPromise;
}

export type SiteContextType = 'media' | 'code' | 'docs' | 'search' | 'shopping' | 'social' | 'general';

export function classifySiteContext(rawUrl: string): SiteContextType {
  const domain = extractDomain(rawUrl);
  if (!domain) return 'general';
  if (/(youtube|youtu\.be|spotify|netflix|soundcloud|twitch|hotstar|primevideo)/i.test(domain)) return 'media';
  if (/(github|gitlab|bitbucket|stackoverflow|npmjs|pypi|codesandbox|codepen)/i.test(domain)) return 'code';
  if (/(wikipedia|developer\.mozilla|docs\.|readthedocs|notion|medium|dev\.to)/i.test(domain)) return 'docs';
  if (/(google\.|bing\.|duckduckgo|brave\.|perplexity)/i.test(domain)) return 'search';
  if (/(amazon|flipkart|ebay|shopify|myntra|meesho|books\.toscrape)/i.test(domain)) return 'shopping';
  if (/(x\.com|twitter|instagram|facebook|linkedin|reddit|discord|telegram|whatsapp)/i.test(domain)) return 'social';
  return 'general';
}

export async function getLearnedMemoryStats(): Promise<{
  workflows: number;
  avoidedSelectors: number;
  topDomains: Array<{ domain: string; count: number }>;
}> {
  const db = getDrishtiDb();
  if (!db) return { workflows: 0, avoidedSelectors: 0, topDomains: [] };
  await ensureMigratedToIndexedDb();
  try {
    const [workflows, avoidedSelectors, rows] = await Promise.all([
      db.learnedWorkflows.count(),
      db.failedSelectors.count(),
      db.learnedWorkflows.orderBy('successCount').reverse().limit(100).toArray(),
    ]);
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (!r.domain) continue;
      counts.set(r.domain, (counts.get(r.domain) || 0) + 1);
    }
    const topDomains = Array.from(counts.entries())
      .map(([domain, count]) => ({ domain, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);
    return { workflows, avoidedSelectors, topDomains };
  } catch {
    return { workflows: 0, avoidedSelectors: 0, topDomains: [] };
  }
}

export async function getRelevantLearnedHints(goal: string, url: string): Promise<string[]> {
  const db = getDrishtiDb();
  if (!db) return [];
  await ensureMigratedToIndexedDb();

  const domain = extractDomain(url);
  const contextType = classifySiteContext(url);
  const gKey = normalizeGoalKey(goal);
  const hints: string[] = [];
  if (domain) {
    hints.push(`CONTEXT [${contextType} | ${domain}]`);
  }

  try {
    // 1. Indexed domain lookup for learned workflows + recent global fallback
    const domainRows = domain ? await db.learnedWorkflows.where('domain').equals(domain).limit(40).toArray() : [];
    const recentRows = domainRows.length < 10 ? await db.learnedWorkflows.orderBy('lastUsedAt').reverse().limit(30).toArray() : [];
    const seen = new Set<number>();
    const candidates = [...domainRows, ...recentRows].filter((r) => {
      if (r.id === undefined || seen.has(r.id)) return false;
      seen.add(r.id);
      return true;
    });

    const scored = candidates
      .map((entry) => {
        const sameDomain = Boolean(domain && entry.domain === domain);
        const sim = gKey && entry.goalKey ? goalSimilarity(gKey, entry.goalKey) : 0;
        const score = (sameDomain ? 0.5 : 0) + sim + Math.min(entry.successCount, 5) * 0.05;
        return { entry, score, sameDomain, sim };
      })
      .filter((x) => x.sim >= 0.34 || (x.sameDomain && x.entry.successCount >= 1))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    for (const { entry } of scored) {
      if (entry.steps.length > 0) {
        const stepSummary = entry.steps
          .slice(0, 6)
          .map((s) => `${s.action}${s.selector ? `(${s.selector.slice(0, 35)})` : ''}${s.text ? ` "${s.text.slice(0, 20)}"` : ''}`)
          .join(' -> ');
        hints.push(`LEARNED [${entry.domain || 'any'} | ok:${entry.successCount}]: "${entry.goalSample.slice(0, 45)}" => ${stepSummary}`);
      }
    }

    // 2. Indexed domain lookup for failed selectors to avoid
    if (domain) {
      const avoided = await db.failedSelectors.where('domain').equals(domain).toArray();
      if (avoided.length > 0) {
        const topAvoid = avoided
          .sort((a, b) => b.failCount - a.failCount || b.lastUsedAt - a.lastUsedAt)
          .slice(0, 4)
          .map((x) => x.selector);
        hints.push(`AVOID [${domain}]: ${topAvoid.join(', ')}`);
      }
    }
  } catch {
    // Graceful degradation on IndexedDB read errors
  }

  return hints.slice(0, 4);
}

export async function recordSuccessfulMission(
  goal: string,
  url: string,
  steps: LearnedStepHint[]
): Promise<void> {
  const db = getDrishtiDb();
  if (!db) return;
  await ensureMigratedToIndexedDb();

  const gKey = normalizeGoalKey(goal);
  if (!gKey || steps.length === 0) return;
  const domain = extractDomain(url);
  const compactSteps = steps
    .filter((s) => s && s.action && s.action !== 'done' && s.action !== 'wait')
    .slice(0, MAX_STEPS_PER_ENTRY)
    .map((s) => ({
      action: String(s.action).slice(0, 24),
      ...(s.selector ? { selector: String(s.selector).slice(0, 80) } : {}),
      ...(s.text ? { text: String(s.text).slice(0, 40) } : {}),
      ...(s.url ? { url: String(s.url).slice(0, 80) } : {}),
    }));
  if (compactSteps.length === 0) return;

  try {
    const existing = await db.learnedWorkflows.where({ domain, goalKey: gKey }).first();
    if (existing && existing.id !== undefined) {
      await db.learnedWorkflows.update(existing.id, {
        successCount: existing.successCount + 1,
        steps: compactSteps,
        lastUsedAt: Date.now(),
      });
    } else {
      await db.learnedWorkflows.add({
        domain,
        goalKey: gKey,
        goalSample: goal.slice(0, 90),
        steps: compactSteps,
        successCount: 1,
        failCount: 0,
        lastUsedAt: Date.now(),
      });
      const count = await db.learnedWorkflows.count();
      if (count > MAX_WORKFLOWS) {
        const oldest = await db.learnedWorkflows.orderBy('lastUsedAt').limit(count - MAX_WORKFLOWS).primaryKeys();
        await db.learnedWorkflows.bulkDelete(oldest);
      }
    }
  } catch {
    // Ignore IndexedDB write errors safely
  }
}

export async function recordFailedSelector(url: string, selector: string): Promise<void> {
  const db = getDrishtiDb();
  if (!db) return;
  await ensureMigratedToIndexedDb();

  const domain = extractDomain(url);
  const cleanSel = String(selector || '').trim().slice(0, 80);
  if (!domain || !cleanSel || cleanSel.startsWith('@e')) return;

  try {
    const existing = await db.failedSelectors.where({ domain, selector: cleanSel }).first();
    if (existing && existing.id !== undefined) {
      await db.failedSelectors.update(existing.id, {
        failCount: existing.failCount + 1,
        lastUsedAt: Date.now(),
      });
    } else {
      await db.failedSelectors.add({
        domain,
        selector: cleanSel,
        failCount: 1,
        lastUsedAt: Date.now(),
      });
      const count = await db.failedSelectors.count();
      if (count > MAX_FAILED_SELECTORS) {
        const oldest = await db.failedSelectors.orderBy('lastUsedAt').limit(count - MAX_FAILED_SELECTORS).primaryKeys();
        await db.failedSelectors.bulkDelete(oldest);
      }
    }
  } catch {
    // Ignore IndexedDB write errors safely
  }
}
