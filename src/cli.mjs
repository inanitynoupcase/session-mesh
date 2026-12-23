#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPgClient,
  hasPgConfig,
  MissingDbConfigError,
  resolvePgConfig,
} from './db.mjs';
import * as agyDriver from './drivers/antigravity.mjs';
import * as claudeDriver from './drivers/claude-code.mjs';
import {
  discoverAllSessions,
  promptDriverSession,
  readDriverSnapshot,
  resolveSessionDescriptor,
} from './drivers/index.mjs';
import { redactSecrets, sanitizeTitle, toAsciiJson, wrapUntrusted } from './redactor.mjs';
import { syncAllSessionsToPg, syncOneSessionToPg } from './sync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MIGRATION_001 = path.join(REPO_ROOT, 'migrations', '001_init.sql');

const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));
const VALID_KINDS = new Set(['fyi', 'ask', 'reply', 'task']);

export function parseCli(argv) {
  const flags = {
    json: false,
    title: '',
    workspace: '',
    driver: 'all',
    to: '',
    kind: 'ask',
    sendKey: '',
    replyTo: null,
    file: '',
    count: false,
    all: false,
    summary: true,
    steps: 0,
    maxHours: 12,
    ttl: 1800,
    fence: null,
    renew: false,
    note: '',
    from: '',
    noLs: false,
    noSync: false,
    disk: false,
    conv: '',
    limit: 50,
    cwd: '',
    permissionMode: 'plan',
    timeout: 180,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--count') flags.count = true;
    else if (arg === '--all') flags.all = true;
    else if (arg === '--summary') flags.summary = true;
    else if (arg === '--renew') flags.renew = true;
    else if (arg === '--no-ls') flags.noLs = true;
    else if (arg === '--no-sync') flags.noSync = true;
    else if (arg === '--sync') flags.noSync = false;
    else if (arg === '--disk') flags.disk = true;
    else if (arg === '--driver' && i + 1 < argv.length) flags.driver = argv[++i];
    else if (arg.startsWith('--driver=')) flags.driver = arg.slice('--driver='.length);
    else if (arg === '--title' && i + 1 < argv.length) flags.title = argv[++i];
    else if (arg.startsWith('--title=')) flags.title = arg.slice('--title='.length);
    else if (arg === '--workspace' && i + 1 < argv.length) flags.workspace = argv[++i];
    else if (arg.startsWith('--workspace=')) flags.workspace = arg.slice('--workspace='.length);
    else if (arg === '--to' && i + 1 < argv.length) flags.to = argv[++i];
    else if (arg.startsWith('--to=')) flags.to = arg.slice('--to='.length);
    else if (arg === '--kind' && i + 1 < argv.length) flags.kind = argv[++i];
    else if (arg.startsWith('--kind=')) flags.kind = arg.slice('--kind='.length);
    else if (arg === '--send-key' && i + 1 < argv.length) flags.sendKey = argv[++i];
    else if (arg.startsWith('--send-key=')) flags.sendKey = arg.slice('--send-key='.length);
    else if (arg === '--reply-to' && i + 1 < argv.length) flags.replyTo = Number(argv[++i]);
    else if (arg.startsWith('--reply-to=')) flags.replyTo = Number(arg.slice('--reply-to='.length));
    else if (arg === '--file' && i + 1 < argv.length) flags.file = argv[++i];
    else if (arg.startsWith('--file=')) flags.file = arg.slice('--file='.length);
    else if (arg === '--conv' && i + 1 < argv.length) flags.conv = argv[++i];
    else if (arg.startsWith('--conv=')) flags.conv = arg.slice('--conv='.length);
    else if (arg === '--limit' && i + 1 < argv.length) flags.limit = Number(argv[++i]) || 50;
    else if (arg.startsWith('--limit=')) flags.limit = Number(arg.slice('--limit='.length)) || 50;
    else if (arg === '--cwd' && i + 1 < argv.length) flags.cwd = argv[++i];
    else if (arg.startsWith('--cwd=')) flags.cwd = arg.slice('--cwd='.length);
    else if (arg === '--permission-mode' && i + 1 < argv.length) flags.permissionMode = argv[++i];
    else if (arg.startsWith('--permission-mode=')) flags.permissionMode = arg.slice('--permission-mode='.length);
    else if (arg === '--timeout' && i + 1 < argv.length) flags.timeout = Number(argv[++i]) || 180;
    else if (arg.startsWith('--timeout=')) flags.timeout = Number(arg.slice('--timeout='.length)) || 180;
    else if (arg === '--steps' && i + 1 < argv.length) {
      flags.steps = Number(argv[++i]);
      flags.summary = false;
    } else if (arg.startsWith('--steps=')) {
      flags.steps = Number(arg.slice('--steps='.length));
      flags.summary = false;
    } else if (arg === '--max-hours' && i + 1 < argv.length) flags.maxHours = Number(argv[++i]);
    else if (arg.startsWith('--max-hours=')) flags.maxHours = Number(arg.slice('--max-hours='.length));
    else if (arg === '--ttl' && i + 1 < argv.length) flags.ttl = Number(argv[++i]);
    else if (arg.startsWith('--ttl=')) flags.ttl = Number(arg.slice('--ttl='.length));
    else if (arg === '--fence' && i + 1 < argv.length) flags.fence = Number(argv[++i]);
    else if (arg.startsWith('--fence=')) flags.fence = Number(arg.slice('--fence='.length));
    else if (arg === '--note' && i + 1 < argv.length) flags.note = argv[++i];
    else if (arg.startsWith('--note=')) flags.note = arg.slice('--note='.length);
    else if (arg === '--from' && i + 1 < argv.length) flags.from = argv[++i];
    else if (arg.startsWith('--from=')) flags.from = arg.slice('--from='.length);
    else if (arg === '--help' || arg === '-h') return { command: 'help', args: [], flags };
    else positional.push(arg);
  }

  return { command: positional[0] || 'help', args: positional.slice(1), flags };
}

