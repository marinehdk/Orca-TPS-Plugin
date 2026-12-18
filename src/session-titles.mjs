import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { harnessFamily } from './harnesses.mjs';
import { configuredRoots } from './harness_parser.mjs';
import { openReadonlyDatabase } from './sqlite.mjs';

const DEFAULT_TITLE_MAX_CHARS = 52;
const CACHE_HIT_TTL_MS = 30_000;
const CACHE_MISS_TTL_MS = 3_000;
const INDEX_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 500;
const MAX_WALK_FILES = 2000;
const MAX_SCAN_HEADERS = 200;
const MAX_JSONL_HEAD_BYTES = 1024 * 1024;
const JSONL_CHUNK_BYTES = 64 * 1024;

const GENERIC_AGENT_TITLES = new Set([
  'antigravity', 'antigravity cli', 'agy', 'agy cli',
  'codex', 'codex cli',
  'claude', 'claude code', 'claude cli', 'claude desktop',
  'opencode', 'open code', 'opencode cli',
  'pi', 'pi agent',
  'gemini', 'gemini cli',
  'copilot', 'github copilot', 'github copilot cli',
  'hermes', 'hermes agent',
  'kimi', 'kimi code',
  'grokbuild', 'grok build',
  'deepseek', 'deepseek harness',
  'minimax code', 'oh my pi', 'workbuddy', 'openclaw',
  'new chat', 'new conversation', 'untitled', 'untitled conversation'
]);

const WRAPPER_TAG_BLOCKS = [
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi,
  /<skill>[\s\S]*?<\/skill>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<permissions\s+instructions>[\s\S]*?<\/permissions\s+instructions>/gi,
  /<permissions_instructions>[\s\S]*?<\/permissions_instructions>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<user_instructions>[\s\S]*?<\/user_instructions>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<command-name>[\s\S]*?<\/command-name>/gi,
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<command-args>[\s\S]*?<\/command-args>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
  /<attached_files>[\s\S]*?<\/attached_files>/gi,
  /<workspace_context>[\s\S]*?<\/workspace_context>/gi,
  /<context>[\s\S]*?<\/context>/gi
];

const safeSegment = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value !== '.' && value !== '..' && !/[\\/\u0000]/.test(value);

const normalizeLower = value => typeof value === 'string'
  ? value.trim().toLowerCase().replace(/\s+/g, ' ')
  : '';

/** Returns true for empty, session-ID, workspace-name, or generic agent/terminal default titles. */
export function isGenericTitle(title, { provider, sessionId, workspaceName, displayName } = {}) {
  const clean = typeof title === 'string' ? title.trim() : '';
  if (!clean) return true;
  if (sessionId && clean === String(sessionId).trim()) return true;
  const lower = normalizeLower(clean);
  if (!lower || GENERIC_AGENT_TITLES.has(lower)) return true;
  if (provider) {
    const rawProvider = normalizeLower(String(provider));
    const family = normalizeLower(harnessFamily(String(provider)));
    if (lower === rawProvider || lower === family) return true;
  }
  const ws = normalizeLower(workspaceName);
  if (ws && lower === ws) return true;
  const disp = normalizeLower(displayName);
  if (disp && lower === disp) return true;
  return false;
}

