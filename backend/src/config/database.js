const { Pool } = require('pg');
require('dotenv').config();

const basePoolConfig = {
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  database: process.env.DB_NAME,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
};

const pool = new Pool({
  ...basePoolConfig,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

pool.on('connect', () => {
  console.log('Connected to PostgreSQL application database');
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle application database client', err);
});

/*
 * The SQL console must never use the application's normal database identity.
 * Pools are created only when a complete, dedicated credential pair exists.
 * There is deliberately no fallback to DB_USER / DB_PASSWORD.
 */
let adminSqlReadPool;
let adminSqlWritePool;

function getAdminSqlPool(allowWrite) {
  const prefix = allowWrite ? 'ADMIN_SQL_WRITER' : 'ADMIN_SQL_READONLY';
  const user = process.env[`${prefix}_DB_USER`];
  const password = process.env[`${prefix}_DB_PASSWORD`];

  if (!user || !password) {
    const mode = allowWrite ? 'write' : 'read-only';
    const error = new Error(`Admin SQL console ${mode} credentials are not configured`);
    error.code = 'ADMIN_SQL_CREDENTIALS_NOT_CONFIGURED';
    throw error;
  }

  if (allowWrite) {
    if (!adminSqlWritePool) {
      adminSqlWritePool = new Pool({
        ...basePoolConfig,
        user,
        password,
        max: 2,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 3000,
        application_name: 'INSUREARCH-admin-sql-writer',
      });
      adminSqlWritePool.on('error', (err) => {
        console.error('Unexpected error on admin SQL writer connection', err);
      });
    }
    return adminSqlWritePool;
  }

  if (!adminSqlReadPool) {
    adminSqlReadPool = new Pool({
      ...basePoolConfig,
      user,
      password,
      max: 2,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 3000,
      application_name: 'INSUREARCH-admin-sql-readonly',
    });
    adminSqlReadPool.on('error', (err) => {
      console.error('Unexpected error on admin SQL read-only connection', err);
    });
  }
  return adminSqlReadPool;
}

/**
 * Run a set of queries inside a transaction.
 * @param {(client) => Promise<any>} fn - receives a dedicated client; use client.query(...)
 * @returns {Promise<any>} the value returned by fn
 */
const withTransaction = async (fn) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

module.exports = {
  query: (text, params) => pool.query(text, params),
  withTransaction,
  getAdminSqlPool,
  pool
};

// Test connection immediately
pool.connect((err, client, release) => {
  if (err) {
    console.error('Database connection failed. Check PostgreSQL service, DB credentials, database name, and network settings.');
  } else {
    console.log('Application database connected successfully');
    release();
  }
});
