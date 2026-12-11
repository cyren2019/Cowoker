import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describeOutputSpecs, type OutputSpec } from './artifacts';

/** Upstream node directory mounted read-only for the harness. */
export interface BriefUpstreamInput {
  nodeId: string;
  /** Host path of the upstream node's private directory. */
  dir: string;
}

export interface BriefArtifact {
  path: string;
  size: number;
}

export interface BriefUpstream {
  nodeId: string;
  /** Path as seen inside the harness container. */
  path: string;
  files: BriefArtifact[];
}

export interface BriefRoleCard {
  versionId: string;
  cardId?: string;
  name?: string;
  version?: number;
  goal: string;
  process: string;
  inputs: string;
  outputs: string;
}

/** Agent-mode branch contract: the schema and the file the judgment lands in. */
export interface BriefDecision {
  /** Path as seen inside the harness container. */
  resultFile: string;
  resultSchema: unknown;
  passBranch: string;
  failBranch: string;
}

/** Previous-round deliverable recorded in a return package. */
export interface BriefReturnArtifact {
  path: string;
  size: number;
  sha256: string;
}

export interface BriefReturnMemory {
  path: string;
  size: number;
  content: string;
}

/** Injected into every agent session reset by the return. */
export interface BriefReturnPackage {
  round: number;
  finishedRound: number;
  from: string;
  to: string;
  reason: string;
  artifacts: BriefReturnArtifact[];
  memory: BriefReturnMemory[];
}

export interface SessionSandbox {
  network: 'enabled' | 'disabled';
  writable: string[];
  readable: string[];
  /** Harness-owned directories the agent should not use for task files. */
  internal: string[];
  masked: string[];
}

export interface SessionBrief {
  runId: string;
  projectId: string;
  nodeId: string;
  nodeName: string;
  round: number;
  attempt: number;
  model: string;
  provider: string;
  roleCard: BriefRoleCard | null;
  upstream: BriefUpstream[];
  outputs: string | null;
  artifactSpecs: OutputSpec[];
  sandbox: SessionSandbox;
  /** Present for an agent-evaluated branch node. */
  decision: BriefDecision | null;
  /** Present when this session was reset by a return for this round. */
  returnPackage: BriefReturnPackage | null;
  task: string;
}

/** Container paths shared by the brief, the mounts and the rendered prompt. */
export const HARNESS_WORK_DIR = '/work';
export const HARNESS_SHARED_DIR = '/shared';
export const HARNESS_UPSTREAM_ROOT = '/upstream';
export const HARNESS_AGENT_DIR = '/agent';
export const HARNESS_CONTROL_DIR = '/control';

/** Context files pi would otherwise load from cwd (ADR-0010). */
export const MASKED_CONTEXT_FILES = [
  `${HARNESS_WORK_DIR}/AGENTS.override.md`,
  `${HARNESS_WORK_DIR}/AGENTS.md`,
  `${HARNESS_WORK_DIR}/AGENTS.MD`,
  `${HARNESS_WORK_DIR}/CLAUDE.md`,
  `${HARNESS_WORK_DIR}/CLAUDE.MD`,
];

export const MASKED_PROJECT_CONFIG = [`${HARNESS_WORK_DIR}/.pi`, ...MASKED_CONTEXT_FILES];

const MAX_ARTIFACT_FILES = 200;
const MAX_ARTIFACT_DEPTH = 4;
const SKIPPED_DIRECTORIES = new Set(['.cowoker', '.pi']);

