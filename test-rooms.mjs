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
const start = async (extra = {}) => {
  log = "";
  proc = spawn("node", ["server.mjs"], { cwd: HERE, env: { PATH: process.env.PATH, ...(process.env.NODE_OPTIONS && { NODE_OPTIONS: process.env.NODE_OPTIONS }), HOME, PORT: String(port), CROSS_CLAUDE_KEYS: KEYS, CROSS_CLAUDE_SCOPES: SCOPES, ...(PG ? { DATABASE_URL: PG } : {}), ...extra } });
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
  if (PG) await sql("DROP TABLE IF EXISTS messages, seen_marks, read_cursors, channels, instances, shared_data, invite_codes, room_audit CASCADE");
  await start();

  console.log("Rooms on demand");
  const m1 = await post("ann", "ann-pc", "team-bagby-launch");
  ok(m1.status === 200, "a teammate starts a room by posting in it", JSON.stringify(m1));
  ok((await call("ben", "GET", "/messages/team-bagby-launch")).body.messages?.length === 1, "a colleague reads it");
  ok((await call("old", "GET", "/messages/team-bagby-launch")).status === 403, "a key without team-* is refused");
  ok((await post("ann", "ann-pc", "general")).status === 403, "a teammate still can't post outside team rooms");

  const room = (who, method, name) => call(who, method, `/rooms/${name}`);
  ok((await room("ann", "GET", "team-new")).status === 404, "a room that doesn't exist is not invented by looking");
  const opened = await room("ann", "POST", "team-new");
  ok(opened.body.created === true && !!opened.body.room_id, "opening makes it", JSON.stringify(opened));
  const again1 = await room("ben", "POST", "team-new");
  ok(again1.body.created === false && again1.body.room_id === opened.body.room_id, "a colleague opening the same name gets the same room");
  for (const n of ["general", "dm-ann-pc", "team-"]) ok([400, 403].includes((await room("ann", "POST", n)).status), `"${n}" can't be opened as a room`);
  ok((await room("old", "POST", "team-new")).status === 403 && (await room("old", "GET", "team-new")).status === 403, "no rooms for a key without team-*");
  for (const n of ["team-n3", "team-n4"]) await room("ann", "POST", n);
  ok((await post("ann", "ann-pc", "team-n5")).status === 200, "the fifth new room of the day still works");
  const sixth = await room("ann", "POST", "team-n6");
  ok(sixth.status === 429 && sixth.body.error === "room_limit" && (await post("ann", "ann-pc", "team-n6")).status === 429, "the sixth is refused, by opening or by posting", JSON.stringify(sixth));
  ok((await post("ann", "ann-pc", "team-n5")).status === 200 && (await room("ann", "POST", "team-new")).status === 200, "existing rooms still work after that");
  ok((await call("ann", "GET", "/roster")).status === 404, "no team list set: says so");
  ok((await fetch(`${BASE}/api/roster`)).status === 401, "the team list needs a key");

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
  const marks = [];
  for (let i = 0; i < 301; i++) marks.push((await call("old", "POST", "/seen/team-syb", { instance_id: "old-pc", last_id: 0 })).status);
  ok(marks.slice(0, 300).every((s) => s === 200) && marks[300] === 429, "a key that writes marks without end is stopped after 300", marks.lastIndexOf(200));
  await call("ben", "POST", "/seen/team-bagby-launch", { instance_id: "ben-mac", left: true });
  ok((await row()) === undefined, "leaving a room removes the mark");

  console.log("Cleanup after 30 days without a message");
  await sql(`UPDATE channels SET created_by = 'someone', created_at = ${daysAgo(60)}`); // yesterday's rooms, for the daily limit
  for (const c of ["team-idle", "team-almost", "team-used", "team-named", "team-syb"]) await post("ben", "ben-mac", c);
  await room("r", "POST", "team-held");
  for (const c of ["dm-old", "general"]) await post("r", "r-mac", c);
  await call("ben", "POST", "/seen/team-idle", { instance_id: "ben-mac", last_id: 9999 });
  const idle = (await call("r", "GET", "/messages/team-idle")).body.messages[0].id;
  const oldId = (await room("ben", "GET", "team-idle")).body.room_id;
  const reply = await call("r", "POST", "/messages", { channel: "general", sender: "r-mac", content: "x", in_reply_to: idle });
  ok(reply.status === 200, "a reply from another channel points into the idle room");
  await sql("DELETE FROM channels WHERE name IN ('team-new', 'team-n3', 'team-n4')");
  await sql(`UPDATE channels SET last_active_at = ${daysAgo(31)} WHERE name <> 'team-almost'`);
  await sql(`UPDATE channels SET last_active_at = ${daysAgo(29)} WHERE name = 'team-almost'`);
  await post("ann", "ann-pc", "team-used");
  // The idle room holds the newest message of all, so reusing its number would show.
  const top = (await post("ben", "ben-mac", "team-idle")).body.id;
  await sql(`UPDATE channels SET last_active_at = ${daysAgo(31)} WHERE name = 'team-idle'`);
  const HOLD = { CROSS_CLAUDE_HOLD_ROOMS: "team-other, team-held" };
  const roomNames = async () => (await sql("SELECT name FROM channels")).map((x) => x.name);
  const before = (await roomNames()).sort().join();
  await stop();
  await start(HOLD);
  ok((await roomNames()).sort().join() === before && /\[ROOMS\] list only: 3 idle room\(s\): team-bagby-launch, team-idle, team-n5/.test(log), "unless it is switched on, it only lists", log.slice(-400));

  const { createServer: http } = await import("http");
  const pings = [];
  const pinger = http((q, a) => { pings.push(q.url); a.end(); });
  await new Promise((r) => pinger.listen(0, "127.0.0.1", r));
  const ON = { ...HOLD, ROOM_CLEANUP: "delete", ROOM_CLEANUP_PING_URL: `http://127.0.0.1:${pinger.address().port}/p` };
  await stop();
  await start(ON);
  const left = await roomNames();
  ok(left.includes("team-syb"), "#team-syb stays, idle or not");
  ok(!["team-idle", "team-bagby-launch", "team-n5"].some((c) => left.includes(c)), "the idle rooms are gone", left.join());
  for (const c of ["team-almost", "team-used", "team-named", "team-held", "dm-old", "general"]) ok(left.includes(c), `#${c} stays`);
  const gone = await sql("SELECT channel FROM messages WHERE channel = 'team-idle' UNION ALL SELECT channel FROM seen_marks WHERE channel = 'team-idle'");
  ok(gone.length === 0, "its messages and marks are gone too");
  ok((await call("r", "GET", "/messages/general")).body.messages.some((m) => m.id === reply.body.id), "the reply elsewhere is kept");
  ok(/\[ROOMS\] deleted team-idle/.test(log) && /run finished: 3 deleted/.test(log) && !/ALARM/.test(log), "the server logs each deletion", log.slice(-300));
  ok(pings.join() === "/p", "and reports a good run", pings.join());
  const a = (await sql("SELECT * FROM room_audit WHERE room = 'team-idle'"))[0];
  ok(a?.room_id === oldId && a.created_by === "ben-mac" && Number(a.message_count) === 2 && Number(a.first_message_id) === idle && Number(a.last_message_id) === top && !!a.last_message_at && !!a.created_at && !!a.deleted_at, "the audit row has everything but the text", JSON.stringify(a));
  const re = await post("ann", "ann-pc", "team-idle");
  ok(re.status === 200 && re.body.id > top, "message numbers are never used again, even when the newest message was deleted", `${JSON.stringify(re)} top ${top}`);
  const newId = (await room("ann", "GET", "team-idle")).body.room_id;
  ok(!!newId && newId !== oldId, "a new room with the old name has a new id");
  await sql(`INSERT INTO room_audit (room_id, room, message_count, deleted_at) VALUES ('old1', 'team-x', 0, ${daysAgo(366)}), ('old2', 'team-x', 0, ${daysAgo(364)})`);

  for (let i = 0; i < 6; i++) await sql(`INSERT INTO channels (name, room_id, last_active_at) VALUES ('team-many${i}', 'm${i}', ${daysAgo(40)})`);
  pings.length = 0;
  await stop();
  await start(ON);
  ok((await roomNames()).filter((n) => n.startsWith("team-many")).length === 6 && /\[ROOMS\] ALARM 6 idle rooms/.test(log) && pings.join() === "/p/fail", "more than five at once: deletes none and raises the alarm", `${pings.join()} ${log.slice(-300)}`);
  ok((await sql("SELECT room_id FROM room_audit WHERE room = 'team-x'")).map((x) => x.room_id).join() === "old2", "audit rows are kept for a year, then removed");
  pinger.close();

  console.log("Upgrade of an existing database");
  await stop();
  await sql("UPDATE channels SET last_active_at = NULL, room_id = NULL");
  await start({ ROOM_CLEANUP: "delete" });
  const nulls = await sql("SELECT name FROM channels WHERE last_active_at IS NULL OR room_id IS NULL");
  const kept = (await sql("SELECT name FROM channels")).map((r) => r.name);
  ok(nulls.length === 0 && kept.includes("team-idle") && kept.includes("team-used"), "existing rooms start a fresh 30 days instead of being deleted", kept.join());

  console.log("Kept even so");
  await stop();
  await sql("DELETE FROM channels WHERE name LIKE 'team-many%'");
  await sql(`UPDATE channels SET last_active_at = ${daysAgo(31)} WHERE name = 'team-syb'`);
  await start({ ROOM_CLEANUP: "delete", CROSS_CLAUDE_SCOPES: JSON.stringify({ "ann-pc": { channels: ["team-*"], instance_prefix: "ann" } }) });
  ok((await sql("SELECT name FROM channels")).some((r) => r.name === "team-syb"), "#team-syb stays even if no key names it");
  await stop();
  Object.assign(process.env, { HOME, DATABASE_URL: PG });
  const db = await (await import("./db.mjs")).createDB();
  const age = () => sql(`UPDATE channels SET last_active_at = ${daysAgo(31)} WHERE name = 'team-used'`);
  await age();
  ok((await db.idleChannels(30)).includes("team-used"), "(a room is on the list to go)");
  await db.sendMessage("team-used", "ann-pc", "just in time", "message", null);
  ok(!(await db.deleteIdleChannel("team-used", 30)) && (await sql("SELECT name FROM channels")).some((r) => r.name === "team-used"), "a message that arrives before its turn keeps it");
  if (PG) {
    await age();
    const c = new (await import("pg")).default.Client({ connectionString: PG });
    await c.connect();
    await c.query("BEGIN");
    await c.query("UPDATE channels SET last_active_at = NOW() WHERE name = 'team-used'");
    const going = db.deleteIdleChannel("team-used", 30);
    await new Promise((r) => setTimeout(r, 500));
    await c.query("COMMIT");
    await c.end();
    ok((await going) === false && (await sql("SELECT name FROM channels")).some((r) => r.name === "team-used"), "so does one that is being saved at that very moment");
  }
} finally {
  if (proc && proc.exitCode === null && proc.signalCode === null) await stop();
  rmSync(HOME, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed (${PG ? "Postgres" : "SQLite"})`);
process.exit(failed || passed < (PG ? 58 : 57) ? 1 : 0);
