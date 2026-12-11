import { useEffect, useState } from 'react';
import { api } from './api';
import type {
  Graph,
  Member,
  ReturnPackage,
  RoleCard,
  Run,
  RunQueueSnapshot,
  RunRound,
} from './types';
import {
  canCancelNode,
  canCancelRun,
  canPauseRun,
  canResumeRun,
  decisionAvailability,
  effectiveAssignee,
  formatBytes,
  nodeStatusLabel,
  nodeTypeLabel,
  pendingReturnOf,
  queuePositionLabel,
  returnBudgetFor,
  runStatusLabel,
  shortSha,
  takeoverNodes,
} from './runHelpers';

export interface DecisionBody {
  action: 'add-round' | 'takeover' | 'terminate';
  nodeId?: string;
  assigneeId?: string;
  reason?: string;
}

interface RunPanelProps {
  run: Run | null;
  graph: Graph;
  queue: RunQueueSnapshot | null;
  projectId: string;
  accountId: string;
  canManage: boolean;
  members: Member[];
  cards: RoleCard[];
  busy: boolean;
  onStart: () => void;
  onStartNode: (nodeId: string) => void;
  onSubmitNode: (nodeId: string) => void;
  onControl: (type: 'run.pause' | 'run.resume' | 'run.cancel') => Promise<boolean>;
  onCancelNode: (nodeId: string) => Promise<boolean>;
  onDecision: (body: DecisionBody) => Promise<boolean>;
  onPersistTakeover: (nodeId: string) => Promise<boolean>;
  onAssignNode: (nodeId: string, assigneeId: string) => Promise<boolean>;
}

