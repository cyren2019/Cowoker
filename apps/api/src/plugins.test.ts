import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginManifestError, PluginRegistry } from './plugins';

const roots: string[] = [];

function pluginDir(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-plugins-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(root, name), content, 'utf8');
  }
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const openfast = `
id: openfast.run
name: OpenFAST 仿真
version: 1.2.0
operations:
  - id: run-case
    name: 运行工况
    executor:
      type: http
      endpoint: https://lab-runner.local/openfast
      timeoutSeconds: 7200
    artifacts:
      - name: results
        path: results/
        required: true
    secrets: [OPENFAST_TOKEN]
permissions:
  network: [lab-runner.local]
  filesystem: [node, shared]
`;

const bash = JSON.stringify({
  id: 'bash.tools',
  name: 'Bash',
  version: '1.0.0',
  operations: [
    {
      id: 'run',
      executor: { type: 'subprocess', command: 'bash', timeoutSeconds: 10 },
      artifacts: [{ name: 'log', path: 'logs/*.txt', required: false }],
    },
  ],
});

describe('PluginRegistry', () => {
  it('loads YAML and JSON manifests and resolves an operation', () => {
    const registry = PluginRegistry.load(pluginDir({ 'openfast.yaml': openfast, 'bash.json': bash }));

    const found = registry.operation('openfast.run', 'run-case');
    expect(found.manifest.id).toBe('openfast.run');
    expect(found.manifest.version).toBe('1.2.0');
    expect(found.operation.executor.type).toBe('http');
    expect(found.operation.artifacts?.[0]).toEqual({
      name: 'results',
      path: 'results/**',
      required: true,
    });
    expect(registry.operation('bash.tools', 'run').operation.executor.command).toBe('bash');
  });

  it('keeps multiple versions and picks the highest when unspecified', () => {
    const registry = PluginRegistry.load(
      pluginDir({
        'v19.yaml': openfast.replace('1.2.0', '1.9.0'),
        'v110.yaml': openfast.replace('1.2.0', '1.10.0'),
      }),
    );

    expect(registry.operation('openfast.run', 'run-case').manifest.version).toBe('1.10.0');
    expect(registry.operation('openfast.run', 'run-case', '1.9.0').manifest.version).toBe('1.9.0');
  });

  it('rejects an unknown executor type with the file name', () => {
    const bad = openfast.replace('type: http', 'type: carrier-pigeon');

    expect(() => PluginRegistry.load(pluginDir({ 'bad.yaml': bad }))).toThrow(
      /bad\.yaml.*executor/i,
    );
  });

  it('rejects duplicate plugin id and version', () => {
    const dir = pluginDir({ 'a.yaml': openfast, 'b.yaml': openfast });

    expect(() => PluginRegistry.load(dir)).toThrow(PluginManifestError);
    expect(() => PluginRegistry.load(dir)).toThrow(/重复/);
  });

  it('rejects artifact paths that escape the node directory', () => {
    const bad = openfast.replace('path: results/', 'path: ../escape/');

    expect(() => PluginRegistry.load(pluginDir({ 'bad.yaml': bad }))).toThrow(/\.\./);
  });
});
