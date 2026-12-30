import { describe, expect, it } from 'vitest';
import {
  applyHealedStep,
  buildCompiledStepParams,
  canAttemptHeal,
  mapCompiledAction,
  MAX_REPLAY_HEALS,
} from '../../apps/chrome-extension/src/utils/compiled-replay';

describe('compiled-replay helpers', () => {
  it('maps supported actions and rejects unknown actions', () => {
    expect(mapCompiledAction('click')).toBe('CLICK');
    expect(mapCompiledAction('goto')).toBe('NAVIGATE');
    expect(mapCompiledAction('press')).toBe('PRESS_KEY');
    expect(mapCompiledAction('eval_evil')).toBeNull();
  });

  it('builds step params mapping text -> key for PRESS_KEY', () => {
    expect(buildCompiledStepParams('PRESS_KEY', { action: 'PRESS_KEY', text: 'Enter' }, 42)).toEqual({
      tabId: 42,
      key: 'Enter',
    });
    expect(buildCompiledStepParams('TYPE', { action: 'TYPE', selector: '#q', text: 'hello' }, 42)).toEqual({
      tabId: 42,
      selector: '#q',
      text: 'hello',
    });
  });

  it('enforces autoHeal opt-in, brain presence, and MAX_REPLAY_HEALS cap', () => {
    expect(canAttemptHeal(false, 0, true)).toBe(false);
    expect(canAttemptHeal(true, 0, false)).toBe(false);
    expect(canAttemptHeal(true, 0, true)).toBe(true);
    expect(canAttemptHeal(true, MAX_REPLAY_HEALS, true)).toBe(false);
  });

  it('updates only the healed step immutably', () => {
    const original = [
      { action: 'NAVIGATE', url: 'https://example.com' },
      { action: 'CLICK', selector: '#old-btn' },
    ];
    const updated = applyHealedStep(original, 1, {
      action: 'click',
      params: { selector: '#new-btn' },
    });
    expect(original[1].selector).toBe('#old-btn');
    expect(updated[0]).toEqual(original[0]);
    expect(updated[1]).toEqual({ action: 'CLICK', selector: '#new-btn' });
  });
});
