import { describe, expect, it } from 'vitest';
import {
  buildScriptTarget,
  formatFrameRef,
  parseFrameRef,
} from '../../apps/chrome-extension/src/utils/frame-ref';

describe('frame-ref helpers', () => {
  it('parses main-frame refs cleanly', () => {
    expect(parseFrameRef('@e4')).toEqual({
      frameId: undefined,
      rawRef: '@e4',
      refSelector: '[data-drishti-ref="@e4"]',
    });
  });

  it('parses child-frame @fN-eM refs', () => {
    expect(parseFrameRef('@f3-e12')).toEqual({
      frameId: 3,
      rawRef: '@e12',
      refSelector: '[data-drishti-ref="@e12"]',
    });
  });

  it('prefers explicit frameId when provided', () => {
    expect(parseFrameRef('@f3-e12', 7)).toEqual({
      frameId: 7,
      rawRef: '@e12',
      refSelector: '[data-drishti-ref="@e12"]',
    });
  });

  it('formats frame refs without prefixing frame 0', () => {
    expect(formatFrameRef(0, '@e2')).toBe('@e2');
    expect(formatFrameRef(4, '@e2')).toBe('@f4-e2');
    expect(formatFrameRef(4, 'e9')).toBe('@f4-e9');
  });

  it('builds frame-scoped scripting targets only for child frames', () => {
    expect(buildScriptTarget(10)).toEqual({ tabId: 10 });
    expect(buildScriptTarget(10, 0)).toEqual({ tabId: 10 });
    expect(buildScriptTarget(10, 5)).toEqual({ tabId: 10, frameIds: [5] });
  });
});
