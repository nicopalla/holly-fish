const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const webpush = require('web-push');
const { all, get, run, batch, getSetting, setSetting, getOrCreateSetting, dbInfo, init } = require('./db');
const { verifyPassword, sign, unsign, parseCookies } = require('./auth');

const PORT = process.env.PORT || 3000;
// En Vercel, VERCEL_PROJECT_PRODUCTION_URL trae el dominio de producción (sin https://).
const BASE_URL = (process.env.BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${PORT}`)).replace(/\/$/, '');

// Supuesto: las 3 opciones de entrega son fijas.
const DELIVERY = { refugio_punta: 'Refugio Punta', refugio_t: 'Refugio T', buffet: 'Retiro en buffet' };
const PAYMENT = { mercadopago: 'Mercado Pago', efectivo: 'Efectivo', transferencia: 'Transferencia' };
const STATUSES = ['nuevo', 'preparando', 'listo', 'entregado', 'cancelado'];
// Mensajes de WhatsApp para avisar que el pedido está listo. Se editan desde el admin.
// Variables: {nombre} {numero} {lugar} {total}
const WA_DEFAULTS = {
  wa_msg_buffet: 'Hola {nombre}, tu pedido está listo. Te esperamos en el buffet!',
  wa_msg_envio: 'Hola {nombre}, ya vamos a {lugar} con tu pedido!!!!',
};

// ---------- Configuración del local (se edita desde el admin) ----------
async function config() {
  const rows = await all("SELECT key, value FROM settings WHERE key IN ('shop_name','is_open','transfer_info','mp_access_token','mp_active','wa_msg_buffet','wa_msg_envio','schedule')");
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return {
    name: s.shop_name || 'Holly Fish',
    is_open: s.is_open !== '0',
    transfer_info: s.transfer_info || '',
    mp_access_token: process.env.MP_ACCESS_TOKEN || s.mp_access_token || '',
    mp_active: s.mp_active === '1', // desactivado por defecto
    wa_msg_buffet: s.wa_msg_buffet || WA_DEFAULTS.wa_msg_buffet,
    wa_msg_envio: s.wa_msg_envio || WA_DEFAULTS.wa_msg_envio,
    schedule: parseSchedule(s.schedule),
  };
}

// ---------- Horario de la cocina (hora Argentina, UTC-3 sin horario de verano) ----------
// schedule = { enabled: bool, days: { "0".."6": { open: "HH:MM", close: "HH:MM" } | null } }  (0 = domingo)
const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function parseSchedule(raw) {
  let s = {};
  try { s = JSON.parse(raw || '{}'); } catch {}
  const days = {};
  for (let d = 0; d < 7; d++) {
    const w = s.days?.[d];
    days[d] = w && HHMM.test(w.open) && HHMM.test(w.close) ? { open: w.open, close: w.close } : null;
  }
  return { enabled: !!s.enabled, days };
}
const toMin = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
function argNow(now = new Date()) {
  const a = new Date(now.getTime() - 3 * 3600e3);
  return { day: a.getUTCDay(), min: a.getUTCHours() * 60 + a.getUTCMinutes() };
}
function inSchedule(sch, now) {
  const { day, min } = argNow(now);
  const today = sch.days[day], yest = sch.days[(day + 6) % 7];
  if (today) {
    const o = toMin(today.open), c = toMin(today.close);
    if (c > o ? (min >= o && min < c) : min >= o) return true; // cierre después de medianoche
  }
  if (yest) {
    const o = toMin(yest.open), c = toMin(yest.close);
    if (c <= o && min < c) return true; // sigue abierto desde ayer
  }
  return false;
}
function nextOpening(sch, now) {
  const { day, min } = argNow(now);
  for (let i = 0; i < 8; i++) {
    const w = sch.days[(day + i) % 7];
    if (!w || (i === 0 && toMin(w.open) <= min)) continue;
    const when = i === 0 ? `hoy a las ${w.open}` : i === 1 ? `mañana a las ${w.open}` : `el ${DAY_NAMES[(day + i) % 7]} a las ${w.open}`;
    return when;
  }
  return null;
}
// Estado real: abierto si el interruptor está prendido y, si hay horario, estamos dentro de él.
function openState(c, now = new Date()) {
  if (!c.is_open) return { open: false, reason: 'manual', message: 'Cocina cerrada por ahora.' };
  if (c.schedule.enabled && !inSchedule(c.schedule, now)) {
    const next = nextOpening(c.schedule, now);
    return { open: false, reason: 'horario', message: next ? `Cocina cerrada, abrimos ${next}.` : 'Cocina cerrada.' };
  }
  return { open: true, reason: null, message: '' };
}
// MP se ofrece si el admin lo dejó activo y hay token (o modo demo).
function mpEnabled(c) { return c.mp_active && (!!c.mp_access_token || process.env.DEMO_PAYMENTS === '1'); }

// ---------- Web Push (aviso al celular de cocina) ----------
let vapidReady;
function vapid() {
  return (vapidReady ||= (async () => {
    const v = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
      ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
      : JSON.parse(await getOrCreateSetting('vapid', () => JSON.stringify(webpush.generateVAPIDKeys())));
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', v.publicKey, v.privateKey);
    return v;
  })());
}
async function pushToKitchen(payload) {
  await vapid();
  const subs = await all('SELECT * FROM push_subscriptions');
  await Promise.all(subs.map(async s => {
    try { await webpush.sendNotification(JSON.parse(s.data), JSON.stringify(payload), { TTL: 600, urgency: 'high' }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await run('DELETE FROM push_subscriptions WHERE id = ?', s.id); }
  }));
}

// ---------- Pedidos ----------
// Un pedido con Mercado Pago recién llega a cocina cuando el pago queda aprobado.
const KITCHEN_SQL = "(payment_method != 'mercadopago' OR payment_status = 'pagado')";

async function loadOrders(where, ...args) {
  const orders = await all(`SELECT * FROM orders WHERE ${where}`, ...args);
  if (!orders.length) return [];
  const ids = orders.map(o => o.id);
  const items = await all(`SELECT order_id, name, price, qty FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')})`, ...ids);
  return orders.map(o => ({
    ...o,
    items: items.filter(i => i.order_id === o.id).map(({ order_id, ...i }) => i),
    delivery_label: DELIVERY[o.delivery],
    payment_label: PAYMENT[o.payment_method],
  }));
}
async function loadOrder(id) { return (await loadOrders('id = ?', id))[0] || null; }
function publicOrder(o) {
  const { public_token, mp_preference_id, mp_payment_id, customer_phone, ...rest } = o;
  return rest;
}
const newOrderPush = o => pushToKitchen({
  title: `Nuevo pedido #${o.number}${o.payment_status === 'pagado' ? ' (PAGADO)' : ''}`,
  body: `${o.customer_name} · ${o.delivery_label} · $${o.total} · ${o.payment_status === 'pagado' ? o.payment_label : o.payment_label + ' al entregar'}`,
  url: '/cocina.html',
});

