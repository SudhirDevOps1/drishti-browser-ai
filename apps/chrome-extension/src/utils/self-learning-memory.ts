export interface LearnedStepHint {
  action: string;
  selector?: string;
  text?: string;
  url?: string;
}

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

const STORAGE_KEY = 'drishtiLearnedMemory';
const MAX_ENTRIES = 100;
const MAX_STEPS_PER_ENTRY = 8;
const MAX_AVOID_PER_ENTRY = 8;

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

export async function loadLearnedMemory(): Promise<LearnedMemoryEntry[]> {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    return Array.isArray(res?.[STORAGE_KEY]) ? (res[STORAGE_KEY] as LearnedMemoryEntry[]) : [];
  } catch {
    return [];
  }
}

async function saveLearnedMemory(entries: LearnedMemoryEntry[]): Promise<void> {
  const trimmed = [...entries]
    .sort((a, b) => b.successCount * 10 - b.failCount * 3 + b.lastUsedAt / 1e12 - (a.successCount * 10 - a.failCount * 3 + a.lastUsedAt / 1e12))
    .slice(0, MAX_ENTRIES);
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: trimmed });
  } catch {
    // Ignore storage quota errors safely
  }
}

export async function getRelevantLearnedHints(goal: string, url: string): Promise<string[]> {
  const domain = extractDomain(url);
  const gKey = normalizeGoalKey(goal);
  const entries = await loadLearnedMemory();
  if (entries.length === 0) return [];

  const scored = entries
    .map((entry) => {
      const sameDomain = Boolean(domain && entry.domain === domain);
      const sim = gKey && entry.goalKey ? goalSimilarity(gKey, entry.goalKey) : 0;
      const score = (sameDomain ? 0.5 : 0) + sim + Math.min(entry.successCount, 5) * 0.05;
      return { entry, score, sameDomain, sim };
    })
    .filter((x) => x.sim >= 0.34 || (x.sameDomain && (x.entry.avoidSelectors.length > 0 || x.entry.successCount >= 1)))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  const hints: string[] = [];
  for (const { entry } of scored) {
    if (entry.steps.length > 0 && entry.successCount > 0) {
      const stepSummary = entry.steps
        .slice(0, 6)
        .map((s) => `${s.action}${s.selector ? `(${s.selector.slice(0, 35)})` : ''}${s.text ? ` "${s.text.slice(0, 20)}"` : ''}`)
        .join(' -> ');
      hints.push(`LEARNED [${entry.domain || 'any'} | ok:${entry.successCount}]: "${entry.goalSample.slice(0, 45)}" => ${stepSummary}`);
    }
    if (entry.avoidSelectors.length > 0 && domain && entry.domain === domain) {
      hints.push(`AVOID [${entry.domain}]: ${entry.avoidSelectors.slice(0, 4).join(', ')}`);
    }
  }
  return hints.slice(0, 4);
}

export async function recordSuccessfulMission(
  goal: string,
  url: string,
  steps: LearnedStepHint[]
): Promise<void> {
  const gKey = normalizeGoalKey(goal);
  if (!gKey || steps.length === 0) return;
  const domain = extractDomain(url);
  const entries = await loadLearnedMemory();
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

  const existing = entries.find((e) => e.domain === domain && e.goalKey === gKey);
  if (existing) {
    existing.successCount += 1;
    existing.steps = compactSteps;
    existing.lastUsedAt = Date.now();
  } else {
    entries.push({
      id: `mem-${Date.now().toString(36)}`,
      domain,
      goalKey: gKey,
      goalSample: goal.slice(0, 90),
      steps: compactSteps,
      avoidSelectors: [],
      successCount: 1,
      failCount: 0,
      lastUsedAt: Date.now(),
    });
  }
  await saveLearnedMemory(entries);
}

export async function recordFailedSelector(url: string, selector: string): Promise<void> {
  const domain = extractDomain(url);
  const cleanSel = String(selector || '').trim().slice(0, 80);
  if (!domain || !cleanSel || cleanSel.startsWith('@e')) return;
  const entries = await loadLearnedMemory();
  const existing = entries.find((e) => e.domain === domain && e.goalKey === `__domain__`);
  if (existing) {
    existing.failCount += 1;
    existing.lastUsedAt = Date.now();
    if (!existing.avoidSelectors.includes(cleanSel)) {
      existing.avoidSelectors = [cleanSel, ...existing.avoidSelectors].slice(0, MAX_AVOID_PER_ENTRY);
    }
  } else {
    entries.push({
      id: `dom-${Date.now().toString(36)}`,
      domain,
      goalKey: '__domain__',
      goalSample: domain,
      steps: [],
      avoidSelectors: [cleanSel],
      successCount: 0,
      failCount: 1,
      lastUsedAt: Date.now(),
    });
  }
  await saveLearnedMemory(entries);
}
