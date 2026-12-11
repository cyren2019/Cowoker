#!/usr/bin/env node
// Prepares what the real-mode acceptance run needs but has no M1 UI/API for:
// a second project member (账号管理在 M3), used by e2e-real to prove the
// shared-directory conflict. Writes an account directly to the database, the
// same way the admin seed does, with the API's scrypt password format.
//
// Sends nothing to the API and prints nothing secret. Idempotent: an existing
// username keeps its password unless --reset is passed.
//
// Required: DATABASE_URL, MEMBER_PASSWORD
// Usage: DATABASE_URL=... MEMBER_PASSWORD=... node scripts/create-member.mjs <username> [--reset]
import { randomUUID, randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';

const scryptAsync = promisify(scrypt);

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt$${salt}$${Buffer.from(derived).toString('hex')}`;
}

async function main() {
  const args = process.argv.slice(2).filter((item) => item !== '--reset');
  const reset = process.argv.includes('--reset');
  const [username] = args;
  const password = process.env.MEMBER_PASSWORD;

  if (!process.env.DATABASE_URL) {
    console.error('请设置 DATABASE_URL（与 API 相同）。');
    process.exit(2);
  }
  if (!username || typeof username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(username)) {
    console.error('用法：MEMBER_PASSWORD=... node scripts/create-member.mjs <username> [--reset]');
    console.error('username 只允许字母、数字、_ . -，长度 3–64。');
    process.exit(2);
  }
  if (!password || password.length < 8) {
    console.error('密码至少 8 位。');
    process.exit(2);
  }

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { rows } = await pool.query('select id from accounts where username = $1', [username]);
    if (rows[0] && !reset) {
      console.log(`账号 ${username} 已存在（${rows[0].id}）；如需重置密码请加 --reset。`);
      return;
    }
    const hash = await hashPassword(password);
    if (rows[0]) {
      await pool.query(
        "update accounts set password_hash = $2, is_admin = false, status = 'active' where id = $1",
        [rows[0].id, hash],
      );
      console.log(`已重置 ${username} 的密码（${rows[0].id}）。`);
      return;
    }
    const id = randomUUID();
    await pool.query(
      `insert into accounts (id, username, display_name, password_hash, is_admin)
       values ($1,$2,$3,$4,false)`,
      [id, username, username, hash],
    );
    console.log(`已创建成员账号 ${username}（${id}）。`);
    console.log('把该用户名加入演示项目后，用 PEER_USER / PEER_PASSWORD 运行 npm run e2e:real。');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('创建成员失败：', error.message);
  process.exit(1);
});
