import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import type { DB } from "./db.js";
import type { Config } from "./config.js";
import type { AuthRequest } from "./auth.js";
import { AppError } from "./errors.js";
import type { Webtor } from "./upstream.js";
export class Capacity {
  private leases = new Map<string, { kind: string; until: number }>();
  constructor(private limits: Record<string, number>) {}
  private prune() {
    for (const [key, lease] of this.leases)
      if (lease.until < Date.now()) this.leases.delete(key);
  }
  count(kind: string) {
    this.prune();
    return [...this.leases.values()].filter((l) => l.kind === kind).length;
  }
  acquire(key: string, kind: string, ttl = 120000) {
    this.prune();
    if (!this.leases.has(key) && this.count(kind) >= (this.limits[kind] ?? 1))
      throw new AppError(
        503,
        "CAPACITY",
        "The server is at capacity. Try again shortly.",
      );
    this.leases.set(key, { kind, until: Date.now() + ttl });
  }
  release(key: string) {
    this.leases.delete(key);
  }
  has(key: string) {
    this.prune();
    return this.leases.has(key);
  }
}

/** One stream or download in flight, as its owner sees it. */
interface Activity {
  userId: string;
  kind: "stream" | "download";
  name: string;
  torrent: string;
  /** bytes before this request's range, so a resumed download shows its true progress */
  offset: number;
  sent: number;
  total: number | null;
  startedAt: number;
  lastAt: number;
  rate: number;
  windowStart: number;
  windowBytes: number;
  /** the browser's name for a download, so it can ask how it went */
  tag?: string;
}
export interface ActivityItem {
  id: string;
  kind: "stream" | "download";
  name: string;
  torrent: string;
  done: number;
  total: number | null;
  rate: number;
  startedAt: string;
}
/** A tagged download: still sending, or how it ended. */
export type DownloadState =
  | { state: "sending"; done: number; total: number | null; rate: number }
  | { state: "done" | "stopped"; at: string };
