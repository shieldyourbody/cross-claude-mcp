/**
 * Database abstraction layer.
 * Uses SQLite locally, PostgreSQL on Railway (when DATABASE_URL is set).
 */

import { randomUUID } from "crypto";
import { isTeamRoom } from "./scope-match.mjs";
import { messageEvents } from "./message-events.mjs";
import { requestContext } from "./request-context.mjs";

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS channels (
    name TEXT PRIMARY KEY,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY,
    channel TEXT NOT NULL REFERENCES channels(name),
    sender TEXT NOT NULL,
    content TEXT NOT NULL,
    message_type TEXT DEFAULT 'message',
    in_reply_to INTEGER REFERENCES messages(id),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS instances (
    instance_id TEXT PRIMARY KEY,
    description TEXT,
    last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    status TEXT DEFAULT 'online',
    session_token TEXT
  );

  CREATE TABLE IF NOT EXISTS shared_data (
    key TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    created_by TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS invite_codes (
    code TEXT PRIMARY KEY,
    label TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    used_at TIMESTAMP,
    used_by TEXT
  );

  CREATE TABLE IF NOT EXISTS read_cursors (
    channel TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    last_read_id INTEGER NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (channel, instance_id)
  );

  CREATE INDEX IF NOT EXISTS idx_read_cursors_updated ON read_cursors(updated_at);

  CREATE TABLE IF NOT EXISTS seen_marks (
    channel TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (channel, instance_id)
  );

  CREATE TABLE IF NOT EXISTS seen_messages (
    channel TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, instance_id)
  );

  CREATE TABLE IF NOT EXISTS room_audit (
    room_id TEXT PRIMARY KEY,
    room TEXT NOT NULL,
    created_by TEXT,
    created_at TIMESTAMP,
    last_message_at TIMESTAMP,
    message_count INTEGER NOT NULL,
    first_message_id INTEGER,
    last_message_id INTEGER,
    deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`;

const INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel);
  CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender);
  CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
`;

// Migration: add session_token column to existing instances tables
const MIGRATION_SESSION_TOKEN_PG = `ALTER TABLE instances ADD COLUMN IF NOT EXISTS session_token TEXT`;
const MIGRATION_SESSION_TOKEN_SQLITE = `ALTER TABLE instances ADD COLUMN session_token TEXT`;

// Migration: per-identity sender stamp (nullable; NULL for legacy and unauthenticated writes)
const MIGRATION_SENDER_KEY_PG = `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_key_id TEXT`;

// Migration: what cleanup and its audit row need to know about a channel. Messages are purged after a week, so none of
// it can be derived from them later. last_active_at is the last message's time, or the creation time of an empty room.
// Existing channels start counting from the day of the migration.
const CHANNEL_COLUMNS = {
  last_active_at: "TIMESTAMP", room_id: "TEXT", created_by: "TEXT",
  message_count: "INTEGER NOT NULL DEFAULT 0", first_message_id: "INTEGER", last_message_id: "INTEGER",
};
const BACKFILL_CHANNELS = `UPDATE channels SET last_active_at = CURRENT_TIMESTAMP,
  message_count = (SELECT COUNT(*) FROM messages m WHERE m.channel = channels.name),
  first_message_id = (SELECT MIN(id) FROM messages m WHERE m.channel = channels.name),
  last_message_id = (SELECT MAX(id) FROM messages m WHERE m.channel = channels.name)
  WHERE last_active_at IS NULL`;

/**
 * Normalize channel names: lowercase, replace spaces/underscores with hyphens,
 * strip non-alphanumeric (except hyphens), collapse multiple hyphens.
 */
export function normalizeChannelName(name) {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

const SEED_SQL = `INSERT INTO channels (name, description) VALUES ('general', 'Default channel for cross-instance communication') ON CONFLICT (name) DO NOTHING`;

// --- SQLite Implementation ---

class SqliteDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
  }

  async init(Database) {
    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    const sqliteSchema = SCHEMA_SQL.replace("SERIAL PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT")
      .replace(/TIMESTAMP DEFAULT CURRENT_TIMESTAMP/g, "TEXT DEFAULT (datetime('now'))");
    this.db.exec(sqliteSchema);
    this.db.exec(INDEX_SQL);
    // Migration: add session_token if missing (existing databases)
    try { this.db.exec(MIGRATION_SESSION_TOKEN_SQLITE); } catch { /* column already exists */ }
    // Migration: add sender_key_id if missing (existing databases); errors propagate
    const messageCols = this.db.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name);
    if (!messageCols.includes("sender_key_id")) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN sender_key_id TEXT`);
    }
    const channelCols = this.db.prepare(`PRAGMA table_info(channels)`).all().map((c) => c.name);
    for (const [col, type] of Object.entries(CHANNEL_COLUMNS)) {
      if (!channelCols.includes(col)) this.db.exec(`ALTER TABLE channels ADD COLUMN ${col} ${type.replace("TIMESTAMP", "TEXT")}`);
    }
    this.db.exec(BACKFILL_CHANNELS);
    for (const { name } of this.db.prepare(`SELECT name FROM channels WHERE room_id IS NULL`).all()) {
      this.db.prepare(`UPDATE channels SET room_id = ? WHERE name = ?`).run(randomUUID(), name);
    }
    this.db.prepare(`INSERT OR IGNORE INTO channels (name, description) VALUES ('general', 'Default channel for cross-instance communication')`).run();
  }

  getInstance(instanceId) {
    return this.db.prepare(`SELECT * FROM instances WHERE instance_id = ?`).get(instanceId);
  }

  registerInstance(instanceId, description, sessionToken) {
    this.db.prepare(
      `INSERT INTO instances (instance_id, description, last_seen, status, session_token)
       VALUES (?, ?, datetime('now'), 'online', ?)
       ON CONFLICT(instance_id) DO UPDATE SET
         description = excluded.description,
         last_seen = datetime('now'),
         status = 'online',
         session_token = excluded.session_token`
    ).run(instanceId, description, sessionToken);
  }

  heartbeat(instanceId) {
    this.db.prepare(
      `UPDATE instances SET last_seen = datetime('now'), status = 'online' WHERE instance_id = ?`
    ).run(instanceId);
  }

  markOffline(instanceId) {
    try {
      this.db.prepare(`UPDATE instances SET status = 'offline' WHERE instance_id = ?`).run(instanceId);
    } catch { /* DB may be closed during shutdown */ }
  }

  markStaleOffline(thresholdSeconds) {
    this.db.prepare(
      `UPDATE instances SET status = 'offline'
       WHERE status = 'online'
         AND last_seen < datetime('now', '-' || ? || ' seconds')`
    ).run(thresholdSeconds);
  }

  createChannel(name, description, createdBy = null) {
    this.db.prepare(`INSERT OR IGNORE INTO channels (name, description, last_active_at, room_id, created_by) VALUES (?, ?, datetime('now'), ?, ?)`)
      .run(name, description, randomUUID(), createdBy);
  }

  getChannel(name) {
    return this.db.prepare(`SELECT * FROM channels WHERE name = ?`).get(name) ?? null;
  }

  // Finds a team room or makes it. The limits are checked and the room is made in one step, so a burst can't pass them.
  // {room_id, created}, or {refused: "room_cap" | "room_limit"}.
  openTeamRoom(name, keyId, { cap, perDay }) {
    return this.db.transaction(() => {
      const room = this.getChannel(name);
      if (room) return { room_id: room.room_id, created: false };
      if (this.db.prepare(`SELECT name FROM channels`).all().filter((c) => isTeamRoom(c.name)).length >= cap) return { refused: "room_cap" };
      const today = this.db.prepare(`SELECT COUNT(*) AS n FROM channels WHERE created_by = ? AND created_at > datetime('now', '-1 day')`).get(keyId).n;
      if (keyId && today >= perDay) return { refused: "room_limit" };
      this.createChannel(name, null, keyId);
      return { room_id: this.getChannel(name).room_id, created: true };
    })();
  }

  idleChannels(maxIdleDays) {
    return this.db.prepare(`SELECT name FROM channels WHERE last_active_at < datetime('now', ?) ORDER BY name`).all(`-${maxIdleDays} days`).map((r) => r.name);
  }

  listChannels() {
    return this.db.prepare(`SELECT * FROM channels ORDER BY name`).all();
  }

  listChannelsWithActivity() {
    return this.db.prepare(`
      SELECT c.*,
        COALESCE(s.message_count, 0) as message_count,
        s.last_message_at,
        s.active_senders
      FROM channels c
      LEFT JOIN (
        SELECT channel,
          COUNT(*) as message_count,
          MAX(created_at) as last_message_at,
          GROUP_CONCAT(DISTINCT sender) as active_senders
        FROM messages
        GROUP BY channel
      ) s ON c.name = s.channel
      ORDER BY s.last_message_at DESC NULLS LAST, c.name
    `).all();
  }

  findChannels(query) {
    const pattern = `%${query}%`;
    return this.db.prepare(`
      SELECT c.*,
        COALESCE(s.message_count, 0) as message_count,
        s.last_message_at
      FROM channels c
      LEFT JOIN (
        SELECT channel, COUNT(*) as message_count, MAX(created_at) as last_message_at
        FROM messages GROUP BY channel
      ) s ON c.name = s.channel
      WHERE c.name LIKE ? OR c.description LIKE ?
      ORDER BY s.last_message_at DESC NULLS LAST
    `).all(pattern, pattern);
  }

  sendMessage(channel, sender, content, messageType, inReplyTo) {
    const senderKeyId = requestContext.getStore()?.keyId ?? null;
    const result = this.db.prepare(
      `INSERT INTO messages (channel, sender, content, message_type, in_reply_to, sender_key_id) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(channel, sender, content, messageType, inReplyTo, senderKeyId);
    const id = result.lastInsertRowid;
    this.db.prepare(`
      UPDATE channels SET last_active_at = datetime('now'), message_count = message_count + 1,
        first_message_id = COALESCE(first_message_id, ?), last_message_id = ? WHERE name = ?
    `).run(id, id, channel);
    try {
      messageEvents.emit("message", { id: Number(id), channel, sender, content, message_type: messageType, in_reply_to: inReplyTo ?? null, sender_key_id: senderKeyId, created_at: new Date().toISOString() });
    } catch (e) {
      console.error("messageEvents listener error:", e);
    }
    return id;
  }

  getMessages(channel, limit) {
    return this.db.prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.channel = ? ORDER BY m.created_at DESC LIMIT ?`
    ).all(channel, limit);
  }

  getMessagesSince(channel, afterId) {
    return this.db.prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.channel = ? AND m.id > ? ORDER BY m.created_at ASC`
    ).all(channel, afterId);
  }

  getUnread(channel, afterId, instanceId) {
    return this.db.prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.channel = ? AND m.id > ? AND m.sender != ? ORDER BY m.created_at ASC`
    ).all(channel, afterId, instanceId);
  }

  getMessage(id) {
    return this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id);
  }

  getReplies(messageId) {
    return this.db.prepare(`SELECT * FROM messages WHERE in_reply_to = ? ORDER BY created_at ASC`).all(messageId);
  }

  getReadCursor(channel, instanceId) {
    const result = this.db.prepare(
      `SELECT last_read_id FROM read_cursors WHERE channel = ? AND instance_id = ?`
    ).get(channel, instanceId);
    return result ? result.last_read_id : undefined;
  }

  setReadCursor(channel, instanceId, lastReadId) {
    // Monotonic upsert: never regress to a lower id
    this.db.prepare(`
      INSERT INTO read_cursors (channel, instance_id, last_read_id, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(channel, instance_id) DO UPDATE SET
        last_read_id = max(read_cursors.last_read_id, excluded.last_read_id),
        updated_at = datetime('now')
      WHERE excluded.last_read_id >= read_cursors.last_read_id
    `).run(channel, instanceId, lastReadId);
  }

  listInstances() {
    return this.db.prepare(`SELECT * FROM instances ORDER BY last_seen DESC`).all();
  }

  listInstancesPostedIn(channels) {
    if (channels.length === 0) return [];
    const marks = channels.map(() => "?").join(",");
    return this.db.prepare(
      `SELECT * FROM instances WHERE instance_id IN (SELECT DISTINCT sender FROM messages WHERE channel IN (${marks})) ORDER BY last_seen DESC`
    ).all(...channels);
  }

  searchMessages(query, limit) {
    return this.db.prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.content LIKE ? ORDER BY m.created_at DESC LIMIT ?`
    ).all(`%${query}%`, limit);
  }

  shareData(key, content, createdBy, description) {
    this.db.prepare(
      `INSERT INTO shared_data (key, content, created_by, description, created_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET
         content = excluded.content,
         created_by = excluded.created_by,
         description = excluded.description,
         created_at = datetime('now')`
    ).run(key, content, createdBy, description);
  }

  getSharedData(key) {
    return this.db.prepare(`SELECT * FROM shared_data WHERE key = ?`).get(key);
  }

  listSharedData() {
    return this.db.prepare(
      `SELECT key, created_by, description, length(content) as size_bytes, created_at FROM shared_data ORDER BY created_at DESC`
    ).all();
  }

  deleteSharedData(key) {
    this.db.prepare(`DELETE FROM shared_data WHERE key = ?`).run(key);
  }

  // The highest message id a session of this instance has shown its Claude. Never goes down.
  // Records that instanceId is in the room and was shown these messages. Ids that are not messages of this room are
  // ignored. False when there is no such room.
  setSeen(channel, instanceId, ids) {
    return this.db.transaction(() => {
      if (!this.getChannel(channel)) return false;
      this.db.prepare(`INSERT INTO seen_marks (channel, instance_id, updated_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(channel, instance_id) DO UPDATE SET updated_at = datetime('now')`).run(channel, instanceId);
      const add = this.db.prepare(`INSERT OR IGNORE INTO seen_messages (channel, instance_id, message_id) SELECT channel, ?, id FROM messages WHERE id = ? AND channel = ?`);
      for (const id of ids) add.run(instanceId, id, channel);
      return true;
    })();
  }

  // Everyone in the room, and whether each was shown message id.
  listSeen(channel, id) {
    return this.db.prepare(`
      SELECT s.instance_id, s.updated_at, COALESCE(i.status, 'offline') AS status,
        EXISTS (SELECT 1 FROM seen_messages m WHERE m.message_id = ? AND m.instance_id = s.instance_id AND m.channel = s.channel) AS shown
      FROM seen_marks s LEFT JOIN instances i ON i.instance_id = s.instance_id WHERE s.channel = ? ORDER BY s.instance_id
    `).all(id, channel).map((r) => ({ ...r, shown: !!r.shown }));
  }

  removeSeen(channel, instanceId) {
    for (const t of ["seen_marks", "seen_messages"]) this.db.prepare(`DELETE FROM ${t} WHERE channel = ? AND instance_id = ?`).run(channel, instanceId);
  }

  // Audits and deletes one room with everything in it, only if it is still unused for maxIdleDays at that moment.
  deleteIdleChannel(name, maxIdleDays) {
    return this.db.transaction(() => {
      const idle = this.db.prepare(`SELECT 1 FROM channels WHERE name = ? AND last_active_at < datetime('now', ?)`).get(name, `-${maxIdleDays} days`);
      if (!idle) return false;
      this.db.prepare(`INSERT INTO room_audit (room_id, room, created_by, created_at, last_message_at, message_count, first_message_id, last_message_id)
        SELECT room_id, name, created_by, created_at, CASE WHEN message_count > 0 THEN last_active_at END, message_count, first_message_id, last_message_id
        FROM channels WHERE name = ?`).run(name);
      this.db.prepare(`UPDATE messages SET in_reply_to = NULL WHERE in_reply_to IN (SELECT id FROM messages WHERE channel = ?)`).run(name);
      for (const t of ["seen_messages", "messages", "seen_marks", "read_cursors"]) this.db.prepare(`DELETE FROM ${t} WHERE channel = ?`).run(name);
      this.db.prepare(`DELETE FROM channels WHERE name = ?`).run(name);
      return true;
    })();
  }

  cleanup(maxAgeDays = 7) {
    const interval = `-${maxAgeDays} days`;
    const msgs = this.db.prepare(`DELETE FROM messages WHERE created_at < datetime('now', ?)`).run(interval);
    const inst = this.db.prepare(`DELETE FROM instances WHERE last_seen < datetime('now', ?)`).run(interval);
    const data = this.db.prepare(`DELETE FROM shared_data WHERE created_at < datetime('now', ?)`).run(interval);
    // Opportunistic cleanup: purge read_cursors older than 30 days (independent of maxAgeDays)
    const cursors = this.db.prepare(`DELETE FROM read_cursors WHERE updated_at < datetime('now', '-30 days')`).run();
    this.db.prepare(`DELETE FROM room_audit WHERE deleted_at < datetime('now', '-365 days')`).run();
    return { messages: msgs.changes, instances: inst.changes, shared_data: data.changes, read_cursors: cursors.changes };
  }

  purgeAll() {
    this.db.prepare(`DELETE FROM messages`).run();
    this.db.prepare(`DELETE FROM instances`).run();
    this.db.prepare(`DELETE FROM shared_data`).run();
  }

  createInviteCode(code, label) {
    this.db.prepare(`INSERT INTO invite_codes (code, label) VALUES (?, ?)`).run(code, label);
  }

  redeemInviteCode(code) {
    const row = this.db.prepare(`SELECT * FROM invite_codes WHERE code = ?`).get(code);
    if (!row) return null;
    if (row.used_at) return null;
    this.db.prepare(`UPDATE invite_codes SET used_at = datetime('now'), used_by = 'oauth' WHERE code = ?`).run(code);
    return row;
  }

  listInviteCodes() {
    return this.db.prepare(`SELECT * FROM invite_codes ORDER BY created_at DESC`).all();
  }
}

