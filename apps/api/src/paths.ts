import path from 'node:path';

/** Root of all project/node directories inside the API process. */
export const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), 'data');

export function projectDirectory(projectId: string): string {
  return path.join(DATA_DIR, 'projects', projectId);
}

/** Node private directory (节点私有目录). */
export function nodeDirectory(projectId: string, nodeId: string): string {
  return path.join(projectDirectory(projectId), 'nodes', nodeId);
}

/** Project shared directory (项目共享目录), mounted read-only for harnesses. */
export function projectSharedDirectory(projectId: string): string {
  return path.join(projectDirectory(projectId), 'shared');
}
