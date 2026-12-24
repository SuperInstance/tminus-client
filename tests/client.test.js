// Client behaviour against a stand-in server that replies the way the dispatcher does.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const path = require('path');
const { WebSocketServer } = require('ws');
const { TminusClient } = require('../src/client');

async function server(t, onMessage) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  t.after(() => { wss.clients.forEach((c) => c.terminate()); wss.close(); });
  wss.on('connection', (ws) => {
    const reply = (type, payload, seq = 0) => ws.send(JSON.stringify({ type, seq: seq + 1, payload }));
    ws.on('message', (raw) => onMessage(JSON.parse(raw.toString()), reply));
  });
  return `ws://127.0.0.1:${wss.address().port}`;
}

async function client(t, url) {
  const c = new TminusClient(url, { reconnectAttempts: 0 });
  c._log = () => {};
  t.after(() => c.disconnect());
  await c.connect();
  return c;
}

const within = (p, ms = 1000) => Promise.race([
  p,
  new Promise((_, reject) => setTimeout(() => reject(new Error('never settled')), ms).unref()),
]);

test('two requests in flight each get their own reply', async (t) => {
  const url = await server(t, (m, reply) => reply('REGISTERED', { target_id: m.payload.target_id }, m.seq));
  const c = await client(t, url);
  const [one, two] = await within(Promise.all([c.cue('one', 1, 'g'), c.cue('two', 1, 'g')]));
  assert.deepStrictEqual([one.target_id, two.target_id], ['one', 'two']);
});

test('an ERROR reply rejects the request that caused it', async (t) => {
  const url = await server(t, (m, reply) => reply('ERROR', { code: 'INVALID_STATE', message: 'no' }, m.seq));
  const c = await client(t, url);
  await assert.rejects(within(c.fire()), { code: 'INVALID_STATE', message: 'no' });
});

test('an ERROR from the 1.0.2 dispatcher (always seq 1) still rejects a lone request', async (t) => {
  const url = await server(t, (m, reply) => reply('ERROR', { code: 'AGENT_NOT_FOUND', message: 'who' }));
  const c = await client(t, url);
  await within(assert.rejects(c.fire(), { code: 'AGENT_NOT_FOUND' }));
  await within(assert.rejects(c.fire(), { code: 'AGENT_NOT_FOUND' }));
});

test('ping() resolves on PONG', async (t) => {
  const url = await server(t, (m, reply) => m.type === 'PING' && reply('PONG', {}, m.seq));
  const c = await client(t, url);
  await within(c.ping());
});

test('a failed connection rejects, with or without an error listener', async () => {
  const c = new TminusClient('ws://127.0.0.1:1', { reconnectAttempts: 0 });
  c._log = () => {};
  await assert.rejects(c.connect(), /ECONNREFUSED/);
});

test('disconnect() reports it once', async (t) => {
  const url = await server(t, () => {});
  const c = await client(t, url);
  let count = 0;
  c.on('disconnected', () => count++);
  c.disconnect();
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(count, 1);
});

function cli(t, args) {
  const proc = spawn(process.execPath, [path.join(__dirname, '../src/cli.js'), ...args]);
  t.after(() => proc.kill('SIGKILL'));
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  return {
    type: (line) => proc.stdin.write(line + '\n'),
    async see(re) {
      const end = Date.now() + 3000;
      while (!re.test(out)) {
        if (Date.now() > end) throw new Error(`no ${re} in:\n${out}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

test('CLI --url takes a full WebSocket URL or a bare host:port', async (t) => {
  const url = await server(t, () => {});
  await cli(t, ['--url', url]).see(/Connected to ws:\/\/127/);
  await cli(t, ['--url', url.slice('ws://'.length)]).see(/Connected to ws:\/\/127/);
});

test('CLI /cue-await waits for PRIMED and /ping sends a PING', async (t) => {
  let pinged = false;
  const url = await server(t, (m, reply) => {
    if (m.type === 'CUE') {
      reply('REGISTERED', { cue_id: 'c1', delay_ms: 0 }, m.seq);
      reply('PRIMED', { cue_id: 'c1', source: 'me' });
    }
    if (m.type === 'PING') { pinged = true; reply('PONG', {}, m.seq); }
  });
  const c = cli(t, ['--url', url]);
  await c.see(/Connected/);
  c.type('/cue-await me 0 g');
  await c.see(/PRIMED received from me/);
  c.type('/ping');
  await c.see(/PONG/);
  assert.ok(pinged);
});
