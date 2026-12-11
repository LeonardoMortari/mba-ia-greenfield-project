import { generateShortCode, SHORT_CODE_LENGTH } from './short-code.util';

describe('generateShortCode (unit)', () => {
  it('generates an 11-character URL-safe identifier by default', () => {
    const code = generateShortCode();
    expect(code).toHaveLength(SHORT_CODE_LENGTH);
    expect(code).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('supports custom lengths', () => {
    const code = generateShortCode(16);
    expect(code).toHaveLength(16);
    expect(code).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  it('generates unique codes across 1000 iterations', () => {
    const generated = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      generated.add(generateShortCode());
    }
    expect(generated.size).toBe(1000);
  });
});
