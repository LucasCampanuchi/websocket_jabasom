const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg) => (deg * Math.PI) / 180;

function distanceM(a, b) {
  const x = toRad(b[1] - a[1]) * Math.cos(toRad((a[0] + b[0]) / 2));
  const y = toRad(b[0] - a[0]);
  return Math.hypot(x, y) * EARTH_RADIUS_M;
}

/**
 * Caminho por onde o Papai Noel já passou.
 *
 * Fica na memória, que é de onde os visitantes recebem, e uma cópia vai para o
 * `store` (Redis) para sobreviver a um reinício. Se o store falhar, a carreata
 * continua funcionando só com a memória.
 */
class Trail {
  constructor({ store = null, minDistanceM = 25, maxPoints = 10_000, ttlMs = 24 * 3600_000 } = {}) {
    Object.assign(this, { store, minDistanceM, maxPoints, ttlMs });
    this.points = [];
    this.lastAddedAt = 0;
    this.cachedMessage = null;
  }

  async load() {
    if (!this.store) return;
    this.points = await this.store.load();
    this.lastAddedAt = Date.now(); // o próprio store descarta o que já venceu
    this.cachedMessage = null;
  }

  /** Guarda o ponto se andou o suficiente. Devolve se ele entrou no rastro. */
  add(latitude, longitude) {
    this.#dropIfExpired();
    const point = [round(latitude), round(longitude)];
    const last = this.points.at(-1);
    if (last && distanceM(last, point) < this.minDistanceM) return false;

    this.points.push(point);
    if (this.points.length > this.maxPoints) this.points.shift();
    this.lastAddedAt = Date.now();
    this.cachedMessage = null;
    this.#save((store) => store.add(point, this.maxPoints, this.ttlMs));
    return true;
  }

  clear() {
    this.points = [];
    this.cachedMessage = null;
    this.#save((store) => store.clear());
  }

  /**
   * Mensagem pronta para quem entra. Os pontos vão como inteiros (graus x 1e5),
   * cada um como diferença do anterior: [lat, lng, dLat, dLng, dLat, dLng...].
   */
  message() {
    this.#dropIfExpired();
    if (!this.cachedMessage) {
      const points = [];
      let previous = [0, 0];
      for (const point of this.points) {
        const scaled = point.map((value) => Math.round(value * 1e5));
        points.push(scaled[0] - previous[0], scaled[1] - previous[1]);
        previous = scaled;
      }
      this.cachedMessage = JSON.stringify({ type: 'trail', points });
    }
    return this.cachedMessage;
  }

  #dropIfExpired() {
    if (this.points.length && Date.now() - this.lastAddedAt > this.ttlMs) this.clear();
  }

  #save(action) {
    if (!this.store) return;
    Promise.resolve(action(this.store)).catch((err) =>
      console.warn('Rastro não foi salvo no Redis:', err.message)
    );
  }
}

const round = (value) => Math.round(value * 1e5) / 1e5;

/** Guarda os pontos em uma lista do Redis, com validade renovada a cada ponto. */
function redisStore(client, key = 'papainoel:rastro') {
  return {
    async load() {
      const items = await client.lRange(key, 0, -1);
      return items.map((item) => item.split(',').map(Number));
    },
    add: (point, maxPoints, ttlMs) =>
      client
        .multi()
        .rPush(key, point.join(','))
        .lTrim(key, -maxPoints, -1)
        .pExpire(key, ttlMs)
        .exec(),
    clear: () => client.del(key),
  };
}

module.exports = { Trail, redisStore };
