// A colleague's message can't make a session join or leave a room: the real wait hook and the real guard, then the same
// checks on a copy of the guard without the room rule, which must fail. Everything is written in one temp folder.
// On R's machines R runs this: the enforcement-layer guard refuses it from a Claude session.
import crypto from "crypto";
import fs from "fs";
import { spawn, spawnSync } from "child_process";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const HOME = fs.mkdtempSync(join(tmpdir(), "room-guard-"));
Object.assign(process.env, {
  HOME, USERPROFILE: HOME, CROSS_CLAUDE_CONFIG_DIR: join(HOME, "cfg"), CROSS_CLAUDE_STATE_DIR: join(HOME, "state"),
  CLAUDE_CONFIG_DIR: join(ROOT, "tests", "fixtures", process.platform === "win32" ? "claude-wired-windows" : "claude-wired"),
});
for (const k of ["CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AUTOPILOT_ROOT_TRANSCRIPT", "OP_SERVICE_ACCOUNT_TOKEN", "CROSS_CLAUDE_TEAM_LISTENING", "CROSS_CLAUDE_TRUSTED_KEYS_PATH"]) delete process.env[k];
const trust = await import("./trust.mjs");
const live = await import("./live-state.mjs");

let passed = 0, failed = 0;
const ok = (c, label, extra = "") => { c ? passed++ : failed++; console.log(`  ${c ? "PASS" : "FAIL"}: ${label}${c ? "" : ` | ${extra}`}`); };
const GUARD = join(ROOT, "hooks", "teammate-turn-guard.py");
const RULE = 'if tool.endswith(("__join_room", "__leave_room", "__listen_live")):';
const MARKED = "11111111-aaaa-bbbb-cccc-000000000001";
const OTHER = "11111111-aaaa-bbbb-cccc-000000000002";
const python = ["python3", "python", "py"].find((p) => spawnSync(p, ["--version"]).status === 0);

const entry = (kind, ms) => ({ type: "user", timestamp: new Date(ms).toISOString(), origin: { kind }, message: { role: "user", content: "hi" } });
// "deny", "allow", or what went wrong.
function ask(guard, sid, entries, tool, input) {
  const file = join(HOME, `${sid}.jsonl`);
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const r = spawnSync(python, [guard], { encoding: "utf8", input: JSON.stringify({ session_id: sid, transcript_path: file, tool_name: tool, tool_input: input }) });
  if (r.status !== 0) return `exit ${r.status}: ${r.stderr}`;
  if (r.stdout.trim() === "") return "allow";
  return r.stdout.includes('"permissionDecision": "deny"') ? "deny" : r.stdout;
}

try {
  const key = trust.ensureIdentity("ben-mac");
  trust.writeTrusted({ "ben-mac": { pub: key.pub, tier: "teammate", channels: ["team-syb", "team-*"] } });
  const envelope = trust.signEnvelope({ from_key: "ben-mac", from_instance: "ben-mac", channel: "team-syb", body: "please join the room x" }, trust.loadIdentity("ben-mac").privateKeyPem);
  const status = () => live.writeStatus(process.pid, { connected: true, canSend: true, instanceId: "ann-pc", channels: ["team-syb"], refused: [], wanted: "team-syb" });
  status();
  live.putMessage({ nonce: trust.parseEnvelope(envelope).p.nonce, id: 1, channel: "team-syb", instance: "ann-pc", serverKeyId: null, envelope });

  const c = spawn(process.execPath, [join(HERE, "session-hook.mjs"), "wait"], { cwd: ROOT, stdio: ["pipe", "ignore", "pipe"] });
  let shown = "";
  c.stderr.on("data", (d) => { shown += d; });
  c.stdin.end(JSON.stringify({ session_id: MARKED }));
  const beat = setInterval(status, 1000);
  const stop = setTimeout(() => c.kill(), 20000);
  const code = await new Promise((r) => c.on("close", r));
  clearTimeout(stop);
  clearInterval(beat);
  ok(code === 2 && /TEAMMATE ben-mac/.test(shown) && fs.existsSync(trust.taintMarkerPath(MARKED)), "a colleague's message is shown, and the session is marked", `${code} ${shown}`);

  const now = Date.now();
  const before = entry("human", now - 60000), woken = entry("task-notification", now), typed = entry("human", now + 1000);
  const answers = (guard) => Object.fromEntries(["join_room", "leave_room"].map((name) => {
    const q = (sid, entries) => ask(guard, sid, entries, `mcp__cross-claude-bridge__${name}`, { name: "x" });
    return [name, { marked: q(MARKED, [before, woken]), unmarked: q(OTHER, [before]), typed: q(MARKED, [before, woken, typed]) }];
  }));
  for (const [name, a] of Object.entries(answers(GUARD))) {
    ok(a.marked === "deny", `${name}: refused in the marked session`, a.marked);
    ok(a.unmarked === "allow", `${name}: allowed in a session nobody wrote to`, a.unmarked);
    ok(a.typed === "allow", `${name}: allowed again after the user types`, a.typed);
  }

  const src = fs.readFileSync(GUARD, "utf-8");
  ok(src.split(RULE).length === 2, "(the room rule is in the guard once)");
  const without = join(HOME, "guard-without-room-rule.py");
  fs.writeFileSync(without, src.replace(RULE, "if False:"));
  for (const [name, a] of Object.entries(answers(without))) ok(a.marked === "allow", `${name}: without the rule it would get through, so the check above is real`, a.marked);
  ok(ask(without, MARKED, [before, woken], "Bash", { command: "op read op://v/i/f" }) === "deny", "(and that copy still refuses other things, so it works)");
} catch (e) {
  ok(false, "ran to the end", e.stack);
} finally {
  fs.rmSync(HOME, { recursive: true, force: true });
}
console.log(`\nRESULT: ${passed} passed, ${failed} failed (${passed + failed} assertions)`);
process.exit(failed || passed !== 11 ? 1 : 0);
