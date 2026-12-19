export const ROOT_AGENT_PATH = '/root';

const TASK_NAME_SEGMENT_PATTERN = /^[a-z0-9_]+$/;
const ROOT_SEGMENT = 'root';

type AgentPathValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export type AgentPathResolveResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: string };

const validateTaskNameSegment = (segment: string): AgentPathValidationResult => {
  if (segment.length === 0)
    return { ok: false, error: 'task_name must not be empty' };
  if (segment === ROOT_SEGMENT)
    return { ok: false, error: 'task_name `root` is reserved' };
  if (segment === '.' || segment === '..')
    return { ok: false, error: `task_name \`${segment}\` is reserved` };
  if (segment.includes('/'))
    return { ok: false, error: 'task_name must not contain `/`' };
  if (!TASK_NAME_SEGMENT_PATTERN.test(segment))
    return { ok: false, error: 'task_name must use only lowercase letters, digits, and underscores' };
  return { ok: true };
};

const validateAgentPath = (path: string): AgentPathValidationResult => {
  if (path === ROOT_AGENT_PATH) return { ok: true };
  if (!path.startsWith(`${ROOT_AGENT_PATH}/`))
    return { ok: false, error: `agent path must start with \`${ROOT_AGENT_PATH}\`` };
  const rest = path.slice(ROOT_AGENT_PATH.length + 1);
  if (rest.length === 0)
    return { ok: false, error: 'agent path must not end with `/`' };
  for (const segment of rest.split('/')) {
    const check = validateTaskNameSegment(segment);
    if (!check.ok) return check;
  }
  return { ok: true };
};

export const joinAgentPath = (parentPath: string, taskName: string): AgentPathResolveResult => {
  const segCheck = validateTaskNameSegment(taskName);
  if (!segCheck.ok) return segCheck;
  return { ok: true, path: `${parentPath}/${taskName}` };
};

/**
 * Resolves a relative or canonical task-path reference against `callerPath`,
 * matching Codex `AgentPath::resolve`: absolute targets start with `/`, while
 * relative targets append under `callerPath`.
 */
export const resolveAgentTarget = (callerPath: string, target: string): AgentPathResolveResult => {
  if (target.length === 0)
    return { ok: false, error: 'target must not be empty' };
  if (target.startsWith('/')) {
    const check = validateAgentPath(target);
    return check.ok ? { ok: true, path: target } : check;
  }
  for (const segment of target.split('/')) {
    const check = validateTaskNameSegment(segment);
    if (!check.ok) return check;
  }
  return { ok: true, path: `${callerPath}/${target}` };
};

export const getAgentDepth = (agentPath: string): number => {
  if (agentPath === ROOT_AGENT_PATH) return 0;
  return agentPath.slice(ROOT_AGENT_PATH.length + 1).split('/').length;
};

export const isDescendantAgentPath = (agentPath: string, ancestorPath: string): boolean =>
  agentPath.startsWith(`${ancestorPath}/`);

export const matchesAgentPathPrefix = (agentPath: string, pathPrefix: string): boolean =>
  agentPath === pathPrefix || isDescendantAgentPath(agentPath, pathPrefix);

export const getRootSubtreeKey = (agentPath: string): string => {
  const afterRoot = agentPath.slice(ROOT_AGENT_PATH.length + 1);
  const slashIdx = afterRoot.indexOf('/');
  const topSegment = slashIdx === -1 ? afterRoot : afterRoot.slice(0, slashIdx);
  return `${ROOT_AGENT_PATH}/${topSegment}`;
};
