'use strict';
/**
 * NeoHaul — plataforma de operación para Grupo NeoHaul (acarreo para HTR).
 * Montado en /neohaul. Construido con lo que NeoHaul nos contó (reunión del
 * 23-oct, mapa del proceso del 27-oct, presentación del 5-nov).
 *
 * El flujo, una sola captura por viaje:
 *   pedido -> asignación -> viaje (foto del ticket, Andrés confirma)
 *   -> estimación semanal por obra -> requisición FOR-FYC-01 (IVA 16%, ret. 4%)
 *   -> folio CFDI -> cobro; en paralelo gastos por camión, diésel repartido por
 *   km, nómina con comisión sobre viajes confirmados, taller; y el tablero del jueves.
 *
 * REGLAS QUE NO SE NEGOCIAN (la SIT las ataca):
 *  - Todo importe lo calcula money.js en el servidor. Ninguna petición puede
 *    fijar un importe, un subtotal ni un total; el precio sale de la tarifa.
 *  - El tenant sale de la sesión, nunca del cuerpo. Un id de otro tenant = 404.
 *  - Un viaje solo entra a una estimación si está CONFIRMADO, y una vez en una
 *    estimación ya no se edita ni se borra (se libera borrando la estimación en borrador).
 *  - La lectura del ticket es una PROPUESTA; nada se guarda hasta que Andrés confirma.
 *  - Nada se envía por WhatsApp desde el servidor: la app arma el mensaje y cada
 *    quien lo envía desde su propio WhatsApp. No hay transporte en este vertical.
 *  - El tablero solo muestra cifras de filas reales; un camión sin costos
 *    capturados dice "sin costos capturados", nunca una ganancia.
 *
 * ROLES: owner (Digit2AI, contraseña del CRM) · soporte = SUPER ADMINISTRADOR (todo, como el dueño; lo da el director o el dueño) ·
 * director (Osbaldo) · administrador (lee, agrega y modifica, NUNCA borra ni cancela) ·
 * capturista (Andrés) · contador (solo lectura).
 */
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { QueryTypes } = require('sequelize');
const db = require('./db');
const schema = require('./schema');
const M = require('./money');
const llm = require('./llm');
const D = require('./docs');
const A = require('./analytics');
const H = require('./hallazgos');

const router = express.Router();
const OWNER_EMAIL = String(process.env.NEOHAUL_OWNER_EMAIL || 'mstagg@digit2ai.com').toLowerCase();
const SECRET = process.env.NEOHAUL_JWT_SECRET || process.env.JWT_SECRET || '';
const COOKIE = 'nh_token';
const AUD = 'neohaul';
const MAX_FILE = Number(process.env.NEOHAUL_MAX_FILE_MB || 10) * 1024 * 1024;
const ROLES = ['soporte', 'director', 'administrador', 'capturista', 'contador'];
const SUPER = ['owner', 'soporte']; // hacen absolutamente todo, incluido crear directores y soporte
const EMPRESAS = ['NeoHaul', 'TTS', 'SEMAQSA', 'Externo'];
const UNIDADES = ['tonelada', 'dia', 'viaje'];
const CATEG_GASTO = ['diesel', 'refacciones', 'taller', 'llantas', 'casetas', 'maniobras', 'talachas', 'renta_equipo', 'nomina', 'otros'];
const DIAS = ['lun', 'mar', 'mie', 'jue', 'vie', 'sab', 'dom'];
const INCIDENCIAS = ['asistio', 'retardo', 'falto', 'incapacidad', 'vacaciones', 'descanso'];

let TENANT_SEED = null;
const ready = schema.init(db).then((id) => { TENANT_SEED = id; }).catch((e) => { console.error('[neohaul] schema init failed:', e.message); throw e; });
ready.catch(() => {});

/* ── helpers ─────────────────────────────────────────────────────────── */
const sel = (sql, replacements = {}, t) => db.query(sql, { replacements, type: QueryTypes.SELECT, transaction: t });
const one = async (sql, r, t) => (await sel(sql, r, t))[0] || null;
const exec = (sql, replacements = {}, t) => db.query(sql, { replacements, transaction: t });
const str = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);
const strOrNull = (v, max) => str(v, max) || null;
const date = (v) => (M.lunes(v) ? String(v) : null); // valida fecha real YYYY-MM-DD
const intId = (v) => (/^\d{1,9}$/.test(String(v == null ? '' : v)) ? Number(v) : null);
const num = (v) => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
const moneyIn = (v) => { const n = num(v); return n == null || n < 0 || n > 1e9 ? null : Math.round(n * 100) / 100; };
const hoyMx = () => new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10); // Monterrey, UTC-6
function audit(req, action, detail) {
  exec('INSERT INTO nh_activity (tenant_id,user_id,user_email,action,detail) VALUES (:t,:u,:e,:a,:d)',
    { t: req.tenant, u: req.user ? req.user.id : null, e: req.user ? req.user.email : null, a: action,
      d: str((detail == null ? '' : String(detail)) + (req.get && req.get('X-NeoHaul-Via') === 'dalia' ? ' (vía Dalia)' : ''), 500) || null })
    .catch((e) => console.error('[neohaul] audit:', e.message));
}
function tempPassword() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const b = crypto.randomBytes(14); let s = '';
  for (let i = 0; i < 14; i++) s += abc[b[i] % abc.length];
  return s;
}
function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function setCookie(res, value, maxAgeSec) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/neohaul; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}
const fp = (hash) => crypto.createHmac('sha256', SECRET).update(String(hash || 'crm')).digest('hex').slice(0, 16);
const attempts = new Map();
function tooMany(key, max = 10) {
  const now = Date.now(); const a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (a.length) attempts.set(key, a); else attempts.delete(key);
  return a.length >= max;
}
function noteAttempt(key) {
  if (attempts.size > 5000) attempts.clear(); // tope de memoria
  const a = attempts.get(key) || []; a.push(Date.now()); attempts.set(key, a);
}

/** Tipo por los primeros bytes, nunca por el nombre. */
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.slice(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (buf.slice(4, 12).toString() === 'ftypheic' || buf.slice(4, 12).toString() === 'ftypheix' || buf.slice(4, 12).toString() === 'ftypmif1') return 'image/heic';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'application/zip';
  return null;
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 1 } });

/* ── shell ───────────────────────────────────────────────────────────── */
router.use((req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
router.get('/health', async (req, res) => {
  let dbOk = false; try { await ready; await sel('SELECT 1 AS ok'); dbOk = true; } catch (_) {}
  res.json({ service: 'neohaul', ok: dbOk && !!SECRET, database: dbOk, signing_secret: !!SECRET, ticket_reader: llm.aiEnabled() ? 'modelo' : 'captura_manual' });
});
// Guía narrada (Dalia). Pública como la pantalla de ingreso: solo muestra capturas con datos de ejemplo.
// VA ANTES del static: public/presentacion/ es la carpeta de capturas y el static redirigía la página a
// /presentacion/, donde las imágenes relativas quedaban una carpeta más adentro y ninguna se veía.
// Las imágenes van con ruta absoluta: la página funciona en /presentacion y en /presentacion/ (un
// navegador guarda aquel 301 viejo; redirigir de vuelta haría un ciclo).
/* ── pago de las facturas de Digit2AI con Stripe, con la marca de Digit2AI ──
 * Igual que gsm-proposal (Synthex): una Checkout Session por clic con branding_settings (API clover), porque
 * un Payment Link no se puede personalizar por enlace. Los montos viven aquí, nunca en la petición.
 * La mensualidad cobra $497 el día que se paga y se repite cada mes en esa fecha (el dueño prefirió eso a mostrar
 * $0 hoy con el primer cargo el día 1: confundía). La factura pide pagarla el 1 de diciembre. */
const PAGOS = Object.freeze({
  configuracion: { mode: 'payment', cents: 70000, name: 'Digit2AI · NeoHaul - Configuración del entorno (pago único)', factura: 'D2-NH-2026-001' },
  mensualidad: { mode: 'subscription', cents: 49700, name: 'Digit2AI · NeoHaul - Plataforma SaaS (mensual)', factura: 'D2-NH-2026-002' }
});
const STRIPE_BRAND = {
  display_name: 'Digit2AI',
  logo: { type: 'url', url: 'https://aiagent.ringlypro.com/stripe/digit2ai-wordmark-white.png' },
  icon: { type: 'url', url: 'https://aiagent.ringlypro.com/stripe/digit2ai-icon.png' },
  background_color: '#0B1630', button_color: '#0057F0', border_style: 'rounded', font_family: 'inter'
};
function primeroDelMesSiguiente(now = Date.now()) {
  const mx = new Date(now - 6 * 3600e3); // Monterrey, UTC-6
  return Math.floor(Date.UTC(mx.getUTCFullYear(), mx.getUTCMonth() + 1, 1, 6, 0, 0) / 1000); // 00:00 en Monterrey
}
const pagoHits = new Map();
router.get('/pagar/:item', async (req, res) => {
  const item = Object.prototype.hasOwnProperty.call(PAGOS, req.params.item) ? PAGOS[req.params.item] : null;
  if (!item) return res.status(404).send('No existe.');
  const ip = req.ip || ''; const now = Date.now();
  const l = (pagoHits.get(ip) || []).filter((t) => now - t < 600000); l.push(now); pagoHits.set(ip, l);
  if (pagoHits.size > 5000) pagoHits.clear();
  if (l.length > 20) return res.status(429).send('Demasiados intentos. Espera unos minutos.');
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return res.status(503).send('Pagos no configurados.');
  try {
    const stripe = module.exports._stripe || require('stripe')(key);
    const back = 'https://neohaul.digit2ai.com/neohaul/pago';
    const meta = { cliente: 'Grupo NeoHaul', factura: item.factura, item: req.params.item };
    const session = await stripe.checkout.sessions.create({
      mode: item.mode,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: item.cents, product_data: { name: item.name, images: ['https://aiagent.ringlypro.com/stripe/digit2ai-round.png'] }, ...(item.mode === 'subscription' ? { recurring: { interval: 'month' } } : {}) } }],
      metadata: meta,
      ...(item.mode === 'subscription'
        ? { subscription_data: { metadata: meta, description: 'Plataforma NeoHaul — cargo mensual' } }
        : { payment_intent_data: { metadata: meta, statement_descriptor_suffix: 'DIGIT2AI' }, invoice_creation: { enabled: true } }),
      branding_settings: STRIPE_BRAND,
      locale: 'es',
      success_url: back + '?estado=ok&f=' + item.factura,
      cancel_url: back + '?estado=cancelado'
    }, { apiVersion: '2025-09-30.clover' });
    res.redirect(303, session.url);
  } catch (e) {
    console.error('[neohaul] pagar:', e.message);
    res.status(502).send('No se pudo abrir el pago. Inténtalo de nuevo o usa la transferencia.');
  }
});
router.get('/pago', (req, res) => {
  const ok = req.query.estado === 'ok';
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).type('html').send('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Digit2AI · Pago</title>' +
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#0b1630;color:#fff;text-align:center"><div style="max-width:440px;padding:24px">' +
    '<img src="https://aiagent.ringlypro.com/stripe/digit2ai-wordmark-white.png" alt="Digit2AI" style="height:44px;margin-bottom:22px">' +
    (ok ? '<h1 style="font-size:24px">Gracias</h1><p style="opacity:.8">Stripe está confirmando tu pago y te enviará el recibo por correo.</p>'
      : '<h1 style="font-size:24px">Pago no completado</h1><p style="opacity:.8">No se hizo ningún cargo. Puedes volver a la factura e intentarlo de nuevo, o pagar por transferencia.</p>') +
    '<a href="/neohaul/" style="display:inline-block;margin-top:14px;padding:12px 20px;border-radius:10px;background:#0057F0;color:#fff;text-decoration:none;font-weight:700">Ir a NeoHaul</a></div></body></html>');
});
router.get(['/presentacion', '/guia'], (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, '..', 'public', 'presentacion.html')); });
router.use(express.static(path.join(__dirname, '..', 'public'), { index: false, redirect: false }));
router.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, '..', 'public', 'app.html')); });

/* ── api ─────────────────────────────────────────────────────────────── */
const api = express.Router();
// Express 4 no atrapa errores de handlers async: un rechazo sin atrapar tumbaría
// todo el CRM. Cada handler registrado en `api` pasa por aquí.
const safe = (fn) => (typeof fn === 'function' && fn.length <= 3 ? (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next) : fn);
for (const m of ['get', 'post', 'patch', 'put', 'delete', 'use']) {
  const orig = api[m].bind(api);
  api[m] = (...args) => orig(...args.map(safe));
}
router.use('/api/v1', api);
// El parser global de src/app.js (500mb) corre antes que este; el tope real es este chequeo.
api.use((req, res, next) => (/json/.test(req.get('content-type') || '') && Number(req.get('content-length') || 0) > 300 * 1024 ? res.status(413).json({ error: 'archivo_muy_grande' }) : next()));
api.use(express.json({ limit: '300kb' }));
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
api.use(async (req, res, next) => {
  if (!SECRET) return res.status(503).json({ error: 'not_configured' });
  try { await ready; } catch (_) { return res.status(503).json({ error: 'database_unavailable' }); }
  if (!['GET', 'HEAD'].includes(req.method) && req.get('X-NeoHaul') !== '1') return res.status(403).json({ error: 'missing_header' });
  next();
});

/** Huella del dueño: el hash de su contraseña del CRM, para que cambiarla cierre sus sesiones aquí. */
async function ownerCrmHash(email) {
  if (module.exports._verifyOwner) return 'test-owner';
  try { const u = await one('SELECT password_hash FROM users WHERE LOWER(email)=:e LIMIT 1', { e: email }); return u ? u.password_hash : null; } catch (_) { return null; }
}
async function verifyOwnerAgainstCrm(email, password) {
  if (module.exports._verifyOwner) return module.exports._verifyOwner(email, password);
  try {
    const u = await one('SELECT password_hash FROM users WHERE LOWER(email)=:e LIMIT 1', { e: email });
    return !!(u && u.password_hash && (await bcrypt.compare(password, u.password_hash)));
  } catch (_) { return false; }
}

api.post('/auth/login', async (req, res) => {
  const email = str(req.body && req.body.email, 200).toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const key = (req.ip || '') + '|' + email;
  if (tooMany(key) || tooMany('email|' + email, 25)) return res.status(429).json({ error: 'too_many_attempts' });
  if (!email || !password) return res.status(400).json({ error: 'missing_credentials' });
  let user = await one('SELECT * FROM nh_users WHERE LOWER(email)=:e', { e: email });
  let ok = false;
  if (user && user.password_hash) ok = await bcrypt.compare(password, user.password_hash);
  else if (email === OWNER_EMAIL && (!user || user.role === 'owner')) {
    ok = await verifyOwnerAgainstCrm(email, password);
    if (ok && !user) {
      const tid = TENANT_SEED || ((await one('SELECT id FROM nh_tenants ORDER BY id LIMIT 1')) || {}).id;
      if (!tid) return res.status(503).json({ error: 'sin_empresa' });
      await exec("INSERT INTO nh_users (tenant_id,email,name,role,must_change) VALUES (:t,:e,'Digit2AI','owner',FALSE) ON CONFLICT DO NOTHING", { t: tid, e: email });
      user = await one('SELECT * FROM nh_users WHERE LOWER(email)=:e', { e: email });
    }
  } else await bcrypt.compare(password, '$2a$12$abcdefghijklmnopqrstuuJcB6W6fK3k0n1i3m3e0YcJ9mL0pQkS.');
  if (!ok || !user || !user.active) { noteAttempt(key); noteAttempt('email|' + email); return res.status(401).json({ error: 'invalid_credentials' }); }
  await exec('UPDATE nh_users SET last_login=NOW() WHERE id=:id', { id: user.id });
  const hashForFp = user.role === 'owner' ? await ownerCrmHash(email) : user.password_hash;
  setCookie(res, jwt.sign({ uid: user.id, fp: fp(hashForFp) }, SECRET, { audience: AUD, expiresIn: '12h' }), 12 * 3600);
  res.json({ ok: true, must_change: !!user.must_change });
});
api.post('/auth/logout', (req, res) => { setCookie(res, '', 0); res.json({ ok: true }); });

// Desde aquí, sesión obligatoria. El usuario se relee en cada petición.
api.use(async (req, res, next) => {
  const t = readCookie(req, COOKIE);
  if (!t) return res.status(401).json({ error: 'not_signed_in' });
  let p; try { p = jwt.verify(t, SECRET, { audience: AUD }); } catch (_) { return res.status(401).json({ error: 'not_signed_in' }); }
  const u = await one('SELECT id,tenant_id,email,name,phone,role,must_change,active,password_hash FROM nh_users WHERE id=:id', { id: p.uid });
  if (!u || !u.active) return res.status(401).json({ error: 'not_signed_in' });
  const hashForFp = u.role === 'owner' ? await ownerCrmHash(u.email) : u.password_hash;
  if (!hashForFp && u.role === 'owner') return res.status(401).json({ error: 'not_signed_in' });
  if (fp(hashForFp) !== p.fp) return res.status(401).json({ error: 'not_signed_in' });
  delete u.password_hash;
  req.user = u; req.tenant = u.tenant_id;
  next();
});
api.get('/auth/me', async (req, res) => {
  const t = await one('SELECT id,name FROM nh_tenants WHERE id=:t', { t: req.tenant });
  res.json({ user: req.user, tenant: t, ticket_reader: llm.aiEnabled(), semana_inicio: await semanaDow(req.tenant) });
});
api.post('/auth/password', async (req, res) => {
  const cur = String((req.body && req.body.current) || ''), nw = String((req.body && req.body.new) || '');
  if (req.user.role === 'owner') return res.status(400).json({ error: 'owner_uses_crm_password' });
  if (nw.length < 10) return res.status(400).json({ error: 'password_too_short' });
  const row = await one('SELECT password_hash FROM nh_users WHERE id=:id', { id: req.user.id });
  if (!row || !(await bcrypt.compare(cur, row.password_hash))) return res.status(401).json({ error: 'wrong_current_password' });
  const hash = await bcrypt.hash(nw, 12);
  await exec('UPDATE nh_users SET password_hash=:h, must_change=FALSE WHERE id=:id', { h: hash, id: req.user.id });
  setCookie(res, jwt.sign({ uid: req.user.id, fp: fp(hash) }, SECRET, { audience: AUD, expiresIn: '12h' }), 12 * 3600);
  audit(req, 'password_changed', null);
  res.json({ ok: true });
});
api.use((req, res, next) => (req.user.must_change ? res.status(403).json({ error: 'must_change_password' }) : next()));

const isSuper = (req) => SUPER.includes(req.user.role);
const canEdit = (req) => ['owner', 'soporte', 'director', 'administrador', 'capturista'].includes(req.user.role);
const canAdmin = (req) => ['owner', 'soporte', 'director', 'administrador'].includes(req.user.role); // tarifas y parámetros
const canUsers = (req) => ['owner', 'soporte', 'director'].includes(req.user.role); // cuentas de usuario
// Preguntar a Dalia es leer: el contador (solo lectura) también puede.
api.use((req, res, next) => (['GET', 'HEAD'].includes(req.method) || canEdit(req) || req.path === '/dalia/chat' || req.path === '/reportes' ? next() : res.status(403).json({ error: 'read_only' })));
const adminOnly = (req, res, next) => (canAdmin(req) ? next() : res.status(404).json({ error: 'not_found' }));
const usersOnly = (req, res, next) => (canUsers(req) ? next() : res.status(404).json({ error: 'not_found' }));
// El administrador agrega y modifica, pero no borra: ningún DELETE, ni cancelar una factura, ni desactivar una cuenta.
api.use((req, res, next) => {
  if (req.user.role !== 'administrador') return next();
  const b = req.body || {};
  const borra = req.method === 'DELETE' || (req.method === 'PATCH' && /^\/facturas\/\d+$/.test(req.path) && b.estado === 'cancelada')
    || (req.method === 'PATCH' && /^\/usuarios\/\d+$/.test(req.path) && b.active === false);
  return borra ? res.status(403).json({ error: 'sin_permiso_borrar' }) : next();
});

/** Fila del tenant o null. Toda lectura por id pasa por aquí. */
const own = (table, id, t) => one(`SELECT * FROM ${table} WHERE id=:id AND tenant_id=:t`, { id, t: t }, undefined);

/* ── semana operativa por empresa (NeoHaul: jueves a miércoles) ──────── */
const semCache = new Map();
async function semanaDow(tenant) {
  const c = semCache.get(tenant);
  if (c && c.at > Date.now() - 15000) return c.dow;
  const r = await one('SELECT semana_inicio FROM nh_tenants WHERE id=:t', { t: tenant });
  const dow = r && r.semana_inicio != null && r.semana_inicio >= 0 && r.semana_inicio <= 6 ? Number(r.semana_inicio) : 0;
  semCache.set(tenant, { dow, at: Date.now() });
  return dow;
}
/** Primer día de la semana operativa que contiene la fecha (o null si la fecha no es válida). */
const iniSem = async (tenant, fecha) => (fecha ? M.inicioSemana(fecha, await semanaDow(tenant)) : null);
const DOW_NOMBRE = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];

/* ── catálogos (camiones, choferes, clientes, obras, tarifas) ────────── */
const BAD = Symbol('invalido');
const tel = (v) => { if (v === '' || v == null) return null; const w = D.waNumero(v); return w ? '+' + w : BAD; };
const CAT = {
  trucks: { table: 'nh_trucks', order: "CASE empresa WHEN 'NeoHaul' THEN 0 WHEN 'TTS' THEN 1 WHEN 'SEMAQSA' THEN 2 ELSE 3 END, unidad",
    fields: { empresa: (v) => (EMPRESAS.includes(v) ? v : undefined), unidad: (v) => str(v, 60) || undefined, tipo: (v) => strOrNull(v, 60),
      capacidad_m3: (v) => num(v), placas: (v) => strOrNull(v, 30), chofer_id: (v) => intId(v), notas: (v) => strOrNull(v, 500), active: (v) => !!v },
    // Un camión de NeoHaul es propio (sus costos cuentan en el tablero). Si se da la placa y un número económico corto,
    // el nombre queda como los demás: "RG-06-35-B (01)".
    derive: (o) => {
      if (o.empresa) o.propio = o.empresa === 'NeoHaul';
      if (o.placas) o.placas = o.placas.toUpperCase().replace(/\s+/g, '-').replace(/-+/g, '-');
      if (o.placas && o.unidad && o.unidad.length <= 6 && !D.placaKey(o.unidad).includes(D.placaKey(o.placas))) o.unidad = `${o.placas} (${o.unidad})`;
    },
    required: ['empresa', 'unidad'] },
  drivers: { table: 'nh_drivers', order: 'nombre',
    fields: { nombre: (v) => str(v, 160) || undefined, telefono: tel, empresa: (v) => (EMPRESAS.includes(v) ? v : undefined),
      puesto: (v) => (['chofer', 'mecanico'].includes(v) ? v : undefined), salario_semanal: (v) => moneyIn(v), active: (v) => !!v,
      comision_pct: (v) => (v === '' || v == null ? null : num(v) != null && num(v) >= 0 && num(v) <= 15 ? num(v) : undefined),
      fecha_ingreso: (v) => (v ? date(v) || undefined : null), fecha_baja: (v) => (v ? date(v) || undefined : null), notas: (v) => strOrNull(v, 300) },
    required: ['nombre'] },
  clients: { table: 'nh_clients', order: 'nombre', fields: { nombre: (v) => str(v, 200) || undefined, rfc: (v) => strOrNull(v, 20), active: (v) => !!v }, required: ['nombre'] },
  obras: { table: 'nh_obras', order: 'nombre',
    fields: { client_id: (v) => intId(v), nombre: (v) => str(v, 200) || undefined, clave: (v) => strOrNull(v, 40), ingeniero: (v) => strOrNull(v, 160),
      ingeniero_tel: tel, active: (v) => !!v },
    required: ['client_id', 'nombre'], refs: { client_id: 'nh_clients' } },
  tarifas: { table: 'nh_tarifas', order: 'nombre',
    fields: { nombre: (v) => str(v, 200) || undefined, material: (v) => strOrNull(v, 60), origen: (v) => strOrNull(v, 120), destino: (v) => strOrNull(v, 120),
      unidad: (v) => (UNIDADES.includes(v) ? v : undefined), precio: (v) => moneyIn(v), por_confirmar: (v) => !!v, nota: (v) => strOrNull(v, 300), active: (v) => !!v,
      planta_id: (v) => (v ? intId(v) : null), obra_id: (v) => (v ? intId(v) : null) },
    required: ['nombre', 'unidad', 'precio'], refs: { planta_id: 'nh_plantas', obra_id: 'nh_obras' } },
  plantas: { table: 'nh_plantas', order: 'nombre', fields: { nombre: (v) => str(v, 120) || undefined, clave: (v) => strOrNull(v, 40), active: (v) => !!v }, required: ['nombre'] }
};
function pick(spec, body, partial) {
  const out = {};
  for (const [k, fn] of Object.entries(spec.fields)) {
    if (!body || !(k in body)) continue;
    const v = fn(body[k]);
    if (v === BAD) return { error: 'telefono_invalido' };
    if (v !== undefined) out[k] = v;
  }
  if (!partial) for (const k of spec.required) if (out[k] == null) return { error: 'missing_' + k };
  if (spec.derive) spec.derive(out);
  return { row: out };
}
async function refsOk(spec, row, t) {
  for (const [k, table] of Object.entries(spec.refs || {})) if (row[k] != null && !(await own(table, row[k], t))) return false;
  if (row.chofer_id != null && !(await own('nh_drivers', row.chofer_id, t))) return false;
  return true;
}
/** ¿Otra unidad activa de la empresa ya tiene esa placa? (se compara sin espacios ni guiones). */
async function placaUsada(tenant, placas, exceptId) {
  if (!placas) return false;
  const rows = await sel('SELECT id, placas FROM nh_trucks WHERE tenant_id=:t AND active AND placas IS NOT NULL', { t: tenant });
  return rows.some((r) => r.id !== exceptId && D.placaKey(r.placas) === D.placaKey(placas));
}
// Las tarifas fijan cada importe: solo director/dueño las cambian, y el cambio queda con precio anterior y nuevo.
api.use(['/tarifas', '/tarifas/:id'], (req, res, next) => (['GET', 'HEAD'].includes(req.method) || canAdmin(req) ? next() : res.status(403).json({ error: 'solo_director' })));
for (const [name, spec] of Object.entries(CAT)) {
  api.get('/' + name, async (req, res) => res.json(await sel(`SELECT * FROM ${spec.table} WHERE tenant_id=:t ORDER BY ${spec.order}`, { t: req.tenant })));
  api.post('/' + name, async (req, res) => {
    const { row, error } = pick(spec, req.body, false);
    if (error) return res.status(400).json({ error });
    if (!(await refsOk(spec, row, req.tenant))) return res.status(404).json({ error: 'not_found' });
    if (name === 'trucks' && (await placaUsada(req.tenant, row.placas))) return res.status(409).json({ error: 'placa_duplicada' });
    const cols = Object.keys(row);
    const [r] = await exec(`INSERT INTO ${spec.table} (tenant_id,${cols.join(',')}) VALUES (:tenant_id,${cols.map((c) => ':' + c).join(',')}) RETURNING *`, { ...row, tenant_id: req.tenant });
    audit(req, name + '_created', r[0].id);
    res.status(201).json(r[0]);
  });
  api.patch('/' + name + '/:id', async (req, res) => {
    const id = intId(req.params.id);
    if (!id || !(await own(spec.table, id, req.tenant))) return res.status(404).json({ error: 'not_found' });
    const before0 = await own(spec.table, id, req.tenant);
    const body = { ...(req.body || {}) };
    for (const k of ['telefono', 'ingeniero_tel']) if (k in body && String(body[k] || '') === String(before0[k] || '')) delete body[k]; // un teléfono viejo sin tocar no bloquea editar lo demás
    const { row, error } = pick(spec, body, true);
    if (error) return res.status(400).json({ error });
    if (!Object.keys(row).length) return res.status(400).json({ error: 'nothing_to_update' });
    if (!(await refsOk(spec, row, req.tenant))) return res.status(404).json({ error: 'not_found' });
    if (name === 'trucks' && (await placaUsada(req.tenant, row.placas, id))) return res.status(409).json({ error: 'placa_duplicada' });
    const before = await own(spec.table, id, req.tenant);
    const [r] = await exec(`UPDATE ${spec.table} SET ${Object.keys(row).map((c) => `${c}=:${c}`).join(',')} WHERE id=:id AND tenant_id=:tenant_id RETURNING *`, { ...row, id, tenant_id: req.tenant });
    audit(req, name + '_updated', name === 'tarifas' && 'precio' in row ? `${id} precio ${M.pesos(before.precio)} -> ${M.pesos(row.precio)}` : id);
    res.json(r[0]);
  });
}

