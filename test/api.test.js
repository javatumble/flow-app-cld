'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createApp, loadConfig } = require('../server.js');

/* ---------------- helpers ---------------- */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-test-'));
let dbCounter = 0;
const newDbFile = () => path.join(tmpDir, `db-${dbCounter++}.json`);

/** A stand-in for api.anthropic.com that records what it receives. */
function startFakeAnthropic() {
  const calls = [];
  let responder = () => ({ content: [{ type: 'text', text: 'Hello!' }] });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      const out = responder(JSON.parse(raw));
      res.writeHead(out.status || 200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          out.json || { id: 'msg_test', type: 'message', role: 'assistant', content: out.content, stop_reason: 'end_turn' }
        )
      );
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        calls,
        setResponder: (fn) => (responder = fn),
        url: `http://127.0.0.1:${server.address().port}`,
      })
    )
  );
}

async function startApp(env = {}, overrides = {}) {
  const config = {
    ...loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_FILE: newDbFile(),
      LOG_REQUESTS: 'false',
      ...env,
    }),
    signupMaxPerHour: 1000,
    ...overrides,
  };
  const app = createApp(config);
  const port = await app.listen();
  return { app, config, base: `http://127.0.0.1:${port}`, port };
}

/** fetch wrapper with a cookie jar. */
class Client {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }
  async request(method, url, body, headers = {}) {
    const res = await fetch(this.base + url, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of setCookie) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      this.cookie = value ? `${name}=${value}` : '';
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* no body */
    }
    return { status: res.status, json, headers: res.headers, setCookie };
  }
  get(url) {
    return this.request('GET', url);
  }
  post(url, body) {
    return this.request('POST', url, body ?? {});
  }
  patch(url, body) {
    return this.request('PATCH', url, body);
  }
  del(url) {
    return this.request('DELETE', url);
  }
}

/** Low-level request that does not normalise the path or restrict headers. */
function raw({ port, method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const PASSWORD = 'correct horse battery';

/* ---------------- shared setup ---------------- */

let fake;
let main; // { app, config, base, port }
let alice;
let bob;
let bobTask;

test.before(async () => {
  fake = await startFakeAnthropic();
  main = await startApp({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: fake.url });
  alice = new Client(main.base);
  bob = new Client(main.base);
});

test.after(async () => {
  await main.app.close();
  fake.server.close();
  fake.server.closeAllConnections?.();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/* ---------------- static files and headers ---------------- */

test('serves the client with security headers', async () => {
  const res = await fetch(main.base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await res.text(), /Flow/);

  const js = await fetch(main.base + '/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
});

test('does not serve files outside the public folder', async () => {
  for (const p of ['/..%2fserver.js', '/%2e%2e%2fserver.js', '/..%2f..%2f..%2fetc%2fpasswd', '/server.js', '/data/db.json']) {
    const res = await raw({ port: main.port, path: p });
    assert.equal(res.status, 404, `expected 404 for ${p}`);
  }
});

/* ---------------- accounts ---------------- */

test('api requires a login', async () => {
  const anon = new Client(main.base);
  assert.equal((await anon.get('/api/tasks')).status, 401);
  assert.equal((await anon.get('/api/auth/me')).status, 401);
  assert.equal((await anon.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] })).status, 401);
  assert.equal((await anon.post('/api/chat/apply', { actions: [] })).status, 401);
});

test('sign-up validates input', async () => {
  const c = new Client(main.base);
  assert.equal((await c.post('/api/auth/signup', { username: 'al', password: PASSWORD })).status, 400);
  assert.equal((await c.post('/api/auth/signup', { username: 'has space', password: PASSWORD })).status, 400);
  assert.equal((await c.post('/api/auth/signup', { username: 'alice', password: 'short' })).status, 400);
  assert.equal((await c.post('/api/auth/signup', { username: 'alice' })).status, 400);
});

test('sign-up creates an account and a secure session cookie', async () => {
  const res = await alice.post('/api/auth/signup', { username: 'Alice', password: PASSWORD });
  assert.equal(res.status, 201);
  assert.equal(res.json.user.username, 'alice'); // lower-cased
  assert.equal(res.json.assistantEnabled, true);
  assert.ok(!('passwordHash' in res.json.user));

  const cookie = res.setCookie[0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);

  const me = await alice.get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.user.username, 'alice');
});

test('the data file never contains the password or the raw session token', async () => {
  const token = alice.cookie.split('=')[1];
  const file = fs.readFileSync(main.config.dataFile, 'utf8');
  assert.ok(!file.includes(PASSWORD));
  assert.ok(!file.includes(token));
  assert.match(file, /scrypt\$/);
});

test('usernames are unique, ignoring case', async () => {
  const res = await new Client(main.base).post('/api/auth/signup', { username: 'ALICE', password: PASSWORD });
  assert.equal(res.status, 409);
});

/* ---------------- tasks ---------------- */

test('creates, lists, updates and deletes tasks', async () => {
  const created = await alice.post('/api/tasks', {
    title: '  Draft proposal  ',
    description: 'First pass',
    dueDate: '2026-12-10',
    priority: 'high',
    status: 'todo',
  });
  assert.equal(created.status, 201);
  const task = created.json.task;
  assert.equal(task.title, 'Draft proposal');
  assert.equal(task.priority, 'high');
  assert.ok(!('userId' in task));

  const list = await alice.get('/api/tasks');
  assert.equal(list.json.tasks.length, 1);

  const patched = await alice.patch(`/api/tasks/${task.id}`, { status: 'inprogress', dueDate: '' });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.task.status, 'inprogress');
  assert.equal(patched.json.task.dueDate, '');
  assert.equal(patched.json.task.title, 'Draft proposal'); // untouched fields stay

  const removed = await alice.del(`/api/tasks/${task.id}`);
  assert.equal(removed.status, 200);
  assert.equal((await alice.get('/api/tasks')).json.tasks.length, 0);
  assert.equal((await alice.del(`/api/tasks/${task.id}`)).status, 404);
});

