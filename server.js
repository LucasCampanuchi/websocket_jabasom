const http = require('http');
const crypto = require('crypto');
const { WebSocket, WebSocketServer } = require('ws');

const DEFAULTS = {
  heartbeatMs: 30_000, // a Cloudflare derruba conexões paradas por ~100s
  countIntervalMs: 2_000,
  locationTtlMs: 10 * 60_000, // depois disso a última posição não vale mais
  maxClients: 10_000,
  maxBufferedBytes: 64 * 1024, // cliente lento: pula a mensagem em vez de acumular memória
};

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

function isValidLocation({ latitude, longitude }) {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0) // GPS ainda sem sinal
  );
}

function parse(raw) {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * Protocolo:
 *   app  -> { type: 'auth', token }          deve ser a primeira mensagem
 *   app  -> { latitude, longitude }          só depois de autenticado
 *   todos <- { type: 'location', latitude, longitude, ageMs }
 *   todos <- { type: 'ping' }                para o navegador notar conexão morta
 *   app  <- { type: 'auth_ok' }
 *   app  <- { type: 'connection_count', count }
 */
function createServer({ token, ...options }) {
  if (!token) throw new Error('SENDER_TOKEN não configurado');
  const config = { ...DEFAULTS, ...options };
  const tokenHash = sha256(token);
  const senders = new Set();
  let lastLocation = null; // { latitude, longitude, at }
  let lastCount = -1;

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: 1024,
    verifyClient: (_info, done) =>
      wss.clients.size < config.maxClients ? done(true) : done(false, 503),
  });

  const send = (ws, text) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > config.maxBufferedBytes) return;
    ws.send(text);
  };

  const broadcast = (message) => {
    const text = JSON.stringify(message);
    for (const client of wss.clients) send(client, text);
  };

  const locationMessage = () => ({
    type: 'location',
    latitude: lastLocation.latitude,
    longitude: lastLocation.longitude,
    ageMs: Date.now() - lastLocation.at,
  });

  const countMessage = () =>
    JSON.stringify({ type: 'connection_count', count: wss.clients.size });

  function authenticate(ws, data) {
    const ok =
      data?.type === 'auth' &&
      typeof data.token === 'string' &&
      crypto.timingSafeEqual(sha256(data.token), tokenHash);

    // Visitantes só escutam: quem envia algo sem se autenticar é desconectado.
    if (!ok) return ws.close(1008, 'nao autorizado');

    senders.add(ws);
    console.log('App autenticado');
    send(ws, JSON.stringify({ type: 'auth_ok' }));
    send(ws, countMessage());
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    // Sem este listener, um pacote inválido derruba o processo inteiro.
    ws.on('error', (err) => console.warn('Erro de conexão:', err.code || err.message));
    ws.on('close', () => {
      if (senders.delete(ws)) console.log('App desconectado');
    });
    ws.on('message', (raw) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const data = parse(raw);
      if (!senders.has(ws)) return authenticate(ws, data);
      if (!data || !isValidLocation(data)) return;
      lastLocation = { latitude: data.latitude, longitude: data.longitude, at: Date.now() };
      broadcast(locationMessage());
    });

    if (lastLocation && Date.now() - lastLocation.at < config.locationTtlMs) {
      send(ws, JSON.stringify(locationMessage()));
    }
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    broadcast({ type: 'ping' });
  }, config.heartbeatMs);

  const countTimer = setInterval(() => {
    if (wss.clients.size === lastCount) return;
    lastCount = wss.clients.size;
    for (const ws of senders) send(ws, countMessage());
  }, config.countIntervalMs);

  function stop() {
    clearInterval(heartbeat);
    clearInterval(countTimer);
    for (const ws of wss.clients) ws.close(1001, 'reiniciando');
    wss.close();
    setTimeout(() => wss.clients.forEach((ws) => ws.terminate()), 1000).unref();
    return new Promise((resolve) => server.close(resolve));
  }

  return { server, wss, stop };
}

module.exports = { createServer };
