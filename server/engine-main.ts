/** Torrently's engine on its own machine, for when one box cannot carry both
 * the web app and the torrent/ffmpeg work. Point the app at it with
 * WEBTOR_URL=http://<this host>:<ENGINE_PORT> and the same WEBTOR_API_KEY. */
import "dotenv/config";
import { startEngine } from "./engine.js";
const key = process.env.WEBTOR_API_KEY ?? "";
if (key.length < 32)
  throw new Error("Set WEBTOR_API_KEY to a shared secret of 32+ characters");
const port = Number(process.env.ENGINE_PORT) || 8080,
  // loopback unless the operator opens it to the app's private network
  host = process.env.ENGINE_HOST || "127.0.0.1";
await startEngine({
  host,
  port,
  key,
  cacheDir: process.env.CACHE_DIR || ".data/torrent-cache",
  ffmpegThreads: Number(process.env.FFMPEG_THREADS) || undefined,
});
console.log(JSON.stringify({ event: "engine_listening", host, port }));
