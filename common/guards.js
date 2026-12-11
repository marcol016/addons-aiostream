"use strict";

// Installs global guards so a stray rejection/log never crashes silently.
function installProcessGuards(label) {
  process.on("unhandledRejection", (reason) => {
    const detail = reason && reason.stack ? reason.stack : reason;
    // eslint-disable-next-line no-console
    console.error(`[${label}] unhandledRejection:`, detail);
  });

  process.on("uncaughtException", (err) => {
    const detail = err && err.stack ? err.stack : err;
    // eslint-disable-next-line no-console
    console.error(`[${label}] uncaughtException:`, detail);
    // Exit so the container restarts cleanly (compose: restart unless-stopped).
    setTimeout(() => process.exit(1), 100).unref();
  });
}

module.exports = { installProcessGuards };
