import type { LearnedStepRow } from './drishti-db';

export const MAX_REPLAY_HEALS = 2;

export const COMPILED_ACTION_MAP: Readonly<Record<string, string>> = {
  NAVIGATE: 'NAVIGATE',
  GOTO: 'NAVIGATE',
  CLICK: 'CLICK',
  TYPE: 'TYPE',
  PRESS_KEY: 'PRESS_KEY',
  PRESS: 'PRESS_KEY',
  SCROLL: 'SCROLL',
  WAIT: 'WAIT',
  WAIT_IDLE: 'WAIT_IDLE',
  WAIT_FOR: 'WAIT_FOR',
  SWITCH_TAB: 'SWITCH_TAB',
  RELOAD: 'RELOAD',
};

export function mapCompiledAction(action: string): string | null {
  const key = String(action || '').trim().toUpperCase();
  return COMPILED_ACTION_MAP[key] ?? null;
}

export function buildCompiledStepParams(
  mappedAction: string,
  step: LearnedStepRow,
  tabId: number
): Record<string, unknown> {
  const params: Record<string, unknown> = { tabId };
  if (step.selector) params.selector = step.selector;
  if (step.text !== undefined) {
    if (mappedAction === 'PRESS_KEY') params.key = step.text;
    else params.text = step.text;
  }
  if (step.url) params.url = step.url;
  return params;
}

export function canAttemptHeal(autoHeal: boolean, healsUsed: number, hasBrain: boolean): boolean {
  return Boolean(autoHeal && hasBrain && healsUsed < MAX_REPLAY_HEALS);
}

export function applyHealedStep(
  steps: LearnedStepRow[],
  index: number,
  healed: { action?: string; params?: Record<string, unknown> }
): LearnedStepRow[] {
  const next = steps.map((s) => ({ ...s }));
  const prev = next[index] || { action: healed.action || 'CLICK' };
  const p = healed.params || {};
  next[index] = {
    ...prev,
    action: healed.action ? String(healed.action).toUpperCase() : prev.action,
    ...(typeof p.selector === 'string' && p.selector.trim() ? { selector: p.selector.trim() } : {}),
    ...(typeof p.text === 'string' ? { text: p.text } : {}),
    ...(typeof p.key === 'string' ? { text: p.key } : {}),
    ...(typeof p.url === 'string' && p.url.trim() ? { url: p.url.trim() } : {}),
  };
  return next;
}
