'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { setupDatabase } = require('../src/scripts/setupDatabase');

const connectionString = process.env.TEST_DATABASE_URL;

test('database setup is repeatable and preserves existing schema and records', {
  skip: !connectionString && 'Set TEST_DATABASE_URL to run PostgreSQL migration tests',
}, async (t) => {
  const adminPool = new Pool({ connectionString, max: 2 });
  const schema = `setup_migration_it_${randomUUID().replace(/-/g, '')}`;
  const seedEnv = {
    SEED_ADMIN_PASSWORD: 'admin-integration-password-2026',
    SEED_AGENT_PASSWORD: 'agent-integration-password-2026',
  };
  const logger = { log() {}, error() {} };

  async function runSetup(env) {
    const dbPool = new Pool({
      connectionString,
      max: 2,
      options: `-c search_path=${schema}`,
    });
    await setupDatabase({ dbPool, env, logger });
  }

  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);

    await runSetup(seedEnv);

    const documentColumns = await adminPool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'documents'
          AND column_name IN ('file_path', 'file_size', 'file_mime', 'owner_id')`,
      [schema],
    );
    assert.deepEqual(
      documentColumns.rows.map(({ column_name }) => column_name).sort(),
      ['file_mime', 'file_path', 'file_size', 'owner_id'],
    );

    const activeColumn = await adminPool.query(
      `SELECT column_name, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'is_active'`,
      [schema],
    );
    assert.equal(activeColumn.rows.length, 1);
    assert.equal(activeColumn.rows[0].is_nullable, 'NO');
    assert.match(activeColumn.rows[0].column_default, /true/i);

    const initial = await adminPool.query(
      `SELECT
        (SELECT count(*)::int FROM "${schema}".users) AS users,
        (SELECT count(*)::int FROM "${schema}".branches) AS branches,
        (SELECT count(*)::int FROM "${schema}".departments) AS departments,
        (SELECT count(*)::int FROM "${schema}".products) AS products`,
    );
    assert.equal(initial.rows[0].users, 2);
    assert.ok(initial.rows[0].branches > 0);
    assert.ok(initial.rows[0].departments > 0);
    assert.ok(initial.rows[0].products > 0);

    const preservedUser = await adminPool.query(
      `INSERT INTO "${schema}".users (name, email, password_hash, role)
       VALUES ('Migration Test User', 'migration-preserved@example.test', 'not-a-login-credential', 'Viewer')
       RETURNING id`,
    );
    await adminPool.query(
      `INSERT INTO "${schema}".branches (name, code) VALUES ('Custom Test Branch', 'ITX')`,
    );
    await adminPool.query(`ALTER TABLE "${schema}".documents ADD COLUMN file_url TEXT`);
    const legacyDocument = await adminPool.query(
      `INSERT INTO "${schema}".documents (archive_reference_number, physical_placement, title, type, file_url)
       VALUES ('AI/ITX/001/26', 'Temporary Location', 'Legacy file', 'Claim File', '/legacy/file.pdf')
       RETURNING id`,
    );

    // Simulate a legacy database whose users table predates account activation.
    await adminPool.query('ALTER TABLE "' + schema + '".users DROP COLUMN is_active');

    // Existing seed accounts must not require seed passwords on later runs.
    await runSetup({});

    const restoredActiveColumn = await adminPool.query(
      `SELECT is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'is_active'`,
      [schema],
    );
    assert.equal(restoredActiveColumn.rows.length, 1);
    assert.equal(restoredActiveColumn.rows[0].is_nullable, 'NO');
    assert.match(restoredActiveColumn.rows[0].column_default, /true/i);

    const migratedDocument = await adminPool.query(
      `SELECT file_path FROM "${schema}".documents WHERE id = $1`,
      [legacyDocument.rows[0].id],
    );
    assert.equal(migratedDocument.rows[0].file_path, '/legacy/file.pdf');

    const after = await adminPool.query(
      `SELECT
        (SELECT count(*)::int FROM "${schema}".users) AS users,
        (SELECT count(*)::int FROM "${schema}".branches) AS branches,
        (SELECT count(*)::int FROM "${schema}".departments) AS departments,
        (SELECT count(*)::int FROM "${schema}".products) AS products,
        (SELECT count(*)::int FROM "${schema}".users WHERE id = $1) AS preserved_user,
        (SELECT count(*)::int FROM "${schema}".branches WHERE code = 'ITX') AS preserved_branch,
        (SELECT count(*)::int FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = $2 AND t.typname IN
            ('user_role', 'file_type', 'file_status', 'request_status', 'notification_type')) AS enum_count`,
      [preservedUser.rows[0].id, schema],
    );

    assert.deepEqual(
      {
        users: after.rows[0].users,
        branches: after.rows[0].branches,
        departments: after.rows[0].departments,
        products: after.rows[0].products,
      },
      {
        users: initial.rows[0].users + 1,
        branches: initial.rows[0].branches + 1,
        departments: initial.rows[0].departments,
        products: initial.rows[0].products,
      },
    );
    assert.equal(after.rows[0].preserved_user, 1);
    assert.equal(after.rows[0].preserved_branch, 1);
    assert.equal(after.rows[0].enum_count, 5);
  } finally {
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});


test('enum migration phase rolls back all enum changes when one type cannot be upgraded', {
  skip: !connectionString && 'Set TEST_DATABASE_URL to run PostgreSQL migration tests',
}, async () => {
  const adminPool = new Pool({ connectionString, max: 2 });
  const schema = `setup_enum_rollback_it_${randomUUID().replace(/-/g, '')}`;
  const dbPool = new Pool({
    connectionString,
    max: 2,
    options: `-c search_path=${schema}`,
  });
  const logger = { log() {}, error() {} };

  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    await adminPool.query(`CREATE DOMAIN "${schema}".file_type AS TEXT`);

    await assert.rejects(
      setupDatabase({ dbPool, env: {}, logger }),
      /file_type|enum|ALTER TYPE/i,
    );

    const createdUserRole = await adminPool.query(
      `SELECT count(*)::int AS count FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = $1 AND t.typname = 'user_role'`,
      [schema],
    );
    assert.equal(createdUserRole.rows[0].count, 0);

    const userTables = await adminPool.query(
      `SELECT count(*)::int AS count FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'users'`,
      [schema],
    );
    assert.equal(userTables.rows[0].count, 0);
  } finally {
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});


test('failed seed phase rolls back schema changes while keeping the committed enum phase', {
  skip: !connectionString && 'Set TEST_DATABASE_URL to run PostgreSQL migration tests',
}, async () => {
  const adminPool = new Pool({ connectionString, max: 2 });
  const schema = `setup_schema_rollback_it_${randomUUID().replace(/-/g, '')}`;
  const dbPool = new Pool({
    connectionString,
    max: 2,
    options: `-c search_path=${schema}`,
  });

  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    await assert.rejects(
      setupDatabase({ dbPool, env: {}, logger: { log() {}, error() {} } }),
      /Cannot seed Admin account.*SEED_ADMIN_PASSWORD/,
    );

    const state = await adminPool.query(
      `SELECT
        (SELECT count(*)::int FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = $1 AND t.typname IN
            ('user_role', 'file_type', 'file_status', 'request_status', 'notification_type')) AS enum_count,
        (SELECT count(*)::int FROM information_schema.tables
          WHERE table_schema = $1) AS table_count`,
      [schema],
    );

    assert.equal(state.rows[0].enum_count, 5);
    assert.equal(state.rows[0].table_count, 0);
  } finally {
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
