import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createChannelCache } from '../src/channel-cache.mjs';
import { createTpsController, formatSpeedDisplay } from '../src/controller.mjs';
import { openPluginDatabase } from '../src/database.mjs';
import { computeSpeedMetrics, makeRecord, parseJsonl } from '../src/harness_parser.mjs';

const iso = ms => new Date(ms).toISOString();

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-speed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function makeMockOrca() {
  const handlers = new Map();
  return {
    storage: {
      async get() {},
      async set() {}
    },
    panels: {
      handle(name, handler) {
        handlers.set(name, handler);
        return { dispose() { handlers.delete(name); } };
      },
      post() {}
    },
    commands: {
      register() {
        return { dispose() {} };
      }
    },
    events: {
      on() {
        return { dispose() {} };
      }
    },
    log() {}
  };
}

function codexSpeedRows() {
  const base = Date.UTC(2026, 11, 21, 3, 28, 0);
  const tokenCount = (at, last, total) => ({
    type: 'event_msg',
    timestamp: iso(base + at),
    payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } }
  });
  return [
    { type: 'session_meta', timestamp: iso(base), payload: { id: 'codex-speed-session', cwd: '/tmp/project' } },
    { type: 'turn_context', timestamp: iso(base + 10_000), payload: { model: 'gpt-6.2-sol' } },
    { type: 'response_item', timestamp: iso(base + 10_961), payload: { type: 'message', role: 'user' } },
    {
      type: 'event_msg',
      timestamp: iso(base + 12_472),
      payload: { type: 'item_completed', started_at_ms: base + 12_229, item: { type: 'Reasoning' } }
    },
    { type: 'response_item', timestamp: iso(base + 13_181), payload: { type: 'custom_tool_call' } },
    {
      type: 'token_usage_record',
      timestamp: iso(base + 13_223),
      payload: { usage: { input_tokens: 191575, cached_input_tokens: 190639, output_tokens: 54, total_tokens: 191629 } }
    },
    { type: 'response_item', timestamp: iso(base + 18_198), payload: { type: 'custom_tool_call_output' } },
    tokenCount(
      18_203,
      { input_tokens: 191575, cached_input_tokens: 190639, output_tokens: 54, total_tokens: 191629 },
      { input_tokens: 9465692, cached_input_tokens: 9268457, output_tokens: 19711, total_tokens: 9485403 }
    ),
    { type: 'response_item', timestamp: iso(base + 20_682), payload: { type: 'custom_tool_call' } },
    {
      type: 'token_usage_record',
      timestamp: iso(base + 20_742),
      payload: { usage: { input_tokens: 195026, cached_input_tokens: 193416, output_tokens: 45, total_tokens: 195071 } }
    },
    { type: 'response_item', timestamp: iso(base + 20_790), payload: { type: 'custom_tool_call_output' } },
    tokenCount(
      20_795,
      { input_tokens: 195026, cached_input_tokens: 193416, output_tokens: 45, total_tokens: 195071 },
      { input_tokens: 9854137, cached_input_tokens: 9653429, output_tokens: 19809, total_tokens: 9873946 }
    ),
    { type: 'response_item', timestamp: iso(base + 22_900), payload: { type: 'custom_tool_call' } },
    {
      type: 'token_usage_record',
      timestamp: iso(base + 23_100),
      payload: { usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 0, total_tokens: 10 } }
    },
    { type: 'response_item', timestamp: iso(base + 23_200), payload: { type: 'custom_tool_call_output' } },
    tokenCount(
      23_205,
      { input_tokens: 10, cached_input_tokens: 0, output_tokens: 0, total_tokens: 10 },
      { input_tokens: 9854147, cached_input_tokens: 9653429, output_tokens: 19809, total_tokens: 9873956 }
    ),
    {
      type: 'event_msg',
      timestamp: iso(base + 25_000),
      payload: { type: 'task_complete', duration_ms: 118551, time_to_first_token_ms: 3491 }
    }
  ];
}

