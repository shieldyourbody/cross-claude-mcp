// Local files shared by the bridge processes and the Claude Code hooks on ONE computer (hook delivery only).
// Everything is keyed by the Claude Code pid, which both sides can find. Layout under <stateDir>/live, 0700 / 0600:
//   status-<pid>    the bridge's own state, rewritten every second
//   waiter-<pid>    the hook process waiting to wake that session
//   activity-<pid>  when a human last typed there        notice-<pid>  last connection state shown on screen
//   wakes-<pid>     messages in a row, nobody typing      hold-<pid>    why messages are held, if they are
//   owner-<channel> the session that last posted there    cursor-<channel>  last message id this computer saw
//   mailbox/<nonce> signed envelopes not yet shown        claimed/<nonce>  taken by exactly one session
//   shown-<pid>-<channel>  message ids shown in that session; the bridge reports it to the server
//   rooms-<hash>    the team rooms of one project folder: here, never in the project, so a cloned repo can't join any
//   news            lines to show once, in the next session that starts or gets a prompt
//   seen/<nonce>    every nonce accepted, kept longer than a message can be late, so a replay is refused
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { stateDir } from "./trust.mjs";

const FRESH_MS = 30 * 1000;
const OWNER_MS = 12 * 60 * 60 * 1000;
const FALLBACK_MS = 10 * 60 * 1000;
const LATE_MS = 10 * 60 * 1000;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const DEAD_KEEP_MS = 60 * 60 * 1000;
const MAX_FILE = 512 * 1024;
const NONCE_RE = /^[0-9a-f]{32}$/;

export const liveDir = (env = process.env) => path.join(stateDir(env), "live");
const safe = (s) => String(s).replace(/[^a-z0-9-]/g, "_");

// Creates the directory and refuses one that is a symlink.
function dir(env, sub = "") {
  for (const d of sub ? [liveDir(env), path.join(liveDir(env), sub)] : [liveDir(env)]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(d).isDirectory()) throw new Error(`${d} is not a real directory`);
    if (process.platform !== "win32") fs.chmodSync(d, 0o700);
  }
  return path.join(liveDir(env), sub);
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Windows refuses to rename over a file another process has open for a moment.
function rename(from, to) {
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (process.platform !== "win32" || i >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      pause(20);
    }
  }
}

