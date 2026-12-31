'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const databasePath = require.resolve('../src/config/database');
const originalDatabaseModule = require.cache[databasePath];

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function makeHarness({ result, queryError, missingCredentials = false } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(query) {
      calls.push(query);
      if (queryError && typeof query === 'object' && query.text) throw queryError;
      if (typeof query === 'string' && query.startsWith('SET LOCAL')) return { rows: [] };
      if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') return { rows: [] };
      return result || {
        command: 'SELECT',
        rowCount: 1,
        rows: [{ id: 1 }],
        fields: [{ name: 'id', dataTypeID: 23 }],
      };
    },
    release() { released = true; },
  };

  const auditCalls = [];
  const databaseStub = {
    query: async (...args) => { auditCalls.push(args); return { rows: [], rowCount: 1 }; },
    getAdminSqlPool: (allowWrite) => {
      if (missingCredentials) {
        const error = new Error('Admin SQL console credentials are not configured');
        error.code = 'ADMIN_SQL_CREDENTIALS_NOT_CONFIGURED';
        throw error;
      }
      calls.push({ selectedPool: allowWrite ? 'writer' : 'readonly' });
      return { connect: async () => client };
    },
  };

  require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true, exports: databaseStub,
  };
  delete require.cache[require.resolve('../src/controllers/adminController')];
  const controller = require('../src/controllers/adminController');

  return {
    controller, calls, auditCalls, client,
    get released() { return released; },
    restore() {
      if (originalDatabaseModule) require.cache[databasePath] = originalDatabaseModule;
      else delete require.cache[databasePath];
      delete require.cache[require.resolve('../src/controllers/adminController')];
    },
  };
}

function request(body = {}) {
  return {
    body,
    user: { id: 'admin-1', name: 'Test Admin' },
    ip: '127.0.0.1',
    get: () => 'test-agent',
  };
}

test('read mode selects the dedicated read-only pool and uses a transaction-scoped timeout', async (t) => {
  const h = makeHarness();
  t.after(h.restore);
  const res = responseRecorder();

  await h.controller.executeQuery(request({ sql: 'SELECT 1', allowWrite: false }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(h.calls[0].selectedPool, 'readonly');
  assert.ok(h.calls.includes('BEGIN'));
  assert.ok(h.calls.some(call => typeof call === 'string' && call.startsWith('SET LOCAL statement_timeout')));
  assert.ok(h.calls.includes('COMMIT'));
  assert.equal(h.released, true);
});

test('write mode selects the dedicated restricted writer pool', async (t) => {
  const h = makeHarness({ result: {
    command: 'UPDATE', rowCount: 1, rows: [], fields: [],
  } });
  t.after(h.restore);
  const res = responseRecorder();

  await h.controller.executeQuery(request({ sql: 'UPDATE documents SET title = title', allowWrite: true }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(h.calls[0].selectedPool, 'writer');
  assert.equal(res.body.isWrite, true);
});

test('missing dedicated credentials fail closed without executing SQL', async (t) => {
  const h = makeHarness({ missingCredentials: true });
  t.after(h.restore);
  const res = responseRecorder();

  await h.controller.executeQuery(request({ sql: 'SELECT 1', allowWrite: false }), res);

  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /credentials are not configured/);
  assert.equal(h.calls.length, 0);
});

test('database permission errors are rolled back and returned without SQL detail leakage', async (t) => {
  const h = makeHarness({ queryError: Object.assign(new Error('permission denied for table users'), { code: '42501', detail: 'internal detail' }) });
  t.after(h.restore);
  const res = responseRecorder();

  await h.controller.executeQuery(request({ sql: 'UPDATE users SET role = role', allowWrite: true }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, '42501');
  assert.doesNotMatch(JSON.stringify(res.body), /permission denied|internal detail/);
  assert.ok(h.calls.includes('ROLLBACK'));
  assert.equal(h.released, true);
});

test('invalid allowWrite values are rejected before connecting', async (t) => {
  const h = makeHarness();
  t.after(h.restore);
  const res = responseRecorder();

  await h.controller.executeQuery(request({ sql: 'SELECT 1', allowWrite: 'true' }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(h.calls.length, 0);
});
