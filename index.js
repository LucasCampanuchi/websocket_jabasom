const { createServer } = require('./server');

const port = Number(process.env.PORT) || 8080;
const host = process.env.HOST || '127.0.0.1'; // só o nginx local acessa

const token = process.env.SENDER_TOKEN;
if (!token) {
  console.error('SENDER_TOKEN não configurado. Copie .env.example para .env.');
  process.exit(1);
}

const { server, wss, stop } = createServer({ token });

server.on('error', (err) => {
  console.error('Falha no servidor:', err.message);
  process.exit(1);
});
server.listen(port, host, () => console.log(`WebSocket em ${host}:${port}`));

let lastLogged = 0;
setInterval(() => {
  if (wss.clients.size !== lastLogged) console.log(`Conexões: ${(lastLogged = wss.clients.size)}`);
}, 60_000).unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => stop().then(() => process.exit(0)));
}
