#!/usr/bin/env node
// The one command a teammate runs so the cross-Claude bridge loads in every normal Claude Code start.
//   node bridge/setup.mjs [--identity ID] [--channel team-x] [--only DIR]
//   node bridge/setup.mjs --uninstall
// --only DIR (test runs): stop unless DIR is exactly the Claude folder that would be changed.
// Safe to run again. Never creates, reads out or changes a key or trusted_keys.json, and prints no secrets.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { assertId, configDir, resolveHome } from "./trust.mjs";
import { rosterSwitch } from "./roster.mjs";
import { isTeamRoom } from "../scope-match.mjs";

const WIN = process.platform === "win32";
const slashes = (p) => p.split("\\").join("/");
const REPO = slashes(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const SERVER = "cross-claude-bridge";
const GUARD = "teammate-turn-guard.py";

export function pickIdentity(names, wanted) {
  if (wanted) {
    if (names.includes(wanted)) return wanted;
    throw new Error(`No key named "${wanted}" on this computer. Tell R.`);
  }
  if (names.length === 1) return names[0];
  if (names.length === 0) throw new Error("This computer has no bridge key yet. Tell R, and security-guard will set one up.");
  throw new Error(`This computer has several bridge keys (${names.join(", ")}). Run again with --identity <name>.`);
}

export const bridgeEnv = (identity, channel) => ({
  BRIDGE_IDENTITY: identity, BRIDGE_INSTANCE: identity, BRIDGE_CHANNEL: channel, BRIDGE_NO_INBOX: "1", BRIDGE_DELIVERY: "hook",
});

export function hookEntries(repo) {
  const cmd = (event, extra) => ({ type: "command", command: "node", args: [`${repo}/bridge/session-hook.mjs`, event], ...extra });
  // asyncRewake: runs in the background and wakes Claude when a message comes. The timeout is a week.
  const wait = () => cmd("wait", { asyncRewake: true, timeout: 604800 });
  return {
    SessionStart: { hooks: [cmd("start", { timeout: 20 }), wait()] },
    UserPromptSubmit: { hooks: [cmd("prompt", { timeout: 10 })] },
    UserPromptExpansion: { hooks: [cmd("expand", { timeout: 10 })] },
    Stop: { hooks: [wait()] },
  };
}

const strings = (h) => [h?.command, ...(Array.isArray(h?.args) ? h.args : [])].filter((x) => typeof x === "string").map(slashes);
export const isOurs = (h) => strings(h).some((x) => x.endsWith("/bridge/session-hook.mjs"));
const hasGuard = (settings) =>
  (settings.hooks?.PreToolUse ?? []).some(
    (g) => ["*", "", undefined].includes(g.matcher) && (g.hooks ?? []).some((h) => strings(h).some((x) => x.includes(GUARD)))
  );

// Copy of settings without our hooks. Everything the user wrote stays as it was.
export function removeOurs(settings) {
  const s = structuredClone(settings);
  if (s.hooks === undefined) return s;
  const bad = () => new Error("settings.json has a hooks section this tool does not understand");
  if (!s.hooks || typeof s.hooks !== "object" || Array.isArray(s.hooks)) throw bad();
  for (const [event, groups] of Object.entries(s.hooks)) {
    if (!Array.isArray(groups)) throw bad();
    const kept = [];
    for (const g of groups) {
      if (!Array.isArray(g?.hooks) || !g.hooks.some(isOurs)) {
        kept.push(g);
        continue;
      }
      const rest = g.hooks.filter((h) => !isOurs(h));
      if (rest.length) kept.push({ ...g, hooks: rest });
    }
    if (kept.length || !groups.length) s.hooks[event] = kept;
    else delete s.hooks[event];
  }
  if (!Object.keys(s.hooks).length && Object.keys(settings.hooks).length) delete s.hooks;
  return s;
}

export function mergeSettings(settings, entries, guardCommand) {
  const s = removeOurs(settings);
  s.hooks ??= {};
  for (const [event, group] of Object.entries(entries)) s.hooks[event] = [...(s.hooks[event] ?? []), group];
  if (guardCommand && !hasGuard(s)) {
    s.hooks.PreToolUse = [...(s.hooks.PreToolUse ?? []), { matcher: "*", hooks: [{ type: "command", command: guardCommand }] }];
  }
  return s;
}

export const quoteArg = (a, win = WIN) => (win && (a === "" || /\s/.test(a)) ? `"${a}"` : a);

// R's own computers run Claude on managed settings (the claude-optimization repo), so this tool never touches a real
// Claude folder there. The home comes from the OS account, so setting HOME does not get around it.
export function managedFolder(dir, realHome = os.userInfo().homedir) {
  // A folder that does not exist yet is resolved through its parent.
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      const up = path.dirname(path.resolve(p));
      return up === path.resolve(p) ? up : path.join(real(up), path.basename(p));
    }
  };
  if (!fs.existsSync(path.join(realHome, "Projects", "claude-optimization"))) return false;
  const inHome = (d) => path.dirname(d) === real(realHome) && path.basename(d).startsWith(".claude");
  // Both where it really is and where it is named: ~/.claude-x may itself be a link to somewhere else.
  const named = path.resolve(dir);
  return inHome(real(named)) || inHome(path.join(real(path.dirname(named)), path.basename(named)));
}

const say = (s) => process.stdout.write(`${s}\n`);
class Stop extends Error {}
const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args.map((a) => quoteArg(a)), { shell: WIN, encoding: "utf8", timeout: 120000, ...opts });