test('computeSpeedMetrics estimates session logs over request duration and keeps proxy exact post-TTFT', () => {
  const codexEstimated = computeSpeedMetrics({
    outputTokens: 45, durationMs: 2539, firstTokenMs: 1800, dataSource: 'codex_session'
  });
  assert.equal(codexEstimated.tokensPerSecond, 45 / 2.539);
  assert.equal(codexEstimated.isEstimatedSpeed, true);
  assert.equal(codexEstimated.generationMs, null);

  const codexWithoutFirstToken = computeSpeedMetrics({
    outputTokens: 45, durationMs: 2539, firstTokenMs: null, dataSource: 'codex_session'
  });
  assert.equal(codexWithoutFirstToken.tokensPerSecond, 45 / 2.539);
  assert.equal(codexWithoutFirstToken.isEstimatedSpeed, true);

  const antigravityEstimated = computeSpeedMetrics({
    outputTokens: 298, durationMs: 5583, firstTokenMs: 5072,
    dataSource: 'antigravity_session', exactTiming: true
  });
  assert.equal(antigravityEstimated.tokensPerSecond, 298 / 5.583);
  assert.equal(antigravityEstimated.generationMs, null);
  assert.equal(antigravityEstimated.isEstimatedSpeed, true);

  const shortTail = computeSpeedMetrics({
    outputTokens: 89, durationMs: 4364, firstTokenMs: 4309,
    dataSource: 'antigravity_session'
  });
  assert.equal(shortTail.tokensPerSecond, 89 / 4.364);
  assert.ok(shortTail.tokensPerSecond < 100, '89 tokens over a 55ms tail must not become 1000+ TPS');
  assert.equal(shortTail.isEstimatedSpeed, true);
  assert.equal(shortTail.generationMs, null);

  const smallEstimated = computeSpeedMetrics({
    outputTokens: 12, durationMs: 500, firstTokenMs: 300,
    dataSource: 'antigravity_session'
  });
  assert.equal(smallEstimated.tokensPerSecond, 24);
  assert.equal(smallEstimated.generationMs, null);

  const nativeFirstTokenSession = computeSpeedMetrics({
    outputTokens: 50, durationMs: 1000, firstTokenMs: 300, dataSource: 'kimi_session'
  });
  assert.equal(nativeFirstTokenSession.tokensPerSecond, 50);
  assert.equal(nativeFirstTokenSession.isEstimatedSpeed, true);

  const proxyExact = computeSpeedMetrics({
    outputTokens: 298, durationMs: 5583, firstTokenMs: 5072, dataSource: 'proxy'
  });
  assert.equal(proxyExact.tokensPerSecond, 298 / 0.511);
  assert.equal(proxyExact.generationMs, 511);
  assert.equal(proxyExact.isEstimatedSpeed, false);

  const proxyShortTail = computeSpeedMetrics({
    outputTokens: 89, durationMs: 4364, firstTokenMs: 4309, dataSource: 'proxy'
  });
  assert.equal(proxyShortTail.tokensPerSecond, null);
  assert.equal(proxyShortTail.generationMs, 55);
  assert.equal(proxyShortTail.isEstimatedSpeed, false);

  const proxyShortGeneration = computeSpeedMetrics({
    outputTokens: 200, durationMs: 1050, firstTokenMs: 1000, dataSource: 'proxy'
  });
  assert.equal(proxyShortGeneration.tokensPerSecond, null);
  assert.equal(proxyShortGeneration.generationMs, 50);

  const proxyBurst = computeSpeedMetrics({
    outputTokens: 5000, durationMs: 1100, firstTokenMs: 1000, dataSource: 'proxy'
  });
  assert.equal(proxyBurst.tokensPerSecond, null);
  assert.equal(proxyBurst.generationMs, 100);

  const proxyAtGuardBoundary = computeSpeedMetrics({
    outputTokens: 1000, durationMs: 1100, firstTokenMs: 1000, dataSource: 'proxy'
  });
  assert.equal(proxyAtGuardBoundary.tokensPerSecond, 10_000);
  assert.equal(proxyAtGuardBoundary.isEstimatedSpeed, false);

  assert.deepEqual(computeSpeedMetrics({
    outputTokens: 0, durationMs: 2539, dataSource: 'codex_session'
  }), { tokensPerSecond: null, isEstimatedSpeed: false, generationMs: null });
  assert.deepEqual(computeSpeedMetrics({
    outputTokens: 45, durationMs: null, dataSource: 'codex_session'
  }), { tokensPerSecond: null, isEstimatedSpeed: false, generationMs: null });
  assert.deepEqual(computeSpeedMetrics({
    outputTokens: 45, durationMs: 2539, firstTokenMs: null, dataSource: 'proxy'
  }), { tokensPerSecond: null, isEstimatedSpeed: false, generationMs: null });
});

