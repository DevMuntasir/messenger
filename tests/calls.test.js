const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const mongoose = require('mongoose');
const CallModel = require('../models/Call');
const ids = {
  caller: '111111111111111111111111',
  callee: '222222222222222222222222',
  other: '333333333333333333333333',
  conv: '444444444444444444444444',
  call: '555555555555555555555555'
};
function matches(doc, query) {
  return Object.entries(query).every(([key, value]) => {
    if (key === '$or') return value.some(q => matches(doc, q));
    const actual = doc[key];
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('$in' in value) return value.$in.includes(actual);
      if ('$lte' in value) return actual != null && new Date(actual) <= new Date(value.$lte);
      if ('$lt' in value) return actual != null && new Date(actual) < new Date(value.$lt);
    }
    if (Array.isArray(actual)) return actual.map(String).includes(String(value));
    return String(actual) === String(value);
  });
}
function harness() {
  const routes = {},
    middleware = [],
    events = [],
    tokenRequests = [];
  let stored = null;
  const router = {
    use(fn) {
      if (fn.length < 4) middleware.push(fn);
    },
    get(path, fn) {
      routes[`GET ${path}`] = fn;
    },
    post(path, fn) {
      routes[`POST ${path}`] = fn;
    },
    param() {}
  };
  const Call = {
    find(query) {
      const docs = stored && matches(stored, query) ? [stored] : [];
      const promise = Promise.resolve(docs);
      promise.sort = () => ({
        limit: async () => docs
      });
      return promise;
    },
    async findOne(query) {
      return stored && matches(stored, query) ? {
        ...stored
      } : null;
    },
    async create(doc) {
      if (stored?.activeParticipants?.length) {
        const e = new Error('duplicate');
        e.code = 11000;
        throw e;
      }
      stored = {
        ...doc,
        _id: ids.call,
        status: 'ringing',
        createdAt: new Date(),
        updatedAt: new Date()
      };
      return stored;
    },
    async findOneAndUpdate(query, update) {
      if (!stored || !matches(stored, query)) return null;
      stored = {
        ...stored,
        ...update.$set,
        updatedAt: new Date()
      };
      return stored;
    },
    async updateOne(query, update) {
      if (stored && matches(stored, query)) stored = {
        ...stored,
        ...update.$set,
        updatedAt: new Date()
      };
    }
  };
  const modules = {
    express: {
      Router: () => router
    },
    mongoose,
    'agora-token': {
      RtcRole: {
        PUBLISHER: 1
      },
      RtcTokenBuilder: {
        buildTokenWithUid(...args) {
          tokenRequests.push(args);
          return 'test-token';
        }
      }
    },
    '../models/Call': Call,
    '../models/Conversation': {
      async findOne(query) {
        return [ids.caller, ids.callee].includes(String(query.participants)) ? {
          _id: ids.conv,
          participants: [ids.caller, ids.callee],
          isGroup: false
        } : null;
      }
    },
    '../models/User': {
      async find() {
        return [ids.caller, ids.callee].map(_id => ({
          _id,
          name: _id === ids.caller ? 'Caller' : 'Callee'
        }));
      },
      async findById() {
        return null;
      }
    },
    '../middleware/auth': (req, res, next) => next(),
    '../config/firebase': {
      messaging: () => ({
        send: async () => {}
      })
    }
  };
  const context = {
    module: {
      exports: {}
    },
    require: name => modules[name],
    process: {
      env: {
        AGORA_APP_ID: 'app',
        AGORA_APP_CERTIFICATE: 'secret'
      }
    },
    console,
    Date,
    setInterval
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../routes/calls'), 'utf8'), context);
  const io = {
    to(rooms) {
      return {
        emit(event, data) {
          events.push({
            rooms,
            event,
            data
          });
        }
      };
    }
  };
  async function request(method, path, who = 'caller', body = {}, device = who) {
    let code = 200,
      data,
      error;
    const req = {
      user: {
        _id: ids[who],
        name: who
      },
      body,
      params: {
        id: ids.call,
        action: path.split('/').at(-1)
      },
      get: () => device,
      app: {
        get: () => io
      }
    };
    const res = {
      status(n) {
        code = n;
        return res;
      },
      json(value) {
        data = value;
        return res;
      },
      set() {}
    };
    const next = e => {
      error = e;
    };
    for (const fn of middleware) await fn(req, res, next);
    const route = routes[`${method} ${path}`] || routes[`${method} /:id/:action`];
    await route(req, res, next);
    if (error) throw error;
    return {
      code,
      data
    };
  }
  return {
    request,
    events,
    tokenRequests,
    get stored() {
      return stored;
    },
    env: context.process.env
  };
}
const start = h => h.request('POST', '/', 'caller', {
  conversationId: ids.conv,
  kind: 'video'
});
test('call creation restricts membership, validates kind and fails clearly without configuration', async () => {
  const h = harness();
  assert.equal((await h.request('POST', '/', 'other', {
    conversationId: ids.conv,
    kind: 'audio'
  })).code, 400);
  assert.equal((await h.request('POST', '/', 'caller', {
    conversationId: ids.conv,
    kind: 'wrong'
  })).code, 400);
  delete h.env.AGORA_APP_ID;
  assert.equal((await start(h)).code, 503);
});
test('ringing calls reserve both users, broadcast to their rooms, and cannot issue tokens', async () => {
  const h = harness();
  assert.equal((await start(h)).code, 201);
  assert.equal(h.stored.activeParticipants.length, 2);
  assert.equal(h.events[0].rooms.length, 2);
  assert.equal((await start(h)).code, 409);
  assert.equal((await h.request('POST', '/id/token')).code, 409);
  assert.equal(h.tokenRequests.length, 0);
});
test('only callee accepts; token binds server-selected channel and UID to the owning device', async () => {
  const h = harness();
  await start(h);
  assert.equal((await h.request('POST', '/id/accept')).code, 409);
  assert.equal((await h.request('POST', '/id/accept', 'other')).code, 404);
  assert.equal((await h.request('POST', '/id/accept', 'callee')).code, 200);
  assert.equal((await h.request('POST', '/id/accept', 'callee')).code, 409);
  assert.equal((await h.request('POST', '/id/token', 'callee', {}, 'second-device')).code, 409);
  assert.equal((await h.request('POST', '/id/token', 'other')).code, 404);
  assert.equal((await h.request('POST', '/id/token', 'callee', {
    channel: 'attacker',
    uid: 100
  })).code, 200);
  assert.equal(h.tokenRequests[0][2], `call_${ids.call}`);
  assert.equal(h.tokenRequests[0][3], 2);
  assert.equal(h.tokenRequests[0][5], 600);
  assert.equal((await h.request('POST', '/id/token', 'caller')).code, 200);
  assert.equal(h.tokenRequests[1][3], 1);
});
test('cancel/reject/end release busy reservations and ended calls cannot be reopened', async () => {
  for (const [action, who, expected] of [['end', 'caller', 'cancelled'], ['reject', 'callee', 'rejected']]) {
    const h = harness();
    await start(h);
    const result = await h.request('POST', `/id/${action}`, who);
    assert.equal(result.data.status, expected);
    assert.equal(h.stored.activeParticipants.length, 0);
    assert.equal((await h.request('POST', '/id/accept', 'callee')).code, 409);
  }
  const h = harness();
  await start(h);
  await h.request('POST', '/id/accept', 'callee');
  assert.equal((await h.request('POST', '/id/end', 'callee')).data.status, 'ended');
  assert.equal((await h.request('POST', '/id/token')).code, 409);
});
test('expired ringing calls become missed and disconnected accepted calls release both users', async () => {
  const h = harness();
  await start(h);
  h.stored.expiresAt = new Date(Date.now() - 1);
  await h.request('GET', '/active');
  assert.equal(h.stored.status, 'missed');
  assert.equal(h.stored.activeParticipants.length, 0);
  await start(h);
  await h.request('POST', '/id/accept', 'callee');
  h.stored.callerSeenAt = new Date(Date.now() - 121000);
  await h.request('GET', '/active');
  assert.equal(h.stored.status, 'ended');
});
test('heartbeat requires the owning device and records each participant separately', async () => {
  const h = harness();
  await start(h);
  await h.request('POST', '/id/accept', 'callee');
  assert.equal((await h.request('POST', '/:id/heartbeat/keep', 'callee', {}, 'other-device')).code, 403);
  assert.equal((await h.request('POST', '/:id/heartbeat/keep', 'callee')).code, 200);
  assert.ok(h.stored.calleeSeenAt);
});
test('call schema declares a unique reservation index for active participants', () => {
  const index = CallModel.schema.indexes().find(([keys]) => keys.activeParticipants);
  assert.equal(index[1].unique, true);
  assert.equal(index[1].partialFilterExpression['activeParticipants.0'].$exists, true);
});
