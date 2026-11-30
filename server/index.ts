import "dotenv/config";
import { configuration } from "./config.js";
import { database, migrate } from "./db.js";
import { seedAdmin } from "./auth.js";
import { createApp } from "./app.js";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { startEngine } from "./engine.js";
const config = configuration(),
  db = await database(config);
// no Webtor credential and a loopback WEBTOR_URL: run Torrently's own engine
// in this process on that port, with a key derived from the session secret.
// A remote WEBTOR_URL without a key stays "unconfigured", as before.
const url = new URL(config.WEBTOR_URL);
if (
  !config.WEBTOR_API_KEY &&
  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
) {
  config.WEBTOR_API_KEY = createHmac("sha256", config.SESSION_SECRET)
    .update("torrently-engine")
    .digest("hex");
  await startEngine({
    host: url.hostname,
    port: Number(url.port) || 80,
    key: config.WEBTOR_API_KEY,
    cacheDir: config.CACHE_DIR || join(config.DATA_DIR, "torrent-cache"),
    ffmpegThreads: Number(process.env.FFMPEG_THREADS) || undefined,
  });
}
await migrate(db);
await seedAdmin(db, config);
const { app } = createApp(config, db);
const server = app.listen(config.PORT, "0.0.0.0", () =>
  console.log(
    JSON.stringify({
      event: "listening",
      port: config.PORT,
      engineConfigured: Boolean(config.WEBTOR_API_KEY),
    }),
  ),
);
const cleanup = setInterval(() => {
  void db
    .query("DELETE FROM sessions WHERE expires_at<now()")
    .catch(() =>
      console.warn(
        JSON.stringify({ event: "cleanup_failed", table: "sessions" }),
      ),
    );
  void db
    .query("DELETE FROM media_tickets WHERE expires_at<now()")
    .catch(() =>
      console.warn(
        JSON.stringify({ event: "cleanup_failed", table: "media_tickets" }),
      ),
    );
}, 300000);
cleanup.unref();
async function stop() {
  clearInterval(cleanup);
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
