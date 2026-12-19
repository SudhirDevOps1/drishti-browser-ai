import { getDrishtiDb, type UserPrefCategory, type UserPreferenceRecord } from './drishti-db';

const MAX_PREFS = 60;

export interface DetectedPreference {
  key: string;
  category: UserPrefCategory;
  value: string;
}

function slugKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

/**
 * Lightweight, zero-token deterministic extractor for English & Hinglish user preferences.
 */
export function extractPersonalPreferences(message: string): DetectedPreference[] {
  const text = String(message || '').replace(/\s+/g, ' ').trim();
  if (text.length < 5 || text.length > 500) return [];
  const found: DetectedPreference[] = [];

  // Name: "mera naam Sudhir hai" / "my name is Sudhir"
  const nameMatch = text.match(/(?:mera naam|my name is|i am called)\s+([a-z][a-z\s]{1,28}?)(?:\s+hai\b|[.,!?]|$)/i);
  if (nameMatch?.[1]) {
    found.push({ key: 'user_name', category: 'profile', value: nameMatch[1].trim() });
  }

  // Favorite: "mera favorite song X hai" / "my favorite color is X"
  const favMatch = text.match(/(?:mera|meri|my)\s+(?:fav(?:ou?rite)?|pasandida)\s+([a-z]{2,18})\s+(?:is\s+)?(.{2,60}?)(?:\s+hai\b|[.,!?]|$)/i);
  if (favMatch?.[1] && favMatch?.[2]) {
    found.push({
      key: `favorite_${slugKey(favMatch[1])}`,
      category: 'favorite',
      value: favMatch[2].trim(),
    });
  }

  // Likes: "mujhe X pasand hai" / "i like X" / "i love X" / "i prefer X"
  const likeMatch = text.match(/(?:mujhe)\s+(.{2,60}?)\s+(?:pasand|accha lagta|bahut pasand)\s+hai/i);
  if (likeMatch?.[1]) {
    const val = likeMatch[1].trim();
    found.push({ key: `like_${slugKey(val.slice(0, 24))}`, category: 'favorite', value: val });
  } else {
    const enLikeMatch = text.match(/\b(?:i\s+(?:really\s+)?(?:like|love|prefer))\s+(.{2,60}?)(?:[.,!?]|$)/i);
    if (enLikeMatch?.[1] && !/\b(to|that|it|this)\b/i.test(enLikeMatch[1].trim().split(' ')[0])) {
      const val = enLikeMatch[1].trim();
      found.push({ key: `like_${slugKey(val.slice(0, 24))}`, category: 'favorite', value: val });
    }
  }

  // Language preference: "hamesha hindi mein jawab do" / "always reply in Hinglish"
  const langMatch = text.match(/(?:hamesha|always)\s+(?:reply|jawab|baat|respond)?\s*(?:in\s+)?(hinglish|hindi|english)\s*(?:mein|me|do|kro|karo)?/i);
  if (langMatch?.[1]) {
    found.push({
      key: 'preferred_language',
      category: 'language',
      value: langMatch[1].charAt(0).toUpperCase() + langMatch[1].slice(1).toLowerCase(),
    });
  }

  // Explicit remember note: "yaad rakhna ..." / "remember that ..."
  const remMatch = text.match(/(?:yaad rakhna|remember(?:\s+that)?)\s+(.{4,120})/i);
  if (remMatch?.[1]) {
    const val = remMatch[1].trim().replace(/[.,!?]+$/, '');
    found.push({ key: `note_${slugKey(val.slice(0, 28))}`, category: 'note', value: val });
  }

  // Never store sensitive credentials/tokens in preference memory
  return found.filter((p) => !/(password|api[_ -]?key|secret|token|otp|cvv|card number)/i.test(p.value));
}

export async function saveUserPreferencesFromMessage(message: string): Promise<number> {
  const detected = extractPersonalPreferences(message);
  if (detected.length === 0) return 0;
  const db = getDrishtiDb();
  if (!db) return 0;
  try {
    let saved = 0;
    for (const pref of detected) {
      const existing = await db.userPreferences.where('key').equals(pref.key).first();
      if (existing && existing.id !== undefined) {
        await db.userPreferences.update(existing.id, {
          value: pref.value,
          category: pref.category,
          updatedAt: Date.now(),
        });
      } else {
        await db.userPreferences.add({
          key: pref.key,
          category: pref.category,
          value: pref.value,
          updatedAt: Date.now(),
        });
      }
      saved += 1;
    }
    const total = await db.userPreferences.count();
    if (total > MAX_PREFS) {
      const oldest = await db.userPreferences.orderBy('updatedAt').limit(total - MAX_PREFS).primaryKeys();
      await db.userPreferences.bulkDelete(oldest);
    }
    return saved;
  } catch {
    return 0;
  }
}

export async function listUserPreferences(): Promise<UserPreferenceRecord[]> {
  const db = getDrishtiDb();
  if (!db) return [];
  try {
    return await db.userPreferences.orderBy('updatedAt').reverse().limit(MAX_PREFS).toArray();
  } catch {
    return [];
  }
}

export async function getUserPreferencesPromptBlock(): Promise<string> {
  const prefs = await listUserPreferences();
  if (prefs.length === 0) return '';
  const lines = prefs
    .slice(0, 15)
    .map((p) => `- [${p.category}] ${p.key.replace(/_/g, ' ')}: ${p.value}`);
  return `User Personal Memory & Preferences (personalize replies & choices naturally without repeating awkwardly):\n${lines.join('\n')}`;
}
