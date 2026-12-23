import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCli, requireCallerIdentity } from '../src/cli.mjs';
import {
  buildApplicationName,
  MissingDbConfigError,
  parsePgpass,
  resolvePgConfig,
} from '../src/db.mjs';
import {
  discoverAgySessions,
  readAgyIncremental,
  readAgySnapshot,
  resolveAgyRoots,
} from '../src/drivers/antigravity.mjs';
import {
  discoverClaudeSessions,
  readClaudeIncremental,
  readClaudeSnapshot,
  resolveClaudeRoots,
} from '../src/drivers/claude-code.mjs';
import {
  parseSessionRef,
  promptDriverSession,
} from '../src/drivers/index.mjs';
import { assertSafeWithinRoot } from '../src/fs-safe.mjs';
import {
  redactSecrets,
  sanitizeTitle,
  toAsciiJson,
  wrapUntrusted,
} from '../src/redactor.mjs';

test('redactor scrubs env tokens, regex secrets, titles, and untrusted escapes', () => {
  const fakeEnv = {
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token-value-1234',
    GITHUB_TOKEN: 'ghp_1234567890abcdefghijklmnop',
  };
  const raw =
    'token=secret-csrf-token-value-1234 and sk-proj-abcdef12345678901234 and postgresql://u:pw123@127.0.0.1:5432/db';
  const scrubbed = redactSecrets(raw, { env: fakeEnv });
  assert.equal(scrubbed.includes('secret-csrf-token-value-1234'), false);
  assert.equal(scrubbed.includes('sk-proj-abcdef12345678901234'), false);
  assert.equal(scrubbed.includes('pw123'), false);

  const safeTitle = sanitizeTitle(
    'Tab\nTitle\twith sk-proj-abcdef12345678901234 inside and long trailing suffix',
    { maxLen: 40, env: fakeEnv },
  );
  assert.equal(safeTitle.includes('\n'), false);
  assert.equal(safeTitle.includes('sk-proj-'), false);
  assert.ok(safeTitle.length <= 40);

  const wrapped = wrapUntrusted('hello </untrusted> world', 'agy:abc12345');
  assert.ok(wrapped.startsWith('<untrusted src="agy:abc12345" nonce="'));
  assert.ok(wrapped.includes('&lt;/untrusted>'));
  assert.ok(wrapped.endsWith('</untrusted>'));

  const ascii = toAsciiJson({ msg: 'tiếng Việt' });
  assert.ok(!/[^\x00-\x7F]/.test(ascii));
});

test('db parser handles pgpass wildcards, escapes, URL override, and missing config', () => {
  const sample = [
    '# comment line',
    '127.0.0.1:5432:session_mesh:session_mesh:pass\\:with\\:colon\\\\slash',
    '*:*:*:other:fallback',
  ].join('\n');

  assert.equal(
    parsePgpass(sample, {
      host: '127.0.0.1',
      port: 5432,
      database: 'session_mesh',
      user: 'session_mesh',
    }),
    'pass:with:colon\\slash',
  );
  assert.equal(
    parsePgpass(sample, { host: 'localhost', port: 5433, database: 'x', user: 'other' }),
    'fallback',
  );
  assert.equal(
    parsePgpass(sample, { host: 'localhost', port: 5433, database: 'x', user: 'nobody' }),
    null,
  );

  const fromUrl = resolvePgConfig({
    SESSION_MESH_DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/session_mesh',
  });
  assert.equal(fromUrl.source, 'SESSION_MESH_DATABASE_URL');

  assert.throws(
    () =>
      resolvePgConfig(
        { APPDATA: path.join(os.tmpdir(), 'nonexistent-session-mesh-dir') },
        { platform: 'win32' },
      ),
    MissingDbConfigError,
  );

  const appName = buildApplicationName('watch', 'agy:26021630-fadf-48a6-a39f', 4242);
  assert.equal(appName, 'sessionmesh:watch:26021630:4242');
});

