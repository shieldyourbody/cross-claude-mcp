// Tells a sender whose Claude has been shown a message. Shown is not read, and never agreement to anything.
// Pure text from the server's rows, so no model guesses at it.
// row: {instance_id, shown, updated_at, status}, for one message. Someone who hasn't been in the room for a week no longer counts:
// the server keeps messages for a week.
import { isInstanceName } from "../scope-match.mjs";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Postgres rows arrive as ISO text, SQLite rows as "YYYY-MM-DD HH:MM:SS" in UTC.
export const rowTime = (s) => {
  const t = String(s ?? "");
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t) ? `${t.replace(" ", "T")}Z` : t);
};

// A name that isn't a plain session name is never repeated: this text reaches Claude without the marks a message gets.
export function sortSeen(rows, self, now = Date.now()) {
  const others = (rows ?? []).filter((r) => isInstanceName(r.instance_id) && r.instance_id !== self && now - rowTime(r.updated_at) < WEEK_MS);
  const has = (r) => r.shown === true;
  return {
    seen: others.filter(has).map((r) => r.instance_id),
    waiting: others.filter((r) => !has(r) && r.status === "online").map((r) => r.instance_id),
    closed: others.filter((r) => !has(r) && r.status !== "online").map((r) => r.instance_id),
  };
}

export function describeSeen({ seen, waiting, closed }, channel) {
  if (!seen.length && !waiting.length && !closed.length) {
    return `Nobody else is known to be in #${channel} yet (or their bridge is too old to say). Tell the user.`;
  }
  const out = [];
  if (seen.length) out.push(`Shown to ${seen.join(", ")}.`);
  if (waiting.length) out.push(`Not shown yet to ${waiting.join(", ")}: Claude is open there, but busy or paused.`);
  if (closed.length) out.push(`Not shown yet to ${closed.join(", ")}: Claude looks closed there. It arrives when they open it, up to 7 days from now.`);
  if (waiting.length || closed.length) out.push("Tell the user who hasn't been shown it. For something urgent, suggest another way to reach them.");
  return out.join(" ");
}
