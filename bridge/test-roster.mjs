// The signed team list: every rule, against real signatures made with a throwaway list key.
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "roster-"));
const pair = () => {
  const k = crypto.generateKeyPairSync("ed25519");
  return { pub: k.publicKey.export({ type: "spki", format: "der" }).toString("base64"), priv: k.privateKey };
};
const LIST = pair();
// A copy of the code with the throwaway list key in place of the built-in one, so loadTrusted itself is tested.
const COPY = path.join(ROOT, "repo");
fs.cpSync(HERE, path.join(COPY, "bridge"), { recursive: true });
fs.copyFileSync(path.join(HERE, "..", "scope-match.mjs"), path.join(COPY, "scope-match.mjs"));
const rf = path.join(COPY, "bridge", "roster.mjs");
const src = fs.readFileSync(rf, "utf-8");
fs.writeFileSync(rf, src.replace(/export const ROSTER_PUB = "[^"]*";/, `export const ROSTER_PUB = "${LIST.pub}";`));
const r = await import(rf);
const t = await import(path.join(COPY, "bridge", "trust.mjs"));

let passed = 0, failed = 0;
const ok = (c, label, extra = "") => { c ? passed++ : failed++; console.log(`  ${c ? "PASS" : "FAIL"}: ${label}${c ? "" : ` | ${extra}`}`); };
const DAY = 86400000;
const date = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const K = Object.fromEntries(["ann", "ben", "cara", "r"].map((n) => [n, pair()]));
const sign = (payload, key = LIST.priv, prefix = "ccroster1") => {
  const head = `${prefix}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${head}.${crypto.sign(null, Buffer.from(head), key).toString("base64url")}`;
};
const list = (v, members, o = {}) => ({ v, issued: date(0), expires: date(60), members, ...o });
const two = [["ann-pc", K.ann.pub], ["ben-mac", K.ben.pub]];

let n = 0;
const fresh = ({ on = true, trusted = {} } = {}) => {
  const env = { CROSS_CLAUDE_CONFIG_DIR: path.join(ROOT, `c${++n}`), CROSS_CLAUDE_STATE_DIR: path.join(ROOT, `s${n}`) };
  fs.mkdirSync(env.CROSS_CLAUDE_CONFIG_DIR);
  if (on) fs.writeFileSync(r.rosterSwitch(env), "x");
  if (trusted) t.writeTrusted(trusted, env);
  return env;
};
const apply = (env, text, now) => r.applyRoster(text, t.loadLocalTrusted(env).out, { env, now });
const notes = (env, now) => r.rosterNotes({ env, now }).join(" ");
const msg = (env, from, key, channel) =>
  t.verifyEnvelope(t.signEnvelope({ from_key: from, from_instance: from, channel, body: "x" }, key.priv.export({ type: "pkcs8", format: "pem" })), { channel, trusted: t.loadTrusted(env), nonceStore: null });

console.log("The list itself");
ok(r.readRoster(sign(list(1, two))).list?.members.size === 2, "a good list is read");
const bad = {
  "signed by another key": sign(list(1, two), K.ann.priv),
  "another prefix, correctly signed": sign(list(1, two), LIST.priv, "ccsig1"), "a later kind of list": sign(list(1, two), LIST.priv, "ccroster2"),
  "changed after signing": sign(list(1, two)).replace(/\.(.)/, (m, c) => `.${c === "e" ? "f" : "e"}`),
  "signature cut off": sign(list(1, two)).split(".").slice(0, 2).join("."),
  "no version": sign(list(undefined, two)), "version 0": sign(list(0, two)), "version as text": sign(list("2", two)),
  "expires before it was issued": sign(list(1, two, { expires: date(-1) })),
  "valid for 91 days": sign(list(1, two, { expires: date(91) })),
  "51 people": sign(list(1, Array.from({ length: 51 }, (_, i) => [`p${i}`, pair().pub]))),
  "an id twice": sign(list(1, [["ann-pc", K.ann.pub], ["ann-pc", K.ben.pub]])),
  "a key twice": sign(list(1, [["ann-pc", K.ann.pub], ["ben-mac", K.ann.pub]])),
  "a bad id": sign(list(1, [["Ann PC", K.ann.pub]])), "a bad key": sign(list(1, [["ann-pc", "AAAA"]])),
  "members as an object": sign(list(1, { "ann-pc": K.ann.pub })), empty: "", "not text": null,
};
for (const [label, text] of Object.entries(bad)) ok(!!r.readRoster(text).why, `refused: ${label}`);
ok(!!r.readRoster(sign(list(1, two)), "").why, "with no list key built in, nothing is accepted");
ok(/export const ROSTER_PUB = "([^"]*)";/.exec(src)[1] !== LIST.pub, "the test key is not the built-in one");
ok(r.readRoster(sign(list(1, two, { expires: date(90) }))).list && r.readRoster(sign(list(1, Array.from({ length: 50 }, (_, i) => [`p${i}`, pair().pub])))).list, "90 days and 50 people are allowed");

