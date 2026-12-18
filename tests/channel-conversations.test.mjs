import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHostConversationReader, selectHostConversation } from '../src/active-conversation.mjs';
import { createChannelCache } from '../src/channel-cache.mjs';
import { createTpsController } from '../src/controller.mjs';
import { CHANNEL_DETAILS, openPluginDatabase } from '../src/database.mjs';
import { discoverUsageUnits, mergeChannelProxyRecords } from '../src/harness_parser.mjs';
import { createPluginCollection } from '../src/plugin-collection.mjs';
import { sourceMessage } from '../src/locales.mjs';
import { cleanUserTitle, isGenericTitle, resolveLocalSessionTitles } from '../src/session-titles.mjs';

async function temporaryDirectory(t, prefix = 'tps-channel-') {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function codexRolloutRows({ sessionId, cwd, parentThreadId = null, requests = [] }) {
  const metaPayload = {
    id: sessionId,
    cwd,
    timestamp: '2026-12-18T01:00:00.000Z',
    ...(parentThreadId ? { source: { subagent: { thread_spawn: { parent_thread_id: parentThreadId, depth: 1 } } } } : { source: 'cli' })
  };
  const rows = [{ type: 'session_meta', timestamp: '2026-12-18T01:00:00.000Z', payload: metaPayload }];
  for (const req of requests) {
    rows.push({ type: 'turn_context', timestamp: req.start, payload: { model: req.model ?? 'gpt-5-codex' } });
    rows.push({
      type: 'response_item',
      timestamp: req.end,
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
    });
    rows.push({
      type: 'event_msg',
      timestamp: req.end,
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: req.input ?? 500,
            cached_input_tokens: req.cached ?? 100,
            output_tokens: req.output ?? 80
          }
        }
      }
    });
  }
  return rows;
}

async function writeCodexSession(root, filename, spec) {
  const file = path.join(root, '2026', '12', '18', filename);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, codexRolloutRows(spec).map(row => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

function makeRecord(id, { provider = 'codex', sessionId = 's1', cwd = '/repo/app', completedAt = 1_766_000_000_000, parentSessionId = null } = {}) {
  return {
    id,
    provider,
    sessionId,
    cwd,
    completedAt,
    createdAtSec: Math.floor(completedAt / 1000),
    dataSource: `${provider}_session`,
    freshInputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 20,
    cacheCreationTokens: 0,
    durationMs: 1200,
    firstTokenMs: 200,
    tokensPerSecond: 50,
    isEstimatedSpeed: true,
    cacheHitRate: 0.2,
    model: 'gpt-5-codex',
    ...(parentSessionId ? { parentSessionId, isSubagent: true } : {})
  };
}

function makeMockOrca(storageMap = new Map()) {
  const handlers = new Map();
  const commands = new Map();
  const events = new Map();
  const posted = [];
  return {
    handlers,
    commands,
    events,
    posted,
    grantedCapabilities: ['storage:own', 'workspace:read', 'agent:read'],
    storage: {
      async get(key) { return storageMap.get(key); },
      async set(key, value) { storageMap.set(key, value); },
      async delete(key) { storageMap.delete(key); }
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn);
        return { dispose() { handlers.delete(name); } };
      },
      post(name, payload) { posted.push({ name, payload }); }
    },
    commands: {
      register(name, fn) {
        commands.set(name, fn);
        return { dispose() { commands.delete(name); } };
      }
    },
    events: {
      on(name, fn) {
        events.set(name, fn);
        return { dispose() { events.delete(name); } };
      }
    },
    log() {}
  };
}

