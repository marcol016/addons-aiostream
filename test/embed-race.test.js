"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveFirstEmbed } = require("../common/embed-race");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("prefers an earlier candidate that resolves inside the grace window", async () => {
  const result = await resolveFirstEmbed(
    ["first", "second"],
    async (item) => {
      if (item === "first") {
        await delay(40);
        return { ok: "first" };
      }
      await delay(5);
      return { ok: "second" };
    },
    { preferredWaitMs: 150, timeoutMs: 1000 }
  );

  assert.equal(result.item, "first");
  assert.deepEqual(result.value, { ok: "first" });
});

test("returns the fast fallback after grace and aborts the hanging candidate", async () => {
  let aborted = false;
  const started = Date.now();
  const result = await resolveFirstEmbed(
    ["hanging", "fast"],
    (item, { signal }) => {
      if (item === "fast") return delay(5).then(() => ({ ok: "fast" }));
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve(null);
        });
      });
    },
    { preferredWaitMs: 60, timeoutMs: 1000 }
  );

  assert.equal(result.item, "fast");
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 500);
});

test("returns the fallback immediately when no earlier candidate is still pending", async () => {
  const started = Date.now();
  const result = await resolveFirstEmbed(
    ["dead", "fast"],
    async (item) => (item === "fast" ? "FAST" : null),
    { preferredWaitMs: 1000, timeoutMs: 1000 }
  );

  assert.equal(result.item, "fast");
  assert.equal(result.value, "FAST");
  assert.ok(Date.now() - started < 300);
});

test("returns null when every candidate fails or the list is empty", async () => {
  assert.equal(await resolveFirstEmbed([], async () => "x"), null);
  assert.equal(
    await resolveFirstEmbed(["a", "b"], async () => null, { preferredWaitMs: 20, timeoutMs: 100 }),
    null
  );
});
