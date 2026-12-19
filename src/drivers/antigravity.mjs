import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clipText,
  readFileIncrementalSafe,
  readFileSafeFull,
} from '../fs-safe.mjs';
import { redactSecrets, wrapUntrusted } from '../redactor.mjs';

export const DRIVER_NAME = 'antigravity';
export const DRIVER_PREFIX = 'agy:';
export const CAPABILITIES = Object.freeze({
  canListLive: true,
  canSync: true,
  canPromptDirect: false,
});

const VALID_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function resolveAgyRoot(env = process.env) {
  if (env.SESSION_MESH_AGY_ROOT) {
    return path.resolve(env.SESSION_MESH_AGY_ROOT);
  }
  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    return path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR), 'brain');
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

export function resolveAgyRoots(env = process.env) {
  if (env.SESSION_MESH_AGY_ROOT) {
    return [path.resolve(env.SESSION_MESH_AGY_ROOT)];
  }
  const candidates = [];
  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    candidates.push(path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR), 'brain'));
  }
  candidates.push(path.join(os.homedir(), '.gemini', 'antigravity-acp', 'brain'));
  candidates.push(path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));

  const seen = new Set();
  const roots = [];
  for (const c of candidates) {
    const resolved = path.resolve(c);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(resolved);
  }
  return roots;
}

