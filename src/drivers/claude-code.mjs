import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clipText,
  readFileIncrementalSafe,
  readFileSafeFull,
} from '../fs-safe.mjs';
import { redactSecrets } from '../redactor.mjs';
import { formatStepsSnapshot } from './antigravity.mjs';

export const DRIVER_NAME = 'claude-code';
export const DRIVER_PREFIX = 'claude:';
export const CAPABILITIES = Object.freeze({
  canListLive: false,
  canSync: true,
  canPromptDirect: true,
});

const VALID_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function resolveClaudeRoot(env = process.env) {
  if (env.SESSION_MESH_CLAUDE_ROOT) {
    return path.resolve(env.SESSION_MESH_CLAUDE_ROOT);
  }
  return path.join(os.homedir(), '.claude', 'projects');
}

export function resolveClaudeRoots(env = process.env) {
  if (env.SESSION_MESH_CLAUDE_ROOT) {
    return [path.resolve(env.SESSION_MESH_CLAUDE_ROOT)];
  }
  const seen = new Set();
  const roots = [];
  const pushRoot = (candidate) => {
    const resolved = path.resolve(candidate);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(resolved);
  };

  pushRoot(path.join(os.homedir(), '.claude', 'projects'));

  const poolDir = env.GREEN_POOL_DIR
    ? path.resolve(env.GREEN_POOL_DIR)
    : path.join(os.homedir(), '.cache', 'war-room');
  const pooledAccountsDir = path.join(poolDir, 'claude-accounts');
  if (fs.existsSync(pooledAccountsDir)) {
    try {
      const entries = fs
        .readdirSync(pooledAccountsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const acctPath = path.join(pooledAccountsDir, entry.name);
        if (fs.lstatSync(acctPath).isSymbolicLink()) continue;
        const projPath = path.join(acctPath, 'projects');
        if (!fs.existsSync(projPath)) continue;
        if (fs.lstatSync(projPath).isSymbolicLink()) continue;
        pushRoot(projPath);
      }
    } catch {
      // ignore unreadable pool dir
    }
  }
  return roots;
}

function derivePooledConfigDir(rootDir, env = process.env) {
  const poolDir = env.GREEN_POOL_DIR
    ? path.resolve(env.GREEN_POOL_DIR)
    : path.join(os.homedir(), '.cache', 'war-room');
  const accountsRoot = path.join(poolDir, 'claude-accounts');
  const rel = path.relative(accountsRoot, path.resolve(rootDir));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return path.dirname(path.resolve(rootDir));
  }
  return null;
}

export function getExcludeTerms(env = process.env) {
  const raw = String(env.SESSION_MESH_CLAUDE_EXCLUDE || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function isExcludedPath(nameOrPath, excludeTerms) {
  if (!excludeTerms.length) return false;
  const lower = String(nameOrPath || '').toLowerCase();
  return excludeTerms.some((term) => lower.includes(term));
}

function extractUserBlockText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join('\n').trim();
}

export function parseClaudeEntries(
  entries,
  { env = process.env, maxContentChars = 1000, stepBase = 0 } = {},
) {
  const steps = [];
  const metadata = { title: '', workspace: '', gitBranch: '', lastPrompt: '' };
  let nextStep = Number(stepBase || 0);

  for (const e of entries) {
    if (e.cwd && !metadata.workspace) metadata.workspace = String(e.cwd);
    if (e.gitBranch) metadata.gitBranch = String(e.gitBranch);

    if (e.type === 'custom-title' && typeof e.customTitle === 'string' && e.customTitle.trim()) {
      metadata.title = e.customTitle.trim();
      continue;
    }
    if (e.type === 'last-prompt' && typeof e.lastPrompt === 'string' && e.lastPrompt.trim()) {
      metadata.lastPrompt = e.lastPrompt.trim();
      continue;
    }

    if (e.isSidechain === true || e.isMeta === true) continue;
    const createdAt = typeof e.timestamp === 'string' && e.timestamp ? e.timestamp : null;

    if (e.type === 'user') {
      const text = extractUserBlockText(e.message?.content);
      const clean = clipText(redactSecrets(text, { env }), maxContentChars);
      if (clean) {
        nextStep++;
        steps.push({
          step_index: nextStep,
          role: 'user',
          tools: [],
          exit_code: null,
          content: clean,
          created_at: createdAt,
        });
      }
    } else if (e.type === 'assistant') {
      const rawContent = e.message?.content;
      const tools = [];
      let text = '';
      if (typeof rawContent === 'string') {
        text = rawContent;
      } else if (Array.isArray(rawContent)) {
        const textParts = [];
        for (const block of rawContent) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
            tools.push(block.name);
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            textParts.push(block.text.trim());
          }
          // Strip block.type === 'thinking' and tool_use.input intentionally
        }
        text = textParts.join('\n');
      }
      const clean = clipText(redactSecrets(text, { env }), maxContentChars);
      if (clean || tools.length > 0) {
        nextStep++;
        steps.push({
          step_index: nextStep,
          role: 'assistant',
          tools,
          exit_code: null,
          content: clean,
          created_at: createdAt,
        });
      }
    }
  }

  if (!metadata.title && metadata.lastPrompt) {
    metadata.title = metadata.lastPrompt;
  }
  return { steps, metadata };
}