/* ── pedidos y asignación ────────────────────────────────────────────── */
api.get('/pedidos', async (req, res) => {
  const desde = date(req.query.desde) || M.sumarDias(hoyMx(), -14);
  const rows = await sel(`SELECT p.*, o.nombre AS obra, o.ingeniero, o.ingeniero_tel FROM nh_pedidos p JOIN nh_obras o ON o.id=p.obra_id AND o.tenant_id=p.tenant_id
    WHERE p.tenant_id=:t AND p.fecha>=:d ORDER BY p.fecha DESC, p.id DESC`, { t: req.tenant, d: desde });
  const asig = await sel(`SELECT a.*, k.unidad, k.empresa, d.nombre AS chofer, d.telefono FROM nh_asignaciones a
    JOIN nh_trucks k ON k.id=a.truck_id AND k.tenant_id=a.tenant_id LEFT JOIN nh_drivers d ON d.id=a.driver_id AND d.tenant_id=a.tenant_id
    WHERE a.tenant_id=:t`, { t: req.tenant });
  rows.forEach((p) => { p.asignaciones = asig.filter((a) => a.pedido_id === p.id); });
  res.json(rows);
});
api.post('/pedidos', async (req, res) => {
  const b = req.body || {};
  const fecha = date(b.fecha) || hoyMx(), obra = intId(b.obra_id), tarifa = b.tarifa_id ? intId(b.tarifa_id) : null;
  const camiones = Math.max(1, Math.min(60, Math.round(num(b.camiones) || 1)));
  if (!obra || !(await own('nh_obras', obra, req.tenant))) return res.status(404).json({ error: 'obra_not_found' });
  if (tarifa && !(await own('nh_tarifas', tarifa, req.tenant))) return res.status(404).json({ error: 'tarifa_not_found' });
  const [r] = await exec(`INSERT INTO nh_pedidos (tenant_id,fecha,obra_id,tarifa_id,material,camiones,solicitante,notas,created_by)
    VALUES (:t,:f,:o,:ta,:m,:c,:s,:n,:u) RETURNING *`,
    { t: req.tenant, f: fecha, o: obra, ta: tarifa, m: strOrNull(b.material, 60), c: camiones, s: strOrNull(b.solicitante, 160), n: strOrNull(b.notas, 500), u: req.user.id });
  audit(req, 'pedido_created', r[0].id);
  res.status(201).json(r[0]);
});
/** Pega el mensaje de WhatsApp del pedido: propone obra, camiones, fecha y material. No guarda nada. */
api.post('/pedidos/leer', async (req, res) => {
  const texto = str(req.body && req.body.texto, 1000);
  if (!texto) return res.status(400).json({ error: 'falta_texto' });
  const obras = await sel('SELECT id, nombre, clave, active FROM nh_obras WHERE tenant_id=:t', { t: req.tenant });
  const p = D.parsePedido(texto, { obras, hoy: hoyMx() });
  if (p.obra_id) {
    const tarifas = await sel('SELECT id, nombre, material, planta_id, obra_id, active FROM nh_tarifas WHERE tenant_id=:t AND active', { t: req.tenant });
    const t = D.elegirTarifa(tarifas, { obra_id: p.obra_id, material: p.material });
    p.tarifa_id = t.tarifa_id;
  }
  res.json(p);
});
api.patch('/pedidos/:id', async (req, res) => {
  const id = intId(req.params.id), p = id && (await own('nh_pedidos', id, req.tenant));
  if (!p) return res.status(404).json({ error: 'not_found' });
  const estado = ['abierto', 'asignado', 'cerrado', 'cancelado'].includes(req.body && req.body.estado) ? req.body.estado : p.estado;
  const camiones = req.body && req.body.camiones != null ? Math.max(1, Math.min(60, Math.round(num(req.body.camiones) || 1))) : p.camiones;
  const [r] = await exec('UPDATE nh_pedidos SET estado=:e, camiones=:c WHERE id=:id AND tenant_id=:t RETURNING *', { e: estado, c: camiones, id, t: req.tenant });
  res.json(r[0]);
});
/** Camiones libres en una fecha: activos y sin asignación en un pedido abierto o asignado ese día. Prioridad: propios, hermanas, externos. */
api.get('/disponibles', async (req, res) => {
  const fecha = date(req.query.fecha) || hoyMx();
  res.json(await sel(`SELECT k.*, d.nombre AS chofer, d.telefono FROM nh_trucks k LEFT JOIN nh_drivers d ON d.id=k.chofer_id AND d.tenant_id=k.tenant_id
    WHERE k.tenant_id=:t AND k.active AND NOT EXISTS (SELECT 1 FROM nh_asignaciones a JOIN nh_pedidos p ON p.id=a.pedido_id AND p.tenant_id=a.tenant_id
      WHERE a.truck_id=k.id AND a.tenant_id=:t AND p.fecha=:f AND p.estado IN ('abierto','asignado'))
    ORDER BY ${CAT.trucks.order.replace(/\bempresa\b/, 'k.empresa').replace(/\bunidad\b/, 'k.unidad')}`, { t: req.tenant, f: fecha })); // nh_drivers también tiene empresa: sin prefijo, Postgres la rechaza por ambigua
});
api.post('/pedidos/:id/asignar', async (req, res) => {
  const id = intId(req.params.id), p = id && (await own('nh_pedidos', id, req.tenant));
  const truck = intId(req.body && req.body.truck_id), driver = req.body && req.body.driver_id ? intId(req.body.driver_id) : null;
  if (!p || !truck || !(await own('nh_trucks', truck, req.tenant))) return res.status(404).json({ error: 'not_found' });
  if (driver && !(await own('nh_drivers', driver, req.tenant))) return res.status(404).json({ error: 'not_found' });
  const busy = await one(`SELECT p.id FROM nh_asignaciones a JOIN nh_pedidos p ON p.id=a.pedido_id AND p.tenant_id=a.tenant_id
    WHERE a.tenant_id=:t AND a.truck_id=:k AND p.fecha=:f AND p.estado IN ('abierto','asignado') AND p.id<>:id`, { t: req.tenant, k: truck, f: p.fecha, id });
  if (busy) return res.status(409).json({ error: 'truck_busy', pedido_id: busy.id });
  await exec('INSERT INTO nh_asignaciones (tenant_id,pedido_id,truck_id,driver_id) VALUES (:t,:p,:k,:d) ON CONFLICT (pedido_id,truck_id) DO UPDATE SET driver_id=EXCLUDED.driver_id',
    { t: req.tenant, p: id, k: truck, d: driver });
  const [[c]] = await exec('SELECT COUNT(*)::int AS n FROM nh_asignaciones WHERE pedido_id=:p AND tenant_id=:t', { p: id, t: req.tenant });
  if (c.n >= p.camiones && p.estado === 'abierto') await exec("UPDATE nh_pedidos SET estado='asignado' WHERE id=:p AND tenant_id=:t", { p: id, t: req.tenant });
  audit(req, 'asignado', `pedido ${id} camión ${truck}`);
  res.json({ ok: true });
});
api.delete('/pedidos/:id/asignar/:truck', async (req, res) => {
  const id = intId(req.params.id), truck = intId(req.params.truck);
  if (!id || !(await own('nh_pedidos', id, req.tenant))) return res.status(404).json({ error: 'not_found' });
  await exec('DELETE FROM nh_asignaciones WHERE pedido_id=:p AND truck_id=:k AND tenant_id=:t', { p: id, k: truck, t: req.tenant });
  await exec("UPDATE nh_pedidos SET estado='abierto' WHERE id=:p AND tenant_id=:t AND estado='asignado'", { p: id, t: req.tenant });
  res.json({ ok: true });
});
api.post('/pedidos/:id/avisado', async (req, res) => {
  const id = intId(req.params.id), truck = intId(req.body && req.body.truck_id);
  if (!id || !(await own('nh_pedidos', id, req.tenant))) return res.status(404).json({ error: 'not_found' });
  await exec('UPDATE nh_asignaciones SET avisado_at=NOW() WHERE pedido_id=:p AND truck_id=:k AND tenant_id=:t', { p: id, k: truck, t: req.tenant });
  res.json({ ok: true });
});

