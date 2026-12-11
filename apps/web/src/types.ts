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
  type: string;
  status: NodeStatus;
  round: number;
  selected: string | null;
  error?: string;
}

export interface RunState {
  runId: string;
  projectId: string;
  status: string;
  round: number;
  nodes: Record<string, RunStateNode>;
  returns: unknown[];
  pendingReturn: unknown;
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
