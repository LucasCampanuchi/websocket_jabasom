// Faz o papel do app: autentica e envia uma posição a cada 2s.
// Uso: npm run simular   (ou WS_URL=wss://... npm run simular)
const WebSocket = require('ws');

const url = process.env.WS_URL || `ws://127.0.0.1:${process.env.PORT || 8080}/ws/`;
const ws = new WebSocket(url);
let step = 0;

ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: process.env.SENDER_TOKEN })));
ws.on('message', (raw) => {
  const data = JSON.parse(raw);
  if (data.type === 'connection_count') console.log('Conexões ativas:', data.count);
  if (data.type !== 'auth_ok') return;
  console.log('Autenticado, enviando posições (Ctrl+C para parar)');
  setInterval(() => {
    const angle = step++ / 30;
    ws.send(
      JSON.stringify({
        latitude: -20.5372 + 0.004 * Math.sin(angle),
        longitude: -47.4018 + 0.004 * Math.cos(angle),
      })
    );
  }, 2000);
});
ws.on('close', (code, reason) => {
  console.log(`Conexão fechada: ${code} ${reason}`);
  process.exit(code === 1000 ? 0 : 1);
});
ws.on('error', (err) => console.error('Erro:', err.message));
