import path from 'node:path';

/** Root of all project/node directories inside the API process. */
export const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), 'data');

/** Tool plugin manifests, loaded once when the API starts (§10.2). */
export const PLUGINS_DIR = process.env.PLUGINS_DIR ?? path.join(DATA_DIR, 'plugins');

export function projectDirectory(projectId: string, dataDir = DATA_DIR): string {
  return path.join(dataDir, 'projects', projectId);
}

/** Node private directory (节点私有目录). */
export function nodeDirectory(
  projectId: string,
  nodeId: string,
  dataDir = DATA_DIR,
): string {
  return path.join(projectDirectory(projectId, dataDir), 'nodes', nodeId);
}

/** Project shared directory (项目共享目录), mounted read-only for harnesses. */
export function projectSharedDirectory(projectId: string, dataDir = DATA_DIR): string {
  return path.join(projectDirectory(projectId, dataDir), 'shared');
}

/** Platform metadata for a project, outside the shared directory users see. */
export function projectMetadataDirectory(projectId: string, dataDir = DATA_DIR): string {
  return path.join(projectDirectory(projectId, dataDir), '.cowoker');
}
