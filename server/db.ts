import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { mkdir } from "node:fs/promises";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Config } from "./config.js";
export interface DB {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}
export async function database(
  config: Pick<Config, "DATABASE_URL" | "DATA_DIR">,
): Promise<DB> {
  if (config.DATABASE_URL) {
    const pool = new pg.Pool({
      connectionString: config.DATABASE_URL,
      max: 8,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    });
    return {
      query: async <T>(s: string, p?: unknown[]) => ({
        rows: (await pool.query(s, p)).rows as T[],
      }),
      close: () => pool.end(),
    };
  }
  await mkdir(config.DATA_DIR, { recursive: true, mode: 0o700 });
  claimDatabase(`${config.DATA_DIR}/postgres.lock`);
  const db = new PGlite(`${config.DATA_DIR}/postgres`);
  await db.waitReady;
  return {
    query: async <T>(s: string, p?: unknown[]) => db.query<T>(s, p),
    close: () => db.close(),
  };
}
// PGlite is one process's database: a second server writing the same folder
// corrupts its log (it did, twice). The lock names the holder's pid; a lock
// left by a killed process is taken over.
export function claimDatabase(lock: string) {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    const holder = Number(readFileSync(lock, "utf8"));
    if (holder && holder !== process.pid && alive(holder))
      throw new Error(
        `Another Torrently server (pid ${holder}) has this database open. Stop it first; PGlite can't be shared between processes.`,
      );
    writeFileSync(lock, String(process.pid));
  }
  process.once("exit", () => {
    try {
      if (readFileSync(lock, "utf8") === String(process.pid)) unlinkSync(lock);
    } catch {
      // already gone
    }
  });
}
export async function migrate(db: DB) {
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz DEFAULT now())",
  );
  const applied = new Set(
    (
      await db.query<{ version: number }>(
        "SELECT version FROM schema_migrations",
      )
    ).rows.map((row) => row.version),
  );
  // Each statement is idempotent so an interrupted migration is safe to retry.
  for (const [version, statements] of migrations)
    if (!applied.has(version))
      for (const statement of statements) await db.query(statement);
}
const migrations: [number, string[]][] = [
  [
    1,
    [
      `CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY,email text UNIQUE NOT NULL,password_hash text NOT NULL,admin boolean NOT NULL DEFAULT false,created_at timestamptz DEFAULT now())`,
      `CREATE TABLE IF NOT EXISTS sessions (id text PRIMARY KEY,user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,csrf text NOT NULL,expires_at timestamptz NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS resources (id text PRIMARY KEY,name text NOT NULL,metadata jsonb NOT NULL,updated_at timestamptz DEFAULT now())`,
      `CREATE TABLE IF NOT EXISTS resource_access (user_id text REFERENCES users(id) ON DELETE CASCADE,resource_id text REFERENCES resources(id) ON DELETE CASCADE,opened_at timestamptz DEFAULT now(),PRIMARY KEY(user_id,resource_id))`,
      `CREATE TABLE IF NOT EXISTS library (id text PRIMARY KEY,user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,resource_id text NOT NULL REFERENCES resources(id) ON DELETE CASCADE,name text NOT NULL,favorite boolean NOT NULL DEFAULT false,progress jsonb,updated_at timestamptz DEFAULT now(),UNIQUE(user_id,resource_id))`,
      `CREATE TABLE IF NOT EXISTS media_tickets (id text PRIMARY KEY,user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,resource_id text NOT NULL REFERENCES resources(id) ON DELETE CASCADE,url text NOT NULL,type text NOT NULL,expires_at timestamptz NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS abuse_reports (id text PRIMARY KEY,user_id text NOT NULL REFERENCES users(id),resource_id text,reason text NOT NULL,created_at timestamptz DEFAULT now())`,
      `CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at)`,
      `CREATE INDEX IF NOT EXISTS tickets_expiry ON media_tickets(expires_at)`,
      `INSERT INTO schema_migrations(version) VALUES (1) ON CONFLICT DO NOTHING`,
    ],
  ],
  [
    2,
    [
      // Stremio addons and Torznab feeds the admin manages from Settings
      `CREATE TABLE IF NOT EXISTS stream_sources (id text PRIMARY KEY,kind text NOT NULL CHECK (kind IN ('addon','torznab')),url text NOT NULL,name text NOT NULL,api_key text NOT NULL DEFAULT '',enabled boolean NOT NULL DEFAULT true,position integer NOT NULL DEFAULT 0,created_at timestamptz DEFAULT now())`,
      `INSERT INTO schema_migrations(version) VALUES (2) ON CONFLICT DO NOTHING`,
    ],
  ],
  [
    3,
    [
      // server limits the admin overrides from Settings; .env holds the defaults
      `CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY,value jsonb NOT NULL)`,
      `INSERT INTO schema_migrations(version) VALUES (3) ON CONFLICT DO NOTHING`,
    ],
  ],
  [
    4,
    [
      // Stremio addons belong to each user, not the server: the user picks
      // them and their browser asks them for streams
      `CREATE TABLE IF NOT EXISTS user_addons (id text PRIMARY KEY,user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,url text NOT NULL,name text NOT NULL,enabled boolean NOT NULL DEFAULT true,position integer NOT NULL DEFAULT 0,created_at timestamptz DEFAULT now(),UNIQUE (user_id,url))`,
      // the admin's server-wide addons become the admins' own
      `INSERT INTO user_addons(id,user_id,url,name,enabled,position) SELECT md5(u.id||s.id),u.id,s.url,s.name,s.enabled,s.position FROM stream_sources s CROSS JOIN users u WHERE s.kind='addon' AND u.admin ON CONFLICT DO NOTHING`,
      `DELETE FROM stream_sources WHERE kind='addon'`,
      `INSERT INTO schema_migrations(version) VALUES (4) ON CONFLICT DO NOTHING`,
    ],
  ],
  [
    5,
    [
      // torrents an admin removed after a report: refused for every account
      `CREATE TABLE IF NOT EXISTS banned_torrents (id text PRIMARY KEY,name text,reason text NOT NULL,report_id text,banned_by text REFERENCES users(id) ON DELETE SET NULL,created_at timestamptz DEFAULT now())`,
      `INSERT INTO schema_migrations(version) VALUES (5) ON CONFLICT DO NOTHING`,
    ],
  ],
];
