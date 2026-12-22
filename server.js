const http = require('http');
const crypto = require('crypto');
const { WebSocket, WebSocketServer } = require('ws');
const { Trail } = require('./trail');
const { Audience } = require('./stats');

const DEFAULTS = {
  heartbeatMs: 30_000, // a Cloudflare derruba conexões paradas por ~100s
  countIntervalMs: 2_000,
  locationTtlMs: 10 * 60_000, // depois disso a última posição não vale mais
  maxClients: 10_000,
  maxBufferedBytes: 64 * 1024, // cliente lento: pula a mensagem em vez de acumular memória
  sampleIntervalMs: 30_000, // ponto do gráfico de público
};

// Código aleatório que o site guarda no navegador. O app não manda, e não conta.
const VISITOR_ID = /^[A-Za-z0-9_-]{8,40}$/;

function visitorId(url = '') {
  const id = new URL(url, 'http://x').searchParams.get('v');
  return id && VISITOR_ID.test(id) ? id : null;
}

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
 *   site -> conecta com ?v=<código do navegador> para entrar no relatório
 *   app  -> { type: 'report' }               só depois de autenticado
 *   app  -> { type: 'clear_trail' }          só depois de autenticado; apaga o
 *                                            rastro e a última posição (limpa o mapa)
 *   todos <- { type: 'trail', points }       ao entrar e quando o rastro é apagado
 *   todos <- { type: 'location', latitude, longitude, ageMs, trail }
 *            trail: true quando a posição passou a fazer parte do rastro
 *   todos <- { type: 'location_cleared' }    o pino sai do mapa
 *   todos <- { type: 'ping' }                para o navegador notar conexão morta
 *   app  <- { type: 'auth_ok' }
 *   app  <- { type: 'trail_cleared' }
 *   app  <- { type: 'report', ... }          ver Audience.report()
 *   app  <- { type: 'connection_count', count, viewers }
 *            count: conexões abertas; viewers: pessoas vendo, igual ao relatório
 */
function createServer({ token, trail = new Trail(), audience = new Audience(), ...options }) {
  if (!token) throw new Error('SENDER_TOKEN não configurado');
  const config = { ...DEFAULTS, ...options };
  const tokenHash = sha256(token);
  const senders = new Set();
  let lastLocation = null; // { latitude, longitude, at }
  let lastCount = '';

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

  const broadcastText = (text) => {
    for (const client of wss.clients) send(client, text);
  };
  const broadcast = (message) => broadcastText(JSON.stringify(message));

  const locationMessage = (inTrail = false) => ({
    type: 'location',
    latitude: lastLocation.latitude,
    longitude: lastLocation.longitude,
    ageMs: Date.now() - lastLocation.at,
    trail: inTrail,
  });

  const countMessage = () =>
    JSON.stringify({
      type: 'connection_count',
      count: wss.clients.size,
      viewers: audience.online,
    });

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

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.visitorId = visitorId(req.url);
    if (ws.visitorId) audience.join(ws.visitorId);
    ws.on('pong', () => (ws.isAlive = true));
    // Sem este listener, um pacote inválido derruba o processo inteiro.
    ws.on('error', (err) => console.warn('Erro de conexão:', err.code || err.message));
    ws.on('close', () => {
      if (ws.visitorId) audience.leave(ws.visitorId);
      if (senders.delete(ws)) console.log('App desconectado');
    });
    ws.on('message', (raw) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const data = parse(raw);
      if (!senders.has(ws)) return authenticate(ws, data);
      if (data?.type === 'clear_trail') {
        trail.clear();
        lastLocation = null;
        audience.mapCleared();
        console.log('Mapa limpo pelo app');
        broadcastText(trail.message());
        broadcast({ type: 'location_cleared' });
        return send(ws, JSON.stringify({ type: 'trail_cleared' }));
      }
      if (data?.type === 'report') {
        // Pode passar do limite de fila dos visitantes; vai direto.
        return ws.send(JSON.stringify(audience.report()));
      }
      if (!data || !isValidLocation(data)) return;
      audience.locationReceived();
      lastLocation = { latitude: data.latitude, longitude: data.longitude, at: Date.now() };
      broadcast(locationMessage(trail.add(data.latitude, data.longitude)));
    });

    send(ws, trail.message());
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
    const message = countMessage();
    if (message === lastCount) return;
    lastCount = message;
    for (const ws of senders) send(ws, message);
  }, config.countIntervalMs);

  const sampleTimer = setInterval(() => audience.sample(), config.sampleIntervalMs);

  function stop() {
    clearInterval(sampleTimer);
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