export function requireCallerIdentity(flags, env = process.env) {
  if (flags.from) {
    throw new Error(
      'Self-declared --from is disabled in v1; caller identity is bound to runtime environment (ANTIGRAVITY_CONVERSATION_ID or CLAUDE_SESSION_ID).',
    );
  }
  const agyId = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (agyId) {
    return { sessionId: `agy:${agyId}`, driver: 'antigravity', externalId: agyId };
  }
  const claudeId = String(env.CLAUDE_SESSION_ID || '').trim();
  if (claudeId) {
    return { sessionId: `claude:${claudeId}`, driver: 'claude-code', externalId: claudeId };
  }
  throw new Error(
    'Neither ANTIGRAVITY_CONVERSATION_ID nor CLAUDE_SESSION_ID is set in environment. Run write commands from inside a supported agent session.',
  );
}

function getCurrentOwner() {
  try {
    return os.userInfo().username || 'unknown';
  } catch {
    return process.env.USERNAME || process.env.USER || 'unknown';
  }
}

function printOut(flags, obj, textLines) {
  if (flags.json) {
    console.log(toAsciiJson(obj));
    return;
  }
  const lines = Array.isArray(textLines) ? textLines : [String(textLines || '')];
  for (const line of lines) {
    console.log(line);
  }
}

function formatPgSummaryOutput(sessionId, s, counts, errRows) {
  const topTools = Array.isArray(s.top_tools) ? s.top_tools : [];
  const summary = {
    totalEntries: Number(counts.total_entries || 0),
    lastStepIndex: Number(s.last_step || 0),
    lastUpdatedAt: s.transcript_mtime || s.last_seen_at || null,
    userCount: Number(counts.user_count || 0),
    assistantReplyCount: Number(counts.assistant_count || 0),
    topTools,
    recentErrors: errRows,
    lastUserText: redactSecrets(s.last_user_text || ''),
    lastAssistantText: redactSecrets(s.last_assistant_text || ''),
  };
  const lines = [
    `driver=${s.driver}${s.workspace ? ` workspace=${s.workspace}` : ''}${s.git_branch ? ` branch=${s.git_branch}` : ''}`,
    `steps=${summary.totalEntries} last_step=${summary.lastStepIndex} updated=${summary.lastUpdatedAt || 'unknown'}`,
    `turns: user=${summary.userCount}, assistant=${summary.assistantReplyCount}`,
    topTools.length ? `tools: ${topTools.map((t) => `${t.name}(${t.count})`).join(', ')}` : 'tools: none',
    summary.lastUserText ? `last_user: ${summary.lastUserText}` : 'last_user: (none)',
    summary.lastAssistantText ? `last_assistant: ${summary.lastAssistantText}` : 'last_assistant: (none)',
    summary.recentErrors.length
      ? `errors: ${summary.recentErrors.map((er) => `#${er.step}(code=${er.exitCode}): ${er.snippet}`).join(' | ')}`
      : 'errors: none',
  ].join('\n');

  return {
    sessionId,
    mode: 'summary',
    source: 'pg',
    summary,
    wrapped: wrapUntrusted(lines, sessionId),
  };
}

