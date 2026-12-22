const DAY_MS = 24 * 3600_000;
const MINUTE_MS = 60_000;
const BRAZIL_OFFSET_MS = -3 * 3600_000; // Brasília, sem horário de verão desde 2019

/** Meia-noite (horário de Brasília) do dia de `at`. */
const dayStart = (at) =>
  Math.floor((at + BRAZIL_OFFSET_MS) / DAY_MS) * DAY_MS - BRAZIL_OFFSET_MS;

const BUCKETS = [
  ['Menos de 1 min', 1],
  ['1 a 5 min', 5],
  ['5 a 15 min', 15],
  ['15 a 30 min', 30],
  ['30 a 60 min', 60],
  ['Mais de 1 hora', Infinity],
];

/**
 * Quem assistiu ao mapa no dia: quantas pessoas, quanto tempo cada uma ficou e
 * quantas estavam ao mesmo tempo. Cada navegador manda um código aleatório, sem
 * nada que identifique a pessoa; várias abas do mesmo navegador contam uma vez.
 *
 * Fica na memória e vai para o `store` (Redis) para sobreviver a um reinício.
 */
class Audience {
  constructor({ store = null, now = Date.now } = {}) {
    Object.assign(this, { store, now });
    this.#reset(dayStart(now()));
  }

  #reset(day, since = day) {
    this.day = day;
    this.since = since; // começo da contagem: meia-noite ou a última limpeza do mapa
    this.visitors = new Map(); // id -> { first, last, totalMs, visits, open, openedAt }
    this.minutes = new Map(); // início do minuto -> maior número ao mesmo tempo
    this.carreata = { start: 0, end: 0 };
    this.online = 0;
  }

  async load() {
    if (!this.store) return;
    const { visitors, minutes, carreata, since } = await this.store.load(this.day);
    if (since) this.since = since;
    for (const [id, v] of visitors) {
      this.visitors.set(id, { ...v, open: 0, openedAt: 0 });
    }
    for (const [minute, count] of minutes) this.minutes.set(minute, count);
    if (carreata) this.carreata = carreata;
  }

  #rollDay() {
    const day = dayStart(this.now());
    if (day === this.day) return;
    // Quem estava com o mapa aberto na virada continua contando no dia novo.
    this.#restart(day, day);
  }

  /** Recomeça a contagem; quem está com o mapa aberto continua, a partir de agora. */
  #restart(day, since) {
    const open = [...this.visitors].filter(([, v]) => v.open > 0);
    this.#reset(day, since);
    for (const [id, v] of open) {
      for (let i = 0; i < v.open; i++) this.join(id);
    }
  }

  join(id) {
    this.#rollDay();
    const at = this.now();
    let visitor = this.visitors.get(id);
    if (!visitor) {
      visitor = { first: at, last: at, totalMs: 0, visits: 0, open: 0, openedAt: 0 };
      this.visitors.set(id, visitor);
    }
    if (visitor.open++ === 0) {
      visitor.openedAt = at;
      visitor.visits++;
      this.online++;
      this.#markPeak(at);
      this.#save(id, visitor);
    }
  }

  leave(id) {
    const visitor = this.visitors.get(id);
    if (!visitor || visitor.open === 0) return; // de um dia que já virou
    if (--visitor.open > 0) return;
    const at = this.now();
    visitor.totalMs += at - visitor.openedAt;
    visitor.last = at;
    this.online--;
    this.#save(id, visitor);
  }

  /** Carreata: do primeiro ponto depois de limpar o mapa até o último ponto. */
  locationReceived() {
    this.#rollDay();
    const at = this.now();
    if (!this.carreata.start) this.carreata.start = at;
    this.carreata.end = at;
    this.#store((store) => store.saveCarreata(this.day, this.carreata));
  }

  /** Limpar o mapa zera o relatório: a contagem começa de novo agora. */
  mapCleared() {
    this.#rollDay();
    const since = this.now();
    // O pedido de apagar sai antes dos registros de quem continua aberto.
    this.#store((store) => store.clearDay(this.day, since));
    this.#restart(this.day, since);
  }

  #markPeak(at) {
    const minute = Math.floor(at / MINUTE_MS) * MINUTE_MS;
    if ((this.minutes.get(minute) ?? 0) >= this.online) return;
    this.minutes.set(minute, this.online);
    this.#store((store) => store.saveMinute(this.day, minute, this.online));
  }

  /** Registra quantos estão vendo agora, para o gráfico não ter buracos. */
  sample() {
    this.#rollDay();
    this.#markPeak(this.now());
  }

  report() {
    this.#rollDay();
    const now = this.now();
    const people = [...this.visitors.values()].map((v) => ({
      first: v.first,
      last: v.open > 0 ? now : v.last,
      totalMs: v.totalMs + (v.open > 0 ? now - v.openedAt : 0),
      visits: v.visits,
      online: v.open > 0,
    }));
    people.sort((a, b) => a.first - b.first);

    const times = people.map((p) => p.totalMs).sort((a, b) => a - b);
    const sum = times.reduce((a, b) => a + b, 0);
    let peak = { count: 0, at: 0 };
    for (const [at, count] of this.minutes) {
      if (count > peak.count) peak = { count, at };
    }
    const { start, end } = this.carreata;
    const during = start
      ? people.filter((p) => p.last >= start && p.first <= end).length
      : 0;

    let previousLimit = 0;
    const buckets = BUCKETS.map(([label, limit]) => {
      const count = times.filter(
        (t) => t >= previousLimit * MINUTE_MS && t < limit * MINUTE_MS
      ).length;
      previousLimit = limit;
      return { label, count };
    });

    return {
      type: 'report',
      generatedAt: now,
      day: this.day,
      since: this.since,
      people: people.length,
      visits: people.reduce((a, p) => a + p.visits, 0),
      onlineNow: this.online,
      averageMs: people.length ? Math.round(sum / people.length) : 0,
      medianMs: times.length ? times[Math.floor((times.length - 1) / 2)] : 0,
      totalMs: sum,
      peak,
      carreata: { start, end, people: during },
      buckets,
      // [minuto, pessoas ao mesmo tempo], em ordem
      minutes: [...this.minutes].sort((a, b) => a[0] - b[0]),
      // [entrou, saiu, tempo total, vezes que abriu]: lista curta, mesmo com milhares
      visitors: people.map((p) => [p.first, p.last, p.totalMs, p.visits]),
    };
  }

  #save(id, v) {
    const record = { first: v.first, last: v.last, totalMs: v.totalMs, visits: v.visits };
    this.#store((store) => store.saveVisitor(this.day, id, record));
  }

  #store(action) {
    if (!this.store) return;
    Promise.resolve(action(this.store)).catch((err) =>
      console.warn('Relatório não foi salvo no Redis:', err.message)
    );
  }
}

