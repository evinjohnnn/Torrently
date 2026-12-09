/** Torrently's own torrent engine. It answers the slice of Webtor's HTTP API
 * that upstream.ts and media.ts call, so the app treats it exactly like
 * Webtor: in-process on one machine, or on its own box via engine-main.ts. */
import express from "express";
import WebTorrent, { type Torrent, type TorrentFile } from "webtorrent";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { kind } from "./validation.js";

// magnets reach the engine stripped of trackers (validation.ts), so these and
// DHT are how peers are found
// ponytail: fixed public list, make it configurable if one goes dark
const TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://exodus.desync.com:6969/announce",
  "udp://explodie.org:6969/announce",
];
const SEGMENT = 6;
const IDLE_MS = 30 * 60_000;
const hex = /^[a-f\d]{40}$/;
const sha1 = (value: string | Uint8Array) =>
  createHash("sha1").update(value).digest("hex");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const probe = (args: string[], timeout: number) =>
  new Promise<string | undefined>((done) =>
    execFile("ffprobe", ["-v", "error", ...args], { timeout }, (error, out) =>
      done(error ? undefined : out),
    ),
  );
// an NVIDIA GPU encodes (and decodes) far faster than libx264; checked once,
// on the first conversion that needs it, by encoding a single blank frame
let gpu: Promise<boolean> | undefined;
const nvenc = () =>
  (gpu ??= new Promise((done) =>
    execFile(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-f", "lavfi"],
        ...["-i", "nullsrc=s=256x256", "-frames:v", "1"],
        ...["-c:v", "h264_nvenc", "-f", "null", "-"],
      ],
      { timeout: 15_000 },
      (error) => done(!error),
    ),
  ));

interface Session {
  hash: string;
  input: string;
  dir: string;
  offset: number;
  used: number;
  /** the source's first timestamp, which copied segments keep */
  start: number;
  /** H.264 4:2:0 already plays in browsers: repackage it, never re-encode */
  copyVideo: boolean;
  copyAudio: boolean;
  proc?: ChildProcess;
}

