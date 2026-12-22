const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.MEKO_API_KEY;

let serverInstance;

function request(port, path, method, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('health ok mode demo', async () => {
  const { server, createServer } = require('../server.js');
  serverInstance = createServer().listen(0);
  const port = serverInstance.address().port;
  const res = await request(port, '/api/health', 'GET');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.ok, true);
  assert.strictEqual(res.body.mode, 'demo');
});

test('resolve VPN ticket ok', async () => {
  const port = serverInstance.address().port;
  const res = await request(port, '/api/resolve', 'POST', {
    title: 'VPN drops after sleep',
    body: 'VPN disconnects when laptop wakes',
    fix: 'Disable NIC power saving and set DPD 30s'
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.ok, true);
});

test('similar ticket reused true', async () => {
  const port = serverInstance.address().port;
  const res = await request(port, '/api/ticket', 'POST', {
    title: 'VPN disconnects after waking laptop',
    body: 'VPN drops when laptop wakes from sleep'
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.reused, true);
});

test('metrics show reuse and token savings', async () => {
  const port = serverInstance.address().port;
  const res = await request(port, '/api/metrics', 'GET');
  assert.strictEqual(res.status, 200);
  assert.ok(res.body.reused >= 1);
  assert.ok(res.body.estTokensSaved > 0);
});

test('invalid POST ticket returns 400', async () => {
  const port = serverInstance.address().port;
  const res = await request(port, '/api/ticket', 'POST', {});
  assert.strictEqual(res.status, 400);
});

after(() => {
  if (serverInstance) serverInstance.close();
});