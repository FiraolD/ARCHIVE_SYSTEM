'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'account-lifecycle-test-secret';

let databaseRows = [];
const databasePath = require.resolve('../src/config/database');
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: {
    query: async () => ({ rows: databaseRows }),
  },
};

const { authenticate } = require('../src/middleware/auth');

function responseRecorder() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function requestFor(userId) {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET);
  return { header: () => 'Bearer ' + token, baseUrl: '/api/documents', path: '/' };
}

test('authenticate allows active users', async () => {
  databaseRows = [{
    id: 'active-user',
    name: 'Active User',
    email: 'active@example.test',
    role: 'Agent',
    is_active: true,
    must_change_password: false,
  }];
  const req = requestFor('active-user');
  const res = responseRecorder();
  let nextCalled = false;

  await authenticate(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(req.user.is_active, true);
  assert.equal(res.statusCode, 200);
});

test('authenticate rejects inactive users and does not call next', async () => {
  databaseRows = [{
    id: 'inactive-user',
    name: 'Inactive User',
    email: 'inactive@example.test',
    role: 'Agent',
    is_active: false,
    must_change_password: false,
  }];
  const req = requestFor('inactive-user');
  const res = responseRecorder();
  let nextCalled = false;

  await authenticate(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: 'Please authenticate' });
});
