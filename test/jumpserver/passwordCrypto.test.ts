import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptJumpServerPassword } from '../../src/jumpserver/passwordCrypto';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

function decryptPassword(encrypted: string): string {
  const separator = encrypted.indexOf(':');
  expect(separator).toBeGreaterThan(0);
  const keyCipherB64 = encrypted.slice(0, separator);
  const pwdCipherB64 = encrypted.slice(separator + 1);

  const aesKey = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(keyCipherB64, 'base64')
  ).toString('utf8');

  const keyBuf = Buffer.alloc(16);
  Buffer.from(aesKey.slice(0, 16), 'utf8').copy(keyBuf);

  const decipher = createDecipheriv('aes-128-ecb', keyBuf, null);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(pwdCipherB64, 'base64')),
    decipher.final()
  ]);
  return decrypted.toString('utf8').replace(/\0+$/g, '');
}

describe('encryptJumpServerPassword', () => {
  it('round-trips short, exact-block, long, and unicode passwords with RSA+AES-ECB ZeroPadding', () => {
    const cookieVal = `"${Buffer.from(publicKey, 'utf8').toString('base64')}"`;
    const samples = [
      'abc',
      '1234567890abcdef',
      'a-very-long-password-with-symbols-!@#$%^&*()_+-=1234567890',
      '密码测试!@#123'
    ];
    for (const password of samples) {
      const encrypted = encryptJumpServerPassword(password, cookieVal);
      expect(encrypted).not.toContain(password);
      expect(decryptPassword(encrypted)).toBe(password);
    }
  });

  it('handles unquoted public key cookies and deterministic aesKey overrides', () => {
    const cookieVal = Buffer.from(publicKey, 'utf8').toString('base64');
    const encrypted = encryptJumpServerPassword('hunter2', cookieVal, 'shortkey');
    expect(decryptPassword(encrypted)).toBe('hunter2');
  });

  it('returns empty password or empty cookie untouched', () => {
    const cookieVal = Buffer.from(publicKey, 'utf8').toString('base64');
    expect(encryptJumpServerPassword('', cookieVal)).toBe('');
    expect(encryptJumpServerPassword('secret', '')).toBe('secret');
  });
});
