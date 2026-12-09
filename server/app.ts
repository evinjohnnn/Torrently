import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { rateLimit } from "express-rate-limit";
import { z, ZodError } from "zod";
import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { storageSnapshot } from "./storage.js";
import { resolve } from "node:path";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import {
  auth,
  admin,
  csrf,
  createSession,
  checkPassword,
  type AuthRequest,
} from "./auth.js";
import { AppError } from "./errors.js";
import { Webtor } from "./upstream.js";
import { boundedJson } from "./http.js";
import { Media } from "./media.js";
import {
  discover,
  related,
  search,
  matchRelease,
  parseRelease,
  lists,
  movieDetail,
  indexerStreams,
  probeIndexer,
  tmdbImage,
  IMAGE_FILE,
  IMAGE_SIZES,
  type ListName,
  type StreamSourceRow,
} from "./posters.js";
import { streamTags } from "../shared/streams.js";
import { magnet, attachment, torrentUpload } from "./validation.js";
import type {
  Torrent,
  LibraryItem,
  User,
  StreamSource,
  StreamSources,
  UserAddon,
  BannedTorrent,
} from "../shared/contracts.js";
const hash = z.string().regex(/^[a-f\d]{40}$/i);
const progress = z
  .object({
    fileId: hash,
    position: z.number().finite().nonnegative(),
    duration: z.number().finite().positive(),
  })
  .refine((v) => v.position <= v.duration + 1);