export function RunPanel({
  run,
  graph,
  queue,
  projectId,
  accountId,
  canManage,
  members,
  cards,
  busy,
  onStart,
  onStartNode,
  onSubmitNode,
  onControl,
  onCancelNode,
  onDecision,
  onPersistTakeover,
  onAssignNode,
}: RunPanelProps) {
  const availability = decisionAvailability(run);
  const terminal = run?.status === 'completed' || run?.status === 'cancelled';

  const control = async (
    type: 'run.pause' | 'run.resume' | 'run.cancel',
  ): Promise<void> => {
    if (type === 'run.cancel') {
      const confirmed = window.confirm(
        '取消运行会终止所有会话与外部作业，已完成节点保留。确认取消？',
      );
      if (!confirmed) return;
    }
    await onControl(type);
  };

  return (
    <div className="card run-panel">
      <div className="section-head">
        <h3>运行</h3>
        {run ? (
          <span className={`badge status-${run.status}`}>
            {runStatusLabel(run.status)} · 第 {run.round} 轮
          </span>
        ) : (
          <button className="primary" onClick={onStart} disabled={!canManage || busy}>
            运行流水线
          </button>
        )}
      </div>

      {!run && (
        <p className="muted">
          保存后运行。智能体节点由协调器自动执行；人工节点等待承担者提交。
        </p>
      )}

      {run && canManage && (
        <div className="run-toolbar">
          {canPauseRun(run) && (
            <button onClick={() => control('run.pause')} disabled={busy}>
              暂停
            </button>
          )}
          {canResumeRun(run) && (
            <button onClick={() => control('run.resume')} disabled={busy}>
              恢复
            </button>
          )}
          {canCancelRun(run) && (
            <button
              className="ghost danger"
              onClick={() => control('run.cancel')}
              disabled={busy}
            >
              取消运行
            </button>
          )}
        </div>
      )}

      {run?.status === 'paused' && (
        <p className="hint">已暂停：不再调度新就绪节点，进行中的节点跑完当前回合后停下。</p>
      )}
      {run?.status === 'awaiting_decision' && (
        <p className="hint">运行等待裁决，负责人可以加轮、接管或终止。</p>
      )}

      {run && (
        <div className="run-list">
          {Object.values(run.state.nodes).map((nodeState) => {
            const graphNode = graph.nodes.find((node) => node.id === nodeState.id);
            const effectiveType = nodeState.type;
            const assignee = effectiveAssignee(run, graphNode);
            const isAssignee = assignee === accountId;
            const queueEntry = queue?.nodes[nodeState.id];
            return (
              <div className="run-row" key={nodeState.id}>
                <span className={`dot status-${nodeState.status}`} />
                <span className="run-name">{graphNode?.name ?? nodeState.id}</span>
                <span className={`badge status-${nodeState.status}`}>
                  {nodeTypeLabel(effectiveType)} · {nodeStatusLabel(nodeState.status)}
                </span>
                {nodeState.status === 'ready' && queueEntry && (
                  <span className="queue-hint">{queuePositionLabel(queueEntry)}</span>
                )}
                {effectiveType === 'human' && isAssignee && nodeState.status === 'ready' && (
                  <button onClick={() => onStartNode(nodeState.id)}>开始</button>
                )}
                {effectiveType === 'human' && isAssignee && nodeState.status === 'running' && (
                  <button onClick={() => onSubmitNode(nodeState.id)}>提交</button>
                )}
                {canManage && canCancelNode(run, graphNode, nodeState.id) && (
                  <button
                    className="ghost danger"
                    onClick={() => onCancelNode(nodeState.id)}
                    disabled={busy}
                  >
                    停止
                  </button>
                )}
                {canManage &&
                  effectiveType === 'human' &&
                  (nodeState.status === 'ready' || nodeState.status === 'running') &&
                  members.length > 0 && (
                    <AssignControl
                      nodeId={nodeState.id}
                      label={graphNode?.name ?? nodeState.id}
                      members={members}
                      busy={busy}
                      onAssign={onAssignNode}
                    />
                  )}
                {canManage && terminal && nodeState.type === 'human' && nodeState.takeover && (
                  <button
                    onClick={() => onPersistTakeover(nodeState.id)}
                    disabled={busy}
                  >
                    永久改为人工节点
                  </button>
                )}
                <a href={`#/projects/${projectId}/nodes/${nodeState.id}`}>工作区</a>
              </div>
            );
          })}
        </div>
      )}

      {run && queue && (
        <p className="hint queue-limits">
          智能体并发：全局 {queue.agent.activeGlobal}/{queue.agent.global} · 本项目{' '}
          {queue.agent.activeProject}/{queue.agent.project}；外部作业：{queue.tool.active}/
          {queue.tool.global}。排队位置按全局先就绪先调度计算。
        </p>
      )}

      {Boolean(pendingReturnOf(run)) && run?.status !== 'awaiting_decision' && (
        <p className="hint">退回超限，等待负责人裁决。</p>
      )}

      {run && canManage && availability.visible && (
        <DecisionPanel
          run={run}
          graph={graph}
          members={members}
          cards={cards}
          busy={busy}
          onDecision={onDecision}
        />
      )}
    </div>
  );
}

function AssignControl({
  nodeId,
  label,
  members,
  busy,
  onAssign,
}: {
  nodeId: string;
  label: string;
  members: Member[];
  busy: boolean;
  onAssign: (nodeId: string, assigneeId: string) => Promise<boolean>;
}) {
  const [target, setTarget] = useState('');
  return (
    <span className="assign-control">
      <select
        aria-label={`转派 ${label}`}
        value={target}
        onChange={(event) => setTarget(event.target.value)}
        disabled={busy}
      >
        <option value="">选择承担者</option>
        {members.map((member) => (
          <option key={member.accountId} value={member.accountId}>
            {member.displayName}
          </option>
        ))}
      </select>
      <button onClick={() => target && onAssign(nodeId, target)} disabled={!target || busy}>
        转派
      </button>
    </span>
  );
}