export function discoverClaudeSessions({ limit = 50, filterPrefix = '', env = process.env } = {}) {
  const rootDirs = resolveClaudeRoots(env);
  const excludes = getExcludeTerms(env);
  const byId = new Map();

  for (const rootDir of rootDirs) {
    if (!fs.existsSync(rootDir)) continue;
    const configDir = derivePooledConfigDir(rootDir, env);
    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const proj of projectDirs) {
      if (!proj.isDirectory()) continue;
      if (isExcludedPath(proj.name, excludes)) continue;
      const projPath = path.join(rootDir, proj.name);
      try {
        if (fs.lstatSync(projPath).isSymbolicLink()) continue;
        const files = fs.readdirSync(projPath, { withFileTypes: true });
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const externalId = f.name.slice(0, -'.jsonl'.length);
          if (!VALID_ID_RE.test(externalId)) continue;
          if (
            filterPrefix &&
            !externalId.toLowerCase().startsWith(filterPrefix.toLowerCase()) &&
            !`${DRIVER_PREFIX}${externalId}`.toLowerCase().startsWith(filterPrefix.toLowerCase())
          ) {
            continue;
          }
          const sourcePath = path.join(projPath, f.name);
          const st = fs.lstatSync(sourcePath);
          if (st.isSymbolicLink()) continue;
          const prev = byId.get(externalId);
          if (!prev || st.mtimeMs > prev.mtimeMs) {
            byId.set(externalId, {
              sessionId: `${DRIVER_PREFIX}${externalId}`,
              driver: DRIVER_NAME,
              externalId,
              rootDir,
              configDir,
              sourcePath,
              title: '',
              runState: 'IDLE',
              workspace: '',
              gitBranch: '',
              mtimeMs: st.mtimeMs,
              capabilities: CAPABILITIES,
            });
          }
        }
      } catch {
        // Ignore unreadable directory/file
      }
    }
  }

  const found = [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, Math.max(1, Number(limit) || 50));
}

export function findClaudeDescriptor(externalId, { env = process.env } = {}) {
  if (!VALID_ID_RE.test(String(externalId || ''))) {
    throw new Error(`Invalid Claude Code session ID: '${externalId}'`);
  }
  const all = discoverClaudeSessions({ limit: 500, filterPrefix: externalId, env });
  const exact = all.find((d) => d.externalId === externalId);
  if (!exact) {
    throw new Error(
      `Claude Code session '${externalId}' not found under ${resolveClaudeRoots(env).join(', ')}`,
    );
  }
  return exact;
}

export function readClaudeIncremental(descriptor, { offsetBytes = 0, stepBase = 0, env = process.env } = {}) {
  const inc = readFileIncrementalSafe(descriptor.sourcePath, descriptor.rootDir, { offsetBytes });
  if (!inc.changed) {
    return { ...inc, steps: [], metadata: {} };
  }
  const effectiveBase = inc.reset ? 0 : stepBase;
  const parsed = parseClaudeEntries(inc.entries, { env, stepBase: effectiveBase });
  return {
    changed: true,
    nextOffset: inc.nextOffset,
    fileSize: inc.fileSize,
    mtime: inc.mtime,
    reset: inc.reset,
    steps: parsed.steps,
    metadata: parsed.metadata,
  };
}

export function readClaudeSnapshot(descriptor, { mode = 'summary', stepsLimit = 10, maxBytes = 6144, env = process.env } = {}) {
  const entries = readFileSafeFull(descriptor.sourcePath, descriptor.rootDir);
  const { steps } = parseClaudeEntries(entries, { env, maxContentChars: 350, stepBase: 0 });
  return formatStepsSnapshot(descriptor.sessionId, steps, { mode, stepsLimit, maxBytes });
}

function resolveClaudeBin(env = process.env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const candidate = path.join(
    os.homedir(),
    '.local',
    'bin',
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  );
  if (fs.existsSync(candidate)) return candidate;
  return 'claude';
}

export async function promptClaudeSession(
  externalId,
  promptText,
  { cwd = '', configDir = '', permissionMode = 'plan', timeoutSec = 180, env = process.env } = {},
) {
  if (!VALID_ID_RE.test(String(externalId || ''))) {
    throw new Error(`Invalid Claude Code session ID: '${externalId}'`);
  }
  const cleanPrompt = String(promptText || '').trim();
  if (!cleanPrompt) {
    throw new Error('Prompt text cannot be empty.');
  }
  const bin = resolveClaudeBin(env);
  const validCwd = cwd && fs.existsSync(cwd) ? cwd : os.tmpdir();
  const childEnv = configDir
    ? { ...env, CLAUDE_CONFIG_DIR: path.resolve(configDir) }
    : env;
  const args = [
    '-p',
    '--resume',
    externalId,
    '--output-format',
    'json',
    '--permission-mode',
    permissionMode,
    cleanPrompt,
  ];

  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: validCwd,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`claude --resume ${externalId} timed out after ${timeoutSec}s`));
    }, Math.max(5, timeoutSec) * 1000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      if (code !== 0) {
        return reject(
          new Error(`claude exited with code ${code}: ${stderr.trim() || stdout.trim()}`),
        );
      }
      try {
        const parsed = JSON.parse(stdout);
        return resolve({
          ok: !parsed.is_error,
          sessionId: `${DRIVER_PREFIX}${parsed.session_id || externalId}`,
          externalId: parsed.session_id || externalId,
          durationMs,
          result: String(parsed.result || ''),
        });
      } catch {
        return resolve({
          ok: true,
          sessionId: `${DRIVER_PREFIX}${externalId}`,
          externalId,
          durationMs,
          result: stdout.trim(),
        });
      }
    });
  });
}
