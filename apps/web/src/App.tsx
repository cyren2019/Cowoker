import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from './api';
import { PipelineCanvas } from './PipelineCanvas';
import {
  ReturnPackageView,
  RunPanel,
  RunRoundHistory,
  type DecisionBody,
} from './RunPanels';
import {
  effectiveAssignee,
  effectiveNodeType,
  nodeStatusLabel,
  returnTargets,
} from './runHelpers';
import type {
  Account,
  CredentialSummary,
  FileEntry,
  Graph,
  GraphNode,
  Member,
  NodeType,
  OutputSpec,
  Project,
  ReturnPackage,
  RoleCard,
  Run,
  RunQueueSnapshot,
  SharedChanges,
} from './types';

type Route =
  | { page: 'projects' }
  | { page: 'project'; projectId: string }
  | { page: 'workspace'; projectId: string; nodeId: string }
  | { page: 'cards' };

function parseHash(): Route {
  const parts = window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'projects' && parts[1] && parts[2] === 'nodes' && parts[3]) {
    return { page: 'workspace', projectId: parts[1], nodeId: parts[3] };
  }
  if (parts[0] === 'projects' && parts[1]) {
    return { page: 'project', projectId: parts[1] };
  }
  if (parts[0] === 'role-cards') return { page: 'cards' };
  return { page: 'projects' };
}

function go(path: string): void {
  window.location.hash = path;
}

/**
 * A submit may be refused once with the shared-directory files that changed
 * since the member opened the workspace. Show them, then retry on confirm.
 */
async function submitWithSharedConfirmation(
  runId: string,
  nodeId: string,
  note: string,
  returnRequest?: { to: string; reason: string },
): Promise<{ state: any }> {
  try {
    return await api.submitNode(runId, nodeId, note, false, returnRequest);
  } catch (caught) {
    if (caught instanceof ApiError && caught.status === 409) {
      const files = Array.isArray(caught.body?.files)
        ? (caught.body.files as string[])
        : [];
      if (files.length) {
        const confirmed = window.confirm(
          `共享目录自你打开后已变化：\n${files.join('\n')}\n\n确认后继续提交？`,
        );
        if (confirmed) return api.submitNode(runId, nodeId, note, true, returnRequest);
      }
    }
    throw caught;
  }
}

function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(parseHash);
  useEffect(() => {
    const handler = () => setRoute(parseHash());
    window.addEventListener('hashchange', handler);
    return () => window.removeEventListener('hashchange', handler);
  }, []);
  return route;
}

export function App() {
  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const route = useHashRoute();

  useEffect(() => {
    api
      .me()
      .then(setAccount)
      .catch(() => setAccount(null))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="center">加载中…</div>;
  if (!account) return <LoginPage onLogin={setAccount} />;

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#/projects">
          Cowoker
        </a>
        <nav>
          <a href="#/projects">项目</a>
          <a href="#/role-cards">角色卡</a>
        </nav>
        <div className="topbar-user">
          <span>
            {account.displayName}
            {account.isAdmin ? ' · 管理员' : ''}
          </span>
          <button
            className="ghost"
            onClick={async () => {
              await api.logout().catch(() => {});
              setAccount(null);
              go('#/projects');
            }}
          >
            退出
          </button>
        </div>
      </header>
      <main className="page">
        {route.page === 'projects' && <ProjectsPage />}
        {route.page === 'project' && (
          <ProjectPage account={account} projectId={route.projectId} />
        )}
        {route.page === 'workspace' && (
          <WorkspacePage account={account} projectId={route.projectId} nodeId={route.nodeId} />
        )}
        {route.page === 'cards' && <RoleCardsPage account={account} />}
      </main>
    </div>
  );
}

function LoginPage({ onLogin }: { onLogin: (account: Account) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onLogin(await api.login(username, password));
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="card login-card" onSubmit={submit}>
        <h1>Cowoker</h1>
        <p className="muted">工控智能研发平台 · v1</p>
        <label>
          用户名
          <input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" />
        </label>
        <label>
          密码
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
          />
        </label>
        {error && <div className="error">{error}</div>}
        <button className="primary" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
        <p className="hint">管理员密码由部署环境变量 ADMIN_PASSWORD 管理。</p>
      </form>
    </div>
  );
}

function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');

  const load = (): void => {
    api.projects().then(setProjects).catch((caught: any) => setError(caught.message));
  };

  useEffect(() => {
    load();
  }, []);

  const create = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!name.trim()) return;
    try {
      const project = await api.createProject({ name, description });
      setName('');
      setDescription('');
      go(`#/projects/${project.id}`);
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  return (
    <section>
      <div className="section-head">
        <h2>项目</h2>
      </div>
      {error && <div className="error">{error}</div>}
      <form className="card inline-form" onSubmit={create}>
        <input placeholder="新项目名称" value={name} onChange={(event) => setName(event.target.value)} />
        <input
          placeholder="描述（可选）"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
        <button className="primary">新建项目</button>
      </form>
      <div className="grid">
        {projects.map((project) => (
          <a className="card project-card" href={`#/projects/${project.id}`} key={project.id}>
            <strong>{project.name}</strong>
            <span className="muted">{project.description || '暂无描述'}</span>
            <span className="badge">
              {project.owner_name ?? ''} · {project.member_count ?? 0} 人
            </span>
          </a>
        ))}
      </div>
      {!projects.length && <p className="muted">还没有项目，先新建一个。</p>}
    </section>
  );
}

/** One place for the branch node fields the canvas creates or restores. */
function branchDefaults(node?: GraphNode): Pick<
  GraphNode,
  | 'mode'
  | 'formula'
  | 'prompt'
  | 'resultSchema'
  | 'timeoutSeconds'
  | 'model'
  | 'branchMap'
  | 'branches'
  | 'env'
> {
  return {
    mode: node?.mode ?? 'formula',
    formula: node?.formula ?? '',
    prompt: node?.prompt ?? '',
    resultSchema: node?.resultSchema,
    timeoutSeconds: node?.timeoutSeconds,
    model: node?.model ?? '',
    branchMap: node?.branchMap ?? {},
    branches: node?.branches ?? [],
    env: node?.env ?? {},
  };
}

