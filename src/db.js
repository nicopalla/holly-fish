// Base de datos: Turso (libSQL, compatible con SQLite).
// En producción: TURSO_DATABASE_URL + TURSO_AUTH_TOKEN. En local, si no hay URL, usa un archivo.
const path = require('path');
const fs = require('fs');

// La integración de Turso en Vercel puede agregar las variables con un prefijo
// (por ejemplo STORAGE_TURSO_DATABASE_URL), así que las buscamos por terminación.
function findEnv(re, valueRe) {
  for (const [k, v] of Object.entries(process.env)) if (re.test(k) && v && (!valueRe || valueRe.test(v))) return v;
  return undefined;
}
const DB_URL = process.env.TURSO_DATABASE_URL || findEnv(/TURSO.*(DATABASE_)?URL$/i, /^(libsql|https?|wss?):/) || findEnv(/DATABASE_URL$/i, /^libsql:/);
const DB_TOKEN = process.env.TURSO_AUTH_TOKEN || findEnv(/TURSO.*AUTH_TOKEN$/i) || findEnv(/TURSO.*TOKEN$/i);
const ON_VERCEL = !!process.env.VERCEL;

function localUrl() {
  const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  fs.mkdirSync(dir, { recursive: true });
  return 'file:' + path.join(dir, 'hollyfish.db');
}
let client = null, configError = null;
try {
  if (DB_URL) client = require('@libsql/client/web').createClient({ url: DB_URL, authToken: DB_TOKEN });
  else if (ON_VERCEL) configError = 'Falta conectar la base Turso: no encuentro TURSO_DATABASE_URL en las variables del proyecto.';
  else client = require('@libsql/client').createClient({ url: localUrl() }); // local: archivo
} catch (e) { configError = 'No pude abrir la base: ' + e.message; }
const dbInfo = { remote: !!DB_URL, has_token: !!DB_TOKEN, error: configError };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','cocina')))`,
  `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT, category TEXT,
    price INTEGER NOT NULL, photo TEXT, available INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, created_at TEXT DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY, number INTEGER NOT NULL, public_token TEXT NOT NULL,
    customer_name TEXT NOT NULL, customer_phone TEXT, delivery TEXT NOT NULL, notes TEXT,
    payment_method TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'pendiente',
    status TEXT NOT NULL DEFAULT 'nuevo', total INTEGER NOT NULL,
    mp_preference_id TEXT, mp_payment_id TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
    product_id INTEGER, name TEXT NOT NULL, price INTEGER NOT NULL, qty INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY, endpoint TEXT UNIQUE NOT NULL, data TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id)`,
];

let ready;
function init() {
  if (!client) return Promise.reject(new Error(configError));
  return (ready ||= client.batch(SCHEMA, 'write').catch(e => { ready = null; throw e; }));
}

async function all(sql, ...args) { await init(); return (await client.execute({ sql, args })).rows; }
async function get(sql, ...args) { return (await all(sql, ...args))[0]; }
async function run(sql, ...args) { await init(); return client.execute({ sql, args }); }
async function batch(stmts) { await init(); return client.batch(stmts.map(([sql, ...args]) => ({ sql, args })), 'write'); }

async function getSetting(key) { const r = await get('SELECT value FROM settings WHERE key = ?', key); return r ? r.value : null; }
async function setSetting(key, value) {
  await run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}
// Valor generado una sola vez y guardado (clave de sesión, claves VAPID).
async function getOrCreateSetting(key, make) {
  let v = await getSetting(key);
  if (v) return v;
  await run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', key, make());
  return getSetting(key);
}

module.exports = { dbInfo, init, all, get, run, batch, getSetting, setSetting, getOrCreateSetting };
