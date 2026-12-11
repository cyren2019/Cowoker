import fs from 'node:fs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

if (input.sleepMs) {
  await new Promise((resolve) => setTimeout(resolve, input.sleepMs));
}

fs.mkdirSync('results', { recursive: true });
const summary = {
  ok: true,
  message: input.message ?? null,
  tokenSet: Boolean(process.env.PLUGIN_TOKEN),
};
fs.writeFileSync('results/summary.json', JSON.stringify(summary, null, 2));

const artifactPath = input.escape ? '../escape.txt' : 'results/summary.json';
console.log(JSON.stringify({
  result: { ok: true, tokenSet: summary.tokenSet },
  artifacts: [{ path: artifactPath }],
}));
