import { describe, expect, it } from 'vitest';
import {
  CredentialCryptoError,
  SecretBox,
  parseMasterKey,
  secretBoxFromEnv,
} from './credentials-crypto';

const context = { projectId: 'project-1', provider: 'deepseek' };
const key = Buffer.alloc(32, 7);
const otherKey = Buffer.alloc(32, 9);

describe('SecretBox', () => {
  it('round-trips a credential without storing the plaintext', () => {
    const box = new SecretBox(key);

    const ciphertext = box.encrypt('sk-live-123456', context);

    expect(ciphertext).not.toContain('sk-live-123456');
    expect(box.decrypt(ciphertext, context)).toBe('sk-live-123456');
  });

  it('uses a fresh IV for every write', () => {
    const box = new SecretBox(key);

    const first = box.encrypt('same-secret', context);
    const second = box.encrypt('same-secret', context);

    expect(first).not.toBe(second);
  });

  it('rejects a tampered ciphertext', () => {
    const box = new SecretBox(key);
    const ciphertext = box.encrypt('sk-live-123456', context);
    const parts = ciphertext.split(':');
    const data = Buffer.from(parts[3], 'base64url');
    data[0] ^= 0xff;
    parts[3] = data.toString('base64url');

    expect(() => box.decrypt(parts.join(':'), context)).toThrow(CredentialCryptoError);
  });

  it('binds ciphertext to the project and provider', () => {
    const box = new SecretBox(key);
    const ciphertext = box.encrypt('sk-live-123456', context);

    expect(() =>
      box.decrypt(ciphertext, { projectId: 'project-2', provider: 'deepseek' }),
    ).toThrow(/解密失败/);
    expect(() =>
      box.decrypt(ciphertext, { projectId: 'project-1', provider: 'openai' }),
    ).toThrow(/解密失败/);
  });

  it('rejects a different master key', () => {
    const ciphertext = new SecretBox(key).encrypt('sk-live-123456', context);

    expect(() => new SecretBox(otherKey).decrypt(ciphertext, context)).toThrow(
      /解密失败/,
    );
  });

  it('rejects an unknown ciphertext version', () => {
    const box = new SecretBox(key);
    const ciphertext = box.encrypt('sk-live-123456', context);

    expect(() => box.decrypt(`v9${ciphertext.slice(2)}`, context)).toThrow(
      /不支持的凭据密文版本/,
    );
  });
});

describe('parseMasterKey', () => {
  it('accepts a 32-byte hex key', () => {
    expect(parseMasterKey('ab'.repeat(32))).toEqual(Buffer.from('ab'.repeat(32), 'hex'));
  });

  it('accepts a base64 key', () => {
    const base64 = Buffer.alloc(32, 3).toString('base64');

    expect(parseMasterKey(base64)).toEqual(Buffer.alloc(32, 3));
  });

  it('accepts a base64url key', () => {
    const base64url = Buffer.alloc(32, 0xfb).toString('base64url');

    expect(parseMasterKey(base64url)).toEqual(Buffer.alloc(32, 0xfb));
  });

  it('rejects a missing key with a readable message', () => {
    expect(() => parseMasterKey(undefined)).toThrow(/缺少 COWOKER_SECRET_KEY/);
    expect(() => parseMasterKey('   ')).toThrow(/缺少 COWOKER_SECRET_KEY/);
  });

  it('rejects a key that is not 32 bytes', () => {
    expect(() => parseMasterKey('abcd')).toThrow(/32 字节/);
    expect(() => parseMasterKey(Buffer.alloc(16, 1).toString('base64'))).toThrow(/32 字节/);
  });

  it('refuses to build a secret box without the environment key', () => {
    expect(() => secretBoxFromEnv({})).toThrow(/缺少 COWOKER_SECRET_KEY/);
  });
});
