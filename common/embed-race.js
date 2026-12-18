"use strict";

const DEFAULT_PREFERRED_WAIT_MS = 5000;

function preferredWaitMs(env = process.env) {
  const value = Number(env.EMBED_PREFERRED_WAIT_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_PREFERRED_WAIT_MS;
}

async function resolveFirstEmbed(candidates, resolver, options = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const timeoutMs = Math.max(1, Number(options.timeoutMs || 45000));
  const waitMs =
    options.preferredWaitMs !== undefined
      ? Math.max(0, Number(options.preferredWaitMs) || 0)
      : preferredWaitMs();
  const validate = typeof options.validate === "function" ? options.validate : null;

  const attempts = candidates.map((item, index) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const promise = Promise.resolve()
      .then(() => resolver(item, { signal: controller.signal, timeoutMs }))
      .then(async (value) => {
        if (!value) return null;
        if (validate) {
          let ok = false;
          try {
            ok = await validate(value, item, { signal: controller.signal });
          } catch (_) {
            ok = false;
          }
          if (!ok) return null;
        }
        return { item, value, index };
      })
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    return { controller, promise, index, done: false };
  });

  const winner = await new Promise((resolve) => {
    let pending = attempts.length;
    let best = null;
    let graceTimer = null;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      resolve(best);
    };

    for (const attempt of attempts) {
      attempt.promise.then((value) => {
        attempt.done = true;
        pending -= 1;
        if (value && (!best || attempt.index < best.index)) {
          best = value;
          if (!graceTimer) graceTimer = setTimeout(finish, waitMs);
        }
        if (settled) return;
        if (pending === 0) return finish();
        if (!best) return;
        const betterPending = attempts.some((a) => !a.done && a.index < best.index);
        if (!betterPending) finish();
      });
    }
  });

  for (const attempt of attempts) {
    attempt.controller.abort();
    attempt.promise.catch(() => {});
  }
  return winner;
}

module.exports = { resolveFirstEmbed, preferredWaitMs };
