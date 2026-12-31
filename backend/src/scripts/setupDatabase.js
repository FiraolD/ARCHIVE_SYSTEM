let defaultPool;

function getDefaultPool() {
  if (!defaultPool) defaultPool = require('../config/database').pool;
  return defaultPool;
}
const bcrypt = require('bcryptjs');
const { getRequiredSeedPassword } = require('../utils/seedCredentials');

/**
 * INSUREARCH database setup / migration script.
 *
 * Idempotent: safe to run multiple times.
 * - Creates ENUM types (and adds missing values on existing databases).
 * - Creates all tables used by the application.
 * - Adds columns that later versions of the code rely on.
 * - Seeds Admin/Agent accounts only when explicit, strong seed passwords are configured.
 * - Seeds reference data only when the corresponding tables are empty.
 */

async function createEnumTypes(client) {
  // Run enum creation and additions in a dedicated transaction. This phase is
  // committed before the schema/data transaction consumes new enum labels.
  const enums = [
    { name: 'user_role', values: ['Admin', 'File Clerk', 'Agent', 'Viewer'] },
    { name: 'file_type', values: ['Claim File', 'Circular', 'Policy', 'Billing', 'Correspondence'] },
    { name: 'file_status', values: ['Active', 'Checked-out', 'Settled Claims', 'Returned'] },
    { name: 'request_status', values: ['Pending', 'Approved', 'Return Pending', 'Returned', 'Rejected', 'Overdue'] },
    { name: 'notification_type', values: ['info', 'warning', 'error', 'success'] },
  ];

  for (const enumType of enums) {
    const values = enumType.values.map(value => `'${value}'`).join(', ');
    // Catch duplicate_object inside a DO block's subtransaction. Catching a
    // failed CREATE TYPE in JavaScript leaves the surrounding transaction
    // aborted, so subsequent ALTER TYPE statements would fail with 25P02.
    await client.query(`
      DO $enum_create$
      BEGIN
        CREATE TYPE ${enumType.name} AS ENUM (${values});
      EXCEPTION
        WHEN duplicate_object THEN NULL;
      END
      $enum_create$;
    `);

    // Values are fixed constants defined above, not user input.
    for (const value of enumType.values) {
      await client.query(`ALTER TYPE ${enumType.name} ADD VALUE IF NOT EXISTS '${value}'`);
    }
  }
}

