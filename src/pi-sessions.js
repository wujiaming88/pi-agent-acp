import {createReadStream} from 'node:fs';
import {readdir, stat, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {PiRpcError} from './pi-rpc.js';

const cache = new Map();

export function piAgentDir(env = process.env) {
  return env?.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
}

export function piSessionRoot(env = process.env) {
  if (env?.PI_ACP_SESSION_DIR) return env.PI_ACP_SESSION_DIR;
  return join(piAgentDir(env), 'sessions');
}

async function walk(dir, files = []) {
  let entries;
  try { entries = await readdir(dir, {withFileTypes: true}); } catch { return files; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
  }
  return files;
}

async function readSession(file, info) {
  const key = info.mtimeMs + ':' + info.size;
  const cached = cache.get(file);
  if (cached?.key === key) return cached.value;
  let header = null, title = null;
  const stream = createReadStream(file, {encoding: 'utf8'});
  const lines = createInterface({input: stream, crlfDelay: Infinity});
  try {
    for await (const line of lines) {
      if (!line) continue;
      if (!header) {
        try { const value = JSON.parse(line); if (value?.type === 'session') header = value; } catch {}
        if (!header) break;
        continue;
      }
      if (line.includes('"session_info"')) {
        try { const value = JSON.parse(line); if (value?.type === 'session_info' && typeof value.name === 'string' && value.name) title = value.name; } catch {}
      }
    }
  } catch { return null; } finally { lines.close(); stream.destroy(); }
  if (!header || typeof header.id !== 'string' || !header.id || typeof header.cwd !== 'string' || !header.cwd) { cache.delete(file); return null; }
  const value = {
    sessionId: header.id,
    cwd: header.cwd,
    ...(title ? {title} : {}),
    updatedAt: new Date(info.mtimeMs).toISOString(),
  };
  cache.set(file, {key, value});
  return value;
}

const normalizeCwd = value => value.length > 1 ? value.replace(/\/+$/, '') : value;

export async function listPiSessions({cwd, cursor, env = process.env} = {}) {
  if (cwd !== undefined && cwd !== null && (typeof cwd !== 'string' || !cwd.startsWith('/'))) {
    throw new PiRpcError('Session list cwd must be an absolute path', {code: 'bad_cwd'});
  }
  if (cursor !== undefined && cursor !== null && cursor !== '') {
    throw new PiRpcError('Unsupported session list cursor', {code: 'bad_cursor'});
  }
  const sessions = [];
  for (const file of await walk(piSessionRoot(env))) {
    let info;
    try { info = await stat(file); } catch { continue; }
    const value = await readSession(file, info);
    if (!value) continue;
    if (cwd && normalizeCwd(value.cwd) !== normalizeCwd(cwd)) continue;
    sessions.push(value);
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.sessionId.localeCompare(b.sessionId));
  return {sessions};
}

export async function deletePiSession(sessionId, env = process.env) {
  if (typeof sessionId !== 'string' || !sessionId) throw new PiRpcError('sessionId is required', {code: 'bad_session_id'});
  for (const file of await walk(piSessionRoot(env))) {
    let info;
    try { info = await stat(file); } catch { continue; }
    const value = await readSession(file, info);
    if (value?.sessionId !== sessionId) continue;
    cache.delete(file);
    try { await unlink(file); return true; } catch { return false; }
  }
  return false;
}