/* ── archivos (fotos de ticket, vale, factura) ───────────────────────── */
async function storeFile(req, kind, file) {
  const type = sniff(file.buffer);
  if (type === 'image/heic') return { error: 'heic', status: 415 };
  if (!['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(type)) return { error: 'tipo_no_permitido', status: 415 };
  let data = file.buffer, mime = type;
  if (type.startsWith('image/')) {
    try {
      const sharp = require('sharp');
      data = await sharp(file.buffer, { limitInputPixels: 40e6 }).rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
      mime = 'image/jpeg';
    } catch (_) { return { error: 'imagen_ilegible', status: 415 }; }
  }
  const [r] = await exec('INSERT INTO nh_files (tenant_id,kind,filename,mime,size,data,uploaded_by) VALUES (:t,:k,:f,:m,:s,:d,:u) RETURNING id',
    { t: req.tenant, k: kind, f: str(file.originalname, 200) || null, m: mime, s: data.length, d: data, u: req.user.id });
  return { id: r[0].id, buffer: data, mime };
}
api.get('/files/:id', async (req, res) => {
  const id = intId(req.params.id);
  const f = id && (await one('SELECT id,mime,filename,data FROM nh_files WHERE id=:id AND tenant_id=:t', { id, t: req.tenant }));
  if (!f) return res.status(404).json({ error: 'not_found' });
  res.set({ 'Content-Type': f.mime, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox", 'Cache-Control': 'private, max-age=300' });
  res.set('Content-Disposition', (f.mime === 'application/pdf' || f.mime.startsWith('image/') ? 'inline' : 'attachment') + `; filename="archivo-${f.id}"`);
  res.send(f.data);
});

const cleanOcr = D.cleanOcr; // ver docs.js: escrito sobre el vale real de HTR
/** Camión por placas, obra por destino, chofer por nombre y la tarifa que más se ha usado en esa obra. Solo propone. */
async function sugerencias(req, p) {
  const t = { t: req.tenant };
  const s = D.sugerir(p, { trucks: await sel('SELECT id,placas,active FROM nh_trucks WHERE tenant_id=:t', t),
    obras: await sel('SELECT id,nombre,clave,active FROM nh_obras WHERE tenant_id=:t', t), drivers: await sel('SELECT id,nombre,active FROM nh_drivers WHERE tenant_id=:t', t) });
  s.tarifa_id = null;
  if (s.obra_id) {
    const ta = await one(`SELECT v.tarifa_id FROM nh_viajes v JOIN nh_tarifas ta ON ta.id=v.tarifa_id AND ta.tenant_id=v.tenant_id AND ta.active
      WHERE v.tenant_id=:t AND v.obra_id=:o GROUP BY v.tarifa_id ORDER BY COUNT(*) DESC LIMIT 1`, { t: req.tenant, o: s.obra_id });
    if (ta) s.tarifa_id = ta.tarifa_id;
  }
  if (s.truck_id && !s.driver_id) { const k = await one('SELECT chofer_id FROM nh_trucks WHERE id=:id AND tenant_id=:t', { id: s.truck_id, t: req.tenant }); if (k && k.chofer_id) s.driver_id = k.chofer_id; }
  return s;
}
/** Sube la foto del ticket y devuelve una PROPUESTA. No crea ningún viaje. */
api.post('/viajes/leer-ticket', upload.single('foto'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_foto' });
  const f = await storeFile(req, 'ticket', req.file);
  if (f.error) return res.status(f.status).json({ error: f.error });
  const raw = f.mime === 'image/jpeg' ? await llm.leerTicket(f.buffer) : null;
  const propuesta = cleanOcr(raw);
  res.json({ file_id: f.id, propuesta, sugerencias: propuesta ? await sugerencias(req, propuesta) : null, leido_por: raw ? 'modelo' : (llm.aiEnabled() ? 'sin_lectura' : 'captura_manual') });
});
/** Foto de la remisión firmada en la obra. Propone sus datos; no crea ni cambia ningún viaje. */
api.post('/viajes/leer-remision', upload.single('foto'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_foto' });
  const f = await storeFile(req, 'remision', req.file);
  if (f.error) return res.status(f.status).json({ error: f.error });
  const raw = f.mime === 'image/jpeg' ? await llm.leerRemision(f.buffer) : null;
  const propuesta = D.cleanRemision(raw);
  const sugerencias = propuesta ? D.sugerirRemision(propuesta, { trucks: await sel('SELECT id,placas,unidad,active FROM nh_trucks WHERE tenant_id=:t', { t: req.tenant }),
    obras: await sel('SELECT id,nombre,clave,active FROM nh_obras WHERE tenant_id=:t', { t: req.tenant }) }) : null;
  res.json({ file_id: f.id, propuesta, sugerencias, leido_por: raw ? 'modelo' : (llm.aiEnabled() ? 'sin_lectura' : 'captura_manual') });
});
/** La tarifa que toca por planta + obra + material. Si hay empate no elige: devuelve las candidatas. */
api.get('/tarifas/sugerir', async (req, res) => {
  const tarifas = await sel('SELECT id, nombre, material, planta_id, obra_id, active FROM nh_tarifas WHERE tenant_id=:t AND active', { t: req.tenant });
  res.json(D.elegirTarifa(tarifas, { planta_id: intId(req.query.planta_id), obra_id: intId(req.query.obra_id), material: str(req.query.material, 60) }));
});
api.post('/archivos', upload.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_archivo' });
  const kind = ['ticket', 'vale', 'remision', 'factura', 'recibo', 'otro'].includes(req.body && req.body.kind) ? req.body.kind : 'otro';
  const f = await storeFile(req, kind, req.file);
  if (f.error) return res.status(f.status).json({ error: f.error });
  res.status(201).json({ file_id: f.id });
});

/* ── viajes ──────────────────────────────────────────────────────────── */
const VIAJE_SQL = `SELECT v.*, o.nombre AS obra, ta.nombre AS tarifa, k.unidad AS camion, k.placas, k.empresa, d.nombre AS chofer, pl.nombre AS planta
  FROM nh_viajes v JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id JOIN nh_tarifas ta ON ta.id=v.tarifa_id AND ta.tenant_id=v.tenant_id
  LEFT JOIN nh_trucks k ON k.id=v.truck_id AND k.tenant_id=v.tenant_id LEFT JOIN nh_drivers d ON d.id=v.driver_id AND d.tenant_id=v.tenant_id
  LEFT JOIN nh_plantas pl ON pl.id=v.planta_id AND pl.tenant_id=v.tenant_id`;
api.get('/viajes', async (req, res) => {
  const desde = date(req.query.desde) || (await iniSem(req.tenant, hoyMx())), hasta = date(req.query.hasta) || M.sumarDias(desde, 6);
  const where = ['v.tenant_id=:t', 'v.fecha BETWEEN :d AND :h'], r = { t: req.tenant, d: desde, h: hasta };
  if (intId(req.query.obra_id)) { where.push('v.obra_id=:o'); r.o = intId(req.query.obra_id); }
  if (['capturado', 'confirmado'].includes(req.query.estado)) { where.push('v.estado=:e'); r.e = req.query.estado; }
  res.json(await sel(`${VIAJE_SQL} WHERE ${where.join(' AND ')} ORDER BY v.fecha DESC, v.id DESC LIMIT 1000`, r));
});

/** Valida y calcula un viaje. El precio sale SIEMPRE de la tarifa y el importe de money.js. */
async function buildViaje(req, b, prev) {
  const v = {
    fecha: b.fecha !== undefined ? date(b.fecha) : prev && prev.fecha,
    obra_id: b.obra_id !== undefined ? intId(b.obra_id) : prev && prev.obra_id,
    tarifa_id: b.tarifa_id !== undefined ? intId(b.tarifa_id) : prev && prev.tarifa_id,
    truck_id: b.truck_id !== undefined ? (b.truck_id ? intId(b.truck_id) : null) : prev ? prev.truck_id : null,
    driver_id: b.driver_id !== undefined ? (b.driver_id ? intId(b.driver_id) : null) : prev ? prev.driver_id : null,
    pedido_id: b.pedido_id !== undefined ? (b.pedido_id ? intId(b.pedido_id) : null) : prev ? prev.pedido_id : null,
    ticket_no: b.ticket_no !== undefined ? strOrNull(b.ticket_no, 60) : prev ? prev.ticket_no : null,
    vale_no: b.vale_no !== undefined ? strOrNull(b.vale_no, 60) : prev ? prev.vale_no : null,
    cantidad: b.cantidad !== undefined ? num(b.cantidad) : prev && Number(prev.cantidad),
    ticket_file_id: b.ticket_file_id !== undefined ? (b.ticket_file_id ? intId(b.ticket_file_id) : null) : prev ? prev.ticket_file_id : null,
    vale_file_id: b.vale_file_id !== undefined ? (b.vale_file_id ? intId(b.vale_file_id) : null) : prev ? prev.vale_file_id : null,
    notas: b.notas !== undefined ? strOrNull(b.notas, 500) : prev ? prev.notas : null,
    planta_id: b.planta_id !== undefined ? (b.planta_id ? intId(b.planta_id) : null) : prev ? prev.planta_id : null,
    cliente_final: b.cliente_final !== undefined ? strOrNull(b.cliente_final, 160) : prev ? prev.cliente_final : null,
    remision_no: b.remision_no !== undefined ? strOrNull(b.remision_no, 60) : prev ? prev.remision_no : null,
    remision_file_id: b.remision_file_id !== undefined ? (b.remision_file_id ? intId(b.remision_file_id) : null) : prev ? prev.remision_file_id : null,
    m3: b.m3 !== undefined ? (b.m3 === '' || b.m3 == null ? null : num(b.m3)) : prev ? prev.m3 : null
  };
  if (!v.fecha) return { error: 'fecha_invalida' };
  if (v.m3 != null && !(v.m3 > 0 && v.m3 <= 100)) return { error: 'm3_invalido' };
  if (v.cantidad == null || v.cantidad <= 0 || v.cantidad > 10000) return { error: 'cantidad_invalida' };
  if (!v.obra_id || !(await own('nh_obras', v.obra_id, req.tenant))) return { error: 'obra_not_found', status: 404 };
  const tarifa = v.tarifa_id && (await own('nh_tarifas', v.tarifa_id, req.tenant));
  if (!tarifa) return { error: 'tarifa_not_found', status: 404 };
  for (const [k, table] of [['truck_id', 'nh_trucks'], ['driver_id', 'nh_drivers'], ['pedido_id', 'nh_pedidos'], ['planta_id', 'nh_plantas']]) {
    if (v[k] && !(await own(table, v[k], req.tenant))) return { error: k.replace('_id', '') + '_not_found', status: 404 };
  }
  for (const k of ['ticket_file_id', 'vale_file_id', 'remision_file_id']) {
    if (v[k] && !(await one('SELECT id FROM nh_files WHERE id=:id AND tenant_id=:t', { id: v[k], t: req.tenant }))) return { error: 'file_not_found', status: 404 };
  }
  // El precio es una FOTO tomada al capturar: editar notas o camión no re-cotiza un viaje viejo con la
  // tarifa de hoy (un escombro de 20 t a $250 se volvería 20 × $4,500). Solo cambiar la tarifa re-cotiza.
  const mismaTarifa = prev && Number(prev.tarifa_id) === Number(v.tarifa_id);
  v.unidad = mismaTarifa ? prev.unidad : tarifa.unidad;
  v.precio_unitario = mismaTarifa ? Number(prev.precio_unitario) : Number(tarifa.precio);
  v.importe = M.importe(v.cantidad, v.precio_unitario);
  if (v.importe == null) return { error: 'importe_invalido' };
  // La remisión leída se guarda limpia; las alertas comparan boleta, remisión y lo capturado (solo avisan).
  v.remision_ocr = b.remision_ocr !== undefined ? (b.remision_ocr && typeof b.remision_ocr === 'object' ? D.cleanRemision(b.remision_ocr) : null) : prev ? prev.remision_ocr : null;
  const boleta = b.ocr && typeof b.ocr === 'object' ? cleanOcr(b.ocr) : prev ? prev.ocr : null;
  const truck = v.truck_id ? await own('nh_trucks', v.truck_id, req.tenant) : null;
  if (!v.cliente_final && boleta && boleta.cliente) v.cliente_final = str(boleta.cliente, 160);
  if (v.m3 == null && v.remision_ocr && v.remision_ocr.m3 != null) v.m3 = v.remision_ocr.m3;
  if (!v.remision_no && v.remision_ocr && v.remision_ocr.folio) v.remision_no = v.remision_ocr.folio;
  const alertas = D.compararDocs({ boleta, remision: v.remision_ocr, camion: truck && truck.unidad, placas: truck && truck.placas, fecha: v.fecha, cantidad: v.cantidad, unidad: v.unidad });
  v.alertas = alertas.length ? alertas : null;
  return { v, tarifa };
}
const jsonOrNull = (x) => (x == null ? null : JSON.stringify(x));
api.post('/viajes', async (req, res) => {
  const b = req.body || {};
  const { v, error, status } = await buildViaje(req, b, null);
  if (error) return res.status(status || 400).json({ error });
  if (v.ticket_no) {
    const dup = await one('SELECT id FROM nh_viajes WHERE tenant_id=:t AND ticket_no=:n AND tarifa_id=:ta', { t: req.tenant, n: v.ticket_no, ta: v.tarifa_id });
    if (dup && !b.permitir_duplicado) return res.status(409).json({ error: 'ticket_duplicado', viaje_id: dup.id });
  }
  if (v.vale_no) { // el número impreso del vale es único: el mismo vale dos veces es el mismo viaje cobrado dos veces
    const dup = await one('SELECT id FROM nh_viajes WHERE tenant_id=:t AND vale_no=:n', { t: req.tenant, n: v.vale_no });
    if (dup && !b.permitir_duplicado) return res.status(409).json({ error: 'vale_duplicado', viaje_id: dup.id });
  }
  const ocr = b.ocr && typeof b.ocr === 'object' ? JSON.stringify(cleanOcr(b.ocr)) : null;
  const confirmar = !!b.confirmar;
  const [r] = await exec(`INSERT INTO nh_viajes (tenant_id,fecha,pedido_id,obra_id,tarifa_id,truck_id,driver_id,ticket_no,vale_no,cantidad,unidad,precio_unitario,importe,
      ticket_file_id,vale_file_id,ocr,estado,notas,created_by,confirmed_by,confirmed_at,planta_id,cliente_final,remision_no,remision_file_id,remision_ocr,m3,alertas)
    VALUES (:t,:fecha,:pedido_id,:obra_id,:tarifa_id,:truck_id,:driver_id,:ticket_no,:vale_no,:cantidad,:unidad,:precio_unitario,:importe,
      :ticket_file_id,:vale_file_id,:ocr,:estado,:notas,:u,:cb,:ca,:planta_id,:cliente_final,:remision_no,:remision_file_id,:remision_ocr,:m3,:alertas) RETURNING *`,
    { ...v, remision_ocr: jsonOrNull(v.remision_ocr), alertas: jsonOrNull(v.alertas), t: req.tenant, ocr, estado: confirmar ? 'confirmado' : 'capturado', u: req.user.id, cb: confirmar ? req.user.id : null, ca: confirmar ? new Date() : null });
  audit(req, 'viaje_created', `${r[0].id} ${M.pesos(v.importe)}`);
  res.status(201).json(r[0]);
});
api.patch('/viajes/:id', async (req, res) => {
  const id = intId(req.params.id), prev = id && (await own('nh_viajes', id, req.tenant));
  if (!prev) return res.status(404).json({ error: 'not_found' });
  if (prev.estimacion_id) return res.status(409).json({ error: 'en_estimacion' });
  const { v, error, status } = await buildViaje(req, req.body || {}, prev);
  if (error) return res.status(status || 400).json({ error });
  const [r] = await exec(`UPDATE nh_viajes SET fecha=:fecha,pedido_id=:pedido_id,obra_id=:obra_id,tarifa_id=:tarifa_id,truck_id=:truck_id,driver_id=:driver_id,
    ticket_no=:ticket_no,vale_no=:vale_no,cantidad=:cantidad,unidad=:unidad,precio_unitario=:precio_unitario,importe=:importe,ticket_file_id=:ticket_file_id,
    vale_file_id=:vale_file_id,notas=:notas,planta_id=:planta_id,cliente_final=:cliente_final,remision_no=:remision_no,remision_file_id=:remision_file_id,
    remision_ocr=:remision_ocr,m3=:m3,alertas=:alertas WHERE id=:id AND tenant_id=:t AND estimacion_id IS NULL RETURNING *`,
    { ...v, remision_ocr: jsonOrNull(v.remision_ocr), alertas: jsonOrNull(v.alertas), id, t: req.tenant });
  if (!r.length) return res.status(409).json({ error: 'en_estimacion' });
  audit(req, 'viaje_updated', id);
  res.json(r[0]);
});
api.post('/viajes/confirmar', async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(intId).filter(Boolean).slice(0, 500);
  if (!ids.length) return res.status(400).json({ error: 'sin_viajes' });
  const [r] = await exec(`UPDATE nh_viajes SET estado='confirmado', confirmed_by=:u, confirmed_at=NOW()
    WHERE tenant_id=:t AND id IN (:ids) AND estado='capturado' RETURNING id`, { t: req.tenant, ids, u: req.user.id });
  audit(req, 'viajes_confirmados', r.length);
  res.json({ confirmados: r.length });
});
api.delete('/viajes/:id', async (req, res) => {
  const id = intId(req.params.id), prev = id && (await own('nh_viajes', id, req.tenant));
  if (!prev) return res.status(404).json({ error: 'not_found' });
  const [r] = await exec('DELETE FROM nh_viajes WHERE id=:id AND tenant_id=:t AND estimacion_id IS NULL RETURNING id', { id, t: req.tenant });
  if (!r.length) return res.status(409).json({ error: 'en_estimacion' });
  audit(req, 'viaje_deleted', id);
  res.json({ ok: true });
});

/**
 * Importar tickets desde el Excel de planta (o CSV): columnas fecha, ticket,
 * toneladas (también acepta peso/cantidad). Todos van a una obra y tarifa
 * elegidas, quedan CAPTURADOS (no confirmados) y cada renglón recibe un resultado.
 */
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
/** Corre el parser en un Worker con tiempo límite (ver xlsx-worker.js). */
function parsePdf(buf) {
  return new Promise((resolve) => {
    const { fork } = require('child_process');
    const c = fork(path.join(__dirname, 'pdf-child.js'), [], { env: {}, execArgv: ['--disallow-code-generation-from-strings', '--max-old-space-size=256'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let fin = false, err = '';
    if (c.stderr) c.stderr.on('data', (d) => { if (err.length < 400) err += String(d); });
    const done = (r) => { if (fin) return; fin = true; clearTimeout(timer); try { c.kill('SIGKILL'); } catch (_) {} if (r.error) console.error('[neohaul] pdf:', r.error, r.detalle || '', err.slice(0, 300)); resolve(r); };
    const timer = setTimeout(() => done({ error: 'archivo_muy_lento' }), 10000);
    c.once('message', (m) => done(m && typeof m.text === 'string' ? { text: m.text } : { error: (m && m.error) || 'pdf_ilegible', detalle: m && m.detalle }));
    c.once('error', (e) => done({ error: 'pdf_ilegible', detalle: 'fork: ' + (e && e.code) }));
    c.once('exit', (code, sig) => setTimeout(() => done({ error: 'pdf_ilegible', detalle: `exit ${code} ${sig || ''} ${err.replace(/\s+/g, ' ').slice(0, 200)}` }), 50));
    c.send({ buf: buf.toString('base64') });
  });
}
function parseSheet(buf, kind) {
  return new Promise((resolve) => {
    const { Worker } = require('worker_threads');
    const w = new Worker(path.join(__dirname, 'xlsx-worker.js'), { workerData: { buf, kind: kind || 'sheet' }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const done = (r) => { clearTimeout(timer); w.terminate().catch(() => {}); resolve(r); };
    const timer = setTimeout(() => done({ error: 'archivo_muy_lento' }), 10000);
    w.once('message', (m) => done(m && Array.isArray(m.rows) ? { rows: m.rows } : m && typeof m.text === 'string' ? { text: m.text } : { error: (m && m.error) || 'archivo_ilegible' }));
    w.once('error', () => done({ error: 'archivo_ilegible' }));
  });
}
function excelDate(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const s = String(v == null ? '' : v).trim();
  if (date(s)) return s;
  const m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (m) return date(`${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`);
  return null;
}
api.post('/viajes/importar', importUpload.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_archivo' });
  const type = sniff(req.file.buffer);
  // Solo .xlsx (zip) o texto plano (CSV). .xls/.ods binarios y cualquier otra cosa, fuera.
  const isText = !type && !req.file.buffer.slice(0, 4096).includes(0);
  if (type !== 'application/zip' && !isText) return res.status(415).json({ error: 'usa_excel_o_csv' });
  const b = req.body || {};
  const obra = intId(b.obra_id), tarifaId = intId(b.tarifa_id);
  const tarifa = tarifaId && (await own('nh_tarifas', tarifaId, req.tenant));
  if (!obra || !(await own('nh_obras', obra, req.tenant)) || !tarifa) return res.status(404).json({ error: 'obra_o_tarifa_not_found' });
  const truck = b.truck_id ? intId(b.truck_id) : null;
  if (truck && !(await own('nh_trucks', truck, req.tenant))) return res.status(404).json({ error: 'truck_not_found' });
  const parsed = await parseSheet(req.file.buffer);
  if (parsed.error) return res.status(415).json({ error: parsed.error });
  const rows = parsed.rows;
  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
  const hi = rows.findIndex((r) => r.some((c) => /fecha/.test(norm(c))) && r.some((c) => /ticket|boleta|folio/.test(norm(c))));
  if (hi < 0) return res.status(400).json({ error: 'sin_encabezados', ayuda: 'El archivo debe tener columnas Fecha, Ticket y Toneladas.' });
  const head = rows[hi].map(norm);
  const col = (re) => head.findIndex((h) => re.test(h));
  const cF = col(/fecha/), cT = col(/ticket|boleta|folio/), cQ = col(/tonelada|^ton|peso|neto|cantidad/), cP = col(/placa/);
  if (cQ < 0) return res.status(400).json({ error: 'sin_columna_toneladas' });
  // Si el Excel trae placas, cada viaje va a su camión (y a su chofer). Una placa que no es de un camión activo
  // de esta empresa no se adivina: se usa el camión elegido en la pantalla (o ninguno) y se avisa en el renglón.
  const porPlaca = new Map();
  if (cP >= 0) for (const k of await sel('SELECT id, placas, chofer_id FROM nh_trucks WHERE tenant_id=:t AND active AND placas IS NOT NULL', { t: req.tenant })) {
    const key = D.placaKey(k.placas); porPlaca.set(key, porPlaca.has(key) ? null : k);
  }
  const resultados = []; let creados = 0;
  const vistos = new Set((await sel('SELECT ticket_no FROM nh_viajes WHERE tenant_id=:t AND tarifa_id=:ta AND ticket_no IS NOT NULL', { t: req.tenant, ta: tarifa.id })).map((x) => x.ticket_no));
  const nuevos = [];
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every((c) => String(c).trim() === '')) continue;
    if (r.some((c) => /^\s*(gran\s+)?total(es)?\s*:?\s*$/i.test(String(c)))) continue; // renglón de totales de la planta, no es un viaje
    const fecha = excelDate(r[cF]), ticket = strOrNull(r[cT], 60), q = num(r[cQ]);
    if (!fecha || q == null || q <= 0 || q > 10000) { resultados.push({ renglon: i + 1, ok: false, motivo: !fecha ? 'fecha' : 'cantidad' }); continue; }
    if (ticket && vistos.has(ticket)) { resultados.push({ renglon: i + 1, ok: false, motivo: 'ticket_duplicado', ticket }); continue; }
    if (ticket) vistos.add(ticket);
    const importe = M.importe(q, tarifa.precio);
    const placa = cP >= 0 ? strOrNull(r[cP], 30) : null, kp = placa ? porPlaca.get(D.placaKey(placa)) : null;
    nuevos.push({ f: fecha, n: ticket, q, imp: importe, k: kp ? kp.id : truck, d: kp ? kp.chofer_id || null : null });
    creados++; resultados.push({ renglon: i + 1, ok: true, ticket, importe, ...(placa && !kp ? { aviso: 'placa_desconocida', placa } : {}) });
  }
  // Todo o nada: un corte a la mitad no deja una importación parcial.
  await db.transaction(async (tx) => {
    for (const r of nuevos) {
      await exec(`INSERT INTO nh_viajes (tenant_id,fecha,obra_id,tarifa_id,truck_id,driver_id,ticket_no,cantidad,unidad,precio_unitario,importe,estado,notas,created_by)
        VALUES (:t,:f,:o,:ta,:k,:d,:n,:q,:un,:p,:imp,'capturado','Importado de Excel',:u)`,
        { t: req.tenant, o: obra, ta: tarifa.id, un: tarifa.unidad, p: tarifa.precio, u: req.user.id, ...r }, tx);
    }
  });
  audit(req, 'viajes_importados', creados);
  res.json({ creados, rechazados: resultados.filter((r) => !r.ok).length, resultados });
});

/**
 * Cruce con el Excel de viajes que manda el gerente de plantas: qué coincide, qué difiere (fecha, toneladas, camión),
 * qué trae la planta que NeoHaul no tiene y qué tiene NeoHaul que la planta no trae. No escribe nada.
 */
api.post('/viajes/cruce', importUpload.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_archivo' });
  const type = sniff(req.file.buffer), isText = !type && !req.file.buffer.slice(0, 4096).includes(0);
  if (type !== 'application/zip' && !isText) return res.status(415).json({ error: 'usa_excel_o_csv' });
  const parsed = await parseSheet(req.file.buffer);
  if (parsed.error) return res.status(415).json({ error: parsed.error });
  const pl = D.filasPlanta(parsed.rows);
  if (pl.error) return res.status(400).json({ error: pl.error, ayuda: 'El archivo debe tener columnas Fecha, Boleta (o Ticket) y Toneladas.' });
  if (!pl.filas.length) return res.status(400).json({ error: 'sin_viajes_en_archivo', errores: pl.errores });
  const fechas = pl.filas.map((f) => f.fecha).sort();
  const desde = fechas[0], hasta = fechas[fechas.length - 1];
  if (M.sumarDias(desde, 62) < hasta) return res.status(400).json({ error: 'rango_muy_largo' });
  const viajes = await sel(`${VIAJE_SQL} WHERE v.tenant_id=:t AND v.fecha BETWEEN :d AND :h ORDER BY v.fecha, v.id`, { t: req.tenant, d: desde, h: hasta });
  const c = D.cruzarViajes(pl.filas, viajes);
  audit(req, 'cruce_planta', `${desde} a ${hasta}: ${c.coinciden.length} iguales, ${c.diferencias.length} con diferencia, ${c.solo_planta.length} solo planta, ${c.solo_neohaul.length} solo NeoHaul`);
  res.json({ desde, hasta, renglones: pl.filas.length, errores: pl.errores, ...c });
});

/* ── estimaciones ────────────────────────────────────────────────────── */
api.get('/estimaciones', async (req, res) => {
  res.json(await sel(`SELECT e.*, o.nombre AS obra, o.ingeniero, o.ingeniero_tel, f.id AS factura_id, f.estado AS factura_estado
    FROM nh_estimaciones e JOIN nh_obras o ON o.id=e.obra_id AND o.tenant_id=e.tenant_id
    LEFT JOIN nh_facturas f ON f.estimacion_id=e.id AND f.tenant_id=e.tenant_id AND f.estado<>'cancelada'
    WHERE e.tenant_id=:t ORDER BY e.desde DESC, e.id DESC LIMIT 200`, { t: req.tenant }));
});
/** Arma la estimación con los viajes CONFIRMADOS de la obra en el rango que aún no están en otra. */
api.post('/estimaciones', async (req, res) => {
  const obra = intId(req.body && req.body.obra_id);
  const desde = date(req.body && req.body.desde) || M.sumarDias(await iniSem(req.tenant, hoyMx()), -7);
  const hasta = date(req.body && req.body.hasta) || M.sumarDias(desde, 6);
  if (hasta < desde) return res.status(400).json({ error: 'rango_invalido' });
  if (!obra || !(await own('nh_obras', obra, req.tenant))) return res.status(404).json({ error: 'not_found' });
  const out = await db.transaction(async (t) => {
    const viajes = await sel(`SELECT id, importe FROM nh_viajes WHERE tenant_id=:tn AND obra_id=:o AND fecha BETWEEN :d AND :h
      AND estado='confirmado' AND estimacion_id IS NULL FOR UPDATE`, { tn: req.tenant, o: obra, d: desde, h: hasta }, t);
    if (!viajes.length) return null;
    const subtotal = M.sum(viajes.map((v) => v.importe));
    const [[e]] = await exec(`INSERT INTO nh_estimaciones (tenant_id,obra_id,desde,hasta,subtotal,viajes,created_by) VALUES (:tn,:o,:d,:h,:s,:n,:u) RETURNING *`,
      { tn: req.tenant, o: obra, d: desde, h: hasta, s: subtotal, n: viajes.length, u: req.user.id }, t);
    await exec('UPDATE nh_viajes SET estimacion_id=:e WHERE tenant_id=:tn AND id IN (:ids)', { e: e.id, tn: req.tenant, ids: viajes.map((v) => v.id) }, t);
    return e;
  });
  if (!out) {
    const pend = await one(`SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t AND obra_id=:o AND fecha BETWEEN :d AND :h AND estado='capturado'`, { t: req.tenant, o: obra, d: desde, h: hasta });
    return res.status(409).json({ error: 'sin_viajes_confirmados', capturados_sin_confirmar: pend.n });
  }
  audit(req, 'estimacion_created', `${out.id} ${M.pesos(out.subtotal)}`);
  res.status(201).json(out);
});
api.get('/estimaciones/:id', async (req, res) => {
  const id = intId(req.params.id);
  const e = id && (await one(`SELECT e.*, o.nombre AS obra, o.clave, o.ingeniero, o.ingeniero_tel, c.nombre AS cliente FROM nh_estimaciones e
    JOIN nh_obras o ON o.id=e.obra_id AND o.tenant_id=e.tenant_id JOIN nh_clients c ON c.id=o.client_id AND c.tenant_id=o.tenant_id
    WHERE e.id=:id AND e.tenant_id=:t`, { id, t: req.tenant }));
  if (!e) return res.status(404).json({ error: 'not_found' });
  e.viajes = await sel(`${VIAJE_SQL} WHERE v.tenant_id=:t AND v.estimacion_id=:e ORDER BY v.fecha, v.id`, { t: req.tenant, e: id });
  res.json(e);
});
api.patch('/estimaciones/:id', async (req, res) => {
  const id = intId(req.params.id), e = id && (await own('nh_estimaciones', id, req.tenant));
  if (!e) return res.status(404).json({ error: 'not_found' });
  const estado = req.body && req.body.estado;
  const next = { borrador: ['enviada'], enviada: ['aprobada', 'borrador'], aprobada: ['enviada'] }[e.estado] || [];
  if (!next.includes(estado)) return res.status(409).json({ error: 'transicion_invalida', de: e.estado });
  // Con una requisición viva la estimación no regresa: liberar sus viajes permitiría facturarlos dos veces.
  if (e.estado === 'aprobada' && (await one("SELECT id FROM nh_facturas WHERE estimacion_id=:e AND tenant_id=:t AND estado<>'cancelada'", { e: id, t: req.tenant }))) {
    return res.status(409).json({ error: 'tiene_requisicion' });
  }
  const extra = estado === 'enviada' ? ', enviada_at=NOW()' : estado === 'aprobada' ? ', aprobada_at=NOW()' : '';
  const [r] = await exec(`UPDATE nh_estimaciones SET estado=:s${extra} WHERE id=:id AND tenant_id=:t RETURNING *`, { s: estado, id, t: req.tenant });
  audit(req, 'estimacion_' + estado, id);
  res.json(r[0]);
});
api.delete('/estimaciones/:id', async (req, res) => {
  const id = intId(req.params.id), e = id && (await own('nh_estimaciones', id, req.tenant));
  if (!e) return res.status(404).json({ error: 'not_found' });
  if (e.estado !== 'borrador') return res.status(409).json({ error: 'solo_borrador' });
  if (await one("SELECT id FROM nh_facturas WHERE estimacion_id=:e AND tenant_id=:t AND estado<>'cancelada'", { e: id, t: req.tenant })) return res.status(409).json({ error: 'tiene_requisicion' });
  await db.transaction(async (t) => {
    await exec('UPDATE nh_viajes SET estimacion_id=NULL WHERE estimacion_id=:id AND tenant_id=:tn', { id, tn: req.tenant }, t);
    await exec('DELETE FROM nh_estimaciones WHERE id=:id AND tenant_id=:tn', { id, tn: req.tenant }, t);
  });
  audit(req, 'estimacion_deleted', id);
  res.json({ ok: true });
});
api.get('/estimaciones/:id/excel', async (req, res) => {
  const id = intId(req.params.id);
  const e = id && (await one(`SELECT e.*, o.nombre AS obra, c.nombre AS cliente FROM nh_estimaciones e JOIN nh_obras o ON o.id=e.obra_id AND o.tenant_id=e.tenant_id
    JOIN nh_clients c ON c.id=o.client_id AND c.tenant_id=o.tenant_id WHERE e.id=:id AND e.tenant_id=:t`, { id, t: req.tenant }));
  if (!e) return res.status(404).json({ error: 'not_found' });
  const vs = await sel(`${VIAJE_SQL} WHERE v.tenant_id=:t AND v.estimacion_id=:e ORDER BY v.fecha, v.id`, { t: req.tenant, e: id });
  const XLSX = require('xlsx');
  const aoa = [['Grupo NeoHaul · Estimación'], ['Cliente', e.cliente], ['Obra', e.obra], ['Periodo', `${e.desde} a ${e.hasta}`], [],
    ['Fecha', 'Ticket', 'Vale', 'Camión', 'Chofer', 'Concepto', 'Cantidad', 'Unidad', 'Precio unitario', 'Importe']];
  vs.forEach((v) => aoa.push([v.fecha, v.ticket_no || '', v.vale_no || '', v.camion || '', v.chofer || '', v.tarifa, Number(v.cantidad), v.unidad, Number(v.precio_unitario), Number(v.importe)]));
  aoa.push([], ['', '', '', '', '', '', '', '', 'Subtotal', Number(e.subtotal)]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Estimación');
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="estimacion-${e.id}.xlsx"` });
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});

/* ── facturas (requisición FOR-FYC-01 -> folio -> cobro) ─────────────── */
api.get('/facturas', async (req, res) => {
  res.json(await sel(`SELECT f.*, c.nombre AS cliente, o.nombre AS obra, o.clave FROM nh_facturas f JOIN nh_clients c ON c.id=f.client_id AND c.tenant_id=f.tenant_id
    LEFT JOIN nh_obras o ON o.id=f.obra_id AND o.tenant_id=f.tenant_id WHERE f.tenant_id=:t ORDER BY f.fecha_requisicion DESC, f.id DESC LIMIT 300`, { t: req.tenant }));
});
async function insertFactura(req, f) {
  const tot = M.facturaTotals(f.subtotal, f.aplica_retencion);
  const [r] = await exec(`INSERT INTO nh_facturas (tenant_id,client_id,obra_id,estimacion_id,concepto,cantidad,unidad,precio_unitario,subtotal,iva,retencion,total,
      aplica_retencion,solicitante,departamento,fecha_requisicion,created_by)
    VALUES (:t,:c,:o,:e,:concepto,:cantidad,:unidad,:pu,:subtotal,:iva,:retencion,:total,:ar,:sol,:dep,:fr,:u) RETURNING *`,
    { t: req.tenant, c: f.client_id, o: f.obra_id || null, e: f.estimacion_id || null, concepto: f.concepto, cantidad: f.cantidad, unidad: f.unidad, pu: f.precio_unitario,
      ...tot, ar: f.aplica_retencion, sol: f.solicitante, dep: f.departamento, fr: f.fecha_requisicion, u: req.user.id });
  return r[0];
}
api.post('/estimaciones/:id/requisicion', async (req, res) => {
  const id = intId(req.params.id), e = id && (await own('nh_estimaciones', id, req.tenant));
  if (!e) return res.status(404).json({ error: 'not_found' });
  if (e.estado !== 'aprobada') return res.status(409).json({ error: 'estimacion_no_aprobada' });
  if (await one("SELECT id FROM nh_facturas WHERE estimacion_id=:e AND tenant_id=:t AND estado<>'cancelada'", { e: id, t: req.tenant })) return res.status(409).json({ error: 'ya_tiene_requisicion' });
  const o = await own('nh_obras', e.obra_id, req.tenant);
  const f = await insertFactura(req, {
    client_id: o.client_id, obra_id: o.id, estimacion_id: id,
    concepto: `Acarreo de materiales · ${o.nombre} · ${e.desde} a ${e.hasta}`, cantidad: 1, unidad: 'servicio', precio_unitario: Number(e.subtotal), subtotal: Number(e.subtotal),
    aplica_retencion: req.body && req.body.aplica_retencion === false ? false : true,
    solicitante: strOrNull((req.body && req.body.solicitante) || o.ingeniero, 160), departamento: strOrNull(req.body && req.body.departamento, 120), fecha_requisicion: hoyMx()
  });
  audit(req, 'requisicion_created', `${f.id} ${M.pesos(f.total)}`);
  res.status(201).json(f);
});
/** Requisición suelta (renta diaria, servicio de taller a empresa hermana...). Subtotal = cantidad x precio. */
api.post('/facturas', async (req, res) => {
  const b = req.body || {};
  const client = intId(b.client_id), obra = b.obra_id ? intId(b.obra_id) : null;
  if (!client || !(await own('nh_clients', client, req.tenant))) return res.status(404).json({ error: 'client_not_found' });
  if (obra && !(await own('nh_obras', obra, req.tenant))) return res.status(404).json({ error: 'obra_not_found' });
  const cantidad = num(b.cantidad), pu = moneyIn(b.precio_unitario), concepto = str(b.concepto, 300);
  if (!concepto) return res.status(400).json({ error: 'missing_concepto' });
  if (cantidad == null || cantidad <= 0 || pu == null) return res.status(400).json({ error: 'cantidad_o_precio_invalido' });
  const f = await insertFactura(req, { client_id: client, obra_id: obra, concepto, cantidad, unidad: strOrNull(b.unidad, 30), precio_unitario: pu,
    subtotal: M.importe(cantidad, pu), aplica_retencion: b.aplica_retencion !== false, solicitante: strOrNull(b.solicitante, 160),
    departamento: strOrNull(b.departamento, 120), fecha_requisicion: date(b.fecha_requisicion) || hoyMx() });
  audit(req, 'requisicion_created', `${f.id} ${M.pesos(f.total)}`);
  res.status(201).json(f);
});
api.patch('/facturas/:id', async (req, res) => {
  const id = intId(req.params.id), f = id && (await own('nh_facturas', id, req.tenant));
  if (!f) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  if (b.estado === 'emitida') {
    const folio = str(b.folio, 60);
    if (!folio) return res.status(400).json({ error: 'falta_folio' });
    if (f.estado !== 'requisicion') return res.status(409).json({ error: 'transicion_invalida' });
    await exec("UPDATE nh_facturas SET estado='emitida', folio=:fo, fecha_emision=:d WHERE id=:id AND tenant_id=:t", { fo: folio, d: date(b.fecha_emision) || hoyMx(), id, t: req.tenant });
    if (f.estimacion_id) await exec("UPDATE nh_estimaciones SET estado='facturada' WHERE id=:e AND tenant_id=:t", { e: f.estimacion_id, t: req.tenant });
  } else if (b.estado === 'cobrada') {
    if (f.estado !== 'emitida') return res.status(409).json({ error: 'transicion_invalida' });
    await exec("UPDATE nh_facturas SET estado='cobrada', fecha_cobro=:d WHERE id=:id AND tenant_id=:t", { d: date(b.fecha_cobro) || hoyMx(), id, t: req.tenant });
  } else if (b.estado === 'cancelada') {
    if (f.estado === 'cobrada') return res.status(409).json({ error: 'transicion_invalida' });
    await exec("UPDATE nh_facturas SET estado='cancelada' WHERE id=:id AND tenant_id=:t", { id, t: req.tenant });
    if (f.estimacion_id) await exec("UPDATE nh_estimaciones SET estado='aprobada' WHERE id=:e AND tenant_id=:t", { e: f.estimacion_id, t: req.tenant });
  } else if (b.solicitante !== undefined || b.departamento !== undefined) {
    if (f.estado !== 'requisicion') return res.status(409).json({ error: 'transicion_invalida' });
    await exec('UPDATE nh_facturas SET solicitante=:s, departamento=:d WHERE id=:id AND tenant_id=:t',
      { s: b.solicitante !== undefined ? strOrNull(b.solicitante, 160) : f.solicitante, d: b.departamento !== undefined ? strOrNull(b.departamento, 120) : f.departamento, id, t: req.tenant });
  } else return res.status(400).json({ error: 'nada_que_hacer' });
  audit(req, 'factura_' + (b.estado || 'editada'), id);
  res.json(await own('nh_facturas', id, req.tenant));
});

/* ── gastos / cuentas por pagar y reparto de diésel ──────────────────── */
api.get('/gastos', async (req, res) => {
  const where = ['g.tenant_id=:t'], r = { t: req.tenant };
  if (['pendiente', 'programado', 'pagado'].includes(req.query.estado)) { where.push('g.estado=:e'); r.e = req.query.estado; }
  if (['credito', 'caja_chica'].includes(req.query.pago)) { where.push('g.pago=:pg'); r.pg = req.query.pago; }
  const rows = await sel(`SELECT g.*, k.unidad AS camion, o.nombre AS obra,
    (SELECT COUNT(*)::int FROM nh_diesel_cargas c WHERE c.tenant_id=g.tenant_id AND c.gasto_id=g.id) AS cargas,
    (SELECT COUNT(*)::int FROM nh_diesel_cargas c WHERE c.tenant_id=g.tenant_id AND c.gasto_id=g.id AND c.truck_id IS NULL) AS cargas_sin_camion FROM nh_gastos g LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id
    LEFT JOIN nh_obras o ON o.id=g.obra_id AND o.tenant_id=g.tenant_id WHERE ${where.join(' AND ')} ORDER BY g.fecha DESC, g.id DESC LIMIT 500`, r);
  const rep = await sel(`SELECT r.*, k.unidad FROM nh_gasto_reparto r JOIN nh_trucks k ON k.id=r.truck_id AND k.tenant_id=r.tenant_id WHERE r.tenant_id=:t`, { t: req.tenant });
  rows.forEach((g) => { g.reparto = rep.filter((x) => x.gasto_id === g.id); });
  res.json(rows);
});
const GASTO_FIELDS = {
  fecha: (v) => date(v) || undefined, proveedor: (v) => str(v, 200) || undefined, folio: (v) => strOrNull(v, 60), concepto: (v) => strOrNull(v, 300),
  categoria: (v) => (CATEG_GASTO.includes(v) ? v : undefined), truck_id: (v) => (v ? intId(v) : null), obra_id: (v) => (v ? intId(v) : null),
  prioridad: (v) => (['alta', 'media', 'baja', ''].includes(v) ? v || null : undefined), file_id: (v) => (v ? intId(v) : null),
  viaje_id: (v) => (v ? intId(v) : null)
};
async function gastoRefs(req, g) {
  if (g.truck_id && !(await own('nh_trucks', g.truck_id, req.tenant))) return false;
  if (g.obra_id && !(await own('nh_obras', g.obra_id, req.tenant))) return false;
  if (g.file_id && !(await one('SELECT id FROM nh_files WHERE id=:id AND tenant_id=:t', { id: g.file_id, t: req.tenant }))) return false;
  if (g.viaje_id) {
    // Un gasto de un viaje (renta de plataforma, maniobra) cuenta en la obra de ese viaje. Si no se dijo la obra, se toma del viaje.
    const v = await own('nh_viajes', g.viaje_id, req.tenant);
    if (!v) return false;
    if (g.obra_id && g.obra_id !== v.obra_id) return 'obra_distinta';
    if (!g.obra_id) g.obra_id = v.obra_id;
  }
  return true;
}
api.post('/gastos', async (req, res) => {
  const b = req.body || {}, g = {};
  for (const [k, fn] of Object.entries(GASTO_FIELDS)) if (k in b) { const v = fn(b[k]); if (v !== undefined) g[k] = v; }
  const total = moneyIn(b.total);
  if (!g.fecha || !g.proveedor || total == null || total <= 0) return res.status(400).json({ error: 'faltan_datos' });
  const cajaChica = b.pago === 'caja_chica';
  let saldo = b.saldo != null && b.saldo !== '' ? moneyIn(b.saldo) : total;
  if (saldo == null || saldo > total) return res.status(400).json({ error: 'saldo_invalido' });
  const refs = await gastoRefs(req, g);
  if (refs === 'obra_distinta') return res.status(400).json({ error: 'obra_distinta_del_viaje' });
  if (!refs) return res.status(404).json({ error: 'not_found' });
  // Caja chica: se paga de contado, así que nace pagado y nunca entra al PPS. Debe decir a qué camión u obra va.
  if (cajaChica && !g.truck_id && !g.obra_id) return res.status(400).json({ error: 'caja_chica_sin_destino' });
  if (cajaChica) { saldo = 0; Object.assign(g, { pago: 'caja_chica', estado: 'pagado', fecha_pago: g.fecha }); }
  const row = { categoria: 'otros', ...g, total, saldo };
  const cols = Object.keys(row);
  const [r] = await exec(`INSERT INTO nh_gastos (tenant_id,created_by,${cols.join(',')}) VALUES (:tenant_id,:created_by,${cols.map((c) => ':' + c).join(',')}) RETURNING *`,
    { ...row, tenant_id: req.tenant, created_by: req.user.id });
  audit(req, 'gasto_created', `${r[0].id} ${M.pesos(total)}`);
  res.status(201).json(r[0]);
});
api.patch('/gastos/:id', async (req, res) => {
  const id = intId(req.params.id), prev = id && (await own('nh_gastos', id, req.tenant));
  if (!prev) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {}, g = {};
  for (const [k, fn] of Object.entries(GASTO_FIELDS)) if (k in b) { const v = fn(b[k]); if (v !== undefined) g[k] = v; }
  if (g.viaje_id && !('obra_id' in g)) g.obra_id = null; // la obra se toma del viaje nuevo
  const refs = await gastoRefs(req, g);
  if (refs === 'obra_distinta') return res.status(400).json({ error: 'obra_distinta_del_viaje' });
  if (!refs) return res.status(404).json({ error: 'not_found' });
  if (g.truck_id && (await one('SELECT id FROM nh_gasto_reparto WHERE gasto_id=:g AND tenant_id=:t LIMIT 1', { g: id, t: req.tenant }))) {
    return res.status(409).json({ error: 'ya_repartido' }); // contarlo en un camión y además repartido lo duplicaría en el tablero
  }
  if (g.truck_id && (await one('SELECT id FROM nh_diesel_cargas WHERE gasto_id=:g AND tenant_id=:t LIMIT 1', { g: id, t: req.tenant }))) return res.status(409).json({ error: 'tiene_cargas' });
  // Programar o marcar pagado es la decisión del jueves: solo quien autoriza el PPS (director, administrador, soporte).
  if (['programado', 'pagado'].includes(b.estado) && !canAdmin(req)) return res.status(403).json({ error: 'solo_director' });
  if (b.estado === 'programado') {
    if (prev.pago === 'caja_chica') return res.status(409).json({ error: 'es_caja_chica' });
    if (dieselSinAutorizar(prev)) return res.status(409).json({ error: 'diesel_sin_autorizar' });
    const monto = b.monto_propuesto != null ? moneyIn(b.monto_propuesto) : Number(prev.saldo);
    if (monto == null || monto <= 0 || monto > Number(prev.saldo)) return res.status(400).json({ error: 'monto_invalido' });
    Object.assign(g, { estado: 'programado', monto_propuesto: monto, semana_pago: await iniSem(req.tenant, date(b.semana_pago) || hoyMx()) });
  } else if (b.estado === 'pagado') {
    const pagado = prev.monto_propuesto != null ? Number(prev.monto_propuesto) : Number(prev.saldo);
    const saldo = M.fromCents(M.toCents(prev.saldo) - M.toCents(pagado));
    Object.assign(g, { saldo: Math.max(0, saldo), estado: saldo > 0 ? 'pendiente' : 'pagado', fecha_pago: date(b.fecha_pago) || hoyMx(), monto_propuesto: null, semana_pago: null });
  } else if (b.estado === 'pendiente') Object.assign(g, { estado: 'pendiente', monto_propuesto: null, semana_pago: null });
  if (!Object.keys(g).length) return res.status(400).json({ error: 'nada_que_hacer' });
  const [r] = await exec(`UPDATE nh_gastos SET ${Object.keys(g).map((c) => `${c}=:${c}`).join(',')} WHERE id=:id AND tenant_id=:tenant_id RETURNING *`, { ...g, id, tenant_id: req.tenant });
  audit(req, 'gasto_updated', id);
  res.json(r[0]);
});
/** La factura de diésel que llega de la gasolinera (CFDI) se autoriza el lunes antes de poder programarse. */
const dieselSinAutorizar = (g) => g.categoria === 'diesel' && g.origen === 'cfdi' && !g.autorizado_at;
api.post('/gastos/:id/autorizar', adminOnly, async (req, res) => {
  const id = intId(req.params.id), g = id && (await own('nh_gastos', id, req.tenant));
  if (!g) return res.status(404).json({ error: 'not_found' });
  const quitar = !!(req.body && req.body.quitar);
  if (quitar && g.estado === 'programado') return res.status(409).json({ error: 'ya_programado' });
  const [r] = await exec(`UPDATE nh_gastos SET autorizado_at=${quitar ? 'NULL' : 'NOW()'}, autorizado_por=:u WHERE id=:id AND tenant_id=:t RETURNING *`,
    { u: quitar ? null : req.user.id, id, t: req.tenant });
  audit(req, quitar ? 'gasto_desautorizado' : 'gasto_autorizado', `${id} ${g.proveedor} ${M.pesos(g.total)}`);
  res.json(r[0]);
});

/* ── antigüedad de lo que se debe y facturas de más de 90 días ── */
async function antiguedadDe(tenant) {
  const gs = await sel(`SELECT id, fecha, proveedor, folio, saldo, revisado_at, revisado_nota FROM nh_gastos
    WHERE tenant_id=:t AND estado<>'pagado' AND saldo>0 AND pago<>'caja_chica'`, { t: tenant });
  const a = A.antiguedadPagar(gs, hoyMx()), P = (c) => M.fromCents(c);
  const tramos = {}; for (const [k, v] of Object.entries(a.tramos)) tramos[k] = { monto: P(v.monto), n: v.n };
  return { hoy: hoyMx(), total: P(a.total), tramos, sin_revisar: a.sin_revisar,
    proveedores: a.proveedores.map((p) => ({ ...p, total: P(p.total), d0_30: P(p.d0_30), d31_60: P(p.d31_60), d61_90: P(p.d61_90), d90_mas: P(p.d90_mas) })),
    mas_de_90: a.mas_de_90.map((v) => ({ ...v, saldo: P(v.saldo) })) };
}
api.get('/gastos/antiguedad', async (req, res) => res.json(await antiguedadDe(req.tenant)));
/** Marca una factura vieja como confirmada con el proveedor (o lo quita). No cambia ningún monto. */
api.post('/gastos/:id/revisar', async (req, res) => {
  const id = intId(req.params.id), g = id && (await own('nh_gastos', id, req.tenant));
  if (!g) return res.status(404).json({ error: 'not_found' });
  if (g.estado === 'pagado' || g.pago === 'caja_chica') return res.status(409).json({ error: 'transicion_invalida' });
  const quitar = !!(req.body && req.body.quitar), nota = strOrNull(req.body && req.body.nota, 300);
  if (!quitar && !nota) return res.status(400).json({ error: 'falta_nota' });
  const [r] = await exec(`UPDATE nh_gastos SET revisado_at=${quitar ? 'NULL' : 'NOW()'}, revisado_por=:u, revisado_nota=:n WHERE id=:id AND tenant_id=:t RETURNING id, revisado_at, revisado_nota`,
    { u: quitar ? null : req.user.id, n: quitar ? null : nota, id, t: req.tenant });
  audit(req, quitar ? 'gasto_revision_quitada' : 'gasto_revisado', `${id} ${g.proveedor}`);
  res.json(r[0]);
});

/* ── resultado por obra: lo cobrado por sus viajes menos los gastos cargados a la obra ── */
async function resultadoObrasDe(tenant, desde, hasta) {
  const viajes = await sel(`SELECT v.obra_id, o.nombre AS obra, COUNT(*)::int AS n, SUM(v.importe) AS importe FROM nh_viajes v
    JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id WHERE v.tenant_id=:t AND v.fecha BETWEEN :d AND :h GROUP BY v.obra_id, o.nombre`, { t: tenant, d: desde, h: hasta });
  const costos = await sel(`SELECT o.id AS obra_id, o.nombre AS obra, g.categoria, SUM(g.total) AS total FROM nh_gastos g
    LEFT JOIN nh_viajes v ON v.id=g.viaje_id AND v.tenant_id=g.tenant_id
    JOIN nh_obras o ON o.id=COALESCE(g.obra_id, v.obra_id) AND o.tenant_id=g.tenant_id
    WHERE g.tenant_id=:t AND g.fecha BETWEEN :d AND :h GROUP BY o.id, o.nombre, g.categoria`, { t: tenant, d: desde, h: hasta });
  const r = A.resultadoObras(viajes, costos), P = (c) => M.fromCents(c);
  return { desde, hasta,
    filas: r.filas.map((f) => ({ ...f, ingresos: P(f.ingresos), directos: P(f.directos), resultado: P(f.resultado),
      por_categoria: Object.fromEntries(Object.entries(f.por_categoria).map(([k, v]) => [k, P(v)])) })),
    total: { ingresos: P(r.total.ingresos), directos: P(r.total.directos), resultado: P(r.total.resultado) },
    nota: 'Ingresos = viajes de la obra antes de IVA (capturados y confirmados). Gastos directos = los cargados a la obra o a uno de sus viajes (renta de plataforma, caja chica, maniobras). El diésel, la nómina y el mantenimiento de los camiones se miden por camión, no aquí.' };
}
api.get('/obras/resultado', async (req, res) => {
  const hasta = date(req.query.hasta) || hoyMx(), desde = date(req.query.desde) || M.sumarDias(hasta, -27);
  if (A.diffDays(desde, hasta) < 0 || A.diffDays(desde, hasta) > 400) return res.status(400).json({ error: 'rango_invalido' });
  res.json(await resultadoObrasDe(req.tenant, desde, hasta));
});

/* ── caja chica: fondo, reposiciones y gastos de contado por camión u obra ── */
api.get('/caja-chica', async (req, res) => {
  const desde = date(req.query.desde) || M.sumarDias(hoyMx(), -30), hasta = date(req.query.hasta) || hoyMx();
  const tot = await one(`SELECT (SELECT COALESCE(SUM(monto),0) FROM nh_caja_chica WHERE tenant_id=:t) AS repuesto,
    (SELECT COALESCE(SUM(total),0) FROM nh_gastos WHERE tenant_id=:t AND pago='caja_chica') AS gastado`, { t: req.tenant });
  const movs = await sel(`SELECT 'reposicion' AS tipo, c.id, c.fecha, c.monto, c.nota AS concepto, NULL AS categoria, NULL AS camion, NULL AS obra, NULL::int AS file_id
      FROM nh_caja_chica c WHERE c.tenant_id=:t AND c.fecha BETWEEN :d AND :h
    UNION ALL SELECT 'gasto', g.id, g.fecha, -g.total, COALESCE(g.concepto, g.proveedor), g.categoria, k.unidad, o.nombre, g.file_id
      FROM nh_gastos g LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id LEFT JOIN nh_obras o ON o.id=g.obra_id AND o.tenant_id=g.tenant_id
      WHERE g.tenant_id=:t AND g.pago='caja_chica' AND g.fecha BETWEEN :d AND :h
    ORDER BY fecha DESC, id DESC LIMIT 400`, { t: req.tenant, d: desde, h: hasta });
  const porCat = {};
  movs.filter((m) => m.tipo === 'gasto').forEach((m) => { porCat[m.categoria] = M.fromCents((M.toCents(porCat[m.categoria]) || 0) - M.toCents(m.monto)); });
  res.json({ desde, hasta, saldo: M.fromCents(M.toCents(tot.repuesto) - M.toCents(tot.gastado)), repuesto: Number(tot.repuesto), gastado: Number(tot.gastado),
    movimientos: movs.map((m) => ({ ...m, monto: Number(m.monto) })), por_categoria: porCat });
});
api.post('/caja-chica', async (req, res) => {
  const b = req.body || {};
  const fecha = date(b.fecha) || hoyMx(), monto = moneyIn(b.monto);
  if (monto == null || monto <= 0 || monto > 1e6) return res.status(400).json({ error: 'monto_invalido' });
  const [r] = await exec('INSERT INTO nh_caja_chica (tenant_id,fecha,monto,nota,created_by) VALUES (:t,:f,:m,:n,:u) RETURNING *',
    { t: req.tenant, f: fecha, m: monto, n: strOrNull(b.nota, 300), u: req.user.id });
  audit(req, 'caja_chica_reposicion', `${fecha} ${M.pesos(monto)}`);
  res.status(201).json(r[0]);
});

/* ── la decisión del jueves: saldo en banco, propuesta y remanente ───── */
async function decisionDe(tenant, semana) {
  const hoy = hoyMx();
  const dp = await one('SELECT disponible, nota, updated_at FROM nh_pps_semana WHERE tenant_id=:t AND semana=:s', { t: tenant, s: semana });
  const filas = await sel(`SELECT g.id, g.fecha, g.proveedor, g.folio, g.concepto, g.categoria, g.total, g.saldo, g.estado, g.semana_pago, g.monto_propuesto, g.prioridad,
      g.explicacion, g.cc, g.origen, g.autorizado_at, g.orden_pps, k.unidad AS camion, o.nombre AS obra
    FROM nh_gastos g LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id LEFT JOIN nh_obras o ON o.id=g.obra_id AND o.tenant_id=g.tenant_id
    WHERE g.tenant_id=:t AND g.estado<>'pagado' AND g.saldo>0 AND g.pago<>'caja_chica'
    ORDER BY CASE g.prioridad WHEN 'alta' THEN 0 WHEN 'media' THEN 1 WHEN 'baja' THEN 2 ELSE 3 END, g.fecha, g.id`, { t: tenant });
  let prop = 0, saldo = 0, ant = 0, antN = 0, sinAut = 0;
  const out = filas.map((g) => {
    const enSemana = g.estado === 'programado' && String(g.semana_pago).slice(0, 10) === semana;
    const monto = enSemana ? Number(g.monto_propuesto) : 0;
    const decision = !enSemana ? 'no' : M.toCents(monto) < M.toCents(g.saldo) ? 'parcial' : 'si';
    const diasF = A.diffDays(String(g.fecha).slice(0, 10), hoy);
    prop += M.toCents(monto); saldo += M.toCents(g.saldo);
    if (diasF > 90) { ant += M.toCents(g.saldo); antN++; }
    const sa = dieselSinAutorizar(g); if (sa) sinAut++;
    return { ...g, total: Number(g.total), saldo: Number(g.saldo), monto, decision, dias: diasF, otra_semana: g.estado === 'programado' && !enSemana, sin_autorizar: sa };
  });
  const disponible = dp && dp.disponible != null ? Number(dp.disponible) : null;
  return { semana, hasta: M.sumarDias(semana, 6), numero: M.numeroSemana(semana), disponible, nota: dp ? dp.nota : null,
    propuesta: M.fromCents(prop), remanente: disponible == null ? null : M.fromCents(M.toCents(disponible) - prop), saldo_total: M.fromCents(saldo),
    antiguas: { n: antN, saldo: M.fromCents(ant) }, diesel_sin_autorizar: sinAut, filas: out };
}
api.get('/pps/decision', async (req, res) => res.json(await decisionDe(req.tenant, await iniSem(req.tenant, date(req.query.semana) || hoyMx()))));
api.put('/pps/disponible', adminOnly, async (req, res) => {
  const b = req.body || {}, semana = await iniSem(req.tenant, date(b.semana) || hoyMx());
  const disp = b.disponible === '' || b.disponible == null ? null : num(b.disponible);
  if (disp != null && (disp < -1e9 || disp > 1e9)) return res.status(400).json({ error: 'monto_invalido' });
  await exec(`INSERT INTO nh_pps_semana (tenant_id,semana,disponible,nota,updated_by) VALUES (:t,:s,:d,:n,:u)
    ON CONFLICT (tenant_id,semana) DO UPDATE SET disponible=EXCLUDED.disponible, nota=EXCLUDED.nota, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
    { t: req.tenant, s: semana, d: disp == null ? null : Math.round(disp * 100) / 100, n: strOrNull(b.nota, 300), u: req.user.id });
  audit(req, 'pps_disponible', `${semana} ${disp == null ? 'sin dato' : M.pesos(disp)}`);
  res.json(await decisionDe(req.tenant, semana));
});
/** Sí (pagar el saldo completo), parcial (un abono) o no (se pospone). Solo quien autoriza el PPS. */
api.post('/pps/decision', adminOnly, async (req, res) => {
  const b = req.body || {}, semana = await iniSem(req.tenant, date(b.semana) || hoyMx());
  const id = intId(b.gasto_id), g = id && (await own('nh_gastos', id, req.tenant));
  if (!g) return res.status(404).json({ error: 'not_found' });
  if (g.pago === 'caja_chica' || g.estado === 'pagado') return res.status(409).json({ error: 'transicion_invalida' });
  if (b.decision === 'no') {
    await exec("UPDATE nh_gastos SET estado='pendiente', monto_propuesto=NULL, semana_pago=NULL WHERE id=:id AND tenant_id=:t AND estado<>'pagado'", { id, t: req.tenant });
  } else if (b.decision === 'si' || b.decision === 'parcial') {
    if (dieselSinAutorizar(g)) return res.status(409).json({ error: 'diesel_sin_autorizar' });
    const monto = b.decision === 'si' ? Number(g.saldo) : moneyIn(b.monto);
    if (monto == null || monto <= 0 || M.toCents(monto) > M.toCents(g.saldo)) return res.status(400).json({ error: 'monto_invalido' });
    await exec("UPDATE nh_gastos SET estado='programado', monto_propuesto=:m, semana_pago=:s WHERE id=:id AND tenant_id=:t AND estado<>'pagado'", { m: monto, s: semana, id, t: req.tenant });
  } else return res.status(400).json({ error: 'decision_invalida' });
  audit(req, 'pps_decision', `${semana} ${id} ${g.proveedor} ${b.decision}${b.decision === 'parcial' ? ' ' + M.pesos(b.monto) : ''}`);
  res.json(await decisionDe(req.tenant, semana));
});

/** Reparte un gasto (normalmente la factura única del diésel) entre camiones por km. Reemplaza el reparto anterior. */
api.put('/gastos/:id/reparto', async (req, res) => {
  const id = intId(req.params.id), g = id && (await own('nh_gastos', id, req.tenant));
  if (!g) return res.status(404).json({ error: 'not_found' });
  if (g.truck_id) return res.status(409).json({ error: 'ya_asignado_a_un_camion' });
  if (await one('SELECT id FROM nh_diesel_cargas WHERE tenant_id=:t AND gasto_id=:g LIMIT 1', { t: req.tenant, g: id })) return res.status(409).json({ error: 'tiene_cargas' });
  const porCamion = new Map();
  for (const f of (Array.isArray(req.body && req.body.filas) ? req.body.filas : []).slice(0, 100)) { const k = intId(f.truck_id); if (k) porCamion.set(k, num(f.km)); }
  const filas = [...porCamion].map(([truck_id, km]) => ({ truck_id, km }));
  for (const f of filas) if (f.truck_id && !(await own('nh_trucks', f.truck_id, req.tenant))) return res.status(404).json({ error: 'not_found' });
  const partes = M.reparto(g.total, filas);
  if (!partes) return res.status(400).json({ error: 'sin_km' });
  await db.transaction(async (t) => {
    await exec('DELETE FROM nh_gasto_reparto WHERE gasto_id=:g AND tenant_id=:tn', { g: id, tn: req.tenant }, t);
    for (const p of partes) await exec('INSERT INTO nh_gasto_reparto (tenant_id,gasto_id,truck_id,km,monto) VALUES (:tn,:g,:k,:km,:m)', { tn: req.tenant, g: id, k: p.truck_id, km: p.km, m: p.monto }, t);
  });
  audit(req, 'reparto', `${id} ${partes.length} camiones`);
  res.json({ reparto: partes, total: M.sum(partes.map((p) => p.monto)) });
});

/* ── diésel por carga: el CFDI de la gasolinera ──────────────────────── */
// La factura de la estación (J6) trae cada carga con su folio de despacho, fecha, hora y litros,
// pero NO dice qué camión cargó (la tarjeta 946 es de toda la empresa). Andrés asigna cada carga;
// el costo cuenta en la semana de la carga. Las cargas deben sumar exactamente el total de la factura.
const folioKey = (f) => String(f == null ? '' : f).toUpperCase().replace(/[^A-Z0-9]/g, '');
const FOLIO_SQL = "regexp_replace(upper(COALESCE(folio,'')),'[^A-Z0-9]','','g')";
const provKey = (p) => String(p || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');
const mismoProveedor = (a, b) => { const x = provKey(a), y = provKey(b); return !!x && !!y && (x.startsWith(y.slice(0, 12)) || y.startsWith(x.slice(0, 12))); };
/** Una importación a la vez por empresa: las comprobaciones de duplicado se repiten con el candado tomado. */
const lockImport = (req, tx) => exec("SELECT pg_advisory_xact_lock(hashtext('nh_import_' || :t))", { t: String(req.tenant) }, tx);
const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1 } });
const cent = (v) => M.toCents(v);
api.post('/diesel/importar', docUpload.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_archivo' });
  const buf = req.file.buffer, type = sniff(buf);
  let doc;
  if (type === 'application/pdf') {
    const p = await parsePdf(buf);
    if (p.error || typeof p.text !== 'string') return res.status(415).json({ error: p.error || 'pdf_ilegible', ...(canAdmin(req) && p.detalle ? { detalle: String(p.detalle).slice(0, 220) } : {}) });
    doc = D.dieselFromPdfText(p.text);
  } else if (!type && !buf.slice(0, 4096).includes(0) && /<\s*(\w+:)?Comprobante\b/.test(buf.slice(0, 20000).toString('utf8'))) {
    if (/<!DOCTYPE|<!ENTITY/i.test(buf.toString('utf8'))) return res.status(415).json({ error: 'xml_con_doctype' }); // un CFDI nunca trae DOCTYPE
    doc = D.dieselFromXml(buf.toString('utf8'));
  } else return res.status(415).json({ error: 'usa_pdf_o_xml_del_cfdi' });
  if (doc.error) return res.status(400).json({ error: doc.error });
  if (doc.repetidas.length) return res.status(422).json({ error: 'cargas_repetidas', folios: doc.repetidas.slice(0, 20) });
  if (!doc.cuadra) return res.status(422).json({ error: 'no_cuadra', factura: { subtotal: doc.subtotal, iva: doc.iva, total: doc.total }, calculado: doc.calculado });
  if (!doc.folio && !doc.uuid) return res.status(400).json({ error: 'sin_folio' });
  if (doc.uuid) {
    const ya = await one('SELECT id FROM nh_gastos WHERE tenant_id=:t AND uuid=:u', { t: req.tenant, u: doc.uuid });
    if (ya) return res.status(409).json({ error: 'factura_ya_importada', gasto_id: ya.id });
  }
  // Si la factura ya entró como cuenta por pagar (por ejemplo desde el PPS), se le agregan las cargas en vez de duplicarla.
  const nf = folioKey(doc.folio);
  const mismos = nf ? (await sel(`SELECT * FROM nh_gastos WHERE tenant_id=:t AND ${FOLIO_SQL}=:f`, { t: req.tenant, f: nf }))
    .filter((g) => g.categoria === 'diesel' || mismoProveedor(g.proveedor, doc.proveedor)) : [];
  const iguales = mismos.filter((g) => cent(g.total) === cent(doc.total));
  if (mismos.length && !iguales.length) return res.status(409).json({ error: 'folio_con_otro_total', folio: doc.folio, total_factura: doc.total, total_en_app: Number(mismos[0].total) });
  if (iguales.length > 1) return res.status(409).json({ error: 'folio_ambiguo', folio: doc.folio });
  const prev = iguales[0] || null;
  if (prev && prev.truck_id) return res.status(409).json({ error: 'ya_asignado_a_un_camion', gasto_id: prev.id });
  if (prev && (await one('SELECT id FROM nh_diesel_cargas WHERE tenant_id=:t AND gasto_id=:g LIMIT 1', { t: req.tenant, g: prev.id }))) return res.status(409).json({ error: 'factura_ya_importada', gasto_id: prev.id });
  let gastoId, repartoReemplazado = false;
  try {
  await db.transaction(async (tx) => {
    await lockImport(req, tx);
    // Se vuelve a comprobar con el candado tomado: dos subidas a la vez no crean dos facturas.
    if (doc.uuid && (await one('SELECT id FROM nh_gastos WHERE tenant_id=:t AND uuid=:u', { t: req.tenant, u: doc.uuid }, tx))) throw Object.assign(new Error('dup'), { http: 409, body: { error: 'factura_ya_importada' } });
    if (prev) {
      const now = await one('SELECT truck_id, (SELECT COUNT(*)::int FROM nh_diesel_cargas c WHERE c.tenant_id=g.tenant_id AND c.gasto_id=g.id) AS n FROM nh_gastos g WHERE id=:id AND tenant_id=:t FOR UPDATE', { id: prev.id, t: req.tenant }, tx);
      if (!now || now.truck_id || now.n) throw Object.assign(new Error('dup'), { http: 409, body: { error: now && now.truck_id ? 'ya_asignado_a_un_camion' : 'factura_ya_importada', gasto_id: prev.id } });
    } else if (!doc.uuid && nf && (await one(`SELECT id FROM nh_gastos WHERE tenant_id=:t AND ${FOLIO_SQL}=:f`, { t: req.tenant, f: nf }, tx))) {
      throw Object.assign(new Error('dup'), { http: 409, body: { error: 'factura_ya_importada' } });
    }
    if (prev) {
      const [r] = await exec('DELETE FROM nh_gasto_reparto WHERE tenant_id=:t AND gasto_id=:g RETURNING id', { t: req.tenant, g: prev.id }, tx);
      repartoReemplazado = r.length > 0;
      await exec(`UPDATE nh_gastos SET uuid=:u, categoria='diesel' WHERE id=:id AND tenant_id=:t`, { u: doc.uuid, id: prev.id, t: req.tenant }, tx);
      gastoId = prev.id;
    } else {
      const [r] = await exec(`INSERT INTO nh_gastos (tenant_id,fecha,proveedor,folio,concepto,categoria,total,saldo,uuid,origen,file_id,created_by)
        VALUES (:t,:fecha,:p,:folio,:c,'diesel',:tot,:tot,:u,'cfdi',:f,:by) RETURNING id`,
        { t: req.tenant, fecha: doc.fecha || hoyMx(), p: str(doc.proveedor, 200) || 'Gasolinera', folio: strOrNull(doc.folio, 60), c: str(`Combustible ${doc.litros} L${doc.tarjeta ? ' · tarjeta ' + doc.tarjeta : ''}`, 300),
          tot: doc.total, u: doc.uuid, f: null, by: req.user.id }, tx);
      gastoId = r[0].id;
    }
    for (const c of doc.cargas) {
      await exec(`INSERT INTO nh_diesel_cargas (tenant_id,gasto_id,folio_despacho,fecha,hora,producto,litros,precio,importe,iva,total)
        VALUES (:t,:g,:fd,:f,:h,:p,:l,:pr,:i,:iva,:tot)`,
        { t: req.tenant, g: gastoId, fd: str(c.folio_despacho, 40), f: c.fecha, h: c.hora, p: str(c.producto, 30), l: c.litros, pr: c.precio, i: c.importe, iva: c.iva, tot: c.total }, tx);
    }
  });
  } catch (e) { if (e.http) return res.status(e.http).json(e.body); throw e; }
  // El PDF se guarda al final: una importación rechazada no deja archivos huérfanos.
  if (type === 'application/pdf') {
    const file = await storeFile(req, 'factura', req.file);
    if (file && file.id) await exec('UPDATE nh_gastos SET file_id=COALESCE(file_id,:f) WHERE id=:id AND tenant_id=:t', { f: file.id, id: gastoId, t: req.tenant });
  }
  audit(req, 'diesel_importado', `${doc.folio || doc.uuid} ${doc.cargas.length} cargas ${M.pesos(doc.total)}`);
  res.status(201).json({ gasto_id: gastoId, adjuntado_a_existente: !!prev, reparto_km_reemplazado: repartoReemplazado, folio: doc.folio, proveedor: doc.proveedor, fecha: doc.fecha,
    cargas: doc.cargas.length, litros: doc.litros, por_producto: doc.por_producto, total: doc.total, tarjeta: doc.tarjeta, placas_tarjeta: doc.placas_tarjeta, formato: doc.formato });
});
async function dieselResumen(req, gastoId) {
  const g = await own('nh_gastos', gastoId, req.tenant);
  if (!g) return null;
  const cargas = await sel(`SELECT c.*, k.unidad AS camion FROM nh_diesel_cargas c LEFT JOIN nh_trucks k ON k.id=c.truck_id AND k.tenant_id=c.tenant_id
    WHERE c.tenant_id=:t AND c.gasto_id=:g ORDER BY c.fecha, c.hora, c.id`, { t: req.tenant, g: gastoId });
  const porCamion = {};
  for (const c of cargas) {
    const k = c.truck_id ? c.camion : 'Sin asignar';
    porCamion[k] = porCamion[k] || { cargas: 0, litros: 0, total: 0 };
    porCamion[k].cargas++; porCamion[k].litros = Math.round((porCamion[k].litros + Number(c.litros)) * 1000) / 1000;
    porCamion[k].total = M.fromCents(cent(porCamion[k].total) + cent(c.total));
  }
  const sin = cargas.filter((c) => !c.truck_id);
  return { gasto: g, cargas, por_camion: porCamion, sin_asignar: { cargas: sin.length, total: M.sum(sin.map((c) => c.total)) }, total: M.sum(cargas.map((c) => c.total)) };
}
api.get('/diesel/:gastoId', async (req, res) => {
  const r = intId(req.params.gastoId) && (await dieselResumen(req, intId(req.params.gastoId)));
  if (!r) return res.status(404).json({ error: 'not_found' });
  res.json(r);
});
api.put('/diesel/:gastoId/cargas', async (req, res) => {
  const gid = intId(req.params.gastoId), g = gid && (await own('nh_gastos', gid, req.tenant));
  if (!g) return res.status(404).json({ error: 'not_found' });
  const lista = Array.isArray(req.body && req.body.asignaciones) ? req.body.asignaciones : [];
  if (!lista.length) return res.status(400).json({ error: 'nada_que_hacer' });
  if (lista.length > 2000) return res.status(400).json({ error: 'demasiadas_cargas' });
  const cargas = new Set((await sel('SELECT id FROM nh_diesel_cargas WHERE tenant_id=:t AND gasto_id=:g', { t: req.tenant, g: gid })).map((c) => c.id));
  const trucks = new Set((await sel('SELECT id FROM nh_trucks WHERE tenant_id=:t', { t: req.tenant })).map((k) => k.id));
  const cambios = [];
  for (const a of lista) {
    const id = intId(a && a.id), k = a && a.truck_id ? intId(a.truck_id) : null;
    if (!id || !cargas.has(id) || (a.truck_id && (!k || !trucks.has(k)))) return res.status(404).json({ error: 'not_found' });
    cambios.push({ id, k });
  }
  await db.transaction(async (tx) => {
    for (const c of cambios) await exec('UPDATE nh_diesel_cargas SET truck_id=:k WHERE id=:id AND tenant_id=:t AND gasto_id=:g', { k: c.k, id: c.id, t: req.tenant, g: gid }, tx);
  });
  audit(req, 'diesel_asignado', `${gid} ${cambios.length} cargas`);
  res.json(await dieselResumen(req, gid));
});