export function startEngine(options: {
  host: string;
  port: number;
  key: string;
  cacheDir: string;
  ffmpegThreads?: number;
}): Promise<Server> {
  const { host, port, key, cacheDir } = options;
  const client = new WebTorrent();
  client.on("error", (e) =>
    console.warn(JSON.stringify({ event: "engine_error", message: String(e) })),
  );
  const loading = new Map<string, Promise<Torrent>>();
  const used = new Map<string, number>();
  const streaming = new Map<string, number>();
  const sessions = new Map<string, Session>();
  const saved = (hash: string) => join(cacheDir, `${hash}.torrent`);

  /** the torrent for a hash, added (from the saved .torrent or DHT) if needed */
  function open(hash: string, input?: string | Uint8Array) {
    used.set(hash, Date.now());
    let pending = loading.get(hash);
    if (!pending) {
      pending = (async () => {
        input ??= await readFile(saved(hash)).catch(
          () => `magnet:?xt=urn:btih:${hash}`,
        );
        // pieces download only as streams ask for them
        const torrent = client.add(input, {
          path: join(cacheDir, hash),
          announce: TRACKERS,
          deselect: true,
          destroyStoreOnDestroy: true,
        });
        await new Promise((ready, fail) => {
          torrent.once("ready", ready);
          torrent.once("close", () => fail(new Error("Torrent closed")));
          torrent.on("error", (e) => {
            loading.delete(hash);
            fail(e);
          });
        });
        await writeFile(saved(hash), torrent.torrentFile).catch(() => {});
        return torrent;
      })();
      loading.set(hash, pending);
      pending.catch(() => loading.delete(hash));
    }
    return pending;
  }
  const item = (file: TorrentFile, index: number) => {
    const path = "/" + file.path.replaceAll("\\", "/");
    return {
      id: sha1(path),
      name: file.name,
      path,
      type: "file" as const,
      size: file.length,
      mime_type: file.type,
      index,
    };
  };
  const root = (t: Torrent) => ({
    id: t.infoHash,
    name: t.name,
    size: t.length,
    files_count: t.files.length,
    // no directory archive: the app answers "download the original file"
    type: "file",
  });
  async function fileOf(hash: string, fileId: string) {
    const torrent = await open(hash);
    const index = torrent.files.findIndex((f, i) => item(f, i).id === fileId);
    if (index < 0)
      throw Object.assign(new Error("No such file"), { status: 404 });
    return { torrent, file: torrent.files[index], index };
  }
  const same = (a: string, b: string) =>
    a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  const app = express();
  app.disable("x-powered-by");
  app.use("/api/v1", (req, res, next) =>
    same(req.get("authorization") ?? "", `Bearer ${key}`)
      ? next()
      : res.sendStatus(401),
  );
  app.use("/torrent-http-proxy", (req, res, next) =>
    same(String(req.query.token ?? ""), key) ? next() : res.sendStatus(403),
  );
  app.param("hash", (_req, res, next, value: string) =>
    hex.test(value) ? next() : res.sendStatus(404),
  );

  app.get("/api/v1/profile", (_req, res) => res.json({}));
  app.post(
    "/api/v1/resource",
    express.raw({ type: () => true, limit: "10mb" }),
    async (req, res) => {
      const body = req.body as Buffer;
      // magnets come as text; uploads as the "d4:info…e" that validation.ts rebuilds
      const magnet = body.subarray(0, 7).toString() === "magnet:";
      const hash = magnet
        ? // validation.ts percent-encodes the colons: xt=urn%3Abtih%3A…
          /^urn:btih:([a-f\d]{40})$/i
            .exec(new URL(body.toString()).searchParams.get("xt") ?? "")?.[1]
            .toLowerCase()
        : body.subarray(0, 7).toString() === "d4:info"
          ? sha1(body.subarray(7, -1))
          : undefined;
      if (!hash) return void res.sendStatus(400);
      // webtorrent cannot parse the encoded magnet; open() rebuilds a plain
      // one from the hash, or reuses a saved .torrent
      res.json(root(await open(hash, magnet ? undefined : body)));
    },
  );
  app.get("/api/v1/resource/:id", async (req, res) => {
    const id = req.params.id.replace(/\.torrent$/, "");
    if (!hex.test(id)) return void res.sendStatus(404);
    const torrent = await open(id);
    if (req.params.id.endsWith(".torrent"))
      res
        .type("application/x-bittorrent")
        .send(Buffer.from(torrent.torrentFile));
    else res.json(root(torrent));
  });
  // a ban from the app: stop its conversions and drop the torrent with every
  // piece of it on disk, so nothing of it is served or seeded from here again
  app.delete("/api/v1/resource/:hash", async (req, res) => {
    const { hash } = req.params;
    for (const [id, session] of sessions) if (session.hash === hash) stop(id);
    loading.delete(hash);
    used.delete(hash);
    streaming.delete(hash);
    client.torrents.find((t) => t.infoHash === hash)?.destroy();
    await rm(saved(hash), { force: true });
    await rm(join(cacheDir, hash), { recursive: true, force: true });
    res.sendStatus(204);
  });
  app.get("/api/v1/resource/:hash/list", async (req, res) => {
    const torrent = await open(req.params.hash);
    const offset = Math.max(0, Number(req.query.offset) || 0),
      limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 1000));
    res.json({
      ...root(torrent),
      items: torrent.files
        .slice(offset, offset + limit)
        .map((f, i) => item(f, offset + i)),
      items_count: torrent.files.length,
    });
  });
  app.get("/api/v1/resource/:hash/export/:fileId", async (req, res) => {
    const { hash, fileId } = req.params;
    const { file, index } = await fileOf(hash, fileId);
    const types = String(req.query.types ?? "download,stream").split(",");
    const base = `/torrent-http-proxy/${hash}/${fileId}/${encodeURIComponent(file.name)}`,
      token = `?token=${key}`,
      type = kind(file.name);
    const exports: Record<string, { url: string }> = {};
    if (types.includes("download")) exports.download = { url: base + token };
    // "~hls" marks a source that needs conversion; subtitles arrive as WebVTT
    if (types.includes("stream") && (type === "video" || type === "audio"))
      exports.stream = { url: `${base}~hls/index.m3u8${token}` };
    if (types.includes("stream") && /\.(srt|vtt)$/i.test(file.name))
      exports.stream = { url: `${base}~vtt${token}` };
    res.json({ source: item(file, index), exports });
  });

  const proxy = "/torrent-http-proxy/:hash/:fileId/:name";
  app.get(proxy, async (req, res) => {
    const { hash, fileId, name } = req.params;
    const { file } = await fileOf(hash, fileId);
    if (name.endsWith("~vtt")) {
      if (file.length > 5_000_000) return void res.sendStatus(413);
      const chunks: Uint8Array[] = [];
      for await (const chunk of file.createReadStream()) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString().replace(/^﻿/, "");
      return void res
        .type("text/vtt")
        .send(
          /\.srt$/i.test(file.name)
            ? `WEBVTT\n\n${text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")}`
            : text,
        );
    }
    if (name !== file.name) return void res.sendStatus(404);
    const size = file.length,
      range = /^bytes=(\d*)-(\d*)$/.exec(req.get("range") ?? "");
    let start = 0,
      end = size - 1;
    if (range && (range[1] || range[2])) {
      start = range[1]
        ? Number(range[1])
        : Math.max(0, size - Number(range[2]));
      if (range[1] && range[2]) end = Math.min(Number(range[2]), size - 1);
      // webtorrent reads end:0 as "to the end"; answering the whole range is valid
      if (end === 0) end = size - 1;
      if (start > end)
        return void res
          .status(416)
          .set("Content-Range", `bytes */${size}`)
          .end();
      res.status(206).set("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    res.set({
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Content-Type": file.type,
    });
    if (req.method === "HEAD" || size === 0) return void res.end();
    const stream = file.createReadStream({ start, end });
    streaming.set(hash, (streaming.get(hash) ?? 0) + 1);
    res.on("close", () => {
      stream.destroy();
      streaming.set(hash, (streaming.get(hash) ?? 1) - 1);
      used.set(hash, Date.now());
    });
    stream.pipe(res);
  });

  /** (re)start ffmpeg for a session at a segment boundary */
  async function transcode(session: Session, offset: number) {
    session.proc?.kill("SIGKILL");
    await rm(session.dir, { recursive: true, force: true });
    await mkdir(session.dir, { recursive: true });
    session.offset = offset;
    const copy = session.copyVideo,
      hw = !copy && (await nvenc());
    // a seek racing this one may have started its own ffmpeg meanwhile
    session.proc?.kill("SIGKILL");
    session.proc = spawn(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error"],
        // copying starts at the keyframe at or before the offset and keeps the
        // source's timestamps, so the seek route can read where it really began
        ...(copy ? ["-noaccurate_seek", "-copyts"] : []),
        ...(hw ? ["-hwaccel", "auto"] : []),
        ...["-ss", String(offset), "-i", session.input],
        ...["-map", "0:v:0?", "-map", "0:a:0?", "-sn"],
        // ponytail: copy passes 4K H.264 through uncapped; fine on a LAN,
        // re-encode it too if remote viewers run short of bandwidth
        ...(copy
          ? ["-c:v", "copy", "-muxdelay", "0", "-muxpreload", "0"]
          : [
              ...(hw
                ? ["-c:v", "h264_nvenc", "-preset", "p4", "-forced-idr", "1"]
                : ["-c:v", "libx264", "-preset", "veryfast"]),
              ...(hw
                ? ["-rc", "vbr", "-cq", "23", "-b:v", "0"]
                : ["-crf", "23"]),
              ...["-pix_fmt", "yuv420p", "-vf", "scale=-2:'min(1080,ih)'"],
              ...["-force_key_frames", `expr:gte(t,n_forced*${SEGMENT})`],
              ...["-threads", String(options.ffmpegThreads ?? 0)],
            ]),
        ...(session.copyAudio
          ? ["-c:a", "copy"]
          : ["-c:a", "aac", "-ac", "2", "-b:a", "160k"]),
        ...["-f", "hls", "-hls_time", String(SEGMENT), "-hls_list_size", "0"],
        ...["-hls_playlist_type", "event"],
        ...["-hls_segment_filename", join(session.dir, "seg%05d.ts")],
        join(session.dir, "index.m3u8"),
      ],
      { stdio: "ignore" },
    );
    session.proc.on("error", () => {});
  }
  function stop(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    session.proc?.kill("SIGKILL");
    void rm(session.dir, { recursive: true, force: true });
  }
  const live = (req: express.Request) => {
    const session = sessions.get(String(req.params.sid));
    if (session?.hash !== req.params.hash) return undefined;
    session.used = Date.now();
    used.set(session.hash, session.used);
    return session;
  };
  app.post(`${proxy}/session`, async (req, res) => {
    const { hash, fileId, name } = req.params;
    const { file } = await fileOf(hash, fileId);
    if (name !== `${file.name}~hls`) return void res.sendStatus(404);
    const input = `http://127.0.0.1:${port}/torrent-http-proxy/${hash}/${fileId}/${encodeURIComponent(file.name)}?token=${key}`;
    const info = JSON.parse(
      (await probe(
        [
          "-show_entries",
          "format=duration,start_time:stream=codec_type,codec_name,pix_fmt,channels",
          ...["-of", "json", input],
        ],
        110_000,
      )) ?? "{}",
    ) as {
      format?: { duration?: string; start_time?: string };
      streams?: {
        codec_type?: string;
        codec_name?: string;
        pix_fmt?: string;
        channels?: number;
      }[];
    };
    const duration = Number(info.format?.duration);
    // 415 tells the app this source cannot be converted here
    if (!(duration > 0)) return void res.sendStatus(415);
    // the first of each kind is what ffmpeg's -map 0:v:0 / 0:a:0 picks
    const video = info.streams?.find((s) => s.codec_type === "video"),
      audio = info.streams?.find((s) => s.codec_type === "audio"),
      copyVideo =
        video?.codec_name === "h264" &&
        ["yuv420p", "yuvj420p"].includes(video.pix_fmt ?? ""),
      id = randomUUID(),
      session: Session = {
        hash,
        input,
        dir: join(tmpdir(), "torrently-hls", id),
        offset: 0,
        used: Date.now(),
        start: Number(info.format?.start_time) || 0,
        copyVideo,
        copyAudio:
          copyVideo &&
          audio?.codec_name === "aac" &&
          (audio.channels ?? 0) <= 2,
      };
    sessions.set(id, session);
    await transcode(session, 0);
    res.json({ id, duration });
  });
  /** the playlist once its first segment exists; "" if ffmpeg ended, was
   * restarted by a seek, or took longer than `ms` */
  async function firstSegment(session: Session, ms: number) {
    const proc = session.proc;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
      const text = await readFile(
        join(session.dir, "index.m3u8"),
        "utf8",
      ).catch(() => "");
      if (text.includes(".ts")) return text;
      if (proc?.exitCode != null || session.proc !== proc) break;
    }
    return "";
  }
  app.get(`${proxy}/session/:sid/index.m3u8`, async (req, res) => {
    const session = live(req);
    if (!session) return void res.sendStatus(404);
    // hold the playlist until its first segment exists, so a player never sees
    // an empty one; the app's proxy gives the engine 120 s to answer
    const text = await firstSegment(session, 110_000);
    if (!text || !sessions.has(String(req.params.sid)))
      return void res.sendStatus(502);
    res
      .type("application/vnd.apple.mpegurl")
      .send(
        text.replace(
          "#EXTM3U",
          `#EXTM3U\n#EXT-X-SESSION-OFFSET:${session.offset}`,
        ),
      );
  });
  app.get(`${proxy}/session/:sid/:segment`, (req, res) => {
    const session = live(req);
    if (!session || !/^seg\d{5}\.ts$/.test(req.params.segment))
      return void res.sendStatus(404);
    res.sendFile(join(session.dir, req.params.segment), (e) => {
      if (e && !res.headersSent) res.sendStatus(404);
    });
  });
  app.post(`${proxy}/session/:sid/seek`, async (req, res) => {
    const session = live(req);
    const t = Number(req.query.t);
    if (!session || !(t >= 0)) return void res.sendStatus(404);
    if (!session.copyVideo) {
      // a re-encode starts exactly on a segment boundary
      await transcode(session, Math.floor(t / SEGMENT) * SEGMENT);
      return void res.json({ offset: session.offset });
    }
    // a copy starts at the keyframe at or before t: wait for the first
    // segment and read its start, inside the app's 90 s seek budget.
    // ponytail: needs one whole source GOP (often ~10 s) to arrive first;
    // fall back to t, slightly off, rather than failing the seek
    await transcode(session, t);
    if (t > 0 && (await firstSegment(session, 80_000))) {
      const start = Number.parseFloat(
        (await probe(
          [
            ...["-select_streams", "v:0", "-show_entries", "stream=start_time"],
            ...["-of", "csv=p=0", join(session.dir, "seg00000.ts")],
          ],
          10_000,
        )) ?? "",
      );
      if (Number.isFinite(start))
        session.offset =
          Math.round(Math.max(0, start - session.start) * 1000) / 1000;
    }
    res.json({ offset: session.offset });
  });
  app.delete(`${proxy}/session/:sid`, (req, res) => {
    if (live(req)) stop(String(req.params.sid));
    res.sendStatus(204);
  });
  app.use(
    (
      e: Error & { status?: number },
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (!e.status)
        console.warn(
          JSON.stringify({
            event: "engine_request_failed",
            method: req.method,
            path: req.path,
            message: String(e),
          }),
        );
      if (!res.headersSent) res.sendStatus(e.status ?? 502);
      else res.destroy();
    },
  );

  // drop what nobody has touched for a while: conversions, then torrents and
  // their downloaded pieces (the saved .torrent stays, so they come back)
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions)
      if (now - session.used > IDLE_MS) stop(id);
    for (const torrent of client.torrents) {
      const hash = torrent.infoHash;
      if (streaming.get(hash) || now - (used.get(hash) ?? 0) < IDLE_MS)
        continue;
      loading.delete(hash);
      used.delete(hash);
      torrent.destroy();
    }
  }, 60_000);
  sweep.unref();
  process.once("exit", () => {
    for (const session of sessions.values()) session.proc?.kill("SIGKILL");
  });

  return mkdir(cacheDir, { recursive: true }).then(
    () =>
      new Promise<Server>((ready, fail) => {
        const server = app.listen(port, host, () => ready(server));
        server.once("error", fail);
        server.once("close", () => {
          clearInterval(sweep);
          for (const id of sessions.keys()) stop(id);
          client.destroy();
        });
      }),
  );
}