function DecisionPanel({
  run,
  graph,
  members,
  cards,
  busy,
  onDecision,
}: {
  run: Run;
  graph: Graph;
  members: Member[];
  cards: RoleCard[];
  busy: boolean;
  onDecision: (body: DecisionBody) => Promise<boolean>;
}) {
  const availability = decisionAvailability(run);
  const pending = availability.pendingReturn;
  const budget = pending ? returnBudgetFor(run, pending.to) : null;
  const nodes = takeoverNodes(run, graph);
  const [reason, setReason] = useState('');
  const [takeoverNodeId, setTakeoverNodeId] = useState('');
  const [assigneeId, setAssigneeId] = useState('');

  const targetNodeId = takeoverNodeId || nodes[0]?.id || '';
  const targetGraphNode = graph.nodes.find((node) => node.id === targetNodeId);
  const card = cards.find((item) => item.version.id === targetGraphNode?.roleCardVersionId);
  const isHolder = (member: Member): boolean =>
    Boolean(card && member.roleCardIds?.includes(card.id));
  const sortedMembers = [...members].sort((left, right) => {
    if (!card) return left.displayName.localeCompare(right.displayName, 'zh-CN');
    const leftHolder = isHolder(left) ? 0 : 1;
    const rightHolder = isHolder(right) ? 0 : 1;
    return leftHolder - rightHolder || left.displayName.localeCompare(right.displayName, 'zh-CN');
  });
  const defaultAssignee = card
    ? sortedMembers.find((member) => isHolder(member))?.accountId ?? ''
    : '';
  const effectiveAssigneeId = assigneeId || defaultAssignee;

  const nodeName = (nodeId: string): string =>
    graph.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;

  const addRound = async (): Promise<void> => {
    if (!pending) return;
    const ok = await onDecision({ action: 'add-round', nodeId: pending.to, reason });
    if (ok) setReason('');
  };

  const takeover = async (): Promise<void> => {
    if (!targetNodeId || !effectiveAssigneeId) return;
    const ok = await onDecision({
      action: 'takeover',
      nodeId: targetNodeId,
      assigneeId: effectiveAssigneeId,
      reason,
    });
    if (ok) setReason('');
  };

  const terminate = async (): Promise<void> => {
    const confirmed = window.confirm('终止会取消整个运行，已完成节点保留。确认终止？');
    if (!confirmed) return;
    const ok = await onDecision({ action: 'terminate', reason });
    if (ok) setReason('');
  };

  return (
    <div className="decision-panel">
      <div className="section-head">
        <h4>裁决</h4>
      </div>

      {pending ? (
        <div className="decision-block">
          <p>
            待退回节点：<strong>{nodeName(pending.to)}</strong>，来自{' '}
            <strong>{nodeName(pending.from)}</strong>
          </p>
          <p className="hint">退回理由：{pending.reason || '（未填写）'}</p>
          {budget && (
            <p className="hint">
              退回预算：已用 {budget.count} / {budget.limit} 次；加轮后上限 +1。
            </p>
          )}
          <button className="primary" onClick={addRound} disabled={busy}>
            加一轮
          </button>
        </div>
      ) : (
        <p className="hint">当前没有待退回的轮次，不能加轮。</p>
      )}

      <div className="decision-block">
        <p>接管：把未完成的智能体节点在本运行内改为人工，草稿不变。</p>
        {nodes.length ? (
          <>
            <label>
              节点
              <select
                value={targetNodeId}
                onChange={(event) => {
                  setTakeoverNodeId(event.target.value);
                  setAssigneeId('');
                }}
                disabled={busy}
              >
                {nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name ?? node.id}
                  </option>
                ))}
              </select>
            </label>
            {card && (
              <p className="hint">
                该节点绑定角色卡「{card.name}」，接管承担者需持有此卡，持卡成员已排在前面。
              </p>
            )}
            {targetGraphNode?.roleCardVersionId && !card && (
              <p className="hint">
                该节点绑定了角色卡；接管承担者需持有对应角色卡，服务端会校验。
              </p>
            )}
            <label>
              承担者
              <select
                value={effectiveAssigneeId}
                onChange={(event) => setAssigneeId(event.target.value)}
                disabled={busy}
              >
                <option value="">选择承担者</option>
                {sortedMembers.map((member) => (
                  <option key={member.accountId} value={member.accountId}>
                    {member.displayName}（{member.role}）
                    {isHolder(member) ? ' · 持卡' : ''}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={takeover} disabled={busy || !effectiveAssigneeId}>
              接管节点
            </button>
          </>
        ) : (
          <p className="hint">没有可接管的未完成智能体节点。</p>
        )}
      </div>

      <div className="decision-block">
        <p>终止：运行转为已取消，已完成节点保留。</p>
        <button className="ghost danger" onClick={terminate} disabled={busy}>
          终止运行
        </button>
      </div>

      <label>
        裁决理由（可选）
        <input
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="记录本次裁决的原因"
          disabled={busy}
        />
      </label>
    </div>
  );
}