/* ── PPS: la propuesta de pagos semanal de NeoHaul, de ida y vuelta ──── */
const kpps = (p, f) => [p, f].map((x) => String(x == null ? '' : x).toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim()).join('|');
const ccKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
api.post('/gastos/importar-pps', importUpload.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'falta_archivo' });
  const type = sniff(req.file.buffer), isText = !type && !req.file.buffer.slice(0, 4096).includes(0);
  if (type !== 'application/zip' && !isText) return res.status(415).json({ error: 'usa_excel_o_csv' });
  const parsed = await parseSheet(req.file.buffer);
  if (parsed.error) return res.status(415).json({ error: parsed.error });
  const pps = D.parsePps(parsed.rows);
  if (pps.error) return res.status(400).json(pps);
  const obras = await sel('SELECT id,nombre,clave FROM nh_obras WHERE tenant_id=:t', { t: req.tenant });
  const trucks = await sel('SELECT id,unidad,placas FROM nh_trucks WHERE tenant_id=:t', { t: req.tenant });
  const destino = (cc) => {
    const k = ccKey(cc); if (!k || k === 'GENERAL') return {};
    const o = obras.filter((x) => (x.clave && ccKey(x.clave) === k) || ccKey(x.nombre) === k);
    if (o.length === 1) return { obra_id: o[0].id };
    const tr = trucks.filter((x) => ccKey(x.unidad) === k || (x.placas && D.placaKey(x.placas) === D.placaKey(cc)));
    return tr.length === 1 ? { truck_id: tr[0].id } : {};
  };
  const semana = await iniSem(req.tenant, hoyMx());
  let creadas = 0, actualizadas = 0, actuales = []; const enArchivo = new Set(), avisos = [];
  await db.transaction(async (tx) => {
    await lockImport(req, tx);
    // Leído con el candado tomado: dos cargas del PPS a la vez no duplican facturas.
    actuales = await sel(`SELECT g.id,g.proveedor,g.folio,g.estado,g.origen,g.total,g.saldo,g.categoria,g.autorizado_at,
        EXISTS (SELECT 1 FROM nh_diesel_cargas c WHERE c.tenant_id=g.tenant_id AND c.gasto_id=g.id)
        OR EXISTS (SELECT 1 FROM nh_gasto_reparto r WHERE r.tenant_id=g.tenant_id AND r.gasto_id=g.id) AS detallado
      FROM nh_gastos g WHERE g.tenant_id=:t`, { t: req.tenant }, tx);
    const porClave = new Map(actuales.map((g) => [kpps(g.proveedor, g.folio), g]));
    // Misma regla que el CFDI: folio normalizado + mismo total, para que el orden de carga no duplique.
    const porFolioTotal = new Map();
    for (const g of actuales) { const k = folioKey(g.folio) + '|' + cent(g.total); if (folioKey(g.folio)) porFolioTotal.set(k, porFolioTotal.has(k) ? null : g); }
    for (const f of pps.filas) {
      const key = kpps(f.proveedor, f.folio); enArchivo.add(key);
      const prev = porClave.get(key) || porFolioTotal.get(folioKey(f.folio) + '|' + cent(f.total)) || null;
      if (prev) enArchivo.add(kpps(prev.proveedor, prev.folio));
      const prop = f.propuesta != null ? Math.min(f.propuesta, f.saldo) : null;
      if (f.propuesta != null && f.propuesta > f.saldo) avisos.push({ renglon: f.renglon, folio: f.folio, aviso: 'propuesta_mayor_que_saldo' });
      if (prev) {
        // Lo que la app ya sabe gana: una factura pagada no se reabre y un saldo no sube con un PPS viejo.
        if (prev.estado === 'pagado') { if (cent(f.saldo) > 0) avisos.push({ renglon: f.renglon, folio: f.folio, aviso: 'ya_pagada_en_la_app' }); continue; }
        let saldo = f.saldo;
        if (cent(f.saldo) > cent(prev.saldo)) { avisos.push({ renglon: f.renglon, folio: f.folio, aviso: 'saldo_mayor_que_en_la_app' }); saldo = Number(prev.saldo); }
        let total = f.total;
        if (cent(f.total) !== cent(prev.total) && prev.detallado) { avisos.push({ renglon: f.renglon, folio: f.folio, aviso: 'total_distinto_con_cargas' }); total = Number(prev.total); }
        if (cent(saldo) > cent(total)) saldo = total;
        const sinAut = prev.origen === 'cfdi' && prev.categoria === 'diesel' && !prev.autorizado_at;
        if (prop && sinAut) avisos.push({ renglon: f.renglon, folio: f.folio, aviso: 'diesel_sin_autorizar' });
        const estado = cent(saldo) === 0 ? 'pagado' : prop && !sinAut ? 'programado' : null;
        await exec(`UPDATE nh_gastos SET fecha=:fecha, total=:total, saldo=:saldo, empresa=:emp, cc=:cc, desc_cc=:dcc, explicacion=COALESCE(:ex,explicacion), orden_pps=:ord,
            prioridad=COALESCE(:pri,prioridad), origen=COALESCE(origen,'pps'),
            estado=COALESCE(:st::text, estado),
            fecha_pago=CASE WHEN :st::text='pagado' THEN CAST(:hoy AS DATE) ELSE fecha_pago END,
            monto_propuesto=CASE WHEN :st::text='programado' THEN :mp WHEN :st::text='pagado' THEN NULL ELSE monto_propuesto END,
            semana_pago=CASE WHEN :st::text='programado' THEN CAST(:sp AS DATE) WHEN :st::text='pagado' THEN NULL ELSE semana_pago END
          WHERE id=:id AND tenant_id=:t AND estado<>'pagado'`,
          { t: req.tenant, fecha: f.fecha, total, saldo, emp: f.empresa, cc: f.cc, dcc: f.desc_cc, ex: f.explicacion, ord: f.orden, pri: f.prioridad,
            st: estado, hoy: hoyMx(), mp: estado === 'programado' ? Math.min(prop, saldo) : null, sp: estado === 'programado' ? semana : null, id: prev.id }, tx);
        actualizadas++;
      } else {
        const dest = destino(f.cc);
        const estado = cent(f.saldo) === 0 ? 'pagado' : prop ? 'programado' : 'pendiente';
        await exec(`INSERT INTO nh_gastos (tenant_id,fecha,proveedor,folio,concepto,categoria,total,saldo,truck_id,obra_id,prioridad,semana_pago,monto_propuesto,estado,fecha_pago,
            empresa,cc,desc_cc,explicacion,orden_pps,origen,created_by)
          VALUES (:t,:fecha,:p,:folio,:c,:cat,:total,:saldo,:k,:o,:pri,CAST(:sp AS DATE),:mp,:st,CAST(:fp AS DATE),:emp,:cc,:dcc,:ex,:ord,'pps',:by)`,
          { t: req.tenant, fecha: f.fecha, p: f.proveedor, folio: f.folio, c: f.concepto, cat: f.categoria, total: f.total, saldo: f.saldo, k: dest.truck_id || null, o: dest.obra_id || null,
            pri: f.prioridad, sp: estado === 'programado' ? semana : null, mp: estado === 'programado' ? prop : null, st: estado, fp: estado === 'pagado' ? hoyMx() : null,
            emp: f.empresa, cc: f.cc, dcc: f.desc_cc, ex: f.explicacion, ord: f.orden, by: req.user.id }, tx);
        creadas++;
      }
    }
  });
  // Lo que venía del PPS anterior y ya no viene suele estar pagado: se avisa, no se marca solo.
  const noVienen = actuales.filter((g) => g.origen === 'pps' && g.estado !== 'pagado' && !enArchivo.has(kpps(g.proveedor, g.folio)))
    .map((g) => ({ id: g.id, proveedor: g.proveedor, folio: g.folio }));
  audit(req, 'pps_importado', `${creadas} nuevas ${actualizadas} actualizadas ${pps.errores.length} rechazadas`);
  res.json({ creadas, actualizadas, rechazadas: pps.errores, avisos, resumen: pps.resumen, control: pps.control, no_vienen: noVienen });
});
api.get('/gastos/pps.xlsx', async (req, res) => {
  const semana = await iniSem(req.tenant, date(req.query.semana) || hoyMx());
  const gs = await sel(`SELECT g.*, k.unidad AS camion, o.clave AS obra_clave, o.nombre AS obra FROM nh_gastos g LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id
    LEFT JOIN nh_obras o ON o.id=g.obra_id AND o.tenant_id=g.tenant_id WHERE g.tenant_id=:t AND g.estado<>'pagado' AND g.saldo>0 AND g.pago<>'caja_chica'
    ORDER BY g.orden_pps NULLS LAST, g.fecha, g.id`, { t: req.tenant });
  const serial = (f) => Math.round((Date.parse(String(f).slice(0, 10) + 'T00:00:00Z') / 86400000) + 25569);
  const filas = gs.map((g, i) => {
    const prog = g.estado === 'programado' && String(g.semana_pago).slice(0, 10) === semana;
    const parcial = prog && cent(g.monto_propuesto) < cent(g.saldo);
    return [g.orden_pps || i + 1, g.empresa || 'NEOHAUL', g.folio || '', serial(g.fecha), '', Number(g.saldo), g.proveedor, Number(g.total), g.concepto || 'Factura',
      g.cc || g.camion || g.obra_clave || g.obra || 'GENERAL', g.desc_cc || 'NEOHAUL', g.explicacion || '', g.prioridad || '', parcial ? 'SI' : '',
      parcial ? Number(g.monto_propuesto) : '', prog ? Number(g.monto_propuesto) : 0];
  });
  const sumCol = (c) => M.sum(filas.map((r) => (typeof r[c] === 'number' ? r[c] : 0)));
  const aoa = [[filas.length, '', '', '', '', sumCol(5), '', sumCol(7), '', '', '', '', '', '', sumCol(14), sumCol(15)], D.PPS_COLS, ...filas];
  const XLSX = require('xlsx');
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let r = 2; r < aoa.length; r++) { const c = ws[XLSX.utils.encode_cell({ r, c: 3 })]; if (c) c.z = 'dd/mm/yyyy'; }
  ws['!cols'] = [6, 10, 14, 11, 6, 13, 40, 13, 10, 10, 10, 24, 10, 8, 12, 12].map((w) => ({ wch: w }));
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'NEOHAUL');
  const [y, m, d] = semana.split('-');
  audit(req, 'pps_exportado', `${semana} ${filas.length}`);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="PPS S${M.numeroSemana(semana)} NEOHAUL ${d}-${m}-${y.slice(2)}.xlsx"` });
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});

/* ── nómina semanal ──────────────────────────────────────────────────── */
// Parámetros de la nómina por empresa (Ajustes > Choferes y nómina). Sin configurar = las reglas que dio NeoHaul.
const NOMINA_DEF = Object.freeze({ comision_pct: 8, comision_min: 8, comision_max: 10, bono_puntualidad: 0, bono_asistencia: 0, premio_pct: 0, descontar_faltas: false, dias_base: 7 });
function nominaCfg(raw) {
  const c = { ...NOMINA_DEF, ...(raw && typeof raw === 'object' ? raw : {}) };
  const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
  c.comision_min = n(c.comision_min, 8, 0, 15); c.comision_max = n(c.comision_max, 10, c.comision_min, 15);
  c.comision_pct = Math.min(c.comision_max, Math.max(c.comision_min, n(c.comision_pct, 8, 0, 15)));
  c.bono_puntualidad = n(c.bono_puntualidad, 0, 0, 20000); c.bono_asistencia = n(c.bono_asistencia, 0, 0, 20000); c.dias_base = n(c.dias_base, 7, 5, 7); c.descontar_faltas = !!c.descontar_faltas;
  c.premio_pct = n(c.premio_pct, 0, 0, 20); // >0: cada premio es ese % del salario (NeoHaul paga 10%), en lugar del monto fijo
  return c;
}
async function nominaCfgDe(tenant) { const t = await one('SELECT nomina FROM nh_tenants WHERE id=:t', { t: tenant }); return nominaCfg(t && t.nomina); }
/**
 * Descuento por faltas y premios, en pesos, con las reglas de la empresa.
 * Premio de asistencia: la semana sin faltas. Premio de puntualidad: sin faltas y sin retardos.
 */
function ajustesNomina(cfg, dias, salario) {
  const vals = Object.values(dias || {});
  const faltas = vals.filter((v) => v === 'falto').length, retardos = vals.filter((v) => v === 'retardo').length;
  const descuento = cfg.descontar_faltas && salario ? M.fromCents(Math.round((M.toCents(salario) / cfg.dias_base) * faltas)) : 0;
  // Premio como % del salario (así lo paga NeoHaul: 10% cada uno) o, si no hay %, el monto fijo.
  const porPct = cfg.premio_pct && salario ? M.fromCents(Math.round(M.toCents(salario) * cfg.premio_pct / 100)) : 0;
  const montoP = cfg.premio_pct ? porPct : cfg.bono_puntualidad, montoA = cfg.premio_pct ? porPct : cfg.bono_asistencia;
  const bono = montoP && !faltas && !retardos ? montoP : 0;
  const asist = montoA && !faltas ? montoA : 0;
  return { faltas, retardos, descuento, bono_puntualidad: bono, bono_asistencia: asist };
}
/** Día de la semana (lun…dom) de una fecha. */
const diaClave = (f) => DIAS[(new Date(String(f).slice(0, 10) + 'T00:00:00Z').getUTCDay() + 6) % 7];
api.get('/nomina/config', async (req, res) => res.json({ config: await nominaCfgDe(req.tenant), defaults: NOMINA_DEF }));
api.put('/nomina/config', async (req, res) => {
  if (!canAdmin(req)) return res.status(403).json({ error: 'solo_director' });
  const b = req.body || {};
  const mn = num(b.comision_min), mx = num(b.comision_max), pc = num(b.comision_pct), bp = b.bono_puntualidad === '' ? 0 : num(b.bono_puntualidad), db = num(b.dias_base);
  const ba = b.bono_asistencia === '' || b.bono_asistencia == null ? 0 : num(b.bono_asistencia);
  if (ba == null || ba < 0 || ba > 20000) return res.status(400).json({ error: 'monto_fuera_de_rango' });
  if ([mn, mx, pc].some((x) => x == null || x < 0 || x > 15) || mn > mx || pc < mn || pc > mx) return res.status(400).json({ error: 'comision_fuera_de_rango' });
  if (bp == null || bp < 0 || bp > 20000 || ![5, 6, 7].includes(db)) return res.status(400).json({ error: 'monto_fuera_de_rango' });
  const pp = b.premio_pct === '' || b.premio_pct == null ? 0 : num(b.premio_pct);
  if (pp == null || pp < 0 || pp > 20) return res.status(400).json({ error: 'monto_fuera_de_rango' });
  const cfg = nominaCfg({ comision_min: mn, comision_max: mx, comision_pct: pc, bono_puntualidad: bp, bono_asistencia: ba, premio_pct: pp, descontar_faltas: !!b.descontar_faltas, dias_base: db });
  await exec('UPDATE nh_tenants SET nomina=:c WHERE id=:t', { c: JSON.stringify(cfg), t: req.tenant });
  audit(req, 'nomina_config', `comisión ${cfg.comision_pct}% (${cfg.comision_min}-${cfg.comision_max}) · puntualidad ${cfg.premio_pct ? cfg.premio_pct + '% del salario' : M.pesos(cfg.bono_puntualidad)} · asistencia ${cfg.premio_pct ? cfg.premio_pct + '% del salario' : M.pesos(cfg.bono_asistencia)} · faltas ${cfg.descontar_faltas ? 'sí, /' + cfg.dias_base : 'no'}`);
  res.json({ config: cfg });
});
// Un viaje que ya entró en la nómina CERRADA de otra semana (por ejemplo, antes de cambiar el día de inicio) no se paga dos veces.
const YA_PAGADO = `NOT EXISTS (SELECT 1 FROM nh_nomina n WHERE n.tenant_id=v.tenant_id AND n.driver_id=v.driver_id AND n.cerrada AND n.semana <> :d
  AND v.fecha BETWEEN n.semana AND n.semana + 6)`;
async function nominaSemana(req, semana) {
  const hasta = M.sumarDias(semana, 6), cfg = await nominaCfgDe(req.tenant);
  // Personal de NeoHaul que trabajó en algún día de la semana: dado de alta antes del domingo y sin baja antes del lunes.
  const staff = await sel(`SELECT * FROM nh_drivers WHERE tenant_id=:t AND empresa='NeoHaul'
    AND (active OR fecha_baja >= :s) AND (fecha_ingreso IS NULL OR fecha_ingreso <= :h) AND (fecha_baja IS NULL OR fecha_baja >= :s) ORDER BY puesto, nombre`, { t: req.tenant, s: semana, h: hasta });
  const rows = await sel('SELECT * FROM nh_nomina WHERE tenant_id=:t AND semana=:s', { t: req.tenant, s: semana });
  const bases = await sel(`SELECT driver_id, SUM(importe) AS base, COUNT(*)::int AS viajes FROM nh_viajes v WHERE tenant_id=:t AND estado='confirmado'
    AND fecha BETWEEN :d AND :h AND driver_id IS NOT NULL AND ${YA_PAGADO} GROUP BY driver_id`, { t: req.tenant, d: semana, h: hasta });
  // Asistencia propuesta: el chofer que tuvo un viaje ese día cuenta como asistido. Andrés corrige (retardos, faltas, descansos).
  const conViaje = await sel(`SELECT DISTINCT driver_id, fecha FROM nh_viajes WHERE tenant_id=:t AND fecha BETWEEN :d AND :h AND driver_id IS NOT NULL`, { t: req.tenant, d: semana, h: hasta });
  return staff.map((d) => {
    const r = rows.find((x) => x.driver_id === d.id);
    const b = bases.find((x) => x.driver_id === d.id);
    const base = b ? Number(b.base) : 0;
    if (r) return { ...r, nombre: d.nombre, puesto: d.puesto, viajes: b ? b.viajes : 0, base_actual: base, fecha_baja: d.fecha_baja };
    const pct = d.comision_pct != null ? Number(d.comision_pct) : cfg.comision_pct;
    const dias = {};
    conViaje.filter((x) => x.driver_id === d.id).forEach((x) => { dias[diaClave(x.fecha)] = 'asistio'; });
    const com = d.puesto === 'chofer' ? M.comision(base, pct) : 0, aj = ajustesNomina(cfg, dias, d.salario_semanal);
    return { driver_id: d.id, nombre: d.nombre, puesto: d.puesto, semana, dias, dias_de_viajes: Object.keys(dias).length, salario: d.salario_semanal, bonos: 0, comision_pct: pct,
      base_comision: base, comision: com, viajes: b ? b.viajes : 0, base_actual: base, cerrada: false, nuevo: true, fecha_baja: d.fecha_baja,
      descuento: aj.descuento, bono_puntualidad: aj.bono_puntualidad, bono_asistencia: aj.bono_asistencia,
      total: M.fromCents(M.toCents(M.sum([d.salario_semanal || 0, com, aj.bono_puntualidad, aj.bono_asistencia])) - M.toCents(aj.descuento)) };
  });
}
api.get('/nomina', async (req, res) => {
  const semana = await iniSem(req.tenant, date(req.query.semana) || hoyMx());
  const comp = await one('SELECT COALESCE(SUM(monto),0) AS s, COUNT(*)::int AS n FROM nh_nomina_comp WHERE tenant_id=:t AND semana=:s', { t: req.tenant, s: semana });
  res.json({ semana, hasta: M.sumarDias(semana, 6), numero: M.numeroSemana(semana), dow: await semanaDow(req.tenant), config: await nominaCfgDe(req.tenant),
    filas: await nominaSemana(req, semana), componentes: { n: comp.n, total: Number(comp.s) } });
});
api.put('/nomina', async (req, res) => {
  const b = req.body || {};
  const semana = await iniSem(req.tenant, date(b.semana)), driver = intId(b.driver_id);
  const d = driver && (await own('nh_drivers', driver, req.tenant));
  if (!semana || !d) return res.status(404).json({ error: 'not_found' });
  const prev = await one('SELECT * FROM nh_nomina WHERE tenant_id=:t AND driver_id=:d AND semana=:s', { t: req.tenant, d: driver, s: semana });
  if (prev && prev.cerrada) return res.status(409).json({ error: 'semana_cerrada' });
  const dias = {};
  for (const k of DIAS) if (b.dias && INCIDENCIAS.includes(b.dias[k])) dias[k] = b.dias[k];
  const cfg = await nominaCfgDe(req.tenant);
  const pct = num(b.comision_pct) == null ? (d.comision_pct != null ? Number(d.comision_pct) : cfg.comision_pct) : num(b.comision_pct);
  if (pct < cfg.comision_min || pct > cfg.comision_max) return res.status(400).json({ error: 'comision_fuera_de_rango' }); // rango de Ajustes (NeoHaul: 8% a 10%)
  const salario = b.salario === '' || b.salario == null ? null : moneyIn(b.salario);
  const bonos = moneyIn(b.bonos) || 0;
  if (bonos > 50000 || (salario != null && salario > 100000)) return res.status(400).json({ error: 'monto_fuera_de_rango' });
  const [[base]] = await exec(`SELECT COALESCE(SUM(importe),0) AS s FROM nh_viajes v WHERE tenant_id=:t AND driver_id=:d AND estado='confirmado' AND fecha BETWEEN :a AND :z
    AND ${YA_PAGADO.replace(/:d\b/g, ':a')}`,
    { t: req.tenant, d: driver, a: semana, z: M.sumarDias(semana, 6) });
  const comision = d.puesto === 'chofer' ? M.comision(base.s, pct) : 0;
  const aj = ajustesNomina(cfg, dias, salario);
  const total = M.fromCents(M.toCents(M.sum([salario || 0, bonos, comision, aj.bono_puntualidad, aj.bono_asistencia])) - M.toCents(aj.descuento));
  const [r] = await exec(`INSERT INTO nh_nomina (tenant_id,driver_id,semana,dias,salario,bonos,bonos_nota,comision_pct,base_comision,comision,descuento,bono_puntualidad,bono_asistencia,total)
    VALUES (:t,:d,:s,:dias,:sal,:bon,:bn,:pct,:base,:com,:desc,:bp,:ba,:tot)
    ON CONFLICT (tenant_id,driver_id,semana) DO UPDATE SET dias=EXCLUDED.dias, salario=EXCLUDED.salario, bonos=EXCLUDED.bonos, bonos_nota=EXCLUDED.bonos_nota,
      comision_pct=EXCLUDED.comision_pct, base_comision=EXCLUDED.base_comision, comision=EXCLUDED.comision, descuento=EXCLUDED.descuento,
      bono_puntualidad=EXCLUDED.bono_puntualidad, bono_asistencia=EXCLUDED.bono_asistencia, total=EXCLUDED.total RETURNING *`,
    { t: req.tenant, d: driver, s: semana, dias: JSON.stringify(dias), sal: salario, bon: bonos, bn: strOrNull(b.bonos_nota, 200), pct, base: Number(base.s), com: comision,
      desc: aj.descuento, bp: aj.bono_puntualidad, ba: aj.bono_asistencia, tot: total });
  audit(req, 'nomina_guardada', `${d.nombre} ${semana} salario ${M.pesos(salario || 0)} bonos ${M.pesos(bonos)} comision ${pct}% faltas ${aj.faltas} retardos ${aj.retardos} descuento ${M.pesos(aj.descuento)} total ${M.pesos(total)}`);
  res.json(r[0]);
});
api.post('/nomina/cerrar', async (req, res) => {
  const semana = await iniSem(req.tenant, date(req.body && req.body.semana));
  if (!semana) return res.status(400).json({ error: 'semana_invalida' });
  const [r] = await exec('UPDATE nh_nomina SET cerrada=TRUE WHERE tenant_id=:t AND semana=:s AND NOT cerrada RETURNING id', { t: req.tenant, s: semana });
  audit(req, 'nomina_cerrada', `${semana} ${r.length}`);
  res.json({ cerradas: r.length });
});

/* Nómina por componentes: cada empresa de servicios que factura una parte de la nómina (semanal, catorcenal, directa). */
const PERIODICIDAD = ['semanal', 'catorcenal', 'directa'];
api.get('/nomina/componentes', async (req, res) => {
  const semana = await iniSem(req.tenant, date(req.query.semana) || hoyMx());
  const filas = await sel(`SELECT c.*, g.proveedor AS gasto_proveedor, g.folio AS gasto_folio, g.estado AS gasto_estado FROM nh_nomina_comp c
    LEFT JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id WHERE c.tenant_id=:t AND c.semana=:s ORDER BY c.id`, { t: req.tenant, s: semana });
  // Para no teclear de nuevo: las empresas de la última semana que tuvo componentes.
  const prev = await one('SELECT MAX(semana) AS s FROM nh_nomina_comp WHERE tenant_id=:t AND semana < :s', { t: req.tenant, s: semana });
  const anteriores = prev && prev.s ? await sel('SELECT empresa, concepto, periodicidad, monto FROM nh_nomina_comp WHERE tenant_id=:t AND semana=:p ORDER BY id', { t: req.tenant, p: prev.s }) : [];
  const facturas = await sel(`SELECT id, proveedor, folio, fecha, total, saldo, estado FROM nh_gastos WHERE tenant_id=:t AND categoria='nomina' AND estado<>'pagado'
    ORDER BY fecha DESC LIMIT 60`, { t: req.tenant });
  res.json({ semana, hasta: M.sumarDias(semana, 6), numero: M.numeroSemana(semana), filas, total: M.sum(filas.map((f) => f.monto)),
    anteriores: anteriores.map((a) => ({ ...a, monto: Number(a.monto) })), facturas });
});
api.post('/nomina/componentes', async (req, res) => {
  const b = req.body || {};
  const semana = await iniSem(req.tenant, date(b.semana)), empresa = str(b.empresa, 200), monto = moneyIn(b.monto);
  const per = PERIODICIDAD.includes(b.periodicidad) ? b.periodicidad : 'semanal', gasto = b.gasto_id ? intId(b.gasto_id) : null;
  if (!semana || !empresa || monto == null || monto <= 0 || monto > 5e6) return res.status(400).json({ error: 'faltan_datos' });
  if (gasto && !(await own('nh_gastos', gasto, req.tenant))) return res.status(404).json({ error: 'not_found' });
  const [r] = await exec(`INSERT INTO nh_nomina_comp (tenant_id,semana,empresa,concepto,periodicidad,monto,gasto_id,created_by) VALUES (:t,:s,:e,:c,:p,:m,:g,:u) RETURNING *`,
    { t: req.tenant, s: semana, e: empresa, c: strOrNull(b.concepto, 200), p: per, m: monto, g: gasto, u: req.user.id });
  audit(req, 'nomina_componente', `${semana} ${empresa} ${M.pesos(monto)}`);
  res.status(201).json(r[0]);
});
api.delete('/nomina/componentes/:id', async (req, res) => {
  const id = intId(req.params.id);
  if (!id || !(await own('nh_nomina_comp', id, req.tenant))) return res.status(404).json({ error: 'not_found' });
  await exec('DELETE FROM nh_nomina_comp WHERE id=:id AND tenant_id=:t', { id, t: req.tenant });
  audit(req, 'nomina_componente_borrado', id);
  res.json({ ok: true });
});

/* Semana operativa de la empresa (Ajustes). NeoHaul: jueves a miércoles. */
api.get('/ajustes/semana', async (req, res) => res.json({ semana_inicio: await semanaDow(req.tenant), dias: DOW_NOMBRE }));
api.put('/ajustes/semana', adminOnly, async (req, res) => {
  const d = Number(req.body && req.body.semana_inicio);
  if (!Number.isInteger(d) || d < 0 || d > 6) return res.status(400).json({ error: 'dia_invalido' });
  // Los pagos programados y el saldo del jueves se guardan con el inicio de su semana: al cambiar el día se mueven a la semana nueva que contiene esa fecha.
  await db.transaction(async (tx) => {
    await exec('UPDATE nh_tenants SET semana_inicio=:d WHERE id=:t', { d, t: req.tenant }, tx);
    const sps = await sel("SELECT DISTINCT semana_pago AS s FROM nh_gastos WHERE tenant_id=:t AND estado='programado' AND semana_pago IS NOT NULL", { t: req.tenant }, tx);
    for (const r of sps) { const f = String(r.s).slice(0, 10), n = M.inicioSemana(f, d); if (n !== f) await exec("UPDATE nh_gastos SET semana_pago=:n WHERE tenant_id=:t AND estado='programado' AND semana_pago=:f", { n, f, t: req.tenant }, tx); }
    const pss = await sel('SELECT id, semana FROM nh_pps_semana WHERE tenant_id=:t', { t: req.tenant }, tx);
    for (const r of pss) { const f = String(r.semana).slice(0, 10), n = M.inicioSemana(f, d);
      if (n !== f) await exec('UPDATE nh_pps_semana SET semana=:n WHERE id=:id AND tenant_id=:t AND NOT EXISTS (SELECT 1 FROM nh_pps_semana x WHERE x.tenant_id=:t AND x.semana=:n)', { n, id: r.id, t: req.tenant }, tx); }
  });
  semCache.delete(req.tenant);
  audit(req, 'semana_inicio', DOW_NOMBRE[d]);
  res.json({ semana_inicio: d });
});

/* ── taller ──────────────────────────────────────────────────────────── */
api.get('/taller', async (req, res) => {
  res.json(await sel(`SELECT s.*, k.unidad AS camion FROM nh_taller s LEFT JOIN nh_trucks k ON k.id=s.truck_id AND k.tenant_id=s.tenant_id
    WHERE s.tenant_id=:t ORDER BY s.fecha DESC, s.id DESC LIMIT 300`, { t: req.tenant }));
});
async function tallerRow(req, b, prev) {
  const s = {
    fecha: b.fecha !== undefined ? date(b.fecha) : prev && prev.fecha,
    cliente: b.cliente !== undefined ? str(b.cliente, 160) || 'NeoHaul' : prev ? prev.cliente : 'NeoHaul',
    truck_id: b.truck_id !== undefined ? (b.truck_id ? intId(b.truck_id) : null) : prev ? prev.truck_id : null,
    unidad_externa: b.unidad_externa !== undefined ? strOrNull(b.unidad_externa, 80) : prev ? prev.unidad_externa : null,
    supervisor: b.supervisor !== undefined ? strOrNull(b.supervisor, 160) : prev ? prev.supervisor : null,
    mecanico: b.mecanico !== undefined ? strOrNull(b.mecanico, 160) : prev ? prev.mecanico : null,
    trabajos: b.trabajos !== undefined ? str(b.trabajos, 1000) : prev && prev.trabajos,
    horas: b.horas !== undefined ? num(b.horas) : prev ? prev.horas : null,
    km: b.km !== undefined ? num(b.km) : prev ? prev.km : null,
    refacciones: b.refacciones !== undefined ? moneyIn(b.refacciones) || 0 : prev ? Number(prev.refacciones) : 0,
    mano_obra: b.mano_obra !== undefined ? moneyIn(b.mano_obra) || 0 : prev ? Number(prev.mano_obra) : 0
  };
  if (!s.fecha || !s.trabajos) return { error: 'faltan_datos' };
  if (s.truck_id && !(await own('nh_trucks', s.truck_id, req.tenant))) return { error: 'not_found', status: 404 };
  s.total = M.sum([s.refacciones, s.mano_obra]);
  s.cobrable = s.cliente.toLowerCase() !== 'neohaul';
  return { s };
}
api.post('/taller', async (req, res) => {
  const { s, error, status } = await tallerRow(req, req.body || {}, null);
  if (error) return res.status(status || 400).json({ error });
  s.estado = s.cobrable ? 'por_cobrar' : 'registrado';
  const cols = Object.keys(s);
  const [r] = await exec(`INSERT INTO nh_taller (tenant_id,created_by,${cols.join(',')}) VALUES (:tenant_id,:created_by,${cols.map((c) => ':' + c).join(',')}) RETURNING *`,
    { ...s, tenant_id: req.tenant, created_by: req.user.id });
  audit(req, 'taller_created', r[0].id);
  res.status(201).json(r[0]);
});
api.patch('/taller/:id', async (req, res) => {
  const id = intId(req.params.id), prev = id && (await own('nh_taller', id, req.tenant));
  if (!prev) return res.status(404).json({ error: 'not_found' });
  const { s, error, status } = await tallerRow(req, req.body || {}, prev);
  if (error) return res.status(status || 400).json({ error });
  s.estado = req.body && req.body.estado === 'cobrado' && s.cobrable ? 'cobrado' : s.cobrable ? (prev.estado === 'cobrado' ? 'cobrado' : 'por_cobrar') : 'registrado';
  const [r] = await exec(`UPDATE nh_taller SET ${Object.keys(s).map((c) => `${c}=:${c}`).join(',')} WHERE id=:id AND tenant_id=:tenant_id RETURNING *`, { ...s, id, tenant_id: req.tenant });
  res.json(r[0]);
});

/* ── tablero del jueves ──────────────────────────────────────────────── */
api.get('/tablero', async (req, res) => res.json(await tableroDe(req.tenant, date(req.query.desde))));
/** El tablero semanal. Lo usan la pantalla y Dalia (mismos números). */
async function tableroDe(tenant, fecha) {
  const desde = await iniSem(tenant, fecha || hoyMx()), hasta = M.sumarDias(desde, 6);
  const r = { t: tenant, d: desde, h: hasta };
  const q1 = async (sql) => (await one(sql, r)) || {};
  const viajes = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(importe),0) AS s, COUNT(*) FILTER (WHERE estado='capturado')::int AS sin_confirmar FROM nh_viajes WHERE tenant_id=:t AND fecha BETWEEN :d AND :h");
  const facturado = await q1("SELECT COALESCE(SUM(total),0) AS s, COUNT(*)::int AS n FROM nh_facturas WHERE tenant_id=:t AND estado IN ('emitida','cobrada') AND fecha_emision BETWEEN :d AND :h");
  const cobrado = await q1("SELECT COALESCE(SUM(total),0) AS s, COUNT(*)::int AS n FROM nh_facturas WHERE tenant_id=:t AND estado='cobrada' AND fecha_cobro BETWEEN :d AND :h");
  const porCobrar = await sel(`SELECT c.nombre AS cliente, COUNT(*)::int AS n, SUM(f.total) AS s, MIN(f.fecha_emision) AS mas_antigua FROM nh_facturas f
    JOIN nh_clients c ON c.id=f.client_id AND c.tenant_id=f.tenant_id WHERE f.tenant_id=:t AND f.estado='emitida' GROUP BY c.nombre ORDER BY s DESC`, r);
  const sinFacturar = await q1(`SELECT COUNT(*)::int AS n, COALESCE(SUM(e.subtotal),0) AS s FROM nh_estimaciones e WHERE e.tenant_id=:t AND e.estado IN ('borrador','enviada','aprobada')`);
  const requisiciones = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS s FROM nh_facturas WHERE tenant_id=:t AND estado='requisicion'");
  const pagosSemana = await sel(`SELECT g.id, g.proveedor, g.folio, g.categoria, g.monto_propuesto, g.saldo, k.unidad AS camion FROM nh_gastos g
    LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id WHERE g.tenant_id=:t AND g.estado='programado' AND g.semana_pago=:d ORDER BY g.monto_propuesto DESC`, r);
  const porPagar = await q1("SELECT COALESCE(SUM(saldo),0) AS s, COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND estado<>'pagado'");
  const dieselSin = await q1(`SELECT COUNT(*)::int AS n, COALESCE(SUM(c.total),0) AS s FROM nh_diesel_cargas c JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id
    WHERE c.tenant_id=:t AND c.truck_id IS NULL AND COALESCE(c.fecha,g.fecha) BETWEEN :d AND :h`);
  const tallerCobrar = await q1("SELECT COALESCE(SUM(total),0) AS s, COUNT(*)::int AS n FROM nh_taller WHERE tenant_id=:t AND estado='por_cobrar'");
  // Por camión propio: ingresos de sus viajes en la semana contra sus costos directos capturados en la semana.
  const camiones = await sel(`SELECT k.id, k.unidad,
      COALESCE((SELECT SUM(importe) FROM nh_viajes v WHERE v.tenant_id=:t AND v.truck_id=k.id AND v.fecha BETWEEN :d AND :h),0) AS ingresos,
      COALESCE((SELECT COUNT(*) FROM nh_viajes v WHERE v.tenant_id=:t AND v.truck_id=k.id AND v.fecha BETWEEN :d AND :h),0)::int AS viajes,
      COALESCE((SELECT SUM(total) FROM nh_gastos g WHERE g.tenant_id=:t AND g.truck_id=k.id AND g.fecha BETWEEN :d AND :h),0) AS gastos,
      COALESCE((SELECT SUM(r.monto) FROM nh_gasto_reparto r JOIN nh_gastos g ON g.id=r.gasto_id AND g.tenant_id=r.tenant_id
        WHERE r.tenant_id=:t AND r.truck_id=k.id AND g.fecha BETWEEN :d AND :h),0) AS repartido,
      COALESCE((SELECT SUM(total) FROM nh_taller s WHERE s.tenant_id=:t AND s.truck_id=k.id AND s.cliente='NeoHaul' AND s.fecha BETWEEN :d AND :h),0) AS taller,
      COALESCE((SELECT SUM(c.total) FROM nh_diesel_cargas c JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id
        WHERE c.tenant_id=:t AND c.truck_id=k.id AND COALESCE(c.fecha,g.fecha) BETWEEN :d AND :h),0) AS diesel,
      COALESCE((SELECT SUM(c.litros) FROM nh_diesel_cargas c JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id
        WHERE c.tenant_id=:t AND c.truck_id=k.id AND COALESCE(c.fecha,g.fecha) BETWEEN :d AND :h),0) AS litros
    FROM nh_trucks k WHERE k.tenant_id=:t AND k.propio AND k.active ORDER BY k.unidad`, r);
  // Lo que pasa con HTR: lo que nos debe (en cada etapa) contra lo que le debemos, y cuántos días financia NeoHaul el flete.
  const htrIds = (await sel("SELECT id FROM nh_clients WHERE tenant_id=:t AND nombre ILIKE '%HTR%'", r)).map((x) => x.id);
  let htr = null;
  if (htrIds.length) {
    const hq = async (sql) => (await one(sql, { ...r, c: htrIds })) || {};
    const sinConf = await hq(`SELECT COALESCE(SUM(v.importe),0) AS s, COUNT(*)::int AS n FROM nh_viajes v JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id
      WHERE v.tenant_id=:t AND o.client_id IN (:c) AND v.estimacion_id IS NULL`);
    const est = await hq(`SELECT COALESCE(SUM(e.subtotal),0) AS s, COUNT(*)::int AS n FROM nh_estimaciones e JOIN nh_obras o ON o.id=e.obra_id AND o.tenant_id=e.tenant_id WHERE e.tenant_id=:t AND o.client_id IN (:c) AND e.estado IN ('borrador','enviada','aprobada')
      AND NOT EXISTS (SELECT 1 FROM nh_facturas f WHERE f.estimacion_id=e.id AND f.tenant_id=e.tenant_id AND f.estado<>'cancelada')`);
    const req1 = await hq("SELECT COALESCE(SUM(total),0) AS s, COUNT(*)::int AS n FROM nh_facturas WHERE tenant_id=:t AND client_id IN (:c) AND estado='requisicion'");
    const emi = await hq("SELECT COALESCE(SUM(total),0) AS s, COUNT(*)::int AS n FROM nh_facturas WHERE tenant_id=:t AND client_id IN (:c) AND estado='emitida'");
    const debe = await q1("SELECT COALESCE(SUM(saldo),0) AS s, COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND estado<>'pagado' AND proveedor ILIKE '%HTR%'");
    const fin = await hq(`SELECT ROUND(SUM((f.fecha_cobro - v.fecha) * v.importe) / NULLIF(SUM(v.importe),0))::int AS dias, COUNT(DISTINCT f.id)::int AS facturas
      FROM nh_facturas f JOIN nh_viajes v ON v.estimacion_id=f.estimacion_id AND v.tenant_id=f.tenant_id
      WHERE f.tenant_id=:t AND f.client_id IN (:c) AND f.estado='cobrada' AND f.fecha_cobro >= CAST(:d AS DATE) - 120`);
    const nosDebe = M.sum([sinConf.s, est.s, req1.s, emi.s]);
    htr = { viajes_sin_estimar: { n: sinConf.n, importe: Number(sinConf.s) }, estimado: { n: est.n, subtotal: Number(est.s) },
      requisiciones: { n: req1.n, total: Number(req1.s) }, facturas_emitidas: { n: emi.n, total: Number(emi.s) },
      nos_debe: nosDebe, le_debemos: { n: debe.n, saldo: Number(debe.s) }, neto: M.fromCents(M.toCents(nosDebe) - M.toCents(debe.s)),
      dias_financiados: fin.dias == null ? null : Number(fin.dias), facturas_medidas: fin.facturas || 0,
      nota: 'Lo que aún no se factura va antes de IVA; las requisiciones y facturas, con IVA y retención.' };
  }
  // La agenda de la semana, día por día, con lo que falta. Fecha de cada día dentro de esta semana operativa.
  const fechaDe = (dow) => { for (let i = 0; i < 7; i++) { const f = M.sumarDias(desde, i); if ((new Date(f + 'T00:00:00Z').getUTCDay() + 6) % 7 === dow) return f; } return desde; };
  const dsa = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(saldo),0) AS s FROM nh_gastos WHERE tenant_id=:t AND categoria='diesel' AND origen='cfdi' AND autorizado_at IS NULL AND estado<>'pagado'");
  const nom = await q1("SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE cerrada)::int AS cerradas FROM nh_nomina WHERE tenant_id=:t AND semana=:d");
  const disp = await q1('SELECT disponible FROM nh_pps_semana WHERE tenant_id=:t AND semana=:d');
  const porPagarSem = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(monto_propuesto),0) AS s FROM nh_gastos WHERE tenant_id=:t AND estado='programado' AND semana_pago=:d");
  const agenda = [
    { dia: 'lunes', fecha: fechaDe(0), tarea: 'Autorizar las facturas de diésel', pendiente: dsa.n, detalle: dsa.n ? `${dsa.n} sin autorizar · ${M.pesos(dsa.s)}` : 'Todas autorizadas', enlace: 'pps' },
    { dia: 'lunes', fecha: fechaDe(0), tarea: 'Asignar cada carga de diésel a su camión', pendiente: dieselSin.n, detalle: dieselSin.n ? `${dieselSin.n} cargas sin camión` : 'Todas asignadas', enlace: 'gastos' },
    { dia: 'miércoles', fecha: fechaDe(2), tarea: 'Confirmar los viajes de la semana', pendiente: viajes.sin_confirmar, detalle: viajes.sin_confirmar ? `${viajes.sin_confirmar} sin confirmar` : 'Todos confirmados', enlace: 'viajes' },
    { dia: 'miércoles', fecha: fechaDe(2), tarea: 'Cerrar la nómina', pendiente: nom.n && nom.cerradas === nom.n ? 0 : 1, detalle: nom.n ? `${nom.cerradas} de ${nom.n} cerradas` : 'Sin capturar', enlace: 'nomina' },
    { dia: 'jueves', fecha: fechaDe(3), tarea: 'Capturar el saldo en banco y decidir pagos', pendiente: disp.disponible == null ? 1 : 0, detalle: disp.disponible == null ? 'Falta el saldo en banco' : `Disponible ${M.pesos(disp.disponible)}`, enlace: 'pps' },
    { dia: 'viernes', fecha: fechaDe(4), tarea: 'Marcar los pagos hechos', pendiente: porPagarSem.n, detalle: porPagarSem.n ? `${porPagarSem.n} programados · ${M.pesos(porPagarSem.s)}` : 'Nada programado', enlace: 'pps' }
  ].map((x) => ({ ...x, listo: !x.pendiente })).sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
  camiones.forEach((c) => {
    c.costos = M.sum([c.gastos, c.repartido, c.taller, c.diesel]);
    c.litros = Number(c.litros);
    c.sin_costos = M.toCents(c.costos) === 0;
    c.margen = c.sin_costos ? null : M.fromCents(M.toCents(c.ingresos) - M.toCents(c.costos));
  });
  return {
    desde, hasta, numero: M.numeroSemana(desde), htr, agenda,
    viajes: { n: viajes.n, importe: Number(viajes.s), sin_confirmar: viajes.sin_confirmar },
    facturado: { n: facturado.n, total: Number(facturado.s) },
    cobrado: { n: cobrado.n, total: Number(cobrado.s) },
    por_cobrar: porCobrar.map((p) => ({ ...p, s: Number(p.s) })),
    por_cobrar_total: M.sum(porCobrar.map((p) => p.s)),
    estimado_sin_facturar: { n: sinFacturar.n, subtotal: Number(sinFacturar.s) },
    requisiciones_sin_folio: { n: requisiciones.n, total: Number(requisiciones.s) },
    pagos_semana: pagosSemana, pagos_semana_total: M.sum(pagosSemana.map((g) => g.monto_propuesto)),
    cuentas_por_pagar: { n: porPagar.n, saldo: Number(porPagar.s) },
    taller_por_cobrar: { n: tallerCobrar.n, total: Number(tallerCobrar.s) },
    camiones,
    diesel_sin_asignar: { n: dieselSin.n, total: Number(dieselSin.s) },
    notas: ['Costos por camión = gastos asignados + diésel por carga (o repartido por km) + taller propio de la semana. La nómina y las comisiones aún no se cargan por camión.']
  };
}

/* ── salud de la operación: los modelos de Forzza adaptados a una transportista ── */
api.get('/salud', async (req, res) => res.json(await saludDe(req.tenant)));
const DIAS_CREDITO = () => { const n = Number(process.env.NEOHAUL_DIAS_CREDITO); return Number.isFinite(n) && n >= 0 && n <= 180 ? Math.round(n) : 30; };
async function saludDe(tenant) {
  const hoy = hoyMx(), t = { t: tenant, h: hoy, d26: M.sumarDias(hoy, -26 * 7 - 7) };
  // Ingresos = importe de los viajes (antes de IVA). Costos = lo capturado: proveedores (sin las facturas de diésel
  // con cargas, que cuentan por carga), cargas de diésel, nómina de la semana y taller propio.
  const ingresos = await sel('SELECT fecha, importe AS monto FROM nh_viajes WHERE tenant_id=:t AND fecha BETWEEN :d26 AND :h', t);
  const costos = (await sel(`SELECT g.fecha, g.total AS monto FROM nh_gastos g WHERE g.tenant_id=:t AND g.fecha BETWEEN :d26 AND :h
        AND NOT EXISTS (SELECT 1 FROM nh_diesel_cargas c WHERE c.tenant_id=g.tenant_id AND c.gasto_id=g.id)
      UNION ALL SELECT COALESCE(c.fecha,g.fecha), c.total FROM nh_diesel_cargas c JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id
        WHERE c.tenant_id=:t AND COALESCE(c.fecha,g.fecha) BETWEEN :d26 AND :h
      UNION ALL SELECT semana, total FROM nh_nomina WHERE tenant_id=:t AND semana BETWEEN :d26 AND :h
      UNION ALL SELECT fecha, total FROM nh_taller WHERE tenant_id=:t AND cliente='NeoHaul' AND fecha BETWEEN :d26 AND :h`, t));
  const hist = A.semanas(ingresos, costos, hoy);
  const mc = A.monteCarlo(hist, { horizonte: 13 });
  const ult8 = hist.slice(-8), ing8 = ult8.reduce((a, w) => a + w.ingresos, 0), cos8 = ult8.reduce((a, w) => a + w.costos, 0);
  const promIng = hist.length ? Math.round(hist.slice(-8).reduce((a, w) => a + w.ingresos, 0) / Math.min(8, hist.length)) : 0;

  // Del viaje al cobro: dónde está el dinero que ya se trabajó.
  const q1 = async (sql) => (await one(sql, t)) || {};
  const sinConfirmar = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(importe),0) AS s, MIN(fecha) AS mas_viejo FROM nh_viajes WHERE tenant_id=:t AND estado='capturado'");
  const sinEstimar = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(importe),0) AS s FROM nh_viajes WHERE tenant_id=:t AND estado='confirmado' AND estimacion_id IS NULL");
  const estimado = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(subtotal),0) AS s FROM nh_estimaciones WHERE tenant_id=:t AND estado IN ('borrador','enviada','aprobada')");
  const requis = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS s, MIN(fecha_requisicion) AS mas_viejo FROM nh_facturas WHERE tenant_id=:t AND estado='requisicion'");
  const emitidas = await sel("SELECT id, folio, total, fecha_emision, fecha_requisicion FROM nh_facturas WHERE tenant_id=:t AND estado='emitida'", t);
  const cobrado30 = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS s FROM nh_facturas WHERE tenant_id=:t AND estado='cobrada' AND fecha_cobro > :h::date - 30");
  const plazo = DIAS_CREDITO(), cart = A.antiguedad(emitidas, hoy, plazo);
  const embudo = [
    { clave: 'sin_confirmar', nombre: 'Viajes sin confirmar', n: sinConfirmar.n, monto: A.toC(sinConfirmar.s), nota: 'antes de IVA' },
    { clave: 'sin_estimar', nombre: 'Confirmados sin estimación', n: sinEstimar.n, monto: A.toC(sinEstimar.s), nota: 'antes de IVA' },
    { clave: 'estimado', nombre: 'Estimado sin facturar', n: estimado.n, monto: A.toC(estimado.s), nota: 'antes de IVA' },
    { clave: 'requisicion', nombre: 'Requisición sin folio', n: requis.n, monto: A.toC(requis.s), nota: 'con IVA y retención' },
    { clave: 'por_cobrar', nombre: 'Facturado por cobrar', n: cart.n, monto: cart.total, nota: 'con IVA y retención' },
    { clave: 'cobrado', nombre: 'Cobrado (30 días)', n: cobrado30.n, monto: A.toC(cobrado30.s), nota: 'con IVA y retención' }
  ];
  const detenido = embudo.slice(0, 4).reduce((a, e) => a + e.monto, 0);

  // Concentración por obra (12 semanas de viajes) y captura con ticket (4 semanas).
  const porObra = await sel(`SELECT o.nombre, SUM(v.importe) AS s FROM nh_viajes v JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id
    WHERE v.tenant_id=:t AND v.fecha > :h::date - 84 GROUP BY o.nombre`, t);
  const conc = A.concentracion(porObra.map((o) => ({ nombre: o.nombre, monto: A.toC(o.s) })));
  const cap = await q1(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE estado='confirmado' AND (ticket_file_id IS NOT NULL OR vale_file_id IS NOT NULL OR ticket_no IS NOT NULL))::int AS ok
    FROM nh_viajes WHERE tenant_id=:t AND fecha > :h::date - 28`);
  // Por día de la semana (12 semanas): cuánto se trabaja cada día.
  const dow = await sel(`SELECT EXTRACT(ISODOW FROM fecha)::int AS d, COUNT(*)::int AS n, SUM(importe) AS s FROM nh_viajes WHERE tenant_id=:t AND fecha > :h::date - 84 GROUP BY 1`, t);
  const porDia = [1, 2, 3, 4, 5, 6, 7].map((d) => { const x = dow.find((r) => r.d === d); return { dia: d, viajes: x ? x.n : 0, monto: x ? A.toC(x.s) : 0 }; });
  // Camiones propios (4 semanas): viajes, días con viaje, ingreso, diésel y litros.
  const camiones = (await sel(`SELECT k.id, k.unidad, k.empresa,
      COALESCE((SELECT COUNT(*) FROM nh_viajes v WHERE v.tenant_id=:t AND v.truck_id=k.id AND v.fecha > :h::date - 28),0)::int AS viajes,
      COALESCE((SELECT COUNT(DISTINCT fecha) FROM nh_viajes v WHERE v.tenant_id=:t AND v.truck_id=k.id AND v.fecha > :h::date - 28),0)::int AS dias,
      COALESCE((SELECT SUM(importe) FROM nh_viajes v WHERE v.tenant_id=:t AND v.truck_id=k.id AND v.fecha > :h::date - 28),0) AS ingresos,
      COALESCE((SELECT SUM(c.total) FROM nh_diesel_cargas c JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id
        WHERE c.tenant_id=:t AND c.truck_id=k.id AND COALESCE(c.fecha,g.fecha) > :h::date - 28),0) AS diesel,
      COALESCE((SELECT SUM(c.litros) FROM nh_diesel_cargas c JOIN nh_gastos g ON g.id=c.gasto_id AND g.tenant_id=c.tenant_id
        WHERE c.tenant_id=:t AND c.truck_id=k.id AND COALESCE(c.fecha,g.fecha) > :h::date - 28),0) AS litros,
      (SELECT MAX(fecha) FROM nh_viajes v WHERE v.tenant_id=:t AND v.truck_id=k.id) AS ultimo_viaje,
      -- Gastos asignados al camión (refacciones, llantas, taller externo…), sin las facturas de diésel que traen cargas.
      COALESCE((SELECT SUM(g.total) FROM nh_gastos g WHERE g.tenant_id=:t AND g.truck_id=k.id AND g.fecha > :h::date - 28
        AND NOT EXISTS (SELECT 1 FROM nh_diesel_cargas c WHERE c.tenant_id=g.tenant_id AND c.gasto_id=g.id)),0)
      + COALESCE((SELECT SUM(r.monto) FROM nh_gasto_reparto r JOIN nh_gastos g ON g.id=r.gasto_id AND g.tenant_id=r.tenant_id
        WHERE r.tenant_id=:t AND r.truck_id=k.id AND g.fecha > :h::date - 28),0)
      + COALESCE((SELECT SUM(s.total) FROM nh_taller s WHERE s.tenant_id=:t AND s.truck_id=k.id AND s.cliente='NeoHaul' AND s.fecha > :h::date - 28),0) AS mantenimiento,
      -- Lo que se le pagó al chofer habitual del camión (salario, bonos y comisión) en esas semanas.
      COALESCE((SELECT SUM(n.total) FROM nh_nomina n WHERE n.tenant_id=:t AND n.driver_id=k.chofer_id AND n.semana > :h::date - 28),0) AS chofer
    FROM nh_trucks k WHERE k.tenant_id=:t AND k.active ORDER BY k.propio DESC, k.unidad`, t)).map((c) => ({
    ...c, ingresos: A.toC(c.ingresos), diesel: A.toC(c.diesel), litros: Number(c.litros), mantenimiento: A.toC(c.mantenimiento), chofer: A.toC(c.chofer),
    ganancia: A.toC(c.ingresos) - A.toC(c.diesel) - A.toC(c.mantenimiento) - A.toC(c.chofer),
    margen: A.toC(c.ingresos) ? (A.toC(c.ingresos) - A.toC(c.diesel) - A.toC(c.mantenimiento) - A.toC(c.chofer)) / A.toC(c.ingresos) : null,
    uso: Math.min(1, c.dias / 24), // 24 días hábiles en 4 semanas (lunes a sábado)
    litros_por_viaje: c.viajes && Number(c.litros) ? Math.round(Number(c.litros) / c.viajes * 10) / 10 : null,
    diesel_sobre_ingreso: c.ingresos && Number(c.diesel) ? A.toC(c.diesel) / A.toC(c.ingresos) : null
  }));
  // Días de cobro (DSO) y de pago (DPO), de lo que ya se cerró en 180 días.
  const dso = await q1("SELECT AVG(fecha_cobro - fecha_emision)::float AS d, COUNT(*)::int AS n FROM nh_facturas WHERE tenant_id=:t AND estado='cobrada' AND fecha_cobro IS NOT NULL AND fecha_emision IS NOT NULL AND fecha_cobro > :h::date - 180");
  const dpo = await q1("SELECT AVG(fecha_pago - fecha)::float AS d, COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND estado='pagado' AND fecha_pago IS NOT NULL AND fecha_pago > :h::date - 180");
  const porPagar = await q1("SELECT COALESCE(SUM(saldo),0) AS s, COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND estado<>'pagado'");
  const proveedores = await sel("SELECT proveedor, SUM(saldo) AS s, COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND estado<>'pagado' GROUP BY proveedor ORDER BY s DESC LIMIT 8", t);

  // Alertas: hechos de la base, cada una con su número.
  const alertas = [];
  const viejo = (f, n) => f && A.diffDays(String(f).slice(0, 10), hoy) > n;
  if (sinConfirmar.n && viejo(sinConfirmar.mas_viejo, 3)) alertas.push({ nivel: 'atencion', texto: `${sinConfirmar.n} viajes sin confirmar; el más viejo es del ${String(sinConfirmar.mas_viejo).slice(0, 10)}. Sin confirmar no entran a la estimación.` });
  if (requis.n && viejo(requis.mas_viejo, 5)) alertas.push({ nivel: 'atencion', texto: `${requis.n} requisiciones llevan más de 5 días sin folio de factura.` });
  if (cart.vencido) alertas.push({ nivel: 'riesgo', texto: `Hay ${M.pesos(cart.vencido / 100)} en facturas con más de ${plazo} días de emitidas.` });
  const dsa = await q1("SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS s FROM nh_diesel_cargas WHERE tenant_id=:t AND truck_id IS NULL AND fecha > :h::date - 28");
  if (dsa.n) alertas.push({ nivel: 'atencion', texto: `${dsa.n} cargas de diésel de las últimas 4 semanas sin camión (${M.pesos(dsa.s)}).` });
  const parados = camiones.filter((c) => c.empresa === 'NeoHaul' && c.viajes === 0);
  if (parados.length && hist.length) alertas.push({ nivel: 'atencion', texto: parados.length === 1 ? `${parados[0].unidad} no tiene viajes en 4 semanas.` : `${parados.length} camiones propios sin viajes en 4 semanas.` });

  const score = A.calificacion({
    margen: ing8 > 0 && cos8 > 0 ? (ing8 - cos8) / ing8 : null,
    prob_perdida_8: mc ? mc.prob_perdida_en[8] : null,
    vencido_pct: cart.total ? cart.vencido / cart.total : null,
    semanas_sin_cobrar: promIng > 0 ? detenido / promIng : null,
    mayor_obra: conc && conc.n >= 2 ? conc.mayor : null,
    confirmados_pct: cap.n ? cap.ok / cap.n : null
  });
  const ex = (await one(`SELECT (SELECT COUNT(DISTINCT o.client_id) FROM nh_obras o WHERE o.tenant_id=:t AND o.active)::int AS clientes_n,
      (SELECT COUNT(*) FROM nh_nomina WHERE tenant_id=:t AND semana > :h::date - 35)::int AS nominas_4s`, t)) || {};
  { const ant = await antiguedadDe(tenant); ex.pagar_90 = { n: ant.mas_de_90.length, saldo: M.toCents(ant.tramos.d90_mas.monto), sin_revisar: ant.sin_revisar }; }
  { const ro = await resultadoObrasDe(tenant, M.sumarDias(hoy, -83), hoy);
    ex.obras_pierden = ro.filas.filter((f) => f.directos > 0 && f.resultado < 0).map((f) => ({ obra: f.obra, ingresos: M.toCents(f.ingresos), directos: M.toCents(f.directos), resultado: M.toCents(f.resultado) })); }
  ex.obras_sin_ingeniero = (await sel("SELECT nombre FROM nh_obras WHERE tenant_id=:t AND active AND (ingeniero IS NULL OR ingeniero_tel IS NULL) ORDER BY nombre", t)).map((o) => o.nombre);
  const out = {
    hoy, calificacion: score, montecarlo: mc, semanas: hist.slice(-12), embudo, detenido, promedio_semanal_ingresos: promIng,
    ultimas_8: { ingresos: ing8, costos: cos8, neto: ing8 - cos8 }, cartera: cart, concentracion: conc, por_dia: porDia, camiones,
    dso: dso.n ? Math.round(dso.d * 10) / 10 : null, dso_n: dso.n, dpo: dpo.n ? Math.round(dpo.d * 10) / 10 : null, dpo_n: dpo.n,
    por_pagar: { total: A.toC(porPagar.s), n: porPagar.n, proveedores: proveedores.map((p) => ({ nombre: p.proveedor, monto: A.toC(p.s), n: p.n })) },
    captura: { viajes_4s: cap.n, con_ticket_confirmados: cap.ok }, alertas,
    notas: [`Ingresos = importe de los viajes antes de IVA; costos = lo capturado (proveedores, diésel por carga, nómina y taller propio), como viene en cada factura.`,
      `El Monte Carlo usa las semanas con viajes: hay ${hist.filter((w) => w.ingresos > 0).length} y necesita ${A.MIN_SEMANAS}. Es una estimación, no un dato.`,
      `Plazo de crédito supuesto: ${plazo} días desde la emisión (NEOHAUL_DIAS_CREDITO).`]
  };
  out.hallazgos = H.hallazgos(out, ex);
  return out;
}