test('makeRecord keeps non-proxy session logs on the estimated duration formula', () => {
  const record = makeRecord('kimi', {
    id: 'kimi:test', sessionId: 's1', cwd: '/repo', completedAt: Date.UTC(2026, 11, 21, 3, 17, 22),
    model: 'kimi-test', input: 100, output: 89, cacheRead: 0, cacheWrite: 0,
    duration: 4364, firstToken: 4309
  });
  assert.equal(record.dataSource, 'kimi_session');
  assert.equal(record.durationMs, 4364);
  assert.equal(record.firstTokenMs, 4309);
  assert.equal(record.tokensPerSecond, 89 / 4.364);
  assert.equal(record.isEstimatedSpeed, true);
});

test('Codex real row shapes keep estimated speeds for short output and partial first-token timing', () => {
  const text = codexSpeedRows().map(row => JSON.stringify(row)).join('\n') + '\n';
  const { sessionId, records } = parseJsonl(text, 'codex', '', { limit: Infinity });
  assert.equal(sessionId, 'codex-speed-session');
  assert.equal(records.length, 3);
  const byOutput = new Map(records.map(record => [record.outputTokens, record]));

  const withFirstToken = byOutput.get(54);
  assert.equal(withFirstToken.model, 'gpt-6.2-sol');
  assert.equal(withFirstToken.durationMs, 2262);
  assert.equal(withFirstToken.firstTokenMs, 1268);
  assert.equal(withFirstToken.generationMs, null);
  assert.equal(withFirstToken.tokensPerSecond, 54 / 2.262);
  assert.equal(withFirstToken.isEstimatedSpeed, true);

  const partialTiming = byOutput.get(45);
  assert.equal(partialTiming.durationMs, 2539);
  assert.equal(partialTiming.firstTokenMs, null);
  assert.equal(partialTiming.tokensPerSecond, 45 / 2.539);
  assert.equal(partialTiming.isEstimatedSpeed, true);

  const noOutput = byOutput.get(0);
  assert.equal(noOutput.durationMs, 2305);
  assert.equal(noOutput.firstTokenMs, null);
  assert.equal(noOutput.tokensPerSecond, null);
  assert.equal(noOutput.isEstimatedSpeed, false);
});

