/** Torrently's own engine, driven through the same Webtor adapter the app
 * uses. The sample video is seeded into the engine's cache first, so this
 * runs offline: no peers, trackers or DHT are needed. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import WebTorrent from "webtorrent";
import { startEngine } from "../server/engine.js";
import { Webtor } from "../server/upstream.js";
import { magnet, torrentUpload } from "../server/validation.js";
import type { Config } from "../server/config.js";

const sample = "client/preview/sample.mp4",
  key = "k".repeat(64),
  port = 18765;
let dir: string,
  server: Server,
  engine: Webtor,
  torrent: Buffer,
  reencoded: Buffer,
  video: Buffer;
const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** a .torrent for `path`, its data already in the engine's cache */
async function seed(path: string, name: string) {
  const seeder = new WebTorrent();
  const seeded = await new Promise<{ hash: string; file: Uint8Array }>((done) =>
    seeder.seed(readFileSync(path), { name, announce: [] }, (t) =>
      done({ hash: t.infoHash, file: t.torrentFile }),
    ),
  );
  await new Promise((done) => seeder.destroy(done));
  await mkdir(join(dir, seeded.hash), { recursive: true });
  await copyFile(path, join(dir, seeded.hash, name));
  return Buffer.from(seeded.file);
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "torrently-engine-"));
  video = await readFile(sample);
  torrent = await seed(sample, "sample.mp4");
  if (hasFfmpeg) {
    // MPEG-4 Part 2 is not H.264, so this copy takes the re-encode path
    const other = join(dir, "sample-mpeg4.mp4");
    execFileSync("ffmpeg", [
      ...["-loglevel", "error", "-i", sample],
      ...["-c:v", "mpeg4", "-q:v", "5", "-c:a", "copy", other],
    ]);
    reencoded = await seed(other, "sample-mpeg4.mp4");
  }
  server = await startEngine({ host: "127.0.0.1", port, key, cacheDir: dir });
  engine = new Webtor({
    WEBTOR_URL: `http://127.0.0.1:${port}`,
    WEBTOR_API_KEY: key,
    METADATA_TIMEOUT_MS: 60_000,
    MAX_RESOURCE_BYTES: 1e12,
  } as Config);
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(dir, { recursive: true, force: true });
});

test("lists, ranges and hands back the torrent through the Webtor adapter", async () => {
  const resource = await engine.submit(torrentUpload(torrent).data);
  assert.equal(resource.files.length, 1);
  assert.equal(resource.files[0].kind, "video");
  // magnets arrive the way the app sends them: percent-encoded by validation.ts
  const byMagnet = await engine.submit(
    magnet(`magnet:?xt=urn:btih:${resource.id}&dn=sample`),
  );
  assert.equal(byMagnet.id, resource.id);
  const exp = await engine.exports(resource.id, resource.files[0].id);
  const url = engine.mediaURL(exp.exports.download!.url!);
  const part = await fetch(url, { headers: { range: "bytes=100-199" } });
  assert.equal(part.status, 206);
  assert.equal(
    part.headers.get("content-range"),
    `bytes 100-199/${video.length}`,
  );
  assert.deepEqual(
    Buffer.from(await part.arrayBuffer()),
    video.subarray(100, 200),
  );
  assert.ok(exp.exports.stream?.url?.includes("~hls/"));
  // the engine adds its trackers; the info dictionary, the torrent's identity, is unchanged
  assert.deepEqual(
    torrentUpload(await engine.torrentFile(resource.id)).data,
    torrentUpload(torrent).data,
  );
  const denied = new URL(url);
  denied.searchParams.set("token", "wrong");
  assert.equal((await fetch(denied)).status, 403);
});

// H.264 is copied and a seek starts at the keyframe before 13 s (10.417);
// anything else is re-encoded and a seek starts on a 6 s segment boundary
for (const [label, source, expected] of [
  ["copies H.264", () => torrent, 10.417],
  ["re-encodes other video", () => reencoded, 12],
] as const)
  test(
    `${label} to HLS and reports where a seek really starts`,
    { skip: !hasFfmpeg && "ffmpeg not installed" },
    async () => {
      const resource = await engine.submit(torrentUpload(source()).data);
      const exp = await engine.exports(
        resource.id,
        resource.files[0].id,
        "stream",
      );
      // the same path surgery app.ts does to open a conversion session
      const session = engine.mediaURL(exp.exports.stream!.url!);
      session.pathname =
        session.pathname.slice(0, session.pathname.indexOf("~hls/")) +
        "~hls/session";
      const created = await fetch(session, { method: "POST" });
      assert.equal(created.status, 200);
      const { id, duration } = (await created.json()) as {
        id: string;
        duration: number;
      };
      assert.ok(Math.abs(duration - 20) < 1);
      const playlist = new URL(session);
      playlist.pathname += `/${id}/index.m3u8`;
      const text = await (await fetch(playlist)).text();
      assert.match(text, /#EXT-X-SESSION-OFFSET:0/);
      const first = text.split("\n").find((line) => line.endsWith(".ts"))!;
      // relative segment URIs lose the query; media.ts copies it back like this
      const child = engine.mediaURL(first, playlist.href);
      child.search = playlist.search;
      const got = await fetch(child);
      assert.equal(got.status, 200);
      assert.ok((await got.arrayBuffer()).byteLength > 1000);
      const seek = new URL(playlist);
      seek.pathname = seek.pathname.replace(/\/index\.m3u8$/, "/seek");
      seek.searchParams.set("t", "13");
      const { offset } = (await (
        await fetch(seek, { method: "POST" })
      ).json()) as { offset: number };
      assert.ok(Math.abs(offset - expected) < 0.05, `offset ${offset}`);
      assert.ok(
        (await (await fetch(playlist)).text()).includes(
          `#EXT-X-SESSION-OFFSET:${offset}\n`,
        ),
      );
      const stop = new URL(playlist);
      stop.pathname = stop.pathname.replace(/\/index\.m3u8$/, "");
      assert.equal((await fetch(stop, { method: "DELETE" })).status, 204);
    },
  );

// last: it drops the sample the tests above share
test("a ban drops the torrent and every piece of it from the cache", async () => {
  const resource = await engine.submit(torrentUpload(torrent).data);
  assert.ok(existsSync(join(dir, resource.id)));
  await engine.remove(resource.id);
  assert.equal(existsSync(join(dir, resource.id)), false);
  assert.equal(existsSync(join(dir, `${resource.id}.torrent`)), false);
});
