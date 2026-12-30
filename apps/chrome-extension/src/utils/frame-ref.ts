/**
 * Helpers for frame-scoped element references (@f<frameId>-e<index>)
 * used when getDomSnapshot runs with allFrames: true.
 */

export interface ParsedFrameRef {
  /** Frame ID (0 = main frame, >0 = child / cross-origin iframe). */
  frameId: number | undefined;
  /** Raw element ref inside that frame (e.g. "@e4"). */
  rawRef: string;
  /** Selector matching the data-drishti-ref attribute inside the target frame. */
  refSelector: string;
}

const FRAME_REF_RE = /^@f(\d+)-(e\d+)$/i;

export function parseFrameRef(ref?: unknown, explicitFrameId?: unknown): ParsedFrameRef {
  const frameFromArg =
    typeof explicitFrameId === 'number' && Number.isInteger(explicitFrameId) && explicitFrameId >= 0
      ? explicitFrameId
      : undefined;

  if (typeof ref !== 'string' || !ref.trim()) {
    return { frameId: frameFromArg, rawRef: '', refSelector: '' };
  }

  const trimmed = ref.trim();
  const match = trimmed.match(FRAME_REF_RE);
  if (match) {
    const parsedFrameId = Number.parseInt(match[1], 10);
    const rawRef = `@${match[2]}`;
    return {
      frameId: frameFromArg ?? (Number.isInteger(parsedFrameId) ? parsedFrameId : undefined),
      rawRef,
      refSelector: `[data-drishti-ref="${rawRef}"]`,
    };
  }

  return {
    frameId: frameFromArg,
    rawRef: trimmed,
    refSelector: `[data-drishti-ref="${trimmed}"]`,
  };
}

export function formatFrameRef(frameId: number, rawRef: string): string {
  if (!frameId || frameId === 0) return rawRef;
  const clean = rawRef.startsWith('@') ? rawRef.slice(1) : rawRef;
  return `@f${frameId}-${clean}`;
}

export function buildScriptTarget(tabId: number, frameId?: number): { tabId: number; frameIds?: number[] } {
  if (typeof frameId === 'number' && Number.isInteger(frameId) && frameId > 0) {
    return { tabId, frameIds: [frameId] };
  }
  return { tabId };
}
