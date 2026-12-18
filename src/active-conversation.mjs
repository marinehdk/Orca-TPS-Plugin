import { defaultRoots, isSessionHarness } from './harnesses.mjs';
import { createLocalTitleResolver, isGenericTitle } from './session-titles.mjs';
import { open } from 'node:fs/promises';
import path from 'node:path';

export { isGenericTitle };

const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REMOTE_HOST = /^(?:runtime|ssh):[^\s]+$/;
const REMOTE_IDENTITY = /^identity:wt2:(?:runtime|ssh)(?:%3A|:)/i;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 32768 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const trimmedText = value => {
  const clean = text(value)?.trim();
  return clean || null;
};
const list = value => Array.isArray(value) ? value : [];
const empty = id => ({ target: null, notice: [id] });
const providerName = value => isSessionHarness(value) ? value : null;
const AGENT_STATES = new Set(['working', 'blocked', 'waiting', 'done']);

/** The packaged Orca default, also usable without APPDATA in a plugin worker. */
export function activeProfileUserData(options = {}) {
  return options.userDataPath || defaultRoots(options).userData;
}

async function readSmallJson(file, maxBytes = 256 * 1024) {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    if (size > maxBytes) throw new Error('oversize');
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > size) throw new Error('changed');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
}

/** Used only by SSH target lookup when the user enables remote SSH sync. */
export async function readOrcaProfile(options = {}) {
  const userDataPath = activeProfileUserData(options);
  for (const suffix of ['', '.bak']) {
    try {
      const index = await readSmallJson(path.join(userDataPath, `orca-profile-index.json${suffix}`));
      if (typeof index?.activeProfileId === 'string' && PROFILE_ID.test(index.activeProfileId) &&
          list(index.profiles).some(profile => profile?.id === index.activeProfileId)) {
        const profileId = index.activeProfileId;
        return { userDataPath, profileId, stateFile: path.join(userDataPath, 'profiles', profileId, 'profile-state.db') };
      }
    } catch { /* The official resolver also accepts a valid backup index. */ }
  }
  return null;
}

function channelShortTitle(worktreePath) {
  if (!worktreePath) return null;
  const withoutDrive = worktreePath.replace(/^[A-Za-z]:/, '');
  const parts = withoutDrive.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1) return parts[0].slice(0, 200);
  if (parts.length === 2 && ['users', 'home', 'workspace'].includes(parts[0].toLowerCase())) {
    return parts[1].slice(0, 200);
  }
  return parts.slice(-2).join('/').slice(0, 200);
}

function isAbsoluteWorkspacePath(rawPath, remote, platform) {
  const value = text(rawPath);
  if (!value) return false;
  if (remote) return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
  return (platform === 'win32' ? path.win32 : path.posix).isAbsolute(value);
}

function needsSessionTitle(item, workspace, context) {
  const sessionId = text(item?.sessionId);
  if (!providerName(item?.agent) || !sessionId || sessionId.length > 512) return false;
  if (trimmedText(item?.task?.title) || trimmedText(item?.taskTitle)) return false;
  return isGenericTitle(trimmedText(item?.title), {
    provider: item.agent,
    sessionId,
    workspaceName: workspace?.name,
    displayName: context?.displayName
  });
}

function buildHistoryMap(historySessions, { workspaceName, displayName } = {}) {
  const byKey = new Map();
  for (const item of list(historySessions)) {
    const provider = providerName(item?.agent);
    const sessionId = text(item?.sessionId);
    if (!provider || !sessionId || sessionId.length > 512) continue;
    const title = trimmedText(item?.title);
    const cleanTitle = title && !isGenericTitle(title, { provider, sessionId, workspaceName, displayName })
      ? title : null;
    const key = `${provider}:${sessionId}`;
    if (!byKey.has(key) || (!byKey.get(key).title && cleanTitle)) {
      byKey.set(key, { title: cleanTitle });
    }
  }
  return byKey;
}

function pickState(current, next, currentAt, nextAt) {
  if (current === 'working' || next === 'working') return 'working';
  if (!current) return next;
  if (!next) return current;
  return (nextAt ?? -1) >= (currentAt ?? -1) ? next : current;
}

