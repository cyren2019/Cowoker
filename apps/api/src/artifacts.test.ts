import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArtifactSpecError,
  describeOutputSpecs,
  matchesGlob,
  missingRequiredArtifacts,
  nodeArtifactSpecs,
  parseOutputSpecs,
  resolveArtifactSpecs,
  validateOutputSpecs,
} from './artifacts';
import { validateGraph } from './projects';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-artifacts-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function write(root: string, relative: string, content = 'x'): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe('glob matching', () => {
  it('keeps * inside one path segment', () => {
    expect(matchesGlob('*.md', 'plan.md')).toBe(true);
    expect(matchesGlob('*.md', 'docs/plan.md')).toBe(false);
    expect(matchesGlob('docs/*.md', 'docs/plan.md')).toBe(true);
    expect(matchesGlob('docs/*.md', 'docs/sub/plan.md')).toBe(false);
  });

  it('lets ** cross path segments', () => {
    expect(matchesGlob('**/*.md', 'plan.md')).toBe(true);
    expect(matchesGlob('**/*.md', 'docs/plan.md')).toBe(true);
    expect(matchesGlob('docs/**/plan.md', 'docs/plan.md')).toBe(true);
    expect(matchesGlob('docs/**/plan.md', 'docs/a/b/plan.md')).toBe(true);
    expect(matchesGlob('docs/**', 'docs/a/b/plan.md')).toBe(true);
  });

  it('is case-sensitive and treats ? literally', () => {
    expect(matchesGlob('*.MD', 'plan.md')).toBe(false);
    expect(matchesGlob('plan?.md', 'plan1.md')).toBe(false);
    expect(matchesGlob('plan?.md', 'plan?.md')).toBe(true);
  });
});

describe('output spec validation', () => {
  it('normalizes globs and defaults required to true', () => {
    expect(
      validateOutputSpecs([{ name: '实现说明', glob: './docs\\*.md' }]),
    ).toEqual([{ name: '实现说明', glob: 'docs/*.md', required: true }]);
  });

  it('keeps optional outputs optional', () => {
    expect(
      validateOutputSpecs([{ name: '截图', glob: '*.png', required: false }]),
    ).toEqual([{ name: '截图', glob: '*.png', required: false }]);
  });

  it('rejects absolute, escaping and empty globs', () => {
    expect(() => validateOutputSpecs([{ name: 'x', glob: '/etc/passwd' }])).toThrow(
      ArtifactSpecError,
    );
    expect(() => validateOutputSpecs([{ name: 'x', glob: '../secret' }])).toThrow(
      ArtifactSpecError,
    );
    expect(() => validateOutputSpecs([{ name: 'x', glob: '  ' }])).toThrow(ArtifactSpecError);
  });

  it('rejects a non-boolean required flag and missing names', () => {
    expect(() =>
      validateOutputSpecs([{ name: 'x', glob: '*.md', required: 'yes' }]),
    ).toThrow(ArtifactSpecError);
    expect(() => validateOutputSpecs([{ glob: '*.md' }])).toThrow(ArtifactSpecError);
  });

  it('drops malformed historical entries instead of failing the run', () => {
    expect(
      parseOutputSpecs([
        { name: 'ok', glob: '*.md', required: true },
        { name: '', glob: '*.md' },
        { name: 'escape', glob: '../x' },
      ]),
    ).toEqual([{ name: 'ok', glob: '*.md', required: true }]);
  });

  it('prefers the node override over the role card declaration', () => {
    const roleCard = [{ name: '角色卡产物', glob: '*.md', required: true }];
    const override = [{ name: '节点产物', glob: 'out/*.txt', required: true }];

    expect(resolveArtifactSpecs(override, roleCard)).toEqual(override);
    expect(resolveArtifactSpecs(undefined, roleCard)).toEqual(roleCard);
    expect(resolveArtifactSpecs([], roleCard)).toEqual([]);
  });

  it('reads the node declaration from the spec-named outputs field', () => {
    const specs = [{ name: '节点产物', glob: 'out/*.txt', required: true }];

    expect(nodeArtifactSpecs({ outputs: specs })).toEqual(specs);
    expect(nodeArtifactSpecs({ outputs: '文字交付说明' })).toBeUndefined();
    expect(nodeArtifactSpecs({ artifactSpecs: specs, outputs: [] })).toEqual(specs);
  });

  it('validates and normalizes node-level overrides in the pipeline graph', () => {
    const graph = validateGraph({
      nodes: [
        {
          id: 'build',
          type: 'agent',
          artifactSpecs: [{ name: '报告', glob: './reports\\*.md' }],
        },
      ],
    });

    expect(graph.nodes[0].artifactSpecs).toEqual([
      { name: '报告', glob: 'reports/*.md', required: true },
    ]);
    const viaOutputs = validateGraph({
      nodes: [
        {
          id: 'build',
          type: 'agent',
          outputs: [{ name: '报告', glob: '*.md' }],
        },
      ],
    });
    expect(viaOutputs.nodes[0].outputs).toEqual([
      { name: '报告', glob: '*.md', required: true },
    ]);
    expect(() =>
      validateGraph({
        nodes: [
          {
            id: 'build',
            type: 'agent',
            artifactSpecs: [{ name: '越界', glob: '../secret' }],
          },
        ],
      }),
    ).toThrow(/输出声明非法/);
  });
});

describe('missingRequiredArtifacts', () => {
  it('passes when every required glob matches a file', () => {
    const root = tempRoot();
    write(root, 'report.md');
    write(root, 'docs/plan.md');

    expect(
      missingRequiredArtifacts(root, [
        { name: '报告', glob: '*.md', required: true },
        { name: '计划', glob: 'docs/**/*.md', required: true },
      ]),
    ).toEqual([]);
  });

  it('reports required specs with no match', () => {
    const root = tempRoot();
    write(root, 'report.md');

    const missing = missingRequiredArtifacts(root, [
      { name: '报告', glob: '*.md', required: true },
      { name: '截图', glob: '*.png', required: true },
      { name: '可选附件', glob: '*.pdf', required: false },
    ]);

    expect(missing).toEqual([{ name: '截图', glob: '*.png', required: true }]);
    expect(describeOutputSpecs(missing)).toBe('截图（*.png）');
  });

  it('does not let round history or platform metadata satisfy a spec', () => {
    const root = tempRoot();
    write(root, '.rounds/1/report.md');
    write(root, '.cowoker/memory/notes.md');

    expect(
      missingRequiredArtifacts(root, [{ name: '报告', glob: '**/*.md', required: true }]),
    ).toHaveLength(1);
  });

  it('ignores symlinked files', () => {
    const root = tempRoot();
    const outside = tempRoot();
    write(outside, 'report.md');
    try {
      symlinkSync(
        path.join(outside, 'report.md'),
        path.join(root, 'report.md'),
        'file',
      );
    } catch (error: any) {
      // Windows without Developer Mode cannot create file symlinks.
      if (error?.code === 'EPERM' || error?.code === 'EACCES') return;
      throw error;
    }

    expect(
      missingRequiredArtifacts(root, [{ name: '报告', glob: '*.md', required: true }]),
    ).toHaveLength(1);
  });

  it('treats a missing node directory as all required outputs missing', () => {
    expect(
      missingRequiredArtifacts(path.join(tempRoot(), 'missing'), [
        { name: '报告', glob: '*.md', required: true },
      ]),
    ).toHaveLength(1);
  });
});
