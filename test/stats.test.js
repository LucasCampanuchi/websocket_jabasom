const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Audience, dayStart } = require('../stats');

const MIN = 60_000;
// 22/12/2026 18:00 em Brasília
const START = Date.UTC(2026, 11, 22, 21, 0);

function clock() {
  let now = START;
  return { now: () => now, advance: (ms) => (now += ms) };
}

test('tempo de cada pessoa, média, faixas e pico', () => {
  const c = clock();
  const a = new Audience({ now: c.now });
  a.join('ana');
  c.advance(2 * MIN);
  a.join('bia');
  a.join('bia'); // segunda aba
  c.advance(10 * MIN);
  a.leave('ana'); // 12 min
  a.leave('bia');
  c.advance(MIN);
  a.leave('bia'); // 11 min
  a.join('ana');
  c.advance(3 * MIN);
  const r = a.report(); // ana aberta de novo: 12 + 3 = 15 min
  assert.equal(r.people, 2);
  assert.equal(r.visits, 3);
  assert.equal(r.onlineNow, 1);
  assert.equal(r.averageMs, 13 * MIN);
  assert.equal(r.peak.count, 2);
  assert.deepEqual(r.visitors.map((v) => v[2]), [15 * MIN, 11 * MIN]);
  assert.equal(r.buckets.find((b) => b.label === '5 a 15 min').count, 1);
  assert.equal(r.buckets.find((b) => b.label === '15 a 30 min').count, 1);
  assert.equal(r.day, Date.UTC(2026, 11, 22, 3, 0)); // meia-noite de Brasília
});

test('carreata vai do primeiro ponto depois de limpar até o último', () => {
  const c = clock();
  const a = new Audience({ now: c.now });
  a.locationReceived(); // teste da tarde
  c.advance(10 * MIN);
  a.mapCleared();
  a.join('cedo');
  c.advance(MIN);
  a.leave('cedo'); // saiu antes da carreata
  c.advance(MIN);
  a.join('noite');
  a.locationReceived();
  const start = c.now();
  c.advance(30 * MIN);
  a.locationReceived();
  const r = a.report();
  assert.deepEqual([r.carreata.start, r.carreata.end], [start, start + 30 * MIN]);
  assert.equal(r.carreata.people, 1);
});

test('virada do dia começa um relatório novo com quem está aberto', () => {
  let now = Date.UTC(2026, 11, 23, 2, 50); // 23h50 em Brasília
  const a = new Audience({ now: () => now });
  a.join('madrugada');
  a.join('foi-dormir');
  a.leave('foi-dormir');
  now += 20 * MIN;
  const r = a.report();
  assert.equal(r.day, dayStart(now));
  assert.equal(r.people, 1);
  assert.equal(r.onlineNow, 1);
  a.leave('madrugada');
  assert.equal(a.report().onlineNow, 0);
});

test('relatório volta do store depois de um reinício', async () => {
  const c = clock();
  const saved = new Map();
  const store = {
    load: async () => ({ visitors: [...saved], minutes: [[START, 5]], carreata: null }),
    saveVisitor: (day, id, record) => saved.set(id, record),
    saveMinute: () => {},
    saveCarreata: () => {},
    clearDay: () => saved.clear(),
  };
  const a = new Audience({ store, now: c.now });
  a.join('ana');
  c.advance(4 * MIN);
  a.leave('ana');
  const b = new Audience({ store, now: c.now });
  await b.load();
  const r = b.report();
  assert.equal(r.people, 1);
  assert.equal(r.averageMs, 4 * MIN);
  assert.equal(r.peak.count, 5);
});

test('limpar o mapa zera o relatório e segue contando quem está aberto', () => {
  const c = clock();
  const a = new Audience({ now: c.now });
  a.join('foi-embora');
  a.join('ficou');
  c.advance(10 * MIN);
  a.leave('foi-embora');
  a.locationReceived();
  a.mapCleared();
  const since = c.now();
  c.advance(5 * MIN);
  const r = a.report();
  assert.equal(r.since, since);
  assert.equal(r.people, 1);
  assert.equal(r.averageMs, 5 * MIN);
  assert.equal(r.peak.count, 1);
  assert.equal(r.carreata.start, 0);
  a.leave('ficou');
  assert.equal(a.report().onlineNow, 0);
});