export function RunRoundHistory({
  runId,
  graph,
  refreshToken,
}: {
  runId: string;
  graph: Graph;
  refreshToken: string;
}) {
  const [rounds, setRounds] = useState<RunRound[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setError('');
    api
      .runRounds(runId)
      .then((list) => {
        if (!cancelled) setRounds(list);
      })
      .catch((caught: any) => {
        if (!cancelled) setError(caught.message);
      });
    return () => {
      cancelled = true;
    };
  }, [runId, refreshToken]);

  const nodeName = (nodeId: string): string =>
    graph.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;

  return (
    <div className="card round-history">
      <div className="section-head">
        <div>
          <h3>轮次历史</h3>
          <p className="hint">每次退回会归档目标及其后代节点目录，并生成退回包。</p>
        </div>
        <span className="badge">{rounds.length} 轮归档</span>
      </div>
      {error && <div className="error">{error}</div>}
      {!rounds.length && <p className="muted">尚无轮次归档。</p>}
      {rounds.map((round, index) => (
        <details className="round-entry" key={round.round} open={index === rounds.length - 1}>
          <summary>
            第 {round.round} 轮归档 · 基于第 {round.finishedRound} 轮 ·{' '}
            {nodeName(round.from)} → {nodeName(round.to)}
            {round.reason ? ` · ${round.reason}` : ''}
          </summary>
          <p className="hint">
            {new Date(round.createdAt).toLocaleString()} · 退回目标{' '}
            {nodeName(round.to)}（第 {round.finishedRound} 轮产物）
          </p>
          <div className="artifact-grid">
            {Object.entries(round.nodes).map(([nodeId, manifest]) => (
              <ArtifactGroup
                key={nodeId}
                title={nodeName(nodeId)}
                artifacts={manifest.artifacts}
              />
            ))}
          </div>
          <ReturnPackageView
            pkg={{
              round: round.round,
              finishedRound: round.finishedRound,
              from: round.from,
              to: round.to,
              reason: round.reason,
              targetArtifacts: round.targetArtifacts,
              memory: round.memory,
            }}
            graph={graph}
          />
        </details>
      ))}
    </div>
  );
}

export function ArtifactGroup({
  title,
  artifacts,
}: {
  title: string;
  artifacts: { path: string; size: number; sha256: string }[];
}) {
  return (
    <div className="artifact-group">
      <strong>{title}</strong>
      {artifacts.length ? (
        <ul className="artifact-list">
          {artifacts.map((artifact) => (
            <li key={artifact.path}>
              <span className="artifact-path">{artifact.path}</span>
              <span className="hint">
                {formatBytes(artifact.size)} ·{' '}
                <code title={artifact.sha256}>{shortSha(artifact.sha256)}</code>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">本轮没有归档产物。</p>
      )}
    </div>
  );
}

export function ReturnPackageView({
  pkg,
  graph,
}: {
  pkg: ReturnPackage;
  graph?: Graph;
}) {
  const nodeName = (nodeId: string): string =>
    graph?.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;

  return (
    <div className="return-package">
      <h4>退回包</h4>
      <p>
        退回理由：{pkg.reason || '（未填写）'}
      </p>
      <p className="hint">
        第 {pkg.finishedRound} 轮 → 第 {pkg.round} 轮 · {nodeName(pkg.from)} →{' '}
        {nodeName(pkg.to)}
      </p>
      <ArtifactGroup title="目标节点上一轮产物" artifacts={pkg.targetArtifacts} />
      {pkg.artifacts?.length ? (
        <ArtifactGroup title="本节点上一轮产物" artifacts={pkg.artifacts} />
      ) : null}
      {pkg.memory.length ? (
        <div className="artifact-group">
          <strong>目标节点记忆</strong>
          {pkg.memory.map((memory) => (
            <details key={memory.path} className="memory-entry">
              <summary>
                {memory.path} · {formatBytes(memory.size)}
              </summary>
              <pre>{memory.content}</pre>
            </details>
          ))}
        </div>
      ) : (
        <p className="hint">退回包没有节点记忆。</p>
      )}
    </div>
  );
}