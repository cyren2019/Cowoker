import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSessionBrief, renderSessionBriefPrompt } from './session-brief';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cowoker-brief-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('buildSessionBrief', () => {
  it('carries node, role card, run/round, upstream artifacts, outputs and sandbox policy', () => {
    const upstream = tempDir();
    mkdirSync(path.join(upstream, 'reports'));
    writeFileSync(path.join(upstream, 'spec.md'), '# 需求\n', 'utf8');
    writeFileSync(path.join(upstream, 'reports', 'a.txt'), 'abc', 'utf8');

    const brief = buildSessionBrief({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'build',
      nodeName: '编码',
      round: 2,
      attempt: 1,
      model: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      task: '根据需求实现功能，并写出实现说明。',
      roleCard: {
        versionId: 'role-dev-v1',
        name: '研发工程师',
        version: 1,
        goal: '形成可审阅的研发成果',
        process: '引用输入版本并发布成果',
        inputs: '需求说明',
        outputs: '代码与验证说明',
      },
      outputs: '实现说明.md',
      artifactSpecs: [
        { name: '实现说明', glob: '*.md', required: true },
        { name: '截图', glob: 'shots/*.png', required: false },
      ],
      upstream: [{ nodeId: 'plan', dir: upstream }],
    });

    expect(brief).toMatchObject({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'build',
      nodeName: '编码',
      round: 2,
      attempt: 1,
      model: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      roleCard: { versionId: 'role-dev-v1', name: '研发工程师', version: 1 },
      outputs: '实现说明.md',
      artifactSpecs: [
        { name: '实现说明', glob: '*.md', required: true },
        { name: '截图', glob: 'shots/*.png', required: false },
      ],
      sandbox: {
        network: 'enabled',
        writable: ['/work'],
        internal: ['/agent', '/control'],
        masked: expect.arrayContaining(['/work/.pi', '/work/AGENTS.md']),
      },
    });
    expect(brief.upstream).toEqual([
      {
        nodeId: 'plan',
        path: '/upstream/plan',
        files: [
          { path: 'reports/a.txt', size: 3 },
          { path: 'spec.md', size: Buffer.byteLength('# 需求\n') },
        ],
      },
    ]);
  });

  it('renders a prompt with every brief section', () => {
    const brief = buildSessionBrief({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'build',
      nodeName: '编码',
      round: 2,
      attempt: 1,
      model: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      task: '实现功能。',
      roleCard: {
        versionId: 'role-dev-v1',
        name: '研发工程师',
        version: 1,
        goal: '形成可审阅的研发成果',
        process: '引用输入版本',
        inputs: '需求说明',
        outputs: '代码与验证说明',
      },
      outputs: '实现说明.md',
      artifactSpecs: [
        { name: '实现说明', glob: '*.md', required: true },
        { name: '截图', glob: 'shots/*.png', required: false },
      ],
      upstream: [],
    });

    const prompt = renderSessionBriefPrompt(brief);

    expect(prompt).toContain('节点：编码（build）');
    expect(prompt).toContain('运行：run-1 · 轮次 2 · 尝试 1');
    expect(prompt).toContain('角色卡：研发工程师 v1');
    expect(prompt).toContain('上游产物：无');
    expect(prompt).toContain('输出说明：实现说明.md');
    expect(prompt).toContain('必需交付物：实现说明（*.md）');
    expect(prompt).toContain('可选交付物：截图（shots/*.png）');
    expect(prompt).toContain('必需交付物缺失时节点不能完成');
    expect(prompt).toContain('沙箱策略');
    expect(prompt).toContain('/work 可写');
    expect(prompt).toContain('实现功能。');
  });

  it('stays readable when the role card and outputs are absent', () => {
    const brief = buildSessionBrief({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'build',
      nodeName: '编码',
      round: 1,
      attempt: 1,
      model: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      task: null,
      roleCard: null,
      outputs: null,
      artifactSpecs: [],
      upstream: [{ nodeId: 'missing', dir: path.join(tempDir(), 'absent') }],
    });

    expect(brief.upstream[0].files).toEqual([]);
    const prompt = renderSessionBriefPrompt(brief);
    expect(prompt).toContain('角色卡：未绑定');
    expect(prompt).toContain('输出说明：未声明');
    expect(prompt).toContain('必需交付物：无');
    expect(prompt).toContain('上游产物：无');
    expect(prompt).toContain('完成本节点任务');
  });

  it('carries the agent decision contract and schema into the brief and prompt', () => {
    const resultSchema = {
      type: 'object',
      required: ['pass', 'reason'],
      properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
    };
    const brief = buildSessionBrief({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'gate',
      nodeName: '评审判断',
      round: 1,
      attempt: 1,
      model: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      task: '判断上游交付物是否达标。',
      roleCard: null,
      outputs: null,
      artifactSpecs: [],
      upstream: [],
      decision: {
        resultFile: '/work/decision-result.json',
        resultSchema,
        passBranch: 'left',
        failBranch: 'right',
      },
    });

    expect(brief.decision).toEqual({
      resultFile: '/work/decision-result.json',
      resultSchema,
      passBranch: 'left',
      failBranch: 'right',
    });
    const prompt = renderSessionBriefPrompt(brief);
    expect(prompt).toContain('判断输出');
    expect(prompt).toContain('/work/decision-result.json');
    expect(prompt).toContain('pass 分支：left');
    expect(prompt).toContain('fail 分支：right');
    expect(prompt).toContain('"pass"');
    expect(prompt).toContain('不会走默认分支');
    expect(prompt).toContain('判断上游交付物是否达标。');
  });

  it('carries a return package into the brief and prompt', () => {
    const returnPackage = {
      round: 2,
      finishedRound: 1,
      from: 'review',
      to: 'build',
      reason: '载荷数值与工况表不一致，需要重算。',
      artifacts: [{ path: 'out/result.md', size: 10, sha256: 'abc123' }],
      memory: [{ path: 'memo.md', size: 5, content: '优先核对工况表。' }],
    };
    const brief = buildSessionBrief({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'build',
      nodeName: '载荷计算',
      round: 2,
      attempt: 1,
      model: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      task: '按退回说明重做。',
      roleCard: null,
      outputs: null,
      artifactSpecs: [],
      upstream: [],
      returnPackage,
    });

    expect(brief.returnPackage).toEqual(returnPackage);
    const prompt = renderSessionBriefPrompt(brief);
    expect(prompt).toContain('## 退回包');
    expect(prompt).toContain('review → build');
    expect(prompt).toContain('载荷数值与工况表不一致');
    expect(prompt).toContain('out/result.md');
    expect(prompt).toContain('abc123');
    expect(prompt).toContain('优先核对工况表。');
  });
});
