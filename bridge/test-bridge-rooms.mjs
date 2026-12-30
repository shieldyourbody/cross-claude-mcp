// Rooms, the team list and colleague-to-colleague messages, end to end: the real server, real bridges and the real wait
// hook, for two teammates who only know each other through the signed list. Claude itself is played by this file.
// The guard runs in place, wired by the checked-in fixture folder. Nothing in the repo is written or copied.
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rooms-")));
const WIRED = path.join(REPO, "tests", "fixtures", process.platform === "win32" ? "claude-wired-windows" : "claude-wired");
let passed = 0, failed = 0;
const ok = (c, label, extra = "") => { c ? passed++ : failed++; console.log(`  ${c ? "PASS" : "FAIL"}: ${label}${c ? "" : ` | ${extra}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  return null;
};

// The built-in list key is swapped for a throwaway one, in memory only, by a loader the child processes share.
const LIST = crypto.generateKeyPairSync("ed25519");
const LIST_PUB = LIST.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const LOADER = path.join(ROOT, "list-key.mjs");
fs.writeFileSync(LOADER, `import { registerHooks } from "module";
registerHooks({ load(url, context, next) {
  const r = next(url, context);
  if (!url.endsWith("/bridge/roster.mjs")) return r;
  const source = String(r.source).replace(/export const ROSTER_PUB = "[^"]*";/, 'export const ROSTER_PUB = "${LIST_PUB}";');
  if (!source.includes("${LIST_PUB}")) throw new Error("the test list key was not put in");
  return { ...r, source };
} });
`);
await import(LOADER);
const t = await import("./trust.mjs");
const live = await import("./live-state.mjs");
const { rosterSwitch } = await import("./roster.mjs");

const TEAM = ["ann-pc", "ben-mac"];
const SID = { "ann-pc": "11111111-aaaa-bbbb-cccc-000000000001", "ben-mac": "11111111-aaaa-bbbb-cccc-000000000002" };
const home = Object.fromEntries(TEAM.map((n) => [n, path.join(ROOT, n)]));
const cfg = (n) => ({ CROSS_CLAUDE_CONFIG_DIR: path.join(home[n], "cfg"), CROSS_CLAUDE_STATE_DIR: path.join(home[n], "state") });
const pub = {}, keys = {};
for (const n of TEAM) {
  for (const d of ["launch", "other", "x/launch", "cfo"]) fs.mkdirSync(path.join(home[n], d), { recursive: true });
  pub[n] = t.ensureIdentity(n, { env: cfg(n), home: home[n] }).pub;
  keys[n] = t.bearerSha256(n, cfg(n), home[n]);
  fs.writeFileSync(rosterSwitch(cfg(n)), "x");
}
const date = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const roster = (v, names) => {
  const head = `ccroster1.${Buffer.from(JSON.stringify({ v, issued: date(0), expires: date(60), members: names.map((n) => [n, pub[n]]) })).toString("base64url")}`;
  return `${head}.${crypto.sign(null, Buffer.from(head), LIST.privateKey).toString("base64url")}`;
};

// NODE_OPTIONS is passed on so that a mutation run can change a file in memory in every process.
const BASE = { PATH: process.env.PATH, ...(process.env.NODE_OPTIONS && { NODE_OPTIONS: process.env.NODE_OPTIONS }) };
const port = await new Promise((r) => { const x = net.createServer().listen(0, () => { const p = x.address().port; x.close(() => r(p)); }); });
const SCOPES = JSON.stringify(Object.fromEntries(TEAM.map((n) => [n, { channels: ["team-syb", "team-*"], instance_prefix: n.split("-")[0] }])));
let server, log;
const serve = async (list) => {
  log = "";
  server = spawn("node", ["server.mjs"], { cwd: REPO, env: { ...BASE, HOME: ROOT, PORT: String(port), CROSS_CLAUDE_KEYS: JSON.stringify(keys), CROSS_CLAUDE_SCOPES: SCOPES, CROSS_CLAUDE_ROSTER: list } });
  for (const x of [server.stdout, server.stderr]) x.on("data", (d) => { log += d; });
  if (!(await until(() => /listening on port/.test(log)))) throw new Error(`no server: ${log}`);
};
const halt = () => new Promise((r) => { server.once("exit", r); server.kill("SIGKILL"); });
const envOf = (n) => ({ ...BASE, HOME: home[n], CLAUDE_CONFIG_DIR: WIRED, ...cfg(n) });

const clients = new Set(), hooks = new Set();
const open = async (n, dir, wait = true, extra = {}) => {
  const c = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await c.connect(new StdioClientTransport({
    command: "node", args: ["--import", LOADER, path.join(REPO, "bridge", "cross-claude-bridge.mjs")], cwd: path.join(home[n], dir), stderr: "ignore",
    env: { ...envOf(n), CROSS_CLAUDE_URL: `http://127.0.0.1:${port}`, BRIDGE_IDENTITY: n, BRIDGE_INSTANCE: n, BRIDGE_CHANNEL: "team-syb", BRIDGE_NO_INBOX: "1", BRIDGE_DELIVERY: "hook", BRIDGE_SEEN_WAIT_MS: "1", ...extra },
  }));
  clients.add(c);
  const call = async (name, args = {}) => (await c.callTool({ name, arguments: args })).content[0].text;
  if (wait && !(await until(async () => /connected: true/.test(await call("delivery_status"))))) throw new Error(`${n} did not connect`);
  return { call, close: async () => { clients.delete(c); await c.close(); await sleep(200); } };
};
// The same server, except that requests for one path wait until go() is called.
const waiting = async (url) => {
  const held = [];
  let open_ = false;
  const s = http.createServer((q, a) => {
    const pass = () => q.pipe(http.request({ host: "127.0.0.1", port, path: q.url, method: q.method, headers: q.headers }, (r) => { a.writeHead(r.statusCode, r.headers); r.pipe(a); }).on("error", () => a.destroy()));
    if (q.url === url && !open_) held.push(pass);
    else pass();
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { held, env: { CROSS_CLAUDE_URL: `http://127.0.0.1:${s.address().port}` }, go: () => { open_ = true; for (const p of held) p(); }, stop: () => { s.closeAllConnections(); s.close(); } };
};
// The fixture names the guard by a path inside the repo, so the hook runs there.
const hook = (n, event, input = {}) => {
  const c = spawn(process.execPath, ["--import", LOADER, path.join(REPO, "bridge", "session-hook.mjs"), event], { cwd: REPO, env: envOf(n), stdio: ["pipe", "pipe", "pipe"] });
  const h = { c, out: "", err: "", code: null };
  hooks.add(c);
  c.stdout.on("data", (d) => { h.out += d; });
  c.stderr.on("data", (d) => { h.err += d; });
  h.done = new Promise((r) => c.on("close", (code) => { hooks.delete(c); h.code = code; r(h); }));
  c.stdin.end(JSON.stringify({ session_id: SID[n], ...input }));
  return h;
};
const line = async (n) => JSON.parse((await hook(n, "expand", { command_name: "bridge" }).done).out).reason;
const wake = async (n, text, ms = 15000) => {
  const h = hook(n, "wait");
  await Promise.race([h.done, sleep(ms)]);
  h.c.kill();
  return h.code === 2 && h.err.includes(text) ? h.err : null;
};

try {
  await serve(roster(1, TEAM));
  console.log("A session the bridge can't identify");
  const lone = await open("ann-pc", "launch", false);
  ok(await until(() => t.loadTrusted(cfg("ann-pc"))["ben-mac"] && live.readStatus(process.pid, cfg("ann-pc"))?.channels.length === 0), "leaves the shared room once the list makes it a team room", JSON.stringify(live.readStatus(process.pid, cfg("ann-pc"))));
  const refusedRoom = await lone.call("join_room", { name: "nowhere" });
  ok(/session id is unknown/.test(refusedRoom) && !/nowhere/.test(await lone.call("list_rooms")), "can't make or join a room", refusedRoom);
  const loneLine = await line("ann-pc");
  ok(/NOT CONNECTED\. It can't tell which Claude session this is/.test(loneLine), "and the status line says why", loneLine);
  await lone.close();
  for (const n of TEAM) {
    fs.mkdirSync(path.join(home[n], ".claude", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(home[n], ".claude", "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID[n] }));
  }

  console.log("Colleagues, known only from the team list");
  let ann = await open("ann-pc", "launch");
  let ben = await open("ben-mac", "launch");
  ok(/Team list updated: added ann-pc, ben-mac\./.test((await hook("ann-pc", "start").done).out), "the first session says who was added");
  ok(!/Team list updated/.test((await hook("ann-pc", "start").done).out), "only once");
  ok(/Sent #/.test(await ann.call("send", { to: "#team-syb", message: "HELLO-BEN" })), "one colleague writes to the other");
  const hello = await wake("ben-mac", "HELLO-BEN");
  ok(/TEAMMATE ann-pc — not R/.test(hello ?? ""), "it wakes the other's Claude, labeled as a teammate", hello);
  ok(fs.existsSync(t.taintMarkerPath(SID["ben-mac"], cfg("ben-mac"))) && !fs.existsSync(t.taintMarkerPath(SID["ann-pc"], cfg("ann-pc"))), "that session is marked, the sender's is not");

  console.log("Making, joining and keeping rooms");
  ok(/not in #team-bagby-launch/.test(await ann.call("send", { to: "#team-bagby-launch", message: "x" })) && !/bagby-launch/.test(await ann.call("list_rooms")), "writing to a room that doesn't exist doesn't make it");
  const made = await ann.call("join_room", { name: "Bagby launch" });
  ok(/Made the room #team-bagby-launch/.test(made) && /Every teammate can join it and read it/.test(made), "asking for a room makes it, and says who can read it", made);
  ok(/already existed/.test(await ben.call("join_room", { name: "#team-bagby-launch" })), "a colleague joins the same one");
  ok(/can't be a room name/.test(await ann.call("join_room", { name: "!!!" })) && /can't be a room name/.test(await ann.call("join_room", { name: "x".repeat(40) })), "impossible names are refused");
  await until(async () => /connected: true/.test(await ben.call("delivery_status")));
  await ann.call("send", { to: "#team-bagby-launch", message: "IN-THE-ROOM" });
  ok(await wake("ben-mac", "IN-THE-ROOM"), "a message in the room arrives there");
  ok(!fs.readdirSync(path.join(home["ann-pc"], "launch")).length, "nothing is written in the project folder");

  await ann.close();
  ann = await open("ann-pc", "launch");
  const back = await line("ann-pc");
  ok(/listening on #team-syb, #team-bagby-launch/.test(back), "after a restart the project is back in its room, and the status line names it", back);
  await ann.close();
  for (const d of ["other", "x/launch"]) {
    ann = await open("ann-pc", d);
    const l = await line("ann-pc");
    ok(/listening on #team-syb\./.test(l) && !/bagby/.test(l), `another project (${d}) is not in it`, l);
    await ann.close();
  }
  await ben.call("send", { to: "#team-bagby-launch", message: "WHILE-CLOSED" });
  ann = await open("ann-pc", "launch");
  ok(await wake("ann-pc", "WHILE-CLOSED"), "a message sent while it was closed arrives");

  console.log("Several projects at once on one computer");
  // The same Claude process id can't be in two folders, so the second window is a stand-in with its own live process.
  const second = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const annEnv = cfg("ann-pc");
  live.writeStatus(second.pid, { connected: true, canSend: true, instanceId: "ann-pc", channels: ["team-syb", "team-other"], refused: [] }, annEnv);
  live.armWaiter(second.pid, second.pid, "s2", annEnv);
  const to = (channel) => live.chooseReceiver({ channel, instance: "ann-pc" }, annEnv);
  live.touchActivity(process.pid, annEnv);
  await sleep(5);
  const other = to("team-other");
  live.touchActivity(second.pid, annEnv);
  ok(other === second.pid && to("team-bagby-launch") === process.pid, "each project's messages go to its own window, whichever was typed in last");
  second.kill();
  live.removeStatus(second.pid, annEnv);

  console.log("Rooms that may not be rejoined");
  await ann.close();
  const cfo = path.join(home["ann-pc"], "cfo");
  live.saveRoom(cfo, live.savedRooms(path.join(home["ann-pc"], "launch"), annEnv)[0], annEnv);
  ann = await open("ann-pc", "cfo", false);
  await until(() => live.readStatus(process.pid, annEnv)?.notes?.length);
  const denied = await line("ann-pc");
  ok(live.readStatus(process.pid, annEnv).channels.length === 0 && /NOT CONNECTED\. Team rooms are switched off in this project folder, on purpose/.test(denied) && /Not in #team-bagby-launch: this project may not use team rooms/.test(denied), "a saved room in a project that may not use rooms", denied);
  await ann.close();
  const D = (await import("better-sqlite3")).default;
  const db = new D(path.join(ROOT, ".cross-claude-mcp", "messages.db"));
  ok(db.prepare("UPDATE channels SET room_id = 'another' WHERE name = 'team-bagby-launch'").run().changes === 1, "(the room is swapped for a new one with the same name)");
  db.close();
  ann = await open("ann-pc", "launch");
  const renewed = await line("ann-pc");
  ok(!/listening on[^.]*bagby/.test(renewed) && /new room with the same name/.test(renewed), "a new room with the old name is not joined silently", renewed);
  await ann.call("join_room", { name: "bagby launch" });
  const joined = await until(async () => { const l = await line("ann-pc"); return /listening on #team-syb, #team-bagby-launch\./.test(l) && !/Not in/.test(l); });
  ok(joined, "asking again joins the new one");
  ok(/Left #team-bagby-launch/.test(await ann.call("leave_room", { name: "bagby launch" })) && /can't be left/.test(await ann.call("leave_room", { name: "syb" })), "a room can be left, the shared one can't");
  await ann.close();
  ann = await open("ann-pc", "launch");
  const left = await line("ann-pc");
  ok(/listening on #team-syb\./.test(left) && !/bagby/.test(left), "and it stays left after a restart", left);

  await ann.call("join_room", { name: "bagby launch" });
  await ann.close();
  const slow = await waiting("/api/rooms/team-bagby-launch");
  ann = await open("ann-pc", "launch", false, slow.env);
  ok(await until(() => slow.held.length), "(the bridge is asking whether the room is still the same)");
  ok(/Left #team-bagby-launch/.test(await ann.call("leave_room", { name: "bagby launch" })), "the user leaves the room at that very moment");
  slow.go();
  await until(async () => /connected: true/.test(await ann.call("delivery_status")));
  await sleep(1500);
  const after = live.readStatus(process.pid, annEnv).channels.join();
  ok(after === "team-syb", "and the late answer doesn't put the session back in", after);
  await ann.close();
  slow.stop();
  ann = await open("ann-pc", "launch");

  console.log("A message that was dropped");
  // Unsigned, with ben's own server key: the server takes it, ann's computer drops it.
  const raw = await fetch(`http://127.0.0.1:${port}/api/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${t.readBearer("ben-mac", cfg("ben-mac"), home["ben-mac"])}`, "Content-Type": "application/json" },
    body: JSON.stringify({ channel: "team-syb", sender: "ben-mac", content: "UNSIGNED" }),
  }).then((r) => r.json());
  const later = Number(/Sent #(\d+)/.exec(await ben.call("send", { to: "#team-syb", message: "AFTER-IT" }))[1]);
  ok(raw.id < later && (await wake("ann-pc", "AFTER-IT")), "one message is dropped, the next is shown");
  const who = (id) => ben.call("who_has_seen", { channel: "team-syb", message_id: id });
  ok(await until(async () => /Shown to ann-pc/.test(await who(later)), 15000), "the sender is told the second was shown");
  ok(/Not shown yet to ann-pc/.test(await who(raw.id)), "and that the dropped one was not");

  console.log("Two Claudes answering each other with nobody typing");
  await ben.close();
  ben = await open("ben-mac", "other");
  for (const n of TEAM) live.setWakes(process.pid, 0, cfg(n));
  const side = { "ann-pc": ann, "ben-mac": ben };
  const shown = { "ann-pc": [], "ben-mac": [] };
  await ann.call("send", { to: "#team-syb", message: "PING 0." });
  let last = "";
  // Ends by itself after 24 rounds, so a missing limit fails instead of running on.
  for (let i = 0; i < 24; i++) {
    const who = i % 2 ? "ann-pc" : "ben-mac";
    const got = await wake(who, `PING ${i}.`, i < 20 ? 15000 : 5000);
    if (!got) break;
    last = got;
    shown[who].push(i);
    await side[who].call("send", { to: "#team-syb", message: `PING ${i + 1}.` });
  }
  ok(shown["ben-mac"].join() === "0,2,4,6,8,10,12,14,16,18", "one side gets 10 messages, the last is number 18", shown["ben-mac"].join());
  ok(shown["ann-pc"].join() === "1,3,5,7,9,11,13,15,17,19", "the other gets 10, the last is number 19", shown["ann-pc"].join());
  ok(/in a row with nobody typing/.test(last), "and the last one says why it stops");
  ok(live.listMailbox(cfg("ben-mac")).some((m) => t.parseEnvelope(m.envelope).p.body === "PING 20."), "number 20 arrived and is waiting");
  await hook("ben-mac", "prompt", { prompt: "go on" }).done;
  ok(await wake("ben-mac", "PING 20."), "typing on one side lets it in there");
  await ben.call("send", { to: "#team-syb", message: "PING 21." });
  ok(await until(() => live.listMailbox(cfg("ann-pc")).some((m) => t.parseEnvelope(m.envelope).p.body === "PING 21.")) && !(await wake("ann-pc", "PING 21.", 4000)), "the other side stays stopped");

  console.log("Someone leaves the team");
  const online = async () => /connected: true/.test(await ann.call("delivery_status"));
  await halt();
  await until(async () => !(await online()));
  await serve("");
  ok((await until(online, 45000)) && t.loadTrusted(cfg("ann-pc"))["ben-mac"], "a server without a list changes nothing: the last one stays in use");
  await ann.close();
  const deaf = await waiting("/api/roster");
  ann = await open("ann-pc", "launch", false, { ...deaf.env, BRIDGE_API_TIMEOUT_MS: "1500" });
  ok((await until(online, 12000)) && t.loadTrusted(cfg("ann-pc"))["ben-mac"], "a server that never answers about the list doesn't keep the bridge from connecting");
  await ann.close();
  deaf.stop();
  ann = await open("ann-pc", "launch");
  await halt();
  await serve(roster(2, ["ann-pc"]));
  ok(await until(async () => !t.loadTrusted(cfg("ann-pc"))["ben-mac"], 45000), "a new list reaches a running session when it reconnects");
  ok(/Team list updated: removed ben-mac\./.test((await hook("ann-pc", "prompt", { prompt: "hi" }).done).out), "and the user is told");
} catch (e) {
  ok(false, "ran to the end", e.stack);
} finally {
  for (const c of clients) await c.close().catch(() => {});
  for (const c of hooks) c.kill();
  server?.kill("SIGKILL");
  fs.rmSync(ROOT, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed || passed < 41 ? 1 : 0);
