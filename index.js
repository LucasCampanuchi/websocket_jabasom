const { createClient } = require('redis');
const { createServer } = require('./server');
const { Trail, redisStore } = require('./trail');
const { Audience, redisAudienceStore } = require('./stats');

const port = Number(process.env.PORT) || 8080;
const host = process.env.HOST || '127.0.0.1'; // só o nginx local acessa

const token = process.env.SENDER_TOKEN;
if (!token) {
  console.error('SENDER_TOKEN não configurado. Copie .env.example para .env.');
  process.exit(1);
}

// Sem REDIS_URL, ou com o Redis fora do ar, rastro e relatório ficam só na memória.
async function openStorage() {
  if (!process.env.REDIS_URL) return { trail: new Trail(), audience: new Audience() };
  const client = createClient({
    url: process.env.REDIS_URL,
    disableOfflineQueue: true, // não acumula comandos enquanto estiver fora
    socket: { connectTimeout: 3000 },
  });
  let lastError = '';
  client.on('error', (err) => {
    const text = err.code || err.message;
    if (text !== lastError) console.warn('Redis:', text);
    lastError = text;
  });
  client.on('ready', () => (lastError = ''));

  const trail = new Trail({ store: redisStore(client) });
  const audience = new Audience({ store: redisAudienceStore(client) });
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('sem resposta')), 4000).unref()
  );
  try {
    await Promise.race([client.connect(), timeout]);
    await trail.load();
    console.log(`Rastro recuperado: ${trail.points.length} pontos`);
    await audience.load();
    console.log(`Público de hoje recuperado: ${audience.visitors.size} pessoas`);
  } catch (err) {
    console.warn('Começando sem o rastro ou o público salvo:', err.message);
  }
  return { trail, audience };
}

async function main() {
  const { server, wss, stop } = createServer({ token, ...(await openStorage()) });

  server.on('error', (err) => {
    console.error('Falha no servidor:', err.message);
    process.exit(1);
  });
  server.listen(port, host, () => console.log(`WebSocket em ${host}:${port}`));

  let lastLogged = 0;
  setInterval(() => {
    if (wss.clients.size === lastLogged) return;
    lastLogged = wss.clients.size;
    console.log(`Conexões: ${lastLogged}`);
  }, 60_000).unref();

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => stop().then(() => process.exit(0)));
  }
}

main();