function writeJson(file, obj) {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

function readSettings(file) {
  let st = null;
  try {
    st = fs.lstatSync(file);
  } catch {
    return {};
  }
  if (st.isSymbolicLink()) {
    throw new Stop("This computer's Claude settings are managed somewhere else, so nothing was changed.");
  }
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "") || "{}");
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("not an object");
    return s;
  } catch (e) {
    throw new Stop(`Could not read ${file} (${e.message}). Nothing was changed.`);
  }
}

function findPython() {
  for (const py of ["python3", "python", "py"]) {
    const r = run(py, ["--version"]);
    if (r.status === 0 && /Python 3/.test(`${r.stdout}${r.stderr}`)) return py;
  }
  throw new Stop("Python 3 is missing, and the safety guard needs it. Nothing was changed. Tell R.");
}

function main(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    if (i === -1) return null;
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Stop(`${name} needs a value.`);
    return argv[i + 1];
  };
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(resolveHome(), ".claude");
  const settingsFile = path.join(dir, "settings.json");
  const command = path.join(dir, "commands", "bridge.md");
  const only = opt("--only");
  if (only && path.resolve(only) !== path.resolve(dir)) throw new Stop(`Stopped: this would change ${dir}, not ${only}. Nothing was changed.`);
  if (managedFolder(dir)) throw new Stop("This computer's Claude settings are managed somewhere else, so nothing was changed.");
  const settings = readSettings(settingsFile);

  if (argv.includes("--uninstall")) {
    const cleaned = removeOurs(settings);
    run("claude", ["mcp", "remove", "--scope", "user", SERVER]);
    if (fs.existsSync(settingsFile)) writeJson(settingsFile, cleaned);
    fs.rmSync(command, { force: true });
    fs.rmSync(rosterSwitch(), { force: true });
    say("The bridge no longer starts with Claude. Your key and the safety guard were left alone.");
    return;
  }

  // Everything that can fail is checked before anything is changed.
  let keys = [];
  try {
    keys = fs.readdirSync(path.join(configDir(), "identity")).filter((n) => n.endsWith(".pem")).map((n) => n.slice(0, -4));
  } catch {}
  const identity = assertId(pickIdentity(keys, opt("--identity")));
  const channel = opt("--channel") ?? "team-syb";
  if (!isTeamRoom(channel)) throw new Stop(`"${channel}" is not a team channel name.`);
  if (!fs.existsSync(`${REPO}/node_modules/@modelcontextprotocol/sdk`)) {
    say("Installing the bridge's files...");
    if (run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: REPO, stdio: "inherit" }).status !== 0) throw new Stop("Could not install the bridge's files.");
  }
  const py = findPython();
  const test = run(py, [`${REPO}/hooks/teammate-guard-selftest.py`]);
  if (!`${test.stdout}${test.stderr}`.includes("SELFTEST: 4/4 passed") || test.status !== 0) {
    throw new Stop("The safety guard is missing or did not pass its self-test, so nothing was changed. Tell R.");
  }
  const merged = mergeSettings(settings, hookEntries(REPO), `${py} "${REPO}/hooks/${GUARD}"`);

  const env = bridgeEnv(identity, channel);
  const script = `${REPO}/bridge/cross-claude-bridge.mjs`;
  run("claude", ["mcp", "remove", "--scope", "user", SERVER]);
  const add = run("claude", ["mcp", "add", "--scope", "user", SERVER, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "--", "node", script]);
  if (add.error || add.status !== 0) throw new Stop(`Claude would not register the bridge: ${add.error?.message ?? add.stderr.trim()}`);

  fs.mkdirSync(path.dirname(command), { recursive: true });
  const backup = `${settingsFile}.before-bridge`;
  if (fs.existsSync(settingsFile) && !fs.existsSync(backup)) fs.copyFileSync(settingsFile, backup);
  writeJson(settingsFile, merged);
  fs.writeFileSync(rosterSwitch(), "The signed team list is used on this computer. Written by bridge/setup.mjs.\n", { mode: 0o600 });
  // Only seen if the hooks did not load, because session-hook.mjs answers /bridge first.
  fs.writeFileSync(
    command,
    "---\ndescription: Is the cross-Claude bridge connected?\n---\n" +
      "The bridge check did not run. Tell the user exactly this: Cross-Claude bridge: NOT CONNECTED. Its startup hooks are not loaded. Close Claude, start it again, and type /bridge. If it still says this, tell R.\n"
  );
  // The old long start command keeps working, on the new delivery.
  if (fs.existsSync(`${REPO}/teammate-mcp.json`)) {
    writeJson(`${REPO}/teammate-mcp.json`, { mcpServers: { [SERVER]: { command: "node", args: [script], env } } });
  }

  say(`Changed in ${slashes(settingsFile)}${fs.existsSync(backup) ? " (original saved next to it as settings.json.before-bridge)" : ""}:`);
  for (const [event, groups] of Object.entries(merged.hooks)) {
    for (const h of groups.flatMap((g) => g.hooks ?? [])) {
      if (isOurs(h)) say(`  ${event}: node ${h.args.join(" ")}`);
      else if (strings(h).some((x) => x.includes(GUARD))) say(`  ${event}: safety guard${hasGuard(settings) ? " (already there)" : ""}: ${h.command}`);
    }
  }
  say("To undo: node " + `${REPO}/bridge/setup.mjs --uninstall`);
  say("");
  say(`Done. The bridge is set up as ${identity} on #${channel}.`);
  say("Close Claude and start it the normal way. The first line will say if the bridge is connected.");
  say("To check any time, type /bridge");
}

const direct = () => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (direct()) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}
