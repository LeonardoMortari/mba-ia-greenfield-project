import { DEFAULT_STREAM_CHUNK_BYTES } from '../videos.constants';

export interface ParsedByteRange {
  start: number;
  end: number;
  contentLength: number;
  contentRange: string;
}

/**
 * Parses an HTTP `Range: bytes=<start>-<end>` header against `totalSize`.
 * Returns `null` when the range is syntactically invalid or unsatisfiable (HTTP 416).
 */
export function parseByteRange(
  rangeHeader: string,
  totalSize: number,
  maxOpenEndedChunk: number = DEFAULT_STREAM_CHUNK_BYTES,
): ParsedByteRange | null {
  if (totalSize <= 0) {
    return null;
  }

  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith('bytes=')) {
    return null;
  }

  const spec = trimmed.slice('bytes='.length).trim();
  // Reject multi-range specs (not needed for single progressive stream)
  if (!spec || spec.includes(',')) {
    return null;
  }

  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return null;
  }

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  let start: number;
  let end: number;

  if (startStr === '' && endStr !== '') {
    // Suffix range: bytes=-<N> (last N bytes)
    if (!/^\d+$/.test(endStr)) {
      return null;
    }
    const suffixLength = Number(endStr);
    if (suffixLength <= 0) {
      return null;
    }
    start = Math.max(totalSize - suffixLength, 0);
    end = totalSize - 1;
  } else if (startStr !== '') {
    if (!/^\d+$/.test(startStr)) {
      return null;
    }
    start = Number(startStr);
    if (start >= totalSize) {
      return null;
    }

    if (endStr === '') {
      // Open-ended range: bytes=<start>- clamped to chunk window
      end = Math.min(start + maxOpenEndedChunk - 1, totalSize - 1);
    } else {
      if (!/^\d+$/.test(endStr)) {
        return null;
      }
      end = Math.min(Number(endStr), totalSize - 1);
    }

    if (end < start) {
      return null;
    }
  } else {
    return null;
  }

  return {
    start,
    end,
    contentLength: end - start + 1,
    contentRange: `bytes ${start}-${end}/${totalSize}`,
  };
}
