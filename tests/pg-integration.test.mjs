import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { claimUnnotifiedMessages } from '../src/cli.mjs';
import { createPgClient, hasPgConfig } from '../src/db.mjs';
import { buildAgyDescriptor } from '../src/drivers/antigravity.mjs';
import { findClaudeDescriptor } from '../src/drivers/claude-code.mjs';
import { syncOneSessionToPg } from '../src/sync.mjs';

const livePgEnabled = hasPgConfig();

describe('PostgreSQL 17 multi-driver integration', { skip: !livePgEnabled }, () => {
  test('migrations, dual-driver incremental sync, FTS search, LISTEN/NOTIFY watch, anti-rewake, and fenced leases', async () => {
    const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pg-agy-'));
    const tmpClaude = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pg-claude-'));
    const client = createPgClient({ roleTag: 'pgtest', sessionId: 'testrunner' });
    const watcher = createPgClient({ roleTag: 'pgwatch', sessionId: 'testwatcher', statementTimeoutMs: 0 });

    const agyExt = `agytest-${Date.now()}`;
    const claudeExt = `claudetest-${Date.now()}`;
    const agySid = `agy:${agyExt}`;
    const claudeSid = `claude:${claudeExt}`;
    const leaseKey = `repo:test-lock-${Date.now()}`;

    await client.connect();
    await watcher.connect();

    try {
      const sql = fs.readFileSync(path.resolve('migrations/001_init.sql'), 'utf8');
      await client.query(sql);

      // Clean control state just in case
      await client.query('UPDATE session_mesh.control SET paused = false WHERE id = true');

      // 1. Seed fixture transcripts for BOTH drivers
      const agyLogDir = path.join(tmpAgy, agyExt, '.system_generated', 'logs');
      fs.mkdirSync(agyLogDir, { recursive: true });
      fs.writeFileSync(
        path.join(agyLogDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nVerify PostgreSQL advisory lock migration\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command' }],
            content: 'Schema applied cleanly on PostgreSQL 17.',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const claudeProjDir = path.join(tmpClaude, 'proj-demo');
      fs.mkdirSync(claudeProjDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeProjDir, `${claudeExt}.jsonl`),
        [
          JSON.stringify({
            type: 'user',
            isSidechain: false,
            cwd: '/tmp/proj-demo',
            gitBranch: 'main',
            message: { role: 'user', content: 'Review War Room advisory lock edge case' },
          }),
          JSON.stringify({
            type: 'assistant',
            isSidechain: false,
            message: {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'INTERNAL_THOUGHT_DO_NOT_INDEX' },
                { type: 'tool_use', name: 'Read', input: { file_path: '/tmp/a' } },
                { type: 'text', text: '[Green] Advisory lock fence verified.' },
              ],
            },
          }),
          JSON.stringify({ type: 'custom-title', customTitle: 'Green Review', sessionId: claudeExt }),
        ].join('\n') + '\n',
        'utf8',
      );

      const agyEnv = { SESSION_MESH_AGY_ROOT: tmpAgy };
      const claudeEnv = { SESSION_MESH_CLAUDE_ROOT: tmpClaude };

      const agyDesc = buildAgyDescriptor(agyExt, { env: agyEnv });
      const claudeDesc = findClaudeDescriptor(claudeExt, { env: claudeEnv });

      const r1 = await syncOneSessionToPg(client, agyDesc, { owner: 'ci', env: agyEnv });
      const r2 = await syncOneSessionToPg(client, claudeDesc, { owner: 'ci', env: claudeEnv });
      assert.equal(r1.changed, true);
      assert.equal(r1.newSteps, 2);
      assert.equal(r2.changed, true);
      assert.equal(r2.newSteps, 2);

      // O(1) second sync
      const r2Again = await syncOneSessionToPg(client, claudeDesc, { owner: 'ci', env: claudeEnv });
      assert.equal(r2Again.changed, false);

      // 2. Cross-driver GIN FTS search
      const fts = await client.query(
        `SELECT session_id, role FROM session_mesh.transcript_steps
         WHERE session_id = ANY($1) AND search_tsv @@ plainto_tsquery('simple', 'advisory')`,
        [[agySid, claudeSid]],
      );
      assert.equal(fts.rows.length, 3);
      assert.ok(fts.rows.some((r) => r.session_id === agySid));
      assert.ok(fts.rows.some((r) => r.session_id === claudeSid));

      // 3. LISTEN / NOTIFY + anti-rewake loop + FYI non-waking + ack
      const notifications = [];
      watcher.on('notification', (n) => notifications.push(n));
      await watcher.query('LISTEN session_mesh');

      // Send non-waking fyi first
      await client.query(
        `INSERT INTO session_mesh.messages (from_session, to_session, send_key, kind, body)
         VALUES ($1, $2, $3, 'fyi', 'low-prio info')`,
        [agySid, claudeSid, 'k-fyi'],
      );
      const claimFyi = await claimUnnotifiedMessages(client, claudeSid);
      assert.equal(claimFyi.length, 0);

      // Send waking ask with send_key
      const sentAsk = await client.query(
        `INSERT INTO session_mesh.messages (from_session, to_session, send_key, kind, body)
         VALUES ($1, $2, $3, 'ask', 'Please check migration')
         RETURNING id`,
        [agySid, claudeSid, 'k-ask-1'],
      );
      const askId = Number(sentAsk.rows[0].id);
      assert.ok(askId > 0);

      // Wait briefly for PG notification
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(notifications.some((n) => n.channel === 'session_mesh' && n.payload === `${claudeSid}:${askId}`));

      // Duplicate send_key rejected by unique index
      await assert.rejects(() =>
        client.query(
          `INSERT INTO session_mesh.messages (from_session, to_session, send_key, kind, body)
           VALUES ($1, $2, $3, 'ask', 'dup')`,
          [agySid, claudeSid, 'k-ask-1'],
        ),
      );

      // Claim notifies once and marks notified_at, preventing re-wake loop while leaving acked_at NULL
      const claimed1 = await claimUnnotifiedMessages(client, claudeSid);
      assert.equal(claimed1.length, 1);
      assert.equal(claimed1[0].id, askId);
      const claimed2 = await claimUnnotifiedMessages(client, claudeSid);
      assert.equal(claimed2.length, 0);

      // Unread inbox still has ask + fyi (2 unread until acked)
      const unread = await client.query(
        'SELECT COUNT(*)::int AS c FROM session_mesh.messages WHERE to_session = $1 AND acked_at IS NULL',
        [claudeSid],
      );
      assert.equal(unread.rows[0].c, 2);

      // Hop > 3 rejected
      await assert.rejects(() =>
        client.query(
          `INSERT INTO session_mesh.messages (from_session, to_session, kind, hop, body)
           VALUES ($1, $2, 'reply', 4, 'too deep')`,
          [agySid, claudeSid],
        ),
      );

      // Global pause circuit breaker rejects inserts until resumed
      await client.query('UPDATE session_mesh.control SET paused = true WHERE id = true');
      await assert.rejects(
        () =>
          client.query(
            `INSERT INTO session_mesh.messages (from_session, to_session, kind, body)
             VALUES ($1, $2, 'ask', 'blocked while paused')`,
            [agySid, claudeSid],
          ),
        /paused/,
      );
      await client.query('UPDATE session_mesh.control SET paused = false WHERE id = true');

      // 4. Cooperative fenced leases: acquire, contend, renew, unlock fence check
      const l1 = await client.query(
        `INSERT INTO session_mesh.leases (resource, holder, fence, expires_at, note)
         VALUES ($1, $2, nextval('session_mesh.lease_fence_seq'), now() + interval '60 seconds', 'init')
         ON CONFLICT (resource) DO UPDATE SET
           holder = EXCLUDED.holder, fence = EXCLUDED.fence, expires_at = EXCLUDED.expires_at
         WHERE session_mesh.leases.expires_at < now() OR session_mesh.leases.holder = EXCLUDED.holder
         RETURNING fence`,
        [leaseKey, agySid],
      );
      const fence1 = Number(l1.rows[0].fence);

      // Another holder cannot steal unexpired lease
      const steal = await client.query(
        `INSERT INTO session_mesh.leases (resource, holder, fence, expires_at)
         VALUES ($1, $2, nextval('session_mesh.lease_fence_seq'), now() + interval '60 seconds')
         ON CONFLICT (resource) DO UPDATE SET
           holder = EXCLUDED.holder, fence = EXCLUDED.fence, expires_at = EXCLUDED.expires_at
         WHERE session_mesh.leases.expires_at < now() OR session_mesh.leases.holder = EXCLUDED.holder
         RETURNING fence`,
        [leaseKey, claudeSid],
      );
      assert.equal(steal.rows.length, 0);

      // Unlock with wrong fence fails
      const badUnlock = await client.query(
        'DELETE FROM session_mesh.leases WHERE resource = $1 AND holder = $2 AND fence = $3 RETURNING resource',
        [leaseKey, agySid, fence1 + 999],
      );
      assert.equal(badUnlock.rows.length, 0);

      // Unlock with matching holder + fence succeeds
      const goodUnlock = await client.query(
        'DELETE FROM session_mesh.leases WHERE resource = $1 AND holder = $2 AND fence = $3 RETURNING resource',
        [leaseKey, agySid, fence1],
      );
      assert.equal(goodUnlock.rows.length, 1);

      // Cleanup test rows
      await client.query('DELETE FROM session_mesh.leases WHERE resource = $1', [leaseKey]);
      await client.query('DELETE FROM session_mesh.messages WHERE from_session = $1 OR to_session = $1', [agySid]);
      await client.query('DELETE FROM session_mesh.sessions WHERE session_id = ANY($1)', [[agySid, claudeSid]]);
    } finally {
      await watcher.end().catch(() => {});
      await client.end().catch(() => {});
      fs.rmSync(tmpAgy, { recursive: true, force: true });
      fs.rmSync(tmpClaude, { recursive: true, force: true });
    }
  });
});