// ---------- Mercado Pago ----------
async function mpFetch(token, pathname, opts = {}) {
  const r = await fetch(`https://api.mercadopago.com${pathname}`, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Mercado Pago ${r.status}: ${JSON.stringify(body)}`);
  return body;
}
async function checkoutUrl(order, c) {
  const back = `${BASE_URL}/pedido.html?id=${order.id}&t=${order.public_token}`;
  if (!c.mp_access_token) return `${BASE_URL}/demo-pago.html?id=${order.id}&t=${order.public_token}`;
  const pref = await mpFetch(c.mp_access_token, '/checkout/preferences', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': `order-${order.id}-${Date.now()}` },
    body: JSON.stringify({
      items: order.items.map(i => ({ title: i.name, quantity: i.qty, unit_price: i.price, currency_id: 'ARS' })),
      external_reference: String(order.id),
      back_urls: { success: back, pending: back, failure: back },
      auto_return: 'approved',
      notification_url: `${BASE_URL}/api/mp/webhook`,
      statement_descriptor: c.name.slice(0, 22),
    }),
  });
  await run('UPDATE orders SET mp_preference_id = ? WHERE id = ?', pref.id, order.id);
  return pref.init_point;
}
async function markPaid(orderId, status, paymentId) {
  const order = await get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!order || order.payment_status === status) return;
  await run("UPDATE orders SET payment_status = ?, mp_payment_id = ?, updated_at = datetime('now') WHERE id = ?", status, paymentId, orderId);
  if (status === 'pagado') await newOrderPush(await loadOrder(orderId));
}
async function syncMpPayment(paymentId) {
  const c = await config();
  const p = await mpFetch(c.mp_access_token, `/v1/payments/${encodeURIComponent(paymentId)}`);
  const order = await get('SELECT * FROM orders WHERE id = ?', Number(p.external_reference));
  if (!order) return;
  const status = { approved: 'pagado', rejected: 'rechazado', cancelled: 'rechazado', refunded: 'devuelto' }[p.status] || 'pendiente';
  if (status === 'pagado' && Math.round(p.transaction_amount) < order.total) return; // monto no coincide
  await markPaid(order.id, status, String(p.id));
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
// En local servimos /public; en Vercel lo sirve su CDN y esta línea se ignora.
const PUBLIC_DIR = require('path').join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR));
// Por si la raíz llega a la función en vez del CDN.
app.get('/', (req, res) => res.sendFile(require('path').join(PUBLIC_DIR, 'index.html'), err => err && res.redirect('/index.html')));

// Diagnóstico: dice si la base está conectada (sin mostrar claves).
app.get('/api/health', async (req, res) => {
  let db = 'ok';
  try { await init(); await get('SELECT 1 AS x'); } catch (e) { db = e.message; }
  res.set('Cache-Control', 'no-store');
  res.json({ db, remote: dbInfo.remote, has_token: dbInfo.has_token, admin_password: !!process.env.ADMIN_PASSWORD, cocina_password: !!process.env.COCINA_PASSWORD, node: process.version });
});

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
function auth(...roles) {
  return wrap(async (req, res, next) => {
    const s = await unsign(parseCookies(req).hf_session);
    if (!s || !roles.includes(s.role)) return res.status(401).json({ error: 'No autorizado' });
    req.user = s; next();
  });
}

// Primer arranque: si no hay usuarios, crea admin y cocina con las claves de las variables de entorno.
let usersReady;
function ensureUsers() {
  return (usersReady ||= (async () => {
    if ((await get('SELECT COUNT(*) AS n FROM users')).n > 0) return;
    const { hashPassword } = require('./auth');
    for (const [u, env, role] of [['admin', 'ADMIN_PASSWORD', 'admin'], ['cocina', 'COCINA_PASSWORD', 'cocina']])
      if (process.env[env]) await run('INSERT OR IGNORE INTO users (username, password_hash, role) VALUES (?, ?, ?)', u, hashPassword(process.env[env]), role);
  })().catch(e => { usersReady = null; throw e; }));
}

app.post('/api/login', wrap(async (req, res) => {
  await ensureUsers();
  const { username, password } = req.body || {};
  const u = await get('SELECT * FROM users WHERE username = ?', String(username || '').trim().toLowerCase());
  if (!u || !verifyPassword(String(password || ''), u.password_hash)) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  const token = await sign({ uid: u.id, role: u.role, username: u.username, exp: Date.now() + 30 * 86400e3 });
  res.setHeader('Set-Cookie', `hf_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax${BASE_URL.startsWith('https') ? '; Secure' : ''}`);
  res.json({ role: u.role, username: u.username });
}));
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', 'hf_session=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/me', auth('admin', 'cocina'), (req, res) => res.json(req.user));

// ----- Cliente -----
app.get('/api/menu', wrap(async (req, res) => {
  const c = await config();
  res.set('Cache-Control', 'no-store');
  res.json({
    name: c.name, ...(st => ({ is_open: st.open, closed_message: st.message }))(openState(c)), transfer_info: c.transfer_info,
    delivery: DELIVERY,
    payment: Object.fromEntries(Object.entries(PAYMENT).filter(([k]) => k !== 'mercadopago' || mpEnabled(c))),
    products: await all('SELECT id, name, description, category, price, photo FROM products WHERE deleted = 0 AND available = 1 ORDER BY category, sort, name'),
  });
}));

app.post('/api/orders', wrap(async (req, res) => {
  const b = req.body || {};
  const c = await config();
  const st = openState(c);
  if (!st.open) return res.status(400).json({ error: st.message });
  const name = String(b.customer_name || '').trim().slice(0, 80);
  const phone = String(b.customer_phone || '').trim().slice(0, 30);
  if (!name) return res.status(400).json({ error: 'Falta tu nombre' });
  if (!DELIVERY[b.delivery]) return res.status(400).json({ error: 'Elegí dónde entregamos' });
  if (!PAYMENT[b.payment_method] || (b.payment_method === 'mercadopago' && !mpEnabled(c))) return res.status(400).json({ error: 'Medio de pago inválido' });
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 50) return res.status(400).json({ error: 'El carrito está vacío' });

  // Los precios salen siempre de la base, nunca del navegador.
  const ids = b.items.map(i => Number(i.product_id));
  const prods = await all(`SELECT * FROM products WHERE deleted = 0 AND available = 1 AND id IN (${ids.map(() => '?').join(',')})`, ...ids);
  const items = [];
  for (const it of b.items) {
    const qty = Math.floor(Number(it.qty));
    const p = prods.find(x => x.id === Number(it.product_id));
    if (!p) return res.status(400).json({ error: 'Un producto ya no está disponible, actualizá la carta' });
    if (!(qty >= 1 && qty <= 50)) return res.status(400).json({ error: 'Cantidad inválida' });
    items.push({ product_id: p.id, name: p.name, price: p.price, qty });
  }
  const total = items.reduce((s, i) => s + i.price * i.qty, 0);

  // Número de pedido diario (hora Argentina), calculado en la misma sentencia para que no se repita.
  const r = await run(`INSERT INTO orders (number, public_token, customer_name, customer_phone, delivery, notes, payment_method, total)
    SELECT COALESCE(MAX(number), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM orders WHERE date(created_at, '-3 hours') = date('now', '-3 hours')
    RETURNING id`, crypto.randomBytes(12).toString('hex'), name, phone, b.delivery, String(b.notes || '').slice(0, 300), b.payment_method, total);
  const id = Number(r.rows[0].id);
  await batch(items.map(i => ['INSERT INTO order_items (order_id, product_id, name, price, qty) VALUES (?, ?, ?, ?, ?)', id, i.product_id, i.name, i.price, i.qty]));
  const order = await loadOrder(id);

  if (order.payment_method !== 'mercadopago') {
    await newOrderPush(order);
    return res.json({ order_id: id, token: order.public_token, number: order.number, checkout_url: null });
  }
  try {
    res.json({ order_id: id, token: order.public_token, number: order.number, checkout_url: await checkoutUrl(order, c) });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'No pudimos conectar con Mercado Pago. Probá de nuevo o elegí otro medio de pago.', order_id: id, token: order.public_token });
  }
}));

async function orderByToken(req) {
  const o = await loadOrder(Number(req.params.id));
  const t = String(req.query.t || '');
  if (!o || !t || o.public_token.length !== t.length || !crypto.timingSafeEqual(Buffer.from(o.public_token), Buffer.from(t))) return null;
  return o;
}
app.get('/api/orders/:id', wrap(async (req, res) => {
  const o = await orderByToken(req);
  if (!o) return res.status(404).json({ error: 'Pedido no encontrado' });
  res.set('Cache-Control', 'no-store');
  res.json({ ...publicOrder(o), transfer_info: (await config()).transfer_info });
}));
app.post('/api/orders/:id/pay', wrap(async (req, res) => {
  const o = await orderByToken(req);
  if (!o) return res.status(404).json({ error: 'Pedido no encontrado' });
  const c = await config();
  if (o.payment_method !== 'mercadopago' || o.payment_status === 'pagado') return res.status(400).json({ error: 'Este pedido no necesita pago online' });
  if (!mpEnabled(c)) return res.status(400).json({ error: 'Los pagos con Mercado Pago están desactivados. Consultá en el buffet.' });
  try { res.json({ checkout_url: await checkoutUrl(o, c) }); }
  catch (e) { console.error(e); res.status(502).json({ error: 'No pudimos conectar con Mercado Pago' }); }
}));

// Modo demo sin credenciales de Mercado Pago (DEMO_PAYMENTS=1): simula el pago aprobado.
app.post('/api/demo-pay/:id', wrap(async (req, res) => {
  if (process.env.DEMO_PAYMENTS !== '1' || (await config()).mp_access_token) return res.status(404).end();
  const o = await orderByToken(req);
  if (!o) return res.status(404).end();
  await markPaid(o.id, 'pagado', 'demo');
  res.json({ ok: true });
}));

// Webhook de Mercado Pago: nunca confiamos en el cuerpo, consultamos el pago a la API.
app.post('/api/mp/webhook', wrap(async (req, res) => {
  try {
    const type = req.body?.type || req.query.type || req.query.topic;
    const id = req.body?.data?.id || req.query['data.id'] || req.query.id;
    if (type === 'payment' && id && (await config()).mp_access_token) await syncMpPayment(id);
  } catch (e) { console.error('webhook', e.message); }
  res.sendStatus(200);
}));
// Al volver del checkout también sincronizamos (por si el webhook tarda).
app.post('/api/orders/:id/check-payment', wrap(async (req, res) => {
  const o = await orderByToken(req);
  if (!o) return res.status(404).end();
  const pid = String(req.body?.payment_id || '');
  if (/^\d+$/.test(pid) && o.payment_status !== 'pagado' && (await config()).mp_access_token) {
    try { await syncMpPayment(pid); } catch (e) { console.error(e.message); }
  }
  res.json({ ok: true });
}));

// ----- Cocina -----
app.get('/api/kitchen/orders', auth('cocina', 'admin'), wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await loadOrders(`${KITCHEN_SQL} AND (status NOT IN ('entregado','cancelado') OR created_at > datetime('now','-3 hours')) ORDER BY id DESC LIMIT 200`));
}));
app.patch('/api/kitchen/orders/:id', auth('cocina', 'admin'), wrap(async (req, res) => {
  const o = await get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'No existe' });
  const { status, payment_status } = req.body || {};
  if (status !== undefined) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Estado inválido' });
    await run("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?", status, o.id);
  }
  if (payment_status !== undefined) {
    // Cocina marca cobrado el efectivo / transferencia al entregar.
    if (!['pagado', 'pendiente'].includes(payment_status) || o.payment_method === 'mercadopago') return res.status(400).json({ error: 'No se puede cambiar el pago de este pedido' });
    await run("UPDATE orders SET payment_status = ?, updated_at = datetime('now') WHERE id = ?", payment_status, o.id);
  }
  res.json(await loadOrder(o.id));
}));
app.get('/api/kitchen/config', auth('cocina', 'admin'), wrap(async (req, res) => {
  const c = await config();
  res.json({ name: c.name, wa_msg_buffet: c.wa_msg_buffet, wa_msg_envio: c.wa_msg_envio });
}));
// Abrir / cerrar la cocina desde la pantalla de cocina.
app.get('/api/kitchen/status', auth('cocina', 'admin'), wrap(async (req, res) => {
  const c = await config();
  res.set('Cache-Control', 'no-store');
  res.json({ manual_open: c.is_open, schedule_enabled: c.schedule.enabled, ...openState(c) });
}));
app.put('/api/kitchen/open', auth('cocina', 'admin'), wrap(async (req, res) => {
  await setSetting('is_open', req.body?.open ? '1' : '0');
  const c = await config();
  res.json({ manual_open: c.is_open, schedule_enabled: c.schedule.enabled, ...openState(c) });
}));
app.get('/api/push/key', wrap(async (req, res) => res.json({ publicKey: (await vapid()).publicKey })));
app.post('/api/push/subscribe', auth('cocina', 'admin'), wrap(async (req, res) => {
  const s = req.body;
  if (!s || typeof s.endpoint !== 'string' || !s.keys) return res.status(400).json({ error: 'Suscripción inválida' });
  await run('INSERT INTO push_subscriptions (endpoint, data) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET data = excluded.data', s.endpoint, JSON.stringify(s));
  res.json({ ok: true });
}));
app.post('/api/push/test', auth('cocina', 'admin'), wrap(async (req, res) => {
  await pushToKitchen({ title: 'Prueba de aviso', body: 'Así te van a llegar los pedidos', url: '/cocina.html' });
  res.json({ ok: true });
}));

// ----- Fotos (guardadas en la base, servidas con caché larga del CDN) -----
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 }, // el navegador ya la achica; Vercel acepta hasta 4,5 MB por pedido
  fileFilter: (req, file, cb) => cb(null, !!PHOTO_TYPES[file.mimetype]),
});
app.get('/api/photos/:id', wrap(async (req, res) => {
  const p = await get('SELECT mime, data FROM photos WHERE id = ?', String(req.params.id));
  if (!p) return res.status(404).end();
  res.set('Content-Type', p.mime);
  res.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
  res.end(Buffer.from(p.data));
}));
async function savePhoto(file) {
  if (!file) return null;
  const id = crypto.randomBytes(10).toString('hex');
  await run('INSERT INTO photos (id, mime, data) VALUES (?, ?, ?)', id, file.mimetype, file.buffer);
  return `/api/photos/${id}`;
}
async function removePhoto(url) {
  if (url && url.startsWith('/api/photos/')) await run('DELETE FROM photos WHERE id = ?', url.split('/').pop());
}

// ----- Admin -----
const isAdmin = auth('admin');
app.get('/api/admin/products', isAdmin, wrap(async (req, res) => {
  res.json(await all('SELECT * FROM products WHERE deleted = 0 ORDER BY category, sort, name'));
}));
function productFields(b) {
  const price = Math.round(Number(String(b.price ?? '').replace(/[$.\s]/g, '').replace(',', '.')));
  if (!String(b.name || '').trim()) throw new Error('Falta el nombre');
  if (!(price > 0)) throw new Error('Precio inválido');
  return {
    name: String(b.name).trim().slice(0, 80),
    description: String(b.description || '').trim().slice(0, 300),
    category: String(b.category || '').trim().slice(0, 40),
    price,
    available: b.available === undefined ? 1 : ([true, 'true', '1', 1].includes(b.available) ? 1 : 0),
  };
}
app.post('/api/admin/products', isAdmin, upload.single('photo'), wrap(async (req, res) => {
  let f;
  try { f = productFields(req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
  const photo = await savePhoto(req.file);
  const r = await run('INSERT INTO products (name, description, category, price, available, photo) VALUES (?, ?, ?, ?, ?, ?) RETURNING *',
    f.name, f.description, f.category, f.price, f.available, photo);
  res.json(r.rows[0]);
}));
app.put('/api/admin/products/:id', isAdmin, upload.single('photo'), wrap(async (req, res) => {
  const p = await get('SELECT * FROM products WHERE id = ? AND deleted = 0', Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'No existe' });
  let f;
  try { f = productFields({ ...p, ...(req.body || {}) }); } catch (e) { return res.status(400).json({ error: e.message }); }
  const photo = req.file ? await savePhoto(req.file) : (req.body?.remove_photo === '1' ? null : p.photo);
  await run('UPDATE products SET name=?, description=?, category=?, price=?, available=?, photo=? WHERE id=?',
    f.name, f.description, f.category, f.price, f.available, photo, p.id);
  if (photo !== p.photo) await removePhoto(p.photo);
  res.json(await get('SELECT * FROM products WHERE id = ?', p.id));
}));
app.delete('/api/admin/products/:id', isAdmin, wrap(async (req, res) => {
  const p = await get('SELECT * FROM products WHERE id = ?', Number(req.params.id));
  if (p) { await run('UPDATE products SET deleted = 1, photo = NULL WHERE id = ?', p.id); await removePhoto(p.photo); }
  res.json({ ok: true });
}));
app.get('/api/admin/settings', isAdmin, wrap(async (req, res) => {
  const c = await config();
  res.json({ name: c.name, is_open: c.is_open, transfer_info: c.transfer_info, wa_msg_buffet: c.wa_msg_buffet, wa_msg_envio: c.wa_msg_envio, schedule: c.schedule, state: openState(c), mp_active: c.mp_active, mp_configured: !!c.mp_access_token, mp_from_env: !!process.env.MP_ACCESS_TOKEN });
}));
app.put('/api/admin/settings', isAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.name !== undefined) await setSetting('shop_name', String(b.name).slice(0, 60));
  if (b.is_open !== undefined) await setSetting('is_open', b.is_open ? '1' : '0');
  if (b.schedule !== undefined) await setSetting('schedule', JSON.stringify(parseSchedule(JSON.stringify(b.schedule))));
  if (b.transfer_info !== undefined) await setSetting('transfer_info', String(b.transfer_info).slice(0, 300));
  for (const k of ['wa_msg_buffet', 'wa_msg_envio'])
    if (b[k] !== undefined) await setSetting(k, String(b[k]).trim().slice(0, 500) || WA_DEFAULTS[k]);
  if (b.mp_active !== undefined) await setSetting('mp_active', b.mp_active ? '1' : '0');
  if (b.mp_access_token) await setSetting('mp_access_token', String(b.mp_access_token).trim());
  res.json({ ok: true });
}));
app.get('/api/admin/sales', isAdmin, wrap(async (req, res) => {
  res.json(await all(`SELECT date(created_at, '-3 hours') AS day, COUNT(*) AS orders, SUM(total) AS total,
      SUM(CASE WHEN payment_status = 'pagado' THEN total ELSE 0 END) AS paid
    FROM orders WHERE status != 'cancelado' AND ${KITCHEN_SQL} GROUP BY day ORDER BY day DESC LIMIT 30`));
}));

app.use((err, req, res, next) => {
  console.error(err);
  const big = err.code === 'LIMIT_FILE_SIZE';
  const dbMsg = dbInfo.error && err.message === dbInfo.error;
  res.status(big ? 400 : 500).json({ error: big ? 'La foto es muy pesada' : dbMsg ? dbInfo.error : 'Error interno' });
});

app._test = { openState, parseSchedule };
if (require.main === module) app.listen(PORT, () => console.log(`Holly Fish en ${BASE_URL}`));
module.exports = app;