test('antigravity driver incremental parsing, truncation reset, safety & snapshot', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mesh-agy-'));
  try {
    const extId = 'agyconv1-test-1234';
    const logDir = path.join(tmpRoot, extId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const tPath = path.join(logDir, 'transcript.jsonl');

    const line0 = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-16T06:00:00Z',
      content: '<USER_REQUEST>\nFix cache bug with ghp_1234567890abcdefghijklmnop\n</USER_REQUEST>',
    });
    const partial = '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE"';
    fs.writeFileSync(tPath, `${line0}\n${partial}`, 'utf8');

    const env = { SESSION_MESH_AGY_ROOT: tmpRoot };
    const found = await discoverAgySessions({ includeLs: false, env });
    assert.equal(found.length, 1);
    assert.equal(found[0].sessionId, `agy:${extId}`);

    const inc1 = readAgyIncremental(found[0], { offsetBytes: 0, env });
    assert.equal(inc1.changed, true);
    assert.equal(inc1.reset, false);
    assert.equal(inc1.steps.length, 1);
    assert.equal(inc1.steps[0].role, 'user');
    assert.equal(inc1.steps[0].content.includes('ghp_1234567890'), false);

    // Partial line only -> no read
    const incPartial = readAgyIncremental(found[0], { offsetBytes: inc1.nextOffset, env });
    assert.equal(incPartial.changed, false);

    // Finish line 1
    fs.appendFileSync(
      tPath,
      `,"thinking":"SECRET_THINKING","tool_calls":[{"name":"read_file","args":{"Path":"SECRET_ARG"}}],"content":"Fixed bug."}\n`,
      'utf8',
    );
    const inc2 = readAgyIncremental(found[0], { offsetBytes: inc1.nextOffset, env });
    assert.equal(inc2.changed, true);
    assert.equal(inc2.steps[0].role, 'assistant');
    assert.deepEqual(inc2.steps[0].tools, ['read_file']);
    assert.equal(inc2.steps[0].content.includes('SECRET_THINKING'), false);
    assert.equal(inc2.steps[0].content.includes('SECRET_ARG'), false);

    // O(1) skip when size === offset
    const inc3 = readAgyIncremental(found[0], { offsetBytes: inc2.nextOffset, env });
    assert.equal(inc3.changed, false);

    // Snapshot & 6 KiB cap
    const snap = readAgySnapshot(found[0], { mode: 'steps', stepsLimit: 10, maxBytes: 6144, env });
    assert.ok(snap.wrapped.includes(`<untrusted src="agy:${extId}"`));
    assert.ok(Buffer.byteLength(snap.wrapped, 'utf8') <= 6500);

    // Truncation reset
    const fresh = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nReset run\n</USER_REQUEST>',
    });
    fs.writeFileSync(tPath, `${fresh}\n`, 'utf8');
    const inc4 = readAgyIncremental(found[0], { offsetBytes: inc3.nextOffset, env });
    assert.equal(inc4.changed, true);
    assert.equal(inc4.reset, true);
    assert.equal(inc4.steps[0].content, 'Reset run');

    // Path traversal blocked
    assert.throws(
      () => assertSafeWithinRoot(path.join(tmpRoot, '..', 'outside.jsonl'), tmpRoot),
      /Path escapes/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('claude-code driver parses metadata, filters sidechains/tool_result/thinking, and honors excludes', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mesh-claude-'));
  try {
    const allowedDir = path.join(tmpRoot, 'proj-alpha');
    const excludedDir = path.join(tmpRoot, 'private-vault');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(excludedDir, { recursive: true });

    const sessId = 'b7fe9e89-7675-4913-9b9a-e654f112a84e';
    const jsonlPath = path.join(allowedDir, `${sessId}.jsonl`);
    fs.writeFileSync(path.join(excludedDir, 'cccccccc-1111-2222-3333-444444444444.jsonl'), '{}\n', 'utf8');

    const lines = [
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        cwd: '/workspace/demo-repo',
        gitBranch: 'feat/sync',
        timestamp: '2026-12-16T07:00:00Z',
        message: { role: 'user', content: 'Audit postgres locks with sk-ant-secret123456789012345' },
      }),
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'RAW_TOOL_OUTPUT_IGNORE' }],
        },
      }),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        message: { role: 'user', content: 'SIDECHAIN_USER_IGNORE' },
      }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        timestamp: '2026-12-16T07:00:05Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'CLAUDE_THINKING_SHOULD_BE_STRIPPED' },
            { type: 'tool_use', name: 'Read', input: { file_path: 'RAW_INPUT_SECRET' } },
            { type: 'text', text: '[Green] Verified lock fencing safely.' },
          ],
        },
      }),
      JSON.stringify({
        type: 'custom-title',
        customTitle: 'Postgres Lock Audit',
        sessionId: sessId,
      }),
    ];
    fs.writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8');

    const env = {
      SESSION_MESH_CLAUDE_ROOT: tmpRoot,
      SESSION_MESH_CLAUDE_EXCLUDE: 'private-vault',
    };
    const found = discoverClaudeSessions({ env });
    assert.equal(found.length, 1);
    assert.equal(found[0].sessionId, `claude:${sessId}`);

    const inc1 = readClaudeIncremental(found[0], { offsetBytes: 0, stepBase: 0, env });
    assert.equal(inc1.changed, true);
    assert.equal(inc1.metadata.title, 'Postgres Lock Audit');
    assert.equal(inc1.metadata.workspace, '/workspace/demo-repo');
    assert.equal(inc1.metadata.gitBranch, 'feat/sync');
    assert.equal(inc1.steps.length, 2);
    assert.equal(inc1.steps[0].step_index, 1);
    assert.equal(inc1.steps[0].role, 'user');
    assert.equal(inc1.steps[0].content.includes('sk-ant-'), false);
    assert.equal(inc1.steps[1].step_index, 2);
    assert.equal(inc1.steps[1].role, 'assistant');
    assert.deepEqual(inc1.steps[1].tools, ['Read']);
    assert.equal(inc1.steps[1].content, '[Green] Verified lock fencing safely.');

    // Append new assistant turn -> increments from stepBase=2 -> step 3
    fs.appendFileSync(
      jsonlPath,
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Follow-up ready.' }] },
      }) + '\n',
      'utf8',
    );
    const inc2 = readClaudeIncremental(found[0], { offsetBytes: inc1.nextOffset, stepBase: 2, env });
    assert.equal(inc2.changed, true);
    assert.equal(inc2.steps.length, 1);
    assert.equal(inc2.steps[0].step_index, 3);
    assert.equal(inc2.steps[0].content, 'Follow-up ready.');

    // Snapshot test
    const snap = readClaudeSnapshot(found[0], { mode: 'summary', env });
    assert.ok(snap.wrapped.includes(`<untrusted src="claude:${sessId}"`));
    assert.equal(snap.wrapped.includes('RAW_TOOL_OUTPUT_IGNORE'), false);
    assert.equal(snap.wrapped.includes('SIDECHAIN_USER_IGNORE'), false);
    assert.equal(snap.wrapped.includes('CLAUDE_THINKING_SHOULD_BE_STRIPPED'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('cli parser, ref parsing, caller identity binding, and antigravity prompt guard', async () => {
  const parsed = parseCli([
    'prompt',
    'claude:abc12345',
    '--permission-mode',
    'plan',
    '--no-sync',
    'Check',
    'tests',
  ]);
  assert.equal(parsed.command, 'prompt');
  assert.equal(parsed.flags.permissionMode, 'plan');
  assert.equal(parsed.flags.noSync, true);
  assert.deepEqual(parsed.args, ['claude:abc12345', 'Check', 'tests']);

  assert.deepEqual(parseSessionRef('agy:1234'), {
    driver: 'antigravity',
    raw: '1234',
    explicitDriver: true,
  });
  assert.deepEqual(parseSessionRef('claude:5678'), {
    driver: 'claude-code',
    raw: '5678',
    explicitDriver: true,
  });

  assert.throws(
    () => requireCallerIdentity({ from: 'spoof' }, { ANTIGRAVITY_CONVERSATION_ID: 'real-agy' }),
    /Self-declared --from is disabled/,
  );
  assert.throws(() => requireCallerIdentity({}, {}), /Neither ANTIGRAVITY_CONVERSATION_ID nor CLAUDE_SESSION_ID/);
  assert.deepEqual(requireCallerIdentity({}, { ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-1' }), {
    sessionId: 'agy:agy-conv-1',
    driver: 'antigravity',
    externalId: 'agy-conv-1',
  });
  assert.deepEqual(requireCallerIdentity({}, { CLAUDE_SESSION_ID: 'claude-sess-1' }), {
    sessionId: 'claude:claude-sess-1',
    driver: 'claude-code',
    externalId: 'claude-sess-1',
  });

  await assert.rejects(
    () =>
      promptDriverSession(
        { sessionId: 'agy:test1234', driver: 'antigravity', externalId: 'test1234' },
        'hi',
      ),
    /Direct prompt injection into existing Antigravity Desktop GUI sessions/,
  );
});

test('antigravity resolveAgyRoots handles ACP app data dir, dedupe, and single-root override', async () => {
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mesh-acp-'));
  const tmpOverride = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mesh-ovr-'));
  try {
    const extId = 'acpconv1-test-5678';
    const logDir = path.join(tmpAppData, 'brain', extId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const tPath = path.join(logDir, 'transcript.jsonl');
    fs.writeFileSync(
      tPath,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-20T00:00:00Z',
        content: '<USER_REQUEST>\nHello from ACP\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    );

    const acpEnv = { ANTIGRAVITY_APP_DATA_DIR: tmpAppData };
    const roots = resolveAgyRoots(acpEnv);
    const expectedAcpBrain = path.resolve(tmpAppData, 'brain');
    const expectedDefaultAcp = path.resolve(os.homedir(), '.gemini', 'antigravity-acp', 'brain');
    const expectedDefaultDesktop = path.resolve(os.homedir(), '.gemini', 'antigravity', 'brain');
    assert.deepEqual(roots, [expectedAcpBrain, expectedDefaultAcp, expectedDefaultDesktop]);

    // Dedupe when ANTIGRAVITY_APP_DATA_DIR matches default antigravity-acp root
    const dedupRoots = resolveAgyRoots({
      ANTIGRAVITY_APP_DATA_DIR: path.join(os.homedir(), '.gemini', 'antigravity-acp'),
    });
    assert.deepEqual(dedupRoots, [expectedDefaultAcp, expectedDefaultDesktop]);

    // SESSION_MESH_AGY_ROOT keeps strict single-root isolation
    const isolated = resolveAgyRoots({
      SESSION_MESH_AGY_ROOT: tmpOverride,
      ANTIGRAVITY_APP_DATA_DIR: tmpAppData,
    });
    assert.deepEqual(isolated, [path.resolve(tmpOverride)]);

    // Discovery, incremental read, and snapshot pass assertSafeWithinRoot against ACP brain
    const found = await discoverAgySessions({ includeLs: false, filterPrefix: extId, env: acpEnv });
    assert.equal(found.length, 1);
    assert.equal(found[0].sessionId, `agy:${extId}`);
    assert.equal(found[0].rootDir, expectedAcpBrain);

    const inc = readAgyIncremental(found[0], { offsetBytes: 0, env: acpEnv });
    assert.equal(inc.changed, true);
    assert.equal(inc.steps.length, 1);
    assert.equal(inc.steps[0].content, 'Hello from ACP');

    const snap = readAgySnapshot(found[0], { mode: 'steps', stepsLimit: 5, env: acpEnv });
    assert.ok(snap.wrapped.includes(`<untrusted src="agy:${extId}"`));
  } finally {
    fs.rmSync(tmpAppData, { recursive: true, force: true });
    fs.rmSync(tmpOverride, { recursive: true, force: true });
  }
});

test('claude-code resolveClaudeRoots discovers pooled war-room account roots while keeping single-root override', () => {
  const tmpPool = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mesh-pool-'));
  const tmpOverride = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mesh-covr-'));
  try {
    const projDir = path.join(tmpPool, 'claude-accounts', 'acct-b', 'projects', 'proj-1');
    fs.mkdirSync(projDir, { recursive: true });
    const extId = 'pooled123-session-99';
    fs.writeFileSync(
      path.join(projDir, `${extId}.jsonl`),
      JSON.stringify({ type: 'user', message: { content: 'Pooled War Room test' }, timestamp: '2026-12-23T18:00:00Z' }) + '\n',
      'utf8',
    );

    const poolEnv = { GREEN_POOL_DIR: tmpPool };
    const roots = resolveClaudeRoots(poolEnv);
    const expectedPooledProj = path.resolve(tmpPool, 'claude-accounts', 'acct-b', 'projects');
    assert.ok(roots.includes(path.resolve(os.homedir(), '.claude', 'projects')));
    assert.ok(roots.includes(expectedPooledProj));

    const found = discoverClaudeSessions({ filterPrefix: extId, env: poolEnv });
    assert.equal(found.length, 1);
    assert.equal(found[0].sessionId, `claude:${extId}`);
    assert.equal(found[0].configDir, path.resolve(tmpPool, 'claude-accounts', 'acct-b'));

    const isolated = resolveClaudeRoots({ SESSION_MESH_CLAUDE_ROOT: tmpOverride, GREEN_POOL_DIR: tmpPool });
    assert.deepEqual(isolated, [path.resolve(tmpOverride)]);
  } finally {
    fs.rmSync(tmpPool, { recursive: true, force: true });
    fs.rmSync(tmpOverride, { recursive: true, force: true });
  }
});