function listArtifacts(root: string): BriefArtifact[] {
  const files: BriefArtifact[] = [];

  const walk = (directory: string, depth: number): void => {
    if (depth > MAX_ARTIFACT_DEPTH || files.length >= MAX_ARTIFACT_FILES) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_ARTIFACT_FILES) return;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = statSync(full).size;
        } catch {
          continue;
        }
        files.push({
          path: path.relative(root, full).split(path.sep).join('/'),
          size,
        });
      }
    }
  };

  walk(root, 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export interface BuildSessionBriefInput {
  runId: string;
  projectId: string;
  nodeId: string;
  nodeName: string;
  round: number;
  attempt: number;
  model: string;
  provider: string;
  roleCard: BriefRoleCard | null;
  upstream: BriefUpstreamInput[];
  outputs: string | null;
  artifactSpecs: OutputSpec[];
  decision?: BriefDecision | null;
  returnPackage?: BriefReturnPackage | null;
  task: string | null;
}

export function buildSessionBrief(input: BuildSessionBriefInput): SessionBrief {
  const upstream = input.upstream.map((item) => ({
    nodeId: item.nodeId,
    path: `${HARNESS_UPSTREAM_ROOT}/${item.nodeId}`,
    files: listArtifacts(item.dir),
  }));

  return {
    runId: input.runId,
    projectId: input.projectId,
    nodeId: input.nodeId,
    nodeName: input.nodeName,
    round: input.round,
    attempt: input.attempt,
    model: input.model,
    provider: input.provider,
    roleCard: input.roleCard,
    upstream,
    outputs: input.outputs?.trim() || null,
    artifactSpecs: input.artifactSpecs,
    decision: input.decision ?? null,
    returnPackage: input.returnPackage ?? null,
    sandbox: {
      network: 'enabled',
      writable: [HARNESS_WORK_DIR],
      readable: [HARNESS_WORK_DIR, HARNESS_SHARED_DIR, ...upstream.map((item) => item.path)],
      internal: [HARNESS_AGENT_DIR, HARNESS_CONTROL_DIR],
      masked: [...MASKED_PROJECT_CONFIG],
    },
    task: input.task?.trim() || '完成本节点任务，把交付物写入 /work。',
  };
}

function roleCardLabel(card: BriefRoleCard | null): string {
  if (!card) return '未绑定';
  const name = card.name?.trim() || card.versionId;
  return card.version ? `${name} v${card.version}` : name;
}

export function renderSessionBriefPrompt(brief: SessionBrief): string {
  const lines: string[] = [];
  lines.push('# Cowoker 智能体会话');
  lines.push('');
  lines.push('## 节点');
  lines.push(`- 节点：${brief.nodeName}（${brief.nodeId}）`);
  lines.push(`- 运行：${brief.runId} · 轮次 ${brief.round} · 尝试 ${brief.attempt}`);
  lines.push(`- 模型：${brief.model}（provider：${brief.provider}）`);
  lines.push('');

  lines.push('## 角色卡');
  lines.push(`- 角色卡：${roleCardLabel(brief.roleCard)}`);
  if (brief.roleCard) {
    lines.push(`- 目标：${brief.roleCard.goal || '未填写'}`);
    lines.push(`- 工作内容：${brief.roleCard.process || '未填写'}`);
    lines.push(`- 输入：${brief.roleCard.inputs || '未填写'}`);
    lines.push(`- 输出：${brief.roleCard.outputs || '未填写'}`);
  }
  lines.push('');

  lines.push('## 上游产物');
  const artifacts = brief.upstream.flatMap((item) =>
    item.files.map((file) => `- ${item.path}/${file.path}（${file.size} 字节）`),
  );
  if (artifacts.length) {
    lines.push(...artifacts);
  } else {
    lines.push('上游产物：无');
  }
  lines.push('');

  if (brief.returnPackage) {
    lines.push('## 退回包');
    lines.push(
      `- 退回：${brief.returnPackage.from} → ${brief.returnPackage.to}（上一轮：第 ${brief.returnPackage.finishedRound} 轮）。`,
    );
    lines.push(`- 退回说明：${brief.returnPackage.reason || '未填写'}`);
    lines.push(
      `- 上一轮产物已归档到 .rounds/${brief.returnPackage.finishedRound}/，清单：`,
    );
    const previous = brief.returnPackage.artifacts.map(
      (artifact) =>
        `  - ${artifact.path}（${artifact.size} 字节，sha256：${artifact.sha256}）`,
    );
    lines.push(...(previous.length ? previous : ['  - 无']));
    lines.push('- 目标节点记忆：');
    const memory = brief.returnPackage.memory.map(
      (item) => `  - ${item.path}：${item.content.trim() || '（空文件）'}`,
    );
    lines.push(...(memory.length ? memory : ['  - 无']));
    lines.push('');
  }

  if (brief.decision) {
    lines.push('## 判断输出');
    lines.push(
      `- 把结构化判断写成 JSON 对象，写入 ${brief.decision.resultFile}（必须写出）。`,
    );
    lines.push(
      `- pass 分支：${brief.decision.passBranch}（pass=true）；fail 分支：${brief.decision.failBranch}（pass=false）。`,
    );
    lines.push(
      '- 判断必须包含布尔值 pass、非空理由 reason 与分支 branch；branch 必须等于 pass 映射的目标。',
    );
    lines.push('- 结果必须满足以下 JSON Schema：');
    lines.push('```json');
    lines.push(JSON.stringify(brief.decision.resultSchema, null, 2));
    lines.push('```');
    lines.push('- 未写结果、结果不合 schema 或超时都会让节点失败，不会走默认分支。');
    lines.push('');
  }

  lines.push('## 输出声明');
  lines.push(`- 输出说明：${brief.outputs ?? '未声明'}`);
  const requiredSpecs = brief.artifactSpecs.filter((spec) => spec.required);
  const optionalSpecs = brief.artifactSpecs.filter((spec) => !spec.required);
  lines.push(
    requiredSpecs.length
      ? `- 必需交付物：${describeOutputSpecs(requiredSpecs)}`
      : '- 必需交付物：无',
  );
  if (optionalSpecs.length) {
    lines.push(`- 可选交付物：${describeOutputSpecs(optionalSpecs)}`);
  }
  lines.push('- 必需交付物缺失时节点不能完成；交付物写在 /work 下。');
  lines.push('');

  lines.push('## 沙箱策略');
  const readOnly = brief.sandbox.readable.filter(
    (item) => !brief.sandbox.writable.includes(item),
  );
  lines.push(`- ${brief.sandbox.writable.join('、')} 可写；${readOnly.join('、')} 只读。`);
  lines.push(`- 会话内部目录：${brief.sandbox.internal.join('、')}（不要写入任务文件）。`);
  lines.push(`- 网络：${brief.sandbox.network === 'enabled' ? '可用' : '关闭'}（容器挂载与网络是唯一边界）。`);
  lines.push(`- 已遮蔽：${brief.sandbox.masked.join('、')}（扩展、技能、提示模板与上下文文件关闭）。`);
  lines.push('');

  lines.push('## 任务');
  lines.push(brief.task);

  return lines.join('\n');
}