/* ── pegar una lista de choferes (nombre + WhatsApp) ── */
// Sin "aplicar" solo muestra lo que entendió; con "aplicar" da de alta lo nuevo. Un teléfono o un nombre
// que ya existen en la empresa no se duplican. Ningún dato de personas vive en el repositorio.
api.post('/drivers/importar', async (req, res) => {
  const b = req.body || {};
  const empresa = ['NeoHaul', 'TTS', 'SEMAQSA', 'Externo'].includes(b.empresa) ? b.empresa : 'NeoHaul';
  const puesto = b.puesto === 'mecanico' ? 'mecanico' : 'chofer';
  const { personas, sin_pareja } = D.parseListaPersonas(b.texto);
  if (!personas.length) return res.status(400).json({ error: 'lista_vacia', sin_pareja });
  const ya = await sel('SELECT id, nombre, telefono FROM nh_drivers WHERE tenant_id=:t', { t: req.tenant });
  const norm = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const filas = []; const vistos = new Set();
  for (const p of personas) {
    const w = D.waNumero(p.telefono_crudo), telefono = w ? '+' + w : null;
    const dup = ya.find((d) => (telefono && d.telefono === telefono) || norm(d.nombre) === norm(p.nombre));
    const k = telefono || norm(p.nombre);
    filas.push({ nombre: p.nombre, telefono, telefono_crudo: p.telefono_crudo,
      estado: !telefono ? 'telefono_invalido' : dup ? 'ya_existe' : vistos.has(k) ? 'repetido' : 'nuevo' });
    vistos.add(k);
  }
  if (!b.aplicar) return res.json({ empresa, puesto, filas, sin_pareja });
  let creados = 0;
  for (const f of filas.filter((x) => x.estado === 'nuevo')) {
    await exec('INSERT INTO nh_drivers (tenant_id,nombre,telefono,empresa,puesto) VALUES (:t,:n,:tel,:e,:p)', { t: req.tenant, n: f.nombre, tel: f.telefono, e: empresa, p: puesto });
    creados++;
  }
  audit(req, 'drivers_importados', `${creados} de ${filas.length}`);
  res.json({ empresa, puesto, filas, sin_pareja, creados });
});