function sortHostSessions(sessions) {
  return sessions
    .map((session, index) => ({ session, index }))
    .sort((a, b) => {
      const workingA = a.session.state === 'working' ? 1 : 0;
      const workingB = b.session.state === 'working' ? 1 : 0;
      if (workingA !== workingB) return workingB - workingA;
      const timeA = Number.isFinite(a.session.stateStartedAt) ? a.session.stateStartedAt : -1;
      const timeB = Number.isFinite(b.session.stateStartedAt) ? b.session.stateStartedAt : -1;
      if (timeA !== timeB) return timeB - timeA;
      return a.index - b.index;
    })
    .map(({ session }) => session);
}

function normalizeHostAgents(agents, { workspaceName, displayName, historySessions, localTitles } = {}) {
  const history = buildHistoryMap(historySessions, { workspaceName, displayName });
  const byKey = new Map();
  for (const item of list(agents)) {
    const provider = providerName(item?.agent);
    const sessionId = text(item?.sessionId);
    if (!provider || !sessionId || sessionId.length > 512) continue;
    const key = `${provider}:${sessionId}`;
    const state = AGENT_STATES.has(item?.state) ? item.state : null;
    const stateStartedAt = typeof item?.stateStartedAt === 'number' && Number.isFinite(item.stateStartedAt) && item.stateStartedAt >= 0
      ? item.stateStartedAt : null;
    const rawTaskTitle = trimmedText(item?.task?.title) ?? trimmedText(item?.taskTitle);
    const taskTitle = rawTaskTitle && rawTaskTitle !== sessionId ? rawTaskTitle : null;
    const titleCtx = { provider, sessionId, workspaceName, displayName };
    const rawTitle = trimmedText(item?.title);
    const agentTitle = rawTitle && !isGenericTitle(rawTitle, titleCtx) ? rawTitle : null;
    const historyTitle = history.get(key)?.title ?? null;
    const rawLocalTitle = trimmedText(localTitles?.get?.(key));
    const localTitle = rawLocalTitle && !isGenericTitle(rawLocalTitle, titleCtx) ? rawLocalTitle : null;
    const fallbackTitle = historyTitle ?? localTitle ?? null;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        provider,
        agent: provider,
        sessionId,
        state,
        stateStartedAt,
        agentTitle,
        fallbackTitle,
        taskTitle
      });
    } else {
      existing.state = pickState(existing.state, state, existing.stateStartedAt, stateStartedAt);
      if (stateStartedAt !== null && (existing.stateStartedAt === null || stateStartedAt > existing.stateStartedAt)) {
        existing.stateStartedAt = stateStartedAt;
      }
      if (!existing.taskTitle && taskTitle) existing.taskTitle = taskTitle;
      if (!existing.agentTitle && agentTitle) existing.agentTitle = agentTitle;
      if (!existing.fallbackTitle && fallbackTitle) existing.fallbackTitle = fallbackTitle;
    }
  }
  return sortHostSessions([...byKey.values()].map(({ agentTitle, fallbackTitle, ...session }) => ({
    ...session,
    title: agentTitle ?? fallbackTitle ?? null
  })));
}

function buildWorkspaceTarget(workspace, sessions, { fallbackTitle, platform }) {
  const id = text(workspace?.id);
  const hostId = text(workspace?.hostId) ?? 'local';
  const remote = REMOTE_HOST.test(hostId);
  if (!id || (hostId !== 'local' && !remote)) return null;
  const worktreePath = isAbsoluteWorkspacePath(workspace?.path, remote, platform) ? workspace.path : null;
  if (!worktreePath && !sessions.length) return null;
  return {
    key: JSON.stringify([hostId, id, worktreePath ?? '']),
    worktreeId: id,
    worktreePath,
    ...(remote ? { executionHostId: hostId } : {}),
    sessions,
    title: channelShortTitle(worktreePath) || text(workspace?.name) || text(fallbackTitle) || '当前频道'
  };
}

function indexWorkspaces(rows) {
  const byId = new Map();
  for (const row of rows) {
    const id = text(row?.id);
    if (id && !byId.has(id)) byId.set(id, row);
  }
  for (const row of rows) {
    for (const alias of list(row?.lookupIds)) {
      const key = text(alias);
      if (key && !byId.has(key)) byId.set(key, row);
    }
  }
  return byId;
}

