// Faz o papel do app: autentica e envia uma posição a cada 2s.
// Uso: npm run simular   (ou WS_URL=wss://... npm run simular)
const WebSocket = require('ws');

const url = process.env.WS_URL || `ws://127.0.0.1:${process.env.PORT || 8080}/ws/`;
const ws = new WebSocket(url);

ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: process.env.SENDER_TOKEN })));
ws.on('message', (raw) => {
  const data = JSON.parse(raw);
  if (data.type === 'connection_count') console.log('Conexões ativas:', data.count);
  if (data.type !== 'auth_ok') return;
  if (process.argv.includes('--limpar')) ws.send(JSON.stringify({ type: 'clear_trail' }));
  console.log('Autenticado, enviando posições (Ctrl+C para parar)');
  // Quadras de ~110 m em zigue-zague. VELOCIDADE=5 anda 5x mais rápido.
  const stepDeg = 0.00015 * (Number(process.env.VELOCIDADE) || 1);
  const route = [[0, 8], [8, 8], [8, 3], [16, 3], [16, 12], [5, 12], [5, 20], [0, 20], [0, 0]];
  let [x, y] = [0, 0];
  let target = 0;
  setInterval(() => {
    const [tx, ty] = route[target].map((blocks) => blocks * 0.0005);
    const distance = Math.hypot(tx - x, ty - y);
    if (distance <= stepDeg) {
      [x, y] = [tx, ty];
      target = (target + 1) % route.length;
    } else {
      x += ((tx - x) / distance) * stepDeg;
      y += ((ty - y) / distance) * stepDeg;
    }
    ws.send(JSON.stringify({ latitude: -20.7205 + y, longitude: -47.8865 + x }));
  }, 2000);
});
ws.on('close', (code, reason) => {
  console.log(`Conexão fechada: ${code} ${reason}`);
  process.exit(code === 1000 ? 0 : 1);
});
ws.on('error', (err) => console.error('Erro:', err.message));