/* ── Dalia: preguntas sobre la operación (solo lectura, mismos cálculos que el tablero) ── */
const dalia = require('./dalia');
const ORD = require('./ordenes');

/* ── resumen del día: lo que falta hoy, por rol. Reglas fijas, sin modelo: lo usan el tablero y Dalia. ── */
async function resumenDelDia(tenant, rol) {
  const hoy = hoyMx(), ayer = M.sumarDias(hoy, -1), t = { t: tenant, h: hoy, a: ayer, d14: M.sumarDias(hoy, -14) };
  const one1 = async (sql) => (await one(sql, t)) || {};
  const sinConfAyer = await one1("SELECT COUNT(*)::int AS n, COALESCE(SUM(importe),0) AS s FROM nh_viajes WHERE tenant_id=:t AND estado='capturado' AND fecha<=:a");
  const conAlerta = await one1("SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t AND fecha>=:d14 AND estimacion_id IS NULL AND alertas IS NOT NULL AND jsonb_array_length(alertas)>0");
  const sinRem = await one1("SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t AND fecha>=:d14 AND remision_no IS NULL AND remision_file_id IS NULL");
  const porEstimar = await sel(`SELECT o.nombre AS obra, COUNT(*)::int AS n, SUM(v.importe) AS s FROM nh_viajes v JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id
    WHERE v.tenant_id=:t AND v.estado='confirmado' AND v.estimacion_id IS NULL AND v.fecha < :h GROUP BY o.nombre ORDER BY 3 DESC LIMIT 5`, t);
  const borr = await one1("SELECT COUNT(*) FILTER (WHERE estado='borrador')::int AS borrador, COUNT(*) FILTER (WHERE estado='enviada')::int AS enviada FROM nh_estimaciones WHERE tenant_id=:t");
  const aprobSinReq = await one1(`SELECT COUNT(*)::int AS n FROM nh_estimaciones e WHERE e.tenant_id=:t AND e.estado='aprobada'
    AND NOT EXISTS (SELECT 1 FROM nh_facturas f WHERE f.estimacion_id=e.id AND f.tenant_id=e.tenant_id AND f.estado<>'cancelada')`);
  const req1 = await one1("SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS s, MIN(fecha_requisicion) AS vieja FROM nh_facturas WHERE tenant_id=:t AND estado='requisicion'");
  const pedHoy = await one1(`SELECT COUNT(*)::int AS n, COALESCE(SUM(p.camiones - (SELECT COUNT(*) FROM nh_asignaciones a WHERE a.tenant_id=p.tenant_id AND a.pedido_id=p.id)),0)::int AS faltan
    FROM nh_pedidos p WHERE p.tenant_id=:t AND p.fecha BETWEEN :h AND (CAST(:h AS DATE) + 1) AND p.estado='abierto'`);
  const tab = await tableroDe(tenant, hoy);
  const dow = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'][(new Date(hoy + 'T00:00:00Z').getUTCDay() + 6) % 7];
  const admin = ['owner', 'soporte', 'director', 'administrador'].includes(rol), lineas = [];
  const add = (nivel, texto, enlace) => lineas.push({ nivel, texto, enlace });
  if (pedHoy.n && pedHoy.faltan > 0) add('atencion', `Hay ${pedHoy.n} ${pedHoy.n === 1 ? 'pedido abierto' : 'pedidos abiertos'} para hoy o mañana con ${pedHoy.faltan} ${pedHoy.faltan === 1 ? 'camión' : 'camiones'} por asignar.`, 'pedidos');
  if (sinConfAyer.n) add('atencion', `${sinConfAyer.n} ${sinConfAyer.n === 1 ? 'viaje' : 'viajes'} hasta ayer sin confirmar (${M.pesos(sinConfAyer.s)} antes de IVA).`, 'viajes');
  if (conAlerta.n) add('atencion', `${conAlerta.n} ${conAlerta.n === 1 ? 'viaje tiene' : 'viajes tienen'} la boleta, la remisión o la captura que no cuadran (últimos 14 días).`, 'viajes');
  if (sinRem.n) add('info', `${sinRem.n} ${sinRem.n === 1 ? 'viaje' : 'viajes'} de los últimos 14 días sin remisión.`, 'viajes');
  porEstimar.forEach((x) => add('info', `${x.obra}: ${x.n} ${x.n === 1 ? 'viaje confirmado' : 'viajes confirmados'} sin estimar (${M.pesos(x.s)}).`, 'estimaciones'));
  if (borr.borrador) add('info', `${borr.borrador} ${borr.borrador === 1 ? 'estimación en borrador' : 'estimaciones en borrador'} sin mandar al ingeniero.`, 'estimaciones');
  if (borr.enviada) add('info', `${borr.enviada} ${borr.enviada === 1 ? 'estimación enviada espera' : 'estimaciones enviadas esperan'} la aprobación de HTR.`, 'estimaciones');
  if (aprobSinReq.n) add('atencion', `${aprobSinReq.n} ${aprobSinReq.n === 1 ? 'estimación aprobada' : 'estimaciones aprobadas'} sin requisición.`, 'estimaciones');
  if (req1.n) add('atencion', `${req1.n} ${req1.n === 1 ? 'requisición' : 'requisiciones'} sin folio de CFDI (${M.pesos(req1.s)}), la más vieja del ${String(req1.vieja).slice(0, 10)}.`, 'facturas');
  if (admin) (tab.agenda || []).filter((x) => !x.listo && x.fecha <= hoy).forEach((x) => add(x.fecha < hoy ? 'atencion' : 'info', `${x.dia === dow ? 'Hoy' : 'Pendiente del ' + x.dia}: ${x.tarea} (${x.detalle}).`, x.enlace));
  const saludo = { lunes: 'Buen inicio de semana', viernes: 'Buen viernes' }[dow] || 'Buenos días';
  return { hoy, dia: dow, semana: tab.numero ? 'S' + tab.numero : null, saludo, lineas,
    texto: lineas.length ? `${saludo}. ${lineas.slice(0, 6).map((l) => l.texto).join(' ')}` : `${saludo}. No hay nada pendiente urgente.` };
}

