// The signed team list: colleagues' public keys, so teammates can message each other without pasting keys.
// Conditions: security-guard, 2026-12-30 (docs/plans/teammate-autoload.md). The server only stores the list. This file
// decides: signed by the one list key below, not expired, never older than the one already here. An entry can only ever
// be a teammate in team rooms; the list has no say in that. Local entries in trusted_keys.json always win.
//   text:    ccroster1.<base64url JSON>.<base64url ed25519 signature over everything before the last dot>
//   payload: {v: 7, issued: "2027-01-01", expires: "2027-03-31", members: [["ann-pc", "<public key>"], ...]}
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { TEAM_PATTERN } from "../scope-match.mjs";
import { assertId, configDir, loadBlocks, loadLocalTrusted, sameKey } from "./trust.mjs";

// Public half of the list key. Empty: no list is accepted.
export const ROSTER_PUB = "";
export const ROSTER_CHANNELS = ["team-syb", TEAM_PATTERN];
const MAX_DAYS = 90;
const MAX_MEMBERS = 50;
const MAX_TEXT = 64 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export const rosterPath = (env = process.env, home) => path.join(configDir(env, home), "team-list.txt");

// Off unless setup.mjs switched it on, which it only does on a teammate's computer. R's own computers never use a list.
export const rosterSwitch = (env = process.env, home) => path.join(configDir(env, home), "use-team-list");
export const rosterOn = (env, home) => fs.existsSync(rosterSwitch(env, home));

const day = (s) => (typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN);
const isKey = (b64) => {
  try {
    if (typeof b64 !== "string" || Buffer.from(b64, "base64").toString("base64") !== b64) return false;
    return crypto.createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" }).asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
};

// {list} for a well-formed list with a good signature, else {why}. Says nothing about dates or local keys.
export function readRoster(text, pub = ROSTER_PUB) {
  if (!pub) return { why: "this version has no list key" };
  const m = typeof text === "string" && text.length <= MAX_TEXT && /^(ccroster1\.[A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(text);
  if (!m) return { why: "not a team list" };
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
    if (!crypto.verify(null, Buffer.from(m[1]), key, Buffer.from(m[2], "base64url"))) return { why: "bad signature" };
  } catch {
    return { why: "bad signature" };
  }
  let p;
  try {
    p = JSON.parse(Buffer.from(m[1].slice(10), "base64url").toString("utf8"));
  } catch {
    return { why: "malformed" };
  }
  const issued = day(p?.issued);
  const expires = day(p?.expires);
  if (!Number.isInteger(p?.v) || p.v < 1 || !(expires > issued) || !Array.isArray(p.members)) return { why: "malformed" };
  if (expires - issued > MAX_DAYS * DAY_MS) return { why: `valid for more than ${MAX_DAYS} days` };
  if (p.members.length > MAX_MEMBERS) return { why: `more than ${MAX_MEMBERS} people` };
  const members = new Map();
  const keys = new Set();
  for (const e of p.members) {
    if (!Array.isArray(e) || e.length !== 2 || !isKey(e[1])) return { why: "malformed" };
    try {
      assertId(e[0]);
    } catch {
      return { why: "malformed" };
    }
    if (members.has(e[0]) || keys.has(e[1])) return { why: "someone is in it twice" };
    members.set(e[0], e[1]);
    keys.add(e[1]);
  }
  return { list: { v: p.v, expires, members } };
}

// local: trusted_keys.json as loaded ({id: {pub}}). Null when the list may be used now, else why not.
export function rosterProblem(list, local, now = Date.now()) {
  if (now >= list.expires) return "expired";
  if (list.expires - now > (MAX_DAYS + 1) * DAY_MS) return `valid for more than ${MAX_DAYS} days`;
  const mine = Object.entries(local);
  for (const [id, key] of list.members) if (mine.some(([other, e]) => other !== id && sameKey(e.pub, key))) return "a key in it belongs to someone else on this computer";
  return null;
}

const stored = (env, home) => {
  try {
    const f = rosterPath(env, home);
    const st = fs.lstatSync(f);
    return st.isFile() && st.size <= MAX_TEXT ? fs.readFileSync(f, "utf-8") : null;
  } catch {
    return null;
  }
};

// The key the stored list has for id, even if the list is off or expired. For blocking that person.
export const listedKey = (id, { env = process.env, home, pub = ROSTER_PUB } = {}) => readRoster(stored(env, home), pub).list?.members.get(id) ?? null;

// Checked again on every read, so editing the file on disk achieves nothing.
// {state: "none" | "ok" | "bad", why, entries}: entries is id -> key, empty unless "ok".
export function rosterNow(local, { env = process.env, home, now = Date.now(), pub = ROSTER_PUB } = {}) {
  const text = stored(env, home);
  if (text === null) return { state: "none", why: null, entries: new Map() };
  const r = readRoster(text, pub);
  const why = r.why ?? rosterProblem(r.list, local, now);
  return why ? { state: "bad", why, entries: new Map() } : { state: "ok", why: null, entries: r.list.members, expires: r.list.expires };
}

// Takes a list from the server. {changed, line} when it is now the stored one ("line" says who changed), or {why}.
export function applyRoster(text, local, { env = process.env, home, now = Date.now(), pub = ROSTER_PUB } = {}) {
  const r = readRoster(text, pub);
  const why = r.why ?? rosterProblem(r.list, local, now);
  if (why) return { why };
  const oldText = stored(env, home);
  if (oldText === text) return { changed: false };
  const old = oldText === null ? {} : readRoster(oldText, pub);
  if (old.list && r.list.v <= old.list.v) return { why: r.list.v === old.list.v ? "same version, different content" : "older than the one already here" };
  const file = rosterPath(env, home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  const was = old.list?.members ?? new Map();
  const is = r.list.members;
  const parts = [
    ["added", [...is.keys()].filter((id) => !was.has(id))],
    ["removed", [...was.keys()].filter((id) => !is.has(id))],
    ["new key for", [...is.keys()].filter((id) => was.has(id) && was.get(id) !== is.get(id))],
  ].filter(([, ids]) => ids.length);
  return { changed: true, line: parts.length ? `Team list updated: ${parts.map(([w, ids]) => `${w} ${ids.join(", ")}`).join("; ")}.` : null };
}

// What the user should know about the list right now, one line each. Empty when all is well.
export function rosterNotes({ env = process.env, home, now = Date.now(), pub = ROSTER_PUB } = {}) {
  if (!rosterOn(env, home)) return [];
  const local = loadLocalTrusted(env, home);
  if (local.state === "bad") return ["The list of trusted keys on this computer is damaged, so no messages can be shown. Tell R."];
  if (loadBlocks(env, home) === null) return ["The list of blocked people on this computer is damaged, so the team list is not used. Tell R."];
  const r = rosterNow(local.out, { env, home, now, pub });
  if (r.state === "bad") {
    return [r.why === "expired" ? "The team list has expired, so messages from colleagues may not arrive. Tell R." : `The team list can't be used (${r.why}). Tell R.`];
  }
  const other = [...r.entries].filter(([id, key]) => local.out[id] && !sameKey(local.out[id].pub, key)).map(([id]) => id);
  return other.length ? [`The team list has a different key for ${other.join(", ")} than this computer. This computer's own key is used. Tell R.`] : [];
}
