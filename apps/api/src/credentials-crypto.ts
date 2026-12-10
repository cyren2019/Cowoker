import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class CredentialCryptoError extends Error {}

export interface CredentialContext {
  projectId: string;
  provider: string;
}

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * AES-256-GCM envelope for project credentials. The ciphertext is bound to the
 * project and provider via AAD, so a row cannot be copied to another provider.
 */
export class SecretBox {
  readonly keyVersion = 1;

  constructor(private readonly key: Buffer) {
    if (key.length !== KEY_BYTES) {
      throw new CredentialCryptoError(`主密钥必须是 ${KEY_BYTES} 字节`);
    }
  }

  encrypt(secret: string, context: CredentialContext): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(contextBytes(context));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [
      VERSION,
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      ciphertext.toString('base64url'),
    ].join(':');
  }

  decrypt(payload: string, context: CredentialContext): string {
    const parts = payload.split(':');
    if (parts.length !== 4) throw new CredentialCryptoError('凭据密文格式不合法');
    const [version, ivPart, tagPart, dataPart] = parts;
    if (version !== VERSION) {
      throw new CredentialCryptoError(`不支持的凭据密文版本：${version}`);
    }

    try {
      const iv = Buffer.from(ivPart, 'base64url');
      const tag = Buffer.from(tagPart, 'base64url');
      const data = Buffer.from(dataPart, 'base64url');
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new Error('invalid envelope');
      }
      const decipher = createDecipheriv(ALGORITHM, this.key, iv, {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(contextBytes(context));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch (error) {
      if (error instanceof CredentialCryptoError) throw error;
      throw new CredentialCryptoError('凭据解密失败');
    }
  }
}

function contextBytes(context: CredentialContext): Buffer {
  return Buffer.from(`${context.projectId}:${context.provider}`, 'utf8');
}

/** Accepts a 32-byte key as 64 hex characters or as base64/base64url. */
export function parseMasterKey(raw: string | undefined): Buffer {
  const value = raw?.trim();
  if (!value) {
    throw new CredentialCryptoError(
      '缺少 COWOKER_SECRET_KEY：请提供 32 字节的 hex 或 base64 主密钥。',
    );
  }

  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, 'hex');
  } else {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64');
    if (decoded.length === KEY_BYTES) key = decoded;
  }

  if (!key || key.length !== KEY_BYTES) {
    throw new CredentialCryptoError(
      'COWOKER_SECRET_KEY 必须是 32 字节的 hex（64 位）或 base64。',
    );
  }
  return key;
}

export function secretBoxFromEnv(env: NodeJS.ProcessEnv = process.env): SecretBox {
  return new SecretBox(parseMasterKey(env.COWOKER_SECRET_KEY));
}