async function callConversationService(method, payload, env = process.env, timeoutMs = 4000) {
  const addr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) return null;

  const baseUrl = addr.startsWith('http://') || addr.startsWith('https://') ? addr : `http://${addr}`;
  const res = await fetch(`${baseUrl}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  return res.json();
}

export async function listLiveConversations({ env = process.env, pageSize = 50, includeArchived = false } = {}) {
  try {
    const data = await callConversationService('ListConversations', { pageSize, includeArchived }, env);
    return Array.isArray(data?.conversations) ? data.conversations : null;
  } catch {
    return null;
  }
}

export async function getLiveConversation(externalId, { env = process.env } = {}) {
  if (!externalId) return null;
  try {
    const data = await callConversationService('GetConversation', { conversationId: externalId }, env);
    return data?.conversation || data || null;
  } catch {
    return null;
  }
}

function extractUserText(content) {
  const s = String(content || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m) return m[1].trim();
  const stripped = s
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .trim();
  return stripped || s.trim();
}

export function parseAgyEntries(entries, { env = process.env, maxContentChars = 1000 } = {}) {
  const steps = [];
  for (const e of entries) {
    const stepIndex = Number.isInteger(e.step_index) ? e.step_index : null;
    if (stepIndex === null) continue;
    const createdAt = typeof e.created_at === 'string' && e.created_at ? e.created_at : null;

    if (e.type === 'USER_INPUT' && e.source === 'USER_EXPLICIT') {
      const content = clipText(redactSecrets(extractUserText(e.content), { env }), maxContentChars);
      if (content) {
        steps.push({ step_index: stepIndex, role: 'user', tools: [], exit_code: null, content, created_at: createdAt });
      }
    } else if (e.type === 'PLANNER_RESPONSE') {
      const tools = Array.isArray(e.tool_calls)
        ? e.tool_calls.map((t) => t?.name).filter((n) => typeof n === 'string' && n)
        : [];
      const content =
        typeof e.content === 'string' ? clipText(redactSecrets(e.content, { env }), maxContentChars) : '';
      if (content || tools.length > 0) {
        steps.push({ step_index: stepIndex, role: 'assistant', tools, exit_code: null, content, created_at: createdAt });
      }
    } else if (e.type === 'GENERIC' && typeof e.exit_code === 'number' && e.exit_code !== 0) {
      const content = clipText(redactSecrets(e.content || '', { env }), 400);
      steps.push({ step_index: stepIndex, role: 'error', tools: [], exit_code: e.exit_code, content, created_at: createdAt });
    }
  }
  return { steps, metadata: {} };
}

export function buildAgyDescriptor(externalId, { env = process.env, lsMeta = null, rootDir = null } = {}) {
  if (!VALID_ID_RE.test(String(externalId || ''))) {
    throw new Error(`Invalid Antigravity conversation ID: '${externalId}'`);
  }
  let effectiveRoot = rootDir ? path.resolve(rootDir) : null;
  if (!effectiveRoot) {
    for (const candidate of resolveAgyRoots(env)) {
      const candidatePath = path.join(candidate, externalId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(candidatePath)) {
        effectiveRoot = candidate;
        break;
      }
    }
  }
  if (!effectiveRoot) {
    effectiveRoot = resolveAgyRoot(env);
  }
  const sourcePath = path.join(effectiveRoot, externalId, '.system_generated', 'logs', 'transcript.jsonl');
  return {
    sessionId: `${DRIVER_PREFIX}${externalId}`,
    driver: DRIVER_NAME,
    externalId,
    rootDir: effectiveRoot,
    sourcePath,
    title: lsMeta?.title || '',
    runState: lsMeta?.runState || '',
    workspace: '',
    gitBranch: '',
    capabilities: CAPABILITIES,
  };
}

export async function discoverAgySessions({ limit = 50, filterPrefix = '', includeLs = true, env = process.env } = {}) {
  const rootDirs = resolveAgyRoots(env);
  const lsConvs = includeLs ? await listLiveConversations({ env }) : null;
  const lsMap = new Map();
  if (Array.isArray(lsConvs)) {
    for (const c of lsConvs) {
      if (c?.id) {
        lsMap.set(c.id, {
          title: c.annotations?.title || c.state?.summary || '',
          runState: c.state?.runState || '',
        });
      }
    }
  }

  const foundById = new Map();
  for (const rootDir of rootDirs) {
    if (!fs.existsSync(rootDir)) continue;
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const d of entries) {
      if (!d.isDirectory()) continue;
      if (!VALID_ID_RE.test(d.name)) continue;
      if (
        filterPrefix &&
        !d.name.toLowerCase().startsWith(filterPrefix.toLowerCase()) &&
        !`${DRIVER_PREFIX}${d.name}`.toLowerCase().startsWith(filterPrefix.toLowerCase())
      ) {
        continue;
      }
      const tPath = path.join(rootDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(tPath)) continue;
      try {
        if (fs.lstatSync(path.join(rootDir, d.name)).isSymbolicLink()) continue;
        const st = fs.lstatSync(tPath);
        if (st.isSymbolicLink()) continue;
        const prev = foundById.get(d.name);
        if (!prev || st.mtimeMs > prev.mtimeMs) {
          foundById.set(d.name, { id: d.name, rootDir, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore unreadable entry
      }
    }
  }

  const found = Array.from(foundById.values());
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, Math.max(1, Number(limit) || 50)).map((f) => ({
    ...buildAgyDescriptor(f.id, { env, lsMeta: lsMap.get(f.id), rootDir: f.rootDir }),
    mtimeMs: f.mtimeMs,
  }));
}

export function readAgyIncremental(descriptor, { offsetBytes = 0, env = process.env } = {}) {
  const inc = readFileIncrementalSafe(descriptor.sourcePath, descriptor.rootDir, { offsetBytes });
  if (!inc.changed) {
    return { ...inc, steps: [], metadata: {} };
  }
  const parsed = parseAgyEntries(inc.entries, { env });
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

export function readAgySnapshot(descriptor, { mode = 'summary', stepsLimit = 10, maxBytes = 6144, env = process.env } = {}) {
  const entries = readFileSafeFull(descriptor.sourcePath, descriptor.rootDir);
  const { steps } = parseAgyEntries(entries, { env, maxContentChars: 350 });
  return formatStepsSnapshot(descriptor.sessionId, steps, { mode, stepsLimit, maxBytes });
}

export function formatStepsSnapshot(sessionId, steps, { mode = 'summary', stepsLimit = 10, maxBytes = 6144 } = {}) {
  if (mode === 'steps') {
    const visible = steps.filter((s) => s.role === 'user' || s.role === 'assistant').slice(-Math.max(1, stepsLimit));
    const kept = [];
    let used = 0;
    for (let i = visible.length - 1; i >= 0; i--) {
      const v = visible[i];
      const item = { step: v.step_index, role: v.role, tools: v.tools, at: v.created_at, text: clipText(v.content, 350) };
      const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
      if (used + bytes > maxBytes && kept.length > 0) break;
      kept.unshift(item);
      used += bytes;
    }
    const rendered = kept
      .map((v) => `#${v.step} [${v.role}]${v.tools?.length ? ` [tools: ${v.tools.join(', ')}]` : ''} ${v.text}`)
      .join('\n');
    return {
      sessionId,
      mode: 'steps',
      source: 'disk',
      steps: kept,
      wrapped: wrapUntrusted(rendered || '(no visible user/assistant steps)', sessionId),
    };
  }

  let lastStepIndex = 0;
  let lastUpdatedAt = null;
  let userCount = 0;
  let assistantReplyCount = 0;
  let lastUserText = '';
  let lastAssistantText = '';
  const toolCounts = new Map();
  const recentErrors = [];

  for (const s of steps) {
    lastStepIndex = Math.max(lastStepIndex, s.step_index);
    if (s.created_at) lastUpdatedAt = s.created_at;
    if (s.role === 'user') {
      userCount++;
      if (s.content) lastUserText = s.content;
    } else if (s.role === 'assistant') {
      for (const t of s.tools || []) toolCounts.set(t, (toolCounts.get(t) || 0) + 1);
      if (s.content) {
        assistantReplyCount++;
        lastAssistantText = s.content;
      }
    } else if (s.role === 'error') {
      recentErrors.push({ step: s.step_index, exitCode: s.exit_code, snippet: clipText(s.content, 160) });
    }
  }

  const topTools = Array.from(toolCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, count]) => ({ name, count }));

  const summary = {
    totalEntries: steps.length,
    lastStepIndex,
    lastUpdatedAt,
    userCount,
    assistantReplyCount,
    topTools,
    recentErrors: recentErrors.slice(-3),
    lastUserText: clipText(lastUserText, 200),
    lastAssistantText: clipText(lastAssistantText, 350),
  };

  const lines = [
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
    source: 'disk',
    summary,
    wrapped: wrapUntrusted(lines, sessionId),
  };
}
