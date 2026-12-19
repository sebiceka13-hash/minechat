"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const DB_PATH = String(process.env.DATABASE_PATH || path.join(__dirname, "data", "biochat.db")).trim() || ":memory:";
let db = null;

function init() {
  if (db) return db;
  if (DB_PATH !== ":memory:") fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      provider_sub TEXT,
      email TEXT,
      name TEXT,
      picture TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      project_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (user_id, id)
    );
    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      mime TEXT NOT NULL,
      name TEXT,
      size INTEGER NOT NULL,
      data BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chats_user ON chats(user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id);
    CREATE INDEX IF NOT EXISTS idx_media_user ON media(user_id);
  `);
  return db;
}

function getDb() {
  return db || init();
}

function now() {
  return Date.now();
}

function cleanText(value, max = 4000) {
  return String(value == null ? "" : value).replace(/\u0000/g, "").slice(0, max);
}

function cleanId(value, fallbackPrefix = "id") {
  const raw = String(value == null ? "" : value).trim();
  if (/^[A-Za-z0-9_-]{6,80}$/.test(raw)) return raw;
  return `${fallbackPrefix}-${crypto.randomUUID()}`;
}

function ensureUserRow(user) {
  const database = getDb();
  const id = cleanId(user && user.id, "user");
  const timestamp = now();
  database.prepare(`
    INSERT INTO users (id, provider, provider_sub, email, name, picture, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider = excluded.provider,
      provider_sub = COALESCE(excluded.provider_sub, users.provider_sub),
      email = COALESCE(NULLIF(excluded.email, ''), users.email),
      name = COALESCE(NULLIF(excluded.name, ''), users.name),
      picture = COALESCE(NULLIF(excluded.picture, ''), users.picture),
      updated_at = excluded.updated_at
  `).run(
    id,
    cleanText((user && user.provider) || "google", 32),
    cleanText((user && user.providerSub) || id, 200),
    cleanText((user && user.email) || "", 200),
    cleanText((user && user.name) || "Bio Chat user", 120),
    cleanText((user && user.picture) || "", 500),
    timestamp,
    timestamp
  );
  return id;
}

function sanitizeDataValue(value, depth = 0) {
  if (depth > 4) return null;
  if (typeof value === "string") {
    if (/^data:image\//i.test(value)) return "";
    return value.length > 200000 ? value.slice(0, 200000) : value;
  }
  if (Array.isArray(value)) return value.slice(0, 60).map((item) => sanitizeDataValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      // Only the top-level message envelope is stored in dedicated columns.
      // Nested objects (images, userImage, sources) must keep their own ids.
      if (depth === 0 && ["role", "content", "id", "createdAt"].includes(key)) continue;
      if (typeof item === "string" && /^data:image\//i.test(item)) continue;
      out[key] = sanitizeDataValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function syncChats(userId, chats) {
  const database = getDb();
  if (!Array.isArray(chats)) return { chats: 0, messages: 0 };
  const safeChats = chats.slice(0, 300);
  const timestamp = now();
  let chatCount = 0;
  let messageCount = 0;
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM messages WHERE user_id = ?").run(userId);
    database.prepare("DELETE FROM chats WHERE user_id = ?").run(userId);
    const insertChat = database.prepare(
      "INSERT INTO chats (id, user_id, title, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const insertMessage = database.prepare(
      "INSERT INTO messages (id, chat_id, user_id, seq, role, content, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    const seenChats = new Set();
    for (const chat of safeChats) {
      if (!chat || typeof chat !== "object") continue;
      let chatId = cleanId(chat.id, "chat");
      if (seenChats.has(chatId)) chatId = `chat-${crypto.randomUUID()}`;
      seenChats.add(chatId);
      const title = cleanText(chat.title || "New chat", 200) || "New chat";
      const projectId = chat.projectId ? cleanText(chat.projectId, 80) : null;
      const createdAt = Number.isFinite(Number(chat.createdAt)) ? Number(chat.createdAt) : timestamp;
      const updatedAt = Number.isFinite(Number(chat.updatedAt)) ? Number(chat.updatedAt) : timestamp;
      insertChat.run(chatId, userId, title, projectId, createdAt, updatedAt);
      chatCount += 1;
      const messages = Array.isArray(chat.messages) ? chat.messages.slice(0, 2000) : [];
      let seq = 0;
      for (const message of messages) {
        if (!message || typeof message !== "object") continue;
        const role = message.role === "assistant" ? "assistant" : "user";
        const content = cleanText(message.content || "");
        const extra = sanitizeDataValue(message);
        const messageId = cleanId(message.id, "msg");
        const messageCreatedAt = Number.isFinite(Number(message.createdAt)) ? Number(message.createdAt) : createdAt;
        insertMessage.run(messageId, chatId, userId, seq, role, content, messageCreatedAt, JSON.stringify(extra || {}));
        seq += 1;
        messageCount += 1;
      }
    }
    database.exec("COMMIT");
    return { chats: chatCount, messages: messageCount };
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function listChats(userId) {
  const database = getDb();
  const chatRows = database.prepare(
    "SELECT id, title, project_id, created_at, updated_at FROM chats WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC"
  ).all(userId);
  const messageRows = database.prepare(
    "SELECT chat_id, role, content, created_at, data FROM messages WHERE user_id = ? ORDER BY chat_id, seq ASC"
  ).all(userId);
  const byChat = new Map();
  for (const row of messageRows) {
    let extra = {};
    try { extra = JSON.parse(row.data || "{}"); } catch {}
    const message = { role: row.role, content: row.content, createdAt: row.created_at, ...(extra && typeof extra === "object" ? extra : {}) };
    if (!byChat.has(row.chat_id)) byChat.set(row.chat_id, []);
    byChat.get(row.chat_id).push(message);
  }
  return chatRows.map((chat) => ({
    id: chat.id,
    title: chat.title,
    projectId: chat.project_id || null,
    createdAt: chat.created_at,
    updatedAt: chat.updated_at,
    messages: byChat.get(chat.id) || []
  }));
}

function addMedia(userId, mime, data, name = "") {
  const database = getDb();
  const id = `media-${crypto.randomUUID()}`;
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  database.prepare(
    "INSERT INTO media (id, user_id, mime, name, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(id, userId, cleanText(mime || "image/png", 80), cleanText(name || "", 200), buffer.length, buffer, now());
  return { id, url: `/api/media/${id}`, mime: cleanText(mime || "image/png", 80), size: buffer.length };
}

function getMedia(userId, mediaId) {
  const database = getDb();
  const row = database.prepare(
    "SELECT id, mime, name, size, data, created_at FROM media WHERE id = ? AND user_id = ?"
  ).get(cleanText(mediaId, 100), userId);
  if (!row) return null;
  return { id: row.id, mime: row.mime, name: row.name || "", size: row.size, data: Buffer.from(row.data), createdAt: row.created_at };
}

function getMediaById(mediaId) {
  const database = getDb();
  const row = database.prepare("SELECT id, user_id, mime, name, size, data, created_at FROM media WHERE id = ?")
    .get(cleanText(mediaId, 100));
  if (!row) return null;
  return { id: row.id, userId: row.user_id, mime: row.mime, name: row.name || "", size: row.size, data: Buffer.from(row.data), createdAt: row.created_at };
}

module.exports = {
  DB_PATH,
  init,
  ensureUserRow,
  syncChats,
  listChats,
  addMedia,
  getMedia,
  getMediaById
};
