// Team rooms: 30-day cleanup and seen marks. Runs the real server on a throwaway SQLite database, or on Postgres when
// TEST_DATABASE_URL is set (a throwaway database: every table in it is emptied).
import { spawn } from "child_process";
import { createHash } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { createServer } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "cc-rooms-"));
const PG = process.env.TEST_DATABASE_URL || "";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const tok = { r: "tok-r", ann: "tok-v", ben: "tok-s", old: "tok-o" };
const KEYS = JSON.stringify({ "r-mac": sha(tok.r), "ann-pc": sha(tok.ann), "ben-mac": sha(tok.ben), "old-pc": sha(tok.old) });
const SCOPES = JSON.stringify({
  "ann-pc": { channels: ["team-syb", "team-*"], instance_prefix: "ann" },
  "ben-mac": { channels: ["team-syb", "team-*", "team-named"], instance_prefix: "ben" },
  "old-pc": { channels: ["team-syb"], instance_prefix: "old" },
});
const port = await new Promise((r) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const BASE = `http://127.0.0.1:${port}`;

let passed = 0, failed = 0;
const ok = (c, label, extra = "") => { c ? passed++ : failed++; console.log(`  ${c ? "PASS" : "FAIL"}: ${label}${c ? "" : ` ${extra}`}`); };
const call = async (who, method, path, body) => {
  const res = await fetch(`${BASE}/api${path}`, { method, headers: { Authorization: `Bearer ${tok[who]}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const post = (who, sender, channel) => call(who, "POST", "/messages", { channel, sender, content: "x" });

let proc, log;
const start = async () => {
  log = "";
  proc = spawn("node", ["server.mjs"], { cwd: HERE, env: { PATH: process.env.PATH, HOME, PORT: String(port), CROSS_CLAUDE_KEYS: KEYS, CROSS_CLAUDE_SCOPES: SCOPES, ...(PG ? { DATABASE_URL: PG } : {}) } });
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => { log += d; });
  for (let i = 0; i < 100; i++) {
    if (/listening on port/.test(log)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start: ${log}`);
};
const stop = () => new Promise((r) => { proc.once("exit", r); proc.kill("SIGKILL"); });
// Direct database access, to make rooms look old.
const sql = async (text) => {
  if (PG) {
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: PG });
    await c.connect();
    try { return (await c.query(text)).rows; } finally { await c.end(); }
  }
  const D = (await import("better-sqlite3")).default;
  const db = new D(join(HOME, ".cross-claude-mcp", "messages.db"));
  try { return /^select/i.test(text) ? db.prepare(text).all() : (db.exec(text), []); } finally { db.close(); }
};
const daysAgo = (n) => (PG ? `NOW() - INTERVAL '${n} days'` : `datetime('now', '-${n} days')`);

try {
  if (PG) await sql("DROP TABLE IF EXISTS messages, seen_marks, read_cursors, channels, instances, shared_data, invite_codes CASCADE");
  await start();

  console.log("Rooms on demand");
  const m1 = await post("ann", "ann-pc", "team-bagby-launch");
  ok(m1.status === 200, "a teammate starts a room by posting in it", JSON.stringify(m1));
  ok((await call("ben", "GET", "/messages/team-bagby-launch")).body.messages?.length === 1, "a colleague reads it");
  ok((await call("old", "GET", "/messages/team-bagby-launch")).status === 403, "a key without team-* is refused");
  ok((await post("ann", "ann-pc", "general")).status === 403, "a teammate still can't post outside team rooms");

  console.log("Seen marks");
  const id = m1.body.id;
  ok((await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ben-mac", last_id: id })).status === 200, "a session records what it showed");
  const row = async (who = "ann") => (await call(who, "GET", "/seen/team-bagby-launch")).body.seen?.find((s) => s.instance_id === "ben-mac");
  ok(Number((await row())?.last_seen_id) === id, "the sender sees it", JSON.stringify(await row()));
  ok((await row())?.status === "offline", "an instance that never registered counts as offline");
  await call("ben", "POST", "/register", { instance_id: "ben-mac" });
  ok((await row())?.status === "online", "a registered one counts as online");
  await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ben-mac", last_id: 0 });
  ok(Number((await row())?.last_seen_id) === id, "the mark never goes down");
  await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ben-mac", last_id: id + 1000 });
  ok(Number((await row())?.last_seen_id) === id, "a message that doesn't exist yet can't be marked seen");
  ok((await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ann-pc", last_id: id })).status === 403, "nobody can mark for a colleague");
  ok((await call("old", "POST", "/seen/team-bagby-launch", { instance_id: "old-pc", last_id: id })).status === 403, "no marks outside a key's rooms");
  ok((await call("old", "GET", "/seen/team-bagby-launch")).status === 403, "no reading marks outside a key's rooms");
  ok((await call("ann", "GET", "/seen/general")).status === 403, "no reading marks of other channels");
  for (const bad of [-1, 1.5, "7", 1e12, undefined]) ok((await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ben-mac", last_id: bad })).status === 400, `last_id ${bad} is refused`);
  ok((await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ann-pc", left: true })).status === 403, "nobody can remove a colleague");
  await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ben-mac", left: true });
  ok((await row()) === undefined, "leaving a room removes the mark");

  console.log("Cleanup after 30 days without a message");
  for (const c of ["team-idle", "team-almost", "team-used", "team-named", "team-syb"]) await post("ben", "ben-mac", c);
  for (const c of ["dm-old", "general"]) await post("r", "r-mac", c);
  await call("ben", "POST", "/seen/team-idle", { instance_id: "ben-mac", last_id: 9999 });
  const reply = await call("r", "POST", "/messages", { channel: "general", sender: "r-mac", content: "x", in_reply_to: (await call("r", "GET", "/messages/team-idle")).body.messages[0].id });
  ok(reply.status === 200, "a reply from another channel points into the idle room");
  const top = reply.body.id;
  await sql(`UPDATE channels SET last_active_at = ${daysAgo(31)} WHERE name <> 'team-almost'`);
  await sql(`UPDATE channels SET last_active_at = ${daysAgo(29)} WHERE name = 'team-almost'`);
  await post("ann", "ann-pc", "team-used");
  await stop();
  await start(); // cleanup runs at start, then hourly
  const left = (await sql("SELECT name FROM channels")).map((r) => r.name);
  ok(!left.includes("team-idle"), "the idle room is gone", left.join());
  ok(!left.includes("team-bagby-launch"), "so is the other idle one");
  for (const c of ["team-almost", "team-used", "team-named", "team-syb", "dm-old", "general"]) ok(left.includes(c), `#${c} stays`);
  const gone = await sql("SELECT channel FROM messages WHERE channel = 'team-idle' UNION ALL SELECT channel FROM seen_marks WHERE channel = 'team-idle'");
  ok(gone.length === 0, "its messages and marks are gone too");
  ok((await call("r", "GET", "/messages/general")).body.messages.some((m) => m.id === top), "the reply elsewhere is kept");
  ok(/\[CLEANUP\] Removed room team-idle/.test(log) && !/\[CLEANUP\] Error/.test(log), "the server logs the deletion and no error", log.slice(-300));
  const again = await post("ann", "ann-pc", "team-idle");
  ok(again.status === 200 && again.body.id > top, "the name can be used again, and message numbers keep going up", JSON.stringify(again));

  console.log("Upgrade of an existing database");
  await stop();
  await sql("UPDATE channels SET last_active_at = NULL");
  await start();
  const nulls = await sql("SELECT name FROM channels WHERE last_active_at IS NULL");
  const kept = (await sql("SELECT name FROM channels")).map((r) => r.name);
  ok(nulls.length === 0 && kept.includes("team-idle") && kept.includes("team-used"), "existing rooms start a fresh 30 days instead of being deleted", kept.join());
} finally {
  if (proc && proc.exitCode === null && proc.signalCode === null) await stop();
  rmSync(HOME, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed (${PG ? "Postgres" : "SQLite"})`);
process.exit(failed || passed < 35 ? 1 : 0);