test('channel average uses the same valid per-request speed samples displayed on cards', async t => {
  const now = Date.UTC(2026, 11, 21, 4, 0, 0);
  const samples = [
    { provider: 'antigravity', dataSource: 'antigravity_session', outputTokens: 298, durationMs: 5583,
      firstTokenMs: 5072, generationMs: null, tokensPerSecond: 298 / 5.583, isEstimatedSpeed: true },
    { provider: 'antigravity', dataSource: 'antigravity_session', outputTokens: 173, durationMs: 5516,
      firstTokenMs: 4779, generationMs: null, tokensPerSecond: 173 / 5.516, isEstimatedSpeed: true },
    { provider: 'antigravity', dataSource: 'antigravity_session', outputTokens: 89, durationMs: 4364,
      firstTokenMs: 4309, generationMs: null, tokensPerSecond: 89 / 4.364, isEstimatedSpeed: true },
    { provider: 'codex', dataSource: 'codex_session', outputTokens: 45, durationMs: 2539,
      firstTokenMs: null, generationMs: null, tokensPerSecond: 45 / 2.539, isEstimatedSpeed: true },
    { provider: 'codex', dataSource: 'codex_session', outputTokens: 0, durationMs: null,
      firstTokenMs: null, generationMs: null, tokensPerSecond: null, isEstimatedSpeed: false }
  ];
  const records = samples.map((sample, index) => ({
    id: `request-${index}`,
    sessionId: 'session-1',
    cwd: '/repo',
    completedAt: now - index * 1000,
    freshInputTokens: 100,
    cacheReadTokens: 200,
    cacheCreationTokens: 0,
    cacheHitRate: 0.5,
    model: 'model-1',
    ...sample
  }));
  const controller = createTpsController(makeMockOrca(), {
    livePollMs: 0,
    readActive: async () => ({
      target: {
        key: 'workspace-1',
        worktreeId: 'workspace-1',
        worktreePath: '/repo',
        title: 'repo',
        sessions: [{ provider: 'codex', sessionId: 'session-1', title: 'repo' }]
      }
    }),
    readSession: async () => ({
      session: { id: 'channel:workspace-1', title: 'repo', provider: 'channel', records },
      warnings: []
    })
  });
  await controller.start();
  t.after(() => controller.stop());

  const state = controller.state();
  const displayed = state.records.map(record => record.tokensPerSecond).filter(speed => Number.isFinite(speed) && speed > 0);
  const expected = displayed.reduce((sum, speed) => sum + speed, 0) / displayed.length;
  const arithmeticMean = (298 / 5.583 + 173 / 5.516 + 89 / 4.364 + 45 / 2.539) / 4;
  assert.equal(displayed.length, 4);
  assert.equal(expected, arithmeticMean);
  assert.equal(state.channelStats.requests, records.length);
  assert.equal(state.channelStats.averageTps, expected);
  assert.equal(state.channelStats.estimated, true);
  assert.equal(formatSpeedDisplay(state.records.find(record => record.provider === 'antigravity' && record.outputTokens === 298)),
    '≈53');
  assert.equal(formatSpeedDisplay(state.records.find(record => record.provider === 'antigravity' && record.outputTokens === 89)),
    '≈20');
  assert.equal(formatSpeedDisplay(state.records.find(record => record.provider === 'codex' && record.tokensPerSecond > 0)), '≈18');
  assert.equal(formatSpeedDisplay(state.records.find(record => record.tokensPerSecond === null)), '—');
});

