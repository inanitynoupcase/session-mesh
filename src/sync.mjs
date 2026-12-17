import {
  discoverAllSessions,
  readDriverIncremental,
} from './drivers/index.mjs';
import { sanitizeTitle } from './redactor.mjs';

export async function syncOneSessionToPg(
  client,
  descriptor,
  { owner = '', env = process.env } = {},
) {
  const existing = await client.query(
    'SELECT transcript_offset, last_step, workspace, git_branch, title, run_state FROM session_mesh.sessions WHERE session_id = $1',
    [descriptor.sessionId],
  );
  const prev = existing.rows[0] || {};
  const offsetBytes = Number(prev.transcript_offset || 0);
  const stepBase = Number(prev.last_step || 0);

  const inc = readDriverIncremental(descriptor, { offsetBytes, stepBase, env });
  const meta = inc.metadata || {};

  const mergedTitle = sanitizeTitle(
    descriptor.title || meta.title || prev.title || descriptor.externalId.slice(0, 8),
    { maxLen: 120, env },
  );
  const mergedWorkspace = String(descriptor.workspace || meta.workspace || prev.workspace || '');
  const mergedBranch = String(descriptor.gitBranch || meta.gitBranch || prev.git_branch || '');
  const mergedState = String(descriptor.runState || prev.run_state || 'IDLE');

  await client.query('BEGIN');
  try {
    await client.query(
      `INSERT INTO session_mesh.sessions (
         session_id, driver, external_id, owner, workspace, git_branch, title, run_state, source_path, last_seen_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (session_id) DO UPDATE SET
         owner = CASE WHEN EXCLUDED.owner <> '' THEN EXCLUDED.owner ELSE session_mesh.sessions.owner END,
         workspace = CASE WHEN EXCLUDED.workspace <> '' THEN EXCLUDED.workspace ELSE session_mesh.sessions.workspace END,
         git_branch = CASE WHEN EXCLUDED.git_branch <> '' THEN EXCLUDED.git_branch ELSE session_mesh.sessions.git_branch END,
         title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE session_mesh.sessions.title END,
         run_state = CASE WHEN EXCLUDED.run_state <> '' THEN EXCLUDED.run_state ELSE session_mesh.sessions.run_state END,
         source_path = CASE WHEN EXCLUDED.source_path <> '' THEN EXCLUDED.source_path ELSE session_mesh.sessions.source_path END,
         last_seen_at = now()`,
      [
        descriptor.sessionId,
        descriptor.driver,
        descriptor.externalId,
        owner,
        mergedWorkspace,
        mergedBranch,
        mergedTitle,
        mergedState,
        descriptor.sourcePath || '',
      ],
    );

    if (!inc.changed) {
      await client.query(
        `UPDATE session_mesh.sessions
         SET transcript_size = $2,
             transcript_mtime = $3
         WHERE session_id = $1`,
        [descriptor.sessionId, inc.fileSize, inc.mtime],
      );
      await client.query('COMMIT');
      return {
        sessionId: descriptor.sessionId,
        driver: descriptor.driver,
        changed: false,
        newSteps: 0,
        reset: inc.reset,
        nextOffset: inc.nextOffset,
      };
    }

    if (inc.reset) {
      await client.query('DELETE FROM session_mesh.transcript_steps WHERE session_id = $1', [
        descriptor.sessionId,
      ]);
    }

    if (inc.steps.length > 0) {
      const sessionIds = [];
      const stepIndices = [];
      const roles = [];
      const toolsJson = [];
      const exitCodes = [];
      const contents = [];
      const createdAts = [];

      for (const s of inc.steps) {
        sessionIds.push(descriptor.sessionId);
        stepIndices.push(s.step_index);
        roles.push(s.role);
        toolsJson.push(JSON.stringify(s.tools || []));
        exitCodes.push(s.exit_code);
        contents.push(s.content || '');
        createdAts.push(s.created_at);
      }

      await client.query(
        `INSERT INTO session_mesh.transcript_steps (session_id, step_index, role, tools, exit_code, content, created_at)
         SELECT x.session_id,
                x.step_index,
                x.role,
                ARRAY(SELECT jsonb_array_elements_text(x.tools_json)),
                x.exit_code,
                x.content,
                x.created_at
         FROM unnest($1::text[], $2::int[], $3::text[], $4::jsonb[], $5::int[], $6::text[], $7::timestamptz[])
           AS x(session_id, step_index, role, tools_json, exit_code, content, created_at)
         ON CONFLICT (session_id, step_index, role) DO NOTHING`,
        [sessionIds, stepIndices, roles, toolsJson, exitCodes, contents, createdAts],
      );
    }

    const summaryQ = await client.query(
      `SELECT
         COALESCE((SELECT content FROM session_mesh.transcript_steps WHERE session_id = $1 AND role = 'user' AND content <> '' ORDER BY step_index DESC LIMIT 1), '') AS last_user_text,
         COALESCE((SELECT content FROM session_mesh.transcript_steps WHERE session_id = $1 AND role = 'assistant' AND content <> '' ORDER BY step_index DESC LIMIT 1), '') AS last_assistant_text,
         COALESCE((SELECT COUNT(*)::int FROM session_mesh.transcript_steps WHERE session_id = $1 AND role = 'error'), 0) AS error_count,
         COALESCE((SELECT MAX(step_index)::int FROM session_mesh.transcript_steps WHERE session_id = $1), 0) AS last_step,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('name', t.tool, 'count', t.cnt) ORDER BY t.cnt DESC, t.tool ASC)
           FROM (
             SELECT tool, COUNT(*)::int AS cnt
             FROM session_mesh.transcript_steps, unnest(tools) AS tool
             WHERE session_id = $1
             GROUP BY tool
             ORDER BY cnt DESC, tool ASC
             LIMIT 12
           ) t
         ), '[]'::jsonb) AS top_tools`,
      [descriptor.sessionId],
    );

    const row = summaryQ.rows[0] || {};
    await client.query(
      `UPDATE session_mesh.sessions
       SET last_user_text = $2,
           last_assistant_text = $3,
           error_count = $4,
           last_step = $5,
           top_tools = $6::jsonb,
           transcript_size = $7,
           transcript_mtime = $8,
           transcript_offset = $9,
           last_seen_at = now()
       WHERE session_id = $1`,
      [
        descriptor.sessionId,
        String(row.last_user_text || '').slice(0, 200),
        String(row.last_assistant_text || '').slice(0, 350),
        Number(row.error_count || 0),
        Number(row.last_step || 0),
        JSON.stringify(row.top_tools || []),
        inc.fileSize,
        inc.mtime,
        inc.nextOffset,
      ],
    );

    await client.query('COMMIT');
    return {
      sessionId: descriptor.sessionId,
      driver: descriptor.driver,
      changed: true,
      newSteps: inc.steps.length,
      reset: inc.reset,
      nextOffset: inc.nextOffset,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

export async function syncAllSessionsToPg(
  client,
  {
    driver = 'all',
    limit = 50,
    filterPrefix = '',
    owner = '',
    includeLs = true,
    env = process.env,
  } = {},
) {
  const descriptors = await discoverAllSessions({
    driver,
    limit,
    filterPrefix,
    includeLs,
    env,
  });

  let synced = 0;
  let skipped = 0;
  let totalNewSteps = 0;
  const errors = [];

  for (const desc of descriptors) {
    try {
      const r = await syncOneSessionToPg(client, desc, { owner, env });
      if (r.changed) {
        synced++;
        totalNewSteps += r.newSteps;
      } else {
        skipped++;
      }
    } catch (err) {
      errors.push({ sessionId: desc.sessionId, error: err.message });
    }
  }

  return {
    discovered: descriptors.length,
    synced,
    skipped,
    totalNewSteps,
    errors,
  };
}
