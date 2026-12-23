import * as agy from './antigravity.mjs';
import * as claude from './claude-code.mjs';

export function parseSessionRef(rawRef) {
  const clean = String(rawRef || '').trim();
  if (!clean) throw new Error('Session ID or prefix is required.');
  if (clean.startsWith('agy:')) {
    return { driver: 'antigravity', raw: clean.slice(4), explicitDriver: true };
  }
  if (clean.startsWith('claude:')) {
    return { driver: 'claude-code', raw: clean.slice(7), explicitDriver: true };
  }
  return { driver: null, raw: clean, explicitDriver: false };
}

export async function discoverAllSessions({
  driver = 'all',
  limit = 50,
  filterPrefix = '',
  includeLs = true,
  env = process.env,
} = {}) {
  const wantAgy = driver === 'all' || driver === 'antigravity' || driver === 'agy';
  const wantClaude = driver === 'all' || driver === 'claude-code' || driver === 'claude';

  const batches = [];
  if (wantAgy) {
    batches.push(await agy.discoverAgySessions({ limit, filterPrefix, includeLs, env }));
  }
  if (wantClaude) {
    batches.push(claude.discoverClaudeSessions({ limit, filterPrefix, env }));
  }

  const combined = batches.flat().sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return combined.slice(0, Math.max(1, Number(limit) || 50));
}

export async function resolveSessionDescriptor(ref, { client = null, includeLs = true, env = process.env } = {}) {
  const { driver, raw } = parseSessionRef(ref);
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..')) {
    throw new Error(`Invalid session reference: '${ref}'`);
  }

  const diskMatches = await discoverAllSessions({
    driver: driver || 'all',
    limit: 500,
    filterPrefix: raw,
    includeLs,
    env,
  });

  const exactDisk = diskMatches.find(
    (d) => d.sessionId === ref || (d.externalId === raw && (!driver || d.driver === driver)),
  );
  if (exactDisk) return exactDisk;

  if (diskMatches.length === 1) return diskMatches[0];
  if (diskMatches.length > 1) {
    throw new Error(
      `Ambiguous session prefix '${ref}' matched ${diskMatches.length} sessions: ${diskMatches
        .slice(0, 5)
        .map((m) => m.sessionId)
        .join(', ')}`,
    );
  }

  if (client) {
    const res = await client.query(
      `SELECT session_id, driver, external_id, workspace, title, run_state, source_path
       FROM session_mesh.sessions
       WHERE ($1::text IS NULL OR driver = $1)
         AND (session_id = $2 OR external_id = $3 OR session_id ILIKE $4 OR external_id ILIKE $5)
       LIMIT 5`,
      [driver, ref, raw, `${ref}%`, `${raw}%`],
    );
    if (res.rows.length === 1) {
      const r = res.rows[0];
      if (r.driver === 'antigravity') {
        let rootDir = null;
        if (r.source_path) {
          const srcResolved = path.resolve(r.source_path);
          const srcCmp = process.platform === 'win32' ? srcResolved.toLowerCase() : srcResolved;
          for (const candidate of agy.resolveAgyRoots(env)) {
            const rootResolved = path.resolve(candidate);
            const rootCmp = process.platform === 'win32' ? rootResolved.toLowerCase() : rootResolved;
            const sep = path.sep;
            if (srcCmp === rootCmp || srcCmp.startsWith(rootCmp.endsWith(sep) ? rootCmp : rootCmp + sep)) {
              rootDir = rootResolved;
              break;
            }
          }
        }
        return {
          ...agy.buildAgyDescriptor(r.external_id, { env, rootDir }),
          workspace: r.workspace,
          title: r.title,
          runState: r.run_state,
        };
      }
      if (r.driver === 'claude-code') {
        let rootDir = claude.resolveClaudeRoot(env);
        if (r.source_path) {
          const srcLower = String(r.source_path).toLowerCase();
          for (const candidate of claude.resolveClaudeRoots(env)) {
            const cLower = candidate.toLowerCase();
            if (srcLower.startsWith(cLower)) {
              rootDir = candidate;
              break;
            }
          }
        }
        return {
          sessionId: r.session_id,
          driver: r.driver,
          externalId: r.external_id,
          rootDir,
          sourcePath: r.source_path,
          workspace: r.workspace,
          title: r.title,
          runState: r.run_state,
          capabilities: claude.CAPABILITIES,
        };
      }
      return {
        sessionId: r.session_id,
        driver: r.driver,
        externalId: r.external_id,
        rootDir: '',
        sourcePath: r.source_path,
        workspace: r.workspace,
        title: r.title,
        runState: r.run_state,
        capabilities: { canListLive: false, canSync: false, canPromptDirect: false },
      };
    }
    if (res.rows.length > 1) {
      throw new Error(
        `Ambiguous session prefix '${ref}' in DB: ${res.rows.map((r) => r.session_id).join(', ')}`,
      );
    }
  }

  throw new Error(`Session '${ref}' not found.`);
}

export function readDriverIncremental(descriptor, { offsetBytes = 0, stepBase = 0, env = process.env } = {}) {
  if (descriptor.driver === 'antigravity') {
    return agy.readAgyIncremental(descriptor, { offsetBytes, env });
  }
  if (descriptor.driver === 'claude-code') {
    return claude.readClaudeIncremental(descriptor, { offsetBytes, stepBase, env });
  }
  throw new Error(`Driver '${descriptor.driver}' does not support incremental transcript sync.`);
}

export function readDriverSnapshot(descriptor, { mode = 'summary', stepsLimit = 10, maxBytes = 6144, env = process.env } = {}) {
  if (descriptor.driver === 'antigravity') {
    return agy.readAgySnapshot(descriptor, { mode, stepsLimit, maxBytes, env });
  }
  if (descriptor.driver === 'claude-code') {
    return claude.readClaudeSnapshot(descriptor, { mode, stepsLimit, maxBytes, env });
  }
  throw new Error(`Driver '${descriptor.driver}' does not support disk transcript peek.`);
}

export async function promptDriverSession(descriptor, promptText, opts = {}) {
  if (descriptor.driver === 'claude-code') {
    return claude.promptClaudeSession(descriptor.externalId, promptText, {
      cwd: opts.cwd || descriptor.workspace || '',
      configDir: opts.configDir || descriptor.configDir || '',
      permissionMode: opts.permissionMode || 'plan',
      timeoutSec: opts.timeoutSec || 180,
      env: opts.env || process.env,
    });
  }
  if (descriptor.driver === 'antigravity') {
    throw new Error(
      `Direct prompt injection into existing Antigravity Desktop GUI sessions (${descriptor.sessionId}) is not supported by ConversationService. Use 'session-mesh send --to ${descriptor.sessionId} --kind task "..."' for tabs running 'session-mesh watch'.`,
    );
  }
  throw new Error(`Driver '${descriptor.driver}' does not support direct prompting.`);
}
