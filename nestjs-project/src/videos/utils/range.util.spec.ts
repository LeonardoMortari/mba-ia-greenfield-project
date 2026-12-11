import { parseByteRange } from './range.util';

describe('parseByteRange (unit)', () => {
  const totalSize = 10_000;

  it('parses a closed byte range', () => {
    expect(parseByteRange('bytes=0-1023', totalSize)).toEqual({
      start: 0,
      end: 1023,
      contentLength: 1024,
      contentRange: 'bytes 0-1023/10000',
    });
  });

  it('clamps end to totalSize - 1 when requested end exceeds file size', () => {
    expect(parseByteRange('bytes=9000-20000', totalSize)).toEqual({
      start: 9000,
      end: 9999,
      contentLength: 1000,
      contentRange: 'bytes 9000-9999/10000',
    });
  });

  it('clamps open-ended range to the configured chunk window', () => {
    expect(parseByteRange('bytes=0-', totalSize, 2048)).toEqual({
      start: 0,
      end: 2047,
      contentLength: 2048,
      contentRange: 'bytes 0-2047/10000',
    });
  });

  it('parses suffix ranges', () => {
    expect(parseByteRange('bytes=-500', totalSize)).toEqual({
      start: 9500,
      end: 9999,
      contentLength: 500,
      contentRange: 'bytes 9500-9999/10000',
    });
  });

  it('returns null for out-of-bounds, inverted, or malformed ranges', () => {
    expect(parseByteRange('bytes=10000-10500', totalSize)).toBeNull();
    expect(parseByteRange('bytes=500-100', totalSize)).toBeNull();
    expect(parseByteRange('items=0-10', totalSize)).toBeNull();
    expect(parseByteRange('bytes=0-10, 20-30', totalSize)).toBeNull();
    expect(parseByteRange('bytes=abc-def', totalSize)).toBeNull();
    expect(parseByteRange('bytes=-0', totalSize)).toBeNull();
    expect(parseByteRange('bytes=0-10', 0)).toBeNull();
  });
});