console.log("Newer, older, expired");
let env = fresh();
ok(apply(env, sign(list(5, two))).line === "Team list updated: added ann-pc, ben-mac.", "the first list says who was added");
ok(apply(env, sign(list(5, two))).changed === false, "the same list again changes nothing");
ok(/same version/.test(apply(env, sign(list(5, [two[0]]))).why), "same version with other content is refused");
ok(/older/.test(apply(env, sign(list(4, [two[0]]))).why), "an older list is refused");
ok(t.loadTrusted(env)["ben-mac"] !== undefined, "and the stored one is still used");
const up = apply(env, sign(list(6, [["ann-pc", K.r.pub], ["cara-mac", K.cara.pub]])));
ok(up.line === "Team list updated: added cara-mac; removed ben-mac; new key for ann-pc.", "a newer one says who was added, removed, changed", up.line);
ok(!t.loadTrusted(env)["ben-mac"], "a removed person is no longer trusted");
env = fresh();
apply(env, sign(list(1, two, { expires: date(10) })));
ok(notes(env) === "" && /expired/.test(notes(env, Date.now() + 11 * DAY)), "after it expires, the session says so");
ok(r.rosterNow({}, { env, now: Date.now() + 11 * DAY }).entries.size === 0, "and nobody in it counts");
ok(/expired/.test(apply(fresh(), sign(list(1, two, { issued: date(-20), expires: date(-1) }))).why), "an expired list is not taken");
ok(/older/.test(r.applyRoster(sign(list(1, two)), {}, { env: (() => { const e = fresh(); apply(e, sign(list(9, two, { expires: date(1) }))); return e; })(), now: Date.now() + 3 * DAY }).why), "an old list can't come back after the newer one expired");
ok(!!apply(fresh(), sign(list(1, two, { issued: date(40), expires: date(120) }))).why, "a list dated in the future to last longer is refused");
env = fresh();
apply(env, sign(list(1, two)));
fs.writeFileSync(r.rosterPath(env), sign(list(1, [...two, ["cara-mac", K.cara.pub]]), K.cara.priv));
ok(!t.loadTrusted(env)["cara-mac"] && !t.loadTrusted(env)["ann-pc"] && /can't be used/.test(notes(env)), "a list edited on disk is worth nothing, and the session says so");

console.log("What someone in the list may do");
env = fresh();
apply(env, sign(list(1, two, { tier: "full", channels: ["general"] })));
const ann = t.loadTrusted(env)["ann-pc"];
ok(ann.tier === "teammate" && ann.channels.join() === "team-syb,team-*", "always a teammate in team rooms, whatever the list says");
ok(msg(env, "ann-pc", K.ann, "team-new-room").ok && msg(env, "ann-pc", K.ann, "team-syb").ok, "their messages arrive in team rooms");
ok(msg(env, "ann-pc", K.ann, "general").reason === "out_of_scope" && msg(env, "ann-pc", K.ann, "dm-ben-mac").reason === "out_of_scope", "and nowhere else");
ok(msg(env, "ann-pc", K.ben, "team-syb").reason === "bad_sig", "a colleague can't write in someone else's name");

console.log("This computer's own entries");
const local = (o) => ({ "r-mac": o });
const mate = { pub: K.r.pub, tier: "teammate", channels: ["team-syb"] };
const withR = sign(list(1, [...two, ["r-mac", K.r.pub]], { expires: date(10) }));
env = fresh({ trusted: local(mate) });
const file = fs.readFileSync(t.trustedPath(env), "utf-8");
ok(msg(env, "r-mac", K.r, "team-new-room").reason === "out_of_scope", "before the list: only the local channel");
apply(env, withR);
ok(msg(env, "r-mac", K.r, "team-new-room").ok && msg(env, "r-mac", K.r, "team-syb").ok, "same id and key: also accepted in a new team room");
ok(msg(env, "r-mac", K.r, "general").reason === "out_of_scope" && msg(env, "r-mac", K.r, "dm-ann-pc").reason === "out_of_scope", "but not in general or direct messages");
ok(fs.readFileSync(t.trustedPath(env), "utf-8") === file, "trusted_keys.json is not touched");
fs.writeFileSync(r.rosterPath(env), sign(list(1, [...two, ["r-mac", K.r.pub]], { issued: date(-30), expires: date(-1) })));
ok(msg(env, "r-mac", K.r, "team-new-room").reason === "out_of_scope" && msg(env, "r-mac", K.r, "team-syb").ok, "list expired: only the local channel again");
env = fresh({ trusted: local(mate) });
apply(env, sign(list(1, [["r-mac", K.cara.pub]])));
ok(msg(env, "r-mac", K.cara, "team-syb").reason === "bad_sig" && msg(env, "r-mac", K.r, "team-syb").ok && msg(env, "r-mac", K.r, "team-new-room").reason === "out_of_scope", "same id, other key: the local one is used, unchanged");
ok(/different key for r-mac/.test(notes(env)), "and the session says so");
env = fresh({ trusted: local(K.r.pub) });
const full = JSON.stringify(t.loadTrusted(env)["r-mac"]);
apply(env, withR);
ok(full.includes('"full"') && JSON.stringify(t.loadTrusted(env)["r-mac"]) === full && !!t.loadTrusted(env)["ann-pc"], "a full-trust entry stays exactly as it was");
ok(/belongs to someone else/.test(apply(fresh({ trusted: { other: K.ann.pub } }), sign(list(1, two))).why), "a listed key that is someone else's here: the whole list is refused");

console.log("Missing and damaged files");
env = fresh({ trusted: null });
apply(env, sign(list(1, two)));
ok(msg(env, "ann-pc", K.ann, "team-syb").ok, "no trusted_keys.json: the list works on its own");
const damaged = { damaged: "{oops", empty: "", "a list": "[]", text: '"x"' };
for (const [label, content] of Object.entries(damaged)) {
  fs.writeFileSync(t.trustedPath(env), content);
  ok(Object.keys(t.loadTrusted(env)).length === 0 && /damaged/.test(notes(env)), `trusted_keys.json is ${label}: nobody is trusted, and the session says so`);
}
fs.writeFileSync(t.trustedPath(env), "{}");
ok(!!t.loadTrusted(env)["ann-pc"], "a valid file with nobody in it: the list works");
fs.rmSync(t.trustedPath(env));
fs.mkdirSync(t.trustedPath(env));
ok(Object.keys(t.loadTrusted(env)).length === 0, "trusted_keys.json can't be read: nobody is trusted");

console.log("Blocks");
const cli = (e, ...a) => spawnSync(process.execPath, [path.join(COPY, "bridge", "cc-bridge-keys.mjs"), ...a], { env: { PATH: process.env.PATH, ...(process.env.NODE_OPTIONS && { NODE_OPTIONS: process.env.NODE_OPTIONS }), HOME: ROOT, ...e }, encoding: "utf8" });
env = fresh({ trusted: local(mate) });
apply(env, withR);
ok(cli(env, "untrust", "ann-pc").status === 0 && !t.loadTrusted(env)["ann-pc"] && !!t.loadTrusted(env)["ben-mac"], "untrust works on someone who is only in the list");
apply(env, sign(list(2, two)));
ok(!t.loadTrusted(env)["ann-pc"], "a newer list doesn't bring them back");
apply(env, sign(list(3, [["ann-new", K.ann.pub], two[1]])));
ok(!t.loadTrusted(env)["ann-new"], "nor under another id with the same key");
apply(env, sign(list(4, [["ann-pc", K.cara.pub], two[1]])));
ok(!t.loadTrusted(env)["ann-pc"], "nor under the same id with another key");
cli(env, "untrust", "r-mac");
ok(!t.loadTrusted(env)["r-mac"] && !t.loadTrustedRaw(env)["r-mac"], "untrust still removes a local entry");
apply(env, sign(list(5, [...two, ["r-mac", K.r.pub]])));
ok(!t.loadTrusted(env)["r-mac"], "and the list doesn't bring that one back either");
ok(cli(env, "trust", "ann-pc", K.ann.pub, "--teammate", "--channels", "team-syb").status === 0 && !!t.loadTrusted(env)["ann-pc"] && !t.loadTrusted(env)["r-mac"], "only an explicit trust lifts a block, and only that one");
fs.writeFileSync(t.blocksPath(env), "{oops");
ok(!t.loadTrusted(env)["ben-mac"] && !!t.loadTrusted(env)["ann-pc"] && /blocked people.*damaged/.test(notes(env)), "damaged block file: the list is not used, local entries are, and the session says so");
ok(cli(env, "untrust", "ben-mac").status === 1, "and untrust refuses to overwrite it");

console.log("Switched off, as on R's computers");
for (const trusted of [null, local(K.r.pub)]) {
  env = fresh({ on: false, trusted });
  apply(env, withR);
  const all = Object.keys(t.loadTrusted(env)).join();
  ok(all === (trusted ? "r-mac" : "") && notes(env) === "", `the list is ignored ${trusted ? "with" : "without"} a trust file`, all);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed || passed < 66 ? 1 : 0);