test('database and panel cache retain exact, estimated, and N/A speed boundaries', async t => {
  const directory = await temporaryDirectory(t);
  const owner = randomUUID(), deviceGuid = randomUUID();
  const now = Date.UTC(2026, 11, 21, 4, 0, 0);
  const database = openPluginDatabase(directory, { owner, deviceGuid, timeZone: 'UTC', now: () => now });
  t.after(() => database.close());
  database.register(deviceGuid, process.platform, 'UTC');

  const base = {
    cwd: '/repo',
    freshInputTokens: 100,
    cacheReadTokens: 200,
    cacheCreationTokens: 0,
    cacheHitRate: 0.9
  };
  const records = [
    {
      ...base,
      id: 'antigravity_session:99',
      provider: 'antigravity',
      sessionId: 'agy-session',
      completedAt: now - 1000,
      createdAtSec: Math.floor((now - 1000) / 1000),
      dataSource: 'antigravity_session',
      outputTokens: 298,
      durationMs: 5583,
      firstTokenMs: 5072,
      generationMs: null,
      tokensPerSecond: 298 / 5.583,
      isEstimatedSpeed: true,
      model: 'gemini-hydrogen-high'
    },
    {
      ...base,
      id: 'codex_session:1',
      provider: 'codex',
      sessionId: 'codex-session',
      completedAt: now - 2000,
      createdAtSec: Math.floor((now - 2000) / 1000),
      dataSource: 'codex_session',
      outputTokens: 45,
      durationMs: 2539,
      firstTokenMs: null,
      generationMs: null,
      tokensPerSecond: 45 / 2.539,
      isEstimatedSpeed: true,
      model: 'gpt-6.2-sol'
    },
    {
      ...base,
      id: 'codex_session:2',
      provider: 'codex',
      sessionId: 'codex-session',
      completedAt: now - 3000,
      createdAtSec: Math.floor((now - 3000) / 1000),
      dataSource: 'codex_session',
      outputTokens: 0,
      durationMs: null,
      firstTokenMs: null,
      generationMs: null,
      tokensPerSecond: null,
      isEstimatedSpeed: false,
      model: 'gpt-6.2-sol'
    }
  ];
  const view = database.view(deviceGuid);
  view.commitSource('speed-source', 'speed-stamp', records, now);
  const stored = view.channelDetails('/repo', [
    { provider: 'antigravity', sessionId: 'agy-session' },
    { provider: 'codex', sessionId: 'codex-session' }
  ]);
  assert.equal(stored.length, 3);
  const storedEstimated = stored.find(record => record.provider === 'antigravity');
  assert.equal(storedEstimated.tokensPerSecond, 298 / 5.583);
  assert.equal(storedEstimated.generationMs, null);
  assert.equal(storedEstimated.isEstimatedSpeed, true);
  assert.equal(stored.find(record => record.id === 'codex_session:1').isEstimatedSpeed, true);
  assert.equal(stored.find(record => record.id === 'codex_session:2').tokensPerSecond, null);

  const panelStore = new Map();
  const panels = {
    readPanel(viewName, key) {
      return panelStore.get(`${viewName}:${key}`)?.value ?? null;
    },
    publishPanel(viewName, key, value, updatedAt) {
      panelStore.set(`${viewName}:${key}`, { value, updatedAt });
      return true;
    }
  };
  const cache = createChannelCache(panels, { now: () => now });
  const cached = cache.set('channel-1', stored, { display: true }).records;
  const cachedEstimated = cached.find(record => record.provider === 'antigravity');
  assert.equal(cachedEstimated.dataSource, 'session_log');
  assert.equal(cachedEstimated.tokensPerSecond, 298 / 5.583);
  assert.equal(cachedEstimated.generationMs, undefined);
  assert.equal(cachedEstimated.isEstimatedSpeed, true);
  assert.equal(cached.find(record => record.provider === 'codex' && record.tokensPerSecond > 0).isEstimatedSpeed, true);
  assert.equal(formatSpeedDisplay(cached.find(record => record.provider === 'codex' && record.tokensPerSecond === undefined)), '—');
});