function truncateTitle(text, maxLen = DEFAULT_TITLE_MAX_CHARS) {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const chars = Array.from(clean);
  if (chars.length <= maxLen) return clean;
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('').trimEnd()}…`;
}

function extractTitleCandidate(raw, maxLen = DEFAULT_TITLE_MAX_CHARS) {
  if (typeof raw !== 'string' || !raw.trim()) return { title: null, handoff: false };
  let body = raw;
  for (const pattern of WRAPPER_TAG_BLOCKS) body = body.replace(pattern, '\n');

  const userReqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(body) ??
    /<user_query>([\s\S]*?)<\/user_query>/i.exec(body);
  if (userReqMatch) body = userReqMatch[1];
  else body = body.replace(/<\/?(?:USER_REQUEST|user_query)>/gi, '\n');

  body = body.trim();
  if (!body) return { title: null, handoff: false };
  if (/^#\s*AGENTS\.md instructions for\b/i.test(body)) return { title: null, handoff: false };
  if (/^<INSTRUCTIONS>/i.test(body)) return { title: null, handoff: false };
  if (/^The following is a <SYSTEM_MESSAGE>/i.test(body)) return { title: null, handoff: false };
  if (/^\[Orca:\s/i.test(body)) return { title: null, handoff: false };

  if (/You are working inside Orca,\s*a multi-agent IDE\./i.test(body)) {
    const taskMatch = /(?:^|\n)===\s*TASK\s*===\s*\n?([\s\S]*)$/i.exec(body);
    if (!taskMatch) return { title: null, handoff: false };
    body = taskMatch[1].trim();
  }

  if (/^Continue work from the prior Orca session\b/i.test(body)) {
    const sessionMatch = /(?:^|\n)Session:\s*([^\r\n]+)/i.exec(body);
    const handoffTitle = sessionMatch ? truncateTitle(sessionMatch[1], maxLen) : null;
    return { title: handoffTitle, handoff: Boolean(handoffTitle) };
  }

  if (/^#\s*Files mentioned by the user:/i.test(body)) {
    const lines = body.split(/\r?\n/).filter(line => {
      const trimmed = line.trim();
      return trimmed && !/^#\s*Files mentioned by the user:/i.test(trimmed) && !/^##\s+\S/.test(trimmed);
    });
    body = lines.join(' ').trim();
  }

  return { title: truncateTitle(body, maxLen), handoff: false };
}

/** Strips system/context wrappers from a user message and returns a concise 40–60 char title. */
export function cleanUserTitle(raw, maxLen = DEFAULT_TITLE_MAX_CHARS) {
  return extractTitleCandidate(raw, maxLen).title;
}

function extractMessageContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if ((part.type === 'input_text' || part.type === 'text') && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.length ? parts.join('\n') : null;
}

async function safeStat(file) {
  try { return await stat(file); }
  catch { return null; }
}

async function readJsonlHead(file, onRow, { maxBytes = MAX_JSONL_HEAD_BYTES, chunkBytes = JSONL_CHUNK_BYTES } = {}) {
  let handle;
  try { handle = await open(file, 'r'); }
  catch { return false; }
  try {
    const { size } = await handle.stat();
    if (!size) return false;
    const limit = Math.min(size, maxBytes);
    let offset = 0;
    let carry = '';
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, limit)));
    const decoder = new StringDecoder('utf8');
    while (offset < limit) {
      const toRead = Math.min(buffer.length, limit - offset);
      const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const chunkText = decoder.write(buffer.subarray(0, bytesRead)) + (offset >= limit ? decoder.end() : '');
      const text = carry + chunkText;
      const lines = text.split('\n');
      carry = offset < size ? (lines.pop() ?? '') : '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let row;
        try { row = JSON.parse(trimmed); } catch { continue; }
        if (row && typeof row === 'object' && onRow(row) === true) return true;
      }
    }
    if (carry.trim() && offset === size) {
      try {
        const row = JSON.parse(carry.trim());
        if (row && typeof row === 'object') return onRow(row) === true;
      } catch {}
    }
  } catch {
    return false;
  } finally {
    await handle.close();
  }
  return false;
}

async function readCodexSessionTitle(file) {
  let handoffFallback = null;
  let directTitle = null;
  await readJsonlHead(file, row => {
    let raw = null;
    if (row.type === 'event_msg' && row.payload?.type === 'user_message' && typeof row.payload.message === 'string') {
      raw = row.payload.message;
    } else if (row.type === 'response_item' && row.payload?.type === 'message' && row.payload?.role === 'user') {
      raw = extractMessageContentText(row.payload.content);
    }
    if (!raw) return false;
    const candidate = extractTitleCandidate(raw);
    if (!candidate.title || isGenericTitle(candidate.title, { provider: 'codex' })) return false;
    if (candidate.handoff) {
      handoffFallback ??= candidate.title;
      return false;
    }
    directTitle = candidate.title;
    return true;
  });
  return directTitle ?? handoffFallback;
}

async function readAntigravityTranscriptTitle(file, sessionId) {
  let handoffFallback = null;
  let directTitle = null;
  await readJsonlHead(file, row => {
    if ((row.type !== 'USER_INPUT' && row.type !== 'user') || typeof row.content !== 'string') return false;
    const candidate = extractTitleCandidate(row.content);
    if (!candidate.title || isGenericTitle(candidate.title, { provider: 'antigravity', sessionId })) return false;
    if (candidate.handoff) {
      handoffFallback ??= candidate.title;
      return false;
    }
    directTitle = candidate.title;
    return true;
  });
  return directTitle ?? handoffFallback;
}

async function readClaudeSessionTitle(file, sessionId) {
  let customTitle = null;
  let summaryTitle = null;
  let firstUserTitle = null;
  let handoffFallback = null;
  let rowsAfterSummary = 0;

  await readJsonlHead(file, row => {
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
      const clean = truncateTitle(row.customTitle);
      if (clean && !isGenericTitle(clean, { provider: 'claude', sessionId })) {
        customTitle = clean;
        return true;
      }
    }
    if (row.type === 'summary' && typeof row.summary === 'string' && !summaryTitle) {
      const clean = truncateTitle(row.summary);
      if (clean && !isGenericTitle(clean, { provider: 'claude', sessionId })) {
        summaryTitle = clean;
      }
    }
    if (summaryTitle && ++rowsAfterSummary >= 16) return true;
    if (row.type === 'user' && row.isMeta !== true && !firstUserTitle) {
      const raw = extractMessageContentText(row.message?.content);
      if (raw) {
        const candidate = extractTitleCandidate(raw);
        if (candidate.title && !isGenericTitle(candidate.title, { provider: 'claude', sessionId })) {
          if (candidate.handoff) handoffFallback ??= candidate.title;
          else {
            firstUserTitle = candidate.title;
            if (!summaryTitle) return true;
          }
        }
      }
    }
    return false;
  });

  return customTitle ?? summaryTitle ?? firstUserTitle ?? handoffFallback;
}

async function readPiSessionTitle(file, sessionId) {
  let sessionName = null;
  let firstUserTitle = null;
  await readJsonlHead(file, row => {
    if (row.type === 'session_info' && typeof row.name === 'string') {
      const clean = truncateTitle(row.name);
      if (clean && !isGenericTitle(clean, { provider: 'pi', sessionId })) {
        sessionName = clean;
        return true;
      }
    }
    if (row.type === 'message' && row.message?.role === 'user' && !firstUserTitle) {
      const raw = extractMessageContentText(row.message.content);
      const clean = raw ? cleanUserTitle(raw) : null;
      if (clean && !isGenericTitle(clean, { provider: 'pi', sessionId })) {
        firstUserTitle = clean;
        return true;
      }
    }
    return false;
  });
  return sessionName ?? firstUserTitle;
}

function queryAntigravitySummaries(dbPath, sessionIds) {
  const results = new Map();
  if (!sessionIds.length) return results;
  let db;
  try {
    db = openReadonlyDatabase(dbPath, 100);
    const placeholders = sessionIds.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT conversation_id, title, preview FROM conversation_summaries WHERE conversation_id IN (${placeholders})`
    ).all(...sessionIds);
    for (const row of rows) {
      const id = row?.conversation_id;
      if (typeof id !== 'string') continue;
      const title = typeof row.title === 'string' ? truncateTitle(row.title) : null;
      const validTitle = title && !isGenericTitle(title, { provider: 'antigravity', sessionId: id }) ? title : null;
      const preview = typeof row.preview === 'string' ? cleanUserTitle(row.preview) : null;
      const validPreview = preview && !isGenericTitle(preview, { provider: 'antigravity', sessionId: id }) ? preview : null;
      results.set(id, { title: validTitle, preview: validPreview });
    }
  } catch {
    return results;
  } finally {
    db?.close();
  }
  return results;
}

