const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createServer } = require('../server');

const TOKEN = 'token-de-teste';
const POSITION = { latitude: -20.5372, longitude: -47.4018 };
let app;
let port;

async function start(options = {}) {
  app = createServer({ token: TOKEN, countIntervalMs: 20, ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  port = app.server.address().port;
}

async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/`);
  ws.received = [];
  ws.on('message', (raw) => ws.received.push(JSON.parse(raw)));
  await once(ws, 'open');
  return ws;
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('tempo esgotado');
}

const ofType = (ws, type) => ws.received.find((m) => m.type === type);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectSender() {
  const ws = await connect();
  ws.send(JSON.stringify({ type: 'auth', token: TOKEN }));
  await waitFor(() => ofType(ws, 'auth_ok'));
  return ws;
}

beforeEach(() => start());
afterEach(() => app.stop());

test('app autenticado envia posição para os visitantes', async () => {
  const viewer = await connect();
  const sender = await connectSender();
  sender.send(JSON.stringify(POSITION));
  const message = await waitFor(() => ofType(viewer, 'location'));
  assert.equal(message.latitude, POSITION.latitude);
  assert.equal(message.longitude, POSITION.longitude);
});

test('quem entra depois recebe a última posição', async () => {
  const sender = await connectSender();
  sender.send(JSON.stringify(POSITION));
  await waitFor(() => ofType(sender, 'location'));
  const viewer = await connect();
  await waitFor(() => ofType(viewer, 'location'));
});

test('posição vencida não é enviada a quem entra', async () => {
  await app.stop();
  await start({ locationTtlMs: 1 });
  const sender = await connectSender();
  sender.send(JSON.stringify(POSITION));
  await waitFor(() => ofType(sender, 'location'));
  await sleep(10);
  const viewer = await connect();
  await sleep(50);
  assert.equal(ofType(viewer, 'location'), undefined);
});

for (const [name, payload] of [
  ['posição sem senha', JSON.stringify(POSITION)],
  ['senha errada', JSON.stringify({ type: 'auth', token: 'errada' })],
  ['JSON inválido', '{'],
  ['null', 'null'],
]) {
  test(`${name} é recusado`, async () => {
    const viewer = await connect();
    const intruder = await connect();
    intruder.send(payload);
    const [code] = await once(intruder, 'close');
    assert.equal(code, 1008);
    assert.equal(ofType(viewer, 'location'), undefined);
  });
}

test('coordenadas inválidas do app são ignoradas', async () => {
  const sender = await connectSender();
  for (const bad of [
    { latitude: '-20', longitude: -47 },
    { latitude: 91, longitude: 0 },
    { latitude: 0, longitude: 0 },
    {},
  ]) {
    sender.send(JSON.stringify(bad));
  }
  await sleep(50);
  assert.equal(ofType(sender, 'location'), undefined);
  assert.equal(sender.readyState, WebSocket.OPEN);
});

test('contagem vai só para o app', async () => {
  const sender = await connectSender();
  const viewer = await connect();
  await waitFor(() => sender.received.some((m) => m.type === 'connection_count' && m.count === 2));
  assert.equal(ofType(viewer, 'connection_count'), undefined);
});

test('pacote WebSocket inválido não derruba o servidor', async () => {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(
    'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
  );
  await once(socket, 'data');
  socket.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0]));
  await once(socket, 'close');
  await connect();
});

test('mensagem grande demais fecha a conexão', async () => {
  const ws = await connect();
  ws.send('x'.repeat(2000));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1009);
});

test('limite de conexões responde 503', async () => {
  await app.stop();
  await start({ maxClients: 1 });
  await connect();
  await assert.rejects(connect(), /503/);
});

test('conexão que não responde ao ping é encerrada', async () => {
  await app.stop();
  await start({ heartbeatMs: 50 });
  const alive = await connect();
  const dead = new WebSocket(`ws://127.0.0.1:${port}`, { autoPong: false });
  await once(dead, 'open');
  await once(dead, 'close');
  assert.equal(alive.readyState, WebSocket.OPEN);
  assert.ok(ofType(alive, 'ping'));
});

test('não inicia sem senha', () => {
  assert.throws(() => createServer({}), /SENDER_TOKEN/);
});