function temp(env, obj) {
  const f = path.join(dir(env), `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(f, JSON.stringify(obj), { mode: 0o600, flag: "wx" });
  return f;
}
const write = (name, obj, env) => rename(temp(env, obj), path.join(liveDir(env), name));

// null for anything missing, oversized, unparsable, or not a regular file (a symlink is never followed).
function read(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const v = JSON.parse(fs.readFileSync(file, "utf-8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}
const readLive = (name, env) => read(path.join(liveDir(env), name));
const names = (d) => {
  try {
    return fs.readdirSync(d);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
};

export const writeStatus = (pid, obj, env) => write(`status-${pid}.json`, { ...obj, pid, updatedAt: Date.now() }, env);
export const readStatus = (pid, env) => readLive(`status-${pid}.json`, env);
export const removeStatus = (pid, env) => fs.rmSync(path.join(liveDir(env), `status-${pid}.json`), { force: true });
export const listStatuses = (env) =>
  names(liveDir(env)).filter((n) => /^status-\d+\.json$/.test(n)).map((n) => readLive(n, env)).filter(Boolean);

export const touchActivity = (pid, env) => write(`activity-${pid}.json`, { at: Date.now() }, env);
export const readActivity = (pid, env) => Number(readLive(`activity-${pid}.json`, env)?.at) || 0;
export const writeNotice = (pid, ok, env) => write(`notice-${pid}.json`, { ok }, env);
export const readNotice = (pid, env) => readLive(`notice-${pid}.json`, env)?.ok ?? null;
export const armWaiter = (pid, waiterPid, sessionId, env) => write(`waiter-${pid}.json`, { waiterPid, sessionId, armedAt: Date.now() }, env);
export const readWaiter = (pid, env) => readLive(`waiter-${pid}.json`, env);
export const setOwner = (channel, pid, env) => write(`owner-${safe(channel)}.json`, { pid, at: Date.now() }, env);
export const readOwner = (channel, env) => readLive(`owner-${safe(channel)}.json`, env);

// Messages delivered in a row with no human typing in between. Stops two Claudes from answering each other forever.
export const WAKE_LIMIT = 10;
export const readWakes = (pid, env) => Number(readLive(`wakes-${pid}.json`, env)?.n) || 0;
export const setWakes = (pid, n, env) => write(`wakes-${pid}.json`, { n }, env);
// Why messages are being held in this session (null = they are not). Set when first reported, so it is reported once.
export const setHold = (pid, why, env) => write(`hold-${pid}.json`, { why }, env);
export const readHold = (pid, env) => readLive(`hold-${pid}.json`, env)?.why ?? null;

// The full real path, so two folders with the same name are two projects.
function roomsFile(dir) {
  let p = path.resolve(dir);
  try {
    p = fs.realpathSync(p);
  } catch {}
  if (process.platform === "win32") p = p.toLowerCase();
  return `rooms-${crypto.createHash("sha256").update(p).digest("hex").slice(0, 32)}.json`;
}
// [{name, id}]
export const savedRooms = (dir, env) => {
  const r = readLive(roomsFile(dir), env)?.rooms;
  return Array.isArray(r) ? r.filter((x) => x && typeof x.name === "string" && typeof x.id === "string") : [];
};
export const saveRoom = (dir, room, env) =>
  write(roomsFile(dir), { dir: path.resolve(dir), rooms: [...savedRooms(dir, env).filter((r) => r.name !== room.name), room] }, env);
export const forgetRoom = (dir, name, env) =>
  write(roomsFile(dir), { dir: path.resolve(dir), rooms: savedRooms(dir, env).filter((r) => r.name !== name) }, env);

export const addNews = (line, env) => write("news.json", { lines: [...(readLive("news.json", env)?.lines ?? []), line].slice(-5) }, env);
export function takeNews(env) {
  const lines = readLive("news.json", env)?.lines ?? [];
  if (lines.length) fs.rmSync(path.join(liveDir(env), "news.json"), { force: true });
  return lines;
}

export function markShown(pid, channel, id, env) {
  const name = `shown-${pid}-${safe(channel)}.json`;
  const ids = readLive(name, env)?.ids ?? [];
  if (!ids.includes(id)) write(name, { channel, ids: [...ids, id].slice(-200) }, env);
}
export const listShown = (pid, env) =>
  names(liveDir(env)).filter((n) => n.startsWith(`shown-${pid}-`)).map((n) => readLive(n, env)).filter((s) => s && Array.isArray(s.ids));

export function readCursor(channel, env) {
  const id = readLive(`cursor-${safe(channel)}.json`, env)?.id;
  return Number.isInteger(id) && id >= 0 ? id : null;
}
export function saveCursor(channel, id, env) {
  if (id > (readCursor(channel, env) ?? -1)) write(`cursor-${safe(channel)}.json`, { id }, env);
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
export const isFresh = (s, now = Date.now()) => !!s && now - s.updatedAt <= FRESH_MS && pidAlive(s.pid);

// When the record of used nonces began. Missing or unreadable means it begins now.
export function seenSince(env) {
  const f = path.join(dir(env, "seen"), "since.json");
  const at = read(f)?.at;
  if (Number.isFinite(at) && at <= Date.now()) return at;
  rename(temp(env, { at: Date.now() }), f);
  return read(f).at;
}
// A message older than 10 minutes is accepted only if the nonce record already existed when it was signed;
// otherwise a replay can't be ruled out.
export const lateOk = (ts, now = Date.now(), env = process.env) => now - ts <= LATE_MS || ts >= seenSince(env);

// Exactly once per nonce across every process: linkSync is atomic and fails if the name exists.
// Returns false for a nonce already accepted.
export function putMessage(msg, env) {
  if (!NONCE_RE.test(msg.nonce)) throw new Error("bad nonce");
  const box = path.join(dir(env, "mailbox"), `${msg.nonce}.json`);
  dir(env, "claimed");
  seenSince(env);
  const t = temp(env, { ...msg, receivedAt: Date.now() });
  try {
    fs.linkSync(t, path.join(dir(env, "seen"), `${msg.nonce}.json`));
  } catch (e) {
    fs.rmSync(t, { force: true });
    if (e.code === "EEXIST") return false;
    throw e;
  }
  rename(t, box);
  return true;
}

// The file name is the nonce: a file whose content disagrees is dropped here, and one placed by hand is still
// signature-checked by the reader.
export const listMailbox = (env) =>
  names(path.join(liveDir(env), "mailbox"))
    .filter((n) => NONCE_RE.test(n.replace(/\.json$/, "")))
    .map((n) => {
      const m = read(path.join(liveDir(env), "mailbox", n));
      return m && `${m.nonce}.json` === n ? m : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.id - b.id);

// Only one process can win: the link into claimed/ fails if that nonce was ever claimed before.
export function claimMessage(nonce, env) {
  if (!NONCE_RE.test(nonce)) return false;
  const from = path.join(liveDir(env), "mailbox", `${nonce}.json`);
  try {
    fs.linkSync(from, path.join(dir(env, "claimed"), `${nonce}.json`));
  } catch (e) {
    if (e.code === "EEXIST") fs.rmSync(from, { force: true });
    else if (e.code !== "ENOENT") throw e;
    return false;
  }
  fs.rmSync(from, { force: true });
  return true;
}

// Sessions that could show this message: bridge running, listening there, same instance, hooks working.
const candidates = (msg, env, now) =>
  listStatuses(env).filter(
    (s) => isFresh(s, now) && Array.isArray(s.channels) && s.channels.includes(msg.channel) && s.instanceId === msg.instance && readWaiter(s.pid, env)
  );

// Every open session hears the channel, but one session answers: whoever last posted there, else the one last typed in.
export function chooseReceiver(msg, env, now = Date.now()) {
  const c = candidates(msg, env, now);
  if (!c.length) return null;
  const o = readOwner(msg.channel, env);
  if (o && now - o.at <= OWNER_MS && c.some((s) => s.pid === o.pid)) return o.pid;
  return c.map((s) => [readActivity(s.pid, env), s.pid]).sort((a, b) => b[0] - a[0] || b[1] - a[1])[0][1];
}
export function mayClaim(msg, pid, env, now = Date.now()) {
  if (chooseReceiver(msg, env, now) === pid) return true;
  return now - msg.receivedAt > FALLBACK_MS && candidates(msg, env, now).some((s) => s.pid === pid);
}

export function prune(env, now = Date.now()) {
  const old = (f, ms) => {
    try {
      return now - fs.lstatSync(f).mtimeMs > ms;
    } catch {
      return false;
    }
  };
  for (const sub of ["seen", "mailbox", "claimed"]) {
    for (const n of names(path.join(liveDir(env), sub))) {
      const f = path.join(liveDir(env), sub, n);
      if (n !== "since.json" && old(f, KEEP_MS)) fs.rmSync(f, { force: true });
    }
  }
  for (const n of names(liveDir(env))) {
    const m = /^(?:status|activity|waiter|notice|wakes|hold|shown)-(\d+)(?:-[a-z0-9_-]+)?\.json$/.exec(n);
    const f = path.join(liveDir(env), n);
    if (((m && !pidAlive(Number(m[1]))) || n.startsWith(".tmp-")) && old(f, DEAD_KEEP_MS)) fs.rmSync(f, { force: true });
  }
}
