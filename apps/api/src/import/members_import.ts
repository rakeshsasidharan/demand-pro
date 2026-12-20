import type pg from 'pg';
import { type IssueLog } from './report';
import { type CsvSource } from './source';
import { copyInto, counting, runCheck, type StagedRow } from './staging';
import { exactHeader, parseInteger, tableRows } from './table';

export const LEVELS_HEADER = ['dimension_code', 'depth', 'name'] as const;
export const MEMBERS_HEADER = [
  'dimension_code',
  'code',
  'name',
  'parent_code',
  'depth',
  'sort_order',
  'attributes',
] as const;

const MAX_DEPTH = 9;
const SORT_ORDER_LIMIT = 2_147_483_647;

export interface MembersFiles {
  readonly levels?: CsvSource;
  readonly members: CsvSource;
}

export interface MembersImportResult {
  readonly stats: Record<string, number>;
  /** True when the model changed and `model_version` must move. */
  readonly changed: boolean;
}

function parseAttributes(text: string): { value: string | null } | { error: string } {
  if (text.trim() === '') {
    return { value: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'attributes must be a JSON object' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'attributes must be a JSON object' };
  }
  for (const [key, value] of Object.entries(parsed)) {
    const scalar = value === null || ['string', 'number', 'boolean'].includes(typeof value);
    if (!scalar) {
      return { error: `attribute "${key}" must be a string, number, boolean or null` };
    }
  }
  return { value: JSON.stringify(parsed) };
}

async function* levelRows(source: CsvSource, log: IssueLog): AsyncGenerator<StagedRow> {
  const rows = tableRows<readonly [string, number, string]>(
    source,
    exactHeader(LEVELS_HEADER),
    () => LEVELS_HEADER.length,
    log,
    (fields) => {
      const [dimension = '', depthText = '', name = ''] = fields;
      if (dimension.trim() === '') {
        return { error: 'dimension_code is empty' };
      }
      const depth = parseInteger(depthText, 0, MAX_DEPTH);
      if (depth === undefined) {
        return { error: `depth must be a whole number from 0 to ${MAX_DEPTH}` };
      }
      if (name.trim() === '') {
        return { error: 'name is empty' };
      }
      return { value: [dimension, depth, name] as const };
    },
  );
  for await (const { row, value } of rows) {
    yield [row, ...value];
  }
}

async function* memberRows(source: CsvSource, log: IssueLog): AsyncGenerator<StagedRow> {
  const rows = tableRows<
    readonly [string, string, string, string | null, number, number, string | null]
  >(
    source,
    exactHeader(MEMBERS_HEADER),
    () => MEMBERS_HEADER.length,
    log,
    (fields) => {
      const [dimension = '', code = '', name = '', parent = '', depthText = '', sortText = ''] =
        fields;
      const attributesText = fields[6] ?? '';
      if (dimension.trim() === '') {
        return { error: 'dimension_code is empty' };
      }
      if (code.trim() === '') {
        return { error: 'code is empty' };
      }
      if (name.trim() === '') {
        return { error: 'name is empty' };
      }
      const depth = parseInteger(depthText, 0, MAX_DEPTH);
      if (depth === undefined) {
        return { error: `depth must be a whole number from 0 to ${MAX_DEPTH}` };
      }
      const sortOrder = sortText === '' ? 0 : parseInteger(sortText, 0, SORT_ORDER_LIMIT);
      if (sortOrder === undefined) {
        return { error: 'sort_order must be a whole number' };
      }
      const attributes = parseAttributes(attributesText);
      if ('error' in attributes) {
        return { error: attributes.error };
      }
      return {
        value: [
          dimension,
          code,
          name,
          parent === '' ? null : parent,
          depth,
          sortOrder,
          attributes.value,
        ] as const,
      };
    },
  );
  for await (const { row, value } of rows) {
    yield [row, ...value];
  }
}

/**
 * Stages, validates and merges dimension levels and members. Runs inside the caller's
 * transaction; the merge only runs when validation found nothing.
 */
