#!/usr/bin/env node
// 启动 dev API，但先确认端口没有被更早的进程占着。
// 端口被占时，旧进程会继续用旧代码服务，症状看起来像代码缺陷（例如路由 404）。
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

const force = process.argv.includes('--force');
const port = Number(process.env.PORT ?? 3001);

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', (error) => resolve(error.code !== 'EADDRINUSE'));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '0.0.0.0');
  });
}

function listeningPids(port) {
  try {
    if (process.platform === 'win32') {
      return execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' })
        .split(/\r?\n/)
        .filter((line) => line.includes('LISTENING') && new RegExp(`[:.]${port}\\s`).test(line))
        .map((line) => line.trim().split(/\s+/).pop())
        .filter((pid, index, all) => pid && pid !== '0' && all.indexOf(pid) === index);
    }
    return execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function killTree(pid) {
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM'); // 负号 = 整个进程组，子进程以 detached 启动
  } catch {
    process.kill(pid, 'SIGTERM');
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!(await isPortFree(port))) {
  const pids = listeningPids(port);
  const described = pids.length > 0 ? `PID ${pids.join(', ')}` : '未知进程';
  if (!force) {
    console.error(`[dev:api] 端口 ${port} 已被 ${described} 占用。`);
    console.error('[dev:api] 旧进程可能仍在服务旧代码。清理后重启：npm run dev:api -- --force');
    process.exit(1);
  }
  for (const pid of pids) {
    console.log(`[dev:api] 结束占用 ${port} 的进程 ${pid}`);
    killTree(pid);
  }
  for (let attempt = 0; attempt < 20 && !(await isPortFree(port)); attempt += 1) await wait(100);
  if (!(await isPortFree(port))) {
    console.error(`[dev:api] 端口 ${port} 仍被占用，放弃启动。`);
    process.exit(1);
  }
}

const command = 'npm --workspace @cowoker/api run dev';
const child =
  process.platform === 'win32'
    ? spawn(command, { stdio: 'inherit', shell: true, env: process.env })
    : spawn('npm', ['--workspace', '@cowoker/api', 'run', 'dev'], {
        stdio: 'inherit',
        detached: true,
        env: process.env,
      });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (child.pid) killTree(child.pid);
    process.exit(0);
  });
}

child.on('exit', (code) => process.exit(code ?? 0));