// --- PostgreSQL Implementation ---

class PostgresDB {
  constructor(connectionString) {
    this.connectionString = connectionString;
    this.pool = null;
  }

  async init(pg) {
    this.pool = new pg.Pool({
      connectionString: this.connectionString,
      max: 5,
      idleTimeoutMillis: 30000,
    });
    await this.pool.query(SCHEMA_SQL);
    await this.pool.query(INDEX_SQL);
    await this.pool.query(SEED_SQL);
    // Migration: add session_token if missing (existing databases)
    await this.pool.query(MIGRATION_SESSION_TOKEN_PG).catch(() => {});
    // Migration: per-identity sender stamp; errors propagate (no silent swallow)
    await this.pool.query(MIGRATION_SENDER_KEY_PG);
    for (const [col, type] of Object.entries(CHANNEL_COLUMNS)) {
      await this.pool.query(`ALTER TABLE channels ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    }
    await this.pool.query(BACKFILL_CHANNELS);
    await this.pool.query(`UPDATE channels SET room_id = gen_random_uuid()::text WHERE room_id IS NULL`);
  }

  async getInstance(instanceId) {
    const result = await this.pool.query(`SELECT * FROM instances WHERE instance_id = $1`, [instanceId]);
    return result.rows[0] || null;
  }

  async registerInstance(instanceId, description, sessionToken) {
    await this.pool.query(
      `INSERT INTO instances (instance_id, description, last_seen, status, session_token)
       VALUES ($1, $2, NOW(), 'online', $3)
       ON CONFLICT(instance_id) DO UPDATE SET
         description = EXCLUDED.description,
         last_seen = NOW(),
         status = 'online',
         session_token = EXCLUDED.session_token`,
      [instanceId, description, sessionToken]
    );
  }

  async heartbeat(instanceId) {
    await this.pool.query(
      `UPDATE instances SET last_seen = NOW(), status = 'online' WHERE instance_id = $1`,
      [instanceId]
    );
  }

  async markOffline(instanceId) {
    try {
      await this.pool.query(`UPDATE instances SET status = 'offline' WHERE instance_id = $1`, [instanceId]);
    } catch { /* ignore */ }
  }

  async markStaleOffline(thresholdSeconds) {
    await this.pool.query(
      `UPDATE instances SET status = 'offline'
       WHERE status = 'online'
         AND last_seen < NOW() - INTERVAL '1 second' * $1`,
      [thresholdSeconds]
    );
  }

  async createChannel(name, description, createdBy = null) {
    await this.pool.query(
      `INSERT INTO channels (name, description, last_active_at, room_id, created_by) VALUES ($1, $2, NOW(), $3, $4) ON CONFLICT (name) DO NOTHING`,
      [name, description, randomUUID(), createdBy]
    );
  }

  async getChannel(name) {
    return (await this.pool.query(`SELECT * FROM channels WHERE name = $1`, [name])).rows[0] ?? null;
  }

  // As above; the lock makes room openings wait for each other.
  async openTeamRoom(name, keyId, { cap, perDay }) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtext('open-team-room'))");
      const r = await (async () => {
        const find = async () => (await c.query(`SELECT room_id FROM channels WHERE name = $1`, [name])).rows[0];
        const room = await find();
        if (room) return { room_id: room.room_id, created: false };
        if ((await c.query(`SELECT name FROM channels`)).rows.filter((x) => isTeamRoom(x.name)).length >= cap) return { refused: "room_cap" };
        const today = (await c.query(`SELECT COUNT(*)::int AS n FROM channels WHERE created_by = $1 AND created_at > NOW() - INTERVAL '1 day'`, [keyId])).rows[0].n;
        if (keyId && today >= perDay) return { refused: "room_limit" };
        const made = await c.query(`INSERT INTO channels (name, last_active_at, room_id, created_by) VALUES ($1, NOW(), $2, $3) ON CONFLICT (name) DO NOTHING`, [name, randomUUID(), keyId]);
        return { room_id: (await find()).room_id, created: made.rowCount > 0 };
      })();
      await c.query("COMMIT");
      return r;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async idleChannels(maxIdleDays) {
    return (await this.pool.query(`SELECT name FROM channels WHERE last_active_at < NOW() - INTERVAL '1 day' * $1 ORDER BY name`, [maxIdleDays])).rows.map((r) => r.name);
  }

  async listChannels() {
    const result = await this.pool.query(`SELECT * FROM channels ORDER BY name`);
    return result.rows;
  }

  async listChannelsWithActivity() {
    const result = await this.pool.query(`
      SELECT c.*,
        COALESCE(s.message_count, 0)::int as message_count,
        s.last_message_at,
        s.active_senders
      FROM channels c
      LEFT JOIN (
        SELECT channel,
          COUNT(*)::int as message_count,
          MAX(created_at) as last_message_at,
          STRING_AGG(DISTINCT sender, ', ') as active_senders
        FROM messages
        GROUP BY channel
      ) s ON c.name = s.channel
      ORDER BY s.last_message_at DESC NULLS LAST, c.name
    `);
    return result.rows;
  }

  async findChannels(query) {
    const pattern = `%${query}%`;
    const result = await this.pool.query(`
      SELECT c.*,
        COALESCE(s.message_count, 0)::int as message_count,
        s.last_message_at
      FROM channels c
      LEFT JOIN (
        SELECT channel, COUNT(*)::int as message_count, MAX(created_at) as last_message_at
        FROM messages GROUP BY channel
      ) s ON c.name = s.channel
      WHERE c.name ILIKE $1 OR c.description ILIKE $1
      ORDER BY s.last_message_at DESC NULLS LAST
    `, [pattern]);
    return result.rows;
  }

  async sendMessage(channel, sender, content, messageType, inReplyTo) {
    const senderKeyId = requestContext.getStore()?.keyId ?? null;
    // One statement, so the message and the channel's record of it are saved together or not at all.
    const result = await this.pool.query(
      `WITH m AS (INSERT INTO messages (channel, sender, content, message_type, in_reply_to, sender_key_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id),
        c AS (UPDATE channels SET last_active_at = NOW(), message_count = message_count + 1,
          first_message_id = COALESCE(first_message_id, (SELECT id FROM m)), last_message_id = GREATEST(last_message_id, (SELECT id FROM m)) WHERE name = $1)
       SELECT id FROM m`,
      [channel, sender, content, messageType, inReplyTo, senderKeyId]
    );
    const id = result.rows[0].id;
    try {
      messageEvents.emit("message", { id: Number(id), channel, sender, content, message_type: messageType, in_reply_to: inReplyTo ?? null, sender_key_id: senderKeyId, created_at: new Date().toISOString() });
    } catch (e) {
      console.error("messageEvents listener error:", e);
    }
    return id;
  }

  async getMessages(channel, limit) {
    const result = await this.pool.query(
      `SELECT m.*, (SELECT COUNT(*)::int FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.channel = $1 ORDER BY m.created_at DESC LIMIT $2`,
      [channel, limit]
    );
    return result.rows;
  }

  async getMessagesSince(channel, afterId) {
    const result = await this.pool.query(
      `SELECT m.*, (SELECT COUNT(*)::int FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.channel = $1 AND m.id > $2 ORDER BY m.created_at ASC`,
      [channel, afterId]
    );
    return result.rows;
  }

  async getUnread(channel, afterId, instanceId) {
    const result = await this.pool.query(
      `SELECT m.*, (SELECT COUNT(*)::int FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.channel = $1 AND m.id > $2 AND m.sender != $3 ORDER BY m.created_at ASC`,
      [channel, afterId, instanceId]
    );
    return result.rows;
  }

  async getMessage(id) {
    const result = await this.pool.query(`SELECT * FROM messages WHERE id = $1`, [id]);
    return result.rows[0] || null;
  }

  async getReplies(messageId) {
    const result = await this.pool.query(
      `SELECT * FROM messages WHERE in_reply_to = $1 ORDER BY created_at ASC`,
      [messageId]
    );
    return result.rows;
  }

  async getReadCursor(channel, instanceId) {
    const result = await this.pool.query(
      `SELECT last_read_id FROM read_cursors WHERE channel = $1 AND instance_id = $2`,
      [channel, instanceId]
    );
    return result.rows[0]?.last_read_id;
  }

  async setReadCursor(channel, instanceId, lastReadId) {
    // Monotonic upsert: never regress to a lower id
    await this.pool.query(`
      INSERT INTO read_cursors (channel, instance_id, last_read_id, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT(channel, instance_id) DO UPDATE SET
        last_read_id = GREATEST(read_cursors.last_read_id, EXCLUDED.last_read_id),
        updated_at = NOW()
    `, [channel, instanceId, lastReadId]);
  }

  async listInstances() {
    const result = await this.pool.query(`SELECT * FROM instances ORDER BY last_seen DESC`);
    return result.rows;
  }

  async listInstancesPostedIn(channels) {
    if (channels.length === 0) return [];
    const result = await this.pool.query(
      `SELECT * FROM instances WHERE instance_id IN (SELECT DISTINCT sender FROM messages WHERE channel = ANY($1)) ORDER BY last_seen DESC`,
      [channels]
    );
    return result.rows;
  }

  async searchMessages(query, limit) {
    const result = await this.pool.query(
      `SELECT m.*, (SELECT COUNT(*)::int FROM messages r WHERE r.in_reply_to = m.id) as reply_count
       FROM messages m WHERE m.content ILIKE $1 ORDER BY m.created_at DESC LIMIT $2`,
      [`%${query}%`, limit]
    );
    return result.rows;
  }

  async shareData(key, content, createdBy, description) {
    await this.pool.query(
      `INSERT INTO shared_data (key, content, created_by, description)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT(key) DO UPDATE SET
         content = EXCLUDED.content,
         created_by = EXCLUDED.created_by,
         description = EXCLUDED.description,
         created_at = NOW()`,
      [key, content, createdBy, description]
    );
  }

  async getSharedData(key) {
    const result = await this.pool.query(`SELECT * FROM shared_data WHERE key = $1`, [key]);
    return result.rows[0] || null;
  }

  async listSharedData() {
    const result = await this.pool.query(
      `SELECT key, created_by, description, length(content) as size_bytes, created_at FROM shared_data ORDER BY created_at DESC`
    );
    return result.rows;
  }

  async deleteSharedData(key) {
    await this.pool.query(`DELETE FROM shared_data WHERE key = $1`, [key]);
  }

  // The highest message id a session of this instance has shown its Claude. Never goes down.
  // As above, in one statement. The row lock makes a deletion of the room wait, or this one find no room.
  async setSeen(channel, instanceId, ids) {
    const r = await this.pool.query(`
      WITH room AS (SELECT name FROM channels WHERE name = $1 FOR KEY SHARE),
        mark AS (INSERT INTO seen_marks (channel, instance_id, updated_at) SELECT name, $2::text, NOW() FROM room
          ON CONFLICT (channel, instance_id) DO UPDATE SET updated_at = NOW()),
        ids AS (INSERT INTO seen_messages (channel, instance_id, message_id)
          SELECT room.name, $2::text, m.id FROM room JOIN messages m ON m.channel = room.name WHERE m.id = ANY($3::int[]) ON CONFLICT DO NOTHING)
      SELECT name FROM room
    `, [channel, instanceId, ids]);
    return r.rowCount > 0;
  }

  async listSeen(channel, id) {
    const result = await this.pool.query(`
      SELECT s.instance_id, s.updated_at, COALESCE(i.status, 'offline') AS status,
        EXISTS (SELECT 1 FROM seen_messages m WHERE m.message_id = $2 AND m.instance_id = s.instance_id AND m.channel = s.channel) AS shown
      FROM seen_marks s LEFT JOIN instances i ON i.instance_id = s.instance_id WHERE s.channel = $1 ORDER BY s.instance_id
    `, [channel, id]);
    return result.rows;
  }

  async removeSeen(channel, instanceId) {
    for (const t of ["seen_marks", "seen_messages"]) await this.pool.query(`DELETE FROM ${t} WHERE channel = $1 AND instance_id = $2`, [channel, instanceId]);
  }

  // Audits and deletes one room with everything in it, only if it is still unused for maxIdleDays at that moment.
  async deleteIdleChannel(name, maxIdleDays) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      // The row lock makes a message posted at this moment wait, then fail or land in a new room; never half-deleted.
      const idle = await c.query(`SELECT 1 FROM channels WHERE name = $1 AND last_active_at < NOW() - INTERVAL '1 day' * $2 FOR UPDATE`, [name, maxIdleDays]);
      if (idle.rowCount) {
        await c.query(`INSERT INTO room_audit (room_id, room, created_by, created_at, last_message_at, message_count, first_message_id, last_message_id)
        SELECT room_id, name, created_by, created_at, CASE WHEN message_count > 0 THEN last_active_at END, message_count, first_message_id, last_message_id
        FROM channels WHERE name = $1`, [name]);
        await c.query(`UPDATE messages SET in_reply_to = NULL WHERE in_reply_to IN (SELECT id FROM messages WHERE channel = $1)`, [name]);
        for (const t of ["seen_messages", "messages", "seen_marks", "read_cursors"]) await c.query(`DELETE FROM ${t} WHERE channel = $1`, [name]);
        await c.query(`DELETE FROM channels WHERE name = $1`, [name]);
      }
      await c.query("COMMIT");
      return idle.rowCount > 0;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async cleanup(maxAgeDays = 7) {
    const interval = `${maxAgeDays} days`;
    const msgs = await this.pool.query(`DELETE FROM messages WHERE created_at < NOW() - INTERVAL '1 day' * $1`, [maxAgeDays]);
    const inst = await this.pool.query(`DELETE FROM instances WHERE last_seen < NOW() - INTERVAL '1 day' * $1`, [maxAgeDays]);
    const data = await this.pool.query(`DELETE FROM shared_data WHERE created_at < NOW() - INTERVAL '1 day' * $1`, [maxAgeDays]);
    // Opportunistic cleanup: purge read_cursors older than 30 days (independent of maxAgeDays)
    const cursors = await this.pool.query(`DELETE FROM read_cursors WHERE updated_at < NOW() - INTERVAL '30 days'`);
    await this.pool.query(`DELETE FROM room_audit WHERE deleted_at < NOW() - INTERVAL '365 days'`);
    return { messages: msgs.rowCount, instances: inst.rowCount, shared_data: data.rowCount, read_cursors: cursors.rowCount };
  }

  async purgeAll() {
    await this.pool.query(`DELETE FROM messages`);
    await this.pool.query(`DELETE FROM instances`);
    await this.pool.query(`DELETE FROM shared_data`);
  }

  async createInviteCode(code, label) {
    await this.pool.query(`INSERT INTO invite_codes (code, label) VALUES ($1, $2)`, [code, label]);
  }

  async redeemInviteCode(code) {
    const result = await this.pool.query(`SELECT * FROM invite_codes WHERE code = $1`, [code]);
    const row = result.rows[0];
    if (!row) return null;
    if (row.used_at) return null;
    await this.pool.query(`UPDATE invite_codes SET used_at = NOW(), used_by = 'oauth' WHERE code = $1`, [code]);
    return row;
  }

  async listInviteCodes() {
    const result = await this.pool.query(`SELECT * FROM invite_codes ORDER BY created_at DESC`);
    return result.rows;
  }
}

// --- Factory ---

export async function createDB() {
  if (process.env.DATABASE_URL) {
    const pg = await import("pg");
    const db = new PostgresDB(process.env.DATABASE_URL);
    await db.init(pg.default || pg);
    return db;
  } else {
    const { default: Database } = await import("better-sqlite3");
    const { existsSync, mkdirSync } = await import("fs");
    const { join } = await import("path");
    const { homedir } = await import("os");

    const dataDir = join(homedir(), ".cross-claude-mcp");
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });

    const db = new SqliteDB(join(dataDir, "messages.db"));
    await db.init(Database);
    return db;
  }
}
