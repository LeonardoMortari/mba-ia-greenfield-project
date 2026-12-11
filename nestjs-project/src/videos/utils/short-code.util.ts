import { randomBytes } from 'node:crypto';

const URL_SAFE_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export const SHORT_CODE_LENGTH = 11;

/**
 * Generates an 11-character URL-safe random identifier using node:crypto.
 * Alphabet length is 64 (power of two), so masking with 0x3f guarantees
 * uniform distribution with zero modulo bias.
 */
export function generateShortCode(length: number = SHORT_CODE_LENGTH): string {
  const bytes = randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += URL_SAFE_ALPHABET[bytes[i] & 0x3f];
  }
  return code;
}
