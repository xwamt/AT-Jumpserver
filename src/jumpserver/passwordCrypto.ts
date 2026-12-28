import { constants, createCipheriv, publicEncrypt, randomBytes } from 'node:crypto';

const AES_KEY_BYTES = 16;

function fillKey(key: string): Buffer {
  const truncated = key.length > AES_KEY_BYTES ? key.slice(0, AES_KEY_BYTES) : key;
  const filled = Buffer.alloc(AES_KEY_BYTES);
  const bytes = Buffer.from(truncated, 'utf8');
  bytes.copy(filled, 0, 0, Math.min(bytes.length, AES_KEY_BYTES));
  return filled;
}

/**
 * Encrypts a password using JumpServer v4's hybrid scheme (`jms_public_key` cookie):
 * `${rsaEncrypt(aesKey, pem)}:${aes128EcbZeroPadEncrypt(password, fillKey(aesKey))}`.
 */
export function encryptJumpServerPassword(
  password: string,
  publicKeyCookie: string,
  aesKeyOverride?: string
): string {
  if (!password) {
    return password;
  }
  const cleaned = publicKeyCookie.replaceAll('"', '').trim();
  if (!cleaned) {
    return password;
  }
  const pem = Buffer.from(cleaned, 'base64').toString('utf8');
  if (!pem.includes('BEGIN')) {
    throw new Error('Invalid JumpServer public key cookie payload.');
  }

  const aesKey = aesKeyOverride ?? randomBytes(8).toString('hex');
  const keyCipher = publicEncrypt(
    { key: pem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(aesKey, 'utf8')
  ).toString('base64');

  const plain = Buffer.from(password, 'utf8');
  const padLen = AES_KEY_BYTES - (plain.length % AES_KEY_BYTES || AES_KEY_BYTES);
  const padded = Buffer.concat([plain, Buffer.alloc(padLen)]);
  const cipher = createCipheriv('aes-128-ecb', fillKey(aesKey), null);
  cipher.setAutoPadding(false);
  const passwordCipher = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');

  return `${keyCipher}:${passwordCipher}`;
}
