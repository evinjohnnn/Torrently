import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimDatabase } from "../server/db.js";

test("one server at a time holds the embedded database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "torrently-lock-"));
  const lock = join(dir, "postgres.lock");
  try {
    // a live process holding it (this test's parent) keeps it
    await writeFile(lock, String(process.ppid));
    assert.throws(() => claimDatabase(lock), /Another Torrently server/);
    // a lock left by a process that is gone is taken over
    await writeFile(lock, "2147483646");
    claimDatabase(lock);
    assert.equal(await readFile(lock, "utf8"), String(process.pid));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