async function cmdDoctor(flags) {
  const agyRoots = agyDriver.resolveAgyRoots();
  const existingAgyRoots = agyRoots.filter((r) => fs.existsSync(r));
  const isAcp = Boolean(process.env.ANTIGRAVITY_APP_DATA_DIR && !process.env.ANTIGRAVITY_CSRF_TOKEN);
  const claudeRoots = claudeDriver.resolveClaudeRoots();
  const existingClaudeRoots = claudeRoots.filter((r) => fs.existsSync(r));
  const pgConfigured = hasPgConfig();
  let pgStatus = { configured: pgConfigured, reachable: false, migrations: [], error: null };

  if (pgConfigured) {
    const client = createPgClient({ roleTag: 'doctor' });
    try {
      await client.connect();
      const ver = await client.query('SHOW server_version');
      const mig = await client
        .query('SELECT version FROM session_mesh.schema_migrations ORDER BY version')
        .catch(() => ({ rows: [] }));
      pgStatus = {
        configured: true,
        reachable: true,
        serverVersion: ver.rows[0]?.server_version || 'unknown',
        migrations: mig.rows.map((r) => r.version),
        error: null,
      };
    } catch (err) {
      pgStatus.error = err.message;
    } finally {
      await client.end().catch(() => {});
    }
  }

  const lsConvs = await agyDriver.listLiveConversations();
  const claudeBinRes = spawnSync(
    process.env.CLAUDE_BIN ||
      (fs.existsSync(path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'))
        ? path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')
        : 'claude'),
    ['--version'],
    { encoding: 'utf8', timeout: 3000, windowsHide: true },
  );

  const report = {
    node: process.version,
    platform: process.platform,
    callerEnv: {
      antigravity: Boolean(process.env.ANTIGRAVITY_CONVERSATION_ID),
      claudeCode: Boolean(process.env.CLAUDE_SESSION_ID),
    },
    postgresql: pgStatus,
    drivers: {
      antigravity: {
        rootExists: existingAgyRoots.length > 0,
        roots: existingAgyRoots,
        runtime: isAcp ? 'acp' : 'desktop',
        lsLiveReachable: Array.isArray(lsConvs),
        lsCount: Array.isArray(lsConvs) ? lsConvs.length : 0,
      },
      claudeCode: {
        rootExists: existingClaudeRoots.length > 0,
        roots: existingClaudeRoots,
        cliAvailable: claudeBinRes.status === 0,
        cliVersion: claudeBinRes.status === 0 ? String(claudeBinRes.stdout || '').trim() : null,
      },
    },
  };

  printOut(flags, report, [
    `Node       : ${report.node} (${report.platform})`,
    `PG17       : configured=${pgStatus.configured} reachable=${pgStatus.reachable}${pgStatus.serverVersion ? ` v${pgStatus.serverVersion}` : ''}${pgStatus.migrations.length ? ` migrations=[${pgStatus.migrations.join(',')}]` : ''}${pgStatus.error ? ` err=${pgStatus.error}` : ''}`,
    `Antigravity: root=${report.drivers.antigravity.rootExists} (${existingAgyRoots.length} root(s), runtime=${report.drivers.antigravity.runtime}) lsLive=${report.drivers.antigravity.lsLiveReachable} (${report.drivers.antigravity.lsCount} tabs)`,
    `Claude Code: root=${report.drivers.claudeCode.rootExists} (${existingClaudeRoots.length} root(s)) cli=${report.drivers.claudeCode.cliAvailable}${report.drivers.claudeCode.cliVersion ? ` (${report.drivers.claudeCode.cliVersion})` : ''}`,
  ]);
}

async function cmdInit(flags) {
  const sql = fs.readFileSync(MIGRATION_001, 'utf8');
  const client = createPgClient({ roleTag: 'init' });
  await client.connect();
  try {
    await client.query(sql);
    const mig = await client.query('SELECT version, applied_at FROM session_mesh.schema_migrations ORDER BY version');
    const cfg = resolvePgConfig();
    printOut(
      flags,
      { ok: true, configSource: cfg.source, migrations: mig.rows },
      [`Initialized session_mesh schema cleanly (${mig.rows.map((r) => r.version).join(', ')}).`],
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdSync(flags) {
  const owner = getCurrentOwner();
  const client = createPgClient({ roleTag: 'sync' });
  await client.connect();
  try {
    const summary = await syncAllSessionsToPg(client, {
      driver: flags.driver || 'all',
      limit: flags.limit || 50,
      filterPrefix: flags.conv || '',
      owner,
      includeLs: !flags.noLs,
    });
    printOut(
      flags,
      { ok: true, ...summary },
      [
        `Synced PG transcripts: discovered=${summary.discovered}, changed=${summary.synced}, unchanged=${summary.skipped}, new_steps=${summary.totalNewSteps}, errors=${summary.errors.length}`,
      ],
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdSearch(args, flags) {
  const query = args.join(' ').trim();
  if (!query) {
    throw new Error('Usage: session-mesh search "<query>" [--driver all|antigravity|claude-code] [--limit 15] [--no-sync] [--json]');
  }
  const limit = Math.max(1, Math.min(50, Number(flags.limit || 15)));
  const owner = getCurrentOwner();
  const driverFilter =
    flags.driver === 'agy' ? 'antigravity' : flags.driver === 'claude' ? 'claude-code' : flags.driver;

  const client = createPgClient({ roleTag: 'search' });
  await client.connect();
  try {
    if (!flags.noSync) {
      await syncAllSessionsToPg(client, {
        driver: driverFilter || 'all',
        limit: 50,
        owner,
        includeLs: !flags.noLs,
      });
    }

    const res = await client.query(
      `SELECT t.session_id, s.driver, t.step_index, t.role, t.tools, t.content, t.created_at,
              COALESCE(s.title, '') AS session_title,
              ts_rank_cd(t.search_tsv, plainto_tsquery('simple', $1)) AS rank
       FROM session_mesh.transcript_steps t
       JOIN session_mesh.sessions s ON s.session_id = t.session_id
       WHERE ($3::boolean OR s.owner = '' OR s.owner = $4)
         AND ($5::text = 'all' OR s.driver = $5)
         AND (
           t.search_tsv @@ plainto_tsquery('simple', $1)
           OR t.content ILIKE '%' || $1 || '%'
         )
       ORDER BY rank DESC, t.created_at DESC NULLS LAST, t.step_index DESC
       LIMIT $2`,
      [query, limit, Boolean(flags.all), owner, driverFilter || 'all'],
    );

    const hits = res.rows.map((r) => ({
      session_id: r.session_id,
      driver: r.driver,
      session_title: sanitizeTitle(r.session_title || r.session_id, { maxLen: 50 }),
      step_index: r.step_index,
      role: r.role,
      tools: r.tools || [],
      created_at: r.created_at,
      wrapped_snippet: wrapUntrusted(
        redactSecrets(String(r.content || '').slice(0, 320)),
        `${r.session_id}:step:${r.step_index}`,
      ),
    }));

    if (flags.json) {
      printOut(flags, { query, count: hits.length, hits }, []);
      return;
    }

    if (hits.length === 0) {
      console.log(`No matches in PG transcripts for "${query}".`);
      return;
    }

    for (const h of hits) {
      console.log(`${h.session_id.slice(0, 16)} | ${h.driver} | (${h.session_title}) #${h.step_index} [${h.role}]`);
      console.log(h.wrapped_snippet);
      console.log('');
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdSessions(flags) {
  const callerOwner = getCurrentOwner();
  const driverFilter =
    flags.driver === 'agy' ? 'antigravity' : flags.driver === 'claude' ? 'claude-code' : flags.driver;
  const byId = new Map();

  const discovered = await discoverAllSessions({
    driver: driverFilter || 'all',
    limit: flags.limit || 50,
    includeLs: !flags.noLs,
  });

  for (const d of discovered) {
    byId.set(d.sessionId, {
      session_id: d.sessionId,
      driver: d.driver,
      external_id: d.externalId,
      short_id: `${d.sessionId.split(':')[0]}:${d.externalId.slice(0, 8)}`,
      title: sanitizeTitle(d.title || d.externalId.slice(0, 8), { maxLen: 55 }),
      run_state: d.runState || 'IDLE',
      workspace: d.workspace || '',
      git_branch: d.gitBranch || '',
      unread_count: 0,
      last_activity: '',
      capabilities: d.capabilities,
      sources: ['local'],
    });
  }

  let dbError = null;
  if (hasPgConfig()) {
    const client = createPgClient({ roleTag: 'sessions' });
    try {
      await client.connect();
      if (!flags.noSync) {
        await syncAllSessionsToPg(client, {
          driver: driverFilter || 'all',
          limit: flags.limit || 50,
          owner: callerOwner,
          includeLs: !flags.noLs,
        });
      }
      const res = await client.query(
        `SELECT s.session_id, s.driver, s.external_id, s.owner, s.workspace, s.git_branch,
                s.title, s.run_state, s.last_seen_at, s.last_user_text, s.last_assistant_text,
                (SELECT COUNT(*)::int FROM session_mesh.messages m WHERE m.to_session = s.session_id AND m.acked_at IS NULL) AS unread_count
         FROM session_mesh.sessions s
         WHERE ($1::boolean OR s.owner = '' OR s.owner = $2)
           AND ($3::text = 'all' OR s.driver = $3)
         ORDER BY COALESCE(s.transcript_mtime, s.last_seen_at) DESC
         LIMIT $4`,
        [Boolean(flags.all), callerOwner, driverFilter || 'all', Math.max(1, Number(flags.limit || 50))],
      );
      for (const r of res.rows) {
        const prefix = r.driver === 'claude-code' ? 'claude' : r.driver === 'antigravity' ? 'agy' : r.driver;
        const existing = byId.get(r.session_id) || {
          session_id: r.session_id,
          driver: r.driver,
          external_id: r.external_id,
          short_id: `${prefix}:${r.external_id.slice(0, 8)}`,
          title: sanitizeTitle(r.title || r.external_id.slice(0, 8), { maxLen: 55 }),
          run_state: r.run_state || 'SYNCED',
          workspace: r.workspace || '',
          git_branch: r.git_branch || '',
          unread_count: 0,
          last_activity: '',
          capabilities: r.driver === 'claude-code' ? claudeDriver.CAPABILITIES : agyDriver.CAPABILITIES,
          sources: [],
        };
        if (r.title && existing.title === existing.external_id.slice(0, 8)) {
          existing.title = sanitizeTitle(r.title, { maxLen: 55 });
        }
        if (r.workspace) existing.workspace = r.workspace;
        if (r.git_branch) existing.git_branch = r.git_branch;
        existing.unread_count = Number(r.unread_count || 0);
        const rawActivity = r.last_assistant_text || r.last_user_text || '';
        existing.last_activity = sanitizeTitle(rawActivity, { maxLen: 80 });
        if (!existing.sources.includes('pg')) existing.sources.push('pg');
        byId.set(r.session_id, existing);
      }
    } catch (err) {
      dbError = err.message;
    } finally {
      await client.end().catch(() => {});
    }
  }

  const sessions = Array.from(byId.values());
  const lines = sessions.map((s) => {
    const act = s.last_activity ? ` — ${s.last_activity}` : '';
    const promptFlag = s.capabilities?.canPromptDirect ? 'prompt' : 'mailbox';
    return `${s.short_id.padEnd(16)} | ${s.run_state.padEnd(17)} | ${promptFlag.padEnd(7)} | unread=${s.unread_count} | [${s.sources.join('+')}] | ${s.title}${act}`;
  });
  if (dbError) lines.push(`(PG note: ${dbError})`);
  else if (!hasPgConfig()) lines.push('(PG not initialized — showing live local session discovery only)');

  printOut(flags, { count: sessions.length, dbError, sessions }, lines.length ? lines : ['No sessions found.']);
}

async function cmdPeek(args, flags) {
  const ref = args[0];
  if (!ref) {
    throw new Error('Usage: session-mesh peek <session_id|prefix> [--summary|--steps N] [--disk] [--json]');
  }
  const mode = flags.steps > 0 ? 'steps' : 'summary';

  if (!flags.disk && hasPgConfig()) {
    const owner = getCurrentOwner();
    const client = createPgClient({ roleTag: 'peek' });
    try {
      await client.connect();
      const desc = await resolveSessionDescriptor(ref, { client, includeLs: !flags.noLs });
      if (desc.capabilities?.canSync) {
        try {
          await syncOneSessionToPg(client, desc, { owner });
        } catch {
          // Serve existing PG data if file vanished
        }
      }

      const sessRes = await client.query('SELECT * FROM session_mesh.sessions WHERE session_id = $1', [desc.sessionId]);
      if (sessRes.rows.length > 0) {
        if (mode === 'steps') {
          const stepLimit = Math.max(1, Number(flags.steps || 10));
          const stepsRes = await client.query(
            `SELECT step_index, role, tools, exit_code, content, created_at
             FROM session_mesh.transcript_steps
             WHERE session_id = $1 AND role IN ('user', 'assistant')
             ORDER BY step_index DESC
             LIMIT $2`,
            [desc.sessionId, stepLimit],
          );
          const ordered = stepsRes.rows.reverse();
          const maxBytes = 6144;
          const kept = [];
          let used = 0;
          for (let i = ordered.length - 1; i >= 0; i--) {
            const r = ordered[i];
            const text = redactSecrets(String(r.content || '').slice(0, 350));
            const item = { step: r.step_index, role: r.role, tools: r.tools || [], at: r.created_at, text };
            const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
            if (used + bytes > maxBytes && kept.length > 0) break;
            kept.unshift(item);
            used += bytes;
          }
          const rendered = kept
            .map((v) => `#${v.step} [${v.role}]${v.tools?.length ? ` [tools: ${v.tools.join(', ')}]` : ''} ${v.text}`)
            .join('\n');
          const out = {
            sessionId: desc.sessionId,
            mode: 'steps',
            source: 'pg',
            steps: kept,
            wrapped: wrapUntrusted(rendered || '(no visible steps in PG yet)', desc.sessionId),
          };
          if (flags.json) console.log(toAsciiJson(out));
          else console.log(out.wrapped);
          return;
        }

        const countsRes = await client.query(
          `SELECT
             COUNT(*)::int AS total_entries,
             COUNT(*) FILTER (WHERE role = 'user')::int AS user_count,
             COUNT(*) FILTER (WHERE role = 'assistant')::int AS assistant_count
           FROM session_mesh.transcript_steps WHERE session_id = $1`,
          [desc.sessionId],
        );
        const errRes = await client.query(
          `SELECT step_index AS step, exit_code AS "exitCode", content AS snippet
           FROM session_mesh.transcript_steps
           WHERE session_id = $1 AND role = 'error'
           ORDER BY step_index DESC LIMIT 3`,
          [desc.sessionId],
        );
        const out = formatPgSummaryOutput(
          desc.sessionId,
          sessRes.rows[0],
          countsRes.rows[0] || {},
          errRes.rows.reverse(),
        );
        if (flags.json) console.log(toAsciiJson(out));
        else console.log(out.wrapped);
        return;
      }
    } finally {
      await client.end().catch(() => {});
    }
  }

  const desc = await resolveSessionDescriptor(ref, { includeLs: !flags.noLs });
  const snap = readDriverSnapshot(desc, {
    mode,
    stepsLimit: flags.steps > 0 ? flags.steps : 10,
  });
  if (flags.json) console.log(toAsciiJson(snap));
  else console.log(snap.wrapped);
}

async function cmdPrompt(args, flags) {
  const ref = args[0];
  let promptText = '';
  if (flags.file) {
    promptText = fs.readFileSync(path.resolve(flags.file), 'utf8').trim();
  } else {
    promptText = args.slice(1).join(' ').trim();
  }
  if (!ref || !promptText) {
    throw new Error('Usage: session-mesh prompt <session_id|prefix> [--file path] [--permission-mode plan|acceptEdits] [--cwd dir] "<text>"');
  }

  let client = null;
  if (hasPgConfig()) {
    client = createPgClient({ roleTag: 'prompt' });
    await client.connect().catch(() => {
      client = null;
    });
  }
  try {
    const desc = await resolveSessionDescriptor(ref, { client, includeLs: !flags.noLs });
    const res = await promptDriverSession(desc, promptText, {
      cwd: flags.cwd || desc.workspace || '',
      permissionMode: flags.permissionMode || 'plan',
      timeoutSec: flags.timeout || 180,
    });
    const safeReply = wrapUntrusted(redactSecrets(res.result), `${desc.sessionId}:prompt_reply`);
    if (flags.json) {
      printOut(flags, { ...res, wrapped_result: safeReply }, []);
    } else {
      console.log(`Prompted ${desc.sessionId} (${res.durationMs}ms):`);
      console.log(safeReply);
    }
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

async function cmdRegister(flags) {
  const caller = requireCallerIdentity(flags);
  const owner = getCurrentOwner();
  const workspace = flags.workspace || process.cwd();
  let title = flags.title;
  let runState = 'RUN_STATE_RUNNING';

  if (!title && caller.driver === 'antigravity') {
    const conv = await agyDriver.getLiveConversation(caller.externalId);
    title = conv?.annotations?.title || conv?.state?.summary || '';
    if (conv?.state?.runState) runState = conv.state.runState;
  }
  const safeTitle = sanitizeTitle(title || caller.externalId.slice(0, 8), { maxLen: 120 });

  const client = createPgClient({ roleTag: 'reg', sessionId: caller.sessionId });
  await client.connect();
  try {
    const res = await client.query(
      `INSERT INTO session_mesh.sessions (session_id, driver, external_id, owner, workspace, title, run_state, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (session_id) DO UPDATE SET
         owner = CASE WHEN EXCLUDED.owner <> '' THEN EXCLUDED.owner ELSE session_mesh.sessions.owner END,
         workspace = CASE WHEN EXCLUDED.workspace <> '' THEN EXCLUDED.workspace ELSE session_mesh.sessions.workspace END,
         title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE session_mesh.sessions.title END,
         run_state = CASE WHEN EXCLUDED.run_state <> '' THEN EXCLUDED.run_state ELSE session_mesh.sessions.run_state END,
         last_seen_at = now()
       RETURNING session_id, driver, owner, workspace, title, run_state, last_seen_at`,
      [caller.sessionId, caller.driver, caller.externalId, owner, workspace, safeTitle, runState],
    );
    printOut(
      flags,
      { ok: true, session: res.rows[0] },
      [`Registered ${caller.sessionId} (${safeTitle}) [owner=${owner}]`],
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdSend(args, flags) {
  const caller = requireCallerIdentity(flags);
  if (!flags.to) {
    throw new Error('Usage: session-mesh send --to <session_id|prefix> [--kind fyi|ask|reply|task] [--send-key KEY] [--reply-to ID] [--file path] "<body>"');
  }
  const kind = String(flags.kind || 'ask').toLowerCase();
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Invalid --kind '${kind}'. Expected: fyi, ask, reply, task.`);
  }

  let body = '';
  if (flags.file) {
    body = fs.readFileSync(path.resolve(flags.file), 'utf8').trim();
  } else if (args[0] === '-') {
    body = fs.readFileSync(0, 'utf8').trim();
  } else {
    body = args.join(' ').trim();
  }
  if (!body) throw new Error('Message body cannot be empty.');
  if (body.length > 4000) throw new Error(`Message body exceeds 4000 chars (got ${body.length}).`);

  const owner = getCurrentOwner();
  const client = createPgClient({ roleTag: 'send', sessionId: caller.sessionId });
  await client.connect();
  try {
    const target = await resolveSessionDescriptor(flags.to, { client, includeLs: !flags.noLs });
    if (target.sessionId === caller.sessionId) {
      throw new Error('Refusing self-targeted message.');
    }

    await client.query('BEGIN');
    await client.query(
      `INSERT INTO session_mesh.sessions (session_id, driver, external_id, owner, last_seen_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (session_id) DO UPDATE SET last_seen_at = now()`,
      [caller.sessionId, caller.driver, caller.externalId, owner],
    );
    await client.query(
      `INSERT INTO session_mesh.sessions (session_id, driver, external_id, owner, title, workspace, source_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (session_id) DO NOTHING`,
      [
        target.sessionId,
        target.driver,
        target.externalId,
        owner,
        sanitizeTitle(target.title || target.externalId.slice(0, 8), { maxLen: 120 }),
        target.workspace || '',
        target.sourcePath || '',
      ],
    );

    let hop = 0;
    if (flags.replyTo) {
      const parent = await client.query('SELECT id, hop FROM session_mesh.messages WHERE id = $1', [flags.replyTo]);
      if (parent.rows.length === 0) throw new Error(`--reply-to message #${flags.replyTo} not found.`);
      hop = Number(parent.rows[0].hop) + 1;
      if (hop > 3) throw new Error(`Hop limit exceeded (hop=${hop} > 3).`);
    }

    const sendKey = flags.sendKey || null;
    let row = null;
    let deduplicated = false;

    if (sendKey) {
      const ins = await client.query(
        `INSERT INTO session_mesh.messages (from_session, to_session, send_key, kind, reply_to, hop, body)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (from_session, to_session, send_key) WHERE send_key IS NOT NULL DO NOTHING
         RETURNING id, from_session, to_session, kind, hop, created_at`,
        [caller.sessionId, target.sessionId, sendKey, kind, flags.replyTo || null, hop, body],
      );
      if (ins.rows.length > 0) row = ins.rows[0];
      else {
        deduplicated = true;
        const ex = await client.query(
          `SELECT id, from_session, to_session, kind, hop, created_at
           FROM session_mesh.messages
           WHERE from_session = $1 AND to_session = $2 AND send_key = $3`,
          [caller.sessionId, target.sessionId, sendKey],
        );
        row = ex.rows[0];
      }
    } else {
      const ins = await client.query(
        `INSERT INTO session_mesh.messages (from_session, to_session, kind, reply_to, hop, body)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, from_session, to_session, kind, hop, created_at`,
        [caller.sessionId, target.sessionId, kind, flags.replyTo || null, hop, body],
      );
      row = ins.rows[0];
    }

    await client.query('COMMIT');
    printOut(
      flags,
      { ok: true, deduplicated, message: row },
      [`${deduplicated ? 'Deduplicated' : 'Sent'} #${row.id} (${row.kind}, hop=${row.hop}) ${caller.sessionId} -> ${target.sessionId}`],
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdInbox(flags) {
  const caller = requireCallerIdentity(flags);
  const client = createPgClient({ roleTag: 'inbox', sessionId: caller.sessionId });
  await client.connect();
  try {
    if (flags.count) {
      const res = await client.query(
        'SELECT COUNT(*)::int AS count FROM session_mesh.messages WHERE to_session = $1 AND acked_at IS NULL',
        [caller.sessionId],
      );
      const count = Number(res.rows[0]?.count || 0);
      printOut(flags, { session_id: caller.sessionId, count }, [`unread=${count}`]);
      return;
    }

    const where = flags.all ? 'm.to_session = $1' : 'm.to_session = $1 AND m.acked_at IS NULL';
    const res = await client.query(
      `SELECT m.id, m.from_session, m.kind, m.reply_to, m.hop, m.body, m.created_at, m.acked_at,
              COALESCE(s.title, '') AS from_title
       FROM session_mesh.messages m
       LEFT JOIN session_mesh.sessions s ON s.session_id = m.from_session
       WHERE ${where}
       ORDER BY m.id ASC
       LIMIT 30`,
      [caller.sessionId],
    );

    const items = res.rows.map((r) => ({
      id: Number(r.id),
      from_session: r.from_session,
      from_title: sanitizeTitle(r.from_title || r.from_session, { maxLen: 60 }),
      kind: r.kind,
      reply_to: r.reply_to ? Number(r.reply_to) : null,
      hop: r.hop,
      created_at: r.created_at,
      acked_at: r.acked_at,
      wrapped_body: wrapUntrusted(redactSecrets(r.body), `msg:${r.id}:${r.from_session}`),
    }));

    if (flags.json) {
      printOut(flags, { session_id: caller.sessionId, count: items.length, messages: items }, []);
      return;
    }
    if (items.length === 0) {
      console.log('Inbox empty.');
      return;
    }
    for (const item of items) {
      console.log(`#${item.id} [${item.kind} hop=${item.hop}] from=${item.from_session} (${item.from_title})`);
      console.log(item.wrapped_body);
      console.log('');
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdAck(args, flags) {
  const caller = requireCallerIdentity(flags);
  const ids = args.map((a) => Number(a)).filter((n) => Number.isInteger(n) && n > 0);
  if (ids.length === 0) throw new Error('Usage: session-mesh ack <message_id> [<message_id> ...]');

  const client = createPgClient({ roleTag: 'ack', sessionId: caller.sessionId });
  await client.connect();
  try {
    const res = await client.query(
      `UPDATE session_mesh.messages
       SET acked_at = COALESCE(acked_at, now())
       WHERE id = ANY($1::bigint[]) AND to_session = $2
       RETURNING id, acked_at`,
      [ids, caller.sessionId],
    );
    const ackedIds = res.rows.map((r) => Number(r.id));
    printOut(
      flags,
      { ok: true, ackedIds },
      [`Acknowledged ${ackedIds.length} message(s): ${ackedIds.join(', ') || 'none matched'}`],
    );
  } finally {
    await client.end().catch(() => {});
  }
}

export async function claimUnnotifiedMessages(client, sessionId) {
  const res = await client.query(
    `WITH picked AS (
       SELECT id
       FROM session_mesh.messages
       WHERE to_session = $1
         AND acked_at IS NULL
         AND notified_at IS NULL
         AND kind <> 'fyi'
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED
     )
     UPDATE session_mesh.messages m
     SET notified_at = now()
     FROM picked
     WHERE m.id = picked.id
     RETURNING m.id, m.from_session, m.kind, m.created_at,
       COALESCE((SELECT s.title FROM session_mesh.sessions s WHERE s.session_id = m.from_session), '') AS from_title`,
    [sessionId],
  );
  return res.rows.map((r) => ({
    id: Number(r.id),
    from_session: r.from_session,
    from_title: sanitizeTitle(r.from_title || r.from_session, { maxLen: 60 }),
    kind: r.kind,
    created_at: r.created_at,
  }));
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function cmdWatch(flags) {
  const caller = requireCallerIdentity(flags);
  const maxMs = Math.max(5_000, Number(flags.maxHours || 12) * 3600 * 1000);
  const deadline = Date.now() + maxMs;
  const startParentPid = process.ppid;
  let backoffMs = 1000;

  while (Date.now() < deadline) {
    if (!isPidAlive(startParentPid)) {
      throw new Error(`Parent shell PID ${startParentPid} exited; stopping watch.`);
    }
    const client = createPgClient({
      roleTag: 'watch',
      sessionId: caller.sessionId,
      statementTimeoutMs: 0,
      idleInTxTimeoutMs: 10000,
    });
    let locked = false;
    try {
      await client.connect();
      const lockRes = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [caller.sessionId]);
      if (!lockRes.rows[0]?.ok) {
        throw new Error(`Another session-mesh watch is already active for ${caller.sessionId}.`);
      }
      locked = true;
      backoffMs = 1000;

      // LISTEN before initial scan so notifications arriving mid-scan are never missed.
      await client.query('LISTEN session_mesh');

      const immediate = await claimUnnotifiedMessages(client, caller.sessionId);
      if (immediate.length > 0) {
        emitWatchResult(flags, caller.sessionId, immediate);
        return;
      }

      const found = await new Promise((resolve, reject) => {
        let settled = false;
        let checking = false;
        const finish = (err, msgs) => {
          if (settled) return;
          settled = true;
          clearInterval(parentCheck);
          clearTimeout(maxTimer);
          client.removeListener('notification', onNotify);
          client.removeListener('error', onErr);
          client.removeListener('end', onEnd);
          if (err) reject(err);
          else resolve(msgs);
        };
        const checkAndFinish = async () => {
          if (settled || checking) return;
          checking = true;
          try {
            const msgs = await claimUnnotifiedMessages(client, caller.sessionId);
            if (msgs.length > 0) finish(null, msgs);
          } catch (e) {
            finish(e);
          } finally {
            checking = false;
          }
        };
        const onNotify = (msg) => {
          const payload = String(msg?.payload || '');
          if (payload.startsWith(`${caller.sessionId}:`) || payload === caller.sessionId) {
            void checkAndFinish();
          }
        };
        const onErr = (err) => finish(err);
        const onEnd = () => finish(new Error('PostgreSQL connection ended unexpectedly'));

        const maxTimer = setTimeout(() => finish(null, null), Math.max(1000, deadline - Date.now()));
        const parentCheck = setInterval(() => {
          if (!isPidAlive(startParentPid)) {
            finish(new Error(`Parent shell PID ${startParentPid} exited; stopping watch.`));
          }
        }, 15_000);

        client.on('notification', onNotify);
        client.on('error', onErr);
        client.on('end', onEnd);
      });

      if (Array.isArray(found) && found.length > 0) {
        emitWatchResult(flags, caller.sessionId, found);
        return;
      }
      printOut(
        flags,
        { session_id: caller.sessionId, count: 0, timed_out: true, messages: [] },
        ['Watch reached max duration with 0 unread waking messages.'],
      );
      return;
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('already active') || msg.includes('Parent shell PID') || err instanceof MissingDbConfigError) {
        throw err;
      }
      await SLEEP(backoffMs);
      backoffMs = Math.min(30_000, backoffMs * 2);
    } finally {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [caller.sessionId]).catch(() => {});
      await client.end().catch(() => {});
    }
  }
}

function emitWatchResult(flags, sessionId, messages) {
  const lines = [
    `[session-mesh] ${messages.length} new waking message(s) for ${sessionId} (run 'session-mesh inbox' to read & 'session-mesh ack <id>' after handling):`,
    ...messages.map((m) => `  #${m.id} [${m.kind}] from=${m.from_session} (${m.from_title}) at=${m.created_at}`),
  ];
  printOut(flags, { session_id: sessionId, count: messages.length, messages }, lines);
}

async function cmdLock(args, flags) {
  const caller = requireCallerIdentity(flags);
  const resource = args[0];
  if (!resource) {
    throw new Error('Usage: session-mesh lock <resource> [--ttl 1800] [--note "..."] | session-mesh lock <resource> --renew --fence N');
  }
  const ttl = Math.max(10, Math.min(86400, Number(flags.ttl || 1800)));

  const client = createPgClient({ roleTag: 'lock', sessionId: caller.sessionId });
  await client.connect();
  try {
    if (flags.renew) {
      if (!Number.isInteger(flags.fence) || flags.fence <= 0) throw new Error('--renew requires a valid --fence <number>.');
      const res = await client.query(
        `UPDATE session_mesh.leases
         SET expires_at = now() + ($4::text || ' seconds')::interval, updated_at = now()
         WHERE resource = $1 AND holder = $2 AND fence = $3 AND expires_at >= now()
         RETURNING resource, holder, fence, expires_at, note`,
        [resource, caller.sessionId, flags.fence, String(ttl)],
      );
      if (res.rows.length === 0) throw new Error(`Failed to renew lease '${resource}' (expired, wrong holder, or fence mismatch).`);
      printOut(flags, { ok: true, lease: res.rows[0] }, [`Renewed lease '${resource}' fence=${res.rows[0].fence}`]);
      return;
    }

    const res = await client.query(
      `INSERT INTO session_mesh.leases (resource, holder, fence, expires_at, note, updated_at)
       VALUES ($1, $2, nextval('session_mesh.lease_fence_seq'), now() + ($3::text || ' seconds')::interval, $4, now())
       ON CONFLICT (resource) DO UPDATE SET
         holder = EXCLUDED.holder, fence = EXCLUDED.fence, expires_at = EXCLUDED.expires_at,
         note = CASE WHEN EXCLUDED.note <> '' THEN EXCLUDED.note ELSE session_mesh.leases.note END,
         updated_at = now()
       WHERE session_mesh.leases.expires_at < now() OR session_mesh.leases.holder = EXCLUDED.holder
       RETURNING resource, holder, fence, expires_at, note`,
      [resource, caller.sessionId, String(ttl), sanitizeTitle(flags.note, { maxLen: 160 })],
    );

    if (res.rows.length === 0) {
      const cur = await client.query('SELECT resource, holder, fence, expires_at FROM session_mesh.leases WHERE resource = $1', [resource]);
      const o = cur.rows[0];
      throw new Error(`Resource '${resource}' is held by ${o?.holder} (fence=${o?.fence}, expires=${o?.expires_at}).`);
    }
    printOut(flags, { ok: true, lease: res.rows[0] }, [`Acquired lease '${resource}' fence=${res.rows[0].fence} ttl=${ttl}s`]);
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdUnlock(args, flags) {
  const caller = requireCallerIdentity(flags);
  const resource = args[0];
  if (!resource || !Number.isInteger(flags.fence) || flags.fence <= 0) {
    throw new Error('Usage: session-mesh unlock <resource> --fence <number>');
  }
  const client = createPgClient({ roleTag: 'unlock', sessionId: caller.sessionId });
  await client.connect();
  try {
    const res = await client.query(
      `DELETE FROM session_mesh.leases WHERE resource = $1 AND holder = $2 AND fence = $3 RETURNING resource, holder, fence`,
      [resource, caller.sessionId, flags.fence],
    );
    if (res.rows.length === 0) throw new Error(`Unlock failed for '${resource}' (not found, wrong holder, or fence mismatch).`);
    printOut(flags, { ok: true, released: res.rows[0] }, [`Released lease '${resource}' (fence=${flags.fence}).`]);
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdLocks(flags) {
  const client = createPgClient({ roleTag: 'locks' });
  await client.connect();
  try {
    const res = await client.query(
      `SELECT l.resource, l.holder, l.fence, l.expires_at, l.note, COALESCE(s.title, '') AS holder_title
       FROM session_mesh.leases l
       LEFT JOIN session_mesh.sessions s ON s.session_id = l.holder
       WHERE l.expires_at >= now()
       ORDER BY l.updated_at DESC`,
    );
    const lines = res.rows.map(
      (r) => `${r.resource} | holder=${r.holder} (${sanitizeTitle(r.holder_title, { maxLen: 40 })}) | fence=${r.fence} | expires=${r.expires_at}`,
    );
    printOut(flags, { count: res.rows.length, leases: res.rows }, lines.length ? lines : ['No active leases.']);
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdPause(paused, flags) {
  const client = createPgClient({ roleTag: 'ctrl' });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO session_mesh.control (id, paused, updated_at)
       VALUES (true, $1, now())
       ON CONFLICT (id) DO UPDATE SET paused = EXCLUDED.paused, updated_at = now()`,
      [paused],
    );
    printOut(flags, { ok: true, paused }, [`session-mesh paused=${paused}`]);
  } finally {
    await client.end().catch(() => {});
  }
}

async function cmdGc(flags) {
  const client = createPgClient({ roleTag: 'gc' });
  await client.connect();
  try {
    const exp = await client.query('DELETE FROM session_mesh.leases WHERE expires_at < now() RETURNING resource');
    const backends = await client.query(
      `SELECT pid, application_name FROM pg_stat_activity WHERE application_name LIKE 'sessionmesh:%' AND pid <> pg_backend_pid()`,
    );
    const terminated = [];
    for (const row of backends.rows) {
      const m = String(row.application_name || '').match(/:(\d+)$/);
      const osPid = m ? Number(m[1]) : 0;
      if (osPid > 0 && !isPidAlive(osPid)) {
        const term = await client.query('SELECT pg_terminate_backend($1) AS ok', [row.pid]).catch(() => null);
        if (term?.rows[0]?.ok) terminated.push({ pgPid: row.pid, clientOsPid: osPid, app: row.application_name });
      }
    }
    printOut(
      flags,
      { ok: true, expiredLeasesRemoved: exp.rowCount || 0, terminatedBackends: terminated },
      [`GC complete: removed ${exp.rowCount || 0} expired lease(s), terminated ${terminated.length} orphan PG backend(s).`],
    );
  } finally {
    await client.end().catch(() => {});
  }
}

function printHelp() {
  console.log(`session-mesh — Multi-agent PostgreSQL 17 session index, FTS, mailbox & prompt CLI

Usage:
  session-mesh doctor [--json]
  session-mesh init [--json]
  session-mesh sessions [--driver all|antigravity|claude-code] [--no-sync] [--all] [--no-ls] [--limit 50] [--json]
  session-mesh sync [--driver all|antigravity|claude-code] [--conv <id|prefix>] [--limit 50] [--no-ls] [--json]
  session-mesh search "<query>" [--driver all|antigravity|claude-code] [--limit 15] [--no-sync] [--all] [--json]
  session-mesh peek <session_id|prefix> [--summary|--steps N] [--disk] [--json]
  session-mesh prompt <session_id|prefix> [--file path] [--permission-mode plan|acceptEdits] [--cwd dir] "<text>" [--json]
  session-mesh register [--title "..."] [--workspace "..."] [--json]
  session-mesh send --to <session_id|prefix> [--kind fyi|ask|reply|task] [--send-key KEY] [--reply-to ID] [--file path] "<body>" [--json]
  session-mesh inbox [--count] [--all] [--json]
  session-mesh ack <id> [<id> ...] [--json]
  session-mesh watch [--max-hours 12] [--json]
  session-mesh lock <resource> [--ttl 1800] [--note "..."] [--json]
  session-mesh lock <resource> --renew --fence <n> [--ttl 1800] [--json]
  session-mesh unlock <resource> --fence <n> [--json]
  session-mesh locks [--json]
  session-mesh pause | resume | gc [--json]`);
}

async function main() {
  const { command, args, flags } = parseCli(process.argv.slice(2));
  switch (command) {
    case 'doctor': await cmdDoctor(flags); break;
    case 'init': await cmdInit(flags); break;
    case 'sessions': await cmdSessions(flags); break;
    case 'sync': await cmdSync(flags); break;
    case 'search': await cmdSearch(args, flags); break;
    case 'peek': await cmdPeek(args, flags); break;
    case 'prompt': await cmdPrompt(args, flags); break;
    case 'register': await cmdRegister(flags); break;
    case 'send': await cmdSend(args, flags); break;
    case 'inbox': await cmdInbox(flags); break;
    case 'ack': await cmdAck(args, flags); break;
    case 'watch': await cmdWatch(flags); break;
    case 'lock': await cmdLock(args, flags); break;
    case 'unlock': await cmdUnlock(args, flags); break;
    case 'locks': await cmdLocks(flags); break;
    case 'pause': await cmdPause(true, flags); break;
    case 'resume': await cmdPause(false, flags); break;
    case 'gc': await cmdGc(flags); break;
    case 'help': printHelp(); break;
    default: throw new Error(`Unknown command '${command}'. Run 'session-mesh help'.`);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
