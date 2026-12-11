import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginManifestError, PluginRegistry, validateJsonSchema } from './plugins';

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

describe('validateJsonSchema', () => {
  const caseSchema = {
    type: 'object',
    required: ['case', 'steps'],
    properties: {
      case: { type: 'string', minLength: 2, enum: ['DLC-1.1', 'DLC-1.3'] },
      steps: { type: 'integer', minimum: 1, maximum: 60 },
      note: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    },
    additionalProperties: false,
  };

  it('accepts a value that matches the schema', () => {
    expect(
      validateJsonSchema({ case: 'DLC-1.1', steps: 10, tags: ['a'] }, caseSchema),
    ).toEqual([]);
  });

  it('reports every violation with a readable path', () => {
    const problems = validateJsonSchema(
      { case: 'DLC-9', steps: 0, tags: ['a', 'b', 'c', 'd'], extra: true },
      caseSchema,
    );

    expect(problems).toEqual(
      expect.arrayContaining([
        '$.case 不在允许值中：DLC-1.1、DLC-1.3',
        '$.steps 小于最小值 1',
        '$.tags 元素过多（最多 3）',
        '$.extra 不是允许的字段',
      ]),
    );
  });

  it('reports missing required fields and wrong types', () => {
    expect(validateJsonSchema({ steps: 'ten' }, caseSchema)).toEqual(
      expect.arrayContaining([
        '$.case 缺少必填字段',
        '$.steps 应为 integer，实际是 string',
      ]),
    );
    expect(validateJsonSchema(null, { type: 'object' })).toEqual([
      '$ 应为 object，实际是 null',
    ]);
  });

  it('treats a boolean as not a number', () => {
    expect(validateJsonSchema({ case: 'x', steps: true }, caseSchema)).toEqual(
      expect.arrayContaining(['$.steps 应为 integer，实际是 boolean']),
    );
  });

  it('lets an integer satisfy a number assertion, but not the reverse', () => {
    expect(validateJsonSchema({ n: 12 }, { type: 'object', properties: { n: { type: 'number' } } })).toEqual([]);
    expect(validateJsonSchema({ n: 12.5 }, { type: 'object', properties: { n: { type: 'integer' } } })).toEqual([
      '$.n 应为 integer，实际是 number',
    ]);
  });

  it('applies combinators instead of ignoring them', () => {
    const either = {
      type: 'object',
      properties: {
        value: {
          anyOf: [{ type: 'string', minLength: 3 }, { type: 'integer', minimum: 10 }],
        },
        forbidden: { not: { type: 'string' } },
      },
    };

    expect(validateJsonSchema({ value: 11, forbidden: 1 }, either)).toEqual([]);
    expect(validateJsonSchema({ value: 'ab' }, either)).toEqual(
      expect.arrayContaining(['$.value 不满足 anyOf 的任一分支']),
    );
    expect(validateJsonSchema({ forbidden: 'x' }, either)).toEqual(
      expect.arrayContaining(['$.forbidden 命中了禁止的 schema']),
    );
  });

  it('agrees with ajv on the bundled fixtures', async () => {
    const { default: Ajv } = await import('ajv');
    const ajv = new Ajv({ allErrors: true, strict: false });
    const fixtures: Array<[unknown, unknown]> = [
      [{ case: 'DLC-1.1', steps: 10 }, caseSchema],
      [{ case: 'DLC-9', steps: 0, extra: 1 }, caseSchema],
      [null, { type: 'object' }],
      ['abc', { type: 'string', maxLength: 2 }],
      [{ nested: { kind: 'a' }, list: [1, 'two', 3] }, {
        type: 'object',
        properties: {
          nested: {
            type: 'object',
            required: ['kind'],
            properties: { kind: { type: 'string' } },
          },
          list: { type: 'array', items: { type: 'number' } },
        },
      }],
      [12, { type: 'integer', multipleOf: 5 }],
      [12, { type: 'integer', minimum: 20 }],
      [12, { type: 'string' }],
      [12, { type: 'number' }],
      [12.5, { type: 'integer' }],
      ['x', { anyOf: [{ type: 'string', minLength: 3 }, { type: 'number' }] }],
      ['x', { not: { type: 'string' } }],
      [['a', 2], { type: 'array', items: { type: 'string' } }],
    ];

    for (const [value, schema] of fixtures) {
      const valid = ajv.validate(schema as object, value);
      const ours = validateJsonSchema(value, schema);
      expect(ours.length === 0, JSON.stringify({ value, schema, ours })).toBe(valid);
    }
  });

  it('reports an unusable schema instead of silently accepting input', () => {
    expect(validateJsonSchema({}, { type: 'no-such-type' })).toEqual([
      expect.stringMatching(/inputSchema 非法/),
    ]);
  });
});
