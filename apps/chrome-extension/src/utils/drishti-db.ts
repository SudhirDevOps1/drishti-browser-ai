import Dexie, { type Table } from 'dexie';

export interface LearnedStepRow {
  action: string;
  selector?: string;
  text?: string;
  url?: string;
}

export interface LearnedWorkflowRecord {
  id?: number;
  domain: string;
  goalKey: string;
  goalSample: string;
  steps: LearnedStepRow[];
  successCount: number;
  failCount: number;
  lastUsedAt: number;
}

export interface FailedSelectorRecord {
  id?: number;
  domain: string;
  selector: string;
  failCount: number;
  lastUsedAt: number;
}

export type UserPrefCategory = 'favorite' | 'language' | 'style' | 'profile' | 'note';

export interface UserPreferenceRecord {
  id?: number;
  key: string;
  category: UserPrefCategory;
  value: string;
  updatedAt: number;
}

class DrishtiDatabase extends Dexie {
  learnedWorkflows!: Table<LearnedWorkflowRecord, number>;
  failedSelectors!: Table<FailedSelectorRecord, number>;
  userPreferences!: Table<UserPreferenceRecord, number>;

  constructor() {
    super('DrishtiBrowserAI');
    this.version(1).stores({
      learnedWorkflows: '++id, domain, goalKey, [domain+goalKey], successCount, lastUsedAt',
      failedSelectors: '++id, domain, selector, [domain+selector], failCount, lastUsedAt',
    });
    this.version(2).stores({
      learnedWorkflows: '++id, domain, goalKey, [domain+goalKey], successCount, lastUsedAt',
      failedSelectors: '++id, domain, selector, [domain+selector], failCount, lastUsedAt',
      userPreferences: '++id, &key, category, updatedAt',
    });
  }
}

let dbInstance: DrishtiDatabase | null = null;

export function getDrishtiDb(): DrishtiDatabase | null {
  if (typeof indexedDB === 'undefined') return null;
  if (!dbInstance) {
    dbInstance = new DrishtiDatabase();
  }
  return dbInstance;
}
