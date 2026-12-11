import type {
  Account,
  CredentialSummary,
  FileEntry,
  Graph,
  NodeRoundHistory,
  Project,
  ReturnPackage,
  RoleCard,
  Run,
  RunQueueSnapshot,
  RunRound,
  SharedChanges,
} from './types';

/** HTTP failures keep the response body so callers can read conflict details. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: any,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    credentials: 'include',
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(options.headers ?? {}),
    },
  });

  if (!response.ok) {
    let message: string | string[] = response.statusText;
    let body: any = null;
    try {
      body = await response.json();
      message = body.message ?? message;
    } catch {
      // keep status text
    }
    throw new ApiError(
      Array.isArray(message) ? message.join('，') : String(message),
      response.status,
      body,
    );
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const api = {
  me: () => request<Account>('/auth/me'),
  login: (username: string, password: string) =>
    request<Account>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: true }>('/auth/logout', { method: 'POST' }),

  projects: () => request<Project[]>('/projects'),
  project: (id: string) => request<Project>(`/projects/${id}`),
  createProject: (body: { name: string; description: string }) =>
    request<Project>('/projects', { method: 'POST', body: JSON.stringify(body) }),
  pipeline: (projectId: string) =>
    request<{ graph: Graph }>(`/projects/${projectId}/pipeline`),
  savePipeline: (projectId: string, graph: Graph) =>
    request<{ graph: Graph }>(`/projects/${projectId}/pipeline`, {
      method: 'PUT',
      body: JSON.stringify({ graph }),
    }),
  addMember: (projectId: string, username: string) =>
    request<Project>(`/projects/${projectId}/members`, {
      method: 'POST',
      body: JSON.stringify({ username }),
    }),

  credentials: (projectId: string) =>
    request<CredentialSummary[]>(`/projects/${projectId}/credentials`),
  saveCredential: (
    projectId: string,
    provider: string,
    secret: string,
    format: 'api_key' | 'auth_json',
  ) =>
    request<CredentialSummary>(`/projects/${projectId}/credentials/${provider}`, {
      method: 'PUT',
      body: JSON.stringify({ secret, format }),
    }),
  deleteCredential: (projectId: string, provider: string) =>
    request<{ ok: true }>(`/projects/${projectId}/credentials/${provider}`, {
      method: 'DELETE',
    }),

  roleCards: () => request<RoleCard[]>('/role-cards'),
  createRoleCard: (body: unknown) =>
    request<RoleCard>('/role-cards', { method: 'POST', body: JSON.stringify(body) }),
  addRoleCardVersion: (cardId: string, body: unknown) =>
    request<RoleCard>(`/role-cards/${cardId}/versions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  runs: (projectId: string) => request<any[]>(`/projects/${projectId}/runs`),
  createRun: (projectId: string) =>
    request<Run>(`/projects/${projectId}/runs`, { method: 'POST' }),
  run: (runId: string) => request<Run>(`/runs/${runId}`),
  runQueue: (runId: string) =>
    request<RunQueueSnapshot>(`/runs/${runId}/queue`),
  runEvent: (runId: string, type: 'run.pause' | 'run.resume' | 'run.cancel') =>
    request<{ state: any }>(`/runs/${runId}/events`, {
      method: 'POST',
      body: JSON.stringify({ type }),
    }),
  cancelNode: (runId: string, nodeId: string) =>
    request<{ state: any }>(`/runs/${runId}/nodes/${nodeId}/cancel`, {
      method: 'POST',
    }),
  assignNode: (runId: string, nodeId: string, assigneeId: string, reason = '') =>
    request<{ state: any }>(`/runs/${runId}/nodes/${nodeId}/assign`, {
      method: 'POST',
      body: JSON.stringify({ assigneeId, reason }),
    }),
  persistTakeover: (runId: string, nodeId: string) =>
    request<{ graph: Graph }>(`/runs/${runId}/nodes/${nodeId}/persist-takeover`, {
      method: 'POST',
    }),
  decide: (
    runId: string,
    body: {
      action: 'add-round' | 'takeover' | 'terminate';
      nodeId?: string;
      assigneeId?: string;
      reason?: string;
    },
  ) =>
    request<{ state: any }>(`/runs/${runId}/decisions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runRounds: (runId: string) => request<RunRound[]>(`/runs/${runId}/rounds`),
  nodeRounds: (runId: string, nodeId: string) =>
    request<NodeRoundHistory[]>(`/runs/${runId}/nodes/${nodeId}/rounds`),
  returnPackage: (runId: string, nodeId: string) =>
    request<ReturnPackage>(`/runs/${runId}/nodes/${nodeId}/return-package`),
  startNode: (runId: string, nodeId: string) =>
    request<{ state: any }>(`/runs/${runId}/nodes/${nodeId}/start`, { method: 'POST' }),
  submitNode: (
    runId: string,
    nodeId: string,
    note: string,
    confirmSharedChanges = false,
    returnRequest?: { to: string; reason: string },
  ) =>
    request<{ state: any }>(`/runs/${runId}/nodes/${nodeId}/submit`, {
      method: 'POST',
      body: JSON.stringify({
        note,
        confirmSharedChanges,
        ...(returnRequest ? { return: returnRequest } : {}),
      }),
    }),

  sharedFiles: (projectId: string) =>
    request<{ files: FileEntry[] }>(`/projects/${projectId}/shared/files`),
  sharedChanges: (projectId: string) =>
    request<SharedChanges>(`/projects/${projectId}/shared/changes`),
  readSharedFile: (projectId: string, filePath: string) =>
    request<{ path: string; content: string }>(
      `/projects/${projectId}/shared/file?path=${encodeURIComponent(filePath)}`,
    ),
  writeSharedFile: (projectId: string, filePath: string, content: string) =>
    request<{ ok: true }>(`/projects/${projectId}/shared/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: filePath, content }),
    }),

  files: (projectId: string, nodeId: string) =>
    request<{ files: FileEntry[] }>(`/projects/${projectId}/nodes/${nodeId}/files`),
  openWorkspace: (projectId: string, nodeId: string) =>
    request<{ url: string; container: string }>(
      `/projects/${projectId}/nodes/${nodeId}/workspace/open`,
      { method: 'POST' },
    ),
  closeWorkspace: (projectId: string, nodeId: string) =>
    request<{ ok: true }>(`/projects/${projectId}/nodes/${nodeId}/workspace`, {
      method: 'DELETE',
    }),
  pingWorkspace: (projectId: string, nodeId: string) =>
    request<{ ok: true }>(`/projects/${projectId}/nodes/${nodeId}/workspace/ping`, {
      method: 'POST',
    }),
  readFile: (projectId: string, nodeId: string, filePath: string) =>
    request<{ path: string; content: string }>(
      `/projects/${projectId}/nodes/${nodeId}/file?path=${encodeURIComponent(filePath)}`,
    ),
  writeFile: (projectId: string, nodeId: string, filePath: string, content: string) =>
    request<{ ok: true }>(`/projects/${projectId}/nodes/${nodeId}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: filePath, content }),
    }),
};