/** Default contract the platform enforces for an agent judgment anyway. */
const DEFAULT_RESULT_SCHEMA = {
  type: 'object',
  required: ['pass', 'reason', 'branch'],
  properties: {
    pass: { type: 'boolean' },
    reason: { type: 'string', minLength: 1 },
    branch: { type: 'string', minLength: 1 },
  },
  additionalProperties: true,
};

function ProjectPage({ account, projectId }: { account: Account; projectId: string }) {
  const [project, setProject] = useState<Project | null>(null);
  const [graph, setGraph] = useState<Graph>({ nodes: [] });
  const [cards, setCards] = useState<RoleCard[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [queue, setQueue] = useState<RunQueueSnapshot | null>(null);
  const [roundsToken, setRoundsToken] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [memberName, setMemberName] = useState('');
  const [credentials, setCredentials] = useState<CredentialSummary[]>([]);
  const [credentialProvider, setCredentialProvider] = useState('');
  const [credentialSecret, setCredentialSecret] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [loadedProject, pipeline, roleCards, runs] = await Promise.all([
          api.project(projectId),
          api.pipeline(projectId),
          api.roleCards(),
          api.runs(projectId),
        ]);
        if (cancelled) return;
        setProject(loadedProject);
        setGraph(pipeline.graph.nodes?.length ? pipeline.graph : { nodes: [] });
        setCards(roleCards);
        if (runs[0]) {
          const latest = await api.run(runs[0].id);
          if (!cancelled) setRun(latest);
          if (!cancelled && latest.status === 'running') {
            await api.runQueue(latest.id).then(setQueue).catch(() => {});
          }
        }
      } catch (caught: any) {
        if (!cancelled) setError(caught.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  useEffect(() => {
    if (!run || !['running', 'paused', 'awaiting_decision'].includes(run.status)) return;
    const timer = setInterval(() => {
      api
        .run(run.id)
        .then((next) => {
          setRun(next);
          if (next.status === 'running') {
            return api.runQueue(next.id).then(setQueue).catch(() => {});
          }
          setQueue(null);
          return undefined;
        })
        .catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [run?.id, run?.status]);

  const selectedNode = graph.nodes.find((node) => node.id === selected) ?? null;
  const isOwner = account.isAdmin || project?.ownerId === account.id;
  const typedProvider = credentialProvider.trim().toLowerCase();
  const typedProviderConfigured = typedProvider
    ? credentials.some((item) => item.provider === typedProvider)
    : null;

  useEffect(() => {
    if (!project || !isOwner) {
      setCredentials([]);
      return;
    }
    let cancelled = false;
    setCredentials([]);
    api
      .credentials(projectId)
      .then((list) => {
        if (!cancelled) setCredentials(list);
      })
      .catch((caught: any) => {
        if (!cancelled) setError(caught.message);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, project?.ownerId, account.id, account.isAdmin]);

  const updateNode = (id: string, patch: Partial<GraphNode>): void => {
    setGraph((current) => ({
      nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)),
    }));
    setMessage('');
  };

  const addNode = (type: 'agent' | 'human' | 'branch'): void => {
    const id = `n-${Math.random().toString(36).slice(2, 8)}`;
    const index = graph.nodes.length;
    const node: GraphNode = {
      id,
      type,
      name:
        type === 'agent' ? '智能体节点' : type === 'human' ? '人工节点' : '判断节点',
      deps: [],
      position: { x: 80 + (index % 4) * 230, y: 80 + Math.floor(index / 4) * 150 },
      roleCardVersionId: null,
      assigneeId: null,
    };
    if (type === 'branch') {
      Object.assign(node, branchDefaults());
    }
    setGraph({ nodes: [...graph.nodes, node] });
    setSelected(id);
    setMessage('');
  };

  const removeNode = (id: string): void => {
    setGraph({
      nodes: graph.nodes
        .filter((node) => node.id !== id)
        .map((node) => {
          const deps = (node.deps ?? []).filter((dep) => dep !== id);
          if (node.type !== 'branch') return { ...node, deps };
          const branchMap = { ...node.branchMap };
          if (branchMap.pass === id) delete branchMap.pass;
          if (branchMap.fail === id) delete branchMap.fail;
          return {
            ...node,
            deps,
            branchMap,
            branches: (node.branches ?? []).filter((target) => target !== id),
          };
        }),
    });
    setSelected(null);
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.savePipeline(projectId, graph);
      setGraph(result.graph);
      setMessage('流水线已保存');
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  };

  const startRun = async (): Promise<void> => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const saved = await api.savePipeline(projectId, graph);
      setGraph(saved.graph);
      setQueue(null);
      setRoundsToken((token) => token + 1);
      setRun(await api.createRun(projectId));
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  };

  const applyRunState = (state: any): void => {
    setRun((current) =>
      current ? { ...current, state, status: state.status, round: state.round } : current,
    );
  };

  const startNode = async (nodeId: string): Promise<void> => {
    if (!run) return;
    try {
      const result = await api.startNode(run.id, nodeId);
      applyRunState(result.state);
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  const submitNode = async (nodeId: string): Promise<void> => {
    if (!run) return;
    const note = window.prompt('提交说明（没有必需输出时必填）', '');
    if (note === null) return;
    try {
      const result = await submitWithSharedConfirmation(run.id, nodeId, note);
      applyRunState(result.state);
      setRoundsToken((token) => token + 1);
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  const controlRun = async (
    type: 'run.pause' | 'run.resume' | 'run.cancel',
  ): Promise<boolean> => {
    if (!run) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.runEvent(run.id, type);
      applyRunState(result.state);
      if (type === 'run.cancel') setQueue(null);
      setMessage(
        type === 'run.pause'
          ? '已暂停运行'
          : type === 'run.resume'
            ? '已恢复运行'
            : '已取消运行',
      );
      return true;
    } catch (caught: any) {
      setError(caught.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const stopNode = async (nodeId: string): Promise<boolean> => {
    if (!run) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.cancelNode(run.id, nodeId);
      applyRunState(result.state);
      setMessage(`已停止节点 ${graph.nodes.find((node) => node.id === nodeId)?.name ?? nodeId}`);
      return true;
    } catch (caught: any) {
      setError(caught.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const assignNode = async (nodeId: string, assigneeId: string): Promise<boolean> => {
    if (!run) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.assignNode(run.id, nodeId, assigneeId);
      applyRunState(result.state);
      const name = graph.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;
      setMessage(`已转派节点 ${name}`);
      return true;
    } catch (caught: any) {
      setError(caught.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const persistTakeover = async (nodeId: string): Promise<boolean> => {
    if (!run) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.persistTakeover(run.id, nodeId);
      setGraph(result.graph);
      const name = graph.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;
      setMessage(`已将 ${name} 永久改为人工节点`);
      return true;
    } catch (caught: any) {
      setError(caught.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const decide = async (body: DecisionBody): Promise<boolean> => {
    if (!run) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.decide(run.id, body);
      applyRunState(result.state);
      setRoundsToken((token) => token + 1);
      setMessage(
        body.action === 'add-round'
          ? '已增加一轮退回预算'
          : body.action === 'takeover'
            ? '已接管节点'
            : '已终止运行',
      );
      return true;
    } catch (caught: any) {
      setError(caught.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const addMember = async (): Promise<void> => {
    if (!memberName.trim()) return;
    try {
      setProject(await api.addMember(projectId, memberName.trim()));
      setMemberName('');
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  const refreshCredentials = async (): Promise<void> => {
    setCredentials(await api.credentials(projectId));
  };

  const saveCredential = async (): Promise<void> => {
    const provider = credentialProvider.trim();
    const secret = credentialSecret.trim();
    if (!provider || !secret) {
      setError('请填写模型提供方与凭据内容');
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const format = secret.startsWith('{') ? 'auth_json' : 'api_key';
      await api.saveCredential(projectId, provider, secret, format);
      await refreshCredentials();
      setCredentialProvider('');
      setCredentialSecret('');
      setMessage(`已保存 ${provider} 的模型凭据`);
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  };

  const deleteCredential = async (provider: string): Promise<void> => {
    if (!window.confirm(`删除 ${provider} 的模型凭据？`)) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await api.deleteCredential(projectId, provider);
      await refreshCredentials();
      setMessage(`已删除 ${provider} 的模型凭据`);
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <div className="section-head">
        <div>
          <h2>{project?.name ?? '项目'}</h2>
          <p className="muted">{project?.description}</p>
        </div>
        <div className="actions">
          {isOwner && (
            <>
              <button className="ghost" onClick={() => addNode('agent')}>+ 智能体节点</button>
              <button className="ghost" onClick={() => addNode('human')}>+ 人工节点</button>
              <button className="ghost" onClick={() => addNode('branch')}>+ 判断节点</button>
              <button className="ghost" onClick={save} disabled={busy}>保存</button>
            </>
          )}
          <button className="primary" onClick={startRun} disabled={busy || !isOwner}>运行</button>
        </div>
      </div>

      {error && <div className="error">{error}</div>}
      {message && <div className="notice">{message}</div>}

      <div className="project-layout">
        <div className="card canvas-card">
          <PipelineCanvas
            graph={graph}
            run={run}
            selectedId={selected}
            onSelect={setSelected}
            onChange={setGraph}
          />
        </div>
        {isOwner ? (
          <NodeInspector
            node={selectedNode}
            nodes={graph.nodes}
            cards={cards}
            members={project?.members ?? []}
            onChange={(patch) => selectedNode && updateNode(selectedNode.id, patch)}
            onNodesChange={(updater) =>
              setGraph((current) => ({ nodes: updater(current.nodes) }))
            }
            onDelete={() => selectedNode && removeNode(selectedNode.id)}
          />
        ) : (
          <aside className="card inspector">
            <div className="section-head"><h3>节点配置</h3></div>
            <p className="muted">只有项目负责人可以编辑流水线，你可以在画布上查看节点状态。</p>
          </aside>
        )}
      </div>

      <div className="grid two">
        <RunPanel
          run={run}
          graph={graph}
          queue={queue}
          projectId={projectId}
          accountId={account.id}
          canManage={isOwner}
          members={project?.members ?? []}
          cards={cards}
          busy={busy}
          onStart={startRun}
          onStartNode={startNode}
          onSubmitNode={submitNode}
          onControl={controlRun}
          onCancelNode={stopNode}
          onDecision={decide}
          onPersistTakeover={persistTakeover}
          onAssignNode={assignNode}
        />
        <div className="card">
          <div className="section-head"><h3>项目成员</h3></div>
          <div className="list">
            {(project?.members ?? []).map((member) => (
              <div className="list-row" key={member.accountId}>
                <span>{member.displayName}</span>
                <span className="badge">{member.role}</span>
              </div>
            ))}
          </div>
          {isOwner && (
            <div className="inline-form">
              <input
                placeholder="用户名"
                value={memberName}
                onChange={(event) => setMemberName(event.target.value)}
              />
              <button onClick={addMember}>邀请</button>
            </div>
          )}
        </div>
      </div>

      {run && (
        <div style={{ marginTop: 14 }}>
          <RunRoundHistory
            runId={run.id}
            graph={run.pipeline?.nodes?.length ? run.pipeline : graph}
            refreshToken={`${run.round}:${roundsToken}`}
          />
        </div>
      )}

      {isOwner && (
        <div className="card" style={{ marginTop: 14 }}>
          <div className="section-head">
            <div>
              <h3>模型凭据</h3>
              <p className="muted">
                按模型提供方保存密钥材料。保存后只能看到配置状态与更新人，无法读回明文。
              </p>
            </div>
          </div>

          <div className="list">
            {credentials.map((credential) => (
              <div className="list-row" key={credential.provider}>
                <span>
                  {credential.provider} <span className="badge">已配置</span>
                </span>
                <span className="muted">
                  {new Date(credential.updatedAt).toLocaleString()} ·{' '}
                  {credential.updatedBy.displayName}
                </span>
                <button
                  className="ghost danger"
                  onClick={() => deleteCredential(credential.provider)}
                  disabled={busy}
                >
                  删除
                </button>
              </div>
            ))}
            {!credentials.length && <p className="muted">尚未配置模型凭据。</p>}
          </div>

          <div className="form" style={{ maxWidth: 'none' }}>
            <label>
              模型提供方
              <input
                value={credentialProvider}
                onChange={(event) => setCredentialProvider(event.target.value)}
                placeholder="deepseek"
              />
              {typedProviderConfigured !== null && (
                <span className="hint">
                  {typedProviderConfigured
                    ? '此提供方已配置，保存将替换原凭据。'
                    : '此提供方未配置。'}
                </span>
              )}
            </label>
            <label>
              凭据内容
              <textarea
                value={credentialSecret}
                onChange={(event) => setCredentialSecret(event.target.value)}
                placeholder="粘贴 API key 原文，或完整的 auth.json 对象"
              />
            </label>
            <p className="hint">以 {'{'} 开头的内容按 auth.json 校验。</p>
            <div className="actions">
              <button className="primary" onClick={saveCredential} disabled={busy}>
                保存凭据
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function EnvEditor({
  env,
  onChange,
}: {
  env?: Record<string, string | number | boolean>;
  onChange: (env: Record<string, string | number | boolean>) => void;
}) {
  const [draft, setDraft] = useState(() => JSON.stringify(env ?? {}, null, 2));
  const [error, setError] = useState('');

  const apply = (): void => {
    try {
      const parsed: unknown = JSON.parse(draft);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('env 必须是 JSON 对象');
      }
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          typeof value !== 'string' &&
          typeof value !== 'number' &&
          typeof value !== 'boolean'
        ) {
          throw new Error(`env.${key} 必须是字符串、数字或布尔值`);
        }
      }
      onChange(parsed as Record<string, string | number | boolean>);
      setError('');
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  return (
    <div className="form" style={{ maxWidth: 'none' }}>
      <label>
        环境常量（JSON 对象）
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          spellCheck={false}
        />
      </label>
      <p className="hint">公式里用 env.key 读取；值可以是字符串、数字或布尔值。</p>
      {error && <div className="error">{error}</div>}
      <div className="actions">
        <button type="button" className="ghost" onClick={apply}>
          应用常量
        </button>
      </div>
    </div>
  );
}

function ResultSchemaEditor({
  schema,
  onChange,
}: {
  schema?: unknown;
  onChange: (schema: unknown) => void;
}) {
  const [draft, setDraft] = useState(() =>
    JSON.stringify(schema ?? DEFAULT_RESULT_SCHEMA, null, 2),
  );
  const [error, setError] = useState('');

  const apply = (): void => {
    try {
      const parsed: unknown = JSON.parse(draft);
      if (
        typeof parsed !== 'boolean' &&
        (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      ) {
        throw new Error('结果 schema 必须是 JSON 对象或布尔值');
      }
      onChange(parsed);
      setError('');
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  return (
    <div className="form" style={{ maxWidth: 'none' }}>
      <label>
        结果 JSON Schema
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          spellCheck={false}
        />
      </label>
      {error && <div className="error">{error}</div>}
      <div className="actions">
        <button type="button" className="ghost" onClick={apply}>
          应用 schema
        </button>
      </div>
    </div>
  );
}

function NodeInspector({
  node,
  nodes,
  cards,
  members,
  onChange,
  onNodesChange,
  onDelete,
}: {
  node: GraphNode | null;
  nodes: GraphNode[];
  cards: RoleCard[];
  members: Member[];
  onChange: (patch: Partial<GraphNode>) => void;
  onNodesChange: (updater: (nodes: GraphNode[]) => GraphNode[]) => void;
  onDelete: () => void;
}) {
  if (!node) {
    return (
      <aside className="card inspector">
        <div className="section-head"><h3>节点配置</h3></div>
        <p className="muted">选择一个节点查看配置。</p>
      </aside>
    );
  }

  const branchMap = node.branchMap ?? {};
  const branchMode = node.mode ?? 'formula';
  const branchTargets = nodes.filter((item) => item.id !== node.id);
  const setBranchTarget = (verdict: 'pass' | 'fail', targetId: string): void => {
    const nextMap = { ...branchMap, [verdict]: targetId || undefined };
    const mapped = [nextMap.pass, nextMap.fail].filter(
      (id): id is string => typeof id === 'string' && Boolean(id),
    );
    onNodesChange((current) =>
      current.map((item) => {
        if (item.id === node.id) {
          return {
            ...item,
            mode: node.mode ?? 'formula',
            branchMap: nextMap,
            branches: mapped,
          };
        }
        if (mapped.includes(item.id)) return { ...item, deps: [node.id] };
        if ((item.deps ?? []).includes(node.id)) {
          // A mapping change also removes the stale edge that made this node a
          // former branch target.
          return { ...item, deps: (item.deps ?? []).filter((dep) => dep !== node.id) };
        }
        return item;
      }),
    );
  };

  return (
    <aside className="card inspector">
      <div className="section-head">
        <h3>节点配置</h3>
        <button className="ghost danger" onClick={onDelete}>删除</button>
      </div>
      <label>
        名称
        <input value={node.name ?? ''} onChange={(event) => onChange({ name: event.target.value })} />
      </label>
      <label>
        类型
        <select
          value={node.type}
          onChange={(event) => {
            const type = event.target.value as NodeType;
            onChange(
              type === 'branch'
                ? {
                    type,
                    ...branchDefaults(node),
                  }
                : {
                    type,
                    branches: [],
                    branchMap: undefined,
                    formula: undefined,
                    mode: undefined,
                    prompt: undefined,
                    resultSchema: undefined,
                    timeoutSeconds: undefined,
                    model: undefined,
                  },
            );
          }}
        >
          <option value="agent">智能体</option>
          <option value="human">人工</option>
          <option value="branch">判断</option>
        </select>
      </label>
      {node.type !== 'branch' && (
        <label>
          角色卡
          <select
            value={node.roleCardVersionId ?? ''}
            onChange={(event) => onChange({ roleCardVersionId: event.target.value || null })}
          >
            <option value="">未绑定</option>
            {cards.map((card) => (
              <option key={card.id} value={card.version.id}>
                {card.name} v{card.currentVersion}
              </option>
            ))}
          </select>
        </label>
      )}
      {node.type === 'branch' && (
        <>
          <label>
            评估方式
            <select
              value={branchMode}
              onChange={(event) => {
                const mode = event.target.value as 'formula' | 'agent';
                onChange(
                  mode === 'agent'
                    ? {
                        mode,
                        resultSchema: node.resultSchema ?? DEFAULT_RESULT_SCHEMA,
                        timeoutSeconds: node.timeoutSeconds ?? 300,
                        model: node.model ?? '',
                      }
                    : { mode },
                );
              }}
            >
              <option value="formula">受限公式</option>
              <option value="agent">agent 评估</option>
            </select>
          </label>
          {branchMode === 'formula' && (
            <>
              <label>
                公式
                <textarea
                  value={node.formula ?? ''}
                  onChange={(event) => onChange({ formula: event.target.value, mode: 'formula' })}
                  placeholder='nodes.calc.result.score >= env.minScore'
                  spellCheck={false}
                />
              </label>
              <p className="hint">
                可用比较（== != &lt; &lt;= &gt; &gt;=）、布尔（&amp;&amp; || !）与算术（+ - * / %）；
                字符串只能用 == / != 比较。变量：env.key、nodes.id.status/round/assignee、
                nodes.id.result.path（仅工具节点）。禁止函数调用、赋值与访问器。
              </p>
            </>
          )}
          {branchMode === 'agent' && (
            <>
              <label>
                模型（provider/model）
                <input
                  value={node.model ?? ''}
                  onChange={(event) => onChange({ model: event.target.value })}
                  placeholder="deepseek/deepseek-flash"
                />
              </label>
              <label>
                评估 prompt
                <textarea
                  value={node.prompt ?? ''}
                  onChange={(event) => onChange({ prompt: event.target.value })}
                  placeholder="依据上游交付物判断是否达标，并说明理由。"
                  spellCheck={false}
                />
              </label>
              <label>
                超时（秒）
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={node.timeoutSeconds ?? ''}
                  onChange={(event) =>
                    onChange({
                      timeoutSeconds: event.target.value
                        ? Number(event.target.value)
                        : undefined,
                    })
                  }
                />
              </label>
              <ResultSchemaEditor
                key={node.id}
                schema={node.resultSchema}
                onChange={(resultSchema) => onChange({ resultSchema })}
              />
              <p className="hint">
                智能体把判断写入 /work/decision-result.json。平台校验 schema 且要求布尔
                pass 与非空 reason；超时或不合法则节点失败，不会默认选分支。
              </p>
            </>
          )}
          <label>
            pass 分支
            <select
              value={branchMap.pass ?? ''}
              onChange={(event) => setBranchTarget('pass', event.target.value)}
            >
              <option value="">未选择</option>
              {branchTargets.map((item) => (
                <option key={item.id} value={item.id} disabled={branchMap.fail === item.id}>
                  {item.name ?? item.id}
                </option>
              ))}
            </select>
          </label>
          <label>
            fail 分支
            <select
              value={branchMap.fail ?? ''}
              onChange={(event) => setBranchTarget('fail', event.target.value)}
            >
              <option value="">未选择</option>
              {branchTargets.map((item) => (
                <option key={item.id} value={item.id} disabled={branchMap.pass === item.id}>
                  {item.name ?? item.id}
                </option>
              ))}
            </select>
          </label>
          <p className="hint">
            {branchMode === 'formula'
              ? '公式求值为 true 走 pass，false 走 fail；未选中的下游及其后代标记 skipped。'
              : 'agent 判定 pass 走 pass 分支，false 走 fail 分支；未选中的下游及其后代标记 skipped。'}
          </p>
          {branchMode === 'formula' && (
            <EnvEditor key={node.id} env={node.env} onChange={(env) => onChange({ env })} />
          )}
        </>
      )}
      {node.type === 'human' && (
        <label>
          承担者
          <select
            value={node.assigneeId ?? ''}
            onChange={(event) => onChange({ assigneeId: event.target.value || null })}
          >
            <option value="">未派工</option>
            {members.map((member) => (
              <option key={member.accountId} value={member.accountId}>
                {member.displayName}（{member.role}）
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Deadline
        <input
          type="date"
          value={node.deadline ?? ''}
          onChange={(event) => onChange({ deadline: event.target.value || null })}
        />
      </label>
      <p className="hint">依赖：{(node.deps ?? []).join('、') || '无'}。在画布上从上游拖到下游可加依赖。</p>
    </aside>
  );
}

function WorkspacePage({
  account,
  projectId,
  nodeId,
}: {
  account: Account;
  projectId: string;
  nodeId: string;
}) {
  const [pipeline, setPipeline] = useState<Graph | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState('');
  const [content, setContent] = useState('');
  const [fileReady, setFileReady] = useState(false);
  const [ideUrl, setIdeUrl] = useState('');
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [returnPackage, setReturnPackage] = useState<ReturnPackage | null>(null);
  const [submitMode, setSubmitMode] = useState<'normal' | 'return'>('normal');
  const [note, setNote] = useState('');
  const [returnTo, setReturnTo] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const readToken = useRef(0);

  // The IDE connection is a WebSocket; HTTP auth requests stop after the
  // initial load. Ping while the tab is open so the idle reaper leaves it alone.
  useEffect(() => {
    if (!ideUrl) return;
    const timer = setInterval(() => {
      api.pingWorkspace(projectId, nodeId).catch(() => {});
    }, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }, [ideUrl, projectId, nodeId]);

  const loadFiles = (): void => {
    api
      .files(projectId, nodeId)
      .then((result) => setFiles(result.files))
      .catch((caught: any) => setError(caught.message));
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [fileResult, runs, pipelineResult] = await Promise.all([
          api.files(projectId, nodeId),
          api.runs(projectId),
          api.pipeline(projectId),
        ]);
        if (cancelled) return;
        setFiles(fileResult.files);
        setPipeline(pipelineResult.graph);
        if (runs[0]) {
          const latest = await api.run(runs[0].id);
          if (cancelled) return;
          setRun(latest);
          if (latest.state.nodes[nodeId]) {
            await api
              .returnPackage(latest.id, nodeId)
              .then((pkg) => {
                if (!cancelled) setReturnPackage(pkg);
              })
              .catch(() => {
                if (!cancelled) setReturnPackage(null);
              });
          }
        }
      } catch (caught: any) {
        if (!cancelled) setError(caught.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, nodeId]);

  const openFile = async (filePath: string): Promise<void> => {
    const token = readToken.current + 1;
    readToken.current = token;
    setSelectedFile(filePath);
    setContent('');
    setFileReady(false);
    setError('');
    setMessage('');
    try {
      const file = await api.readFile(projectId, nodeId, filePath);
      if (readToken.current !== token) return;
      setContent(file.content);
      setFileReady(true);
    } catch (caught: any) {
      if (readToken.current !== token) return;
      setContent('');
      setFileReady(false);
      setError(caught.message);
    }
  };

  const saveFile = async (): Promise<void> => {
    if (!selectedFile || !fileReady) return;
    try {
      await api.writeFile(projectId, nodeId, selectedFile, content);
      setMessage('已保存');
      loadFiles();
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  const pipelineGraph = run?.pipeline ?? pipeline;
  const graphNode = pipelineGraph?.nodes.find((node) => node.id === nodeId);
  const nodeState = run?.state.nodes[nodeId];
  const nodeType = effectiveNodeType(run, graphNode);
  const isHumanNode = nodeType === 'human';
  const isAssignee = effectiveAssignee(run, graphNode) === account.id;
  const canAct = isHumanNode && isAssignee;
  const targets = pipelineGraph ? returnTargets(pipelineGraph, nodeId) : [];
  const takenOver = isHumanNode && graphNode?.type !== 'human';

  const start = async (): Promise<void> => {
    if (!run) return;
    try {
      await api.startNode(run.id, nodeId);
      setRun(await api.run(run.id));
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  const openIde = async (): Promise<void> => {
    setOpening(true);
    setError('');
    try {
      const workspace = await api.openWorkspace(projectId, nodeId);
      setIdeUrl(workspace.url);
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setOpening(false);
    }
  };

  const closeIde = async (): Promise<void> => {
    setIdeUrl('');
    try {
      await api.closeWorkspace(projectId, nodeId);
    } catch {
      // Closing is best effort; the reaper also stops idle workspaces.
    }
  };

  const submit = async (): Promise<void> => {
    if (!run) return;
    if (submitMode === 'return') {
      if (!returnTo) {
        setError('请选择退回目标');
        return;
      }
      if (!returnReason.trim()) {
        setError('请填写退回理由');
        return;
      }
    }
    setSubmitting(true);
    setError('');
    setMessage('');
    try {
      const result =
        submitMode === 'return'
          ? await submitWithSharedConfirmation(run.id, nodeId, note, {
              to: returnTo,
              reason: returnReason.trim(),
            })
          : await submitWithSharedConfirmation(run.id, nodeId, note);
      setIdeUrl('');
      // A return starts a new round; the project page reloads the run and its
      // round history, so always leave the workspace after a successful submit.
      setRun((current) =>
        current
          ? { ...current, state: result.state, status: result.state.status, round: result.state.round }
          : current,
      );
      go(`#/projects/${projectId}`);
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section>
      <div className="section-head">
        <h2>{graphNode?.name ?? nodeId}</h2>
        <a href={`#/projects/${projectId}`}>返回项目</a>
      </div>
      {error && <div className="error">{error}</div>}
      {message && <div className="notice">{message}</div>}
      <div className="workspace">
        <aside className="card file-list">
          <div className="section-head">
            <h3>文件</h3>
            <button className="ghost" onClick={loadFiles}>刷新</button>
          </div>
          {files.map((file) => (
            <button
              key={file.path}
              className={`file ${selectedFile === file.path ? 'active' : ''}`}
              onClick={() => openFile(file.path)}
            >
              {file.path}
            </button>
          ))}
          {!files.length && <p className="muted">还没有文件。</p>}
        </aside>
        <main className="card editor">
          {selectedFile ? (
            <>
              <div className="section-head">
                <strong>{selectedFile}</strong>
                {canAct && (
                  <button className="primary" onClick={saveFile} disabled={!fileReady}>保存</button>
                )}
              </div>
              <textarea
                value={content}
                onChange={(event) => setContent(event.target.value)}
                readOnly={!canAct}
                spellCheck={false}
              />
              {!isHumanNode && (
                <p className="hint">非人工节点目录只读，产物由协调器写入。</p>
              )}
              {isHumanNode && !canAct && (
                <p className="hint">只有该节点的承担者可以编辑与提交；负责人/管理员只读查看。</p>
              )}
            </>
          ) : (
            <p className="muted">选择左侧文件开始编辑。</p>
          )}
        </main>
        <aside className="card">
          <h3>
            {nodeType === 'human'
              ? '人工节点'
              : nodeType === 'tool'
                ? '工具节点'
                : nodeType === 'branch'
                  ? '判断节点'
                  : '智能体节点'}
          </h3>
          <p className="muted">
            状态：{nodeState ? nodeStatusLabel(nodeState.status) : '未运行'}
            {nodeState ? ` · 第 ${nodeState.round} 轮` : ''}
          </p>
          {nodeState?.status === 'waiting_external' && (
            <p className="hint">等待外部作业完成，平台会按退避策略自动轮询。</p>
          )}
          {takenOver && (
            <p className="hint">该智能体节点已在本次运行中被接管为人工节点，草稿未改。</p>
          )}
          {isHumanNode ? (
            <>
              {nodeState?.status === 'ready' && canAct && (
                <button className="primary" onClick={start}>开始处理</button>
              )}
              {nodeState?.status === 'running' && canAct && (
                <>
                  {!ideUrl && (
                    <button className="primary" onClick={openIde} disabled={opening}>
                      {opening ? '启动中…' : '打开工作区'}
                    </button>
                  )}
                  <div className="submit-panel">
                    <div className="actions">
                      <button
                        type="button"
                        className={submitMode === 'normal' ? 'primary' : 'ghost'}
                        onClick={() => setSubmitMode('normal')}
                      >
                        正常提交
                      </button>
                      <button
                        type="button"
                        className={submitMode === 'return' ? 'primary' : 'ghost'}
                        onClick={() => setSubmitMode('return')}
                        disabled={!targets.length}
                      >
                        退回
                      </button>
                    </div>
                    {submitMode === 'normal' ? (
                      <label>
                        提交说明（没有必需输出时必填）
                        <textarea value={note} onChange={(event) => setNote(event.target.value)} />
                      </label>
                    ) : (
                      <>
                        <label>
                          退回目标
                          <select
                            value={returnTo}
                            onChange={(event) => setReturnTo(event.target.value)}
                          >
                            <option value="">选择祖先节点</option>
                            {targets.map((target) => (
                              <option key={target.id} value={target.id}>
                                {target.name ?? target.id}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          退回理由（必填）
                          <textarea
                            value={returnReason}
                            onChange={(event) => setReturnReason(event.target.value)}
                          />
                        </label>
                        <p className="hint">退回会重置目标及其后代，独立分支保持完成。</p>
                      </>
                    )}
                    {!targets.length && submitMode === 'return' && (
                      <p className="hint">该节点没有祖先节点，不能退回。</p>
                    )}
                    <button className="primary" onClick={submit} disabled={submitting}>
                      {submitting ? '提交中…' : submitMode === 'return' ? '提交退回' : '提交'}
                    </button>
                  </div>
                </>
              )}
              {!canAct && (
                <p className="hint">只有该节点的承担者可以开始、打开工作区或提交。</p>
              )}
              {isHumanNode && !isAssignee && (
                <p className="hint">负责人/管理员可通过文件列表只读查看节点目录。</p>
              )}
            </>
          ) : (
            <>
              <p className="muted">
                {nodeType === 'tool'
                  ? '工具节点由协调器提交并轮询外部作业。'
                  : nodeType === 'branch'
                    ? '判断节点由协调器求值并选择分支。'
                    : '智能体由协调器执行，产出会出现在文件列表。'}
              </p>
            </>
          )}
        </aside>
      </div>
      {ideUrl && (
        <div className="card ide">
          <div className="section-head">
            <strong>code-server 工作区</strong>
            <button className="ghost" onClick={closeIde}>关闭工作区</button>
          </div>
          <iframe className="workspace-ide" src={ideUrl} title="节点工作区" />
        </div>
      )}
      {returnPackage && (
        <div className="card" style={{ marginTop: 12 }}>
          <ReturnPackageView pkg={returnPackage} graph={pipelineGraph ?? undefined} />
        </div>
      )}
      <SharedDirectoryPanel account={account} projectId={projectId} />
    </section>
  );

}

/** Project shared directory: members edit text here; admins get read-only. */
function SharedDirectoryPanel({
  account,
  projectId,
}: {
  account: Account;
  projectId: string;
}) {
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [changes, setChanges] = useState<SharedChanges | null>(null);
  const [selected, setSelected] = useState('');
  const [content, setContent] = useState('');
  const [fileReady, setFileReady] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const readToken = useRef(0);

  const refresh = async (): Promise<void> => {
    try {
      const [list, changed] = await Promise.all([
        api.sharedFiles(projectId),
        api.sharedChanges(projectId),
      ]);
      setFiles(list.files);
      setChanges(changed);
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  useEffect(() => {
    refresh();
  }, [projectId]);

  const open = async (filePath: string): Promise<void> => {
    const token = readToken.current + 1;
    readToken.current = token;
    setSelected(filePath);
    setContent('');
    setFileReady(false);
    setError('');
    setMessage('');
    try {
      const file = await api.readSharedFile(projectId, filePath);
      if (readToken.current !== token) return;
      setContent(file.content);
      setFileReady(true);
    } catch (caught: any) {
      if (readToken.current !== token) return;
      setError(caught.message);
    }
  };

  const save = async (): Promise<void> => {
    if (!selected || !fileReady) return;
    try {
      await api.writeSharedFile(projectId, selected, content);
      setMessage('已保存');
      await refresh();
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  const create = (): void => {
    const filePath = newPath.trim();
    if (!filePath) return;
    setSelected(filePath);
    setContent('');
    setFileReady(true);
    setNewPath('');
    setError('');
    setMessage('');
  };

  const readOnly = account.isAdmin;

  return (
    <div className="card shared-panel">
      <div className="section-head">
        <div>
          <h3>项目共享目录</h3>
          <p className="hint">
            成员可读写；智能体节点只读；提交时平台会列出“自你打开工作区后已变化”的文件。
          </p>
        </div>
        <button className="ghost" onClick={refresh}>刷新</button>
      </div>
      {error && <div className="error">{error}</div>}
      {message && <div className="notice">{message}</div>}
      {changes?.files.length ? (
        <div className="notice">
          自你打开工作区后已变化：{changes.files.join('、')}
        </div>
      ) : null}
      {changes && !changes.hasBaseline && (
        <p className="hint">打开一次工作区后，平台会记录你的共享目录基线。</p>
      )}
      <div className="workspace">
        <aside className="file-list">
          {files.map((file) => (
            <button
              key={file.path}
              className={`file ${selected === file.path ? 'active' : ''}`}
              onClick={() => open(file.path)}
            >
              {file.path}
            </button>
          ))}
          {!files.length && <p className="muted">共享目录还没有文件。</p>}
          {!readOnly && (
            <div className="inline-form">
              <input
                placeholder="新文件路径"
                value={newPath}
                onChange={(event) => setNewPath(event.target.value)}
              />
              <button className="ghost" onClick={create}>新建</button>
            </div>
          )}
        </aside>
        <main className="editor">
          {selected ? (
            <>
              <div className="section-head">
                <strong>{selected}</strong>
                {!readOnly && (
                  <button className="primary" onClick={save} disabled={!fileReady}>保存</button>
                )}
              </div>
              <textarea
                value={content}
                onChange={(event) => setContent(event.target.value)}
                readOnly={readOnly}
                spellCheck={false}
              />
              {readOnly && <p className="hint">管理员对共享目录只读。</p>}
            </>
          ) : (
            <p className="muted">选择或新建一个共享文件开始编辑。</p>
          )}
        </main>
      </div>
    </div>
  );
}

function RoleCardsPage({ account }: { account: Account }) {
  const [cards, setCards] = useState<RoleCard[]>([]);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    name: '',
    goal: '',
    process: '',
    inputs: '',
    outputs: '',
    artifactSpecs: [] as OutputSpec[],
    agent: true,
    harness: 'pi',
    model: 'deepseek/deepseek-flash',
    prompt: '',
  });
  const [editingId, setEditingId] = useState('');

  const load = (): void => {
    api.roleCards().then(setCards).catch((caught: any) => setError(caught.message));
  };

  useEffect(() => {
    load();
  }, []);

  const blankForm = () => ({
    name: '',
    goal: '',
    process: '',
    inputs: '',
    outputs: '',
    artifactSpecs: [] as OutputSpec[],
    agent: true,
    harness: 'pi',
    model: 'deepseek/deepseek-flash',
    prompt: '',
  });

  const startEdit = (card: RoleCard): void => {
    const profile = card.version.agentProfile;
    setForm({
      name: card.name,
      goal: card.version.goal,
      process: card.version.process,
      inputs: card.version.inputs,
      outputs: card.version.outputs,
      artifactSpecs: (card.version.artifactSpecs ?? []).map((spec) => ({ ...spec })),
      agent: Boolean(profile),
      harness: typeof profile?.harness === 'string' ? profile.harness : 'pi',
      model:
        typeof profile?.model === 'string' ? profile.model : 'deepseek/deepseek-flash',
      prompt: typeof profile?.prompt === 'string' ? profile.prompt : '',
    });
    setEditingId(card.id);
    setError('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const cancelEdit = (): void => {
    setEditingId('');
    setForm(blankForm());
  };

  const updateSpec = (index: number, patch: Partial<OutputSpec>): void => {
    setForm({
      ...form,
      artifactSpecs: form.artifactSpecs.map((spec, current) =>
        current === index ? { ...spec, ...patch } : spec,
      ),
    });
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const body = {
      name: form.name,
      goal: form.goal,
      process: form.process,
      inputs: form.inputs,
      outputs: form.outputs,
      artifactSpecs: form.artifactSpecs.filter(
        (spec) => spec.name.trim() && spec.glob.trim(),
      ),
      agentProfile: form.agent
        ? { harness: form.harness, model: form.model, prompt: form.prompt }
        : null,
    };
    try {
      if (editingId) {
        await api.addRoleCardVersion(editingId, body);
      } else {
        await api.createRoleCard(body);
      }
      setEditingId('');
      setForm(blankForm());
      load();
    } catch (caught: any) {
      setError(caught.message);
    }
  };

  return (
    <section>
      <div className="section-head"><h2>角色卡</h2></div>
      {error && <div className="error">{error}</div>}
      <div className="grid">
        {cards.map((card) => (
          <div className="card" key={card.id}>
            <div className="section-head">
              <strong>{card.name}</strong>
              <div className="actions">
                <span className="badge">v{card.currentVersion}</span>
                {account.isAdmin && (
                  <button className="ghost" onClick={() => startEdit(card)}>
                    编辑
                  </button>
                )}
              </div>
            </div>
            <p>{card.version.goal}</p>
            <p className="hint">输出：{card.version.outputs || '—'}</p>
            {card.version.artifactSpecs?.length ? (
              <div className="actions">
                {card.version.artifactSpecs.map((spec, index) => (
                  <span className="badge" key={`${spec.name}-${index}`}>
                    {spec.name} · {spec.glob}
                    {spec.required ? ' · 必需' : ''}
                  </span>
                ))}
              </div>
            ) : null}
            {card.version.agentProfile && (
              <span className="badge">
                agent · {String(card.version.agentProfile.harness ?? '')}
              </span>
            )}
          </div>
        ))}
      </div>
      {account.isAdmin && (
        <form className="card form" onSubmit={submit}>
          <h3>{editingId ? '新增角色卡版本' : '新建角色卡'}</h3>
          <label>名称<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} disabled={Boolean(editingId)} required /></label>
          <label>目标<input value={form.goal} onChange={(event) => setForm({ ...form, goal: event.target.value })} /></label>
          <label>工作内容<textarea value={form.process} onChange={(event) => setForm({ ...form, process: event.target.value })} /></label>
          <label>输入<input value={form.inputs} onChange={(event) => setForm({ ...form, inputs: event.target.value })} /></label>
          <label>输出<input value={form.outputs} onChange={(event) => setForm({ ...form, outputs: event.target.value })} /></label>
          <div className="specs">
            <strong>输出声明</strong>
            <p className="hint">
              相对节点目录的 glob；* 不跨目录，** 跨目录；必需输出缺失时节点不能完成。
            </p>
            {form.artifactSpecs.map((spec, index) => (
              <div className="spec-row" key={index}>
                <input
                  placeholder="名称"
                  value={spec.name}
                  onChange={(event) => updateSpec(index, { name: event.target.value })}
                />
                <input
                  placeholder="glob，如 **/*.md"
                  value={spec.glob}
                  onChange={(event) => updateSpec(index, { glob: event.target.value })}
                />
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={spec.required}
                    onChange={(event) => updateSpec(index, { required: event.target.checked })}
                  />
                  必需
                </label>
                <button
                  type="button"
                  className="ghost"
                  onClick={() =>
                    setForm({
                      ...form,
                      artifactSpecs: form.artifactSpecs.filter((_, current) => current !== index),
                    })
                  }
                >
                  删除
                </button>
              </div>
            ))}
            <button
              type="button"
              className="ghost"
              onClick={() =>
                setForm({
                  ...form,
                  artifactSpecs: [
                    ...form.artifactSpecs,
                    { name: '', glob: '', required: true },
                  ],
                })
              }
            >
              + 添加输出声明
            </button>
          </div>
          <label className="checkbox">
            <input type="checkbox" checked={form.agent} onChange={(event) => setForm({ ...form, agent: event.target.checked })} />
            智能体角色
          </label>
          {form.agent && (
            <>
              <label>Harness<input placeholder="pi" value={form.harness} onChange={(event) => setForm({ ...form, harness: event.target.value })} /></label>
              <label>模型（provider/model）<input placeholder="deepseek/deepseek-flash" value={form.model} onChange={(event) => setForm({ ...form, model: event.target.value })} /></label>
              <label>Prompt<textarea value={form.prompt} onChange={(event) => setForm({ ...form, prompt: event.target.value })} /></label>
            </>
          )}
          <div className="actions">
            <button className="primary">{editingId ? '保存新版本' : '创建'}</button>
            {editingId && (
              <button type="button" className="ghost" onClick={cancelEdit}>
                取消编辑
              </button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