// how long a finished download is remembered for its browser to ask about
const ENDED_FOR = 24 * 3600 * 1000;
/** The file a ticket points at, from its engine path; the torrent's name otherwise. */
function fileLabel(url: string, fallback: string) {
  try {
    const parts = new URL(url, "http://engine").pathname
      .split("/")
      // the engine marks derived streams with a suffix: "film.mkv~vod"
      .map((part) => decodeURIComponent(part).replace(/~[^/]*$/, ""));
    const file = [...parts]
      .reverse()
      .find((p) => /\.[a-z0-9]{2,5}$/i.test(p) && !/\.(m3u8|ts|vtt)$/i.test(p));
    return file ?? fallback;
  } catch {
    return fallback;
  }
}
export class Media {
  private key: Buffer;
  readonly capacity: Capacity;
  private bytes = 0;
  private controllers = new Map<string, Set<AbortController>>();
  private activity = new Map<string, Activity>();
  // ponytail: in memory, so a restart forgets how downloads ended; the list
  // then just says it was asked for. A table if that ever matters
  private ended = new Map<
    string,
    { outcome: "done" | "stopped"; at: number }
  >();
  constructor(
    private db: DB,
    private engine: Webtor,
    private config: Config,
  ) {
    this.key = createHash("sha256").update(config.SESSION_SECRET).digest();
    this.capacity = new Capacity({
      stream: config.MAX_STREAMS,
      download: config.MAX_DOWNLOADS,
      transcode: config.MAX_TRANSCODES,
      metadata: 2,
    });
  }
  get egressBytes() {
    return this.bytes;
  }
  activeFor(userId: string): ActivityItem[] {
    const now = Date.now();
    const items: ActivityItem[] = [];
    for (const [key, a] of this.activity) {
      if (!this.capacity.has(key)) {
        this.activity.delete(key);
        continue;
      }
      if (a.userId !== userId) continue;
      items.push({
        id: createHash("sha256").update(key).digest("hex").slice(0, 16),
        kind: a.kind,
        name: a.name,
        torrent: a.torrent,
        done: a.offset + a.sent,
        total: a.total,
        // a transfer that has gone quiet is not moving, whatever its last rate
        rate: now - a.lastAt > 3000 ? 0 : Math.round(a.rate),
        startedAt: new Date(a.startedAt).toISOString(),
      });
    }
    return items.sort((x, y) => x.startedAt.localeCompare(y.startedAt));
  }
  /** The user's tagged downloads: live progress, or how each ended. */
  downloadsFor(userId: string, tags: string[]) {
    const now = Date.now();
    const result: Record<string, DownloadState> = {};
    for (const tag of tags) {
      const ended = this.ended.get(`${userId}:${tag}`);
      if (ended)
        result[tag] = {
          state: ended.outcome,
          at: new Date(ended.at).toISOString(),
        };
    }
    // one still sending outranks how an earlier try of it ended
    for (const [key, a] of this.activity)
      if (
        a.userId === userId &&
        a.tag &&
        tags.includes(a.tag) &&
        this.capacity.has(key)
      )
        result[a.tag] = {
          state: "sending",
          done: a.offset + a.sent,
          total: a.total,
          rate: now - a.lastAt > 3000 ? 0 : Math.round(a.rate),
        };
    return result;
  }
  private seal(url: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    return Buffer.concat([
      iv,
      cipher.update(url),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
  }
  private open(value: string) {
    try {
      const b = Buffer.from(value, "base64url");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        b.subarray(0, 12),
      );
      decipher.setAuthTag(b.subarray(-16));
      return Buffer.concat([
        decipher.update(b.subarray(12, -16)),
        decipher.final(),
      ]).toString();
    } catch {
      throw new AppError(
        403,
        "INVALID_MEDIA",
        "Media access is invalid. Open the file again.",
      );
    }
  }
  async ticket(
    userId: string,
    resourceId: string,
    url: string,
    type = "stream",
  ) {
    this.engine.mediaURL(url);
    const id = randomUUID();
    await this.db.query(
      "INSERT INTO media_tickets(id,user_id,resource_id,url,type,expires_at) VALUES($1,$2,$3,$4,$5,$6)",
      [id, userId, resourceId, url, type, new Date(Date.now() + 6 * 3600000)],
    );
    return `/api/media/${id}`;
  }
  async release(ticketId: string, userId: string) {
    const row = await this.db.query<{ url: string; type: string }>(
      "DELETE FROM media_tickets WHERE id=$1 AND user_id=$2 RETURNING url,type",
      [ticketId, userId],
    );
    if (!row.rows.length) return;
    for (const controller of this.controllers.get(ticketId) ?? [])
      controller.abort();
    this.capacity.release(ticketId);
    this.capacity.release(`transcode:${ticketId}`);
    if (row.rows[0].type === "transcode") {
      const url = this.engine.mediaURL(row.rows[0].url);
      url.pathname = url.pathname.replace(/\/index\.m3u8$/, "");
      try {
        const response = await fetch(url, {
          method: "DELETE",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
      } catch {
        /* The engine also expires abandoned sessions. */
      }
    }
  }
  async forward(req: Request, res: Response, ticketId: string, asset?: string) {
    const { user } = req as AuthRequest;
    const record = await this.db.query<{
      url: string;
      type: string;
      resource_id: string;
      resource_name: string;
    }>(
      `SELECT t.url,t.type,t.resource_id,r.name AS resource_name FROM media_tickets t JOIN resource_access a ON a.resource_id=t.resource_id AND a.user_id=t.user_id JOIN resources r ON r.id=t.resource_id WHERE t.id=$1 AND t.user_id=$2 AND t.expires_at>now()`,
      [ticketId, user.id],
    );
    const ticket = record.rows[0];
    if (!ticket)
      throw new AppError(
        404,
        "MEDIA_EXPIRED",
        "This media link expired. Open the file again.",
      );
    const url = this.engine.mediaURL(asset ? this.open(asset) : ticket.url);
    if (!url.pathname.startsWith(`/torrent-http-proxy/${ticket.resource_id}/`))
      throw new AppError(
        403,
        "INVALID_MEDIA",
        "Media access is outside the resource.",
      );
    const kind = ticket.type === "download" ? "download" : "stream",
      lease = kind === "download" ? randomUUID() : ticketId;
    // the browser tags a download (?dl=) so it can later ask how it went
    const tag =
      kind === "download" &&
      req.method === "GET" &&
      typeof req.query.dl === "string" &&
      /^[A-Za-z0-9-]{8,64}$/.test(req.query.dl)
        ? req.query.dl
        : undefined;
    let sentAll = false;
    if (ticket.type !== "subtitle") this.capacity.acquire(lease, kind);
    if (ticket.type === "transcode")
      this.capacity.acquire(`transcode:${ticketId}`, "transcode");
    let act: Activity | undefined;
    if (ticket.type !== "subtitle") {
      act = this.activity.get(lease);
      if (!act) {
        const now = Date.now();
        act = {
          userId: user.id,
          kind,
          name: fileLabel(ticket.url, ticket.resource_name),
          torrent: ticket.resource_name,
          offset: 0,
          sent: 0,
          total: null,
          startedAt: now,
          lastAt: now,
          rate: 0,
          windowStart: now,
          windowBytes: 0,
          tag,
        };
        this.activity.set(lease, act);
      }
    }
    const controller = new AbortController();
    const active = this.controllers.get(ticketId) ?? new Set<AbortController>();
    active.add(controller);
    this.controllers.set(ticketId, active);
    let idle: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => controller.abort(), 120000);
    deadline.unref();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);
    try {
      const headers: Record<string, string> = {};
      for (const h of [
        "range",
        "if-range",
        "if-none-match",
        "if-modified-since",
      ]) {
        const v = req.get(h);
        if (v) headers[h] = v;
      }
      const upstream = await fetch(url, {
        method: req.method === "HEAD" ? "HEAD" : "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      if (
        upstream.status >= 300 &&
        upstream.status < 400 &&
        upstream.status !== 304
      ) {
        await upstream.body?.cancel();
        throw new AppError(
          502,
          "ENGINE_REDIRECT",
          "Unexpected media redirect refused.",
        );
      }
      if (!upstream.ok && ![304, 416].includes(upstream.status)) {
        await upstream.body?.cancel();
        throw new AppError(
          502,
          "MEDIA_UNAVAILABLE",
          "Media is not ready. Check peers or retry playback.",
        );
      }
      if (act) {
        const range = /bytes (\d+)-\d+\/(\d+)/.exec(
          upstream.headers.get("content-range") ?? "",
        );
        const length = Number(upstream.headers.get("content-length"));
        if (range) {
          if (act.kind === "download") act.offset = Number(range[1]);
          act.total = Number(range[2]);
        } else if (upstream.status === 200 && length > 0) act.total = length;
      }
      clearTimeout(deadline);
      idle = setTimeout(() => controller.abort(), 120000);
      idle.unref();
      const resetIdle = () => {
        idle?.refresh();
        if (ticket.type !== "subtitle") this.capacity.acquire(lease, kind);
        if (ticket.type === "transcode")
          this.capacity.acquire(`transcode:${ticketId}`, "transcode");
      };
      const contentType =
        upstream.headers.get("content-type") ?? "application/octet-stream";
      const playlist =
        /\.m3u8(?:$|\?)/.test(url.href) || /mpegurl/i.test(contentType);
      res.status(upstream.status);
      res.set("Cache-Control", "private, no-store");
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Content-Security-Policy", "sandbox; default-src 'none'");
      res.set(
        "Content-Type",
        playlist ? "application/vnd.apple.mpegurl" : contentType,
      );
      if (!playlist) {
        const length = upstream.headers.get("content-length");
        if (length) res.set("Content-Length", length);
      }
      for (const h of [
        "accept-ranges",
        "content-range",
        "last-modified",
        "etag",
      ]) {
        const v = upstream.headers.get(h);
        if (v) res.set(h, v);
      }
      if (req.method === "HEAD" || [304, 416].includes(upstream.status)) {
        await upstream.body?.cancel();
        res.end();
        clearTimeout(idle);
        return;
      }
      if (playlist) {
        const reader = upstream.body?.getReader();
        if (!reader)
          throw new AppError(502, "INVALID_MANIFEST", "Empty playlist.");
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          resetIdle();
          bytes += value.length;
          if (bytes > 2_000_000) {
            await reader.cancel();
            throw new AppError(
              502,
              "INVALID_MANIFEST",
              "Playlist exceeds safe size.",
            );
          }
          chunks.push(value);
        }
        const text = Buffer.concat(chunks).toString();
        if (!text.startsWith("#EXTM3U"))
          throw new AppError(
            502,
            "INVALID_MANIFEST",
            "The engine returned an invalid playlist.",
          );
        const rewrite = (reference: string) => {
          const child = this.engine.mediaURL(reference, url.href);
          // nginx-vod emits relative segment URIs without the parent's signed query.
          for (const [key, value] of url.searchParams)
            if (!child.searchParams.has(key))
              child.searchParams.append(key, value);
          if (
            !child.pathname.startsWith(
              `/torrent-http-proxy/${ticket.resource_id}/`,
            )
          )
            throw new AppError(
              502,
              "UNSAFE_MANIFEST",
              "Playlist references a different resource.",
            );
          return `/api/media/${ticketId}/${this.seal(child.href)}`;
        };
        const rewritten = text
          .split(/\r?\n/)
          .map((line) =>
            line.startsWith("#")
              ? line.replace(
                  /URI="([^"]+)"/g,
                  (_m, uri: string) => `URI="${rewrite(uri)}"`,
                )
              : line.trim()
                ? rewrite(line.trim())
                : line,
          )
          .join("\n");
        res.type("application/vnd.apple.mpegurl").send(rewritten);
        clearTimeout(idle);
      } else {
        res.set("Content-Type", contentType);
        const length = upstream.headers.get("content-length");
        if (length) res.set("Content-Length", length);
        if (!upstream.body) {
          res.end();
          clearTimeout(idle);
          return;
        }
        const meter = new Transform({
          transform: (chunk, _encoding, callback) => {
            try {
              resetIdle();
              this.bytes += chunk.length;
              if (act) {
                const now = Date.now();
                act.sent += chunk.length;
                act.windowBytes += chunk.length;
                act.lastAt = now;
                if (now - act.windowStart >= 1000) {
                  const rate =
                    (act.windowBytes * 1000) / (now - act.windowStart);
                  act.rate = act.rate ? act.rate * 0.6 + rate * 0.4 : rate;
                  act.windowStart = now;
                  act.windowBytes = 0;
                }
              }
              callback(null, chunk);
            } catch (error) {
              callback(error as Error);
            }
          },
        });
        try {
          await pipeline(Readable.fromWeb(upstream.body as never), meter, res);
          sentAll = true;
        } finally {
          clearTimeout(idle);
        }
      }
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof AppError) throw e;
      throw new AppError(
        controller.signal.aborted ? 504 : 502,
        "MEDIA_UNAVAILABLE",
        "The media connection was interrupted. Retry playback.",
      );
    } finally {
      clearTimeout(deadline);
      clearTimeout(idle);
      active.delete(controller);
      if (!active.size) this.controllers.delete(ticketId);
      res.off("close", onClose);
      if (kind === "download") {
        this.capacity.release(lease);
        this.activity.delete(lease);
        if (act?.tag) {
          // done only when every byte of the file went out, not just this
          // response's: a range that stops short is not the whole file
          const whole =
            sentAll &&
            (act.total === null || act.offset + act.sent >= act.total);
          const now = Date.now();
          this.ended.set(`${act.userId}:${act.tag}`, {
            outcome: whole ? "done" : "stopped",
            at: now,
          });
          for (const [key, value] of this.ended)
            if (now - value.at > ENDED_FOR) this.ended.delete(key);
        }
      }
    }
  }
}