/**
 * Pure Host-API channel selection using workspace.readContext, workspace.list, and agents.list.
 */
export function selectHostConversation({
  context, workspaces, agentsByWorkspace = new Map(), sessionsByWorkspace = new Map(), localTitles = new Map()
}, {
  includeRemote = false, includeOpen = true, platform = process.platform
} = {}) {
  const rows = list(workspaces);
  const byId = indexWorkspaces(rows);

  let openTargets;
  if (includeOpen) {
    openTargets = [];
    for (const row of rows) {
      if (openTargets.length >= 64) break;
      const hostId = text(row?.hostId) ?? 'local';
      if (hostId !== 'local' && (!includeRemote || !REMOTE_HOST.test(hostId))) continue;
      const target = buildWorkspaceTarget(row, normalizeHostAgents(agentsByWorkspace.get(row.id), {
        workspaceName: row?.name,
        historySessions: sessionsByWorkspace.get(row.id),
        localTitles
      }), { platform });
      if (target) openTargets.push(target);
    }
  }

  const focusedId = text(context?.workspaceId);
  if (!focusedId) return { ...empty('notice.no-conversation'), ...(openTargets ? { openTargets } : {}) };
  const focused = byId.get(focusedId);
  if (!focused) {
    const code = !includeRemote && REMOTE_IDENTITY.test(focusedId) ? 'notice.remote-conversation' : 'notice.no-conversation';
    return { ...empty(code), ...(openTargets ? { openTargets } : {}) };
  }
  const hostId = text(focused.hostId) ?? 'local';
  const remote = REMOTE_HOST.test(hostId);
  if (hostId !== 'local' && (!remote || !includeRemote)) {
    return { ...empty('notice.remote-conversation'), ...(openTargets ? { openTargets } : {}) };
  }
  const sessions = normalizeHostAgents(agentsByWorkspace.get(focused.id) ?? agentsByWorkspace.get(focusedId), {
    workspaceName: focused.name,
    displayName: context?.displayName,
    historySessions: sessionsByWorkspace.get(focused.id) ?? sessionsByWorkspace.get(focusedId),
    localTitles
  });
  const target = buildWorkspaceTarget(focused, sessions, { fallbackTitle: context?.displayName, platform });
  if (!target) return { ...empty('notice.empty-channel-requests'), ...(openTargets ? { openTargets } : {}) };
  if (openTargets && !openTargets.some(item => item.key === target.key)) openTargets.unshift(target);
  return { target, notice: ['notice.empty-channel-requests'], ...(openTargets ? { openTargets } : {}) };
}

/**
 * Reads active and open workspaces exclusively through Orca's official Host API
 * plus optional paired remote environment listings when SSH sync is enabled.
 * Never reads Orca's private profile-state.db.
 */
