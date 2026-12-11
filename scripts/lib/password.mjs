// Shared account password hashing for the acceptance/helper scripts. The
// format must stay byte-identical to the API seed and auth implementation:
// `scrypt$<hex salt>$<hex derived key>`.
import { randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt$${salt}$${Buffer.from(derived).toString('hex')}`;
}