export function createApp(config: Config, db: DB) {
  const app = express(),
    engine = new Webtor(config),
    media = new Media(db, engine, config);
  const magnetHash = (link: string) =>
    new URL(link).searchParams.get("xt")!.slice(9);
  const bannedAmong = async (ids: string[]) =>
    new Set(
      ids.length
        ? (
            await db.query<{ id: string }>(
              "SELECT id FROM banned_torrents WHERE id = ANY($1)",
              [ids],
            )
          ).rows.map((row) => row.id)
        : [],
    );
  const refuseBanned = async (id: string) => {
    if ((await bannedAmong([id])).size)
      throw new AppError(
        451,
        "BANNED",
        "This torrent was removed from this server after a report and can't be added.",
      );
  };
  const purge = async (id: string) => {
    const tickets = await db.query<{ id: string; user_id: string }>(
      "SELECT id,user_id FROM media_tickets WHERE resource_id=$1",
      [id],
    );
    for (const ticket of tickets.rows)
      await media.release(ticket.id, ticket.user_id);
    await db.query("DELETE FROM resources WHERE id=$1", [id]);
  };
  // writes come from the app's own origin; in development also from the Vite
  // client on its loopback port, which proxies /api here
  const origins = [
    new URL(config.PUBLIC_ORIGIN).origin,
    ...(config.NODE_ENV === "development"
      ? ["http://localhost:5173", "http://127.0.0.1:5173"]
      : []),
  ];
  app.disable("x-powered-by");
  if (config.TRUST_PROXY === "true") app.set("trust proxy", 1);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          // addon logos, in the addon picker
          imgSrc: ["'self'", "blob:", "data:", "https:"],
          mediaSrc: ["'self'", "blob:"],
          // the user's own Stremio addons and the addon catalogues: asked by
          // the browser, so the server never fetches an address a user typed
          connectSrc: ["'self'", "https:"],
          workerSrc: ["'self'", "blob:"],
          // movie trailers, from YouTube's no-cookie player
          frameSrc: ["https://www.youtube-nocookie.com"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: config.COOKIE_SECURE === "true" ? [] : null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(cookieParser());
  app.use((req, res, next) => {
    const started = performance.now(),
      id = randomUUID();
    res.set("X-Request-Id", id);
    res.on("finish", () => {
      console.log(
        JSON.stringify({
          time: new Date().toISOString(),
          requestId: id,
          method: req.method,
          route: req.route?.path ?? "unmatched",
          status: res.statusCode,
          durationMs: Math.round(performance.now() - started),
        }),
      );
    });
    const origin = req.get("Origin");
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      origin &&
      !origins.includes(origin)
    )
      throw new AppError(
        403,
        "ORIGIN",
        "Requests must come from this application.",
      );
    next();
  });
  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: 600,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: {
        error: {
          code: "RATE_LIMIT",
          message: "Too many requests. Retry in a minute.",
        },
      },
    }),
  );
  app.use(express.json({ limit: "32kb" }));
  const ok = (res: express.Response, data: unknown, status = 200) =>
    res.status(status).json({ data });
  /** free space new torrents must leave: the Settings override, else .env */
  const reserve = async () =>
    Number(
      (
        await db.query<{ value: number }>(
          "SELECT value FROM settings WHERE key='minFreeBytes'",
        )
      ).rows[0]?.value ?? config.MIN_FREE_BYTES,
    );
  app.get("/api/health", async (_req, res) => {
    let upstream = "unconfigured";
    if (config.WEBTOR_API_KEY) {
      try {
        const r = await fetch(new URL("/api/v1/profile", config.WEBTOR_URL), {
          headers: { Authorization: `Bearer ${config.WEBTOR_API_KEY}` },
          signal: AbortSignal.timeout(3000),
          redirect: "error",
        });
        upstream = r.ok ? "ok" : "unavailable";
        await r.body?.cancel();
      } catch {
        upstream = "unavailable";
      }
    }
    await db.query("SELECT 1");
    ok(res, {
      status: upstream === "ok" ? "ok" : "degraded",
      upstream,
      database: "ok",
    });
  });
  app.post(
    "/api/login",
    rateLimit({
      windowMs: 15 * 60000,
      limit: 10,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: {
        error: {
          code: "RATE_LIMIT",
          message: "Too many sign-in attempts. Retry in fifteen minutes.",
        },
      },
    }),
    async (req, res) => {
      const body = z
        .object({
          email: z.string().email().max(254),
          password: z.string().min(1).max(1024),
        })
        .parse(req.body);
      const result = await db.query<User & { password_hash: string }>(
        "SELECT * FROM users WHERE email=$1",
        [body.email.toLowerCase()],
      );
      const user = result.rows[0];
      const valid = await checkPassword(
        body.password,
        user?.password_hash ??
          "00000000000000000000000000000000:" + "00".repeat(64),
      );
      if (!user || !valid)
        throw new AppError(
          401,
          "LOGIN_FAILED",
          "Email or password is incorrect.",
        );
      const csrfToken = await createSession(db, res, user.id, config);
      ok(res, {
        user: { id: user.id, email: user.email, admin: user.admin },
        csrfToken,
      });
    },
  );
  app.use("/api", auth(db), csrf);
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  const userLimit = rateLimit({
    windowMs: 60000,
    limit: 120,
    keyGenerator: (req) => (req as unknown as AuthRequest).user.id,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: {
        code: "RATE_LIMIT",
        message: "Too many requests. Retry in a minute.",
      },
    },
  });
  // posters come by the screenful on the browse page, so they have their
  // own, roomier budget instead of the general one
  const imageLimit = rateLimit({
    windowMs: 60000,
    limit: 600,
    keyGenerator: (req) => (req as unknown as AuthRequest).user.id,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: {
        code: "RATE_LIMIT",
        message: "Too many requests. Retry in a minute.",
      },
    },
  });
  app.use("/api", (req, res, next) => {
    if (req.path.startsWith("/media/")) return next();
    if (req.path.startsWith("/image/")) return imageLimit(req, res, next);
    userLimit(req, res, next);
  });
  app.get("/api/session", (req, res) => {
    const r = req as AuthRequest;
    ok(res, { user: r.user, csrfToken: r.csrfToken });
  });
  app.post("/api/logout", async (req, res) => {
    await db.query("DELETE FROM sessions WHERE id=$1", [
      (req as unknown as AuthRequest).sessionId,
    ]);
    res.clearCookie("torrently_session", { path: "/" });
    ok(res, { success: true });
  });
  async function resourceAccess(
    req: express.Request,
    resourceId: unknown = req.params.id,
  ) {
    const id = hash.parse(resourceId).toLowerCase();
    const result = await db.query<{ metadata: Torrent }>(
      "SELECT r.metadata FROM resources r JOIN resource_access a ON a.resource_id=r.id WHERE r.id=$1 AND a.user_id=$2",
      [id, (req as unknown as AuthRequest).user.id],
    );
    if (!result.rows.length)
      throw new AppError(
        404,
        "NOT_FOUND",
        "Torrent not found in your account.",
      );
    return result.rows[0].metadata;
  }
  async function fileAccess(req: express.Request) {
    const r = await resourceAccess(req);
    const file = r.files.find(
      (f) => f.id === hash.parse(req.params.fileId).toLowerCase(),
    );
    if (!file) throw new AppError(404, "NOT_FOUND", "File not found.");
    return { resource: r, file };
  }
  const submitLimit = rateLimit({
    windowMs: 60000,
    limit: 5,
    keyGenerator: (req) => (req as unknown as AuthRequest).user.id,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: {
        code: "RATE_LIMIT",
        message: "Too many torrent submissions. Retry in a minute.",
      },
    },
  });
  const resolving = new Set<string>();
  const oneSubmission: express.RequestHandler = (req, res, next) => {
    const id = (req as unknown as AuthRequest).user.id;
    if (resolving.has(id))
      throw new AppError(
        409,
        "ALREADY_RESOLVING",
        "A torrent is already resolving in your account. Wait for it to finish.",
      );
    resolving.add(id);
    const release = () => resolving.delete(id);
    res.once("finish", release);
    res.once("close", release);
    next();
  };
  app.post(
    "/api/torrents",
    submitLimit,
    oneSubmission,
    express.raw({
      type: ["application/x-bittorrent", "application/octet-stream"],
      limit: config.MAX_TORRENT_BYTES,
    }),
    async (req, res) => {
      const user = (req as unknown as AuthRequest).user;
      let body = Buffer.isBuffer(req.body)
        ? req.body
        : magnet(z.object({ magnet: z.string() }).parse(req.body).magnet);
      let infoHash: string;
      if (Buffer.isBuffer(body)) {
        const checked = torrentUpload(body);
        body = checked.data;
        infoHash = checked.hash;
        if (checked.size > config.MAX_RESOURCE_BYTES)
          throw new AppError(
            422,
            "RESOURCE_LIMIT",
            "Torrent is too large for this server.",
          );
      } else infoHash = magnetHash(body);
      await refuseBanned(infoHash);
      if (!config.WEBTOR_API_KEY)
        throw new AppError(
          503,
          "ENGINE_UNCONFIGURED",
          "The torrent engine is not configured. An administrator must connect Webtor.",
        );
      const count = await db.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM resource_access WHERE user_id=$1",
        [user.id],
      );
      if (Number(count.rows[0].count) >= config.MAX_TORRENTS)
        throw new AppError(
          409,
          "QUOTA",
          "Your torrent limit is reached. Remove a resource before adding another.",
        );
      const disk = await storageSnapshot(config);
      if (config.CACHE_DIR && disk.cacheBytes === null)
        throw new AppError(
          503,
          "CACHE_UNKNOWN",
          "Cache usage could not be measured. An administrator must check storage.",
        );
      if (disk.cacheBytes !== null && disk.cacheBytes >= config.MAX_CACHE_BYTES)
        throw new AppError(
          507,
          "CACHE_FULL",
          "The torrent cache has reached its admission limit. Wait for cleanup.",
        );
      if (disk.free < (await reserve()))
        throw new AppError(
          507,
          "STORAGE_LOW",
          "Server free space is below its reserve.",
        );
      const lease = randomUUID();
      media.capacity.acquire(lease, "metadata");
      const controller = new AbortController();
      const close = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on("close", close);
      try {
        const resource = await engine.submit(body, controller.signal);
        if (controller.signal.aborted)
          throw new AppError(499, "CANCELLED", "Request cancelled.");
        await db.query(
          "INSERT INTO resources(id,name,metadata) VALUES($1,$2,$3::jsonb) ON CONFLICT(id) DO UPDATE SET name=excluded.name,metadata=excluded.metadata,updated_at=now()",
          [resource.id, resource.name, JSON.stringify(resource)],
        );
        await db.query(
          "INSERT INTO resource_access(user_id,resource_id) VALUES($1,$2) ON CONFLICT(user_id,resource_id) DO UPDATE SET opened_at=now()",
          [user.id, resource.id],
        );
        ok(res, resource, 201);
      } finally {
        media.capacity.release(lease);
        res.off("close", close);
      }
    },
  );
  app.get("/api/torrents/:id", async (req, res) =>
    ok(res, await resourceAccess(req)),
  );
  app.get("/api/torrents/:id/files", async (req, res) => {
    const resource = await resourceAccess(req);
    const page = z.coerce
        .number()
        .int()
        .min(0)
        .default(0)
        .parse(req.query.offset),
      limit = z.coerce
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(200)
        .parse(req.query.limit);
    ok(res, {
      items: resource.files.slice(page, page + limit),
      total: resource.files.length,
      offset: page,
      limit,
    });
  });
  app.get("/api/torrents/:id/status", async (req, res) => {
    await resourceAccess(req);
    ok(res, {
      state: "metadata_ready",
      message:
        "Metadata is available. Peer and piece availability is checked when a file is opened.",
    });
  });
  app.get("/api/torrents/:id/files/:fileId/playback", async (req, res) => {
    const { resource, file } = await fileAccess(req);
    if (!["video", "audio"].includes(file.kind))
      throw new AppError(
        422,
        "UNSUPPORTED_MEDIA",
        "Only video and audio files can be played.",
      );
    const mode = z
        .enum(["direct", "hls", "transcode"])
        .default("direct")
        .parse(req.query.mode),
      user = (req as unknown as AuthRequest).user;
    const controller = new AbortController();
    const close = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", close);
    let reserved: string | undefined,
      duration: number | undefined,
      createdTicket: string | undefined,
      conversionURL: URL | undefined,
      delivered = false;
    try {
      const exp = await engine.exports(
        resource.id,
        file.id,
        "download,stream",
        controller.signal,
      );
      let url =
        mode === "direct" ? exp.exports.download?.url : exp.exports.stream?.url;
      if (!url)
        throw new AppError(
          422,
          "UNSUPPORTED_MEDIA",
          "No compatible stream is available for this file. Try direct download.",
        );
      if (mode === "transcode") {
        reserved = `pending:${randomUUID()}`;
        media.capacity.acquire(reserved, "transcode", 130000);
        const session = engine.mediaURL(url),
          index = session.pathname.indexOf("~vod/"),
          legacy = session.pathname.indexOf("~hls/");
        if (index < 0 && legacy < 0)
          throw new AppError(
            422,
            "UNSUPPORTED_MEDIA",
            "This file has no conversion path.",
          );
        session.pathname =
          session.pathname.slice(0, index >= 0 ? index : legacy) +
          "~hls/session";
        const response = await fetch(session, {
          method: "POST",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(120000),
          ]),
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new AppError(
            response.status === 415 ? 422 : 502,
            "TRANSCODE_FAILED",
            response.status === 415
              ? "This server cannot convert this source. Try the original file."
              : "The conversion session could not start.",
          );
        }
        const json = await boundedJson<{ id: string; duration: number }>(
          response,
          65536,
        );
        if (
          !/^[\w-]{1,128}$/.test(json.id) ||
          !Number.isFinite(json.duration) ||
          json.duration <= 0
        )
          throw new AppError(
            502,
            "INVALID_SESSION",
            "The engine returned an invalid conversion session.",
          );
        duration = json.duration;
        session.pathname += `/${json.id}/index.m3u8`;
        conversionURL = session;
        url = session.href;
      } else if (mode === "hls" && url.includes("~hls/"))
        throw new AppError(
          422,
          "CONVERSION_REQUIRED",
          "This format needs conversion. Choose Convert for browser.",
        );
      if (controller.signal.aborted)
        throw new AppError(499, "CANCELLED", "Request cancelled.");
      const local = await media.ticket(
        user.id,
        resource.id,
        url,
        mode === "transcode" ? "transcode" : "stream",
      );
      createdTicket = local.split("/").pop();
      if (reserved) {
        media.capacity.release(reserved);
        media.capacity.acquire(`transcode:${createdTicket}`, "transcode");
        reserved = undefined;
      }
      const subtitleResults = await Promise.allSettled(
        resource.files
          .filter((f) => f.kind === "subtitle")
          .slice(0, 8)
          .map(async (f) => {
            const e = await engine.exports(
              resource.id,
              f.id,
              "stream",
              controller.signal,
            );
            if (!e.exports.stream?.url) return null;
            return {
              url: await media.ticket(
                user.id,
                resource.id,
                e.exports.stream.url,
                "subtitle",
              ),
              label: f.name,
              language: "und",
            };
          }),
      );
      const subtitles = subtitleResults.flatMap((r) =>
        r.status === "fulfilled" && r.value ? [r.value] : [],
      );
      if (controller.signal.aborted)
        throw new AppError(499, "CANCELLED", "Request cancelled.");
      ok(res, {
        url: local,
        type: mode === "direct" ? "direct" : "hls",
        subtitles,
        audioTracks: [],
        session: mode === "transcode",
        duration,
      });
      delivered = true;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        controller.signal.aborted ? 499 : 502,
        "PLAYBACK_FAILED",
        controller.signal.aborted
          ? "Request cancelled."
          : "The engine could not prepare playback.",
      );
    } finally {
      res.off("close", close);
      if (reserved) media.capacity.release(reserved);
      if (!delivered && createdTicket)
        await media.release(createdTicket, user.id);
      else if (!delivered && conversionURL) {
        conversionURL.pathname = conversionURL.pathname.replace(
          /\/index\.m3u8$/,
          "",
        );
        try {
          const r = await fetch(conversionURL, {
            method: "DELETE",
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
          await r.body?.cancel();
        } catch {
          /* Engine inactivity expiry is the final fallback. */
        }
      }
    }
  });
  app.get("/api/torrents/:id/files/:fileId/subtitles", async (req, res) => {
    const { resource, file } = await fileAccess(req),
      exp = await engine.exports(resource.id, file.id, "subtitles");
    const exported = exp.exports.subtitles?.url;
    if (!exported) {
      ok(res, { configured: false, pending: false, tracks: [] });
      return;
    }
    const url = engine.mediaURL(exported),
      response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AppError(
        502,
        "SUBTITLES_UNAVAILABLE",
        "Subtitle search is temporarily unavailable.",
      );
    }
    const parsed = z
      .array(
        z
          .object({
            src: z.string().max(2048),
            label: z.string().max(512),
            srclang: z.string().max(32),
          })
          .passthrough(),
      )
      .max(100)
      .safeParse(await boundedJson(response));
    if (!parsed.success)
      throw new AppError(
        502,
        "INVALID_SUBTITLES",
        "The engine returned invalid subtitle metadata.",
      );
    const data = parsed.data;
    const tracks = [];
    for (const item of data.slice(0, 50)) {
      if (!/^\/opensubtitles\/[a-zA-Z0-9_-]+\.vtt$/.test(item.src)) continue;
      const track = new URL(url);
      track.pathname =
        track.pathname.replace(/\/subtitles\.json$/, "") + item.src;
      tracks.push({
        url: await media.ticket(
          (req as unknown as AuthRequest).user.id,
          resource.id,
          track.href,
          "subtitle",
        ),
        label: item.label,
        language: item.srclang,
      });
    }
    ok(res, {
      configured: true,
      pending: response.headers.has("retry-after"),
      tracks,
    });
  });
  app.get("/api/torrents/:id/files/:fileId/download", async (req, res) => {
    const { resource, file } = await fileAccess(req);
    const e = await engine.exports(resource.id, file.id, "download");
    if (!e.exports.download?.url)
      throw new AppError(422, "UNAVAILABLE", "Download unavailable.");
    const ticket = await media.ticket(
      (req as unknown as AuthRequest).user.id,
      resource.id,
      e.exports.download.url,
      "download",
    );
    res.set("Content-Disposition", attachment(file.name));
    await media.forward(req, res, ticket.split("/").pop()!);
  });
  // the film a torrent is for, from its name; never an error, since the
  // torrent page works without one
  app.get("/api/torrents/:id/match", async (req, res) => {
    const resource = await resourceAccess(req);
    const tags = streamTags(resource.name, resource.name).filter(
      (tag) => !tag.startsWith("addon:"),
    );
    const movie = config.TMDB_API_KEY
      ? await matchRelease(config.TMDB_API_KEY, resource.name).catch(() => null)
      : null;
    ok(res, { movie, tags, ...parseRelease(resource.name) });
  });
  app.get("/api/torrents/:id/torrent", async (req, res) => {
    const resource = await resourceAccess(req);
    const file = await engine.torrentFile(resource.id);
    res.set({
      "Content-Type": "application/x-bittorrent",
      "Content-Disposition": attachment(`${resource.name}.torrent`),
    });
    res.send(file);
  });
  app.get("/api/torrents/:id/archive", async (req, res) => {
    const resource = await resourceAccess(req),
      e = await engine.archive(resource.id);
    if (!e.exports.download?.url)
      throw new AppError(422, "UNAVAILABLE", "Archive unavailable.");
    const ticket = await media.ticket(
      (req as unknown as AuthRequest).user.id,
      resource.id,
      e.exports.download.url,
      "download",
    );
    res.set("Content-Disposition", attachment(resource.name + ".zip"));
    await media.forward(req, res, ticket.split("/").pop()!);
  });
  app.post("/api/playback/:ticket/seek", async (req, res) => {
    const { position } = z
      .object({
        position: z
          .number()
          .finite()
          .nonnegative()
          .max(7 * 86400),
      })
      .parse(req.body);
    const row = await db.query<{ url: string }>(
      "SELECT url FROM media_tickets WHERE id=$1 AND user_id=$2 AND type='transcode' AND expires_at>now()",
      [req.params.ticket, (req as unknown as AuthRequest).user.id],
    );
    if (!row.rows.length)
      throw new AppError(404, "NOT_FOUND", "Playback session not found.");
    const url = engine.mediaURL(row.rows[0].url);
    url.pathname = url.pathname.replace(/\/index\.m3u8$/, "/seek");
    url.searchParams.set("t", String(position));
    media.capacity.acquire(`transcode:${req.params.ticket}`, "transcode");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(90000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AppError(
        502,
        "SEEK_FAILED",
        "The conversion could not seek to this position.",
      );
    }
    const result = (await response.json()) as { offset?: number };
    ok(res, {
      offset: Number.isFinite(result.offset)
        ? result.offset
        : Math.floor(position / 30) * 30,
    });
  });
  app.delete("/api/playback/:ticket", async (req, res) => {
    await media.release(
      String(req.params.ticket),
      (req as unknown as AuthRequest).user.id,
    );
    ok(res, { success: true });
  });
  app.get("/api/media/:ticket", async (req, res) =>
    media.forward(req, res, String(req.params.ticket)),
  );
  app.get("/api/media/:ticket/:asset", async (req, res) =>
    media.forward(
      req,
      res,
      String(req.params.ticket),
      String(req.params.asset),
    ),
  );
  const librarySQL = `SELECT id,resource_id AS "resourceId",name,favorite,updated_at AS "updatedAt",progress FROM library WHERE user_id=$1`;
  app.get("/api/library", async (req, res) => {
    const rows = await db.query<LibraryItem>(
      librarySQL + " ORDER BY updated_at DESC LIMIT 500",
      [(req as unknown as AuthRequest).user.id],
    );
    ok(res, rows.rows);
  });
  app.post("/api/library", async (req, res) => {
    const body = z
      .object({
        resourceId: hash,
        name: z.string().min(1).max(512),
        favorite: z.boolean().optional(),
      })
      .parse(req.body);
    const resource = await resourceAccess(req, body.resourceId);
    const user = (req as unknown as AuthRequest).user;
    const result = await db.query(
      `INSERT INTO library(id,user_id,resource_id,name,favorite) VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,resource_id) DO UPDATE SET updated_at=now() RETURNING id,resource_id AS "resourceId",name,favorite,updated_at AS "updatedAt",progress`,
      [
        randomUUID(),
        user.id,
        resource.id,
        resource.name,
        body.favorite ?? false,
      ],
    );
    ok(res, result.rows[0], 201);
  });
  app.patch("/api/library/:itemId", async (req, res) => {
    const body = z
        .object({
          favorite: z.boolean().optional(),
          // null forgets the position: the entry leaves the watch history
          progress: progress.nullable().optional(),
        })
        .strict()
        .parse(req.body),
      user = (req as unknown as AuthRequest).user;
    const row = await db.query<{ resource_id: string }>(
      "SELECT resource_id FROM library WHERE id=$1 AND user_id=$2",
      [req.params.itemId, user.id],
    );
    if (!row.rows.length)
      throw new AppError(404, "NOT_FOUND", "Library entry not found.");
    const resource = await resourceAccess(req, row.rows[0].resource_id);
    if (
      body.progress &&
      !resource.files.some((f) => f.id === body.progress!.fileId)
    )
      throw new AppError(
        422,
        "INVALID_FILE",
        "Playback file does not belong to this torrent.",
      );
    const result = await db.query(
      'UPDATE library SET favorite=COALESCE($1,favorite),progress=CASE WHEN $5 THEN $2::jsonb ELSE progress END,updated_at=now() WHERE id=$3 AND user_id=$4 RETURNING id,resource_id AS "resourceId",name,favorite,updated_at AS "updatedAt",progress',
      [
        body.favorite ?? null,
        body.progress ? JSON.stringify(body.progress) : null,
        req.params.itemId,
        user.id,
        body.progress !== undefined,
      ],
    );
    ok(res, result.rows[0]);
  });
  app.delete("/api/library/:itemId", async (req, res) => {
    const result = await db.query(
      "DELETE FROM library WHERE id=$1 AND user_id=$2 RETURNING id",
      [req.params.itemId, (req as unknown as AuthRequest).user.id],
    );
    if (!result.rows.length)
      throw new AppError(404, "NOT_FOUND", "Library entry not found.");
    ok(res, { success: true });
  });
  // the signed-in user's own streams and downloads in flight
  app.get("/api/activity", (req, res) => {
    ok(res, media.activeFor((req as unknown as AuthRequest).user.id));
  });
  // how the downloads this browser tagged are going: sending, done or stopped
  app.get("/api/downloads", (req, res) => {
    const tags = z
      .string()
      .max(3300)
      .default("")
      .parse(req.query.tags)
      .split(",")
      .filter((tag) => /^[A-Za-z0-9-]{8,64}$/.test(tag))
      .slice(0, 50);
    ok(res, media.downloadsFor((req as unknown as AuthRequest).user.id, tags));
  });
  // TMDB is proxied so the key stays here and the browser only talks to us.
  // Lists come a TMDB page (20) at a time; ?page=2 and up are "show more"
  const page = (req: express.Request) =>
    z.coerce.number().int().min(1).max(25).default(1).parse(req.query.page);
  app.get("/api/discover/:list", async (req, res) => {
    if (!config.TMDB_API_KEY)
      throw new AppError(404, "NO_TMDB", "Recommendations are not configured.");
    const list = z
      .enum(Object.keys(lists) as [ListName, ...ListName[]])
      .parse(req.params.list);
    const lang = z
      .string()
      .regex(/^[a-z]{2}$/)
      .optional()
      .parse(req.query.lang || undefined);
    ok(res, await discover(config.TMDB_API_KEY, list, page(req), lang));
  });
  app.get("/api/search", async (req, res) => {
    if (!config.TMDB_API_KEY)
      throw new AppError(404, "NO_TMDB", "Recommendations are not configured.");
    const query = z.string().trim().min(1).max(100).parse(req.query.q);
    ok(res, await search(config.TMDB_API_KEY, query, page(req)));
  });
  app.get("/api/movie/:id/related", async (req, res) => {
    if (!config.TMDB_API_KEY)
      throw new AppError(404, "NO_TMDB", "Recommendations are not configured.");
    const id = z.coerce.number().int().positive().parse(req.params.id);
    ok(res, await related(config.TMDB_API_KEY, id));
  });
  app.get("/api/movie/:id", async (req, res) => {
    if (!config.TMDB_API_KEY)
      throw new AppError(404, "NO_TMDB", "Recommendations are not configured.");
    const id = z.coerce.number().int().positive().parse(req.params.id);
    ok(res, await movieDetail(config.TMDB_API_KEY, id));
  });
  // torrents from the admin's Torznab indexers; [] when there are none. A
  // user's own Stremio addons are asked by their browser, not from here
  app.get("/api/streams/:imdbId", async (req, res) => {
    const imdbId = z
      .string()
      .regex(/^tt\d{7,9}$/)
      .parse(req.params.imdbId);
    const saved = await db.query<StreamSourceRow>(
      "SELECT url,name,api_key AS \"apiKey\" FROM stream_sources WHERE enabled AND kind='torznab' ORDER BY position,created_at",
    );
    const found = await indexerStreams(saved.rows, imdbId);
    const banned = await bannedAmong(found.map((stream) => stream.infoHash));
    ok(
      res,
      found.filter((stream) => !banned.has(stream.infoHash)),
    );
  });
  // each user's Stremio addons. The server only stores the addresses: it
  // never fetches one, so a user can't point it at anything
  const addonList = async (userId: string) =>
    (
      await db.query<UserAddon>(
        "SELECT id,url,name,enabled FROM user_addons WHERE user_id=$1 ORDER BY position,created_at",
        [userId],
      )
    ).rows;
  const userOf = (req: express.Request) =>
    (req as unknown as AuthRequest).user.id;
  const MAX_ADDONS = 30;
  app.get("/api/addons", async (req, res) =>
    ok(res, await addonList(userOf(req))),
  );
  app.post("/api/addons", async (req, res) => {
    const userId = userOf(req);
    const { addons } = z
      .object({
        addons: z
          .array(
            z.object({
              // Stremio's install links use stremio:// for the same https address
              url: z
                .string()
                .trim()
                .max(2000)
                .transform((url) => url.replace(/^stremio:\/\//i, "https://"))
                .pipe(z.url({ protocol: /^https?$/ })),
              name: z.string().trim().min(1).max(80),
            }),
          )
          .min(1)
          .max(MAX_ADDONS),
      })
      .parse(req.body);
    const have = await addonList(userId);
    const fresh = addons.filter(
      (addon, i) =>
        !have.some((h) => h.url === addon.url) &&
        addons.findIndex((a) => a.url === addon.url) === i,
    );
    if (have.length + fresh.length > MAX_ADDONS)
      throw new AppError(
        422,
        "TOO_MANY_ADDONS",
        `You can keep up to ${MAX_ADDONS} addons.`,
      );
    for (const addon of fresh)
      await db.query(
        "INSERT INTO user_addons(id,user_id,url,name,position) SELECT $1,$2,$3,$4,COALESCE(MAX(position)+1,0) FROM user_addons WHERE user_id=$2 ON CONFLICT DO NOTHING",
        [randomUUID(), userId, addon.url, addon.name],
      );
    ok(res, await addonList(userId));
  });
  app.patch("/api/addons/:id", async (req, res) => {
    const userId = userOf(req);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const result = await db.query(
      "UPDATE user_addons SET enabled=$1 WHERE id=$2 AND user_id=$3 RETURNING id",
      [enabled, req.params.id, userId],
    );
    if (!result.rows.length)
      throw new AppError(404, "NOT_FOUND", "Addon not found.");
    ok(res, await addonList(userId));
  });
  app.put("/api/addons/order", async (req, res) => {
    const userId = userOf(req);
    const { ids } = z
      .object({ ids: z.array(z.string().max(64)).max(MAX_ADDONS) })
      .parse(req.body);
    for (const [position, id] of ids.entries())
      await db.query(
        "UPDATE user_addons SET position=$1 WHERE id=$2 AND user_id=$3",
        [position, id, userId],
      );
    ok(res, await addonList(userId));
  });
  app.delete("/api/addons/:id", async (req, res) => {
    const userId = userOf(req);
    await db.query("DELETE FROM user_addons WHERE id=$1 AND user_id=$2", [
      req.params.id,
      userId,
    ]);
    ok(res, await addonList(userId));
  });
  // Torznab indexers stay server-wide and admin-only: the admin is the
  // operator, and LAN indexers like Jackett on 192.168.x.x keep working
  const sourceList = async (): Promise<StreamSources> => ({
    sources: (
      await db.query<StreamSource>(
        "SELECT id,url,name,api_key<>'' AS \"hasKey\",enabled FROM stream_sources WHERE kind='torznab' ORDER BY position,created_at",
      )
    ).rows,
  });
  const sourceRow = async (id: string) => {
    const result = await db.query<StreamSourceRow & { id: string }>(
      "SELECT id,url,name,api_key AS \"apiKey\" FROM stream_sources WHERE id=$1 AND kind='torznab'",
      [id],
    );
    if (!result.rows.length)
      throw new AppError(404, "NOT_FOUND", "Stream source not found.");
    return result.rows[0];
  };
  app.get("/api/admin/sources", admin, async (_req, res) =>
    ok(res, await sourceList()),
  );
  app.post("/api/admin/sources", admin, async (req, res) => {
    const body = z
      .object({
        url: z
          .string()
          .trim()
          .max(2000)
          .pipe(z.url({ protocol: /^https?$/ })),
        apiKey: z.string().trim().max(200).default(""),
      })
      .parse(req.body);
    const name = await probeIndexer({ ...body, name: "" });
    await db.query(
      "INSERT INTO stream_sources(id,kind,url,name,api_key,position) SELECT $1,'torznab',$2,$3,$4,COALESCE(MAX(position)+1,0) FROM stream_sources",
      [randomUUID(), body.url, name, body.apiKey],
    );
    ok(res, await sourceList());
  });
  app.patch("/api/admin/sources/:id", admin, async (req, res) => {
    const body = z.object({ enabled: z.boolean() }).parse(req.body);
    await sourceRow(req.params.id as string);
    await db.query("UPDATE stream_sources SET enabled=$1 WHERE id=$2", [
      body.enabled,
      req.params.id,
    ]);
    ok(res, await sourceList());
  });
  // re-reads the indexer's caps for a fresh name
  app.post("/api/admin/sources/:id/refresh", admin, async (req, res) => {
    const source = await sourceRow(req.params.id as string);
    const name = await probeIndexer(source);
    await db.query("UPDATE stream_sources SET name=$1 WHERE id=$2", [
      name,
      source.id,
    ]);
    ok(res, await sourceList());
  });
  app.put("/api/admin/sources/order", admin, async (req, res) => {
    const { ids } = z
      .object({ ids: z.array(z.string().max(64)).max(200) })
      .parse(req.body);
    for (const [position, id] of ids.entries())
      await db.query("UPDATE stream_sources SET position=$1 WHERE id=$2", [
        position,
        id,
      ]);
    ok(res, await sourceList());
  });
  app.delete("/api/admin/sources/:id", admin, async (req, res) => {
    await sourceRow(req.params.id as string);
    await db.query("DELETE FROM stream_sources WHERE id=$1", [req.params.id]);
    ok(res, await sourceList());
  });
  app.get("/api/image/:size/:file", async (req, res) => {
    const size = z.enum(IMAGE_SIZES).parse(req.params.size);
    const file = z.string().regex(IMAGE_FILE).parse(req.params.file);
    const image = await tmdbImage(size, file);
    res.set({
      "Content-Type": image.type,
      "Cache-Control": "private, max-age=604800",
    });
    res.send(image.body);
  });
  app.get("/api/recent", async (req, res) => {
    const result = await db.query(
      'SELECT r.id,r.name,r.metadata,a.opened_at AS "openedAt" FROM resource_access a JOIN resources r ON r.id=a.resource_id WHERE a.user_id=$1 ORDER BY a.opened_at DESC LIMIT 50',
      [(req as unknown as AuthRequest).user.id],
    );
    ok(res, result.rows);
  });
  app.delete("/api/torrents/:id", async (req, res) => {
    const resource = await resourceAccess(req),
      user = (req as unknown as AuthRequest).user;
    await db.query("DELETE FROM library WHERE user_id=$1 AND resource_id=$2", [
      user.id,
      resource.id,
    ]);
    const tickets = await db.query<{ id: string }>(
      "SELECT id FROM media_tickets WHERE user_id=$1 AND resource_id=$2",
      [user.id, resource.id],
    );
    for (const ticket of tickets.rows) await media.release(ticket.id, user.id);
    await db.query(
      "DELETE FROM resource_access WHERE user_id=$1 AND resource_id=$2",
      [user.id, resource.id],
    );
    ok(res, { success: true });
  });
  app.post("/api/abuse", async (req, res) => {
    const body = z
      .object({
        resourceId: hash.optional(),
        reason: z.string().min(10).max(4000),
      })
      .parse(req.body);
    await db.query(
      "INSERT INTO abuse_reports(id,user_id,resource_id,reason) VALUES($1,$2,$3,$4)",
      [
        randomUUID(),
        (req as unknown as AuthRequest).user.id,
        body.resourceId ?? null,
        body.reason,
      ],
    );
    ok(res, { success: true }, 201);
  });
  app.get("/api/admin/storage", admin, async (_req, res) => {
    const s = await storageSnapshot(config);
    ok(res, {
      ...s,
      limits: {
        streams: config.MAX_STREAMS,
        downloads: config.MAX_DOWNLOADS,
        transcodes: config.MAX_TRANSCODES,
        torrents: config.MAX_TORRENTS,
        cacheBytes: config.MAX_CACHE_BYTES,
        minFreeBytes: await reserve(),
      },
      activeStreams: media.capacity.count("stream"),
      activeDownloads: media.capacity.count("download"),
      activeTranscodes: media.capacity.count("transcode"),
      egressBytes: media.egressBytes,
      memoryBytes: process.memoryUsage().rss,
      uptimeSeconds: process.uptime(),
    });
  });
  app.put("/api/admin/storage/reserve", admin, async (req, res) => {
    const { bytes } = z
      .object({ bytes: z.number().int().min(0).max(1e15) })
      .parse(req.body);
    await db.query(
      "INSERT INTO settings(key,value) VALUES('minFreeBytes',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [JSON.stringify(bytes)],
    );
    ok(res, { minFreeBytes: bytes });
  });
  app.get("/api/admin/reports", admin, async (_req, res) =>
    ok(
      res,
      (
        await db.query(
          'SELECT a.id,a.resource_id AS "resourceId",COALESCE(r.name,b.name) AS name,a.reason,a.created_at AS "createdAt",(b.id IS NOT NULL) AS banned FROM abuse_reports a LEFT JOIN resources r ON r.id=a.resource_id LEFT JOIN banned_torrents b ON b.id=a.resource_id ORDER BY a.created_at DESC LIMIT 100',
        )
      ).rows,
    ),
  );
  app.delete("/api/admin/resources/:id", admin, async (req, res) => {
    await purge(hash.parse(req.params.id).toLowerCase());
    ok(res, {
      success: true,
      message: "Metadata and access removed. Engine cache expires separately.",
    });
  });
  // the ban list, as Webtor keeps one: a reported torrent comes off the
  // server for every account and is refused from then on
  const banList = async () =>
    (
      await db.query<BannedTorrent>(
        'SELECT b.id,b.name,b.reason,b.created_at AS "createdAt",u.email AS "bannedBy" FROM banned_torrents b LEFT JOIN users u ON u.id=b.banned_by ORDER BY b.created_at DESC LIMIT 200',
      )
    ).rows;
  app.get("/api/admin/bans", admin, async (_req, res) =>
    ok(res, await banList()),
  );
  app.post("/api/admin/bans", admin, async (req, res) => {
    const body = z
      .object({
        // an infohash, or a magnet link to take it from
        target: z.string().trim().min(1).max(16384),
        reason: z.string().trim().min(3).max(500),
        reportId: z.string().max(64).optional(),
      })
      .parse(req.body);
    const id = hash.safeParse(body.target).success
      ? body.target.toLowerCase()
      : magnetHash(magnet(body.target));
    const known = await db.query<{ name: string }>(
      "SELECT name FROM resources WHERE id=$1",
      [id],
    );
    await db.query(
      "INSERT INTO banned_torrents(id,name,reason,report_id,banned_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING",
      [
        id,
        known.rows[0]?.name ?? null,
        body.reason,
        body.reportId ?? null,
        (req as unknown as AuthRequest).user.id,
      ],
    );
    await purge(id);
    // an outside Webtor engine can't be told to drop it: its cache then
    // expires on its own, and the app refuses the torrent either way
    const cacheRemoved = await engine.remove(id).then(
      () => true,
      () => false,
    );
    ok(res, { bans: await banList(), cacheRemoved });
  });
  app.delete("/api/admin/bans/:id", admin, async (req, res) => {
    await db.query("DELETE FROM banned_torrents WHERE id=$1", [
      hash.parse(req.params.id).toLowerCase(),
    ]);
    ok(res, await banList());
  });
  app.use("/api", (_req, _res) => {
    throw new AppError(404, "NOT_FOUND", "API endpoint not found.");
  });
  app.use(express.static(resolve("dist/client")));
  app.get("/{*path}", (_req, res) =>
    res.sendFile(resolve("dist/client/index.html")),
  );
  app.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof ZodError) {
        res.status(400).json({
          error: {
            code: "VALIDATION",
            message: error.issues
              .map((x) => x.message)
              .slice(0, 2)
              .join(". "),
          },
        });
        return;
      }
      const e =
        error instanceof AppError
          ? error
          : new AppError(
              (error as { status?: number })?.status === 413 ? 413 : 500,
              "INTERNAL",
              (error as { status?: number })?.status === 413
                ? "Upload is too large."
                : "The server could not complete this request.",
            );
      res
        .status(e.status)
        .json({ error: { code: e.code, message: e.message } });
    },
  );
  return { app, media, engine };
}