export async function runMembersImport(
  client: pg.PoolClient,
  files: MembersFiles,
  log: IssueLog,
): Promise<MembersImportResult> {
  await client.query(`
    CREATE TEMP TABLE stage_level (
      row_no integer NOT NULL, dimension_code text NOT NULL, depth integer NOT NULL, name text NOT NULL
    ) ON COMMIT DROP`);
  await client.query(`
    CREATE TEMP TABLE stage_member (
      row_no integer NOT NULL, dimension_code text NOT NULL, code text NOT NULL, name text NOT NULL,
      parent_code text, depth integer NOT NULL, sort_order integer NOT NULL, attributes jsonb
    ) ON COMMIT DROP`);

  const levelCounter = { rows: 0 };
  if (files.levels !== undefined) {
    await copyInto(
      client,
      'stage_level',
      ['row_no', 'dimension_code', 'depth', 'name'],
      counting(levelRows(files.levels, log), levelCounter),
    );
  }
  const memberCounter = { rows: 0 };
  await copyInto(
    client,
    'stage_member',
    [
      'row_no',
      'dimension_code',
      'code',
      'name',
      'parent_code',
      'depth',
      'sort_order',
      'attributes',
    ],
    counting(memberRows(files.members, log), memberCounter),
  );
  const stats: Record<string, number> = {
    levelRows: levelCounter.rows,
    memberRows: memberCounter.rows,
  };
  if (log.hasIssues) {
    return { stats, changed: false };
  }

  await validateLevels(client, log, files.levels?.name ?? 'levels.csv');
  await validateMembers(client, log, files.members.name);
  if (log.hasIssues) {
    return { stats, changed: false };
  }
  const merged = await mergeMembers(client);
  return {
    stats: { ...stats, ...merged },
    changed:
      (merged['levelsCreated'] ?? 0) +
        (merged['membersCreated'] ?? 0) +
        (merged['membersUpdated'] ?? 0) >
      0,
  };
}

async function validateLevels(client: pg.PoolClient, log: IssueLog, file: string): Promise<void> {
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'dimension_code' AS col,
            CASE WHEN d.id IS NULL THEN 'unknown dimension code "' || s.dimension_code || '"'
                 ELSE 'dimension "' || s.dimension_code || '" is the time dimension: its periods are generated, not imported' END AS reason
       FROM stage_level s LEFT JOIN dimension d ON d.code = s.dimension_code
      WHERE d.id IS NULL OR d.kind = 'time'
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, 'depth' AS col,
            'level depth ' || depth || ' of "' || dimension_code || '" is already listed on row ' || first_row AS reason
       FROM (SELECT s.*, min(s.row_no) OVER (PARTITION BY s.dimension_code, s.depth) AS first_row FROM stage_level s) t
      WHERE row_no <> first_row ORDER BY row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'name' AS col,
            'level name "' || s.name || '" of "' || s.dimension_code || '" is already used at depth ' || o.depth || ' on row ' || o.row_no AS reason
       FROM stage_level s
       JOIN stage_level o ON o.dimension_code = s.dimension_code AND o.name = s.name AND o.depth <> s.depth AND o.row_no < s.row_no
      WHERE o.row_no = (SELECT min(x.row_no) FROM stage_level x WHERE x.dimension_code = s.dimension_code AND x.name = s.name AND x.depth <> s.depth AND x.row_no < s.row_no)
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'name' AS col,
            CASE WHEN same_depth.name IS NOT NULL
                 THEN 'depth ' || s.depth || ' of "' || s.dimension_code || '" is already named "' || same_depth.name || '"'
                 ELSE 'level name "' || s.name || '" of "' || s.dimension_code || '" is already used at depth ' || same_name.depth END AS reason
       FROM stage_level s
       JOIN dimension d ON d.code = s.dimension_code
       LEFT JOIN dimension_level same_depth ON same_depth.dimension_id = d.id AND same_depth.depth = s.depth AND same_depth.name <> s.name
       LEFT JOIN dimension_level same_name ON same_name.dimension_id = d.id AND same_name.name = s.name AND same_name.depth <> s.depth
      WHERE same_depth.id IS NOT NULL OR same_name.id IS NOT NULL
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
}