/* ── reportes con datos de la empresa: plantillas fijas, cada cifra la calcula el sistema ── */
const PLANTILLAS = {
  relacion_viajes: { titulo: 'Relación de viajes por obra', params: ['desde', 'hasta', 'obra'] },
  viajes_sin_remision: { titulo: 'Viajes sin remisión', params: ['desde', 'hasta', 'obra'] },
  viajes_con_alertas: { titulo: 'Viajes con boleta y remisión que no cuadran', params: ['desde', 'hasta', 'obra'] },
  pagos_semana: { titulo: 'Pagos de la semana por proveedor', params: ['semana'] },
  resultado_camion: { titulo: 'Resultado por camión propio', params: ['semana'] },
  resultado_obra: { titulo: 'Resultado por obra', params: ['desde', 'hasta'] },
  antiguedad_proveedores: { titulo: 'Antigüedad de lo que se debe, por proveedor', params: [] },
  requisiciones_sin_folio: { titulo: 'Requisiciones sin folio de CFDI', params: [] }
};
async function reporteDe(tenant, plantilla, p) {
  const P = PLANTILLAS[plantilla];
  if (!P) return { error: 'plantilla_desconocida' };
  const hoy = hoyMx();
  let desde = date(p.desde), hasta = date(p.hasta);
  if (P.params.includes('desde')) {
    if (!desde && !hasta) { desde = await iniSem(tenant, hoy); hasta = M.sumarDias(desde, 6); }
    desde = desde || M.sumarDias(hasta, -6); hasta = hasta || M.sumarDias(desde, 6);
    if (hasta < desde || A.diffDays(desde, hasta) > 400) return { error: 'rango_invalido' };
  }
  const obraId = intId(p.obra_id);
  if (obraId && !(await own('nh_obras', obraId, tenant))) return { error: 'obra_not_found' };
  const obraW = obraId ? ' AND v.obra_id=:o' : '';
  const r = { t: tenant, d: desde, h: hasta, o: obraId };
  const out = { plantilla, titulo: P.titulo, params: {}, columnas: [], filas: [], totales: {}, notas: [] };
  if (desde) Object.assign(out.params, { desde, hasta });
  const n = (v) => (v == null ? null : Number(v));
  const viajeCols = [['obra', 'Obra'], ['fecha', 'Fecha', 'fecha'], ['camion', 'Camión'], ['chofer', 'Chofer'], ['ticket_no', 'Boleta'], ['vale_no', 'Vale'], ['remision_no', 'Remisión'],
    ['cantidad', 'Cantidad', 'num'], ['unidad', 'Unidad'], ['precio_unitario', 'Precio', 'pesos'], ['importe', 'Importe', 'pesos'], ['estado', 'Estado']];
  const viajes = async (extra) => (await sel(`${VIAJE_SQL} WHERE v.tenant_id=:t AND v.fecha BETWEEN :d AND :h${obraW}${extra || ''} ORDER BY o.nombre, v.fecha, v.id LIMIT 3000`, r))
    .map((v) => ({ obra: v.obra, fecha: String(v.fecha).slice(0, 10), camion: v.camion, chofer: v.chofer, ticket_no: v.ticket_no, vale_no: v.vale_no, remision_no: v.remision_no,
      cantidad: n(v.cantidad), unidad: v.unidad, precio_unitario: n(v.precio_unitario), importe: n(v.importe), estado: v.estado,
      alertas: Array.isArray(v.alertas) ? v.alertas.map((a) => a.texto || a.codigo).join(' · ') : null }));
  const totViajes = (fs) => { out.totales = { viajes: fs.length, importe: M.sum(fs.map((x) => x.importe)) }; };
  if (plantilla === 'relacion_viajes' || plantilla === 'viajes_sin_remision' || plantilla === 'viajes_con_alertas') {
    const extra = plantilla === 'viajes_sin_remision' ? ' AND v.remision_no IS NULL AND v.remision_file_id IS NULL'
      : plantilla === 'viajes_con_alertas' ? ' AND v.alertas IS NOT NULL AND jsonb_array_length(v.alertas)>0' : '';
    out.filas = await viajes(extra);
    out.columnas = plantilla === 'viajes_con_alertas' ? viajeCols.filter((c) => !['precio_unitario', 'estado'].includes(c[0])).concat([['alertas', 'Qué no cuadra']]) : viajeCols;
    totViajes(out.filas);
    if (plantilla === 'relacion_viajes') {
      const g = {}; out.filas.forEach((x) => { const k = x.obra; g[k] = g[k] || { obra: k, viajes: 0, importe: 0 }; g[k].viajes++; g[k].importe = M.sum([g[k].importe, x.importe]); });
      out.grupos = Object.values(g);
      out.notas.push('Importe antes de IVA: cantidad por el precio de la tarifa guardado al capturar el viaje.');
    }
    if (out.filas.length === 3000) out.notas.push('Se muestran los primeros 3,000 viajes; acorta el periodo para ver el resto.');
  } else if (plantilla === 'pagos_semana') {
    const sem = await iniSem(tenant, date(p.semana) || hoy);
    out.params = { semana: sem, hasta: M.sumarDias(sem, 6) }; out.titulo += ` S${M.numeroSemana(sem)}`;
    const gs = await sel(`SELECT g.proveedor, g.folio, g.categoria, g.fecha, g.saldo, g.monto_propuesto, k.unidad AS camion, o.nombre AS obra FROM nh_gastos g
      LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id LEFT JOIN nh_obras o ON o.id=g.obra_id AND o.tenant_id=g.tenant_id
      WHERE g.tenant_id=:t AND g.estado='programado' AND g.semana_pago=:s ORDER BY g.proveedor, g.fecha`, { t: tenant, s: sem });
    out.columnas = [['proveedor', 'Proveedor'], ['folio', 'Folio'], ['fecha', 'Fecha', 'fecha'], ['categoria', 'Categoría'], ['camion', 'Camión'], ['obra', 'Obra'], ['saldo', 'Saldo', 'pesos'], ['monto_propuesto', 'A pagar', 'pesos']];
    out.filas = gs.map((g) => ({ ...g, fecha: String(g.fecha).slice(0, 10), saldo: n(g.saldo), monto_propuesto: n(g.monto_propuesto) }));
    const pr = {}; out.filas.forEach((x) => { pr[x.proveedor] = M.sum([pr[x.proveedor] || 0, x.monto_propuesto]); });
    out.grupos = Object.entries(pr).map(([proveedor, monto]) => ({ proveedor, monto }));
    out.totales = { facturas: out.filas.length, a_pagar: M.sum(out.filas.map((x) => x.monto_propuesto)) };
    const dp = await one('SELECT disponible FROM nh_pps_semana WHERE tenant_id=:t AND semana=:s', { t: tenant, s: sem });
    if (dp && dp.disponible != null) { out.totales.saldo_en_banco = Number(dp.disponible); out.totales.remanente = M.fromCents(M.toCents(dp.disponible) - M.toCents(out.totales.a_pagar)); }
    else out.notas.push('Falta capturar el saldo en banco de esa semana (Decisión del jueves).');
  } else if (plantilla === 'resultado_camion') {
    const tb = await tableroDe(tenant, date(p.semana) || hoy);
    out.params = { semana: tb.desde, hasta: tb.hasta }; out.titulo += ` S${tb.numero}`;
    out.columnas = [['camion', 'Camión'], ['viajes', 'Viajes', 'num'], ['ingresos', 'Ingresos', 'pesos'], ['diesel', 'Diésel', 'pesos'], ['litros', 'Litros', 'num'], ['costos', 'Costos', 'pesos'], ['resultado', 'Resultado', 'pesos']];
    out.filas = tb.camiones.map((c) => ({ camion: c.unidad, viajes: c.viajes, ingresos: n(c.ingresos), diesel: n(c.diesel), litros: n(c.litros), costos: n(c.costos), resultado: c.sin_costos ? null : n(c.margen) }));
    out.totales = { ingresos: M.sum(out.filas.map((x) => x.ingresos)), costos: M.sum(out.filas.map((x) => x.costos)) };
    out.notas = tb.notas.concat(['Un camión sin costos capturados no muestra resultado.']);
  } else if (plantilla === 'resultado_obra') {
    const ro = await resultadoObrasDe(tenant, desde, hasta);
    out.columnas = [['obra', 'Obra'], ['viajes', 'Viajes', 'num'], ['ingresos', 'Ingresos', 'pesos'], ['directos', 'Gastos directos', 'pesos'], ['resultado', 'Resultado', 'pesos']];
    out.filas = ro.filas.map((f) => ({ obra: f.obra, viajes: f.viajes, ingresos: f.ingresos, directos: f.directos, resultado: f.resultado }));
    out.totales = ro.total; out.notas.push(ro.nota);
  } else if (plantilla === 'antiguedad_proveedores') {
    const an = await antiguedadDe(tenant);
    out.columnas = [['proveedor', 'Proveedor'], ['d0_30', '0-30 días', 'pesos'], ['d31_60', '31-60', 'pesos'], ['d61_90', '61-90', 'pesos'], ['d90_mas', 'Más de 90', 'pesos'], ['total', 'Total', 'pesos']];
    out.filas = an.proveedores.map((x) => ({ proveedor: x.proveedor || x.nombre, d0_30: x.d0_30, d31_60: x.d31_60, d61_90: x.d61_90, d90_mas: x.d90_mas, total: x.total }));
    out.totales = { total: an.total }; out.params = { al: an.hoy };
  } else if (plantilla === 'requisiciones_sin_folio') {
    const fs = await sel(`SELECT f.id, c.nombre AS cliente, o.nombre AS obra, f.concepto, f.subtotal, f.iva, f.retencion, f.total, f.fecha_requisicion FROM nh_facturas f
      JOIN nh_clients c ON c.id=f.client_id AND c.tenant_id=f.tenant_id LEFT JOIN nh_obras o ON o.id=f.obra_id AND o.tenant_id=f.tenant_id
      WHERE f.tenant_id=:t AND f.estado='requisicion' ORDER BY f.fecha_requisicion`, { t: tenant });
    out.columnas = [['fecha_requisicion', 'Requisición', 'fecha'], ['dias', 'Días', 'num'], ['cliente', 'Cliente'], ['obra', 'Obra'], ['concepto', 'Concepto'], ['subtotal', 'Subtotal', 'pesos'], ['iva', 'IVA', 'pesos'], ['retencion', 'Retención', 'pesos'], ['total', 'Total', 'pesos']];
    out.filas = fs.map((f) => ({ ...f, fecha_requisicion: String(f.fecha_requisicion).slice(0, 10), dias: A.diffDays(String(f.fecha_requisicion).slice(0, 10), hoy), subtotal: n(f.subtotal), iva: n(f.iva), retencion: n(f.retencion), total: n(f.total) }));
    out.totales = { requisiciones: out.filas.length, total: M.sum(out.filas.map((x) => x.total)) };
    out.notas.push('NeoHaul no timbra: estas requisiciones esperan el folio del CFDI del sistema de facturación.');
  }
  if (obraId) { const o = await own('nh_obras', obraId, tenant); out.params.obra = o.nombre; out.titulo += ' · ' + o.nombre; }
  if (out.params.desde) out.titulo += ` · ${out.params.desde.split('-').reverse().join('/')} al ${out.params.hasta.split('-').reverse().join('/')}`;
  out.columnas = out.columnas.map(([k, l, tipo]) => ({ k, l, tipo: tipo || 'texto' }));
  return out;
}
/* Reporte de cualquier pregunta: el motor de Forzza (intencion.js + recetas.js + consulta.js, puros) sobre las tablas de NeoHaul.
   El código entiende la pregunta y calcula; ningún modelo escribe una cifra. Si no se entiende, se dice qué faltó. */
