import { sourceMessage, sourceNotice } from './locales.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { harnessFamily } from './harnesses.mjs';
import { isGenericTitle } from './session-titles.mjs';
import { countUsageRecord, emptyUsageCounters, usageCounterTokens, USAGE_COUNTER, isUsageTime } from './leaderboard_stats.mjs';

export const CHANNEL_RESETS_KEY = 'tps:channel-resets';
const CHANNEL_RECORD_LIMIT = 1000;
const AGENT_DISPLAY_NAMES = {
  agy: 'Antigravity CLI', antigravity: 'Antigravity CLI', claude: 'Claude Code', 'claude-desktop': 'Claude Code',
  codex: 'Codex CLI', copilot: 'GitHub Copilot CLI', dsh: 'DeepSeek Harness',
  gemini: 'Gemini CLI', grokbuild: 'Grok Build', hermes: 'Hermes Agent',
  kimi: 'Kimi Code', mcode: 'MiniMax Code', omp: 'Oh My Pi', opencode: 'OpenCode', opencode2: 'OpenCode',
  pi: 'Pi Agent', workbuddy: 'WorkBuddy'
};

function summarizeChannel(records) {
  const totals = emptyUsageCounters();
  let durationMs = 0, hitSum = 0, hitSamples = 0;
  for (const record of records) {
    countUsageRecord(totals, record);
    const { durationMs: elapsed, cacheHitRate: hit } = record;
    if (Number.isFinite(elapsed) && elapsed > 0) durationMs += elapsed;
    // A reported 0% is a measurement. A missing rate isn't.
    if (Number.isFinite(hit) && hit >= 0 && hit <= 1) {
      hitSum += hit;
      hitSamples++;
    }
  }
  const samples = totals[USAGE_COUNTER.speedSamples];
  return {
    requests: records.length,
    tokens: usageCounterTokens(totals),
    durationMs,
    averageTps: samples ? totals[USAGE_COUNTER.speedSum] / samples : 0,
    averageCacheHitRate: hitSamples ? hitSum / hitSamples : records.length ? null : 0,
    estimated: totals[USAGE_COUNTER.estimatedSpeedSamples] > 0
  };
}

const cleanText = (value, limit = 160) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, limit);
const routineWarningCodes = ['notice.recent-files-limit', 'notice.codex-large-session'];
const HIDDEN_ROUTINE_WARNINGS = new Set([...routineWarningCodes, ...routineWarningCodes.map(code => sourceMessage(code))]);
function isRoutineWarning(value) {
  if (!Array.isArray(value)) return HIDDEN_ROUTINE_WARNINGS.has(value);
  const [code, arg] = value;
  return HIDDEN_ROUTINE_WARNINGS.has(code) ||
    (code === 'notice.large-session' && arg === 'codex') ||
    (code === 'notice.scan-files-limit' && arg === 100);
}

export function formatTokensPerSecond(tps) {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return null;
  return tps >= 1 ? String(Math.round(tps)) : tps.toFixed(1);
}

export function formatSpeedDisplay(entry, locale) {
  const tps = entry?.tokensPerSecond;
  let formatted = formatTokensPerSecond(tps);
  if (!formatted) return '—';
  if (locale) formatted = Number(formatted).toLocaleString(locale, { minimumFractionDigits: tps < 1 ? 1 : 0 });
  return entry?.isEstimatedSpeed ? `≈${formatted}` : formatted;
}