const KEEP_SECONDS = 30 * 24 * 3600;

/** Um conjunto de chaves por dia no Redis, guardadas por 30 dias. */
function redisAudienceStore(client, prefix = 'papainoel:publico') {
  const keys = (day) => ({
    visitors: `${prefix}:${day}:visitantes`,
    minutes: `${prefix}:${day}:minutos`,
    carreata: `${prefix}:${day}:carreata`,
    since: `${prefix}:${day}:inicio`,
  });
  return {
    async load(day) {
      const k = keys(day);
      const [visitors, minutes, carreata, since] = await Promise.all([
        client.hGetAll(k.visitors),
        client.hGetAll(k.minutes),
        client.get(k.carreata),
        client.get(k.since),
      ]);
      return {
        visitors: Object.entries(visitors).map(([id, json]) => [id, JSON.parse(json)]),
        minutes: Object.entries(minutes).map(([m, c]) => [Number(m), Number(c)]),
        carreata: carreata ? JSON.parse(carreata) : null,
        since: since ? Number(since) : null,
      };
    },
    saveVisitor: (day, id, record) =>
      client
        .multi()
        .hSet(keys(day).visitors, id, JSON.stringify(record))
        .expire(keys(day).visitors, KEEP_SECONDS)
        .exec(),
    saveMinute: (day, minute, count) =>
      client
        .multi()
        .hSet(keys(day).minutes, String(minute), String(count))
        .expire(keys(day).minutes, KEEP_SECONDS)
        .exec(),
    clearDay: (day, since) => {
      const k = keys(day);
      return client
        .multi()
        .del([k.visitors, k.minutes, k.carreata])
        .set(k.since, String(since), { EX: KEEP_SECONDS })
        .exec();
    },
    saveCarreata: (day, carreata) =>
      client.set(keys(day).carreata, JSON.stringify(carreata), { EX: KEEP_SECONDS }),
  };
}

module.exports = { Audience, redisAudienceStore, dayStart };