test('rejects invalid task data', async () => {
  const bad = [
    {},
    { title: '   ' },
    { title: 'x'.repeat(121) },
    { title: 'ok', priority: 'urgent' },
    { title: 'ok', status: 'blocked' },
    { title: 'ok', dueDate: '2026-02-31' },
    { title: 'ok', dueDate: 'tomorrow' },
    { title: 'ok', description: 'y'.repeat(501) },
    { title: 42 },
  ];
  for (const body of bad) {
    const res = await alice.post('/api/tasks', body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 60)}`);
  }
  assert.equal((await alice.get('/api/tasks')).json.tasks.length, 0);
});

test('uses sensible defaults and ignores fields it does not own', async () => {
  const res = await alice.post('/api/tasks', { title: 'Defaults', userId: 'u_someoneelse', id: 'custom', createdAt: 1 });
  assert.equal(res.status, 201);
  assert.equal(res.json.task.priority, 'medium');
  assert.equal(res.json.task.status, 'todo');
  assert.notEqual(res.json.task.id, 'custom');
  assert.notEqual(res.json.task.createdAt, 1);
  await alice.del(`/api/tasks/${res.json.task.id}`);
});

/* ---------------- privacy ---------------- */

test('users cannot see or touch each other’s tasks', async () => {
  const aliceTask = (await alice.post('/api/tasks', { title: 'Alice private task' })).json.task;

  assert.equal((await bob.post('/api/auth/signup', { username: 'bob', password: PASSWORD })).status, 201);
  bobTask = (await bob.post('/api/tasks', { title: 'BOB-SECRET-PLAN', priority: 'high' })).json.task;

  const bobList = (await bob.get('/api/tasks')).json.tasks;
  assert.deepEqual(bobList.map((t) => t.title), ['BOB-SECRET-PLAN']);
  const aliceList = (await alice.get('/api/tasks')).json.tasks;
  assert.deepEqual(aliceList.map((t) => t.title), ['Alice private task']);

  // Bob tries every write against Alice's task id: all look like "not found".
  assert.equal((await bob.patch(`/api/tasks/${aliceTask.id}`, { title: 'hacked' })).status, 404);
  assert.equal((await bob.del(`/api/tasks/${aliceTask.id}`)).status, 404);

  // ...and Alice's task is untouched.
  const after = (await alice.get('/api/tasks')).json.tasks;
  assert.equal(after[0].title, 'Alice private task');
});

/* ---------------- login / logout ---------------- */

test('log-in works, and wrong credentials give one generic error', async () => {
  const c = new Client(main.base);
  const wrongPassword = await c.post('/api/auth/login', { username: 'alice', password: 'not the password' });
  const unknownUser = await c.post('/api/auth/login', { username: 'nobody', password: 'not the password' });
  assert.equal(wrongPassword.status, 401);
  assert.equal(unknownUser.status, 401);
  assert.equal(wrongPassword.json.error, unknownUser.json.error);

  const ok = await c.post('/api/auth/login', { username: 'ALICE', password: PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal((await c.get('/api/tasks')).json.tasks[0].title, 'Alice private task');
});

test('logging out ends the session on the server', async () => {
  const c = new Client(main.base);
  await c.post('/api/auth/login', { username: 'alice', password: PASSWORD });
  const stolenCookie = c.cookie;
  assert.equal((await c.get('/api/auth/me')).status, 200);

  assert.equal((await c.post('/api/auth/logout')).status, 200);
  assert.equal((await c.get('/api/auth/me')).status, 401);

  // Even a copy of the old cookie no longer works.
  const replay = await raw({ port: main.port, path: '/api/auth/me', headers: { cookie: stolenCookie } });
  assert.equal(replay.status, 401);
});

test('too many failed log-ins are blocked', async () => {
  const strict = await startApp();
  try {
    const c = new Client(strict.base);
    await c.post('/api/auth/signup', { username: 'carol', password: PASSWORD });
    await c.post('/api/auth/logout');
    for (let i = 0; i < 10; i++) {
      assert.equal((await c.post('/api/auth/login', { username: 'carol', password: 'wrong-' + i })).status, 401);
    }
    // The 11th attempt is refused, even with the right password.
    assert.equal((await c.post('/api/auth/login', { username: 'carol', password: PASSWORD })).status, 429);
  } finally {
    await strict.app.close();
  }
});

test('sign-ups can be switched off', async () => {
  const closed = await startApp({ ALLOW_SIGNUP: 'false' });
  try {
    const res = await new Client(closed.base).post('/api/auth/signup', { username: 'dave', password: PASSWORD });
    assert.equal(res.status, 403);
  } finally {
    await closed.app.close();
  }
});

/* ---------------- request hygiene ---------------- */

test('rejects cross-site requests, wrong content types and oversized bodies', async () => {
  const body = JSON.stringify({ title: 'x' });
  const headers = { 'content-type': 'application/json', cookie: alice.cookie, 'content-length': Buffer.byteLength(body) };

  const foreign = await raw({ port: main.port, method: 'POST', path: '/api/tasks', headers: { ...headers, origin: 'https://evil.example' }, body });
  assert.equal(foreign.status, 403);

  const same = await raw({ port: main.port, method: 'POST', path: '/api/tasks', headers: { ...headers, origin: main.base }, body });
  assert.equal(same.status, 201);

  const text = await raw({
    port: main.port,
    method: 'POST',
    path: '/api/tasks',
    headers: { 'content-type': 'text/plain', cookie: alice.cookie, 'content-length': Buffer.byteLength(body) },
    body,
  });
  assert.equal(text.status, 415);

  const big = await alice.post('/api/tasks', { title: 'big', description: 'z'.repeat(150000) });
  assert.equal(big.status, 413);

  const malformed = await raw({
    port: main.port,
    method: 'POST',
    path: '/api/tasks',
    headers: { 'content-type': 'application/json', cookie: alice.cookie, 'content-length': 5 },
    body: '{oops',
  });
  assert.equal(malformed.status, 400);
});

/* ---------------- assistant ---------------- */

test('assistant sends only the signed-in user’s tasks to Claude and returns checked proposals', async () => {
  const aliceTask = (await alice.get('/api/tasks')).json.tasks.find((t) => t.title === 'Alice private task');

  fake.setResponder(() => ({
    content: [
      { type: 'text', text: 'Sure! Here is my plan.' },
      { type: 'tool_use', id: 't1', name: 'create_task', input: { title: 'Write launch email', due_date: '2026-12-05', priority: 'high' } },
      { type: 'tool_use', id: 't2', name: 'update_task', input: { task_id: aliceTask.id, status: 'done' } },
      { type: 'tool_use', id: 't3', name: 'update_task', input: { task_id: bobTask.id, status: 'done' } }, // not Alice's
      { type: 'tool_use', id: 't4', name: 'delete_task', input: { task_id: 't_doesnotexist' } }, // invented
      { type: 'tool_use', id: 't5', name: 'create_task', input: { title: 'Bad priority', priority: 'urgent' } }, // invalid
    ],
  }));

  const res = await alice.post('/api/chat', {
    messages: [
      { role: 'assistant', content: 'Hi there' }, // a leading assistant message must be dropped
      { role: 'user', content: 'Plan my launch' },
    ],
    today: '2026-12-01',
  });
  assert.equal(res.status, 200);
  assert.match(res.json.reply, /Sure! Here is my plan\./);
  assert.match(res.json.reply, /left out 3 proposed changes/);
  assert.equal(res.json.actions.length, 2);

  const [create, update] = res.json.actions;
  assert.equal(create.type, 'create');
  assert.deepEqual(
    { title: create.fields.title, dueDate: create.fields.dueDate, priority: create.fields.priority, status: create.fields.status },
    { title: 'Write launch email', dueDate: '2026-12-05', priority: 'high', status: 'todo' }
  );
  assert.equal(update.type, 'update');
  assert.equal(update.taskTitle, 'Alice private task');
  assert.deepEqual(update.fields, { status: 'done' });
  assert.deepEqual(update.before, { status: 'todo' });

  // What Claude was actually sent:
  const call = fake.calls.at(-1);
  assert.equal(call.url, '/v1/messages');
  assert.equal(call.headers['x-api-key'], 'test-key');
  assert.equal(call.headers['anthropic-version'], '2023-06-01');
  assert.equal(call.body.model, 'claude-sonnet-5-5');
  assert.deepEqual(call.body.tools.map((t) => t.name), ['create_task', 'update_task', 'delete_task']);
  assert.equal(call.body.messages[0].role, 'user');
  assert.equal(call.body.messages.length, 1);
  assert.match(call.body.system, /Alice private task/);
  assert.match(call.body.system, /Tuesday, 2026-12-01/);
  assert.ok(!call.body.system.includes('BOB-SECRET-PLAN'), "another user's task leaked into the prompt");
  assert.ok(!JSON.stringify(call.body).includes('test-key'));
});

test('assistant replies sensibly when the model only calls tools, or says nothing', async () => {
  fake.setResponder(() => ({ content: [{ type: 'tool_use', id: 't1', name: 'create_task', input: { title: 'Only a tool call' } }] }));
  let res = await alice.post('/api/chat', { messages: [{ role: 'user', content: 'add a task' }] });
  assert.equal(res.status, 200);
  assert.ok(res.json.reply.length > 0);
  assert.equal(res.json.actions.length, 1);

  fake.setResponder(() => ({ content: [] }));
  res = await alice.post('/api/chat', { messages: [{ role: 'user', content: 'hmm' }] });
  assert.equal(res.status, 200);
  assert.ok(res.json.reply.length > 0);
  assert.equal(res.json.actions.length, 0);
});

test('assistant rejects malformed conversations', async () => {
  assert.equal((await alice.post('/api/chat', {})).status, 400);
  assert.equal((await alice.post('/api/chat', { messages: 'hi' })).status, 400);
  assert.equal((await alice.post('/api/chat', { messages: [{ role: 'system', content: 'x' }] })).status, 400);
  assert.equal((await alice.post('/api/chat', { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] })).status, 400);
});

test('applying confirmed changes updates only the signed-in user’s tasks', async () => {
  const before = (await alice.get('/api/tasks')).json.tasks;
  const target = before.find((t) => t.title === 'Alice private task');

  const res = await alice.post('/api/chat/apply', {
    actions: [
      { type: 'create', fields: { title: 'Write launch email', dueDate: '2026-12-05', priority: 'high' } },
      { type: 'update', taskId: target.id, fields: { status: 'done' } },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.applied, 2);
  assert.ok(res.json.tasks.some((t) => t.title === 'Write launch email' && t.priority === 'high'));
  assert.equal(res.json.tasks.find((t) => t.id === target.id).status, 'done');

  // A batch that includes someone else's task is refused as a whole.
  const refused = await alice.post('/api/chat/apply', {
    actions: [
      { type: 'create', fields: { title: 'Should not be created' } },
      { type: 'delete', taskId: bobTask.id },
    ],
  });
  assert.equal(refused.status, 400);
  const aliceTitles = (await alice.get('/api/tasks')).json.tasks.map((t) => t.title);
  assert.ok(!aliceTitles.includes('Should not be created'));
  assert.deepEqual((await bob.get('/api/tasks')).json.tasks.map((t) => t.title), ['BOB-SECRET-PLAN']);

  // Delete through the same path.
  const del = await alice.post('/api/chat/apply', { actions: [{ type: 'delete', taskId: target.id }] });
  assert.equal(del.status, 200);
  assert.ok(!del.json.tasks.some((t) => t.id === target.id));

  assert.equal((await alice.post('/api/chat/apply', { actions: [] })).status, 400);
  assert.equal((await alice.post('/api/chat/apply', { actions: [{ type: 'explode' }] })).status, 400);
});

test('assistant reports problems clearly without leaking the key', async () => {
  fake.setResponder(() => ({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } }));
  let res = await alice.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 502);
  assert.ok(!JSON.stringify(res.json).includes('test-key'));

  fake.setResponder(() => ({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } }));
  res = await alice.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 503);

  fake.setResponder(() => ({ content: [{ type: 'text', text: 'Back to normal.' }] }));
});

test('assistant says it is not set up when there is no API key', async () => {
  const keyless = await startApp({ ANTHROPIC_API_KEY: '' });
  try {
    const c = new Client(keyless.base);
    const signup = await c.post('/api/auth/signup', { username: 'erin', password: PASSWORD });
    assert.equal(signup.json.assistantEnabled, false);
    const res = await c.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'assistant_not_configured');
  } finally {
    await keyless.app.close();
  }
});

test('assistant messages are rate limited per user', async () => {
  const limited = await startApp({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: fake.url }, { chatMaxPerMinute: 3 });
  try {
    const c = new Client(limited.base);
    await c.post('/api/auth/signup', { username: 'frank', password: PASSWORD });
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await c.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] })).status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  } finally {
    await limited.app.close();
  }
});

test('data survives a restart', async () => {
  const file = newDbFile();
  const first = await startApp({ DATA_FILE: file });
  const c1 = new Client(first.base);
  await c1.post('/api/auth/signup', { username: 'grace', password: PASSWORD });
  await c1.post('/api/tasks', { title: 'Persisted task' });
  await first.app.close();

  const second = await startApp({ DATA_FILE: file });
  try {
    const c2 = new Client(second.base);
    assert.equal((await c2.post('/api/auth/login', { username: 'grace', password: PASSWORD })).status, 200);
    assert.deepEqual((await c2.get('/api/tasks')).json.tasks.map((t) => t.title), ['Persisted task']);
  } finally {
    await second.app.close();
  }
});

test('refuses to start on top of a damaged data file', () => {
  const file = newDbFile();
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => createApp({ ...loadConfig({ DATA_FILE: file, PORT: '0' }) }), /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json'); // left alone
});