test('database merge refreshes legacy exact session speeds while keeping proxy exact speeds preferred', async t => {
  const directory = await temporaryDirectory(t);
  const owner = randomUUID(), deviceGuid = randomUUID(), remoteGuid = randomUUID();
  const now = Date.UTC(2026, 11, 21, 4, 0, 0);
  const database = openPluginDatabase(directory, { owner, deviceGuid, timeZone: 'UTC', now: () => now });
  t.after(() => database.close());
  database.register(deviceGuid, process.platform, 'UTC');
  database.register(remoteGuid, process.platform, 'UTC');

  const base = {
    provider: 'antigravity',
    sessionId: 'agy-session',
    cwd: '/repo',
    freshInputTokens: 100,
    cacheReadTokens: 200,
    cacheCreationTokens: 0,
    cacheHitRate: 0.9,
    outputTokens: 298,
    durationMs: 5583,
    firstTokenMs: 5072,
    model: 'gemini-hydrogen-high'
  };
  const legacyExact = {
    ...base,
    id: 'antigravity_session:99',
    completedAt: now - 1000,
    createdAtSec: Math.floor((now - 1000) / 1000),
    dataSource: 'antigravity_session',
    generationMs: 511,
    tokensPerSecond: 298 / 0.511,
    isEstimatedSpeed: false
  };
  const estimated = {
    ...legacyExact,
    generationMs: null,
    tokensPerSecond: 298 / 5.583,
    isEstimatedSpeed: true
  };
  const remoteView = database.view(remoteGuid);
  remoteView.commitSource('legacy-source', 'stamp-old', [legacyExact], now);
  const prefix = remoteGuid + '\x1f';
  const rawId = prefix + JSON.stringify(['antigravity', 'agy-session', legacyExact.id]);
  const metadata = { platform: process.platform, timeZone: 'UTC', publishedAt: now };
  const row = record => [rawId, '2026-12-21', record.completedAt, JSON.stringify(record)];

  assert.equal(database.mergeDeviceDetails(remoteGuid, [row(estimated)], metadata, database.generation).applied, 1);
  let stored = remoteView.channelDetails('/repo', [{ provider: 'antigravity', sessionId: 'agy-session' }])
    .find(record => record.id === legacyExact.id);
  assert.equal(stored.tokensPerSecond, 298 / 5.583);
  assert.equal(stored.generationMs, null);
  assert.equal(stored.isEstimatedSpeed, true);

  assert.equal(database.mergeDeviceDetails(remoteGuid, [row(legacyExact)], metadata, database.generation).applied, 0);
  stored = remoteView.channelDetails('/repo', [{ provider: 'antigravity', sessionId: 'agy-session' }])
    .find(record => record.id === legacyExact.id);
  assert.equal(stored.tokensPerSecond, 298 / 5.583);
  assert.equal(stored.isEstimatedSpeed, true);

  const proxyExact = {
    ...base,
    id: 'proxy:request-1',
    completedAt: now - 2000,
    createdAtSec: Math.floor((now - 2000) / 1000),
    dataSource: 'proxy',
    generationMs: 511,
    tokensPerSecond: 298 / 0.511,
    isEstimatedSpeed: false
  };
  const sessionEstimate = {
    ...proxyExact,
    dataSource: 'antigravity_session',
    generationMs: null,
    tokensPerSecond: 298 / 5.583,
    isEstimatedSpeed: true
  };
  remoteView.commitSource('proxy-source', 'stamp-proxy', [proxyExact], now);
  const proxyRawId = prefix + JSON.stringify(['antigravity', 'agy-session', proxyExact.id]);
  const proxyRow = record => [proxyRawId, '2026-12-21', record.completedAt, JSON.stringify(record)];
  assert.equal(database.mergeDeviceDetails(remoteGuid, [proxyRow(sessionEstimate)], metadata, database.generation).applied, 0);
  stored = remoteView.channelDetails('/repo', [{ provider: 'antigravity', sessionId: 'agy-session' }])
    .find(record => record.id === proxyExact.id);
  assert.equal(stored.dataSource, 'proxy');
  assert.equal(stored.tokensPerSecond, 298 / 0.511);
  assert.equal(stored.isEstimatedSpeed, false);

  const sessionEstimated = {
    ...base,
    id: 'antigravity_session:100',
    completedAt: now - 3000,
    createdAtSec: Math.floor((now - 3000) / 1000),
    dataSource: 'antigravity_session',
    generationMs: null,
    tokensPerSecond: 298 / 5.583,
    isEstimatedSpeed: true
  };
  const proxyReplacement = {
    ...sessionEstimated,
    dataSource: 'proxy',
    generationMs: 511,
    tokensPerSecond: 298 / 0.511,
    isEstimatedSpeed: false
  };
  remoteView.commitSource('session-estimate-source', 'stamp-estimate', [sessionEstimated], now);
  const sessionRawId = prefix + JSON.stringify(['antigravity', 'agy-session', sessionEstimated.id]);
  const sessionRow = record => [sessionRawId, '2026-12-21', record.completedAt, JSON.stringify(record)];
  assert.equal(database.mergeDeviceDetails(remoteGuid, [sessionRow(proxyReplacement)], metadata, database.generation).applied, 1);
  stored = remoteView.channelDetails('/repo', [{ provider: 'antigravity', sessionId: 'agy-session' }])
    .find(record => record.id === sessionEstimated.id);
  assert.equal(stored.dataSource, 'proxy');
  assert.equal(stored.tokensPerSecond, 298 / 0.511);
  assert.equal(stored.isEstimatedSpeed, false);
});
