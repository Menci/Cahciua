import { describe, expect, it } from 'vitest';

import {
  getAgentDepth,
  getRootSubtreeKey,
  isDescendantAgentPath,
  joinAgentPath,
  matchesAgentPathPrefix,
  resolveAgentTarget,
  ROOT_AGENT_PATH,
} from './agent-path';

describe('agent path validation and resolution', () => {
  it('validates task_name segments and rejects reserved or malformed names', () => {
    expect(joinAgentPath('/root/research', 'worker_1')).toEqual({ ok: true, path: '/root/research/worker_1' });
    expect(joinAgentPath(ROOT_AGENT_PATH, '')).toMatchObject({ ok: false });
    expect(joinAgentPath(ROOT_AGENT_PATH, 'root')).toMatchObject({ ok: false });
    expect(joinAgentPath(ROOT_AGENT_PATH, '.')).toMatchObject({ ok: false });
    expect(joinAgentPath(ROOT_AGENT_PATH, 'a/b')).toMatchObject({ ok: false });
    expect(joinAgentPath(ROOT_AGENT_PATH, 'BadCase')).toMatchObject({ ok: false });
  });

  it('resolves relative/canonical targets and computes depth, descendants, prefix, and root subtree accurately', () => {
    expect(resolveAgentTarget('/root/research', 'a/b')).toEqual({ ok: true, path: '/root/research/a/b' });
    expect(resolveAgentTarget('/root/research', '/root')).toEqual({ ok: true, path: '/root' });
    expect(resolveAgentTarget('/root/research', '/root/sibling/task')).toEqual({ ok: true, path: '/root/sibling/task' });
    expect(resolveAgentTarget('/root/research', '')).toMatchObject({ ok: false });
    expect(resolveAgentTarget('/root/research', '/other')).toMatchObject({ ok: false });
    expect(resolveAgentTarget('/root/research', '/root/')).toMatchObject({ ok: false });
    expect(resolveAgentTarget('/root/research', '/root/a//b')).toMatchObject({ ok: false });
    expect(resolveAgentTarget('/root/research', '../other')).toMatchObject({ ok: false });

    expect(getAgentDepth(ROOT_AGENT_PATH)).toBe(0);
    expect(getAgentDepth('/root/a/b/c')).toBe(3);

    expect(isDescendantAgentPath('/root/a/b', '/root/a')).toBe(true);
    expect(isDescendantAgentPath('/root/a', '/root/a')).toBe(false);
    expect(isDescendantAgentPath('/root/ab', '/root/a')).toBe(false);

    expect(matchesAgentPathPrefix('/root/a', '/root/a')).toBe(true);
    expect(matchesAgentPathPrefix('/root/a/b', '/root/a')).toBe(true);
    expect(matchesAgentPathPrefix('/root/ab', '/root/a')).toBe(false);

    expect(getRootSubtreeKey('/root/tree')).toBe('/root/tree');
    expect(getRootSubtreeKey('/root/tree/child/leaf')).toBe('/root/tree');
  });
});
