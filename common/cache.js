"use strict";

// Cache TTL con cota de entradas (eviccion LRU aproximada).
// - `get` refresca la posicion de la clave (la mueve al final del Map).
// - `set` expulsa las claves mas antiguas cuando se supera el tope.
// Retrocompatible: `new TTLCache(ttl)` sigue funcionando igual.
class TTLCache {
  constructor(defaultTtlMs = 30 * 60 * 1000, maxEntries = 5000) {
    this.defaultTtlMs = defaultTtlMs;
    this.maxEntries = Number(maxEntries) > 0 ? Number(maxEntries) : 5000;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    // LRU: mover al final para que no sea la primera en expulsarse.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  set(key, value, ttlMs) {
    const ttl = typeof ttlMs === "number" ? ttlMs : this.defaultTtlMs;
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, { value, expires: Date.now() + ttl });
    if (this.store.size > this.maxEntries) {
      const now = Date.now();
      for (const [k, v] of this.store) {
        if (v.expires <= now) this.store.delete(k);
      }
      // Aun por encima del tope: expulsar las mas antiguas (inicio del Map).
      while (this.store.size > this.maxEntries) {
        const oldest = this.store.keys().next();
        if (oldest.done) break;
        this.store.delete(oldest.value);
      }
    }
    return value;
  }

  delete(key) {
    return this.store.delete(key);
  }

  clear() {
    this.store.clear();
  }

  get size() {
    return this.store.size;
  }

  async wrap(key, ttlMs, producer, shouldCache) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const value = await producer();
    const cacheable =
      value !== undefined &&
      value !== null &&
      (typeof shouldCache !== "function" || shouldCache(value));
    if (cacheable) this.set(key, value, ttlMs);
    return value;
  }
}

module.exports = { TTLCache };
