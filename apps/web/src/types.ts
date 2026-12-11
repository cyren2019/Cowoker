export interface Account {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export interface Member {
  accountId: string;
  role: string;
  username: string;
  displayName: string;
  /** Card ids this member holds in the project; used to mark takeover holders. */
  roleCardIds?: string[];
}

export interface CredentialSummary {
  provider: string;
  configured: boolean;
  updatedAt: string;
  updatedBy: {
    id: string;
    username: string;
    displayName: string;
  };
}

export interface Project {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  owner_name?: string;
  member_count?: number;
  status: string;
  createdAt?: string;
  members?: Member[];
}

export interface OutputSpec {
  name: string;
  glob: string;
  required: boolean;
}

export interface RoleCardVersion {
  id: string;
  version: number;
  goal: string;
  process: string;
  inputs: string;
  outputs: string;
  artifactSpecs: OutputSpec[];
  agentProfile: {
    harness?: string;
    model?: string;
    prompt?: string;
    [key: string]: unknown;
  } | null;
}

export interface RoleCard {
  id: string;
  name: string;
  currentVersion: number;
  version: RoleCardVersion;
}

export type NodeType = 'agent' | 'human' | 'tool' | 'branch';

export interface GraphNode {
  id: string;
  type: NodeType;
  name?: string;
  deps?: string[];
  branches?: string[];
  position?: { x: number; y: number };
  roleCardVersionId?: string | null;
  assigneeId?: string | null;
  deadline?: string | null;
  /** Node-level override of the role card's output declaration. */
  artifactSpecs?: OutputSpec[];
  /** Branch evaluation mode; `formula` is the v1 default. */
  mode?: 'formula' | 'agent';
  /** Restricted formula over the `nodes.*` / `env.*` namespace. */
  formula?: string;
  /** Agent mode: instructions for the judging session. */
  prompt?: string;
  /** Agent mode: JSON Schema the returned judgment must satisfy. */
  resultSchema?: unknown;
  /** Agent mode: judging session deadline in seconds. */
  timeoutSeconds?: number;
  /** Agent mode: judging model in `provider/model` form. */
  model?: string;
  /** Boolean verdict → target node id (true/pass or false/fail). */
  branchMap?: { pass?: string; fail?: string };
  /** Constants readable as `env.{key}` from the formula. */
  env?: Record<string, string | number | boolean>;
  [key: string]: unknown;
}

export interface Graph {
  nodes: GraphNode[];
}

export type NodeStatus =
  | 'blocked'
  | 'ready'
  | 'running'
  | 'waiting_external'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export interface RunStateNode {
  id: string;
  /** Effective type: a takeover changes this without changing the graph. */
  type: string;
  status: NodeStatus;
  round: number;
  selected: string | null;
  /** Effective assignee after a takeover, else the graph assignee. */
  assignee?: string | null;
  /** Run-scoped takeover metadata; enables persisting the node to the draft. */
  takeover?: { fromType: string; at: string; by: string };
  attempt?: number;
  error?: string;
  retryable?: boolean;
  jobId?: string;
  result?: unknown;
}

export interface ReturnBudget {
  count: number;
  limit: number;
}

export interface PendingReturn {
  from: string;
  to: string;
  reason: string;
}

export interface RunReturn {
  round: number;
  from: string;
  to: string;
  reason: string;
}

export interface RunState {
  runId: string;
  projectId: string;
  status: string;
  round: number;
  nodes: Record<string, RunStateNode>;
  returns: RunReturn[];
  pendingReturn: PendingReturn | null;
  returnBudget?: Record<string, ReturnBudget>;
}

export interface RoundArtifact {
  path: string;
  size: number;
  sha256: string;
}

export interface RoundMemory {
  path: string;
  size: number;
  content: string;
}

/** One archived round as returned by `GET /runs/:id/rounds`. */
export interface RunRound {
  round: number;
  finishedRound: number;
  from: string;
  to: string;
  reason: string;
  nodes: Record<string, { artifacts: RoundArtifact[] }>;
  targetArtifacts: RoundArtifact[];
  memory: RoundMemory[];
  createdAt: string;
}

export interface ReturnPackage {
  round: number;
  finishedRound: number;
  from: string;
  to: string;
  reason: string;
  artifacts?: RoundArtifact[];
  targetArtifacts: RoundArtifact[];
  memory: RoundMemory[];
}

export interface NodeRoundHistory {
  round: number;
  finishedRound: number;
  from: string;
  to: string;
  reason: string;
  isTarget: boolean;
  artifacts: RoundArtifact[];
  returnPackage: ReturnPackage;
  createdAt: string;
}

/** Read-only scheduler view: FIFO positions and effective concurrency limits. */
export interface RunQueueSnapshot {
  agent: {
    global: number;
    project: number;
    activeGlobal: number;
    activeProject: number;
  };
  tool: { global: number; active: number };
  nodes: Record<
    string,
    { kind: 'agent' | 'tool'; position: number; pending: boolean }
  >;
}

export interface Run {
  id: string;
  projectId: string;
  pipelineVersionId: string;
  status: string;
  version: number;
  round: number;
  state: RunState;
  pipeline: Graph;
  createdBy: string;
  createdAt: string;
}

export interface FileEntry {
  path: string;
  size: number;
}

/** Files changed in the project shared directory since this member opened a workspace. */
export interface SharedChanges {
  hasBaseline: boolean;
  files: string[];
  capturedAt: string | null;
}