export function formatHitRatePercent(rate, locale) {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) return '—';
  const percent = Math.max(0, Math.min(100, rate * 100));
  if (locale) {
    const digits = percent >= 99.95 ? 0 : 1;
    return rate.toLocaleString(locale, { style: 'percent', minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  return `${percent.toFixed(percent >= 99.95 ? 0 : 1)}%`;
}

const isChannelTarget = target => Boolean(target && (target.worktreePath !== undefined || Array.isArray(target.sessions)));
const workspaceTargetKey = target => {
  if (!target) return null;
  if (isChannelTarget(target)) return JSON.stringify(['channel', target.key ?? null, target.worktreeId ?? null, target.worktreePath ?? null]);
  return JSON.stringify([target.key, target.provider, target.sessionId, target.transcriptPath, target.dbPath]);
};
const sessionIdentity = session => session?.provider && session?.sessionId
  ? JSON.stringify([session.provider, session.sessionId]) : null;
const conversationOptionId = session => {
  const identity = sessionIdentity(session);
  return identity ? `conv:${createHash('sha256').update(identity).digest('hex').slice(0, 16)}` : null;
};
function pickPreferredSession(sessions) {
  const list = Array.isArray(sessions) ? sessions.filter(item => item?.provider && item?.sessionId) : [];
  if (!list.length) return null;
  return list
    .map((session, index) => ({ session, index }))
    .sort((a, b) => {
      const workingA = a.session.state === 'working' ? 1 : 0;
      const workingB = b.session.state === 'working' ? 1 : 0;
      if (workingA !== workingB) return workingB - workingA;
      const timeA = Number.isFinite(a.session.stateStartedAt) ? a.session.stateStartedAt : -1;
      const timeB = Number.isFinite(b.session.stateStartedAt) ? b.session.stateStartedAt : -1;
      if (timeA !== timeB) return timeB - timeA;
      return a.index - b.index;
    })[0].session;
}
function resolveSelectedSession(target, selectedByWorkspace) {
  if (!isChannelTarget(target)) return null;
  const sessions = Array.isArray(target.sessions) ? target.sessions : [];
  if (!sessions.length) return null;
  const wsKey = workspaceTargetKey(target);
  const preferredId = selectedByWorkspace?.get(wsKey);
  if (preferredId) {
    const match = sessions.find(item => sessionIdentity(item) === preferredId);
    if (match) return match;
    selectedByWorkspace.delete(wsKey);
  }
  return target.selectedSession && sessions.some(item => sessionIdentity(item) === sessionIdentity(target.selectedSession))
    ? target.selectedSession
    : pickPreferredSession(sessions);
}
const withSelectedSession = (target, selected) => isChannelTarget(target)
  ? { ...target, selectedSession: selected ?? null } : target;
const targetKey = target => {
  if (!target) return null;
  if (isChannelTarget(target)) {
    const selected = target.selectedSession !== undefined ? target.selectedSession : pickPreferredSession(target.sessions);
    const selectedId = sessionIdentity(selected);
    return JSON.stringify(['channel', target.key ?? null, target.worktreeId ?? null, target.worktreePath ?? null, selectedId]);
  }
  return workspaceTargetKey(target);
};
// Channel keys contain profile and worktree paths; expose only an opaque identity to the panel.
export const publicChannelId = target => `channel:${createHash('sha256').update(targetKey(target)).digest('hex').slice(0, 24)}`;
const sessionsSignature = target => isChannelTarget(target)
  ? JSON.stringify([
    sessionIdentity(target.selectedSession),
    (target.sessions ?? []).map(item => [item.provider, item.sessionId, item.state ?? null, item.stateStartedAt ?? null, item.title ?? null, item.taskTitle ?? null])
  ])
  : '';
const matchesTarget = (session, target) => {
  if (!session || !target) return false;
  if (isChannelTarget(target)) {
    return session.provider === 'channel' && session.id === `channel:${target.worktreeId || target.key || 'active'}`;
  }
  return session.id === `${session.provider}:${target.sessionId}` &&
    (session.provider === target.provider ||
      (harnessFamily(session.provider) === 'opencode' && harnessFamily(target.provider) === 'opencode'));
};
// Transient unidentified-page reports while an agent runs (tab busy-state, capture lag).
const TRANSIENT_PAGE_NOTICES = [
  'selector.not-terminal', 'selector.tab-unidentified', 'selector.sync-pending', 'selector.unidentified',
  'selector.waiting-for-orca', 'selector.updating', 'selector.later', 'selector.waiting'
];
const TRANSIENT_PAGE_PATTERNS = TRANSIENT_PAGE_NOTICES.map(code => sourceMessage(code));

function isTransientPage(notice) {
  return Array.isArray(notice) ? TRANSIENT_PAGE_NOTICES.includes(notice[0])
    : TRANSIENT_PAGE_PATTERNS.some(pattern => notice.includes(pattern));
}

export function createTpsController(orca, {
  readActive, readSession, now = Date.now, pollMs = 5000, focusPollMs = 250,
  livePollMs = focusPollMs, backgroundPollMs = pollMs, backgroundLimit = 2, watchWorkspace = false,
  holdActivityMs = 120_000, onOpenTargets = () => {}, onWorkspaceChanged, cache, locales
} = {}) {
  const t = locales?.t ?? sourceMessage;
  const translateNotice = locales?.notice ?? sourceNotice;
  const instanceId = randomUUID();
  let target = null, key = null, sessionsSig = '', session = null;
  let warnings = [];
  let updatedAt = null, loading = true, generation = 0;
  let emptyNotice = ['notice.detecting-channel'];
  let stopped = false, started = false;
  let contextPending = null, loadTask = null, timer = null;
  let contextDueAt = -Infinity, nextContext = false;
  let lastReadAt = -Infinity;
  let holdUntil = -Infinity, dataStamp = '';
  let channelResets, pendingClear;
  let openTargets = [];
  const projectReads = new Map(), channelReadAt = new Map(), backgroundReads = new Set(), selectedByWorkspace = new Map();
  const registrations = [];

  function conversationLabel(session) {
    const taskTitle = cleanText(session.taskTitle, 120).trim();
    if (taskTitle && taskTitle !== session.sessionId) return taskTitle;
    const raw = cleanText(session.title, 120).trim();
    if (raw && !isGenericTitle(raw, { provider: session.provider, sessionId: session.sessionId })) return raw;
    const agent = AGENT_DISPLAY_NAMES[session.provider] || AGENT_DISPLAY_NAMES[harnessFamily(session.provider)] || session.provider || '';
    const fallback = agent ? cleanText(t('conversation-untitled', agent), 120).trim() : '';
    return fallback || cleanText(t('current-conversation'), 120);
  }

  function buildConversations(currentTarget) {
    if (!isChannelTarget(currentTarget) || !Array.isArray(currentTarget.sessions) || !currentTarget.sessions.length) return [];
    const selectedId = sessionIdentity(currentTarget.selectedSession);
    const baseTitles = currentTarget.sessions.map(conversationLabel);
    const counts = new Map();
    for (const label of baseTitles) counts.set(label, (counts.get(label) ?? 0) + 1);
    const seen = new Map();
    return currentTarget.sessions.map((item, index) => {
      const base = baseTitles[index];
      const total = counts.get(base) ?? 0;
      const ord = (seen.get(base) ?? 0) + 1;
      seen.set(base, ord);
      return {
        id: conversationOptionId(item),
        title: total > 1 ? `${base} #${ord}` : base,
        provider: item.provider,
        state: item.state ?? null,
        selected: selectedId !== null && sessionIdentity(item) === selectedId
      };
    });
  }

  function state() {
    const channelId = isChannelTarget(target) ? publicChannelId(target) : null;
    const clearedAt = channelId ? channelResets?.[channelId] : undefined;
    const after = isUsageTime(clearedAt) ? clearedAt : null;
    // Apply the same boundary to cached, live and late-arriving records. The
    // underlying history remains available to personal stats and the leaderboard.
    const recent = session?.records?.slice(0, CHANNEL_RECORD_LIMIT) ?? [];
    const records = after === null ? recent : recent.filter(row => row.completedAt > after);
    const conversations = buildConversations(target);
    const selectedConversationId = conversations.find(item => item.selected)?.id ?? null;
    return {
      instanceId, generation,
      activeSession: target ? (channelId ? {
        id: channelId,
        title: cleanText(target.title || session?.title || t('current-channel')),
        provider: 'channel'
      } : {
        id: `${target.provider}:${target.sessionId}`,
        title: cleanText(target.title || session?.title || t('current-conversation')),
        provider: target.provider
      }) : null,
      conversations,
      selectedConversationId,
      records, channelStats: summarizeChannel(records),
      loading, updatedAt: after === null ? updatedAt : Math.max(updatedAt ?? 0, after),
      warnings: warnings.map(value => cleanText(translateNotice(value), 500)).filter(Boolean),
      emptyMessage: cleanText(translateNotice(emptyNotice), 300)
    };
  }

  function noteFreshRecords(records) {
    if (!records.length) return;
    const [latest] = records;
    const stamp = JSON.stringify([records.length, latest.completedAt, latest.tokensPerSecond, latest.cacheHitRate]);
    if (stamp === dataStamp) return;
    dataStamp = stamp;
    holdUntil = now() + holdActivityMs;
  }

  const publish = createControllerPublisher(orca, {
    state, t, isStopped: () => stopped, noteFreshRecords
  });

  async function readResets() {
    const saved = await orca.storage.get(CHANNEL_RESETS_KEY);
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  }

  function clearChannel(input) {
    if (stopped || !isChannelTarget(target) || input?.instanceId !== instanceId ||
        input.generation !== generation || input.channelId !== publicChannelId(target)) return state();
    // A second panel can switch channels while the first write is pending.
    if (pendingClear) return pendingClear.then(() => clearChannel(input));
    const id = input.channelId;
    const { records } = state();
    if (!records.length) return state();
    // A remote clock may be ahead. Include every completed request already shown.
    const cutoff = records.reduce((at, row) => isUsageTime(row.completedAt) ? Math.max(at, row.completedAt) : at, now());
    pendingClear = (async () => {
      const next = { ...(channelResets ?? await readResets()), [id]: cutoff };
      await orca.storage.set(CHANNEL_RESETS_KEY, next);
      channelResets = next;
      if (!stopped && isChannelTarget(target) && publicChannelId(target) === id) {
        generation++;
        loading = false;
        holdUntil = -Infinity;
        dataStamp = '';
        void publish();
      }
      return state();
    })().finally(() => { pendingClear = undefined; });
    return pendingClear;
  }

  async function selectConversation(input) {
    if (stopped || !isChannelTarget(target) || input?.instanceId !== instanceId) return state();
    const convId = typeof input?.conversationId === 'string' ? input.conversationId : '';
    const match = (target.sessions ?? []).find(item => conversationOptionId(item) === convId);
    if (!match) return state();
    const wsKey = workspaceTargetKey(target);
    const nextIdentity = sessionIdentity(match);
    if (selectedByWorkspace.get(wsKey) === nextIdentity && sessionIdentity(target.selectedSession) === nextIdentity) {
      return state();
    }
    selectedByWorkspace.set(wsKey, nextIdentity);
    const nextTarget = withSelectedSession(target, match);
    const nextKey = targetKey(nextTarget);
    const saved = cache ? await cache.get(publicChannelId(nextTarget)) : null;
    if (stopped || workspaceTargetKey(target) !== wsKey) return state();
    generation += 1;
    key = nextKey;
    sessionsSig = sessionsSignature(nextTarget);
    target = nextTarget;
    session = saved ? { provider: 'channel', records: saved.records } : null;
    warnings = [];
    updatedAt = saved?.updatedAt ?? null;
    lastReadAt = -Infinity;
    holdUntil = -Infinity;
    dataStamp = '';
    loading = !saved;
    void publish();
    return loadCurrent(true);
  }

  function rememberOpenTargets(context, current) {
    if (!Array.isArray(context?.openTargets)) return;
    openTargets = context.openTargets;
    const currentWsKey = workspaceTargetKey(current);
    const visible = current && !openTargets.some(item => workspaceTargetKey(item) === currentWsKey)
      ? [current, ...openTargets] : openTargets;
    onOpenTargets(visible);
    const keys = new Set(visible.map(workspaceTargetKey));
    for (const value of channelReadAt.keys()) if (!keys.has(value)) channelReadAt.delete(value);
  }

  async function syncActive() {
    if (contextPending) return contextPending;
    const task = (async () => {
      let context;
      try { context = await readActive(); }
      catch { context = { target: null, notice: ['notice.read-current-failed'] }; }
      if (stopped) return;
      const rawNext = context?.target ?? null;
      const next = rawNext ? withSelectedSession(rawNext, resolveSelectedSession(rawNext, selectedByWorkspace)) : null;
      const nextKey = targetKey(next), nextSessionsSig = sessionsSignature(next);
      const notice = context?.notice ?? (context?.message || [next
        ? (isChannelTarget(next) ? 'notice.empty-channel-requests' : 'notice.empty-conversation-requests')
        : 'notice.empty-page-conversation']);
      const withinHold = Boolean(session?.records?.length) && now() < holdUntil;
      // Keep refreshing the previous conversation while the host catches up.
      if (!next && withinHold && isTransientPage(notice)) {
        rememberOpenTargets(context, target);
        const retained = ['notice.keep-recent-stats', notice];
        if (JSON.stringify(retained) !== JSON.stringify(emptyNotice)) {
          emptyNotice = retained;
          void publish();
        }
        return;
      }
      const changed = nextKey !== key;
      const sessionsChanged = Boolean(next && !changed && nextSessionsSig !== sessionsSig);
      const messageChanged = JSON.stringify(notice) !== JSON.stringify(emptyNotice);
      let loadingCleared = false;
      if (changed) {
        const saved = cache && isChannelTarget(next) ? await cache.get(publicChannelId(next)) : null;
        if (stopped) return;
        generation += 1;
        key = nextKey;
        sessionsSig = nextSessionsSig;
        session = saved ? { provider: 'channel', records: saved.records } : null;
        warnings = [];
        updatedAt = saved?.updatedAt ?? null;
        lastReadAt = -Infinity;
        holdUntil = -Infinity;
        dataStamp = '';
        loading = Boolean(next && !saved);
      } else {
        if (!next && loading) {
          loading = false;
          loadingCleared = true;
        }
        if (sessionsChanged) {
          sessionsSig = nextSessionsSig;
          lastReadAt = -Infinity;
        }
      }
      target = next;
      emptyNotice = notice;
      rememberOpenTargets(context, next);
      if (changed || sessionsChanged || messageChanged || loadingCleared) void publish();
    })();
    contextPending = task;
    try { await task; }
    finally { if (contextPending === task) contextPending = null; }
  }

  function readProject(requestedTarget) {
    if (!cache || !isChannelTarget(requestedTarget)) return readSession(requestedTarget);
    const channel = targetKey(requestedTarget);
    if (projectReads.has(channel)) return projectReads.get(channel);
    channelReadAt.set(workspaceTargetKey(requestedTarget), now());
    const id = publicChannelId(requestedTarget);
    const pending = (async () => {
      await cache.get(id);
      if (stopped) return { session: null, warnings: [] };
      const result = await readSession(requestedTarget);
      if (stopped || !matchesTarget(result.session, requestedTarget)) return result;
      const saved = cache.set(id, result.session.records, { display: channel === key && !result.warnings?.length });
      return { ...result, cachedAt: saved.updatedAt, session: { ...result.session, records: saved.records } };
    })().finally(() => projectReads.delete(channel));
    projectReads.set(channel, pending);
    return pending;
  }

  function refreshOpenChannels() {
    if (!cache || stopped || backgroundReads.size >= backgroundLimit || !openTargets.length) return;
    let candidate = null, oldest = Infinity;
    const threshold = now() - backgroundPollMs;
    const activeWsKey = workspaceTargetKey(target);
    for (const open of openTargets) {
      const wsKey = workspaceTargetKey(open), last = channelReadAt.get(wsKey) ?? -Infinity;
      const prepared = withSelectedSession(open, pickPreferredSession(open.sessions));
      const channel = targetKey(prepared);
      if (wsKey !== activeWsKey && !projectReads.has(channel) && last <= threshold && last < oldest) {
        candidate = prepared;
        oldest = last;
      }
    }
    if (!candidate) return;
    const pending = readProject(candidate)
      .catch(() => {})
      .finally(() => backgroundReads.delete(pending));
    backgroundReads.add(pending);
  }

  async function loadCurrent(force) {
    if (stopped || !target) return state();
    if (loadTask?.generation === generation) return loadTask.promise;
    if (!force && now() - lastReadAt < pollMs) return state();
    const requestedGeneration = generation, requestedTarget = structuredClone(target);
    lastReadAt = now();
    loading = !session || (force && !cache);
    const task = { generation: requestedGeneration, promise: null };
    task.promise = (async () => {
      void publish();
      if (stopped || requestedGeneration !== generation) return state();
      try {
        const result = await readProject(requestedTarget);
        if (stopped || requestedGeneration !== generation) return state();
        const loaded = matchesTarget(result.session, requestedTarget) ? result.session : null;
        if (loaded) {
          session = loaded;
          warnings = (result.warnings ?? []).filter(value => !isRoutineWarning(value)).slice(0, 20);
          updatedAt = result.cachedAt ?? now();
        } else {
          // Miss (file truncated, parse hiccup, capture lag): keep the previous records
          // instead of wiping the panel; surface the reason as a warning.
          const missWarning = result.warnings?.[0];
          warnings = missWarning ? [missWarning] : warnings;
          if (!cache && !requestedTarget.executionHostId) updatedAt = now();
        }
      } catch {
        if (stopped || requestedGeneration !== generation) return state();
        // Read failure: retain the last good records so a transient I/O error
        // does not blank the panel; only the warning changes.
        warnings = [['notice.keep-last-request-data']];
        if (!cache && !requestedTarget.executionHostId) updatedAt = now();
      }
      loading = false;
      void publish();
      return state();
    })().finally(() => { if (loadTask === task) loadTask = null; });
    loadTask = task;
    return task.promise;
  }

  async function checkActive({ force = false } = {}) {
    if (stopped) return state();
    await syncActive();
    return checkLive(force);
  }

  function checkLive(force) {
    const result = loadCurrent(force);
    refreshOpenChannels();
    return result;
  }
  const refresh = () => checkActive({ force: true });

  async function poll() {
    if (stopped || contextPending) return;
    if (now() >= contextDueAt || nextContext) {
      nextContext = false;
      contextDueAt = now() + focusPollMs;
      await checkActive();
    } else await checkLive(false);
  }

  async function start({ background = false } = {}) {
    if (started) return;
    started = true;
    if (orca.storage?.get) {
      // Restore before the first cached snapshot can be displayed.
      try { channelResets = await readResets(); }
      catch { /* Retry before writing so a failed read cannot erase other channels. */ }
      if (stopped) return;
    }
    registrations.push(
      orca.panels.handle('tps.state', state),
      orca.panels.handle('tps.select-session', selectConversation),
      orca.panels.handle('tps.clear-channel', clearChannel),
      orca.panels.handle('tps.refresh', refresh),
      orca.commands.register('tps.refresh', refresh)
    );
    const firstRefresh = refresh();
    if (watchWorkspace && orca.events?.on) {
      const triggerContext = () => {
        nextContext = true;
        void poll().catch(() => orca.log(t('notice.background-refresh-failed')));
      };
      registrations.push(orca.events.on('workspace.changed', payload => {
        onWorkspaceChanged?.(payload?.context);
        triggerContext();
      }));
      for (const event of ['workspace.created', 'workspace.removed', 'agent.status.changed']) {
        try { registrations.push(orca.events.on(event, triggerContext)); } catch {}
      }
    }
    if (livePollMs > 0) {
      contextDueAt = now() + focusPollMs;
      timer = setInterval(() => { void poll().catch(() => orca.log(t('notice.background-refresh-failed'))); }, livePollMs);
      timer.unref?.();
    }
    if (!background) await firstRefresh;
    else void firstRefresh.catch(() => orca.log(t('notice.first-refresh-failed')));
  }

  function stop() {
    stopped = true;
    clearInterval(timer);
    for (const entry of registrations) entry.dispose();
    return pendingClear;
  }
  return { start, stop, refresh, checkActive, state, refreshLocale: () => publish(true) };
}

function createControllerPublisher(orca, { state, t, isStopped, noteFreshRecords }) {
  let lastSnapshot;
  return function publish(force = false) {
    if (isStopped()) return Promise.resolve();
    const snapshot = state(), signature = JSON.stringify(snapshot);
    if (!force && signature === lastSnapshot) return Promise.resolve();
    lastSnapshot = signature;
    try { orca.panels.post('tps.changed', snapshot); }
    catch { orca.log(t('notice.panel-push-failed')); }
    noteFreshRecords(snapshot.records);
    return Promise.resolve();
  };
}
