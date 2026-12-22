const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createServer } = require('../server');
const { Trail } = require('../trail');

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

test('pessoas vendo: sem o app, sem o mapa do app e sem abas repetidas', async () => {
  const sender = await connectSender();
  await connect(); // mapa dentro do app, sem código
  await connectAs('navegadorA1');
  await connectAs('navegadorA1');
  await connectAs('navegadorB2');
  await waitFor(() =>
    sender.received.some((m) => m.type === 'connection_count' && m.count === 5 && m.viewers === 2)
  );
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

// ~33 m ao norte a cada passo
const step = (n) => ({ latitude: -20.5372 + n * 0.0003, longitude: -47.4018 });
const decode = (points) => {
  const out = [];
  for (let i = 0, lat = 0, lng = 0; i < points.length; i += 2) {
    lat += points[i];
    lng += points[i + 1];
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
};
const trails = (ws) => ws.received.filter((m) => m.type === 'trail');

test('quem entra recebe o rastro completo', async () => {
  const sender = await connectSender();
  for (let n = 0; n < 5; n++) sender.send(JSON.stringify(step(n)));
  await waitFor(() => sender.received.filter((m) => m.type === 'location').length === 5);
  const viewer = await connect();
  const { points } = await waitFor(() => trails(viewer)[0]);
  assert.deepEqual(decode(points)[0], [-20.5372, -47.4018]);
  assert.deepEqual(decode(points)[4], [-20.536, -47.4018]);
});

test('parado não aumenta o rastro', async () => {
  const sender = await connectSender();
  for (let n = 0; n < 5; n++) sender.send(JSON.stringify(POSITION));
  await waitFor(() => sender.received.filter((m) => m.type === 'location').length === 5);
  assert.deepEqual(
    sender.received.filter((m) => m.type === 'location').map((m) => m.trail),
    [true, false, false, false, false]
  );
});

test('app limpa o mapa: rastro e pino somem para todos', async () => {
  const viewer = await connect();
  const sender = await connectSender();
  sender.send(JSON.stringify(POSITION));
  await waitFor(() => ofType(viewer, 'location'));
  sender.send(JSON.stringify({ type: 'clear_trail' }));
  await waitFor(() => ofType(sender, 'trail_cleared'));
  await waitFor(() => trails(viewer).length === 2);
  assert.deepEqual(trails(viewer)[1].points, []);
  await waitFor(() => ofType(viewer, 'location_cleared'));
  const late = await connect();
  await waitFor(() => trails(late)[0]);
  await sleep(50);
  assert.equal(ofType(late, 'location'), undefined);
});

test('visitante não consegue apagar o rastro', async () => {
  const sender = await connectSender();
  sender.send(JSON.stringify(POSITION));
  await waitFor(() => ofType(sender, 'location'));
  const intruder = await connect();
  intruder.send(JSON.stringify({ type: 'clear_trail' }));
  const [code] = await once(intruder, 'close');
  assert.equal(code, 1008);
  const viewer = await connect();
  assert.equal((await waitFor(() => trails(viewer)[0])).points.length, 2);
});

test('rastro volta do store, vence e aguenta o store fora do ar', async () => {
  const saved = new Trail({ store: { load: async () => [[-20.5, -47.4]] }, ttlMs: 20 });
  await saved.load();
  assert.equal(saved.points.length, 1);
  await sleep(30);
  saved.store = null;
  assert.equal(saved.message(), '{"type":"trail","points":[]}');

  const broken = new Trail({ store: { add: () => Promise.reject(new Error('fora do ar')) } });
  assert.equal(broken.add(-20.5, -47.4), true);
  await sleep(5);
  assert.equal(broken.points.length, 1);
});

async function connectAs(id) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/?v=${id}`);
  ws.received = [];
  ws.on('message', (raw) => ws.received.push(JSON.parse(raw)));
  await once(ws, 'open');
  return ws;
}

test('relatório conta pessoas, abas do mesmo navegador uma vez só, e não o app', async () => {
  const a1 = await connectAs('navegadorA1');
  const a2 = await connectAs('navegadorA1');
  await connectAs('navegadorB2');
  await connect(); // página antiga, sem código: não entra
  const sender = await connectSender();
  sender.send(JSON.stringify(POSITION));
  await sleep(30);
  a1.close();
  a2.close();
  await sleep(30);
  sender.send(JSON.stringify({ type: 'report' }));
  const report = await waitFor(() => ofType(sender, 'report'));
  assert.equal(report.people, 2);
  assert.equal(report.onlineNow, 1);
  assert.equal(report.peak.count, 2);
  assert.equal(report.visitors.length, 2);
  assert.ok(report.carreata.start > 0);
  assert.equal(report.carreata.people, 2);
});

test('visitante não consegue pedir o relatório', async () => {
  const intruder = await connectAs('curioso123');
  intruder.send(JSON.stringify({ type: 'report' }));
  const [code] = await once(intruder, 'close');
  assert.equal(code, 1008);
  assert.equal(ofType(intruder, 'report'), undefined);
});