async function createTables(client) {
  // Users
  await client.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) NOT NULL,
      email VARCHAR(100) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      role user_role NOT NULL DEFAULT 'Agent',
      avatar TEXT,
      department_name VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_login TIMESTAMP
    )
  `);

  // Branches
  await client.query(`
    CREATE TABLE IF NOT EXISTS branches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) NOT NULL,
      code VARCHAR(10) UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by UUID REFERENCES users(id)
    )
  `);

  // Departments
  await client.query(`
    CREATE TABLE IF NOT EXISTS departments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) NOT NULL,
      code VARCHAR(20) UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by UUID REFERENCES users(id)
    )
  `);

  // Products
  await client.query(`
    CREATE TABLE IF NOT EXISTS products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by UUID REFERENCES users(id)
    )
  `);

  // Cabinets
  await client.query(`
    CREATE TABLE IF NOT EXISTS cabinets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      number VARCHAR(50) UNIQUE NOT NULL,
      drawers TEXT[] NOT NULL,
      branch_id UUID REFERENCES branches(id),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by UUID REFERENCES users(id)
    )
  `);

  // Drawer assignments (drawer -> branch, with history)
  await client.query(`
    CREATE TABLE IF NOT EXISTS drawer_assignments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      cabinet_id UUID NOT NULL REFERENCES cabinets(id) ON DELETE CASCADE,
      drawer_number VARCHAR(10) NOT NULL,
      branch_id UUID NOT NULL REFERENCES branches(id),
      assigned_by UUID REFERENCES users(id),
      assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ended_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Boxes
  await client.query(`
    CREATE TABLE IF NOT EXISTS boxes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      identifier VARCHAR(50) UNIQUE NOT NULL,
      file_type file_type NOT NULL,
      branch_code VARCHAR(10) REFERENCES branches(code),
      sequence_number INTEGER NOT NULL,
      year VARCHAR(2) NOT NULL,
      cabinet_id UUID REFERENCES cabinets(id),
      drawer_number VARCHAR(10),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by UUID REFERENCES users(id)
    )
  `);

  // Documents
  await client.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      archive_reference_number VARCHAR(50) UNIQUE NOT NULL,
      physical_placement TEXT NOT NULL,
      title VARCHAR(255) NOT NULL,
      type file_type NOT NULL,
      status file_status NOT NULL DEFAULT 'Active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      owner_id UUID REFERENCES users(id),
      file_size BIGINT,
      file_path TEXT,
      file_mime VARCHAR(255),

      -- Claim File specific fields
      insured_name VARCHAR(255),
      policy_number VARCHAR(50),
      claim_number VARCHAR(50),
      estimated_loss DECIMAL(15,2),
      branch_id UUID REFERENCES branches(id),
      department_id UUID REFERENCES departments(id),
      product_id UUID REFERENCES products(id),
      product_custom_fields JSONB,

      -- Circular specific fields
      circular_date DATE,

      -- Common fields
      date_added DATE,
      received_by VARCHAR(100),
      delivered_by VARCHAR(100),
      receiver_remark TEXT,

      -- Location fields
      box_id UUID REFERENCES boxes(id),
      cabinet_id UUID REFERENCES cabinets(id),
      drawer_number VARCHAR(10)
    )
  `);

  // Document version history
  await client.query(`
    CREATE TABLE IF NOT EXISTS document_versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_by UUID REFERENCES users(id),
      changes TEXT NOT NULL,
      file_path TEXT
    )
  `);

  // File requests (includes denormalized document/requester snapshots used by reports)
  await client.query(`
    CREATE TABLE IF NOT EXISTS file_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id UUID REFERENCES documents(id),
      requested_by UUID REFERENCES users(id),
      request_date DATE NOT NULL,
      requester_name VARCHAR(150),
      expected_return_date DATE NOT NULL,
      actual_return_date DATE,
      status request_status NOT NULL DEFAULT 'Pending',
      notes TEXT,
      request_reference VARCHAR(50),
      rejection_reason TEXT,
      approved_by UUID REFERENCES users(id),
      approved_at TIMESTAMP,
      processed_by UUID REFERENCES users(id),
      processed_at TIMESTAMP,
      policy_number VARCHAR(50),
      claim_number VARCHAR(50),
      insured_name VARCHAR(255),
      requester_department VARCHAR(100),
      requester_department_name VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Audit trail
  await client.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      user_id UUID REFERENCES users(id),
      user_name VARCHAR(100),
      action VARCHAR(100) NOT NULL,
      resource VARCHAR(255) NOT NULL,
      details TEXT,
      ip_address INET,
      user_agent TEXT
    )
  `);

  // Notifications
  await client.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      type notification_type NOT NULL,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      read BOOLEAN DEFAULT FALSE,
      user_id UUID REFERENCES users(id),
      related_id UUID,
      admin_only BOOLEAN DEFAULT FALSE
    )
  `);

  // Generated reports archive
  await client.query(`
    CREATE TABLE IF NOT EXISTS generated_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      report_name VARCHAR(255) NOT NULL,
      report_type VARCHAR(100) NOT NULL,
      file_format VARCHAR(10) NOT NULL,
      file_size VARCHAR(20),
      file_path TEXT,
      report_data JSONB,
      created_by UUID REFERENCES users(id),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function upgradeExistingTables(client) {
  // Columns required by current code, added if a database predates them.
  const columnUpgrades = [
    { table: 'users', column: 'must_change_password', type: 'BOOLEAN NOT NULL DEFAULT FALSE' },
    { table: 'users', column: 'is_active', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
    { table: 'users', column: 'department_name', type: 'VARCHAR(100)' },
    { table: 'documents', column: 'owner_id', type: 'UUID REFERENCES users(id)' },
    { table: 'documents', column: 'file_size', type: 'BIGINT' },
    { table: 'documents', column: 'file_path', type: 'TEXT' },
    { table: 'documents', column: 'file_mime', type: 'VARCHAR(255)' },
    { table: 'documents', column: 'product_custom_fields', type: 'JSONB' },
    { table: 'file_requests', column: 'requester_name', type: 'VARCHAR(150)' },
    { table: 'file_requests', column: 'request_reference', type: 'VARCHAR(50)' },
    { table: 'file_requests', column: 'rejection_reason', type: 'TEXT' },
    { table: 'file_requests', column: 'approved_by', type: 'UUID REFERENCES users(id)' },
    { table: 'file_requests', column: 'approved_at', type: 'TIMESTAMP' },
    { table: 'file_requests', column: 'processed_by', type: 'UUID REFERENCES users(id)' },
    { table: 'file_requests', column: 'processed_at', type: 'TIMESTAMP' },
    { table: 'file_requests', column: 'policy_number', type: 'VARCHAR(50)' },
    { table: 'file_requests', column: 'claim_number', type: 'VARCHAR(50)' },
    { table: 'file_requests', column: 'insured_name', type: 'VARCHAR(255)' },
    { table: 'file_requests', column: 'requester_department', type: 'VARCHAR(100)' },
    { table: 'file_requests', column: 'requester_department_name', type: 'VARCHAR(100)' },
    { table: 'documents', column: 'legacy_source', type: 'VARCHAR(50)' },
    { table: 'documents', column: 'legacy_id', type: 'VARCHAR(50)' }
  ];

  for (const { table, column, type } of columnUpgrades) {
    await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
  }

  // Normalize pre-existing nullable account-status columns before enforcing the invariant.
  await client.query('UPDATE users SET is_active = TRUE WHERE is_active IS NULL');
  await client.query('ALTER TABLE users ALTER COLUMN is_active SET DEFAULT TRUE');
  await client.query('ALTER TABLE users ALTER COLUMN is_active SET NOT NULL');

  await client.query(`
    DO $document_file_migration$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'documents'
           AND column_name = 'file_url'
      ) THEN
        EXECUTE 'UPDATE documents
                    SET file_path = COALESCE(file_path, file_url)
                  WHERE file_path IS NULL AND file_url IS NOT NULL';
      END IF;

      IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'documents'
           AND column_name = 'created_by'
      ) THEN
        EXECUTE 'UPDATE documents
                    SET owner_id = COALESCE(owner_id, created_by)
                  WHERE owner_id IS NULL AND created_by IS NOT NULL';
      END IF;
    END;
    $document_file_migration$;
  `);
}

async function createIndexes(client) {
  // Do not silently rewrite historical references: fail with an actionable
  // migration error if existing data prevents enforcing uniqueness.
  await client.query(`
    DO $request_reference_unique_migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_indexes
         WHERE schemaname = current_schema()
           AND indexname = 'idx_file_requests_request_reference_unique'
      ) AND EXISTS (
        SELECT request_reference
          FROM file_requests
         WHERE request_reference IS NOT NULL
         GROUP BY request_reference
        HAVING COUNT(*) > 1
      ) THEN
        RAISE EXCEPTION 'Cannot enforce unique file request references: duplicate non-null request_reference values exist. Resolve duplicates before rerunning database setup.';
      END IF;
    END;
    $request_reference_unique_migration$;
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_documents_archive_ref ON documents(archive_reference_number);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_legacy_unique ON documents (legacy_source, legacy_id) WHERE legacy_source IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
    CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(type);
    CREATE INDEX IF NOT EXISTS idx_documents_branch ON documents(branch_id);
    CREATE INDEX IF NOT EXISTS idx_file_requests_status ON file_requests(status);
    CREATE INDEX IF NOT EXISTS idx_file_requests_requested_by ON file_requests(requested_by);
    CREATE INDEX IF NOT EXISTS idx_file_requests_dates ON file_requests(request_date, expected_return_date);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_file_requests_request_reference_unique
      ON file_requests(request_reference) WHERE request_reference IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, read);
    CREATE INDEX IF NOT EXISTS idx_drawer_assignments_active ON drawer_assignments(cabinet_id) WHERE ended_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_drawer_assignments_active_branch
      ON drawer_assignments(cabinet_id, drawer_number, branch_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_generated_reports_created ON generated_reports(created_at DESC);
  `);
}

async function seedData(client, env = process.env) {
  // Never create privileged accounts with predictable fallback credentials.
  // Existing accounts do not need seed passwords; new accounts require explicit,
  // independently configured secrets supplied by the operator.
  const seedAccounts = [
    {
      email: 'admin@insurearch.com',
      name: 'Admin User',
      role: 'Admin',
      avatar: 'https://images.unsplash.com/photo-1494790108377-be9c29b29330',
      passwordEnv: 'SEED_ADMIN_PASSWORD',
    },
    {
      email: 'agent@insurearch.com',
      name: 'Agent User',
      role: 'Agent',
      avatar: 'https://images.unsplash.com/photo-1472099645785-5658abf4ff4f',
      passwordEnv: 'SEED_AGENT_PASSWORD',
    },
  ];

  for (const account of seedAccounts) {
    const existing = await client.query('SELECT 1 FROM users WHERE email = $1 LIMIT 1', [account.email]);
    if (existing.rowCount > 0) continue;

    let password;
    try {
      password = getRequiredSeedPassword(account.passwordEnv, env);
    } catch (error) {
      throw new Error(`Cannot seed ${account.role} account: ${error.message}`);
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await client.query(
      `INSERT INTO users (name, email, password_hash, role, avatar, must_change_password)
       VALUES ($1, $2, $3, $4, $5, TRUE)`,
      [account.name, account.email, passwordHash, account.role, account.avatar]
    );
  }

  // Sample branches if none exist
  const branchCount = await client.query('SELECT COUNT(*) FROM branches');
  if (parseInt(branchCount.rows[0].count) === 0) {
    await client.query(`
      INSERT INTO branches (name, code) VALUES
      ('Lagos Main', 'LGS'),
      ('Abuja Office', 'ABJ'),
      ('Port Harcourt', 'PHC'),
      ('Bole', 'BOL')
    `);
  }

  // Sample departments if none exist
  const deptCount = await client.query('SELECT COUNT(*) FROM departments');
  if (parseInt(deptCount.rows[0].count) === 0) {
    await client.query(`
      INSERT INTO departments (name, code) VALUES
      ('Claims', 'CLM-DEPT'),
      ('Underwriting', 'UND-DEPT'),
      ('Admin', 'ADM-DEPT')
    `);
  }

  // Sample products if none exist
  const productCount = await client.query('SELECT COUNT(*) FROM products');
  if (parseInt(productCount.rows[0].count) === 0) {
    await client.query(`
      INSERT INTO products (name) VALUES
      ('Auto Gold Plan'),
      ('Life Cover Plus'),
      ('Health Insurance Plan A')
    `);
  }
}

async function setupDatabase(options = {}) {
  const {
    dbPool = getDefaultPool(),
    env = process.env,
    logger = console,
    closePool = true,
  } = options;
  const client = await dbPool.connect();

  try {
    // Phase 1: apply enum creation/value additions atomically. Commit this phase
    // before tables/data use any newly-added enum labels; PostgreSQL does not
    // allow a newly-added enum value to be used until its transaction commits.
    await client.query('BEGIN');
    await createEnumTypes(client);
    await client.query('COMMIT');

    // Phase 2: schema, indexes, legacy data repair, and seed data are atomic.
    await client.query('BEGIN');
    await createTables(client);
    await upgradeExistingTables(client);

    // Legacy workflow used request status 'Returned' while the document was
    // still in document status 'Returned' awaiting archive staff verification.
    // Reclassify only that unmistakably pending pair; completed returns have an
    // Active document and remain Returned.
    await client.query(`
      UPDATE file_requests fr
         SET status = 'Return Pending'
        FROM documents d
       WHERE d.id = fr.document_id
         AND fr.status = 'Returned'
         AND d.status = 'Returned'
    `);

    await createIndexes(client);
    await seedData(client, env);
    await client.query('COMMIT');

    logger.log('✅ Database setup completed successfully');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // A ROLLBACK failure means we are outside the failed transaction; ignore.
    }
    logger.error('❌ Error setting up database:', error);
    throw error;
  } finally {
    client.release();
    if (closePool) await dbPool.end();
  }
}

if (require.main === module) {
  setupDatabase().catch(() => {
    process.exitCode = 1;
  });
}

module.exports = {
  createEnumTypes,
  createTables,
  upgradeExistingTables,
  createIndexes,
  seedData,
  setupDatabase,
};