async function listJsonlNewestFirst(roots, maxFiles = MAX_WALK_FILES) {
  const files = [];
  const stack = [...roots].reverse();
  const seenDirs = new Set();
  while (stack.length && files.length < maxFiles) {
    const dir = stack.pop();
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    const subdirs = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'subagents') continue;
        subdirs.push(path.join(dir, entry.name));
      } else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
        files.push({ name: entry.name, path: path.join(dir, entry.name) });
        if (files.length >= maxFiles) break;
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
  }
  return files;
}

async function readJsonlSessionId(file, provider) {
  let found = null;
  await readJsonlHead(file, row => {
    if (provider === 'codex' && row.type === 'session_meta' && typeof row.payload?.id === 'string') {
      found = row.payload.id;
      return true;
    }
    if (provider === 'claude' && typeof row.sessionId === 'string') {
      found = row.sessionId;
      return true;
    }
    if (provider === 'pi' && row.type === 'session' && typeof row.id === 'string') {
      found = row.id;
      return true;
    }
    return false;
  }, { maxBytes: 16 * 1024, chunkBytes: 16 * 1024 });
  return found;
}

function querySqliteTableTitles(dbPath, tableName, idCol, sessionIds, provider) {
  const results = new Map();
  if (!sessionIds.length) return results;
  let db;
  try {
    db = openReadonlyDatabase(dbPath, 100);
    const cols = new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map(col => col.name));
    if (!cols.has(idCol) || !cols.has('title')) return results;
    const placeholders = sessionIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ${idCol} AS id, title FROM ${tableName} WHERE ${idCol} IN (${placeholders})`).all(...sessionIds);
    for (const row of rows) {
      if (typeof row?.id !== 'string' || typeof row?.title !== 'string') continue;
      const clean = truncateTitle(row.title);
      if (clean && !isGenericTitle(clean, { provider, sessionId: row.id })) {
        results.set(row.id, clean);
      }
    }
  } catch {
    return results;
  } finally {
    db?.close();
  }
  return results;
}

function queryHermesTitles(dbPath, sessionIds) {
  const results = querySqliteTableTitles(dbPath, 'sessions', 'id', sessionIds, 'hermes');
  const remaining = sessionIds.filter(id => !results.has(id));
  if (!remaining.length) return results;
  let db;
  try {
    db = openReadonlyDatabase(dbPath, 100);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    if (!tables.has('messages')) return results;
    const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map(col => col.name));
    if (!cols.has('session_id') || !cols.has('role') || !cols.has('content')) return results;
    const order = cols.has('id') ? 'id ASC' : 'rowid ASC';
    const stmt = db.prepare(`SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ${order} LIMIT 5`);
    for (const id of remaining) {
      for (const row of stmt.all(id)) {
        const clean = typeof row?.content === 'string' ? cleanUserTitle(row.content) : null;
        if (clean && !isGenericTitle(clean, { provider: 'hermes', sessionId: id })) {
          results.set(id, clean);
          break;
        }
      }
    }
  } catch {
    return results;
  } finally {
    db?.close();
  }
  return results;
}

/**
 * Resolves concise conversation titles from local session trajectories/metadata
 * for sessions that lack a non-generic host title.
 */
export function createLocalTitleResolver({
  roots, includeDefaults = true, userDataPath, home, env, platform = process.platform, now = Date.now
} = {}) {
  const titleCache = new Map();
  const fileIndexCache = new Map();

  function rememberTitle(cacheKey, title) {
    if (titleCache.has(cacheKey)) titleCache.delete(cacheKey);
    titleCache.set(cacheKey, { title, checkedAt: now() });
    while (titleCache.size > MAX_CACHE_ENTRIES) {
      titleCache.delete(titleCache.keys().next().value);
    }
  }

  async function resolveRoots() {
    const mergedEnv = userDataPath ? { ...(env ?? process.env), ORCA_USER_DATA_PATH: userDataPath } : env;
    return configuredRoots(roots, includeDefaults, undefined, { home, env: mergedEnv, platform });
  }

  async function findJsonlFiles(provider, providerRoots, sessionIds) {
    const matched = new Map();
    const pending = new Set(sessionIds.filter(safeSegment));
    if (!pending.size || !providerRoots?.length) return matched;

    for (const id of [...pending]) {
      const cachedPath = fileIndexCache.get(`${provider}:${id}`);
      if (cachedPath && (await safeStat(cachedPath))?.isFile()) {
        matched.set(id, cachedPath);
        pending.delete(id);
      }
    }
    if (!pending.size) return matched;

    if (provider === 'claude') {
      for (const root of providerRoots) {
        let projects;
        try { projects = await readdir(root, { withFileTypes: true }); }
        catch { continue; }
        for (const proj of projects) {
          if (!proj.isDirectory()) continue;
          for (const id of [...pending]) {
            const candidate = path.join(root, proj.name, `${id}.jsonl`);
            if ((await safeStat(candidate))?.isFile()) {
              fileIndexCache.set(`${provider}:${id}`, candidate);
              matched.set(id, candidate);
              pending.delete(id);
            }
          }
          if (!pending.size) return matched;
        }
      }
    }

    const files = await listJsonlNewestFirst(providerRoots);
    const unmatchedFiles = [];
    const fileMatchesId = (fileName, id) => {
      const stem = fileName.slice(0, -'.jsonl'.length);
      return stem === id || stem.endsWith(`-${id}`) || stem.endsWith(`_${id}`);
    };
    for (const file of files) {
      let hit = false;
      for (const id of [...pending]) {
        if (fileMatchesId(file.name, id)) {
          fileIndexCache.set(`${provider}:${id}`, file.path);
          matched.set(id, file.path);
          pending.delete(id);
          hit = true;
        }
      }
      if (!hit) unmatchedFiles.push(file.path);
      if (!pending.size) return matched;
    }

    for (const filePath of unmatchedFiles.slice(0, MAX_SCAN_HEADERS)) {
      const sid = await readJsonlSessionId(filePath, provider);
      if (sid && pending.has(sid)) {
        fileIndexCache.set(`${provider}:${sid}`, filePath);
        matched.set(sid, filePath);
        pending.delete(sid);
        if (!pending.size) break;
      }
    }
    return matched;
  }

  async function resolveAntigravity(sessionIds, brainRoots, resolved) {
    const remaining = new Set(sessionIds.filter(safeSegment));
    if (!remaining.size || !brainRoots?.length) return;
    const previews = new Map();
    const checkedSummaryDbs = new Set();

    for (const brainRoot of brainRoots) {
      if (!remaining.size) break;
      const antigravityDir = path.dirname(brainRoot);
      const summaryDb = path.join(antigravityDir, 'conversation_summaries.db');
      if (!checkedSummaryDbs.has(summaryDb)) {
        checkedSummaryDbs.add(summaryDb);
        if ((await safeStat(summaryDb))?.isFile()) {
          const summaries = queryAntigravitySummaries(summaryDb, [...remaining]);
          for (const [id, entry] of summaries) {
            if (entry.title) {
              resolved.set(id, entry.title);
              remaining.delete(id);
            } else if (entry.preview && !previews.has(id)) {
              previews.set(id, entry.preview);
            }
          }
        }
      }
      for (const id of [...remaining]) {
        const transcript = path.join(brainRoot, id, '.system_generated', 'logs', 'transcript.jsonl');
        if ((await safeStat(transcript))?.isFile()) {
          const title = await readAntigravityTranscriptTitle(transcript, id);
          if (title) {
            resolved.set(id, title);
            remaining.delete(id);
          }
        }
      }
    }
    for (const id of remaining) {
      const preview = previews.get(id);
      if (preview) resolved.set(id, preview);
    }
  }

  return async function resolveLocalTitles(sessions) {
    const output = new Map();
    const pendingByFamily = new Map();
    const at = now();

    for (const item of Array.isArray(sessions) ? sessions : []) {
      const provider = item?.provider ?? item?.agent;
      const sessionId = item?.sessionId;
      if (!provider || typeof sessionId !== 'string' || !safeSegment(sessionId)) continue;
      const family = harnessFamily(provider);
      const key = `${provider}:${sessionId}`;
      const cacheKey = `${family}:${sessionId}`;
      const cached = titleCache.get(cacheKey);
      if (cached) {
        const ttl = cached.title !== null ? CACHE_HIT_TTL_MS : CACHE_MISS_TTL_MS;
        if (at - cached.checkedAt < ttl) {
          if (cached.title) output.set(key, cached.title);
          continue;
        }
      }
      if (!pendingByFamily.has(family)) pendingByFamily.set(family, new Map());
      pendingByFamily.get(family).set(sessionId, [...(pendingByFamily.get(family).get(sessionId) ?? []), key]);
    }

    if (!pendingByFamily.size) return output;
    const allRoots = await resolveRoots().catch(() => ({}));

    for (const [family, idToKeys] of pendingByFamily) {
      const ids = [...idToKeys.keys()];
      const found = new Map();

      if (family === 'antigravity') {
        await resolveAntigravity(ids, allRoots.antigravity, found);
      } else if (family === 'codex' || family === 'claude' || family === 'pi') {
        const files = await findJsonlFiles(family, allRoots[family], ids);
        for (const [id, filePath] of files) {
          const title = family === 'codex' ? await readCodexSessionTitle(filePath)
            : family === 'claude' ? await readClaudeSessionTitle(filePath, id)
              : await readPiSessionTitle(filePath, id);
          if (title) found.set(id, title);
        }
      } else if (family === 'opencode') {
        for (const dbPath of allRoots.opencode ?? []) {
          if (!(await safeStat(dbPath))?.isFile()) continue;
          for (const tableName of ['session_v2', 'session']) {
            const missing = ids.filter(id => !found.has(id));
            if (!missing.length) break;
            for (const [id, title] of querySqliteTableTitles(dbPath, tableName, 'id', missing, 'opencode')) {
              found.set(id, title);
            }
          }
        }
      } else if (family === 'hermes') {
        for (const root of allRoots.hermes ?? []) {
          const dbPath = path.join(root, 'state.db');
          if (!(await safeStat(dbPath))?.isFile()) continue;
          const missing = ids.filter(id => !found.has(id));
          if (!missing.length) break;
          for (const [id, title] of queryHermesTitles(dbPath, missing)) {
            found.set(id, title);
          }
        }
      }

      for (const [id, keys] of idToKeys) {
        const title = found.get(id) ?? null;
        rememberTitle(`${family}:${id}`, title);
        if (title) {
          for (const key of keys) output.set(key, title);
        }
      }
    }
    return output;
  };
}

/** Convenience one-shot local session title resolver. */
export async function resolveLocalSessionTitles(sessions, options = {}) {
  return createLocalTitleResolver(options)(sessions);
}
