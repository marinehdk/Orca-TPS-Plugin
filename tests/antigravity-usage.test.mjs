import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configuredRoots, discoverUsageUnits } from '../src/harness_parser.mjs';

const transcriptPath = (brain, sessionId) =>
  path.join(brain, sessionId, '.system_generated', 'logs', 'transcript.jsonl');

const modelRow = (values = {}) => ({
  step_index: 1,
  type: 'PLANNER_RESPONSE',
  created_at: '2026-12-17T02:00:00.000Z',
  input_tokens: 100,
  output_tokens: 10,
  ...values
});

async function writeTranscript(brain, sessionId, rows = [modelRow()]) {
  const file = transcriptPath(brain, sessionId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-antigravity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function varint(value) {
  const bytes = [];
  while (value >= 0x80) {
    bytes.push((value % 0x80) | 0x80);
    value = Math.floor(value / 0x80);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function fieldBytes(number, bytes) {
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function fieldVarint(number, value) {
  return Buffer.concat([varint(number * 8), varint(value)]);
}

function timeMessage(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  const nanos = (milliseconds - seconds * 1000) * 1_000_000;
  const parts = [];
  if (seconds) parts.push(fieldVarint(1, seconds));
  if (nanos) parts.push(fieldVarint(2, nanos));
  return Buffer.concat(parts);
}

async function writeNativeStore(brain, sessionId, { createdMs, firstTokenMs, streamMs, model, cwd }) {
  const directory = path.join(path.dirname(brain), 'conversations');
  await mkdir(directory, { recursive: true });
  const database = new DatabaseSync(path.join(directory, `${sessionId}.db`));
  try {
    database.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const stepMetadata = Buffer.concat([
      fieldBytes(1, timeMessage(createdMs)),
      fieldBytes(20, fieldVarint(2, 1))
    ]);
    database.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)')
      .run(1, 15, stepMetadata);
    const response = Buffer.concat([
      fieldBytes(21, Buffer.from(model)),
      fieldBytes(11, timeMessage(firstTokenMs)),
      fieldBytes(12, timeMessage(streamMs))
    ]);
    database.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
      .run(0, fieldBytes(1, response));
    database.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)')
      .run('main', fieldBytes(1, fieldBytes(1, Buffer.from(cwd))));
  } finally {
    database.close();
  }
}

async function writeNativeStoreEntries(brain, sessionId, entries) {
  const directory = path.join(path.dirname(brain), 'conversations');
  await mkdir(directory, { recursive: true });
  const database = new DatabaseSync(path.join(directory, `${sessionId}.db`));
  try {
    database.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const insertStep = database.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
    const insertGeneration = database.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    for (const entry of entries) {
      const generationIndex = entry.generationIndex ?? entry.step;
      const source = Buffer.concat([
        fieldVarint(2, 1),
        ...(generationIndex ? [fieldVarint(3, generationIndex)] : [])
      ]);
      const stepMetadata = Buffer.concat([
        fieldBytes(1, timeMessage(entry.createdMs)),
        fieldBytes(20, source)
      ]);
      insertStep.run(entry.step, 15, stepMetadata);
      const response = Buffer.concat([
        fieldBytes(21, Buffer.from(entry.model ?? 'Gemini Hydrogen (High)')),
        fieldBytes(11, timeMessage(entry.firstTokenMs)),
        fieldBytes(12, timeMessage(entry.streamMs))
      ]);
      insertGeneration.run(generationIndex, fieldBytes(1, response));
    }
    database.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)')
      .run('main', fieldBytes(1, fieldBytes(1, Buffer.from('/tmp/Maritime'))));
  } finally {
    database.close();
  }
}

test('discovers CLI and Orca AGY roots and picks up new instances on later scans', async t => {
  const home = await temporaryDirectory(t);
  const cliBrain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  const instances = path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions');
  const firstBrain = path.join(instances, 'instance-one', 'brain');
  const secondBrain = path.join(instances, 'instance-two', 'brain');
  for (const [brain, sessionId] of [[cliBrain, 'cli-session'], [firstBrain, 'orca-one'], [secondBrain, 'orca-two']]) {
    await writeTranscript(brain, sessionId);
  }
  const options = { home, env: {}, platform: 'darwin' };
  const firstScan = await configuredRoots({}, true, undefined, options);
  assert.ok(firstScan.antigravity.includes(cliBrain));
  assert.ok(firstScan.antigravity.includes(firstBrain));
  assert.ok(firstScan.antigravity.includes(secondBrain));

  const laterBrain = path.join(instances, 'instance-three', 'brain');
  await writeTranscript(laterBrain, 'orca-three');
  const secondScan = await configuredRoots({}, true, undefined, options);
  assert.ok(secondScan.antigravity.includes(laterBrain));
  assert.equal(new Set(secondScan.antigravity).size, secondScan.antigravity.length);
});

test('discovers Orca AGY roots through ORCA_USER_DATA_PATH', async t => {
  const home = await temporaryDirectory(t);
  const userData = path.join(home, 'custom-orca-data');
  const brain = path.join(userData, 'agy-sessions', 'custom-instance', 'brain');
  await writeTranscript(brain, 'custom-session');
  const roots = await configuredRoots({}, true, undefined, {
    home, env: { ORCA_USER_DATA_PATH: userData }, platform: 'darwin'
  });
  assert.ok(roots.antigravity.includes(brain));
  assert.ok(!roots.antigravity.some(root => root.includes(path.join(home, 'Library'))));
});

test('parses native Antigravity timing and counts a mirrored conversation once', async t => {
  const home = await temporaryDirectory(t);
  const userData = path.join(home, 'orca-data');
  const env = { ORCA_USER_DATA_PATH: userData };
  const cliBrain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  const firstBrain = path.join(userData, 'agy-sessions', 'instance-one', 'brain');
  const secondBrain = path.join(userData, 'agy-sessions', 'instance-two', 'brain');
  const createdMs = Date.UTC(2026, 11, 17, 2, 0, 0);
  const createdAt = new Date(createdMs).toISOString();
  const modelSwitch = '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (Medium).';

  await writeTranscript(cliBrain, 'shared-session', [modelRow({ created_at: createdAt })]);
  await writeTranscript(firstBrain, 'shared-session', [
    { step_index: 0, type: 'USER_INPUT', created_at: createdAt, content: modelSwitch },
    modelRow({ created_at: createdAt, input_tokens: 1000, cache_read_tokens: 200, output_tokens: 50 })
  ]);
  await writeNativeStore(firstBrain, 'shared-session', {
    createdMs, firstTokenMs: 300, streamMs: 700, model: 'Gemini 4 Neon (Medium)', cwd: '/tmp/Maritime'
  });
  await writeTranscript(secondBrain, 'second-session', [
    modelRow({ created_at: createdAt, input_tokens: 40, output_tokens: 12 })
  ]);

  const roots = await configuredRoots({}, true, undefined, { home, env, platform: 'darwin' });
  const units = await discoverUsageUnits(0, { roots, includeDefaults: false, providers: ['antigravity'] });
  const shared = units.filter(unit => unit.sessionId === 'shared-session');
  assert.equal(shared.length, 1);
  assert.match(shared[0].stamp, /:v4$/);

  const { records } = await shared[0].read();
  assert.equal(records.length, 1);
  assert.equal(records[0].provider, 'antigravity');
  assert.equal(records[0].sessionId, 'shared-session');
  assert.equal(records[0].model, 'gemini-4-neon-medium');
  assert.equal(records[0].freshInputTokens, 1000);
  assert.equal(records[0].cacheReadTokens, 200);
  assert.equal(records[0].outputTokens, 50);
  assert.equal(records[0].durationMs, 1000);
  assert.equal(records[0].firstTokenMs, 300);
  assert.equal(records[0].generationMs, null);
  assert.equal(records[0].tokensPerSecond, 50);
  assert.equal(records[0].isEstimatedSpeed, true);
  assert.equal(records[0].completedAt, createdMs + 1000);
  assert.equal(records[0].cwd, '/tmp/Maritime');
  assert.equal(records[0].dataSource, 'antigravity_session');

  const second = units.find(unit => unit.sessionId === 'second-session');
  assert.ok(second);
  const { records: secondRecords } = await second.read();
  assert.equal(secondRecords.length, 1);
  assert.equal(secondRecords[0].provider, 'antigravity');
  assert.equal(secondRecords[0].sessionId, 'second-session');
  assert.equal(secondRecords[0].freshInputTokens, 40);
  assert.equal(secondRecords[0].outputTokens, 12);
  assert.equal(secondRecords[0].durationMs, null);
  assert.equal(secondRecords[0].firstTokenMs, null);
  assert.equal(secondRecords[0].tokensPerSecond, null);
});

test('same Antigravity conversation estimates total-request speeds and keeps missing timing or output N/A', async t => {
  const home = await temporaryDirectory(t);
  const brain = path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions', 'mixed-instance', 'brain');
  const sessionId = 'mixed-session';
  const base = Date.UTC(2026, 11, 21, 3, 25, 0);
  const specs = [
    { step: 80, output: 89, firstTokenMs: 4309, streamMs: 55 },
    { step: 84, output: 680, firstTokenMs: 4952, streamMs: 2183 },
    { step: 88, output: 107, firstTokenMs: 5799, streamMs: 320 },
    { step: 90, output: 179, firstTokenMs: 5525, streamMs: 666 },
    { step: 93, output: 114, firstTokenMs: 4750, streamMs: 188 },
    { step: 95, output: 173, firstTokenMs: 4779, streamMs: 737 },
    { step: 99, output: 298, firstTokenMs: 5072, streamMs: 511 },
    { step: 101, output: 150 },
    { step: 103, output: 0, firstTokenMs: 1000, streamMs: 500 }
  ].map((spec, index) => ({ ...spec, createdMs: base + (index + 1) * 10_000 }));

  await writeTranscript(brain, sessionId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(base).toISOString(),
      content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini Hydrogen (High).'
    },
    ...specs.map((spec, index) => ({
      step_index: spec.step,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(spec.createdMs).toISOString(),
      input_tokens: 100 + index,
      output_tokens: spec.output,
      cache_read_tokens: 200
    }))
  ]);
  await writeNativeStoreEntries(brain, sessionId,
    specs.filter(spec => spec.firstTokenMs !== undefined));

  const units = await discoverUsageUnits(0, {
    roots: { antigravity: [brain] },
    includeDefaults: false,
    providers: ['antigravity']
  });
  assert.equal(units.length, 1);
  const { records } = await units[0].read();
  assert.equal(records.length, specs.length);
  const byStep = new Map(records.map(record => [Number(record.rawId), record]));

  for (const spec of specs.filter(item => item.output > 0 && item.firstTokenMs !== undefined)) {
    const record = byStep.get(spec.step);
    assert.equal(record.durationMs, spec.firstTokenMs + spec.streamMs);
    assert.equal(record.firstTokenMs, spec.firstTokenMs);
    assert.equal(record.generationMs, null);
    assert.equal(record.tokensPerSecond, spec.output / (record.durationMs / 1000));
    assert.equal(record.isEstimatedSpeed, true);
    assert.equal(record.model, 'gemini-hydrogen-high');
  }

  const shortTail = byStep.get(80);
  assert.equal(shortTail.tokensPerSecond, 89 / 4.364);
  assert.ok(shortTail.tokensPerSecond < 100, '89 tokens over 55ms of stream tail must not be reported as 1000+ TPS');
  assert.ok(shortTail.tokensPerSecond > 0);

  const missingTiming = byStep.get(101);
  assert.equal(missingTiming.outputTokens, 150);
  assert.equal(missingTiming.durationMs, null);
  assert.equal(missingTiming.firstTokenMs, null);
  assert.equal(missingTiming.tokensPerSecond, null);
  assert.equal(missingTiming.model, 'gemini-hydrogen-high');

  const missingOutput = byStep.get(103);
  assert.equal(missingOutput.outputTokens, 0);
  assert.equal(missingOutput.durationMs, 1500);
  assert.equal(missingOutput.firstTokenMs, 1000);
  assert.equal(missingOutput.generationMs, null);
  assert.equal(missingOutput.tokensPerSecond, null);
});
