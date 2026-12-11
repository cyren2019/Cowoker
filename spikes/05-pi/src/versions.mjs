import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packages = [
  '@automatalabs/pi-acp',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-ai',
  '@agentclientprotocol/sdk',
];

for (const name of packages) {
  const manifest = path.join(root, 'node_modules', name, 'package.json');
  if (!existsSync(manifest)) {
    console.log(`${name}: not installed`);
    continue;
  }
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  console.log(`${name}@${pkg.version}`);
}