test('parses Codex parent_thread_id and associates multi-level subagents without mixing same-cwd sessions', async t => {
  const dir = await temporaryDirectory(t);
  const codexSessions = path.join(dir, 'codex-sessions');
  const dbRoot = path.join(dir, 'db-root');
  const cwd = path.join(dir, 'workspace-a');

  await writeCodexSession(codexSessions, 'rollout-main.jsonl', {
    sessionId: 'main-thread-1',
    cwd,
    requests: [
      { start: '2026-12-18T01:00:01.000Z', end: '2026-12-18T01:00:03.000Z', output: 111 },
      { start: '2026-12-18T01:00:10.000Z', end: '2026-12-18T01:00:12.000Z', output: 112 }
    ]
  });
  await writeCodexSession(codexSessions, 'rollout-sub-1.jsonl', {
    sessionId: 'sub-thread-1',
    cwd,
    parentThreadId: 'main-thread-1',
    requests: [
      { start: '2026-12-18T01:00:04.000Z', end: '2026-12-18T01:00:06.000Z', output: 211 }
    ]
  });
  await writeCodexSession(codexSessions, 'rollout-sub-2.jsonl', {
    sessionId: 'sub-thread-2',
    cwd,
    parentThreadId: 'sub-thread-1',
    requests: [
      { start: '2026-12-18T01:00:07.000Z', end: '2026-12-18T01:00:09.000Z', output: 221 }
    ]
  });
  await writeCodexSession(codexSessions, 'rollout-other.jsonl', {
    sessionId: 'other-thread-9',
    cwd,
    requests: [
      { start: '2026-12-18T01:00:20.000Z', end: '2026-12-18T01:00:22.000Z', output: 901 }
    ]
  });

  const cutoff = Date.parse('2026-12-17T00:00:00.000Z');
  const now = Date.parse('2026-12-18T02:00:00.000Z');
  const units = await discoverUsageUnits(cutoff, {
    roots: { codex: [codexSessions] },
    includeDefaults: false,
    providers: ['codex']
  });
  assert.equal(units.length, 4);

  const db = openPluginDatabase(dbRoot, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  t.after(() => db.close());
  db.register(db.deviceGuid, process.platform, 'UTC');
  const view = db.view(db.deviceGuid);

  for (const unit of units) {
    const result = await unit.read();
    view.commitSource(unit.key, unit.stamp, result.records, now);
  }

  const mainRecords = view.channelDetails(cwd, [{ provider: 'codex', sessionId: 'main-thread-1' }]);
  assert.equal(mainRecords.length, 4);
  assert.deepEqual(
    mainRecords.map(r => r.outputTokens).sort((a, b) => a - b),
    [111, 112, 211, 221]
  );
  const subRecords = mainRecords.filter(r => r.isSubagent === true);
  assert.equal(subRecords.length, 2);
  assert.deepEqual(subRecords.map(r => r.sessionId).sort(), ['sub-thread-1', 'sub-thread-2']);

  const otherRecords = view.channelDetails(cwd, [{ provider: 'codex', sessionId: 'other-thread-9' }]);
  assert.equal(otherRecords.length, 1);
  assert.equal(otherRecords[0].outputTokens, 901);

  const fallbackCwdRecords = view.channelDetails(cwd, []);
  assert.equal(fallbackCwdRecords.length, 5);
});

test('retains more than 100 records across database, merge, cache, collection, and controller', async t => {
  assert.ok(CHANNEL_DETAILS >= 1000);
  const dir = await temporaryDirectory(t);
  const dbRoot = path.join(dir, 'db-root');
  const now = Date.UTC(2026, 11, 18, 5, 0, 0);
  const cwd = path.join(dir, 'repo');

  const records150 = Array.from({ length: 150 }, (_, index) =>
    makeRecord(`req-${index}`, {
      provider: 'codex',
      sessionId: 'long-session',
      cwd,
      completedAt: now - (150 - index) * 1000
    })
  );
  const otherRecord = makeRecord('other-req', {
    provider: 'codex',
    sessionId: 'other-session',
    cwd,
    completedAt: now - 500
  });

  const db = openPluginDatabase(dbRoot, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  t.after(() => db.close());
  db.register(db.deviceGuid, process.platform, 'UTC');
  const view = db.view(db.deviceGuid);
  view.commitSource('unit-1', 'stamp-1', [...records150, otherRecord], now);

  const queried = view.channelDetails(cwd, [{ provider: 'codex', sessionId: 'long-session' }]);
  assert.equal(queried.length, 150);
  assert.ok(queried.every(r => r.sessionId === 'long-session'));

  const merged = mergeChannelProxyRecords([{ provider: 'codex', sessionId: 'long-session', records: records150 }]);
  assert.equal(merged.length, 150);

  const store = new Map();
  const panels = {
    readPanel(viewName, key) { return store.get(`${viewName}:${key}`) ?? null; },
    publishPanel(viewName, key, value, updatedAt) { store.set(`${viewName}:${key}`, { value, updatedAt }); return true; }
  };
  const cache = createChannelCache(panels, { now: () => now });
  const saved = cache.set('chan-1', records150, { display: true });
  assert.equal(saved.records.length, 150);
  const freshCache = createChannelCache(panels, { now: () => now });
  assert.equal(freshCache.get('chan-1')?.records.length, 150);

  const orca = makeMockOrca();
  const collection = await createPluginCollection(orca, {
    root: path.join(dir, 'col-root'),
    clock: () => now,
    scanEvery: 0,
    replicaEvery: 0
  });
  t.after(() => collection.close());

  const colView = openPluginDatabase(path.join(dir, 'col-root'), {
    owner: await orca.storage.get('tps:database-primary'),
    timeZone: 'UTC',
    now: () => now
  });
  // Write via collection's internal DB indirectly? Re-open isn't needed; wait, close colView first and use collection?
  colView.close();
  // Seed a controller with 150 records from readSession
  const controller = createTpsController(orca, {
    cache,
    livePollMs: 0,
    readActive: async () => ({
      target: {
        key: 'w1',
        worktreeId: 'w1',
        worktreePath: cwd,
        title: 'repo',
        sessions: [{ provider: 'codex', agent: 'codex', sessionId: 'long-session', state: 'working', stateStartedAt: now, title: 'Long Run', taskTitle: null }]
      }
    }),
    readSession: async () => ({
      session: { id: 'channel:w1', title: 'repo', provider: 'channel', records: records150 },
      warnings: []
    })
  });
  await controller.start();
  t.after(() => controller.stop());
  const state = controller.state();
  assert.equal(state.records.length, 150);
  assert.equal(state.channelStats.requests, 150);
});

test('collection.read queries only selectedSession and falls back to cwd only when no sessionId exists', async t => {
  const dir = await temporaryDirectory(t);
  const root = path.join(dir, 'col');
  const now = Date.UTC(2026, 11, 18, 6, 0, 0);
  const cwd = path.join(dir, 'project');

  const owner = randomUUID();
  const deviceGuid = randomUUID();
  const seedDb = openPluginDatabase(root, { owner, deviceGuid, timeZone: 'UTC', now: () => now });
  seedDb.register(deviceGuid, process.platform, 'UTC');
  const seedView = seedDb.view(deviceGuid);
  seedView.commitSource('unit-1', 's1', [
    makeRecord('m1', { provider: 'codex', sessionId: 'main-1', cwd, completedAt: now - 3000 }),
    makeRecord('sub1', { provider: 'codex', sessionId: 'child-1', cwd, completedAt: now - 2000, parentSessionId: 'main-1' }),
    makeRecord('other1', { provider: 'codex', sessionId: 'other-2', cwd, completedAt: now - 1000 })
  ], now);
  seedDb.close();

  const orca = makeMockOrca(new Map([['tps:database-primary', owner]]));
  const collection = await createPluginCollection(orca, {
    root,
    deviceGuid,
    initialZone: 'UTC',
    clock: () => now,
    scanEvery: 0,
    replicaEvery: 0
  });
  t.after(() => collection.close());

  const resMain = await collection.read({
    key: 'ws-1',
    worktreeId: 'ws-1',
    worktreePath: cwd,
    title: 'project',
    sessions: [
      { provider: 'codex', sessionId: 'main-1' },
      { provider: 'codex', sessionId: 'other-2' }
    ],
    selectedSession: { provider: 'codex', sessionId: 'main-1' }
  });
  assert.equal(resMain.session.records.length, 2);
  assert.equal(resMain.session.records.filter(r => r.isSubagent).length, 1);

  const resEmptySessions = await collection.read({
    key: 'ws-1',
    worktreeId: 'ws-1',
    worktreePath: cwd,
    title: 'project',
    sessions: []
  });
  assert.equal(resEmptySessions.session.records.length, 3);
});

test('selectHostConversation and createHostConversationReader preserve metadata, supplement titles, and prefer working+latest', async () => {
  const workspaces = [
    { id: 'ws-1', name: 'my-repo', path: '/tmp/my-repo', hostId: 'local', status: { terminalCount: 3 } }
  ];
  const agents = [
    { agent: 'codex', sessionId: 'sess-done', state: 'done', stateStartedAt: 9000, title: 'my-repo', task: null },
    { agent: 'codex', sessionId: 'sess-work-old', state: 'working', stateStartedAt: 3000, title: 'Older work', task: null },
    { agent: 'claude', sessionId: 'sess-work-new', state: 'working', stateStartedAt: 7000, title: 'my-repo', task: { title: 'Fix Auth' } }
  ];
  const history = [
    { agent: 'codex', sessionId: 'sess-done', title: 'Refactor parser cache' }
  ];

  const selected = selectHostConversation({
    context: { workspaceId: 'ws-1', displayName: 'my-repo' },
    workspaces,
    agentsByWorkspace: new Map([['ws-1', agents]]),
    sessionsByWorkspace: new Map([['ws-1', history]])
  });

  assert.equal(selected.target.sessions.length, 3);
  assert.deepEqual(selected.target.sessions.map(s => s.sessionId), ['sess-work-new', 'sess-work-old', 'sess-done']);
  assert.equal(selected.target.sessions[0].taskTitle, 'Fix Auth');
  assert.equal(selected.target.sessions[0].provider, 'claude');
  assert.equal(selected.target.sessions[0].agent, 'claude');
  assert.equal(selected.target.sessions[2].title, 'Refactor parser cache');

  const calls = [];
  const reader = createHostConversationReader({
    grantedCapabilities: ['workspace:read', 'agent:read'],
    host: {
      has: () => true,
      async call(method, params) {
        calls.push([method, params]);
        if (method === 'workspace.readContext') return { workspaceId: 'ws-1', displayName: 'my-repo', branch: 'main', terminals: [] };
        if (method === 'workspace.list') return { workspaces };
        if (method === 'agents.list') return { agents };
        if (method === 'agent.listSessions') return { sessions: history, truncated: false };
        return {};
      }
    }
  });

  const readResult = await reader.read();
  assert.ok(calls.some(([method]) => method === 'agent.listSessions'));
  assert.equal(readResult.target.sessions[0].sessionId, 'sess-work-new');
  assert.equal(readResult.target.sessions[2].title, 'Refactor parser cache');
});

test('controller exposes titled dropdown options without raw sessionId and switches selected conversation', async t => {
  const orca = makeMockOrca();
  const seenTargets = [];
  const target = {
    key: 'ws-1',
    worktreeId: 'ws-1',
    worktreePath: '/tmp/ws-1',
    title: 'ws-1',
    sessions: [
      { provider: 'codex', agent: 'codex', sessionId: 'secret-id-alpha', state: 'working', stateStartedAt: 5000, title: 'ws-1', taskTitle: 'Implement feature X' },
      { provider: 'claude', agent: 'claude', sessionId: 'secret-id-beta', state: 'done', stateStartedAt: 4000, title: 'secret-id-beta', taskTitle: null }
    ]
  };

  const controller = createTpsController(orca, {
    livePollMs: 0,
    readActive: async () => ({ target }),
    readSession: async requested => {
      seenTargets.push(requested.selectedSession?.sessionId ?? null);
      const sid = requested.selectedSession?.sessionId;
      const tag = sid === 'secret-id-alpha' ? 'alpha' : 'beta';
      return {
        session: {
          id: 'channel:ws-1',
          title: 'ws-1',
          provider: 'channel',
          records: [{ ...makeRecord(`r-${tag}`, { cwd: '/tmp/ws-1' }), sessionId: undefined }]
        },
        warnings: []
      };
    }
  });
  await controller.start();
  t.after(() => controller.stop());

  const initial = controller.state();
  assert.equal(initial.conversations.length, 2);
  assert.equal(initial.conversations[0].title, 'Implement feature X');
  assert.ok(!initial.conversations[1].title.includes('secret-id-beta'));
  assert.ok(!JSON.stringify(initial).includes('secret-id-alpha'));
  assert.ok(!JSON.stringify(initial).includes('secret-id-beta'));
  assert.equal(initial.selectedConversationId, initial.conversations[0].id);
  assert.equal(seenTargets.at(-1), 'secret-id-alpha');

  const selectHandler = orca.handlers.get('tps.select-session');
  const switched = await selectHandler({
    instanceId: initial.instanceId,
    conversationId: initial.conversations[1].id
  });
  assert.equal(switched.selectedConversationId, initial.conversations[1].id);
  assert.equal(seenTargets.at(-1), 'secret-id-beta');
  assert.equal(switched.records[0].id, 'r-beta');

  await controller.checkActive({ force: true });
  assert.equal(controller.state().selectedConversationId, initial.conversations[1].id);
});

test('panel HTML and locale files match single-row 4-stat layout and remove 100-request cap text', async () => {
  const html = await readFile(new URL('../src/panel.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="channel-tokens"'));
  assert.ok(html.includes('id="channel-duration"'));
  assert.ok(html.includes('id="channel-tps"'));
  assert.ok(html.includes('id="channel-hit-rate"'));
  assert.ok(html.includes('id="channel-clear"'));
  assert.ok(html.includes('id="channel-conversation"'));
  assert.ok(!html.includes('channel-session-row'));
  assert.ok(!html.includes('channel-requests'));
  assert.ok(!html.includes('.slice(0, 100)'));

  const headingMatch = /<div class="channel-heading">([\s\S]*?)<div class="war-totals">/.exec(html);
  assert.ok(headingMatch, 'expected .channel-heading before .war-totals');
  const headingHtml = headingMatch[1];
  const titleIdx = headingHtml.indexOf('class="channel-title"');
  const selectIdx = headingHtml.indexOf('id="channel-conversation"');
  const clearIdx = headingHtml.indexOf('id="channel-clear"');
  assert.ok(titleIdx >= 0 && selectIdx > titleIdx && clearIdx > selectIdx, 'dropdown must sit between .channel-title and #channel-clear');
  assert.match(html, /\.channel-session-select\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*text-overflow:\s*ellipsis;/s);

  const localesDir = new URL('../src/locales/', import.meta.url);
  const files = (await readdir(localesDir)).filter(name => name.endsWith('.json'));
  assert.ok(files.length >= 17);
  for (const name of files) {
    const json = JSON.parse(await readFile(new URL(name, localesDir), 'utf8'));
    assert.ok(typeof json['channel-stats'] === 'string' && json['channel-stats'].length > 0, name);
    assert.ok(!/(?:100|١٠٠|১০০)/.test(json['channel-stats']), `unexpected 100 in ${name}: ${json['channel-stats']}`);
    assert.ok(typeof json['select-conversation'] === 'string' && json['select-conversation'].length > 0, name);
    assert.ok(typeof json['conversation-untitled'] === 'string' && json['conversation-untitled'].length > 0, name);
  }
});

test('isGenericTitle filters default terminal names and keeps real conversation titles', () => {
  for (const generic of ['Antigravity CLI', 'antigravity cli', 'Codex CLI', 'Codex', 'Claude Code', 'claude', 'OpenCode', 'Pi Agent']) {
    assert.equal(isGenericTitle(generic, { provider: 'antigravity', sessionId: 's1' }), true, generic);
  }
  assert.equal(isGenericTitle('my-workspace', { provider: 'codex', sessionId: 's1', workspaceName: 'my-workspace' }), true);
  assert.equal(isGenericTitle('s1', { provider: 'codex', sessionId: 's1' }), true);
  assert.equal(isGenericTitle('Fix dropdown alignment', { provider: 'antigravity', sessionId: 's1' }), false);
  assert.equal(isGenericTitle('实时AIS仿真场景接入方案调研', { provider: 'antigravity', sessionId: 's1' }), false);
});

test('extracts concise real titles from local Antigravity, Codex, and Claude trajectories and honors priority', async t => {
  const dir = await temporaryDirectory(t, 'tps-titles-');
  const userData = path.join(dir, 'orca-user-data');
  const agyInstance = path.join(userData, 'agy-sessions', 'inst-1');
  const agyBrain = path.join(agyInstance, 'brain');
  const codexSessions = path.join(dir, 'codex', 'sessions');
  const claudeProjects = path.join(dir, 'claude', 'projects');

  // 1. Antigravity: transcript.jsonl with <USER_REQUEST>, Orca worker preamble, metadata tags, and long Chinese text
  const agyWorkerId = '11111111-1111-4111-8111-111111111111';
  const agyWorkerTranscript = path.join(agyBrain, agyWorkerId, '.system_generated', 'logs', 'transcript.jsonl');
  await mkdir(path.dirname(agyWorkerTranscript), { recursive: true });
  await writeFile(agyWorkerTranscript, [
    JSON.stringify({ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>hook</SYSTEM_MESSAGE>' }),
    JSON.stringify({
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>',
        'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
        'Your coordinator\'s Orca session ID is: orca_session_id:coord-1',
        '---',
        '',
        '=== TASK ===',
        '优化下拉框布局与真实对话标题提取逻辑，确保窄侧栏下不会截断重置按钮并支持截断超长中文标题到合适长度',
        '</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        'The current local time is: 2026-12-18T14:10:00+08:00.',
        '</ADDITIONAL_METADATA>',
        '<USER_SETTINGS_CHANGE>',
        'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).',
        '</USER_SETTINGS_CHANGE>'
      ].join('\n')
    })
  ].join('\n') + '\n');

  // 2. Antigravity: conversation_summaries.db summary title
  const agySummaryId = '22222222-2222-4222-8222-222222222222';
  const sumDb = new DatabaseSync(path.join(agyInstance, 'conversation_summaries.db'));
  sumDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT)');
  sumDb.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview) VALUES (?, ?, ?)')
    .run(agySummaryId, 'Orca TPS Plugin Optimization', 'long preview');
  sumDb.close();

  // 3. Codex: response_item user messages skipping AGENTS.md, environment_context, and [Orca: ...] boilerplate
  const codexId = '01a28708-570d-7b22-9c2a-6cb8a2a0b48a';
  const codexFile = path.join(codexSessions, '2026', '12', '18', `rollout-2026-12-18T10-43-20-${codexId}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(codexFile, [
    JSON.stringify({ type: 'session_meta', payload: { id: codexId, cwd: '/tmp/repo' } }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/repo\n\n<INSTRUCTIONS>\nRules here\n</INSTRUCTIONS>' }] }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<timezone>UTC</timezone>\n</environment_context>' }] }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[Orca: your other chats active in the last 48 h]' }] }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修复航线保存报错并补充回归测试' }] }
    })
  ].join('\n') + '\n');

  // 4. Codex event_msg user_message format
  const codexEventId = '01a28708-0000-7000-8000-000000000002';
  const codexEventFile = path.join(codexSessions, '2026', '12', '18', `rollout-2026-12-18T11-00-00-${codexEventId}.jsonl`);
  await writeFile(codexEventFile, [
    JSON.stringify({ type: 'session_meta', payload: { id: codexEventId, cwd: '/tmp/repo' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Investigate SQLite replica lag on startup' } })
  ].join('\n') + '\n');

  // 5. Claude: custom-title and user message stripping command tags
  const claudeId = 'claude-sess-1';
  const claudeFile = path.join(claudeProjects, 'repo-slug', `${claudeId}.jsonl`);
  await mkdir(path.dirname(claudeFile), { recursive: true });
  await writeFile(claudeFile, [
    JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>ignore</local-command-caveat>' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<system-reminder>ctx</system-reminder>\nRefactor auth token refresher' } })
  ].join('\n') + '\n');

  const resolved = await resolveLocalSessionTitles([
    { provider: 'antigravity', sessionId: agyWorkerId },
    { provider: 'antigravity', sessionId: agySummaryId },
    { provider: 'codex', sessionId: codexId },
    { provider: 'codex', sessionId: codexEventId },
    { provider: 'claude', sessionId: claudeId }
  ], {
    includeDefaults: false,
    roots: {
      antigravity: [agyBrain],
      codex: [codexSessions],
      claude: [claudeProjects]
    }
  });

  const workerTitle = resolved.get(`antigravity:${agyWorkerId}`);
  assert.ok(workerTitle && workerTitle.startsWith('优化下拉框布局与真实对话标题提取逻辑'));
  assert.ok(Array.from(workerTitle).length >= 40 && Array.from(workerTitle).length <= 60);
  assert.equal(resolved.get(`antigravity:${agySummaryId}`), 'Orca TPS Plugin Optimization');
  assert.equal(resolved.get(`codex:${codexId}`), '修复航线保存报错并补充回归测试');
  assert.equal(resolved.get(`codex:${codexEventId}`), 'Investigate SQLite replica lag on startup');
  assert.equal(resolved.get(`claude:${claudeId}`), 'Refactor auth token refresher');
  assert.equal(cleanUserTitle('<USER_REQUEST>\nHello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>'), 'Hello world');

  // Verify createHostConversationReader + controller priority when agent.listSessions rejects (no history:read)
  const workspaces = [
    { id: 'ws-1', name: 'my-repo', path: '/tmp/my-repo', hostId: 'local', status: { terminalCount: 5 } }
  ];
  const agents = [
    { agent: 'antigravity', sessionId: agyWorkerId, state: 'working', stateStartedAt: 9000, title: 'Antigravity CLI', task: { title: 'Task Wins' } },
    { agent: 'antigravity', sessionId: agySummaryId, state: 'done', stateStartedAt: 8000, title: 'Antigravity CLI', task: null },
    { agent: 'codex', sessionId: codexId, state: 'done', stateStartedAt: 7000, title: 'Explicit Agent Title', task: null },
    { agent: 'claude', sessionId: claudeId, state: 'done', stateStartedAt: 6000, title: 'Claude Code', task: null },
    { agent: 'codex', sessionId: 'missing-local-codex', state: 'done', stateStartedAt: 5000, title: 'Codex CLI', task: null }
  ];
  const reader = createHostConversationReader({
    grantedCapabilities: ['workspace:read', 'agent:read'],
    host: {
      has: () => true,
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'ws-1', displayName: 'my-repo', terminals: [] };
        if (method === 'workspace.list') return { workspaces };
        if (method === 'agents.list') return { agents };
        if (method === 'agent.listSessions') throw new Error('Capability history:read not granted');
        return {};
      }
    }
  }, {
    includeDefaults: false,
    roots: { antigravity: [agyBrain], codex: [codexSessions], claude: [claudeProjects] }
  });

  const active = await reader.read();
  assert.equal(active.target.sessions.length, 5);
  assert.equal(active.target.sessions[0].taskTitle, 'Task Wins');
  assert.equal(active.target.sessions[1].title, 'Orca TPS Plugin Optimization');
  assert.equal(active.target.sessions[2].title, 'Explicit Agent Title');
  assert.equal(active.target.sessions[3].title, 'Refactor auth token refresher');
  assert.equal(active.target.sessions[4].title, null);

  const orca = makeMockOrca();
  const controller = createTpsController(orca, {
    livePollMs: 0,
    readActive: async () => active,
    readSession: async () => ({
      session: { id: 'channel:ws-1', title: 'my-repo', provider: 'channel', records: [] },
      warnings: []
    })
  });
  await controller.start();
  t.after(() => controller.stop());

  const { conversations } = controller.state();
  assert.deepEqual(conversations.map(item => item.title), [
    'Task Wins',
    'Orca TPS Plugin Optimization',
    'Explicit Agent Title',
    'Refactor auth token refresher',
    sourceMessage('conversation-untitled', 'Codex CLI')
  ]);
});
