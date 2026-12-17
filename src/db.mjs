import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

const { Client } = pg;

export class MissingDbConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissingDbConfigError';
  }
}

export function getDefaultPgpassPath(env = process.env, platform = process.platform) {
  if (env.PGPASSFILE) {
    return env.PGPASSFILE;
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'postgresql', 'pgpass.conf');
  }
  return path.join(os.homedir(), '.pgpass');
}

function splitPgpassLine(line) {
  const fields = [];
  let cur = '';
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === ':') {
      fields.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (escaped) cur += '\\';
  fields.push(cur);
  return fields;
}

export function parsePgpass(
  content,
  { host = '127.0.0.1', port = 5432, database = 'session_mesh', user = 'session_mesh' } = {},
) {
  const lines = String(content || '').split(/\r?\n/);
  const targetPort = String(port);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = splitPgpassLine(trimmed);
    if (parts.length !== 5) continue;
    const [pHost, pPort, pDb, pUser, pPass] = parts;
    const hostMatch = pHost === '*' || pHost === host;
    const portMatch = pPort === '*' || pPort === targetPort;
    const dbMatch = pDb === '*' || pDb === database;
    const userMatch = pUser === '*' || pUser === user;
    if (hostMatch && portMatch && dbMatch && userMatch) {
      return pPass;
    }
  }
  return null;
}

export function resolvePgConfig(env = process.env, { platform = process.platform } = {}) {
  const url = String(env.SESSION_MESH_DATABASE_URL || '').trim();
  if (url) {
    return { source: 'SESSION_MESH_DATABASE_URL', connectionString: url };
  }

  const host = String(env.SESSION_MESH_PGHOST || '127.0.0.1').trim();
  const port = Number(env.SESSION_MESH_PGPORT || 5432);
  const database = String(env.SESSION_MESH_PGDATABASE || 'session_mesh').trim();
  const user = String(env.SESSION_MESH_PGUSER || 'session_mesh').trim();
  const pgpassPath = getDefaultPgpassPath(env, platform);

  if (fs.existsSync(pgpassPath)) {
    const raw = fs.readFileSync(pgpassPath, 'utf8');
    const password = parsePgpass(raw, { host, port, database, user });
    if (password !== null) {
      return {
        source: pgpassPath,
        host,
        port,
        database,
        user,
        password,
      };
    }
  }

  throw new MissingDbConfigError(
    `No PostgreSQL credentials configured for ${user}@${host}:${port}/${database}. Set SESSION_MESH_DATABASE_URL or add an entry to ${pgpassPath} (never store credentials in git or global PGPASSWORD).`,
  );
}

export function hasPgConfig(env = process.env) {
  try {
    resolvePgConfig(env);
    return true;
  } catch (err) {
    if (err instanceof MissingDbConfigError) return false;
    throw err;
  }
}

export function buildApplicationName(roleTag = 'cli', sessionId = '', pid = process.pid) {
  const safeRole = String(roleTag || 'cli').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'cli';
  const stripped = String(sessionId || 'anon').replace(/^[a-z]+:/, '');
  const safeSess = stripped.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || 'anon';
  return `sessionmesh:${safeRole}:${safeSess}:${pid}`.slice(0, 63);
}

export function createPgClient({
  env = process.env,
  roleTag = 'cli',
  sessionId = '',
  statementTimeoutMs = 5000,
  idleInTxTimeoutMs = 10000,
  connectionTimeoutMs = 3000,
} = {}) {
  const cfg = resolvePgConfig(env);
  const baseOpts = {
    application_name: buildApplicationName(roleTag, sessionId),
    statement_timeout: statementTimeoutMs,
    idle_in_transaction_session_timeout: idleInTxTimeoutMs,
    keepAlive: true,
    connectionTimeoutMillis: connectionTimeoutMs,
  };
  if (cfg.connectionString) {
    return new Client({ ...baseOpts, connectionString: cfg.connectionString });
  }
  return new Client({
    ...baseOpts,
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
  });
}