async function validateMembers(client: pg.PoolClient, log: IssueLog, file: string): Promise<void> {
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'dimension_code' AS col,
            CASE WHEN d.id IS NULL THEN 'unknown dimension code "' || s.dimension_code || '"'
                 ELSE 'dimension "' || s.dimension_code || '" is the time dimension: its periods are generated, not imported' END AS reason
       FROM stage_member s LEFT JOIN dimension d ON d.code = s.dimension_code
      WHERE d.id IS NULL OR d.kind = 'time'
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, 'code' AS col,
            'the code "ALL" is reserved for the system root of each dimension' AS reason
       FROM stage_member WHERE code = 'ALL' ORDER BY row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, 'code' AS col,
            'member "' || code || '" of "' || dimension_code || '" is already listed on row ' || first_row AS reason
       FROM (SELECT s.*, min(s.row_no) OVER (PARTITION BY s.dimension_code, s.code) AS first_row FROM stage_member s) t
      WHERE row_no <> first_row ORDER BY row_no LIMIT $LIMIT`,
  );
  // Orphans: a parent that is neither in the file nor already in the model.
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'parent_code' AS col,
            'orphan: parent "' || s.parent_code || '" is not in the file and not in dimension "' || s.dimension_code || '"' AS reason
       FROM stage_member s
      WHERE s.parent_code IS NOT NULL
        AND s.parent_code <> s.code
        AND NOT EXISTS (SELECT 1 FROM stage_member p WHERE p.dimension_code = s.dimension_code AND p.code = s.parent_code)
        AND NOT EXISTS (SELECT 1 FROM member p JOIN dimension d ON d.id = p.dimension_id
                         WHERE d.code = s.dimension_code AND p.code = s.parent_code AND p.parent_id IS NOT NULL)
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
  // Cycles: following parent links from a member comes back to it.
  await runCheck(
    client,
    log,
    file,
    `WITH RECURSIVE walk(row_no, dimension_code, start_code, current_code, steps) AS (
       SELECT row_no, dimension_code, code, parent_code, 1 FROM stage_member WHERE parent_code IS NOT NULL
       UNION ALL
       SELECT w.row_no, w.dimension_code, w.start_code, s.parent_code, w.steps + 1
         FROM walk w JOIN stage_member s ON s.dimension_code = w.dimension_code AND s.code = w.current_code
        WHERE s.parent_code IS NOT NULL AND w.current_code <> w.start_code
          AND w.steps <= (SELECT count(*) FROM stage_member)
     )
     SELECT count(*) OVER () AS total, row_no, 'parent_code' AS col,
            'cycle: following the parents of "' || start_code || '" leads back to it' AS reason
       FROM (SELECT DISTINCT row_no, start_code FROM walk WHERE current_code = start_code) c
      ORDER BY row_no LIMIT $LIMIT`,
  );
  // Level/depth consistency.
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'depth' AS col,
            'no level is defined at depth ' || s.depth || ' of dimension "' || s.dimension_code || '"' AS reason
       FROM stage_member s JOIN dimension d ON d.code = s.dimension_code
      WHERE NOT EXISTS (SELECT 1 FROM dimension_level l WHERE l.dimension_id = d.id AND l.depth = s.depth)
        AND NOT EXISTS (SELECT 1 FROM stage_level l WHERE l.dimension_code = s.dimension_code AND l.depth = s.depth)
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, 'depth' AS col,
            CASE WHEN parent_depth IS NULL
                 THEN 'depth ' || depth || ' needs a parent_code: members without a parent sit at depth 0'
                 WHEN parent_depth = -1 THEN 'depth ' || depth || ' is wrong for a member without a parent: it must be 0'
                 ELSE 'depth ' || depth || ' is wrong: its parent "' || parent_code || '" is at depth ' || parent_depth || ', so it must be ' || (parent_depth + 1) END AS reason
       FROM (
         SELECT s.row_no, s.depth, s.parent_code,
                CASE WHEN s.parent_code IS NULL THEN -1
                     ELSE COALESCE(
                       (SELECT p.depth FROM stage_member p WHERE p.dimension_code = s.dimension_code AND p.code = s.parent_code ORDER BY p.row_no LIMIT 1),
                       (SELECT l.depth FROM member p JOIN dimension d ON d.id = p.dimension_id
                          JOIN dimension_level l ON l.id = p.level_id
                         WHERE d.code = s.dimension_code AND p.code = s.parent_code)) END AS parent_depth
           FROM stage_member s
       ) t
      WHERE parent_depth IS NOT NULL AND depth <> parent_depth + 1
      ORDER BY row_no LIMIT $LIMIT`,
  );
  // A member that already has children cannot change level.
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'depth' AS col,
            'member "' || s.code || '" has children, so its level cannot change' AS reason
       FROM stage_member s
       JOIN dimension d ON d.code = s.dimension_code
       JOIN member m ON m.dimension_id = d.id AND m.code = s.code
       JOIN dimension_level l ON l.id = m.level_id
      WHERE l.depth <> s.depth AND EXISTS (SELECT 1 FROM member c WHERE c.parent_id = m.id)
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
  // A member used by intersections must stay a leaf.
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'parent_code' AS col,
            'parent "' || s.parent_code || '" is used by intersections and cannot get children' AS reason
       FROM stage_member s
       JOIN dimension d ON d.code = s.dimension_code
       JOIN member p ON p.dimension_id = d.id AND p.code = s.parent_code
       LEFT JOIN member own ON own.dimension_id = d.id AND own.code = s.code
      WHERE (own.id IS NULL OR own.parent_id IS DISTINCT FROM p.id)
        AND EXISTS (SELECT 1 FROM intersection i WHERE i.member_ids @> ARRAY[p.id])
      ORDER BY s.row_no LIMIT $LIMIT`,
  );
}

async function mergeMembers(client: pg.PoolClient): Promise<Record<string, number>> {
  const levels = await client.query(
    `INSERT INTO dimension_level (dimension_id, name, depth)
     SELECT d.id, s.name, s.depth
       FROM (SELECT DISTINCT ON (dimension_code, depth) dimension_code, depth, name FROM stage_level ORDER BY dimension_code, depth, row_no) s
       JOIN dimension d ON d.code = s.dimension_code
      -- Not ON CONFLICT: the depth constraint is deferrable (levels are reordered), so it cannot
      -- be an arbiter.
      WHERE NOT EXISTS (SELECT 1 FROM dimension_level l WHERE l.dimension_id = d.id AND l.depth = s.depth)`,
  );
  // Every dimension that gets members needs its system root "All".
  await client.query(
    `INSERT INTO member (dimension_id, code, name)
     SELECT d.id, 'ALL', 'All' FROM dimension d
      WHERE d.code IN (SELECT dimension_code FROM stage_member)
        AND NOT EXISTS (SELECT 1 FROM member r WHERE r.dimension_id = d.id AND r.parent_id IS NULL)`,
  );
  const depths = await client.query<{ depth: number }>(
    'SELECT DISTINCT depth FROM stage_member ORDER BY depth',
  );
  let created = 0;
  let updated = 0;
  for (const { depth } of depths.rows) {
    // Parents sit one level up, so they are merged before their children.
    const result = await client.query<{ inserted: boolean }>(
      `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order, attributes)
       SELECT d.id, s.code, s.name, p.id, l.id, s.sort_order, s.attributes
         FROM stage_member s
         JOIN dimension d ON d.code = s.dimension_code
         JOIN dimension_level l ON l.dimension_id = d.id AND l.depth = s.depth
         JOIN member p ON p.dimension_id = d.id AND p.code = COALESCE(s.parent_code, 'ALL')
        WHERE s.depth = $1
        ORDER BY s.row_no
       ON CONFLICT (dimension_id, code) DO UPDATE
          SET name = EXCLUDED.name, parent_id = EXCLUDED.parent_id, level_id = EXCLUDED.level_id,
              sort_order = EXCLUDED.sort_order, attributes = EXCLUDED.attributes
        WHERE (member.name, member.parent_id, member.level_id, member.sort_order, member.attributes)
              IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.parent_id, EXCLUDED.level_id, EXCLUDED.sort_order, EXCLUDED.attributes)
       RETURNING (xmax = 0) AS inserted`,
      [depth],
    );
    for (const row of result.rows) {
      if (row.inserted) {
        created += 1;
      } else {
        updated += 1;
      }
    }
  }
  const total = await client.query<{ total: string }>('SELECT count(*) AS total FROM stage_member');
  const rowsRead = Number(total.rows[0]?.total ?? 0);
  return {
    levelsCreated: levels.rowCount ?? 0,
    membersCreated: created,
    membersUpdated: updated,
    membersUnchanged: rowsRead - created - updated,
  };
}
