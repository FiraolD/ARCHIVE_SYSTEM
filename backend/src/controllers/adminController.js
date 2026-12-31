// src/controllers/adminController.js
const database = require('../config/database');

const MAX_ROWS = 1000;
const STATEMENT_TIMEOUT_MS = 30000;
const MAX_QUERY_LENGTH = 100000;

async function audit(user, action, details, req) {
  try {
    await database.query(
      `INSERT INTO audit_logs
        (user_id, user_name, action, resource, details, ip_address, user_agent, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
      [
        user?.id ?? null,
        user?.name ?? 'System',
        action,
        'Admin SQL Console',
        details,
        req.ip,
        req.get('user-agent'),
      ]
    );
  } catch (error) {
    // Audit failure must be visible to operators without leaking into the API response.
    console.error('Admin SQL audit write failed:', error.message);
  }
}

exports.executeQuery = async (req, res) => {
  const startedAt = Date.now();
  const { sql, allowWrite = false } = req.body || {};

  if (typeof sql !== 'string' || !sql.trim()) {
    return res.status(400).json({ error: 'SQL query is required' });
  }
  if (sql.length > MAX_QUERY_LENGTH) {
    return res.status(400).json({ error: 'SQL query exceeds the 100KB limit' });
  }
  if (typeof allowWrite !== 'boolean') {
    return res.status(400).json({ error: 'allowWrite must be a boolean' });
  }

  const statement = sql.trim();
  let client;

  try {
    // Select a dedicated identity. Missing credentials fail closed; application
    // DB credentials are never used as a fallback for this endpoint.
    const queryPool = database.getAdminSqlPool(allowWrite);
    client = await queryPool.connect();

    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);

    // Extended protocol rejects multiple SQL commands in a single prepared
    // statement. PostgreSQL role grants remain the actual authorization boundary.
    const result = await client.query({ text: statement, queryMode: 'extended' });
    await client.query('COMMIT');

    const resultRows = result.rows || [];
    const truncated = resultRows.length > MAX_ROWS;
    const rows = truncated ? resultRows.slice(0, MAX_ROWS) : resultRows;
    const command = result.command || 'UNKNOWN';
    const duration = Date.now() - startedAt;

    await audit(
      req.user,
      allowWrite ? 'admin.sql.write' : 'admin.sql.read',
      `${command} | ${statement.slice(0, 500)}${statement.length > 500 ? '...' : ''}`,
      req
    );

    return res.json({
      statementType: command,
      command,
      rowCount: result.rowCount || 0,
      duration,
      truncated,
      rows,
      fields: result.fields?.map(field => ({
        name: field.name,
        dataTypeID: field.dataTypeID,
      })) || [],
      isWrite: allowWrite,
      // DDL is not granted to either SQL-console role.
      isDDL: false,
    });
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original query error.
      }
    }

    const isConfigurationError = error.code === 'ADMIN_SQL_CREDENTIALS_NOT_CONFIGURED';
    const statusCode = isConfigurationError ? 503 : 400;

    await audit(
      req.user,
      'admin.sql.error',
      `${isConfigurationError ? 'SQL console credentials unavailable' : 'SQL execution failed'} | code=${error.code || 'UNKNOWN'}`,
      req
    );

    console.error('Admin SQL execution failed:', error.code || error.message);

    return res.status(statusCode).json({
      error: isConfigurationError
        ? error.message
        : 'SQL execution failed. Check the query and the permissions of the configured SQL-console database role.',
      code: error.code,
      duration: Date.now() - startedAt,
    });
  } finally {
    if (client) client.release();
  }
};