export function createHostConversationReader(orca, {
  includeRemote = () => false, includeOpen = true, listRemoteWorkspaces, platform = process.platform,
  roots, includeDefaults = true, userDataPath, home, env, resolveLocalTitles
} = {}) {
  const host = orca?.host;
  const hasMethod = name => Boolean(host?.call) && (!host.has || host.has(name));
  const canReadWorkspaces = () => Boolean(orca?.grantedCapabilities?.includes('workspace:read')) &&
    hasMethod('workspace.readContext') && hasMethod('workspace.list');
  const canReadAgents = () => Boolean(orca?.grantedCapabilities?.includes('agent:read')) && hasMethod('agents.list');
  const canReadAgentSessions = () => Boolean(orca?.grantedCapabilities?.includes('agent:read')) && hasMethod('agent.listSessions');
  const localTitleLookup = resolveLocalTitles ?? createLocalTitleResolver({
    roots, includeDefaults, userDataPath, home, env, platform
  });
  let cachedContext;
  let hasCachedContext = false;

  async function listAgents(workspaceId) {
    if (!canReadAgents()) return [];
    try {
      const response = await host.call('agents.list', { workspaceId });
      return list(response?.agents);
    } catch {
      return [];
    }
  }

  async function listFocusedAgents() {
    if (!canReadAgents()) return [];
    try {
      const response = await host.call('agents.list');
      return list(response?.agents);
    } catch {
      return [];
    }
  }

  async function listSessions(workspaceId) {
    if (!canReadAgentSessions()) return [];
    try {
      const response = await host.call('agent.listSessions', { workspaceId, limit: 50 });
      return list(response?.sessions);
    } catch {
      return [];
    }
  }

  async function read() {
    if (!canReadWorkspaces()) return empty('notice.orca-read-failed');
    const allowRemote = typeof includeRemote === 'function' ? Boolean(includeRemote()) : Boolean(includeRemote);
    try {
      const [context, listed] = await Promise.all([
        hasCachedContext ? Promise.resolve(cachedContext) : host.call('workspace.readContext'),
        host.call('workspace.list', { includeStatus: true })
      ]);
      const localWorkspaces = list(listed?.workspaces);
      const localById = indexWorkspaces(localWorkspaces);
      const focusedId = text(context?.workspaceId);
      const needsRemoteWait = Boolean(focusedId && !localById.has(focusedId));
      let remoteWorkspaces = allowRemote && typeof listRemoteWorkspaces === 'function'
        ? list(await Promise.resolve().then(() => listRemoteWorkspaces({ wait: needsRemoteWait })).catch(() => []))
        : [];
      let workspaces = remoteWorkspaces.length ? [...localWorkspaces, ...remoteWorkspaces] : localWorkspaces;
      let byId = remoteWorkspaces.length ? indexWorkspaces(workspaces) : localById;
      if (needsRemoteWait && !byId.has(focusedId) && allowRemote && typeof listRemoteWorkspaces === 'function') {
        remoteWorkspaces = list(await Promise.resolve().then(() => listRemoteWorkspaces({ force: true, wait: true })).catch(() => remoteWorkspaces));
        workspaces = remoteWorkspaces.length ? [...localWorkspaces, ...remoteWorkspaces] : localWorkspaces;
        byId = remoteWorkspaces.length ? indexWorkspaces(workspaces) : localById;
      }
      const focusedRow = focusedId ? byId.get(focusedId) : null;
      const agentsByWorkspace = new Map();
      const sessionsByWorkspace = new Map();
      const localTitles = new Map();
      const queries = [];
      let focusedQuery = null;
      if (focusedRow) {
        const fetchFocused = focusedRow.paired ? listFocusedAgents() : listAgents(focusedRow.id);
        focusedQuery = fetchFocused.then(async agents => {
          agentsByWorkspace.set(focusedRow.id, agents);
          if (!focusedRow.paired && agents.some(item => needsSessionTitle(item, focusedRow, context))) {
            let historySessions = [];
            if (canReadAgentSessions()) {
              historySessions = await listSessions(focusedRow.id);
              sessionsByWorkspace.set(focusedRow.id, historySessions);
            }
            const historyMap = buildHistoryMap(historySessions, {
              workspaceName: focusedRow.name,
              displayName: context?.displayName
            });
            const missingLocal = agents.filter(item => {
              if (!needsSessionTitle(item, focusedRow, context)) return false;
              const provider = providerName(item?.agent);
              const sessionId = text(item?.sessionId);
              return !historyMap.get(`${provider}:${sessionId}`)?.title;
            });
            if (missingLocal.length) {
              const resolved = await localTitleLookup(missingLocal).catch(() => new Map());
              for (const [k, v] of resolved) localTitles.set(k, v);
            }
          }
        });
        queries.push(focusedQuery);
      }
      if (includeOpen && canReadAgents()) {
        for (const row of localWorkspaces) {
          if (queries.length >= 16) break;
          const id = text(row?.id);
          if (!id || id === focusedRow?.id || !(row?.status?.terminalCount > 0)) continue;
          const hostId = text(row?.hostId) ?? 'local';
          if (hostId !== 'local' && (!allowRemote || !REMOTE_HOST.test(hostId))) continue;
          queries.push(listAgents(id).then(agents => agentsByWorkspace.set(id, agents)));
        }
      }
      await Promise.all(queries);
      return selectHostConversation({ context, workspaces, agentsByWorkspace, sessionsByWorkspace, localTitles }, {
        includeRemote: allowRemote, includeOpen, platform
      });
    } catch {
      return empty('notice.orca-read-failed');
    }
  }

  return {
    read,
    setContext(context) {
      cachedContext = context ?? null;
      hasCachedContext = true;
    },
    clearContext() {
      cachedContext = undefined;
      hasCachedContext = false;
    }
  };
}
