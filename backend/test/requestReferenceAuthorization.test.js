'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const databasePath = require.resolve('../src/config/database');
const originalDatabaseModule = require.cache[databasePath];

function makeHarness({ userId, role, ownerId = 'request-owner', rowExists = true }) {
  let capturedQuery;
  const requestRow = {
    id: 'request-1',
    request_reference: 'REQ/26/000001',
    requested_by: ownerId,
    requester_name: 'Request Owner',
    requester_email: 'owner@example.test',
    insured_name: 'Confidential Insured',
    policy_number: 'POL-123',
    claim_number: 'CLM-456',
    physical_placement: 'Cabinet 1 / Drawer 2',
  };

  require.cache[databasePath] = {
    id: databasePath,
    filename: databasePath,
    loaded: true,
    exports: {
      query: async (sql, params) => {
        capturedQuery = { sql, params };
        const [reference, callerId, callerRole] = params;
        const permitted = callerId === ownerId || ['Admin', 'File Clerk'].includes(callerRole);
        return {
          rows: rowExists && reference === requestRow.request_reference && permitted ? [requestRow] : [],
        };
      },
      withTransaction: async () => {
        throw new Error('withTransaction is not used by reference lookup tests');
      },
    },
  };

  delete require.cache[require.resolve('../src/controllers/requestController')];
  const controller = require('../src/controllers/requestController');

  const req = {
    params: { reference: 'REQ/26/000001' },
    user: { id: userId, role },
  };
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };

  return {
    controller, req, res,
    get capturedQuery() { return capturedQuery; },
    restore() {
      if (originalDatabaseModule) require.cache[databasePath] = originalDatabaseModule;
      else delete require.cache[databasePath];
      delete require.cache[require.resolve('../src/controllers/requestController')];
    },
  };
}

test('requester can retrieve their own request by reference', async (t) => {
  const h = makeHarness({ userId: 'request-owner', role: 'Agent' });
  t.after(h.restore);

  await h.controller.getRequestByReference(h.req, h.res);

  assert.equal(h.res.statusCode, 200);
  assert.equal(h.res.body.request_reference, 'REQ/26/000001');
  assert.match(h.capturedQuery.sql, /fr\.requested_by = \$2/);
  assert.deepEqual(h.capturedQuery.params, ['REQ/26/000001', 'request-owner', 'Agent']);
});

test('requester cannot retrieve another user request by guessing its reference', async (t) => {
  const h = makeHarness({ userId: 'different-user', role: 'Agent' });
  t.after(h.restore);

  await h.controller.getRequestByReference(h.req, h.res);

  assert.equal(h.res.statusCode, 404);
  assert.deepEqual(h.res.body, { error: 'Request not found' });
  assert.deepEqual(h.capturedQuery.params, ['REQ/26/000001', 'different-user', 'Agent']);
});

test('Admin and File Clerk can retrieve requests for archive operations', async (t) => {
  for (const role of ['Admin', 'File Clerk']) {
    const h = makeHarness({ userId: 'archive-user', role });
    try {
      await h.controller.getRequestByReference(h.req, h.res);
      assert.equal(h.res.statusCode, 200, role + ' should have archive request visibility');
      assert.equal(h.res.body.request_reference, 'REQ/26/000001');
      assert.deepEqual(h.capturedQuery.params, ['REQ/26/000001', 'archive-user', role]);
    } finally {
      h.restore();
    }
  }
});

test('unknown references return the same not-found response', async (t) => {
  const h = makeHarness({ userId: 'archive-user', role: 'Admin', rowExists: false });
  t.after(h.restore);

  await h.controller.getRequestByReference(h.req, h.res);

  assert.equal(h.res.statusCode, 404);
  assert.deepEqual(h.res.body, { error: 'Request not found' });
});
