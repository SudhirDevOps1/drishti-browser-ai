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

class DrishtiDatabase extends Dexie {
  learnedWorkflows!: Table<LearnedWorkflowRecord, number>;
  failedSelectors!: Table<FailedSelectorRecord, number>;

  constructor() {
    super('DrishtiBrowserAI');
    this.version(1).stores({
      learnedWorkflows: '++id, domain, goalKey, [domain+goalKey], successCount, lastUsedAt',
      failedSelectors: '++id, domain, selector, [domain+selector], failCount, lastUsedAt',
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