const FZI = require('../../forzza/src/intencion'), FZR = require('../../forzza/src/recetas'), FZC = require('../../forzza/src/consulta');
async function fuentesNeoHaul(tenant) {
  const r = { t: tenant, d: M.sumarDias(hoyMx(), -400) };
  const tabla = (cols, filas) => ({ columnas: cols.map(([nombre, tipo]) => ({ nombre, tipo })), filas });
  const n = (v) => (v == null ? null : Number(v)), f = (v) => (v ? String(v).slice(0, 10) : null), t = (v) => (v == null || v === '' ? null : String(v));
  const vj = await sel(`SELECT v.fecha, o.nombre AS obra, c.nombre AS cliente, k.unidad AS camion, k.empresa, dr.nombre AS chofer, ta.material, ta.nombre AS tarifa, pl.nombre AS planta, v.estado,
      CASE WHEN v.estimacion_id IS NULL THEN 'sin estimar' ELSE 'estimado' END AS estimacion, v.ticket_no, v.cantidad, v.unidad, v.importe
    FROM nh_viajes v JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id JOIN nh_clients c ON c.id=o.client_id AND c.tenant_id=o.tenant_id JOIN nh_tarifas ta ON ta.id=v.tarifa_id AND ta.tenant_id=v.tenant_id
    LEFT JOIN nh_trucks k ON k.id=v.truck_id AND k.tenant_id=v.tenant_id LEFT JOIN nh_drivers dr ON dr.id=v.driver_id AND dr.tenant_id=v.tenant_id LEFT JOIN nh_plantas pl ON pl.id=v.planta_id AND pl.tenant_id=v.tenant_id
    WHERE v.tenant_id=:t AND v.fecha>=:d ORDER BY v.fecha LIMIT 20000`, r);
  const gs = await sel(`SELECT g.fecha, g.proveedor, g.categoria, g.concepto, k.unidad AS camion, o.nombre AS obra, g.estado, g.pago, g.total, g.saldo FROM nh_gastos g
    LEFT JOIN nh_trucks k ON k.id=g.truck_id AND k.tenant_id=g.tenant_id LEFT JOIN nh_obras o ON o.id=g.obra_id AND o.tenant_id=g.tenant_id WHERE g.tenant_id=:t AND g.fecha>=:d ORDER BY g.fecha LIMIT 20000`, r);
  const fa = await sel(`SELECT fa.fecha_requisicion, c.nombre AS cliente, o.nombre AS obra, fa.estado, fa.folio, fa.subtotal, fa.iva, fa.retencion, fa.total FROM nh_facturas fa
    JOIN nh_clients c ON c.id=fa.client_id AND c.tenant_id=fa.tenant_id LEFT JOIN nh_obras o ON o.id=fa.obra_id AND o.tenant_id=fa.tenant_id WHERE fa.tenant_id=:t AND fa.fecha_requisicion>=:d ORDER BY 1 LIMIT 20000`, r);
  const di = await sel(`SELECT COALESCE(cg.fecha, g.fecha) AS fecha, COALESCE(k.unidad,'sin camión') AS camion, g.proveedor, cg.producto, cg.litros, cg.total FROM nh_diesel_cargas cg
    JOIN nh_gastos g ON g.id=cg.gasto_id AND g.tenant_id=cg.tenant_id LEFT JOIN nh_trucks k ON k.id=cg.truck_id AND k.tenant_id=cg.tenant_id WHERE cg.tenant_id=:t AND COALESCE(cg.fecha, g.fecha)>=:d ORDER BY 1 LIMIT 20000`, r).catch(() => []);
  const no = await sel(`SELECT n.semana, d.nombre, d.puesto, n.salario, n.comision, n.total FROM nh_nomina n JOIN nh_drivers d ON d.id=n.driver_id AND d.tenant_id=n.tenant_id WHERE n.tenant_id=:t AND n.semana>=:d ORDER BY 1 LIMIT 20000`, r);
  return [
    { nombre: 'viajes', tabla: tabla([['Fecha', 'fecha'], ['Obra', 'texto'], ['Cliente', 'texto'], ['Camión', 'texto'], ['Empresa del camión', 'texto'], ['Chofer', 'texto'], ['Material', 'texto'], ['Tarifa', 'texto'], ['Planta', 'texto'], ['Estado', 'texto'], ['Estimación', 'texto'], ['Boleta', 'texto'], ['Cantidad', 'numero'], ['Unidad', 'texto'], ['Importe', 'numero']],
      vj.map((x) => [f(x.fecha), t(x.obra), t(x.cliente), t(x.camion), t(x.empresa), t(x.chofer), t(x.material), t(x.tarifa), t(x.planta), t(x.estado), x.estimacion, t(x.ticket_no), n(x.cantidad), t(x.unidad), n(x.importe)])) },
    { nombre: 'gastos', tabla: tabla([['Fecha', 'fecha'], ['Proveedor', 'texto'], ['Categoría', 'texto'], ['Concepto', 'texto'], ['Camión', 'texto'], ['Obra', 'texto'], ['Estado', 'texto'], ['Forma de pago', 'texto'], ['Total', 'numero'], ['Saldo', 'numero']],
      gs.map((x) => [f(x.fecha), t(x.proveedor), t(x.categoria), t(x.concepto), t(x.camion), t(x.obra), t(x.estado), x.pago === 'caja_chica' ? 'caja chica' : 'crédito', n(x.total), n(x.saldo)])) },
    { nombre: 'facturas', tabla: tabla([['Fecha', 'fecha'], ['Cliente', 'texto'], ['Obra', 'texto'], ['Estado', 'texto'], ['Folio', 'texto'], ['Subtotal', 'numero'], ['IVA', 'numero'], ['Retención', 'numero'], ['Total', 'numero']],
      fa.map((x) => [f(x.fecha_requisicion), t(x.cliente), t(x.obra), t(x.estado), t(x.folio), n(x.subtotal), n(x.iva), n(x.retencion), n(x.total)])) },
    { nombre: 'diesel', tabla: tabla([['Fecha', 'fecha'], ['Camión', 'texto'], ['Proveedor', 'texto'], ['Producto', 'texto'], ['Litros', 'numero'], ['Total', 'numero']],
      di.map((x) => [f(x.fecha), t(x.camion), t(x.proveedor), t(x.producto), n(x.litros), n(x.total)])) },
    { nombre: 'nomina', tabla: tabla([['Fecha', 'fecha'], ['Persona', 'texto'], ['Puesto', 'texto'], ['Salario', 'numero'], ['Comisión', 'numero'], ['Total', 'numero']],
      no.map((x) => [f(x.semana), t(x.nombre), t(x.puesto), n(x.salario), n(x.comision), n(x.total)])) }
  ];
}
async function reporteLibre(tenant, peticion) {
  const q = str(peticion, 500);
  if (q.length < 4) return { error: 'falta_peticion' };
  const fuentes = await fuentesNeoHaul(tenant);
  const it = FZI.interpretar(q, fuentes, { hoy: hoyMx() });
  const entendido = it.entendido && typeof it.entendido === 'object' ? it.entendido.texto : it.entendido;
  if (it.confianza === 'baja') return { error: 'no_entendi', entendido, ignorado: it.ignorado, mensaje: 'No entendí qué medir o de qué datos. Prueba así: «importe de viajes por obra de noviembre», «gastos por categoría de este mes», «litros de diésel por camión de la semana pasada».' };
  const out = FZR.construir(it.plan, fuentes, FZC.consultar, { notas: it.notas });
  if (out.error) return { error: out.error, mensaje: out.mensaje, entendido };
  const consultas = {};
  for (const [k, c] of Object.entries(out.consultas)) consultas[k] = { columnas: c.columnas, filas: c.filas, totales: c.totales };
  let rep = { libre: true, plantilla: 'libre', titulo: out.reporte.titulo, resumen: out.reporte.resumen, secciones: out.reporte.secciones, consultas,
    entendido: entendido ? entendido.replace(/\bventas\b/g, 'importe de viajes') : entendido, ignorado: it.ignorado, confianza: it.confianza, params: { peticion: q } };
  // En NeoHaul los viajes son lo que se cobra: el motor de Forzza los llama «ventas»; aquí se dice «importe de viajes».
  // Se cambia en TODO el objeto a la vez, para que los indicadores sigan apuntando a la misma columna.
  if (it.plan && it.plan.fuente === 'viajes') rep = JSON.parse(JSON.stringify(rep).replace(/\bVentas\b/g, 'Importe de viajes').replace(/\bventas\b/g, 'importe de viajes'));
  return rep;
}
async function guardarReporte(tenant, userId, plantilla, p, via) {
  const rep = plantilla === 'libre' || (!plantilla && p && p.peticion) ? await reporteLibre(tenant, p && p.peticion) : await reporteDe(tenant, plantilla, p || {});
  if (rep.error) return rep;
  const [r] = await exec('INSERT INTO nh_reportes (tenant_id,user_id,plantilla,titulo,params,datos,via) VALUES (:t,:u,:p,:ti,:pa,:d,:v) RETURNING id, created_at',
    { t: tenant, u: userId || null, p: plantilla, ti: str(rep.titulo, 300), pa: JSON.stringify(rep.params), d: JSON.stringify(rep), v: via === 'dalia' ? 'dalia' : 'pantalla' });
  return { id: r[0].id, created_at: r[0].created_at, ...rep };
}
api.get('/reportes/plantillas', (req, res) => res.json(Object.entries(PLANTILLAS).map(([id, p]) => ({ id, ...p }))));
api.get('/reportes', async (req, res) => {
  res.json(await sel('SELECT id, plantilla, titulo, params, via, created_at, user_id FROM nh_reportes WHERE tenant_id=:t ORDER BY id DESC LIMIT 100', { t: req.tenant }));
});
api.post('/reportes', async (req, res) => {
  const b = req.body || {};
  const k = 'rep|' + req.user.id;
  if (tooMany(k, 60)) return res.status(429).json({ error: 'too_many' });
  noteAttempt(k);
  const r = await guardarReporte(req.tenant, req.user.id, String(b.plantilla || (b.peticion ? 'libre' : '')), b, 'pantalla');
  if (r.error) return res.status(r.error === 'obra_not_found' ? 404 : 400).json(r);
  audit(req, 'reporte', `${r.id} ${b.plantilla}`);
  res.status(201).json(r);
});
api.get('/reportes/:id', async (req, res) => {
  const id = intId(req.params.id), r = id && (await one('SELECT id, datos, via, created_at FROM nh_reportes WHERE id=:id AND tenant_id=:t', { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found' });
  res.json({ id: r.id, via: r.via, created_at: r.created_at, ...r.datos });
});

/* ── propuestas de Dalia: guardar, confirmar (con la sesión de la persona), cancelar ── */
const PROP_MIN = 10;
async function guardarPropuesta(tenant, userId, p) {
  if (!p || !Array.isArray(p.pasos) || !p.pasos.length || p.pasos.length > 30 || !p.pasos.every(ORD.pasoPermitido)) return { error: 'propuesta_invalida' };
  const id = crypto.randomBytes(16).toString('hex');
  await exec(`INSERT INTO nh_dalia_propuestas (id,tenant_id,user_id,tipo,titulo,detalle,pasos,opciones,expires_at) VALUES (:id,:t,:u,:ti,:tt,:d,:pa,:op, NOW() + INTERVAL '${PROP_MIN} minutes')`,
    { id, t: tenant, u: userId, ti: str(p.tipo, 40), tt: str(p.titulo, 300), d: JSON.stringify({ lineas: p.lineas || [], alertas: p.alertas || [], enlace: p.enlace || null, despues: p.despues || null, cantidades: p.cantidades || null, faltan: p.faltan || [] }),
      pa: JSON.stringify(p.pasos), op: p.opciones ? JSON.stringify(p.opciones) : null });
  return { id, expira_en_minutos: PROP_MIN };
}
/** Llama la ruta de la pantalla en este mismo servidor, con la cookie de la persona: mismos permisos y validaciones. */
async function llamarRuta(req, paso) {
  let data, tipo;
  if (paso.archivo) {
    // El archivo se subió en la conversación y quedó guardado en nh_files de ESTA empresa; aquí se vuelve a mandar tal cual.
    const f = await one('SELECT filename, mime, data FROM nh_files WHERE id=:id AND tenant_id=:t', { id: paso.archivo.file_id, t: req.tenant });
    if (!f) return { status: 404, json: { error: 'file_not_found' } };
    const b = '----dalia' + crypto.randomBytes(8).toString('hex'), parts = [];
    for (const [k, v] of Object.entries(paso.body || {})) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    const nombre = String(f.filename || 'archivo').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="archivo"; filename="${nombre}"\r\nContent-Type: ${f.mime}\r\n\r\n`), f.data, Buffer.from(`\r\n--${b}--\r\n`));
    data = Buffer.concat(parts); tipo = 'multipart/form-data; boundary=' + b;
  } else { data = Buffer.from(JSON.stringify(paso.body || {})); tipo = 'application/json'; }
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: req.socket.localPort, path: req.baseUrl + paso.path, method: paso.method,
      headers: { 'Content-Type': tipo, 'Content-Length': data.length, Cookie: req.headers.cookie || '', 'X-NeoHaul': '1', 'X-NeoHaul-Via': 'dalia' } }, (res) => {
      const ch = []; res.on('data', (c) => ch.push(c));
      res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(ch).toString()); } catch (_) {} resolve({ status: res.statusCode, json: j }); });
    });
    r.setTimeout(30000, () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ status: 0, json: { error: 'no_se_pudo_ejecutar', detalle: String(e.message || e).slice(0, 80) } }));
    r.write(data); r.end();
  });
}
api.post('/dalia/propuestas/:id/confirmar', async (req, res) => {
  const id = /^[a-f0-9]{32}$/.test(req.params.id) ? req.params.id : null;
  const libre = id && (await one('SELECT * FROM nh_dalia_propuestas WHERE id=:id AND tenant_id=:t AND user_id=:u AND usado_at IS NULL AND expires_at > NOW()', { id, t: req.tenant, u: req.user.id }));
  if (!libre) return res.status(404).json({ error: 'propuesta_no_disponible' });
  // Lo que faltó en la lectura se escoge SOLO entre las opciones guardadas con la propuesta. Se valida ANTES de tomarla.
  const pasos = libre.pasos, op = libre.opciones || {}, el = (req.body && req.body.elecciones) || {}, det = libre.detalle || {};
  for (const [k, lista] of Object.entries(op)) {
    if (el[k] == null || el[k] === '') continue;
    const v = intId(el[k]);
    if (!v || !lista.some((x) => x.id === v)) return res.status(400).json({ error: 'eleccion_invalida', campo: k });
    pasos[0].body[k] = v;
    if (k === 'tarifa_id' && det.cantidades) { const t = lista.find((x) => x.id === v); pasos[0].body.cantidad = det.cantidades[t.unidad]; }
  }
  const sinEscoger = (det.faltan || []).filter((k) => !pasos[0].body[k + '_id']);
  if (sinEscoger.length) return res.status(400).json({ error: 'falta_eleccion', faltan: sinEscoger });
  if (libre.tipo === 'viaje' && pasos[0].body.cantidad == null) return res.status(400).json({ error: 'falta_cantidad' });
  // Se toma UNA vez, de esta persona y esta empresa, sin caducar. Lo que mande la página no cambia los pasos.
  const [rows] = await exec(`UPDATE nh_dalia_propuestas SET usado_at=NOW(), estado='confirmada' WHERE id=:id AND tenant_id=:t AND user_id=:u AND usado_at IS NULL AND expires_at > NOW() RETURNING id, tipo`,
    { id, t: req.tenant, u: req.user.id });
  const p = rows[0];
  if (!p) return res.status(404).json({ error: 'propuesta_no_disponible' });
  if (!pasos.every(ORD.pasoPermitido)) return res.status(400).json({ error: 'propuesta_invalida' });
  const resultados = [];
  for (const paso of pasos) {
    const r = await llamarRuta(req, paso);
    resultados.push({ status: r.status, ok: r.status >= 200 && r.status < 300, error: r.json && r.json.error });
    if (!(r.status >= 200 && r.status < 300)) break;
  }
  const hechos = resultados.filter((x) => x.ok).length, ok = hechos === pasos.length;
  await exec('UPDATE nh_dalia_propuestas SET estado=:e, resultado=:r WHERE id=:id AND tenant_id=:t', { e: ok ? 'confirmada' : 'fallida', r: JSON.stringify(resultados), id, t: req.tenant });
  audit(req, 'dalia_orden', `${p.tipo} confirmada por ${req.user.email} vía Dalia: ${hechos}/${pasos.length}${ok ? '' : ' (' + (resultados[resultados.length - 1].error || 'error') + ')'}`);
  res.status(ok ? 200 : 409).json({ ok, hechos, pasos: pasos.length, error: ok ? null : resultados[resultados.length - 1].error, enlace: det.enlace, despues: det.despues });
});
api.post('/dalia/propuestas/:id/cancelar', async (req, res) => {
  const id = /^[a-f0-9]{32}$/.test(req.params.id) ? req.params.id : null;
  if (id) await exec("UPDATE nh_dalia_propuestas SET usado_at=NOW(), estado='cancelada' WHERE id=:id AND tenant_id=:t AND user_id=:u AND usado_at IS NULL", { id, t: req.tenant, u: req.user.id });
  res.json({ ok: true });
});
const tarjeta = (prop, guardada) => ({ id: guardada.id, tipo: prop.tipo, titulo: prop.titulo, lineas: prop.lineas || [], alertas: prop.alertas || [], opciones: prop.opciones || null, faltan: prop.faltan || [], expira_en_minutos: guardada.expira_en_minutos });

/* ── foto a Dalia: boleta y/o remisión -> propuesta de viaje. No crea nada hasta que la persona confirma. ── */
const fotoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 2 } });
/** Propuesta de viaje desde fotos ya guardadas (boleta y/o remisión). Puro armado; no crea nada. */
async function propuestaViaje(req, files, boleta, remision) {
  const t = { t: req.tenant };
  const cat = { trucks: await sel('SELECT id, unidad, placas, empresa, chofer_id, active FROM nh_trucks WHERE tenant_id=:t', t), obras: await sel('SELECT id, nombre, clave, active FROM nh_obras WHERE tenant_id=:t', t),
    drivers: await sel('SELECT id, nombre, active FROM nh_drivers WHERE tenant_id=:t', t), tarifas: await sel('SELECT id, nombre, material, planta_id, obra_id, unidad, precio, active FROM nh_tarifas WHERE tenant_id=:t AND active', t) };
  const sug = boleta ? await sugerencias(req, boleta) : null;
  const sugRem = remision ? D.sugerirRemision(remision, cat) : null;
  const prop = ORD.viajeDesdeLectura({ boleta, remision, sug, sugRem, cat, hoy: hoyMx(), files });
  if (prop.pasos[0].body.vale_no) {
    const dup = await one('SELECT id FROM nh_viajes WHERE tenant_id=:t AND vale_no=:n', { t: req.tenant, n: prop.pasos[0].body.vale_no });
    if (dup) prop.alertas.unshift(`El vale ${prop.pasos[0].body.vale_no} ya está registrado (viaje ${dup.id}): sería el mismo viaje cobrado dos veces. No lo confirmes.`);
  }
  return prop;
}
api.post('/dalia/foto', fotoUpload.fields([{ name: 'boleta', maxCount: 1 }, { name: 'remision', maxCount: 1 }]), async (req, res) => {
  const fb = req.files && req.files.boleta && req.files.boleta[0], fr = req.files && req.files.remision && req.files.remision[0];
  if (!fb && !fr) return res.status(400).json({ error: 'falta_foto' });
  const files = {}; let boleta = null, remision = null;
  if (fb) { const f = await storeFile(req, 'ticket', fb); if (f.error) return res.status(f.status).json({ error: f.error }); files.boleta = f.id; boleta = cleanOcr(f.mime === 'image/jpeg' ? await llm.leerTicket(f.buffer) : null); }
  if (fr) { const f = await storeFile(req, 'remision', fr); if (f.error) return res.status(f.status).json({ error: f.error }); files.remision = f.id; remision = D.cleanRemision(f.mime === 'image/jpeg' ? await llm.leerRemision(f.buffer) : null); }
  if (!boleta && !remision) return res.json({ leido: false, mensaje: llm.aiEnabled() ? 'No pude leer la foto. Tómala de frente y con buena luz, o captura el viaje en Viajes.' : 'La lectura de fotos no está activa. Captura el viaje en Viajes; la foto ya quedó guardada.', files });
  const prop = await propuestaViaje(req, files, boleta, remision);
  const g = await guardarPropuesta(req.tenant, req.user.id, prop);
  if (g.error) return res.status(400).json(g);
  audit(req, 'dalia_foto', `${fb ? 'boleta' : ''}${fb && fr ? '+' : ''}${fr ? 'remision' : ''}`);
  res.json({ leido: true, propuesta: tarjeta(prop, g) });
});

/* ── un archivo en la conversación con Dalia: ella decide qué es por su contenido, nunca por el nombre ──
   foto -> viaje (boleta o remisión) · PDF/XML del CFDI -> factura de diésel · Excel con NUM FACT/PROVEEDOR -> PPS ·
   Excel con Fecha/Boleta/Toneladas -> cruce con la planta (solo lectura, se contesta en el momento).
   Lo que escribe se vuelve tarjeta; nada se guarda en la operación sin el Confirmar de la persona. */
const archivoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 1, fields: 4, fieldSize: 200 * 1024 } });
async function guardarArchivoCrudo(req, kind, file, mime) {
  const [r] = await exec('INSERT INTO nh_files (tenant_id,kind,filename,mime,size,data,uploaded_by) VALUES (:t,:k,:f,:m,:s,:d,:u) RETURNING id',
    { t: req.tenant, k: kind, f: str(file.originalname, 200) || null, m: mime, s: file.buffer.length, d: file.buffer, u: req.user.id });
  return r[0].id;
}
const pesoTxt = (n) => M.pesos(n);
api.post('/dalia/archivo', archivoUpload.single('archivo'), async (req, res) => {
  const f = req.file, msg = str(req.body && req.body.mensaje, 300);
  const responde = (reply, extra) => res.json({ reply, source: 'rules', composed_by: 'archivo', actions: [], ...(extra || {}) });
  if (!f) return res.status(400).json({ error: 'falta_archivo', reply: 'No me llegó el archivo.' });
  const type = sniff(f.buffer), isText = !type && !f.buffer.slice(0, 4096).includes(0);
  const conTarjeta = async (prop, texto) => {
    const g = await guardarPropuesta(req.tenant, req.user.id, prop);
    if (g.error) return responde('No pude preparar la tarjeta para ese archivo.');
    audit(req, 'dalia_archivo', `${prop.tipo} ${str(f.originalname, 80)}`);
    return res.json({ reply: texto, source: 'rules', composed_by: 'archivo', actions: [{ name: 'neohaul_propuesta', input: tarjeta(prop, g) }] });
  };
  // Fotos: boleta o remisión. Si el mensaje dice remisión se lee como remisión; si no, como boleta, y si la boleta sale vacía, como remisión.
  if (type && type.startsWith('image/')) {
    const sf = await storeFile(req, /remisi/i.test(msg) ? 'remision' : 'ticket', f);
    if (sf.error) return res.status(sf.status).json({ error: sf.error, reply: sf.error === 'heic' ? 'La foto está en formato HEIC. En el iPhone: Ajustes > Cámara > Formatos > Más compatible.' : 'No pude abrir esa imagen.' });
    if (!llm.aiEnabled()) return responde('La lectura de fotos no está activa ahora. La foto quedó guardada; captura el viaje en Viajes.');
    let boleta = null, remision = null, files = {};
    if (/remisi/i.test(msg)) { remision = D.cleanRemision(await llm.leerRemision(sf.buffer)); files.remision = sf.id; }
    else {
      boleta = cleanOcr(await llm.leerTicket(sf.buffer));
      if (!boleta || (boleta.toneladas == null && !boleta.vale_no && !boleta.ticket_no)) { const r2 = D.cleanRemision(await llm.leerRemision(sf.buffer)); if (r2 && (r2.folio || r2.unidad || r2.placas)) { remision = r2; boleta = null; files.remision = sf.id; } }
      if (boleta) files.boleta = sf.id;
    }
    if (!boleta && !remision) return responde('No pude leer la foto. Tómala de frente y con buena luz, o captura el viaje en Viajes.');
    const prop = await propuestaViaje(req, files, boleta, remision);
    return conTarjeta(prop, `Leí la ${boleta ? 'boleta' : 'remisión'}. Te preparé el viaje: revisa la tarjeta${prop.alertas.length ? ' (tiene avisos)' : ''} y toca Confirmar si está bien.`);
  }
  // Factura de la gasolinera (CFDI en PDF o XML).
  const esXml = isText && /<\s*(\w+:)?Comprobante\b/.test(f.buffer.slice(0, 20000).toString('utf8'));
  if (type === 'application/pdf' || esXml) {
    let doc;
    if (esXml) { if (/<!DOCTYPE|<!ENTITY/i.test(f.buffer.toString('utf8'))) return responde('Ese XML no es un CFDI válido.'); doc = D.dieselFromXml(f.buffer.toString('utf8')); }
    else { const p = await parsePdf(f.buffer); if (p.error || typeof p.text !== 'string') return responde('No pude leer ese PDF. Si es la factura de la gasolinera, súbela en Gastos y diésel.'); doc = D.dieselFromPdfText(p.text); }
    if (doc.error || !doc.cargas || !doc.cargas.length) return responde('Ese PDF no parece una factura de combustible con cargas. Por ahora en la conversación leo boletas, remisiones, facturas de diésel, la PPS y el Excel de la planta.');
    if (!canAdmin(req) && req.user.role !== 'capturista') return responde('Tu cuenta no puede importar facturas.');
    const fid = await guardarArchivoCrudo(req, 'factura', f, esXml ? 'application/xml' : 'application/pdf');
    const litros = Number(doc.litros) || doc.cargas.reduce((x, c) => x + (Number(c.litros) || 0), 0);
    const al = [];
    if (!doc.cuadra) al.push('Las cargas no suman el total de la factura: el sistema no la va a importar.');
    if (doc.repetidas && doc.repetidas.length) al.push('La factura trae folios de despacho repetidos: el sistema no la va a importar.');
    return conTarjeta({ tipo: 'diesel', titulo: `Importar la factura de diésel ${doc.folio || ''} de ${doc.proveedor || 'la gasolinera'}`.trim(),
      lineas: [`Fecha: ${doc.fecha || 'sin fecha'}`, `${doc.cargas.length} cargas, ${Math.round(litros * 1000) / 1000} litros`, `Total: ${pesoTxt(doc.total)}`, 'Después asigna cada carga a su camión en Gastos y diésel'],
      alertas: al, pasos: [{ method: 'POST', path: '/diesel/importar', archivo: { file_id: fid }, body: {} }], enlace: 'gastos' },
      `Es la factura de diésel ${doc.folio || ''}: ${doc.cargas.length} cargas por ${pesoTxt(doc.total)}. Revisa la tarjeta y toca Confirmar para importarla.`);
  }
  // Excel o CSV: la PPS o el Excel de viajes de la planta.
  if (type === 'application/zip' || isText) {
    const parsed = await parseSheet(f.buffer);
    if (parsed.error) return responde('No pude leer ese archivo de Excel.');
    const pps = D.parsePps(parsed.rows);
    if (!pps.error && pps.filas && pps.filas.length) {
      const fid = await guardarArchivoCrudo(req, 'otro', f, type === 'application/zip' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
      const saldo = pps.resumen && pps.resumen.saldo != null ? Number(pps.resumen.saldo) : M.sum(pps.filas.map((x) => x.saldo || 0));
      return conTarjeta({ tipo: 'pps', titulo: 'Importar la PPS (propuesta de pagos)', lineas: [`${pps.filas.length} ${pps.filas.length === 1 ? 'factura' : 'facturas'}`, `Saldo que se debe: ${pesoTxt(saldo)}`, pps.control ? `Cuadra con sus totales: ${pps.control.cuadra ? 'sí' : 'NO'}` : null,
        'Las facturas que ya existen se actualizan; las que ya no vienen se reportan, nunca se marcan pagadas solas'].filter(Boolean),
        alertas: pps.control && !pps.control.cuadra ? ['Lo que leí no suma lo que dice el renglón de totales del archivo. Revisa la PPS antes de confirmar.'] : [],
        pasos: [{ method: 'POST', path: '/gastos/importar-pps', archivo: { file_id: fid }, body: {} }], enlace: 'gastos' },
        `Es la PPS: ${pps.filas.length} ${pps.filas.length === 1 ? 'factura' : 'facturas'} por ${pesoTxt(saldo)}. Revisa la tarjeta y toca Confirmar para importarla.`);
    }
    const pl = D.filasPlanta(parsed.rows);
    if (!pl.error && pl.filas.length) {
      const fechas = pl.filas.map((x) => x.fecha).sort(), desde = fechas[0], hasta = fechas[fechas.length - 1];
      if (M.sumarDias(desde, 62) < hasta) return responde('Ese Excel abarca más de dos meses; mándamelo por semanas o por mes.');
      const viajes = await sel(`${VIAJE_SQL} WHERE v.tenant_id=:t AND v.fecha BETWEEN :d AND :h ORDER BY v.fecha, v.id`, { t: req.tenant, d: desde, h: hasta });
      const c = D.cruzarViajes(pl.filas, viajes);
      audit(req, 'cruce_planta', `vía Dalia ${desde} a ${hasta}: ${c.coinciden.length} iguales, ${c.diferencias.length} con diferencia, ${c.solo_planta.length} solo planta, ${c.solo_neohaul.length} solo NeoHaul`);
      const ej = (xs) => xs.slice(0, 4).map((x) => x.boleta || x.ticket_no || (x.planta && x.planta.boleta) || (x.neohaul && x.neohaul.ticket_no)).filter(Boolean).join(', ');
      return responde(`Crucé el Excel de la planta del ${desde.split('-').reverse().join('/')} al ${hasta.split('-').reverse().join('/')} (${pl.filas.length} renglones) contra los viajes de NeoHaul: ${c.coinciden.length} coinciden, ${c.diferencias.length} con diferencia${c.diferencias.length ? ' (' + ej(c.diferencias) + ')' : ''}, ${c.solo_planta.length} solo en la planta${c.solo_planta.length ? ' (' + ej(c.solo_planta) + ')' : ''} y ${c.solo_neohaul.length} solo en NeoHaul. No cambié nada; el detalle está en Viajes, botón Cruzar con el Excel de planta.`,
        { cruce: { desde, hasta, coinciden: c.coinciden.length, diferencias: c.diferencias.length, solo_planta: c.solo_planta.length, solo_neohaul: c.solo_neohaul.length } });
    }
    return responde('No reconocí ese Excel. En la conversación leo la PPS (columnas NUM FACT y PROVEEDOR) y el Excel de viajes de la planta (Fecha, Boleta y Toneladas).');
  }
  return responde('No reconozco ese tipo de archivo. Mándame una foto (boleta o remisión), el PDF o XML de la factura de diésel, la PPS o el Excel de la planta.');
});

api.get('/dalia/resumen', async (req, res) => res.json(await resumenDelDia(req.tenant, req.user.role)));

const daliaDeps = () => ({ hoyMx, sel, M, A, tableroDe, saludDe, nominaCfg: nominaCfgDe, diasCredito: DIAS_CREDITO, lectorConModelo: () => llm.aiEnabled(), iniSem, decisionDe, antiguedadDe, resultadoObrasDe,
  diaClave, resumenDelDia, guardarPropuesta, guardarReporte, PLANTILLAS, ALERTA_TXT: D.ALERTA_TXT });
api.post('/dalia/chat', async (req, res) => {
  const k = 'dalia|' + req.user.id;
  if (tooMany(k, 40)) return res.status(429).json({ reply: 'Me hiciste muchas preguntas seguidas. Espera unos minutos y seguimos.', error: 'too_many' });
  noteAttempt(k);
  const t = await one('SELECT name FROM nh_tenants WHERE id=:t', { t: req.tenant });
  const r = await dalia.responder((req.body || {}).messages, { tenant: req.tenant, empresa: t && t.name, usuario: req.user.name || null, userId: req.user.id, rol: req.user.role, D: daliaDeps() });
  audit(req, 'dalia', (r.composed_by || '') + (r.herramientas && r.herramientas.length ? ': ' + r.herramientas.join(',') : ''));
  const actions = (r.propuestas || []).map((p) => ({ name: 'neohaul_propuesta', input: p })).concat((r.reportes || []).map((x) => ({ name: 'neohaul_reporte', input: x })));
  res.json({ reply: r.reply, source: r.source, composed_by: r.composed_by, actions });
});

/* ── usuarios y actividad ────────────────────────────────────────────── */
api.get('/usuarios', usersOnly, async (req, res) => {
  res.json(await sel('SELECT id,email,name,phone,role,must_change,active,last_login,created_at FROM nh_users WHERE tenant_id=:t ORDER BY role,name', { t: req.tenant }));
});
api.post('/usuarios', usersOnly, async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'rol_invalido' });
  // El director puede dar acceso de super administrador (a quien él decida); crear otro director sigue siendo solo del dueño o un super administrador.
  if (b.role === 'director' && !isSuper(req)) return res.status(403).json({ error: 'solo_dueno' });
  if (email === OWNER_EMAIL) return res.status(409).json({ error: 'reservado' });
  const pw = tempPassword();
  const [r] = await exec(`INSERT INTO nh_users (tenant_id,email,name,phone,role,password_hash,must_change) VALUES (:t,:e,:n,:p,:r,:h,TRUE)
    ON CONFLICT DO NOTHING RETURNING id,email,name,role`, { t: req.tenant, e: email, n: strOrNull(b.name, 160), p: strOrNull(b.phone, 40), r: b.role, h: await bcrypt.hash(pw, 12) });
  if (!r.length) return res.status(409).json({ error: 'ya_existe' });
  audit(req, 'usuario_created', email);
  res.status(201).json({ ...r[0], password_temporal: pw });
});
api.patch('/usuarios/:id', usersOnly, async (req, res) => {
  const id = intId(req.params.id), u = id && (await own('nh_users', id, req.tenant));
  if (!u || u.role === 'owner' || u.id === req.user.id) return res.status(404).json({ error: 'not_found' });
  if (u.role === 'director' && !isSuper(req)) return res.status(404).json({ error: 'not_found' }); // un director no toma la cuenta de otro director
  const b = req.body || {};
  if (b.reset) {
    const pw = tempPassword();
    await exec('UPDATE nh_users SET password_hash=:h, must_change=TRUE WHERE id=:id AND tenant_id=:t', { h: await bcrypt.hash(pw, 12), id, t: req.tenant });
    audit(req, 'usuario_reset', u.email);
    return res.json({ ok: true, password_temporal: pw });
  }
  const role = ROLES.includes(b.role) && (b.role !== 'director' || isSuper(req)) ? b.role : u.role;
  const active = b.active === undefined ? u.active : !!b.active;
  await exec('UPDATE nh_users SET role=:r, active=:a WHERE id=:id AND tenant_id=:t', { r: role, a: active, id, t: req.tenant });
  audit(req, 'usuario_updated', u.email);
  res.json({ ok: true });
});
api.get('/actividad', usersOnly, async (req, res) => {
  res.json(await sel('SELECT action,detail,user_email,created_at FROM nh_activity WHERE tenant_id=:t ORDER BY id DESC LIMIT 200', { t: req.tenant }));
});

router.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'archivo_muy_grande' });
  if (err && (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT')) return res.status(400).json({ error: 'campo_de_archivo_invalido' });
  console.error('[neohaul]', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal' });
});

module.exports = router;
module.exports.ready = ready;
module.exports._verifyOwner = null; // la SIT inyecta aquí la verificación del dueño
module.exports._db = db;
module.exports._daliaDeps = daliaDeps;
module.exports._stripe = null; // la SIT inyecta aquí un Stripe falso
module.exports._primeroDelMes = primeroDelMesSiguiente;
