'use strict';
/**
 * Forzza — control de capital para una empresa que vende materiales a crédito
 * (Rafael Marroquín, Monterrey). Montado en /forzza/app (la presentación sigue
 * en /forzza/). Responde: ¿cuánto efectivo hay hoy, cuánto me deben, cuánto
 * debo, y en qué fecha me quedo corto?
 *
 * REGLAS QUE NO SE NEGOCIAN (la SIT las ataca):
 *  - Toda cifra la calcula engine.js en centavos. Ningún saldo se guarda: el de
 *    un documento es total − abonos y el de una cuenta, saldo de corte + movimientos.
 *  - El tenant sale de la sesión, nunca del cuerpo. Un id de otro tenant = 404.
 *  - Un abono o pago no puede ser mayor que lo pendiente.
 *  - Un pago a proveedor solo se registra si está APROBADO por quien aprueba
 *    (o lo registra esa persona). Programar no es aprobar.
 *  - Importar es todo o nada, cada renglón recibe un resultado y nada se duplica:
 *    un movimiento del banco que ya está (mismo archivo otra vez) se salta, y uno
 *    que coincide con un cobro/pago capturado en la app lo CONCILIA en vez de duplicarlo.
 *  - La reserva mínima vacía no se inventa. No hay transporte de mensajes: los
 *    recordatorios de cobranza son enlaces wa.me que cada quien envía desde su teléfono.
 *
 * ROLES: owner (Digit2AI, contraseña del CRM) · director (Rafael) ·
 * capturista · contador (solo lectura).
 */
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { QueryTypes } = require('sequelize');
const db = require('./db');
const schema = require('./schema');
const E = require('./engine');
const S = require('./sicar');
const SI = require('./sicar-import');
const SR = require('./sicar-respaldo-aplicar');
const H = require('./hallazgos');
const MK = require('./marcador');

const router = express.Router();
const BASE = '/forzza/app';
const OWNER_EMAIL = String(process.env.FORZZA_OWNER_EMAIL || 'mstagg@digit2ai.com').toLowerCase();
const SECRET = process.env.FORZZA_JWT_SECRET || process.env.JWT_SECRET || '';
const COOKIE = 'fz_token';
const AUD = 'forzza';
const ROLES = ['director', 'capturista', 'contador'];
const CATEGORIAS = ['sin_categoria', 'cliente', 'proveedor', 'nomina', 'imss', 'impuestos', 'renta', 'combustible', 'vehiculo', 'financiamiento',
  'retiro_socios', 'aportacion_socios', 'prestamo', 'factoraje', 'comision_bancaria', 'traspaso', 'servicios', 'otro'];
const CATEG_FIJO = ['nomina', 'imss', 'renta', 'financiamiento', 'vehiculo', 'servicios', 'impuestos', 'otro'];

let TENANT_SEED = null;
// Si el arranque no alcanza la base (p. ej. durante un despliegue), NO se queda atorado: la siguiente
// petición vuelve a intentar (como mucho cada 5 s). Antes, un solo fallo dejaba la app en 503 hasta el siguiente reinicio.
let readyP = null, readyFalloEn = 0;
function iniciar() {
  readyP = schema.init(db).then((id) => { TENANT_SEED = id; }).catch((e) => { console.error('[forzza] schema init failed:', e.message); readyFalloEn = Date.now(); throw e; });
  readyP.catch(() => {});
  return readyP;
}
iniciar();
function asegurar() { return readyFalloEn && Date.now() - readyFalloEn > 5000 ? (readyFalloEn = 0, iniciar()) : readyP; }
const ready = { then: (a, b) => asegurar().then(a, b), catch: (b) => asegurar().catch(b) };

/* ── helpers ─────────────────────────────────────────────────────────── */
const sel = (sql, replacements = {}, t) => db.query(sql, { replacements, type: QueryTypes.SELECT, transaction: t });
const one = async (sql, r, t) => (await sel(sql, r, t))[0] || null;
const exec = (sql, replacements = {}, t) => db.query(sql, { replacements, transaction: t });
const str = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);
const strOrNull = (v, max) => str(v, max) || null;
const date = (v) => { const s = str(v, 10); return E.valid(s) ? s : null; };
const intId = (v) => (/^\d{1,9}$/.test(String(v == null ? '' : v)) ? Number(v) : null);
const num = (v) => {
  if (v === '' || v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).trim(), neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[$\s]/g, '').replace(/,/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s); return neg ? -n : n;
};
const moneyIn = (v) => { const n = num(v); return n == null || n <= 0 || n > 1e10 ? null : Math.round(n * 100) / 100; };
const dias = (v) => { const n = num(v); return n == null || n < 0 || n > 365 ? null : Math.round(n); };
const hoyMx = () => new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10); // Monterrey, UTC-6
const pesos = (c) => (c < 0 ? '-$' : '$') + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function audit(req, action, detail) {
  exec('INSERT INTO fz_activity (tenant_id,user_id,user_email,action,detail) VALUES (:t,:u,:e,:a,:d)',
    { t: req.tenant, u: req.user ? req.user.id : null, e: req.user ? req.user.email : null, a: action, d: str(detail, 500) || null })
    .catch((e) => console.error('[forzza] audit:', e.message));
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
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=${BASE}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}
const fp = (hash) => crypto.createHmac('sha256', SECRET).update(String(hash || 'crm')).digest('hex').slice(0, 16);
const attempts = new Map();
function tooMany(key, max = 10) {
  const now = Date.now(); const a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (a.length) attempts.set(key, a); else attempts.delete(key);
  return a.length >= max;
}
function noteAttempt(key) {
  if (attempts.size > 5000) attempts.clear();
  const a = attempts.get(key) || []; a.push(Date.now()); attempts.set(key, a);
}
/** Teléfono para wa.me: 10 dígitos = México (+52); otro país con +lada. Igual que NeoHaul. */
function waNumero(tel) {
  const raw = String(tel || '').trim();
  let d = raw.replace(/\D/g, '');
  if (!d) return null;
  if (raw.startsWith('+') || raw.startsWith('00')) { d = d.replace(/^00/, ''); if (d.length === 13 && d.startsWith('521')) d = '52' + d.slice(3); return d.length >= 11 && d.length <= 15 ? d : null; }
  if (d.length === 10) return '52' + d;
  if (d.length === 12 && d.startsWith('52')) return d;
  if (d.length === 13 && d.startsWith('521')) return '52' + d.slice(3);
  if (d.length === 11 && d.startsWith('1')) return d;
  return null;
}

/* ── shell ───────────────────────────────────────────────────────────── */
router.use((req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
router.get('/health', async (req, res) => {
  let dbOk = false; try { await ready; await sel('SELECT 1 AS ok'); dbOk = true; } catch (_) {}
  res.json({ service: 'forzza', ok: dbOk && !!SECRET, database: dbOk, signing_secret: !!SECRET });
});
router.use(express.static(path.join(__dirname, '..', 'public'), { index: false, redirect: false }));
/* ── pago de las facturas de Digit2AI con Stripe (igual que NeoHaul) ──
 * Una Checkout Session por clic con la marca de Digit2AI. Los montos viven aquí, nunca en la petición.
 * La mensualidad cobra el día que se paga y se repite cada mes en esa fecha. Sin IVA (Digit2AI LLC, EE. UU.). */
const PAGOS = Object.freeze({
  onboarding: { mode: 'payment', cents: 70000, name: 'Digit2AI · Forzza Capital - Onboarding y consolidación de datos (pago único)', factura: 'D2-FZ-2026-001' },
  mensualidad: { mode: 'subscription', cents: 39700, name: 'Digit2AI · Forzza Capital - Plataforma SaaS (mensual)', factura: 'D2-FZ-2026-002' }
});
const STRIPE_BRAND = {
  display_name: 'Digit2AI',
  logo: { type: 'url', url: 'https://aiagent.ringlypro.com/stripe/digit2ai-wordmark-white.png' },
  icon: { type: 'url', url: 'https://aiagent.ringlypro.com/stripe/digit2ai-icon.png' },
  background_color: '#0B1630', button_color: '#0057F0', border_style: 'rounded', font_family: 'inter'
};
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
    const back = PUBLIC_URL + '/pago';
    const meta = { cliente: 'Materiales Forzza', factura: item.factura, item: req.params.item };
    const session = await stripe.checkout.sessions.create({
      mode: item.mode,
      // Solo tarjeta: Link agregaba una verificación más y el pago de Forzza se quedaba sin terminar (2026-12-14).
      payment_method_types: ['card'],
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: item.cents, product_data: { name: item.name, images: ['https://aiagent.ringlypro.com/stripe/digit2ai-round.png'] }, ...(item.mode === 'subscription' ? { recurring: { interval: 'month' } } : {}) } }],
      metadata: meta,
      ...(item.mode === 'subscription'
        ? { subscription_data: { metadata: meta, description: 'Plataforma Forzza Capital — cargo mensual' } }
        : { payment_intent_data: { metadata: meta, statement_descriptor_suffix: 'DIGIT2AI' }, invoice_creation: { enabled: true } }),
      branding_settings: STRIPE_BRAND,
      locale: 'es',
      success_url: back + '?estado=ok&f=' + item.factura,
      cancel_url: back + '?estado=cancelado'
    }, { apiVersion: '2025-09-30.clover' });
    res.redirect(303, session.url);
  } catch (e) {
    console.error('[forzza] pagar:', e.message);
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
    '<a href="' + BASE + '/" style="display:inline-block;margin-top:14px;padding:12px 20px;border-radius:10px;background:#0057F0;color:#fff;text-decoration:none;font-weight:700">Ir a Forzza Capital</a></div></body></html>');
});
router.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, '..', 'public', 'app.html')); });

/* ── api ─────────────────────────────────────────────────────────────── */
const api = express.Router();
// Express 4 no atrapa errores de handlers async: un rechazo sin atrapar tumbaría todo el CRM.
const safe = (fn) => (typeof fn === 'function' && fn.length <= 3 ? (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next) : fn);
for (const m of ['get', 'post', 'patch', 'put', 'delete', 'use']) {
  const orig = api[m].bind(api);
  api[m] = (...args) => orig(...args.map(safe));
}
router.use('/api/v1', api);
// El parser global de src/app.js corre antes que este; el tope real es este chequeo.
api.use((req, res, next) => (/json/.test(req.get('content-type') || '') && Number(req.get('content-length') || 0) > 300 * 1024 ? res.status(413).json({ error: 'archivo_muy_grande' }) : next()));
api.use(express.json({ limit: '300kb' }));
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
api.use(async (req, res, next) => {
  if (!SECRET) return res.status(503).json({ error: 'not_configured' });
  try { await ready; } catch (_) { return res.status(503).json({ error: 'database_unavailable' }); }
  if (!['GET', 'HEAD'].includes(req.method) && req.get('X-Forzza') !== '1') return res.status(403).json({ error: 'missing_header' });
  next();
});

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
  let user = await one('SELECT * FROM fz_users WHERE LOWER(email)=:e', { e: email });
  let ok = false;
  if (user && user.password_hash) ok = await bcrypt.compare(password, user.password_hash);
  else if (email === OWNER_EMAIL && (!user || user.role === 'owner')) {
    ok = await verifyOwnerAgainstCrm(email, password);
    if (ok && !user) {
      const tid = TENANT_SEED || ((await one('SELECT id FROM fz_tenants ORDER BY id LIMIT 1')) || {}).id;
      if (!tid) return res.status(503).json({ error: 'sin_empresa' });
      await exec("INSERT INTO fz_users (tenant_id,email,name,role,must_change) VALUES (:t,:e,'Digit2AI','owner',FALSE) ON CONFLICT DO NOTHING", { t: tid, e: email });
      user = await one('SELECT * FROM fz_users WHERE LOWER(email)=:e', { e: email });
    }
  } else await bcrypt.compare(password, '$2a$12$abcdefghijklmnopqrstuuJcB6W6fK3k0n1i3m3e0YcJ9mL0pQkS.');
  if (!ok || !user || !user.active) { noteAttempt(key); noteAttempt('email|' + email); return res.status(401).json({ error: 'invalid_credentials' }); }
  await exec('UPDATE fz_users SET last_login=NOW() WHERE id=:id', { id: user.id });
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
  const u = await one('SELECT id,tenant_id,email,name,phone,role,must_change,active,password_hash,areas FROM fz_users WHERE id=:id', { id: p.uid });
  if (!u || !u.active) return res.status(401).json({ error: 'not_signed_in' });
  const hashForFp = u.role === 'owner' ? await ownerCrmHash(u.email) : u.password_hash;
  if (!hashForFp || fp(hashForFp) !== p.fp) return res.status(401).json({ error: 'not_signed_in' });
  delete u.password_hash;
  req.user = u; req.tenant = u.tenant_id;
  next();
});
api.get('/auth/me', async (req, res) => {
  const t = await one('SELECT id,name FROM fz_tenants WHERE id=:t', { t: req.tenant });
  const cfg = await config(req.tenant);
  res.json({ user: req.user, tenant: t, puede_aprobar: puedeAprobar(req, cfg), categorias: CATEGORIAS, categorias_fijo: CATEG_FIJO });
});
api.post('/auth/password', async (req, res) => {
  const cur = String((req.body && req.body.current) || ''), nw = String((req.body && req.body.new) || '');
  if (req.user.role === 'owner') return res.status(400).json({ error: 'owner_uses_crm_password' });
  if (nw.length < 10) return res.status(400).json({ error: 'password_too_short' });
  const row = await one('SELECT password_hash FROM fz_users WHERE id=:id', { id: req.user.id });
  if (!row || !(await bcrypt.compare(cur, row.password_hash))) return res.status(401).json({ error: 'wrong_current_password' });
  const hash = await bcrypt.hash(nw, 12);
  await exec('UPDATE fz_users SET password_hash=:h, must_change=FALSE WHERE id=:id', { h: hash, id: req.user.id });
  setCookie(res, jwt.sign({ uid: req.user.id, fp: fp(hash) }, SECRET, { audience: AUD, expiresIn: '12h' }), 12 * 3600);
  audit(req, 'password_changed', null);
  res.json({ ok: true });
});
api.use((req, res, next) => (req.user.must_change ? res.status(403).json({ error: 'must_change_password' }) : next()));

const canEdit = (req) => ['owner', 'director', 'capturista'].includes(req.user.role);
const canAdmin = (req) => ['owner', 'director'].includes(req.user.role);
// Simular no guarda nada: el contador (solo lectura) también puede.
const SOLO_CALCULO = ['/simulador', '/simular-venta', '/dalia/chat'];
api.use((req, res, next) => (['GET', 'HEAD'].includes(req.method) || canEdit(req) || (req.method === 'POST' && SOLO_CALCULO.includes(req.path)) ? next() : res.status(403).json({ error: 'read_only' })));
const adminOnly = (req, res, next) => (canAdmin(req) ? next() : res.status(404).json({ error: 'not_found' }));
const own = (table, id, t, tx) => one(`SELECT * FROM ${table} WHERE id=:id AND tenant_id=:t`, { id, t }, tx);

async function config(tenant) {
  return (await one('SELECT * FROM fz_config WHERE tenant_id=:t', { t: tenant })) || { reserva_minima: null, aprobador_user_id: null, dias_credito_clientes: 30, dias_credito_proveedores: 30, horizonte_dias: 60 };
}
/** Quién aprueba pagos: el dueño de la plataforma siempre; si hay aprobador elegido, solo esa persona; si no, el director. */
function puedeAprobar(req, cfg) {
  if (req.user.role === 'owner') return true;
  if (cfg.aprobador_user_id) return req.user.id === cfg.aprobador_user_id;
  return req.user.role === 'director';
}

/* ── catálogos ───────────────────────────────────────────────────────── */
const BAD = Symbol('invalido');
const tel = (v) => { if (v === '' || v == null) return null; const w = waNumero(v); return w ? '+' + w : BAD; };
const CAT = {
  clientes: { table: 'fz_clientes', order: 'nombre',
    fields: { nombre: (v) => str(v, 200) || undefined, rfc: (v) => strOrNull(v, 20), telefono: tel, dias_credito: (v) => (v === '' || v == null ? null : dias(v) ?? undefined),
      limite_credito: (v) => (v === '' || v == null ? null : moneyIn(v) ?? undefined), notas: (v) => strOrNull(v, 500), active: (v) => !!v,
      forma_pago: (v) => (v === '' || v == null ? null : ['efectivo', 'tarjeta', 'debito', 'fiscal'].includes(v) ? v : undefined),
      complicada: (v) => (v === '' || v == null ? null : ['si', 'no'].includes(v) ? v : undefined) },
    required: ['nombre'] },
  proveedores: { table: 'fz_proveedores', order: 'nombre',
    fields: { nombre: (v) => str(v, 200) || undefined, rfc: (v) => strOrNull(v, 20), telefono: tel, dias_credito: (v) => (v === '' || v == null ? null : dias(v) ?? undefined),
      notas: (v) => strOrNull(v, 500), active: (v) => !!v,
      limite_credito: (v) => (v === '' || v == null ? null : moneyIn(v) ?? undefined),
      clase_pago: (v) => (v === '' || v == null ? null : ['fiscal', 'efectivo'].includes(v) ? v : undefined) },
    required: ['nombre'] },
  cuentas: { table: 'fz_cuentas', order: 'incluir DESC, nombre', admin: true,
    fields: { nombre: (v) => str(v, 120) || undefined, banco: (v) => strOrNull(v, 60), terminacion: (v) => (v === '' || v == null ? null : /^\d{4}$/.test(String(v).trim()) ? String(v).trim() : BAD),
      tipo: (v) => (['cheques', 'tarjeta', 'efectivo', 'inversion'].includes(v) ? v : undefined), uso: (v) => (['cobranza', 'operacion', 'personal', 'otro'].includes(v) ? v : undefined),
      incluir: (v) => !!v, notas: (v) => strOrNull(v, 500), active: (v) => !!v,
      bolsa: (v) => (v === '' || v == null ? null : ['fiscal', 'no_fiscal', 'efectivo'].includes(v) ? v : undefined) },
    required: ['nombre'] }
};
function pick(spec, body, partial) {
  const out = {};
  for (const [k, fn] of Object.entries(spec.fields)) {
    if (!body || !(k in body)) continue;
    const v = fn(body[k]);
    if (v === BAD) return { error: k === 'terminacion' ? 'terminacion_invalida' : 'telefono_invalido' };
    if (v !== undefined) out[k] = v;
  }
  if (!partial) for (const k of spec.required) if (out[k] == null) return { error: 'missing_' + k };
  return { row: out };
}
for (const [name, spec] of Object.entries(CAT)) {
  api.get('/' + name, async (req, res) => {
    const rows = await sel(`SELECT * FROM ${spec.table} WHERE tenant_id=:t ORDER BY ${spec.order}`, { t: req.tenant });
    if (name === 'clientes' || name === 'proveedores') {
      // Saldo y vencido según la última foto de SICAR (por nombre), para verlos en el catálogo.
      const f = await fotoSicar(req.tenant, name === 'clientes' ? 'cxc' : 'cxp');
      const mapa = async (id) => new Map(id ? (await sel('SELECT LOWER(parte) AS n, saldo FROM fz_sicar_saldos WHERE tenant_id=:t AND import_id=:i', { t: req.tenant, i: id })).map((x) => [x.n, E.toC(x.saldo)]) : []);
      const [ms, mv] = f ? await Promise.all([mapa(f.import_id), mapa(f.vencidos_import_id)]) : [new Map(), new Map()];
      for (const r of rows) { const k = String(r.nombre).toLowerCase(); r.saldo_sicar = ms.has(k) ? ms.get(k) : null; r.vencido_sicar = mv.has(k) ? mv.get(k) : (f && f.vencidos_import_id && ms.has(k) ? 0 : null); }
      if (!f) {
        // Sin foto de reportes: el saldo sale de los documentos (el respaldo de SICAR los trae todos).
        const d = name === 'clientes' ? { t: 'fz_cxc', p: 'fz_cxc_abonos', fk: 'cxc_id', c: 'cliente_id' } : { t: 'fz_cxp', p: 'fz_cxp_pagos', fk: 'cxp_id', c: 'proveedor_id' };
        const hoy = hoyMx();
        const sal = await sel(`SELECT x.${d.c} AS id, SUM(GREATEST(x.total - COALESCE(a.s,0),0)) AS saldo,
            SUM(CASE WHEN x.vencimiento < :h THEN GREATEST(x.total - COALESCE(a.s,0),0) ELSE 0 END) AS vencido
          FROM ${d.t} x LEFT JOIN (SELECT ${d.fk} AS id, SUM(monto) AS s FROM ${d.p} WHERE tenant_id=:t GROUP BY 1) a ON a.id=x.id
          WHERE x.tenant_id=:t AND x.estado NOT IN ('pagada','cancelada') GROUP BY 1`, { t: req.tenant, h: hoy });
        const m = new Map(sal.map((x) => [x.id, x]));
        for (const r of rows) { const x = m.get(r.id); r.saldo_sicar = x ? E.toC(x.saldo) : 0; r.vencido_sicar = x ? E.toC(x.vencido) : 0; }
      }
    }
    res.json(rows);
  });
  api.post('/' + name, async (req, res) => {
    if (spec.admin && !canAdmin(req)) return res.status(403).json({ error: 'solo_director' });
    const { row, error } = pick(spec, req.body, false);
    if (error) return res.status(400).json({ error });
    const cols = Object.keys(row);
    const [r] = await exec(`INSERT INTO ${spec.table} (tenant_id,${cols.join(',')}) VALUES (:tenant_id,${cols.map((c) => ':' + c).join(',')})
      ON CONFLICT DO NOTHING RETURNING *`, { ...row, tenant_id: req.tenant });
    if (!r.length) return res.status(409).json({ error: 'ya_existe' });
    audit(req, name + '_created', r[0].id);
    res.status(201).json(r[0]);
  });
  api.patch('/' + name + '/:id', async (req, res) => {
    if (spec.admin && !canAdmin(req)) return res.status(403).json({ error: 'solo_director' });
    const id = intId(req.params.id);
    const before = id && (await own(spec.table, id, req.tenant));
    if (!before) return res.status(404).json({ error: 'not_found' });
    const body = { ...(req.body || {}) };
    if ('telefono' in body && String(body.telefono || '') === String(before.telefono || '')) delete body.telefono;
    const { row, error } = pick(spec, body, true);
    if (error) return res.status(400).json({ error });
    if (!Object.keys(row).length) return res.status(400).json({ error: 'nothing_to_update' });
    try {
      const [r] = await exec(`UPDATE ${spec.table} SET ${Object.keys(row).map((c) => `${c}=:${c}`).join(',')} WHERE id=:id AND tenant_id=:tenant_id RETURNING *`, { ...row, id, tenant_id: req.tenant });
      audit(req, name + '_updated', id);
      res.json(r[0]);
    } catch (e) { if (/unique/i.test(e.message)) return res.status(409).json({ error: 'ya_existe' }); throw e; }
  });
}
/** Saldo de corte de una cuenta (lo que dice el banco hoy o en el último estado de cuenta). */
api.post('/cuentas/:id/saldo', async (req, res) => {
  const id = intId(req.params.id), c = id && (await own('fz_cuentas', id, req.tenant));
  if (!c) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  const saldo = num(b.saldo), fecha = date(b.fecha) || hoyMx();
  if (saldo == null || Math.abs(saldo) > 1e10) return res.status(400).json({ error: 'saldo_invalido' });
  if (fecha > hoyMx()) return res.status(400).json({ error: 'fecha_futura' });
  await exec('UPDATE fz_cuentas SET saldo_inicial=:s, fecha_saldo=:f WHERE id=:id AND tenant_id=:t', { s: Math.round(saldo * 100) / 100, f: fecha, id, t: req.tenant });
  audit(req, 'saldo_cuenta', `${c.nombre}: ${saldo} al ${fecha}`);
  res.json({ ok: true });
});

/* ── configuración ───────────────────────────────────────────────────── */
api.get('/config', async (req, res) => res.json(await config(req.tenant)));
api.put('/config', adminOnly, async (req, res) => {
  const b = req.body || {}, cur = await config(req.tenant);
  const reserva = b.reserva_minima === '' || b.reserva_minima == null ? null : moneyIn(b.reserva_minima);
  if (b.reserva_minima !== '' && b.reserva_minima != null && reserva == null) return res.status(400).json({ error: 'reserva_invalida' });
  let aprob = b.aprobador_user_id === '' || b.aprobador_user_id == null ? null : intId(b.aprobador_user_id);
  if (aprob) {
    const u = await own('fz_users', aprob, req.tenant);
    if (!u || !u.active || u.role === 'contador') return res.status(400).json({ error: 'aprobador_invalido' });
  }
  const dc = dias(b.dias_credito_clientes) ?? cur.dias_credito_clientes, dp = dias(b.dias_credito_proveedores) ?? cur.dias_credito_proveedores;
  const hz = [30, 60, 90, 120, 180].includes(Number(b.horizonte_dias)) ? Number(b.horizonte_dias) : cur.horizonte_dias;
  await exec(`INSERT INTO fz_config (tenant_id,reserva_minima,aprobador_user_id,dias_credito_clientes,dias_credito_proveedores,horizonte_dias,updated_at)
    VALUES (:t,:r,:a,:dc,:dp,:h,NOW()) ON CONFLICT (tenant_id) DO UPDATE SET reserva_minima=:r, aprobador_user_id=:a,
    dias_credito_clientes=:dc, dias_credito_proveedores=:dp, horizonte_dias=:h, updated_at=NOW()`, { t: req.tenant, r: reserva, a: aprob, dc, dp, h: hz });
  audit(req, 'config_updated', `reserva ${reserva} aprobador ${aprob}`);
  res.json(await config(req.tenant));
});

/* ── estado de capital (lo que alimenta al motor) ────────────────────── */
async function cargarEstado(tenant, hoy) {
  const cfg = await config(tenant);
  const cuentas = await sel('SELECT * FROM fz_cuentas WHERE tenant_id=:t AND active ORDER BY incluir DESC, nombre', { t: tenant });
  const movs = await sel(`SELECT m.cuenta_id, m.fecha::text AS fecha, m.monto FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
    WHERE m.tenant_id=:t AND m.fecha > COALESCE(c.fecha_saldo, DATE '1900-01-01')`, { t: tenant });
  let efectivo = 0;
  for (const c of cuentas) { c.saldo = E.saldoCuenta(c, movs, hoy); if (c.incluir) efectivo += c.saldo; }
  const cxc = (await sel(`SELECT x.id, x.folio, x.vencimiento::text AS vencimiento, x.compromiso_fecha::text AS compromiso_fecha, x.total, k.nombre AS cliente,
      COALESCE((SELECT SUM(a.monto) FROM fz_cxc_abonos a WHERE a.cxc_id=x.id AND a.tenant_id=x.tenant_id),0) AS abonado
    FROM fz_cxc x JOIN fz_clientes k ON k.id=x.cliente_id AND k.tenant_id=x.tenant_id WHERE x.tenant_id=:t AND x.estado='abierta'`, { t: tenant }))
    .map((x) => ({ ...x, pendiente: E.pendiente(x.total, [{ monto: x.abonado }]) }));
  const cxp = (await sel(`SELECT x.id, x.folio, x.vencimiento::text AS vencimiento, x.fecha_programada::text AS fecha_programada, x.estado, x.total, p.nombre AS proveedor,
      COALESCE((SELECT SUM(a.monto) FROM fz_cxp_pagos a WHERE a.cxp_id=x.id AND a.tenant_id=x.tenant_id),0) AS pagado
    FROM fz_cxp x JOIN fz_proveedores p ON p.id=x.proveedor_id AND p.tenant_id=x.tenant_id WHERE x.tenant_id=:t AND x.estado IN ('abierta','programada','aprobada')`, { t: tenant }))
    .map((x) => ({ ...x, pendiente: E.pendiente(x.total, [{ monto: x.pagado }]) }));
  const fijos = await sel(`SELECT id, concepto, categoria, monto, frecuencia, dia, desde::text AS desde, hasta::text AS hasta, pagado_hasta::text AS pagado_hasta, active
    FROM fz_fijos WHERE tenant_id=:t AND active`, { t: tenant });
  return { cfg, cuentas, efectivo, cxc, cxp, fijos };
}
function opcionesDe(q, cfg) {
  const h = Number(q.horizonte);
  return {
    horizonte: [30, 60, 90, 120, 180].includes(h) ? h : cfg.horizonte_dias,
    opciones: { vencido: q.vencido === 'hoy' ? 'hoy' : 'excluir', retraso: dias(q.retraso) || 0 }
  };
}
function entradaMotor(st, hoy, o) {
  return { hoy, horizonte: o.horizonte, reserva: st.cfg.reserva_minima, efectivo: st.efectivo, cxc: st.cxc, cxp: st.cxp, fijos: st.fijos, opciones: o.opciones };
}

async function tableroDe(tenant, query) {
  const req = { tenant, query: query || {} };
  const hoy = hoyMx(), st = await cargarEstado(req.tenant, hoy), o = opcionesDe(req.query, st.cfg);
  const p = E.proyectar(entradaMotor(st, hoy, o));
  const cartera = E.antiguedad(st.cxc, hoy);
  const cxpVencido = st.cxp.filter((x) => String(x.fecha_programada || x.vencimiento) < hoy).reduce((a, x) => a + x.pendiente, 0);
  const en30 = E.addDays(hoy, 30);
  const porPagar30 = st.cxp.filter((x) => String(x.fecha_programada || x.vencimiento) <= en30).reduce((a, x) => a + x.pendiente, 0);
  const porPagarTotal = st.cxp.reduce((a, x) => a + x.pendiente, 0);
  const mes = hoy.slice(0, 7) + '-01';
  const porCategoria = await sel(`SELECT m.categoria, SUM(CASE WHEN m.monto>0 THEN m.monto ELSE 0 END) AS entradas, SUM(CASE WHEN m.monto<0 THEN -m.monto ELSE 0 END) AS salidas, COUNT(*)::int AS n
    FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=:t AND c.incluir AND m.fecha>=:d AND m.fecha<=:h
    GROUP BY m.categoria ORDER BY m.categoria`, { t: req.tenant, d: mes, h: hoy });
  const proximos = p.eventos.filter((e) => e.fecha <= E.addDays(hoy, 14));
  return ({
    hoy, efectivo: st.efectivo, cuentas: st.cuentas.map((c) => ({ id: c.id, nombre: c.nombre, banco: c.banco, terminacion: c.terminacion, incluir: c.incluir, uso: c.uso, saldo: c.saldo, fecha_saldo: c.fecha_saldo })),
    reserva: p.reserva, minimo: p.minimo, final: p.final, hasta: p.hasta, horizonte: p.horizonte, primero_bajo_reserva: p.primero_bajo_reserva, primero_negativo: p.primero_negativo,
    falta_para_reserva: p.falta_para_reserva, falta_para_cero: p.falta_para_cero,
    cartera, por_pagar_30: porPagar30, por_pagar_total: porPagarTotal, cxp_vencido: cxpVencido,
    serie: p.serie.map((d) => ({ fecha: d.fecha, saldo: d.saldo })), proximos,
    alertas: E.alertas(p, cartera, cxpVencido),
    mes: { desde: mes, por_categoria: porCategoria.map((r) => ({ categoria: r.categoria, entradas: E.toC(r.entradas), salidas: E.toC(r.salidas), n: r.n })) },
    sicar_ultima: ((await one('SELECT MAX(created_at) AS u FROM fz_sicar_imports WHERE tenant_id=:t', { t: req.tenant })) || {}).u || null,
    sin_datos: !st.cxc.length && !st.cxp.length && !st.fijos.length && st.cuentas.every((c) => !c.fecha_saldo)
  });
}
api.get('/tablero', async (req, res) => res.json(await tableroDe(req.tenant, req.query)));
api.get('/proyeccion', async (req, res) => {
  const hoy = hoyMx(), st = await cargarEstado(req.tenant, hoy), o = opcionesDe(req.query, st.cfg);
  res.json(E.proyectar(entradaMotor(st, hoy, o)));
});
/** Simula una venta a crédito sobre los datos reales. No guarda nada. */
api.post('/simular-venta', async (req, res) => {
  const hoy = hoyMx(), st = await cargarEstado(req.tenant, hoy), o = opcionesDe(req.body || {}, st.cfg);
  const r = E.simularVenta(entradaMotor(st, hoy, o), req.body || {});
  if (r.error) return res.status(400).json(r);
  res.json(r);
});


/* ── Simulador con datos reales ──────────────────────────────────────── */
/**
 * Base del simulador: la proyección real + el patrón de los bancos. La cobertura histórica es
 * el tramo en que TODAS las cuentas que suman al efectivo tienen movimientos (si una empieza en
 * julio, el patrón empieza en julio): mezclar meses con una cuenta sin datos inventaría un mes flojo.
 */
async function baseSimulador(tenant, hoy) {
  const st = await cargarEstado(tenant, hoy);
  const cob = await sel(`SELECT c.id, c.nombre, c.fecha_saldo::text AS fs, MIN(m.fecha)::text AS primero, MAX(m.fecha)::text AS ultimo, COUNT(m.id)::int AS n
    FROM fz_cuentas c LEFT JOIN fz_movimientos m ON m.cuenta_id=c.id AND m.tenant_id=c.tenant_id WHERE c.tenant_id=:t AND c.incluir AND c.active GROUP BY c.id`, { t: tenant });
  const conDatos = cob.filter((c) => c.n > 0);
  let cobertura = null, datosHasta = null;
  if (conDatos.length) {
    const ini = conDatos.map((c) => (c.fs ? E.addDays(c.fs, 1) : c.primero)).sort().pop();
    const fin = conDatos.map((c) => c.ultimo).sort()[0];
    datosHasta = conDatos.map((c) => c.ultimo).sort().pop();
    if (ini <= fin) cobertura = { desde: ini, hasta: fin };
  }
  let patron = null, historia = null, tend = null;
  if (cobertura) {
    const movs = await sel(`SELECT m.fecha::text AS fecha, m.monto, m.categoria FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
      WHERE m.tenant_id=:t AND c.incluir AND c.active AND m.categoria <> 'traspaso' AND m.fecha BETWEEN :d AND :h`, { t: tenant, d: cobertura.desde, h: cobertura.hasta });
    patron = E.patronHistorico(movs, cobertura);
    if (patron) historia = E.historiaDiaria(movs, patron.meses.map((m) => m.mes));
    tend = E.tendencia(movs, cobertura.hasta, OPERATIVA_FUERA);
  }
  return { st, patron, historia, tend, cobertura, datosHasta, sinCuentasConDatos: cob.filter((c) => !c.n).length, cuentasSinDatos: cob.filter((c) => !c.n).map((c) => c.nombre) };
}
/**
 * Salud financiera para el tablero: calificación 0–100, Monte Carlo a 90 días, días de efectivo,
 * concentración de clientes (Gini), meses, mapa de calor y a dónde se va el dinero. Solo lectura.
 * Todo sale de los bancos y documentos reales; lo que es estimación lo dice.
 */
// Un reporte filtrado a "Vencidos" no es el saldo total: el total sale del último que no lo es,
// y lo vencido del último de vencidos.
async function fotoSicar(tenant, lado) {
  const req = { tenant };
  const ult = (cond) => one(`SELECT i.id, i.tipo, i.created_at, i.hasta::text AS hasta FROM fz_sicar_imports i WHERE i.tenant_id=:t AND EXISTS (SELECT 1 FROM fz_sicar_saldos s WHERE s.import_id=i.id AND s.lado=:l AND s.tenant_id=i.tenant_id AND ${cond}) ORDER BY i.id DESC LIMIT 1`, { t: req.tenant, l: lado });
  const [i, iv] = await Promise.all([ult("COALESCE(s.vista,'') <> 'vencidos'"), ult("s.vista = 'vencidos'")]);
  if (!i && !iv) return null;
  const suma = async (x) => (await sel('SELECT COALESCE(SUM(saldo),0) AS s, COUNT(*)::int AS n FROM fz_sicar_saldos WHERE tenant_id=:t AND import_id=:i AND lado=:l', { t: req.tenant, i: x.id, l: lado }))[0];
  const s = i ? await suma(i) : null, v = iv ? await suma(iv) : null;
  return { import_id: i ? i.id : null, tipo: i ? i.tipo : iv.tipo, fecha: (i || iv).created_at, corte: i ? i.hasta : null,
    saldo_sicar: s ? E.toC(s.s) : null, personas: s ? s.n : null,
    vencido_sicar: v ? E.toC(v.s) : null, personas_vencidas: v ? v.n : null, fecha_vencidos: iv ? iv.created_at : null, vencidos_import_id: iv ? iv.id : null };
}
const OPERATIVA_FUERA = ['traspaso', 'prestamo', 'aportacion_socios'];
async function saludDe(tenant) {
  const req = { tenant };
  const hoy = hoyMx();
  const { st, patron, historia, tend, cobertura, datosHasta, cuentasSinDatos } = await baseSimulador(req.tenant, hoy);
  const base = entradaMotor(st, hoy, { horizonte: 90, opciones: { vencido: 'excluir', retraso: 0 } });
  const p = E.proyectar(base);
  const cartera = E.antiguedad(st.cxc, hoy);
  const reserva = st.cfg.reserva_minima;
  const mc = historia ? E.monteCarlo({ hoy, efectivo: st.efectivo, historia, eventos: p.eventos, horizonte: 90, caminos: 2000, reserva, semilla: Number(hoy.replace(/-/g, '')) + req.tenant }) : null;
  const pm = patron ? patron.promedio_mes : null;
  const cats = patron ? patron.por_categoria : {};
  const sum = (k, filtro) => Object.entries(cats).filter(([c]) => filtro(c)).reduce((a, [, v]) => a + v[k], 0);
  const entOp = patron ? sum('entradas', (c) => !OPERATIVA_FUERA.includes(c)) : null;
  const salOp = patron ? sum('salidas', (c) => !OPERATIVA_FUERA.includes(c) && c !== 'retiro_socios') : null;
  // Concentración: depósitos de clientes con nombre del pagador, últimos 6 meses.
  const desde6 = E.addDays(hoy, -183);
  const dep = await sel(`SELECT UPPER(REGEXP_REPLACE(TRIM(m.contraparte), '\\s+', ' ', 'g')) AS nombre, SUM(m.monto) AS monto FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
    WHERE m.tenant_id=:t AND c.incluir AND m.monto>0 AND m.categoria IN ('cliente','sin_categoria') AND m.fecha>=:d AND m.contraparte IS NOT NULL AND TRIM(m.contraparte)<>'' GROUP BY 1`, { t: req.tenant, d: desde6 });
  const tot = await one(`SELECT COALESCE(SUM(m.monto),0) AS m FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
    WHERE m.tenant_id=:t AND c.incluir AND m.monto>0 AND m.categoria IN ('cliente','sin_categoria') AND m.fecha>=:d`, { t: req.tenant, d: desde6 });
  const conc = E.concentracion(dep.map((r) => ({ nombre: r.nombre, monto: E.toC(r.monto) })));
  if (conc) conc.cobertura = E.toC(tot.m) ? conc.total / E.toC(tot.m) : null;
  const cxpTotal = st.cxp.reduce((a, x) => a + x.pendiente, 0);
  // Mientras la app no tenga las facturas de clientes, la cartera sale de la foto de saldos de SICAR
  // (total "Por Pagar" y lo "Vencido"). No entra a la proyección: no trae fechas de vencimiento.
  const fotoCxc = await fotoSicar(req.tenant, 'cxc');
  const carteraSicar = !cartera.total && fotoCxc && fotoCxc.saldo_sicar ? { total: fotoCxc.saldo_sicar, vencido: fotoCxc.vencido_sicar || 0,
    personas: fotoCxc.personas, personas_vencidas: fotoCxc.personas_vencidas, importado: fotoCxc.fecha, fuente: 'sicar' } : null;
  const cartTot = cartera.total || (carteraSicar ? carteraSicar.total : 0);
  const cartVen = cartera.total ? cartera.vencido : (carteraSicar && fotoCxc.vencido_sicar != null ? carteraSicar.vencido : null);
  const diasEf = pm && pm.salidas ? st.efectivo / (pm.salidas / 30.4) : null;
  const cal = E.calificacion({
    dias_efectivo: diasEf, prob_negativo_60: mc ? mc.prob_negativo_en[60] : null,
    margen_flujo: pm && pm.salidas ? (pm.entradas - pm.salidas) / pm.salidas : null,
    vencido_pct: cartTot && cartVen != null ? cartVen / cartTot : null, top5: conc && conc.n >= 5 ? conc.top5 : null
  });
  // Neural Findings: reglas fijas sobre las mismas cifras de esta pantalla (src/hallazgos.js).
  let topVencidos = [];
  if (fotoCxc && fotoCxc.vencidos_import_id) topVencidos = (await sel('SELECT parte, saldo FROM fz_sicar_saldos WHERE tenant_id=:t AND import_id=:i ORDER BY saldo DESC LIMIT 5', { t: req.tenant, i: fotoCxc.vencidos_import_id })).map((x) => ({ parte: x.parte, saldo: E.toC(x.saldo) }));
  else if (cartera.total) topVencidos = Object.values(st.cxc.filter((x) => x.vencimiento < hoy).reduce((a, x) => { const k = x.parte || x.cliente || '—'; (a[k] = a[k] || { parte: k, saldo: 0 }).saldo += x.pendiente; return a; }, {})).sort((a, b) => b.saldo - a.saldo).slice(0, 5);
  const fotoCxp = await fotoSicar(req.tenant, 'cxp');
  const totCat = Object.values(cats).reduce((a, v) => a + v.entradas + v.salidas, 0);
  const sinCat = cats.sin_categoria ? cats.sin_categoria.entradas + cats.sin_categoria.salidas : 0;
  const hallazgos = H.hallazgos({ hoy, efectivo: st.efectivo, dias_efectivo: diasEf, salida_diaria: pm ? Math.round(pm.salidas / 30.4) : null,
    prob60: mc ? mc.prob_negativo_en[60] : null, prob90: mc ? mc.prob_negativo_en[90] : null, minimo_p50: mc ? mc.minimo.p50 : null, reserva,
    cartera: cartTot ? { total: cartTot, vencido: cartVen, fuente: cartera.total ? 'app' : 'sicar' } : null, top_vencidos: topVencidos,
    top5: conc ? conc.top5 : null, clientes_n: conc ? conc.n : 0, sin_categoria_pct: totCat ? sinCat / totCat : null,
    meses: patron ? patron.meses : [], datos_hasta: datosHasta, cuentas_sin_datos: cuentasSinDatos || [], por_pagar: cxpTotal, hay_cxp_sicar: !!(fotoCxp && fotoCxp.saldo_sicar) });
  return ({
    hoy, efectivo: st.efectivo, reserva, datos_hasta: datosHasta, cobertura, hallazgos,
    calificacion: cal, tendencia: tend, monte_carlo: mc,
    dias_efectivo: diasEf, salida_diaria: pm ? Math.round(pm.salidas / 30.4) : null,
    promedio_mes: pm, entradas_operativas_mes: entOp, salidas_operativas_mes: salOp,
    meses: patron ? patron.meses : [], meses_n: patron ? patron.n : 0, peor_mes: patron ? patron.peor_mes : null, mejor_mes: patron ? patron.mejor_mes : null,
    calor: patron ? Array.from({ length: 31 }, (_, i) => patron.dias.promedio.ent[i + 1] - patron.dias.promedio.sal[i + 1]) : [],
    categorias: Object.entries(cats).map(([k, v]) => ({ categoria: k, ...v })).sort((a, b) => (b.entradas + b.salidas) - (a.entradas + a.salidas)),
    concentracion: conc,
    cartera, cartera_sicar: carteraSicar,
    financiamientos: st.fijos.filter((f) => f.categoria === 'financiamiento').map((f) => ({ concepto: f.concepto, monto: E.toC(f.monto), frecuencia: f.frecuencia, dia: f.dia, hasta: f.hasta })),
    dso: cartTot && entOp ? cartTot / (entOp / 30.4) : null,
    dpo: cxpTotal && salOp ? cxpTotal / (salOp / 30.4) : null,
    por_pagar: cxpTotal
  });
}
api.get('/salud', async (req, res) => res.json(await saludDe(req.tenant)));
/* ── Dalia: asistente financiera (orbe de Digit2AI). Solo lee; la empresa sale de la sesión. ── */
const dalia = require('./dalia');
const daliaDeps = () => ({ E, hoyMx, sel, one, fuentesReporte, tableroDe, saludDe, sicarResumenDe, cargarEstado, entradaMotor, baseSimulador, config, CATEGORIAS });
api.post('/dalia/chat', async (req, res) => {
  const k = 'dalia|' + req.user.id;
  if (tooMany(k, 40)) return res.status(429).json({ reply: 'Me hiciste muchas preguntas seguidas. Espera unos minutos y seguimos.', error: 'too_many' });
  noteAttempt(k);
  const t = await one('SELECT name FROM fz_tenants WHERE id=:t', { t: req.tenant });
  const r = await dalia.responder((req.body || {}).messages, {
    tenant: req.tenant, empresa: t && t.name, usuario: req.user.name || null, rol: req.user.role,
    D: daliaDeps()
  });
  audit(req, 'dalia', (r.composed_by || '') + (r.herramientas && r.herramientas.length ? ': ' + r.herramientas.join(',') : ''));
  res.json({ reply: r.reply, source: r.source, composed_by: r.composed_by });
});
api.post('/simulador', async (req, res) => {
  const hoy = hoyMx(), b = req.body || {};
  const { st, patron, datosHasta, sinCuentasConDatos } = await baseSimulador(req.tenant, hoy);
  const H = [30, 60, 90, 120, 180].includes(Number(b.horizonte)) ? Number(b.horizonte) : st.cfg.horizonte_dias;
  const efectivo = b.efectivo === '' || b.efectivo == null ? st.efectivo : (num(b.efectivo) != null && Math.abs(num(b.efectivo)) < 1e10 ? Math.round(num(b.efectivo) * 100) : st.efectivo);
  const reserva = b.reserva === '' ? null : b.reserva == null ? st.cfg.reserva_minima : moneyIn(b.reserva);
  const documentos = st.cxc.length + st.cxp.length + st.fijos.length;
  const historico = ['no', 'promedio', 'peor', 'mejor'].includes(b.historico) ? b.historico : (patron && !documentos ? 'promedio' : 'no');
  const base = { hoy, horizonte: H, reserva, efectivo, cxc: st.cxc, cxp: st.cxp, fijos: st.fijos, patron };
  const hasta = E.addDays(hoy, H);
  const enRango = (f) => date(f) && f >= hoy && f <= hasta;
  const cambios = {
    historico, entradas_pct: num(b.entradas_pct) || 0, salidas_pct: num(b.salidas_pct) || 0,
    retraso: dias(b.retraso) || 0, vencido: b.vencido === 'hoy' ? 'hoy' : 'excluir',
    // Solo pagos de ESTA empresa: un id ajeno o inventado no mueve nada.
    mover: (Array.isArray(b.mover) ? b.mover : []).slice(0, 200).filter((m) => m && enRango(m.fecha) && st.cxp.some((x) => String(x.id) === String(m.cxp_id))),
    venta: b.venta && typeof b.venta === 'object' ? b.venta : null,
    puntuales: (Array.isArray(b.puntuales) ? b.puntuales : []).slice(0, 30).filter((p) => p && enRango(p.fecha) && num(p.monto))
      .map((p) => ({ fecha: p.fecha, monto: (p.tipo === 'entrada' ? 1 : -1) * Math.abs(num(p.monto)), concepto: str(p.concepto, 120) }))
  };
  const ini = E.escenario(base, { historico, vencido: 'excluir' });
  const mod = E.escenario(base, cambios);
  const avisos = [];
  if (datosHasta && datosHasta < E.addDays(hoy, -3)) avisos.push({ nivel: 'medio', texto: `Los bancos están cargados hasta el ${E.fechaLarga(datosHasta)}: el efectivo de hoy es el de esa fecha. Importa los movimientos más recientes para que el punto de partida sea exacto.` });
  if (historico !== 'no' && documentos) avisos.push({ nivel: 'info', texto: 'Estás sumando el patrón de los bancos y también documentos reales (por cobrar, por pagar o gastos fijos): un mismo pago puede contarse dos veces. Úsalo como escenario aproximado.' });
  if (historico === 'no' && !documentos) avisos.push({ nivel: 'info', texto: 'Sin por cobrar, por pagar ni gastos fijos cargados, la proyección queda plana. Usa la base histórica o importa los créditos de SICAR.' });
  if (sinCuentasConDatos) avisos.push({ nivel: 'info', texto: `${sinCuentasConDatos} cuenta(s) que suman al efectivo no tienen movimientos cargados (por ejemplo Banorte): el patrón no las incluye.` });
  const lim = (p) => p.eventos.slice(0, 600).map((e) => ({ fecha: e.fecha, concepto: e.concepto, monto: e.monto, tipo: e.tipo, vencido: !!e.vencido }));
  res.json({
    hoy, horizonte: H, datos_hasta: datosHasta, historico, documentos,
    // El efectivo del tablero (suma de las cuentas incluidas): el simulador lo muestra como punto de partida.
    efectivo_bancos: st.efectivo, efectivo_usado: efectivo,
    inicial: { serie: ini.serie.map((d) => d.saldo), indicadores: E.indicadores(base, ini, b.eval_dia) },
    modificado: { serie: mod.serie.map((d) => ({ fecha: d.fecha, saldo: d.saldo })), indicadores: E.indicadores(base, mod, b.eval_dia), eventos: lim(mod), vencido_no_contado: mod.vencido_no_contado.slice(0, 200).map((e) => ({ concepto: e.concepto, vencimiento: e.vencimiento, dias_vencido: e.dias_vencido, monto: e.monto })),
      fuera: (mod.fuera || []).slice(0, 100).map((e) => ({ fecha: e.fecha, concepto: e.concepto, monto: e.monto })), venta: mod.venta },
    patron: patron && { meses: patron.meses, n: patron.n, desde: patron.desde, hasta: patron.hasta, promedio_mes: patron.promedio_mes, peor_mes: patron.peor_mes, mejor_mes: patron.mejor_mes,
      por_categoria: Object.entries(patron.por_categoria).map(([k, v]) => ({ categoria: k, ...v })).sort((a, z) => (z.entradas + z.salidas) - (a.entradas + a.salidas)) },
    pagos: st.cxp.filter((x) => x.pendiente > 0).map((x) => ({ id: x.id, proveedor: x.proveedor, folio: x.folio, vencimiento: x.vencimiento, fecha_programada: x.fecha_programada, pendiente: x.pendiente })),
    avisos
  });
});

/* ── documentos (por cobrar / por pagar) ─────────────────────────────── */
const DOC = {
  cxc: { table: 'fz_cxc', pagos: 'fz_cxc_abonos', fk: 'cxc_id', parte: 'cliente_id', partes: 'fz_clientes', nombre: 'cliente', diasCfg: 'dias_credito_clientes', signo: 1, categoria: 'cliente', origenMov: 'cobro' },
  cxp: { table: 'fz_cxp', pagos: 'fz_cxp_pagos', fk: 'cxp_id', parte: 'proveedor_id', partes: 'fz_proveedores', nombre: 'proveedor', diasCfg: 'dias_credito_proveedores', signo: -1, categoria: 'proveedor', origenMov: 'pago' }
};
async function listarDocs(d, tenant, q) {
  const hoy = hoyMx();
  const where = q.estado === 'todas' ? '' : q.estado === 'cerradas' ? "AND x.estado IN ('pagada','cancelada')" : "AND x.estado NOT IN ('pagada','cancelada')";
  const rows = await sel(`SELECT x.*, x.fecha::text AS fecha, x.vencimiento::text AS vencimiento, ${d === DOC.cxc ? 'x.compromiso_fecha::text AS compromiso_fecha,' : 'x.fecha_programada::text AS fecha_programada,'}
      p.nombre AS ${d.nombre}, p.telefono, COALESCE((SELECT SUM(a.monto) FROM ${d.pagos} a WHERE a.${d.fk}=x.id AND a.tenant_id=x.tenant_id),0) AS pagado
    FROM ${d.table} x JOIN ${d.partes} p ON p.id=x.${d.parte} AND p.tenant_id=x.tenant_id WHERE x.tenant_id=:t ${where} ORDER BY x.vencimiento, x.id`, { t: tenant });
  return rows.map((x) => ({ ...x, pendiente: E.pendiente(x.total, [{ monto: x.pagado }]), dias_vencido: Math.max(0, E.diffDays(x.vencimiento, hoy)) }));
}
async function parteId(d, tenant, b, t) {
  if (b[d.parte]) { const id = intId(b[d.parte]); return id && (await own(d.partes, id, tenant, t)) ? id : null; }
  const nombre = str(b[d.nombre], 200);
  if (!nombre) return null;
  await exec(`INSERT INTO ${d.partes} (tenant_id,nombre) VALUES (:t,:n) ON CONFLICT DO NOTHING`, { t: tenant, n: nombre }, t);
  return (await one(`SELECT id FROM ${d.partes} WHERE tenant_id=:t AND LOWER(nombre)=LOWER(:n)`, { t: tenant, n: nombre }, t)).id;
}
/** Vencimiento: el escrito; si no, fecha + días (del documento, de la persona o los de Ajustes). */
async function venceDe(d, tenant, b, fecha, pid, t) {
  const v = date(b.vencimiento);
  if (v) return v < fecha ? { error: 'vence_antes_de_fecha' } : { v };
  let n = dias(b.dias_credito);
  if (n == null) { const p = await own(d.partes, pid, tenant, t); n = p && p.dias_credito != null ? p.dias_credito : (await config(tenant))[d.diasCfg]; }
  return { v: E.vencimiento(fecha, n) };
}
async function crearDoc(d, req, b, t, origen) {
  const fecha = date(b.fecha) || hoyMx(), total = moneyIn(b.total);
  if (!total) return { status: 400, error: 'total_invalido' };
  const pid = await parteId(d, req.tenant, b, t);
  if (!pid) return { status: 400, error: 'falta_' + d.nombre };
  const ve = await venceDe(d, req.tenant, b, fecha, pid, t);
  if (ve.error) return { status: 400, error: ve.error };
  const folio = strOrNull(b.folio, 60);
  const extra = d === DOC.cxc ? { tipo_doc: b.tipo_doc === 'remision' ? 'remision' : 'factura' } : {};
  const cols = ['tenant_id', d.parte, 'folio', 'fecha', 'vencimiento', 'total', 'notas', 'origen', 'created_by', ...Object.keys(extra)];
  const [r] = await exec(`INSERT INTO ${d.table} (${cols.join(',')}) VALUES (${cols.map((c) => ':' + c).join(',')}) ON CONFLICT DO NOTHING RETURNING *`,
    { tenant_id: req.tenant, [d.parte]: pid, folio, fecha, vencimiento: ve.v, total, notas: strOrNull(b.notas, 500), origen: origen || 'manual', created_by: req.user.id, ...extra }, t);
  if (!r.length) return { status: 409, error: 'folio_duplicado' };
  return { row: r[0] };
}
async function pendienteDe(d, id, tenant, t) {
  const doc = await own(d.table, id, tenant, t);
  if (!doc) return null;
  const [s] = await sel(`SELECT COALESCE(SUM(monto),0) AS s FROM ${d.pagos} WHERE ${d.fk}=:id AND tenant_id=:t`, { id, t: tenant }, t);
  return { doc, pendiente: E.pendiente(doc.total, [{ monto: s.s }]), pagado: E.toC(s.s) };
}

for (const [key, d] of Object.entries(DOC)) {
  api.get('/' + key, async (req, res) => res.json(await listarDocs(d, req.tenant, req.query)));
  api.get('/' + key + '/:id', async (req, res) => {
    const id = intId(req.params.id), p = id && (await pendienteDe(d, id, req.tenant));
    if (!p) return res.status(404).json({ error: 'not_found' });
    const pagos = await sel(`SELECT a.*, a.fecha::text AS fecha, c.nombre AS cuenta FROM ${d.pagos} a LEFT JOIN fz_movimientos m ON m.id=a.movimiento_id AND m.tenant_id=a.tenant_id
      LEFT JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=a.tenant_id WHERE a.${d.fk}=:id AND a.tenant_id=:t ORDER BY a.fecha, a.id`, { id, t: req.tenant });
    res.json({ ...p.doc, pendiente: p.pendiente, pagado: p.pagado, pagos });
  });
  api.post('/' + key, async (req, res) => {
    const r = await db.transaction((t) => crearDoc(d, req, req.body || {}, t));
    if (r.error) return res.status(r.status).json({ error: r.error });
    audit(req, key + '_created', `${r.row.id} ${r.row.total}`);
    res.status(201).json(r.row);
  });
  api.patch('/' + key + '/:id', async (req, res) => {
    const id = intId(req.params.id), p = id && (await pendienteDe(d, id, req.tenant));
    if (!p) return res.status(404).json({ error: 'not_found' });
    if (['pagada', 'cancelada'].includes(p.doc.estado)) return res.status(409).json({ error: 'documento_cerrado' });
    const b = req.body || {}, set = {};
    if ('folio' in b) set.folio = strOrNull(b.folio, 60);
    if ('notas' in b) set.notas = strOrNull(b.notas, 500);
    if ('fecha' in b) { set.fecha = date(b.fecha); if (!set.fecha) return res.status(400).json({ error: 'fecha_invalida' }); }
    if ('vencimiento' in b) { set.vencimiento = date(b.vencimiento); if (!set.vencimiento) return res.status(400).json({ error: 'fecha_invalida' }); }
    if ((set.vencimiento || String(p.doc.vencimiento).slice(0, 10)) < (set.fecha || String(p.doc.fecha).slice(0, 10))) return res.status(400).json({ error: 'vence_antes_de_fecha' });
    if ('total' in b) {
      set.total = moneyIn(b.total);
      if (!set.total) return res.status(400).json({ error: 'total_invalido' });
      if (E.toC(set.total) < p.pagado) return res.status(400).json({ error: 'total_menor_que_pagado' });
    }
    if (key === 'cxc' && 'compromiso_fecha' in b) set.compromiso_fecha = b.compromiso_fecha ? date(b.compromiso_fecha) : null;
    if (key === 'cxc' && b.tipo_doc) set.tipo_doc = b.tipo_doc === 'remision' ? 'remision' : 'factura';
    if (!Object.keys(set).length) return res.status(400).json({ error: 'nothing_to_update' });
    try {
      const [r] = await exec(`UPDATE ${d.table} SET ${Object.keys(set).map((c) => `${c}=:${c}`).join(',')} WHERE id=:id AND tenant_id=:tenant RETURNING *`, { ...set, id, tenant: req.tenant });
      // La aprobación es de un monto: cambiar el total de un pago aprobado lo regresa a "programada" (se aprueba de nuevo).
      if (key === 'cxp' && set.total && p.doc.estado === 'aprobada' && E.toC(set.total) !== E.toC(p.doc.total)) {
        await exec("UPDATE fz_cxp SET estado='programada', aprobado_por=NULL, aprobado_at=NULL WHERE id=:id AND tenant_id=:t", { id, t: req.tenant });
      }
      if (set.total && E.pendiente(set.total, [{ monto: p.pagado / 100 }]) === 0) await exec(`UPDATE ${d.table} SET estado='pagada' WHERE id=:id AND tenant_id=:t`, { id, t: req.tenant });
      audit(req, key + '_updated', `${id} ${Object.keys(set).join(',')}${set.total ? ' total ' + p.doc.total + ' -> ' + set.total : ''}`);
      res.json(r[0]);
    } catch (e) { if (/unique/i.test(e.message)) return res.status(409).json({ error: 'folio_duplicado' }); throw e; }
  });
  /** Cancelar (no se borra): queda en el historial y sale de la proyección. */
  api.post('/' + key + '/:id/cancelar', async (req, res) => {
    const id = intId(req.params.id), p = id && (await pendienteDe(d, id, req.tenant));
    if (!p) return res.status(404).json({ error: 'not_found' });
    if (p.doc.estado === 'pagada') return res.status(409).json({ error: 'documento_cerrado' });
    await exec(`UPDATE ${d.table} SET estado='cancelada' WHERE id=:id AND tenant_id=:t`, { id, t: req.tenant });
    audit(req, key + '_cancelada', id);
    res.json({ ok: true });
  });
  /**
   * Cobro (cxc) o pago (cxp). Nunca mayor que lo pendiente. Con cuenta_id también anota
   * el movimiento en esa cuenta (cuando llegue el estado de cuenta, se concilia, no se duplica).
   */
  api.post('/' + key + '/:id/pagos', async (req, res) => {
    const id = intId(req.params.id), b = req.body || {};
    const cfg = await config(req.tenant);
    const out = await db.transaction(async (t) => {
      await exec(`SELECT id FROM ${d.table} WHERE id=:id AND tenant_id=:t FOR UPDATE`, { id: id || 0, t: req.tenant }, t);
      const p = id && (await pendienteDe(d, id, req.tenant, t));
      if (!p) return { status: 404, error: 'not_found' };
      if (['pagada', 'cancelada'].includes(p.doc.estado)) return { status: 409, error: 'documento_cerrado' };
      if (key === 'cxp' && p.doc.estado !== 'aprobada' && !puedeAprobar(req, cfg)) return { status: 403, error: 'pago_no_aprobado' };
      const monto = moneyIn(b.monto), fecha = date(b.fecha) || hoyMx();
      if (!monto) return { status: 400, error: 'monto_invalido' };
      if (E.toC(monto) > p.pendiente) return { status: 400, error: 'monto_mayor_al_saldo' };
      if (fecha > hoyMx()) return { status: 400, error: 'fecha_futura' };
      let movId = null;
      if (b.cuenta_id) {
        const c = await own('fz_cuentas', intId(b.cuenta_id) || 0, req.tenant, t);
        if (!c) return { status: 404, error: 'cuenta_not_found' };
        const parte = await own(d.partes, p.doc[d.parte], req.tenant, t);
        const [m] = await exec(`INSERT INTO fz_movimientos (tenant_id,cuenta_id,fecha,concepto,contraparte,monto,categoria,origen,created_by)
          VALUES (:t,:c,:f,:co,:cp,:m,:cat,:o,:u) RETURNING id`, { t: req.tenant, c: c.id, f: fecha, co: `${key === 'cxc' ? 'Cobro' : 'Pago'} ${p.doc.folio || '#' + p.doc.id}`,
          cp: parte.nombre, m: d.signo * monto, cat: d.categoria, o: d.origenMov, u: req.user.id }, t);
        movId = m[0].id;
      }
      await exec(`INSERT INTO ${d.pagos} (tenant_id,${d.fk},fecha,monto,movimiento_id,nota,created_by) VALUES (:t,:id,:f,:m,:mv,:n,:u)`,
        { t: req.tenant, id, f: fecha, m: monto, mv: movId, n: strOrNull(b.nota, 300), u: req.user.id }, t);
      const queda = p.pendiente - E.toC(monto);
      if (queda === 0) await exec(`UPDATE ${d.table} SET estado='pagada' WHERE id=:id AND tenant_id=:t`, { id, t: req.tenant }, t);
      return { ok: true, pendiente: queda, movimiento_id: movId };
    });
    if (out.error) return res.status(out.status).json({ error: out.error });
    audit(req, key + '_pago', `${id} ${b.monto}`);
    res.status(201).json(out);
  });
  /** Deshacer un cobro/pago: reabre el documento y quita el movimiento que creó (si aún no se concilió con el banco). */
  api.delete('/' + key + '/:id/pagos/:pid', async (req, res) => {
    const id = intId(req.params.id), pid = intId(req.params.pid);
    const out = await db.transaction(async (t) => {
      const a = pid && (await one(`SELECT * FROM ${d.pagos} WHERE id=:pid AND ${d.fk}=:id AND tenant_id=:t`, { pid, id: id || 0, t: req.tenant }, t));
      if (!a) return { status: 404, error: 'not_found' };
      const doc = await own(d.table, id, req.tenant, t);
      if (doc.estado === 'cancelada') return { status: 409, error: 'documento_cerrado' };
      await exec(`DELETE FROM ${d.pagos} WHERE id=:pid AND tenant_id=:t`, { pid, t: req.tenant }, t);
      if (a.movimiento_id) await exec("DELETE FROM fz_movimientos WHERE id=:m AND tenant_id=:t AND NOT conciliado AND origen IN ('cobro','pago')", { m: a.movimiento_id, t: req.tenant }, t);
      const reabrir = key === 'cxp' ? (doc.aprobado_por ? 'aprobada' : doc.fecha_programada ? 'programada' : 'abierta') : 'abierta';
      if (doc.estado === 'pagada') await exec(`UPDATE ${d.table} SET estado=:e WHERE id=:id AND tenant_id=:t`, { e: reabrir, id, t: req.tenant }, t);
      return { ok: true };
    });
    if (out.error) return res.status(out.status).json({ error: out.error });
    audit(req, key + '_pago_borrado', `${id}/${pid}`);
    res.json(out);
  });
}

/* ── flujo de pagos a proveedores: programar → aprobar ───────────────── */
api.post('/cxp/:id/programar', async (req, res) => {
  const id = intId(req.params.id), x = id && (await own('fz_cxp', id, req.tenant));
  if (!x) return res.status(404).json({ error: 'not_found' });
  if (['pagada', 'cancelada'].includes(x.estado)) return res.status(409).json({ error: 'documento_cerrado' });
  const b = req.body || {};
  if (b.quitar) {
    await exec("UPDATE fz_cxp SET estado='abierta', fecha_programada=NULL, programado_por=NULL, aprobado_por=NULL, aprobado_at=NULL WHERE id=:id AND tenant_id=:t", { id, t: req.tenant });
    audit(req, 'cxp_desprogramada', id);
    return res.json({ ok: true });
  }
  const f = date(b.fecha);
  if (!f) return res.status(400).json({ error: 'fecha_invalida' });
  if (f < hoyMx()) return res.status(400).json({ error: 'fecha_pasada' });
  // Cambiar la fecha de algo ya aprobado lo regresa a "programada": se aprueba de nuevo.
  await exec("UPDATE fz_cxp SET estado='programada', fecha_programada=:f, programado_por=:u, aprobado_por=NULL, aprobado_at=NULL WHERE id=:id AND tenant_id=:t",
    { f, u: req.user.id, id, t: req.tenant });
  audit(req, 'cxp_programada', `${id} ${f}`);
  res.json({ ok: true });
});
api.post('/cxp/:id/aprobar', async (req, res) => {
  const cfg = await config(req.tenant);
  if (!puedeAprobar(req, cfg)) return res.status(403).json({ error: 'no_aprueba' });
  const id = intId(req.params.id), x = id && (await own('fz_cxp', id, req.tenant));
  if (!x) return res.status(404).json({ error: 'not_found' });
  if (x.estado !== 'programada') return res.status(409).json({ error: 'primero_programar' });
  await exec("UPDATE fz_cxp SET estado='aprobada', aprobado_por=:u, aprobado_at=NOW() WHERE id=:id AND tenant_id=:t AND estado='programada'", { u: req.user.id, id, t: req.tenant });
  audit(req, 'cxp_aprobada', `${id} ${x.total} para ${x.fecha_programada}`);
  res.json({ ok: true });
});

/* ── movimientos de banco ────────────────────────────────────────────── */
api.get('/movimientos', async (req, res) => {
  const hoy = hoyMx();
  const desde = date(req.query.desde) || hoy.slice(0, 7) + '-01', hasta = date(req.query.hasta) || hoy;
  const cuenta = req.query.cuenta_id ? intId(req.query.cuenta_id) : null;
  const rows = await sel(`SELECT m.*, m.fecha::text AS fecha, c.nombre AS cuenta FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
    WHERE m.tenant_id=:t AND m.fecha BETWEEN :d AND :h ${cuenta ? 'AND m.cuenta_id=:c' : ''} ${req.query.categoria && CATEGORIAS.includes(req.query.categoria) ? 'AND m.categoria=:cat' : ''}
    ORDER BY m.fecha DESC, m.id DESC LIMIT 2000`, { t: req.tenant, d: desde, h: hasta, c: cuenta, cat: req.query.categoria });
  res.json(rows);
});
api.post('/movimientos', async (req, res) => {
  const b = req.body || {};
  const c = await own('fz_cuentas', intId(b.cuenta_id) || 0, req.tenant);
  if (!c) return res.status(404).json({ error: 'cuenta_not_found' });
  const monto = moneyIn(b.monto), fecha = date(b.fecha) || hoyMx();
  if (!monto) return res.status(400).json({ error: 'monto_invalido' });
  if (fecha > hoyMx()) return res.status(400).json({ error: 'fecha_futura' });
  const concepto = str(b.concepto, 300);
  if (!concepto) return res.status(400).json({ error: 'falta_concepto' });
  const [r] = await exec(`INSERT INTO fz_movimientos (tenant_id,cuenta_id,fecha,concepto,referencia,contraparte,monto,categoria,origen,created_by)
    VALUES (:t,:c,:f,:co,:re,:cp,:m,:cat,'manual',:u) RETURNING *`, { t: req.tenant, c: c.id, f: fecha, co: concepto, re: strOrNull(b.referencia, 120),
    cp: strOrNull(b.contraparte, 200), m: (b.tipo === 'entrada' ? 1 : -1) * monto, cat: CATEGORIAS.includes(b.categoria) ? b.categoria : 'sin_categoria', u: req.user.id });
  audit(req, 'movimiento_manual', `${r[0].id} ${r[0].monto}`);
  res.status(201).json(r[0]);
});
api.patch('/movimientos/:id', async (req, res) => {
  const id = intId(req.params.id), m = id && (await own('fz_movimientos', id, req.tenant));
  if (!m) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {}, set = {};
  if ('categoria' in b) { if (!CATEGORIAS.includes(b.categoria)) return res.status(400).json({ error: 'categoria_invalida' }); set.categoria = b.categoria; }
  if ('contraparte' in b) set.contraparte = strOrNull(b.contraparte, 200);
  if (!Object.keys(set).length) return res.status(400).json({ error: 'nothing_to_update' });
  // Una categoría para todos los movimientos con la misma contraparte (p. ej. "esta cuenta = retiro de socios").
  if (b.aplicar_a_todos && set.categoria && m.contraparte) {
    const [r] = await exec('UPDATE fz_movimientos SET categoria=:c WHERE tenant_id=:t AND contraparte=:cp RETURNING id', { c: set.categoria, t: req.tenant, cp: m.contraparte });
    audit(req, 'categoria_masiva', `${m.contraparte} -> ${set.categoria} (${r.length})`);
    return res.json({ ok: true, actualizados: r.length });
  }
  await exec(`UPDATE fz_movimientos SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(',')} WHERE id=:id AND tenant_id=:t`, { ...set, id, t: req.tenant });
  res.json({ ok: true });
});
/** Solo se borra lo capturado a mano. Lo importado del banco y lo ligado a un cobro/pago, no. */
api.delete('/movimientos/:id', async (req, res) => {
  const id = intId(req.params.id), m = id && (await own('fz_movimientos', id, req.tenant));
  if (!m) return res.status(404).json({ error: 'not_found' });
  if (m.origen !== 'manual' || m.conciliado) return res.status(409).json({ error: 'no_se_borra' });
  await exec('DELETE FROM fz_movimientos WHERE id=:id AND tenant_id=:t', { id, t: req.tenant });
  audit(req, 'movimiento_borrado', `${id} ${m.monto}`);
  res.json({ ok: true });
});

/* ── gastos fijos ────────────────────────────────────────────────────── */
function fijoRow(b, partial) {
  const out = {};
  if (!partial || 'concepto' in b) { out.concepto = str(b.concepto, 200); if (!out.concepto) return { error: 'falta_concepto' }; }
  if (!partial || 'categoria' in b) out.categoria = CATEG_FIJO.includes(b.categoria) ? b.categoria : 'otro';
  if (!partial || 'monto' in b) { out.monto = moneyIn(b.monto); if (!out.monto) return { error: 'monto_invalido' }; }
  if (!partial || 'frecuencia' in b) { if (!['semanal', 'quincenal', 'mensual'].includes(b.frecuencia)) return { error: 'frecuencia_invalida' }; out.frecuencia = b.frecuencia; }
  if (!partial || 'dia' in b) {
    const n = b.dia === '' || b.dia == null ? null : Math.round(Number(b.dia));
    if (n != null && !(n >= 1 && n <= 31)) return { error: 'dia_invalido' };
    out.dia = n;
  }
  for (const k of ['desde', 'hasta']) if (!partial || k in b) { out[k] = b[k] ? date(b[k]) : null; if (b[k] && !out[k]) return { error: 'fecha_invalida' }; }
  if ('notas' in b) out.notas = strOrNull(b.notas, 500);
  if ('active' in b) out.active = !!b.active;
  if ('bolsa' in b) out.bolsa = ['fiscal', 'no_fiscal', 'efectivo'].includes(b.bolsa) ? b.bolsa : null;
  if (out.desde && out.hasta && out.hasta < out.desde) return { error: 'hasta_antes_de_desde' };
  return { row: out };
}
api.get('/fijos', async (req, res) => {
  const hoy = hoyMx();
  const rows = await sel("SELECT *, desde::text AS desde, hasta::text AS hasta, pagado_hasta::text AS pagado_hasta FROM fz_fijos WHERE tenant_id=:t ORDER BY active DESC, categoria, concepto", { t: req.tenant });
  res.json(rows.map((f) => {
    const prox = E.ocurrencias(f, E.addDays(hoy, -40), E.addDays(hoy, 400));
    return { ...f, proximo: prox[0] || null, pendientes_vencidos: prox.filter((x) => x < hoy).length };
  }));
});
api.post('/fijos', async (req, res) => {
  const { row, error } = fijoRow(req.body || {}, false);
  if (error) return res.status(400).json({ error });
  const cols = Object.keys(row);
  const [r] = await exec(`INSERT INTO fz_fijos (tenant_id,${cols.join(',')}) VALUES (:tenant_id,${cols.map((c) => ':' + c).join(',')}) RETURNING *`, { ...row, tenant_id: req.tenant });
  audit(req, 'fijo_created', `${r[0].id} ${r[0].concepto} ${r[0].monto}`);
  res.status(201).json(r[0]);
});
api.patch('/fijos/:id', async (req, res) => {
  const id = intId(req.params.id), f = id && (await own('fz_fijos', id, req.tenant));
  if (!f) return res.status(404).json({ error: 'not_found' });
  const { row, error } = fijoRow(req.body || {}, true);
  if (error) return res.status(400).json({ error });
  if (!Object.keys(row).length) return res.status(400).json({ error: 'nothing_to_update' });
  const [r] = await exec(`UPDATE fz_fijos SET ${Object.keys(row).map((c) => `${c}=:${c}`).join(',')} WHERE id=:id AND tenant_id=:tenant_id RETURNING *`, { ...row, id, tenant_id: req.tenant });
  audit(req, 'fijo_updated', id);
  res.json(r[0]);
});
/** Marca pagada la ocurrencia de una fecha (y las anteriores). Opcional: anotarlo en una cuenta. */
api.post('/fijos/:id/pagado', async (req, res) => {
  const id = intId(req.params.id), f = id && (await own('fz_fijos', id, req.tenant));
  if (!f) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {}, fecha = date(b.fecha);
  if (!fecha) return res.status(400).json({ error: 'fecha_invalida' });
  const pagado = f.pagado_hasta || null; // DATE llega como texto YYYY-MM-DD
  if (pagado && fecha <= pagado) return res.status(409).json({ error: 'ya_pagado' });
  if (!E.ocurrencias({ ...f, pagado_hasta: pagado }, fecha, fecha).length) return res.status(400).json({ error: 'no_toca_ese_dia' });
  await db.transaction(async (t) => {
    if (b.cuenta_id) {
      const c = await own('fz_cuentas', intId(b.cuenta_id) || 0, req.tenant, t);
      if (!c) throw Object.assign(new Error('cuenta'), { status: 404 });
      await exec(`INSERT INTO fz_movimientos (tenant_id,cuenta_id,fecha,concepto,monto,categoria,origen,created_by) VALUES (:t,:c,:f,:co,:m,:cat,'fijo',:u)`,
        { t: req.tenant, c: c.id, f: fecha > hoyMx() ? hoyMx() : fecha, co: f.concepto, m: -Number(f.monto), cat: CATEGORIAS.includes(f.categoria) ? f.categoria : 'otro', u: req.user.id }, t);
    }
    await exec('UPDATE fz_fijos SET pagado_hasta=:f WHERE id=:id AND tenant_id=:t', { f: fecha, id, t: req.tenant }, t);
  }).catch((e) => { if (e.status) return res.status(e.status).json({ error: 'cuenta_not_found' }); throw e; });
  if (res.headersSent) return;
  audit(req, 'fijo_pagado', `${id} ${fecha}`);
  res.json({ ok: true });
});

/* ── importar de Excel/CSV ───────────────────────────────────────────── */
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });
function parseSheet(buf, opts) {
  return new Promise((resolve) => {
    const { Worker } = require('worker_threads');
    const w = new Worker(path.join(__dirname, 'xlsx-worker.js'), { workerData: { buf, todas: !!(opts && opts.todas), max: opts && opts.max }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const done = (r) => { clearTimeout(timer); w.terminate().catch(() => {}); resolve(r); };
    const timer = setTimeout(() => done({ error: 'archivo_muy_lento' }), 10000);
    w.once('message', (m) => done(m && Array.isArray(m.rows) ? { rows: m.rows } : { error: (m && m.error) || 'archivo_ilegible' }));
    w.once('error', () => done({ error: 'archivo_ilegible' }));
  });
}
function excelDate(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const s = String(v == null ? '' : v).trim();
  if (E.valid(s.slice(0, 10)) && /^\d{4}-/.test(s)) return s.slice(0, 10);
  const meses = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };
  let m = s.match(/^(\d{1,2})[/\-.\s]([A-Za-z]{3})[a-z]*[/\-.\s](\d{2,4})$/);
  if (m && meses[m[2].toLowerCase()]) m = [null, m[1], String(meses[m[2].toLowerCase()]), m[3]];
  else m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/); // México: día/mes/año
  if (!m) return null;
  const f = `${m[3].length === 2 ? '20' + m[3] : m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  return E.valid(f) ? f : null;
}
const CG = require('./cargar');
const BP = require('./bancos-pdf');
const { encabezados, BANCO_CAMPOS, BANCO_REQ, DOC_CAMPOS, DOC_REQ } = CG;
async function recibirArchivo(req, res) {
  if (!req.file) { res.status(400).json({ error: 'falta_archivo' }); return null; }
  const b = req.file.buffer;
  const zip = b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
  const isText = !zip && !b.slice(0, 4096).includes(0);
  if (b.slice(0, 5).toString() === '%PDF-') { res.status(415).json({ error: 'pdf_no', ayuda: 'Por ahora el estado de cuenta en PDF no se lee: exporta el Excel o CSV desde la banca en línea o desde SICAR.' }); return null; }
  if (!zip && !isText) { res.status(415).json({ error: 'usa_excel_o_csv' }); return null; }
  const parsed = await parseSheet(b);
  if (parsed.error) { res.status(415).json({ error: parsed.error }); return null; }
  return parsed.rows;
}

/**
 * Estado de cuenta: Fecha, Concepto/Descripción, Referencia, Cargo/Retiro, Abono/Depósito
 * (o una sola columna Monto con signo) y, si viene, Saldo.
 * Duplicado (mismo archivo otra vez, o un estado que se traslapa) = se salta.
 * Coincide con un cobro/pago capturado en la app (misma cuenta, mismo monto, ±3 días) = lo concilia.
 */
/** Aplica un estado de cuenta (renglones de Excel/CSV) a una cuenta. Corre dentro de la transacción t. */
async function importarBanco(req, c, rows, opts, t) {
  const H = encabezados(rows, BANCO_CAMPOS, BANCO_REQ);
  if (!H) return { error: 'sin_encabezados', ayuda: 'El archivo debe tener columnas Fecha, Concepto y Cargo/Abono (o Monto).' };
  const { fila, map } = H, cell = (r, k) => (map[k] != null ? r[map[k]] : '');
  const resultados = [], nuevos = [], vistos = new Map();
  let ultimoSaldo = null;
  for (let i = fila + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every((x) => String(x).trim() === '')) continue;
    const fecha = excelDate(cell(r, 'fecha'));
    const concepto = str(cell(r, 'concepto'), 300);
    let monto = null;
    if (map.cargo != null || map.abono != null) {
      const ca = num(cell(r, 'cargo')), ab = num(cell(r, 'abono'));
      if (ab && Math.abs(ab) > 0) monto = Math.abs(ab); else if (ca && Math.abs(ca) > 0) monto = -Math.abs(ca);
    } else monto = num(cell(r, 'monto'));
    if (!fecha) { if (/saldo|total/i.test(String(r.join(' ')))) continue; resultados.push({ renglon: i + 1, ok: false, motivo: 'fecha' }); continue; }
    if (!monto) { resultados.push({ renglon: i + 1, ok: false, motivo: 'monto' }); continue; }
    if (Math.abs(monto) > 1e10) { resultados.push({ renglon: i + 1, ok: false, motivo: 'monto' }); continue; }
    const referencia = strOrNull(cell(r, 'referencia'), 120);
    const base = [fecha, concepto, referencia || '', monto.toFixed(2)].join('|');
    const k = vistos.get(base) || 0; vistos.set(base, k + 1); // dos movimientos idénticos el mismo día son dos movimientos
    const hash = crypto.createHash('sha256').update(base + '|' + k).digest('hex').slice(0, 32);
    const saldo = num(cell(r, 'saldo'));
    if (saldo != null && (!ultimoSaldo || fecha >= ultimoSaldo.fecha)) ultimoSaldo = { fecha, saldo };
    nuevos.push({ renglon: i + 1, fecha, concepto: concepto || '(sin concepto)', referencia, contraparte: strOrNull(cell(r, 'contraparte'), 200), monto: Math.round(monto * 100) / 100, hash });
  }
  let creados = 0, duplicados = 0, conciliados = 0;
  await exec('SELECT id FROM fz_cuentas WHERE id=:c AND tenant_id=:t FOR UPDATE', { c: c.id, t: req.tenant }, t);
  const exist = await sel('SELECT hash, fecha::text AS fecha, monto FROM fz_movimientos WHERE tenant_id=:t AND cuenta_id=:c AND hash IS NOT NULL', { t: req.tenant, c: c.id }, t);
  const ya = new Set(exist.map((x) => x.hash));
  // Anti-duplicados inteligente: el MISMO mes subido en otro formato (PDF del banco y luego su Excel) cambia el texto
  // del concepto y por eso la huella, pero no la fecha ni el monto. Un estado de cuenta es el registro completo de esos
  // días: si la cuenta ya tiene N movimientos de esa fecha y ese monto, del archivo nuevo solo entra lo que pase de N.
  const kFM = (f, mo) => f + '|' + E.toC(mo);
  const pool = new Map();
  for (const x of exist) pool.set(kFM(x.fecha, x.monto), (pool.get(kFM(x.fecha, x.monto)) || 0) + 1);
  for (const n of nuevos) if (ya.has(n.hash)) { const k = kFM(n.fecha, n.monto); pool.set(k, (pool.get(k) || 0) - 1); }
  let otroFormato = 0;
  const app = await sel(`SELECT id, fecha::text AS fecha, monto FROM fz_movimientos WHERE tenant_id=:t AND cuenta_id=:c AND NOT conciliado AND hash IS NULL AND origen IN ('manual','cobro','pago','fijo')`, { t: req.tenant, c: c.id }, t);
  for (const n of nuevos) {
    if (ya.has(n.hash)) { duplicados++; resultados.push({ renglon: n.renglon, ok: false, motivo: 'ya_estaba' }); continue; }
    { const k = kFM(n.fecha, n.monto); if ((pool.get(k) || 0) > 0) { pool.set(k, pool.get(k) - 1); duplicados++; otroFormato++; resultados.push({ renglon: n.renglon, ok: false, motivo: 'ya_estaba' }); continue; } }
    ya.add(n.hash);
    const cand = app.filter((a) => !a.usado && E.toC(a.monto) === E.toC(n.monto) && Math.abs(E.diffDays(a.fecha, n.fecha)) <= 3)
      .sort((a, b) => Math.abs(E.diffDays(a.fecha, n.fecha)) - Math.abs(E.diffDays(b.fecha, n.fecha)))[0];
    if (cand) {
      cand.usado = true;
      await exec('UPDATE fz_movimientos SET fecha=:f, concepto=:co, referencia=:re, hash=:h, conciliado=TRUE WHERE id=:id AND tenant_id=:t',
        { f: n.fecha, co: n.concepto, re: n.referencia, h: n.hash, id: cand.id, t: req.tenant }, t);
      conciliados++; resultados.push({ renglon: n.renglon, ok: true, conciliado: true, monto: n.monto });
      continue;
    }
    await exec(`INSERT INTO fz_movimientos (tenant_id,cuenta_id,fecha,concepto,referencia,contraparte,monto,origen,conciliado,hash,created_by)
      VALUES (:t,:c,:f,:co,:re,:cp,:m,'importado',TRUE,:h,:u)`, { t: req.tenant, c: c.id, f: n.fecha, co: n.concepto, re: n.referencia, cp: n.contraparte, m: n.monto, h: n.hash, u: req.user.id }, t);
    creados++; resultados.push({ renglon: n.renglon, ok: true, monto: n.monto });
  }
  let actualizar = !!(opts && opts.actualizar);
  // En la carga de varios archivos, un estado de cuenta más viejo no pisa el saldo de uno más nuevo.
  if (actualizar && ultimoSaldo && opts.soloSiMasNuevo) {
    const cur = await one('SELECT fecha_saldo::text AS f FROM fz_cuentas WHERE id=:c AND tenant_id=:t', { c: c.id, t: req.tenant }, t);
    if (cur && cur.f && ultimoSaldo.fecha < cur.f) actualizar = false;
  }
  if (actualizar && ultimoSaldo) await exec('UPDATE fz_cuentas SET saldo_inicial=:s, fecha_saldo=:f WHERE id=:c AND tenant_id=:t', { s: ultimoSaldo.saldo, f: ultimoSaldo.fecha, c: c.id, t: req.tenant }, t);
  return { creados, conciliados, duplicados, ya_estaban_otro_formato: otroFormato, saldo_actualizado: actualizar && ultimoSaldo ? ultimoSaldo : null, resultados: resultados.sort((a, b) => a.renglon - b.renglon) };
}
api.post('/movimientos/importar', importUpload.single('archivo'), async (req, res) => {
  const c = await own('fz_cuentas', intId(req.body && req.body.cuenta_id) || 0, req.tenant);
  if (!c) return res.status(404).json({ error: 'cuenta_not_found' });
  const rows = await recibirArchivo(req, res); if (!rows) return;
  const actualizar = req.body.actualizar_saldo === '1' || req.body.actualizar_saldo === 'true';
  const out = await db.transaction((t) => importarBanco(req, c, rows, { actualizar }, t));
  if (out.error) return res.status(400).json(out);
  audit(req, 'movimientos_importados', `${c.nombre}: ${out.creados} nuevos, ${out.conciliados} conciliados, ${out.duplicados} repetidos`);
  res.json(out);
});

/**
 * Cuentas por cobrar / por pagar desde Excel (p. ej. el reporte de SICAR):
 * Cliente|Proveedor, Folio, Fecha, Vencimiento o Días de crédito, Total y, si viene, Saldo.
 * Quien no existe se crea por nombre. Un folio repetido para la misma persona se salta.
 * Si el Saldo es menor que el Total, la diferencia entra como abono "saldo inicial".
 */
/** Cuentas por cobrar o por pagar desde renglones de Excel/CSV. Corre dentro de la transacción t. */
async function importarDocs(key, req, rows, t) {
  const d = DOC[key];
  const H = encabezados(rows, DOC_CAMPOS(key), DOC_REQ);
  if (!H) return { error: 'sin_encabezados', ayuda: `El archivo debe tener columnas ${d.nombre === 'cliente' ? 'Cliente' : 'Proveedor'} y Total (y de preferencia Folio, Fecha y Vencimiento).` };
  const { fila, map } = H, cell = (r, k) => (map[k] != null ? r[map[k]] : '');
  const resultados = []; let creados = 0, actualizados = 0, yaEstaban = 0, diferencias = 0;
  const hoy = hoyMx();
  for (let i = fila + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every((x) => String(x).trim() === '')) continue;
    const nombre = str(cell(r, 'parte'), 200);
    if (!nombre || /^total/i.test(nombre)) continue;
    let total = num(cell(r, 'total')), saldo = map.saldo != null ? num(cell(r, 'saldo')) : null;
    if (total == null && saldo != null) total = saldo;
    if (!(total > 0)) { resultados.push({ renglon: i + 1, ok: false, motivo: 'total' }); continue; }
    if (saldo != null && (saldo < 0 || saldo > total)) { resultados.push({ renglon: i + 1, ok: false, motivo: 'saldo' }); continue; }
    if (saldo === 0) { resultados.push({ renglon: i + 1, ok: false, motivo: 'ya_pagado' }); continue; }
    const fecha = excelDate(cell(r, 'fecha')) || hoy;
    const folioArch = cell(r, 'folio') === '' ? null : str(String(cell(r, 'folio')), 60);
    // Anti-duplicados: el mismo documento (folio y persona; sin folio, persona + fecha + total) ya está en la app.
    // Se parte del archivo nuevo: si su saldo es MENOR que lo pendiente, la diferencia se registra como abono/pago;
    // si es MAYOR, no se toca y se reporta; si es igual, «ya estaba».
    const prev = await one(`SELECT x.id, x.estado FROM ${d.table} x JOIN ${d.partes} p ON p.id=x.${d.parte} AND p.tenant_id=x.tenant_id
      WHERE x.tenant_id=:t AND x.estado<>'cancelada' AND LOWER(TRIM(p.nombre))=LOWER(TRIM(:n)) AND ${folioArch ? "LOWER(TRIM(COALESCE(x.folio,'')))=LOWER(TRIM(:fo))" : 'x.fecha=:f AND x.total=:to'} ORDER BY x.id LIMIT 1`,
      { t: req.tenant, n: nombre, fo: folioArch, f: fecha, to: total }, t);
    if (prev) {
      const pe = await pendienteDe(d, prev.id, req.tenant, t);
      const nuevoPend = E.toC(saldo != null ? saldo : total);
      if (saldo != null && nuevoPend < pe.pendiente) {
        await exec(`INSERT INTO ${d.pagos} (tenant_id,${d.fk},fecha,monto,nota,created_by) VALUES (:t,:id,:f,:m,'Actualizado al importar (el archivo trae menos saldo)',:u)`,
          { t: req.tenant, id: prev.id, f: hoy, m: (pe.pendiente - nuevoPend) / 100, u: req.user.id }, t);
        if (nuevoPend === 0) await exec(`UPDATE ${d.table} SET estado='pagada' WHERE id=:id AND tenant_id=:t`, { id: prev.id, t: req.tenant }, t);
        actualizados++; resultados.push({ renglon: i + 1, ok: true, actualizado: true, [d.nombre]: nombre, folio: folioArch, pendiente: nuevoPend / 100 });
      } else if (saldo != null && nuevoPend > pe.pendiente) { diferencias++; resultados.push({ renglon: i + 1, ok: false, motivo: 'diferencia', [d.nombre]: nombre, folio: folioArch }); }
      else { yaEstaban++; resultados.push({ renglon: i + 1, ok: false, motivo: 'ya_estaba', [d.nombre]: nombre, folio: folioArch }); }
      continue;
    }
    const body = { [d.nombre]: nombre, folio: cell(r, 'folio') === '' ? null : String(cell(r, 'folio')), fecha, total,
      vencimiento: excelDate(cell(r, 'vencimiento')) || undefined, dias_credito: map.dias != null && cell(r, 'dias') !== '' ? cell(r, 'dias') : undefined };
    await exec('SAVEPOINT fila', {}, t);
    const out = await crearDoc(d, req, body, t, 'importado').catch((e) => ({ status: 400, error: 'renglon_invalido', detalle: e.message }));
    if (out.error) { await exec('ROLLBACK TO SAVEPOINT fila', {}, t); resultados.push({ renglon: i + 1, ok: false, motivo: out.error }); continue; }
    if (saldo != null && saldo < total) {
      await exec(`INSERT INTO ${d.pagos} (tenant_id,${d.fk},fecha,monto,nota,created_by) VALUES (:t,:id,:f,:m,'Saldo inicial importado',:u)`,
        { t: req.tenant, id: out.row.id, f: fecha, m: Math.round((total - saldo) * 100) / 100, u: req.user.id }, t);
    }
    creados++; resultados.push({ renglon: i + 1, ok: true, [d.nombre]: nombre, folio: out.row.folio, pendiente: saldo != null ? saldo : total });
  }
  return { creados, actualizados, ya_estaban: yaEstaban, diferencias, resultados };
}
for (const key of Object.keys(DOC)) {
  api.post('/' + key + '/importar', importUpload.single('archivo'), async (req, res) => {
    const rows = await recibirArchivo(req, res); if (!rows) return;
    const out = await db.transaction((t) => importarDocs(key, req, rows, t));
    if (out.error) return res.status(400).json(out);
    audit(req, key + '_importadas', `${out.creados} de ${out.resultados.length}`);
    res.json(out);
  });
}


/* ── SICAR: importar sus reportes (PDF o Excel), historial y análisis ── */
const sicarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const PUBLIC_URL = String(process.env.FORZZA_PUBLIC_URL || 'https://aiagent.ringlypro.com/forzza/app').replace(/\/+$/, '');
/** PDF en un proceso aparte (ver pdf-child.js): renglones de celdas con su posición. */
function parsePdfRows(buf) {
  if (module.exports._pdfRows) return module.exports._pdfRows(buf);
  return new Promise((resolve) => {
    const { fork } = require('child_process');
    const c = fork(path.join(__dirname, 'pdf-child.js'), [], { env: {}, execArgv: ['--disallow-code-generation-from-strings', '--max-old-space-size=256'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let fin = false;
    const done = (r) => { if (fin) return; fin = true; clearTimeout(timer); try { c.kill('SIGKILL'); } catch (_) {} resolve(r); };
    const timer = setTimeout(() => done({ error: 'archivo_muy_lento' }), 25000);
    c.once('message', (m) => done(m && Array.isArray(m.pages) ? { pages: m.pages } : { error: (m && m.error) || 'pdf_ilegible' }));
    c.once('error', () => done({ error: 'pdf_ilegible' }));
    c.once('exit', () => done({ error: 'pdf_ilegible' }));
    c.send({ buf: buf.toString('base64') });
  });
}
const esImagen = (buf) => (buf[0] === 0xff && buf[1] === 0xd8) || buf.slice(1, 4).toString() === 'PNG' || buf.slice(0, 4).toString() === 'GIF8' || buf.slice(8, 12).toString() === 'WEBP' || /^ftyp(heic|heix|mif1)/.test(buf.slice(4, 12).toString());
/** Cualquier formato en que SICAR guarda un reporte -> páginas de celdas. Tipo por los primeros bytes. */
async function leerArchivoSicar(buf) {
  if (!buf || buf.length < 8) return { error: 'archivo_vacio' };
  if (buf.slice(0, 5).toString() === '%PDF-') return parsePdfRows(buf);
  if (esImagen(buf)) return { error: 'es_imagen' };
  const zip = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  const ole = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0; // .xls de Excel 97-2003
  const texto = !zip && !ole && !buf.slice(0, 4096).includes(0);
  if (!zip && !ole && !texto) return { error: 'formato_no_soportado' };
  const r = await parseSheet(buf, { todas: true, max: 30000 });
  if (r.error) return r;
  return { pages: S.desdeHoja(r.rows) };
}
const SICAR_AYUDA = {
  no_es_reporte_sicar: 'No reconocí el reporte. Sube uno de estos, tal como lo guarda SICAR: Créditos de Proveedores, Créditos a Clientes, Créditos por Periodo, General de Compras, General de Ventas o Abonos.',
  sin_detalle: 'En SICAR genera el reporte de créditos con "Tipo: Sí" (detalle de documentos) para importar folio por folio.',
  sin_columnas: 'Reconocí el reporte pero no encontré sus columnas. ¿Se editó el archivo? Súbelo tal como lo guarda SICAR.',
  formato_no_soportado: 'Sube el reporte en PDF o Excel, tal como lo guarda SICAR.',
  demasiados_renglones: 'El reporte es muy grande. Genéralo por periodos más cortos (por ejemplo, un trimestre).'
};
/** Un solo camino para revisar y aplicar: la revisión corre lo mismo y se deshace al final. */
async function correrSicar(req, rep, buf, nombre, { aplicar, origen }) {
  // Con el respaldo diario, los reportes sueltos contarían dos veces las mismas ventas y saldos.
  if (await one("SELECT 1 FROM fz_sicar_imports WHERE tenant_id=:t AND tipo='respaldo' AND resumen->>'estado'='listo' LIMIT 1", { t: req.tenant }))
    return { error: 'usa_respaldo', ayuda: 'Ya cargas el respaldo diario de SICAR (.sr), que trae todo: ventas, compras, créditos, abonos e inventario. Este reporte ya no hace falta; sube el respaldo más reciente.' };
  const meta = { archivo: str(nombre, 200) || null, sha256: crypto.createHash('sha256').update(buf).digest('hex'), origen, hoy: hoyMx() };
  const ctx = { exec, sel, one, tenant: req.tenant, user: req.user, waNumero, config };
  const ya = await one('SELECT id, created_at FROM fz_sicar_imports WHERE tenant_id=:t AND sha256=:h ORDER BY id DESC LIMIT 1', { t: req.tenant, h: meta.sha256 });
  const PREVIA = Symbol('previa');
  let out;
  try {
    out = await db.transaction(async (t) => {
      await exec('SELECT pg_advisory_xact_lock(hashtext(:k))', { k: 'forzza_sicar_' + req.tenant }, t); // una importación a la vez por empresa
      const r = await SI.aplicar(ctx, rep, meta, t);
      if (!aplicar) throw Object.assign(new Error('previa'), { [PREVIA]: r });
      return r;
    });
  } catch (e) { if (e && e[PREVIA]) out = { ...e[PREVIA], import_id: null }; else throw e; }
  out.aplicado = !!aplicar;
  out.archivo_ya_importado = ya ? ya.created_at : null;
  if (aplicar) audit(req, 'sicar_importado', `${rep.tipo} ${meta.archivo || ''} ${JSON.stringify(out.conteo)}`);
  return out;
}
async function importarSicar(req, res, { aplicar, origen }) {
  if (!req.file) return res.status(400).json({ error: 'falta_archivo' });
  const leido = await leerArchivoSicar(req.file.buffer);
  if (leido.error) return res.status(415).json({ error: leido.error, ayuda: SICAR_AYUDA[leido.error] });
  const rep = S.leer(leido.pages);
  if (rep.error) return res.status(400).json({ error: rep.error, tipo: rep.tipo || null, ayuda: SICAR_AYUDA[rep.error] || rep.ayuda });
  const out = await correrSicar(req, rep, req.file.buffer, nombreArchivo(req.file.originalname), { aplicar, origen });
  if (out.error) return res.status(409).json(out);
  res.json(out);
}
api.post('/sicar/importar', (req, res, next) => sicarUpload.single('archivo')(req, res, next), async (req, res) => {
  const aplicar = req.body && (req.body.aplicar === '1' || req.body.aplicar === 'true');
  return importarSicar(req, res, { aplicar, origen: 'manual' });
});
api.get('/sicar/importaciones', async (req, res) => {
  res.json(await sel(`SELECT i.id, i.tipo, i.archivo, i.origen, i.desde::text AS desde, i.hasta::text AS hasta, i.filas, i.cuadra, i.total_impreso, i.total_leido, i.resumen, i.created_at,
    u.email AS por FROM fz_sicar_imports i LEFT JOIN fz_users u ON u.id=i.created_by AND u.tenant_id=i.tenant_id WHERE i.tenant_id=:t ORDER BY i.id DESC LIMIT 100`, { t: req.tenant }));
});
/** Análisis de lo importado de SICAR. Solo documentos vigentes (V); las devoluciones restan. */
async function sicarResumenDe(tenant, query) {
  const req = { tenant, query: query || {} };
  const hoy = hoyMx();
  const desde = date(req.query.desde) || (Number(hoy.slice(0, 4)) - 1) + hoy.slice(4, 7) + '-01', hasta = date(req.query.hasta) || hoy;
  const vig = "(est='V' OR doc='DEV' OR tipo IN ('abono_cliente','abono_proveedor'))";
  const signo = "CASE WHEN doc='DEV' THEN -total ELSE total END";
  const meses = await sel(`SELECT to_char(fecha,'YYYY-MM') AS mes,
      SUM(CASE WHEN tipo='compra' AND (doc<>'GAS' OR doc IS NULL) THEN ${signo} ELSE 0 END) AS compras,
      SUM(CASE WHEN tipo='compra' AND doc='GAS' THEN total ELSE 0 END) AS gastos,
      SUM(CASE WHEN tipo='venta' THEN ${signo} ELSE 0 END) AS ventas,
      SUM(CASE WHEN tipo='abono_cliente' THEN total ELSE 0 END) AS cobrado
    FROM fz_sicar_docs WHERE tenant_id=:t AND fecha BETWEEN :d AND :h AND ${vig} GROUP BY 1 ORDER BY 1`, { t: req.tenant, d: desde, h: hasta });
  const top = (tipo, extra) => sel(`SELECT parte, SUM(${signo}) AS total, COUNT(*)::int AS n FROM fz_sicar_docs WHERE tenant_id=:t AND tipo=:ti AND fecha BETWEEN :d AND :h AND ${vig} ${extra || ''}
    GROUP BY parte ORDER BY 2 DESC LIMIT 15`, { t: req.tenant, ti: tipo, d: desde, h: hasta });
  const [proveedores, gastos, clientes] = await Promise.all([top('compra', "AND (doc<>'GAS' OR doc IS NULL)"), top('compra', "AND doc='GAS'"), top('venta')]);
  // La última foto de saldos de SICAR contra lo que dice la app.
  const st = await cargarEstado(req.tenant, hoy);
  const [fc, fp] = await Promise.all([fotoSicar(req.tenant, 'cxc'), fotoSicar(req.tenant, 'cxp')]);
  if (fc) fc.saldo_app = st.cxc.reduce((a, x) => a + x.pendiente, 0);
  if (fp) fp.saldo_app = st.cxp.reduce((a, x) => a + x.pendiente, 0);
  const c = (rows, keys) => rows.map((r) => { const o = { ...r }; for (const k of keys) o[k] = E.toC(r[k]); return o; });
  const [ult] = await sel('SELECT MAX(created_at) AS u FROM fz_sicar_imports WHERE tenant_id=:t', { t: req.tenant });
  // Margen (Utilidades por Ventas): las notas de crédito restan venta y utilidad.
  const sg = (k) => `SUM(CASE WHEN doc='NC' THEN -${k} ELSE ${k} END)`;
  const margenMes = await sel(`SELECT to_char(fecha,'YYYY-MM') AS mes, ${sg('total')} AS venta, ${sg('costo')} AS costo, ${sg('utilidad')} AS utilidad
    FROM fz_sicar_docs WHERE tenant_id=:t AND tipo='utilidad' AND fecha BETWEEN :d AND :h GROUP BY 1 ORDER BY 1`, { t: req.tenant, d: desde, h: hasta });
  const margenCli = await sel(`SELECT parte, ${sg('total')} AS venta, ${sg('utilidad')} AS utilidad FROM fz_sicar_docs WHERE tenant_id=:t AND tipo='utilidad' AND fecha BETWEEN :d AND :h
    GROUP BY parte ORDER BY 3 DESC LIMIT 15`, { t: req.tenant, d: desde, h: hasta });
  const foto = async (tipo) => one(`SELECT id, created_at, desde::text AS desde, hasta::text AS hasta, cuadra, resumen FROM fz_sicar_imports WHERE tenant_id=:t AND tipo=:ti ORDER BY id DESC LIMIT 1`, { t: req.tenant, ti: tipo });
  const [fi, fu, fa] = await Promise.all([foto('inventario'), foto('inventario_utilidad'), foto('utilidades_articulos')]);
  let inventario = null, articulos = null;
  if (fi || fu) {
    const ultInv = fi && (!fu || fi.id > fu.id) ? fi : fu;
    const [tot] = await sel(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE existencia > 0)::int AS con_existencia, COALESCE(SUM(total),0) AS valor,
      COALESCE(SUM(existencia * precio_c),0) AS costo, COALESCE(SUM(utilidad),0) AS utilidad FROM fz_sicar_articulos WHERE tenant_id=:t AND import_id=:i`, { t: req.tenant, i: ultInv.id });
    const top = await sel(`SELECT clave, descripcion, existencia, COALESCE(total, existencia * precio_c) AS valor FROM fz_sicar_articulos WHERE tenant_id=:t AND import_id=:i
      ORDER BY 4 DESC NULLS LAST LIMIT 10`, { t: req.tenant, i: ultInv.id });
    inventario = { tipo: ultInv === fi ? 'inventario' : 'inventario_utilidad', fecha: ultInv.created_at, articulos: tot.n, con_existencia: tot.con_existencia,
      valor: ultInv === fi ? E.toC(tot.valor) : E.toC(tot.costo), utilidad_potencial: ultInv === fu ? E.toC(tot.utilidad) : null,
      base: ultInv === fi ? ((fi.resumen && fi.resumen.base) || null) : 'precio de compra', top: c(top, ['valor']) };
  }
  if (fa) {
    const art = await sel(`SELECT clave, MAX(descripcion) AS descripcion, SUM(cantidad) AS cantidad, SUM(venta) AS venta, SUM(utilidad) AS utilidad FROM fz_sicar_articulos
      WHERE tenant_id=:t AND import_id=:i GROUP BY clave ORDER BY 5 DESC`, { t: req.tenant, i: fa.id });
    articulos = { fecha: fa.created_at, desde: fa.desde, hasta: fa.hasta, total: art.length, mejores: c(art.slice(0, 10), ['venta', 'utilidad']),
      perdida: c(art.filter((x) => Number(x.utilidad) < 0).slice(-10).reverse(), ['venta', 'utilidad']) };
  }
  const margenTot = margenMes.reduce((a, m) => ({ venta: a.venta + E.toC(m.venta), utilidad: a.utilidad + E.toC(m.utilidad) }), { venta: 0, utilidad: 0 });
  return ({ desde, hasta, meses: c(meses, ['compras', 'gastos', 'ventas', 'cobrado']), proveedores: c(proveedores, ['total']), gastos: c(gastos, ['total']), clientes: c(clientes, ['total']),
    conciliacion: { cxc: fc, cxp: fp }, ultima_importacion: ult.u,
    margen: margenMes.length ? { venta: margenTot.venta, utilidad: margenTot.utilidad, pct: margenTot.venta ? Math.round((margenTot.utilidad / margenTot.venta) * 1000) / 10 : null,
      meses: c(margenMes, ['venta', 'costo', 'utilidad']), clientes: c(margenCli, ['venta', 'utilidad']) } : null,
    inventario, articulos });
}
api.get('/sicar/resumen', async (req, res) => res.json(await sicarResumenDe(req.tenant, req.query)));

/* ── Respaldo de SICAR (.sr): la base completa, todos los días ─────────── */
// El archivo pesa ~30 MB y crece; Cloudflare corta a 100 MB. Se lee en un hilo aparte y se aplica en
// segundo plano (la página pregunta cada pocos segundos): el proxy corta a ~100 s.
const RESPALDO_MB = 95;
const respaldoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: RESPALDO_MB * 1024 * 1024, files: 1 } });
const RESPALDO_AYUDA = {
  no_es_respaldo: 'Este archivo no es un respaldo de SICAR. Sube el archivo que termina en .sr, tal como lo guarda SICAR (Procesos → Respaldos → Respaldar).',
  respaldo_danado: 'El respaldo está dañado o incompleto (quizá no terminó de copiarse). Haz un respaldo nuevo en SICAR y súbelo otra vez.',
  respaldo_incompleto: 'El respaldo no trae todas las tablas que dice traer (puede haberse cortado al copiarlo). Haz un respaldo nuevo en SICAR y súbelo otra vez.',
  respaldo_muy_grande: 'El respaldo es demasiado grande para leerlo. Avísanos para revisarlo.',
  otra_empresa: 'Este respaldo es de otra empresa en SICAR. Sube el respaldo de tu empresa.',
  mas_viejo: 'Ya se cargó un respaldo más reciente. Sube el del día de hoy.',
  interrumpido: 'La carga se interrumpió (el servidor se reinició). Vuelve a subir el respaldo; nada se duplica.',
  error: 'No se pudo guardar el respaldo en este momento. Vuelve a subirlo en unos minutos; nada se duplica.'
};
function leerRespaldoEnHilo(buf) {
  if (module.exports._leerRespaldo) return module.exports._leerRespaldo(buf);
  const { Worker } = require('worker_threads');
  return new Promise((resolve) => {
    const w = new Worker(path.join(__dirname, 'respaldo-worker.js'), { workerData: { buf, hoy: hoyMx() }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    let fin = false;
    const done = (r) => { if (fin) return; fin = true; clearTimeout(timer); w.terminate().catch(() => {}); resolve(r); };
    const timer = setTimeout(() => done({ error: 'respaldo_danado' }), 180000);
    w.once('message', done);
    w.once('error', () => done({ error: 'respaldo_danado' }));
    w.once('exit', () => done({ error: 'respaldo_danado' }));
  });
}
async function procesarRespaldo(req, importId, buf, meta) {
  const marca = (r) => exec("UPDATE fz_sicar_imports SET resumen=:r, filas=:f, hasta=:h, cuadra=:c WHERE id=:i AND tenant_id=:t",
    { r: JSON.stringify(r), f: r.filas || 0, h: r.fecha_respaldo || null, c: r.estado === 'listo', i: importId, t: req.tenant });
  try {
    const d = await leerRespaldoEnHilo(buf);
    if (d.error) { await marca({ estado: 'error', error: d.error, tablas: d.tablas || null }); return; }
    const prev = await one("SELECT resumen FROM fz_sicar_imports WHERE tenant_id=:t AND tipo='respaldo' AND resumen->>'estado'='listo' ORDER BY id DESC LIMIT 1", { t: req.tenant });
    if (prev && prev.resumen.empresa && d.empresa && prev.resumen.empresa !== d.empresa) { await marca({ estado: 'error', error: 'otra_empresa', empresa: d.empresa }); return; }
    if (prev && prev.resumen.fecha_respaldo && d.fecha && d.fecha < prev.resumen.fecha_respaldo) { await marca({ estado: 'error', error: 'mas_viejo', fecha_respaldo: d.fecha }); return; }
    const ctx = { exec, sel, tenant: req.tenant, user: req.user, waNumero, importId };
    const conteo = await db.transaction((t) => SR.aplicar(ctx, d.plan, { ...meta, fecha: d.fecha }, t));
    const tot = d.plan.totales;
    await marca({ estado: 'listo', empresa: d.empresa, fecha_respaldo: d.fecha, version: d.version, conteo, totales: tot, filas: d.plan.docs.length,
      tablas: d.cuadra.length, terminado: new Date().toISOString() });
    audit(req, 'sicar_respaldo', `${meta.archivo || ''} ${d.fecha}: ${JSON.stringify(conteo)}`);
    // Candado de cobranza: compara las notas y abonos contra el respaldo anterior y avisa lo que cambió.
    try { await MR.revisarCambios(req.tenant); } catch (e) { console.error('[forzza] candado', e && e.message); }
  } catch (e) {
    console.error('[forzza] respaldo', e && e.message);
    await marca({ estado: 'error', error: 'error' }).catch(() => {});
  }
}
api.post('/sicar/respaldo', (req, res, next) => respaldoUpload.single('archivo')(req, res, (e) => (e ? res.status(413).json({ error: 'archivo_muy_grande', ayuda: `El archivo pasa de ${RESPALDO_MB} MB. Avísanos para revisarlo.` }) : next())), async (req, res) => {
  const f = req.file;
  if (!f || !f.buffer || f.buffer.length < 100) return res.status(400).json({ error: 'falta_archivo' });
  if (f.buffer.readUInt32LE(0) !== 0x04034b50) return res.status(415).json({ error: 'no_es_respaldo', ayuda: RESPALDO_AYUDA.no_es_respaldo });
  const sha = crypto.createHash('sha256').update(f.buffer).digest('hex');
  const ya = await one("SELECT id FROM fz_sicar_imports WHERE tenant_id=:t AND tipo='respaldo' AND sha256=:h AND resumen->>'estado' IN ('listo','procesando') ORDER BY id DESC LIMIT 1", { t: req.tenant, h: sha });
  if (ya) return res.status(200).json({ id: ya.id, ya_estaba: true });
  const corriendo = await one("SELECT id FROM fz_sicar_imports WHERE tenant_id=:t AND tipo='respaldo' AND resumen->>'estado'='procesando' AND created_at > NOW() - INTERVAL '15 minutes' LIMIT 1", { t: req.tenant });
  if (corriendo) return res.status(409).json({ error: 'en_proceso', id: corriendo.id, ayuda: 'Ya se está cargando un respaldo. Espera a que termine.' });
  const archivo = str(nombreArchivo(f.originalname), 200) || 'respaldo.sr';
  const [r] = await exec(`INSERT INTO fz_sicar_imports (tenant_id,tipo,archivo,sha256,origen,filas,resumen,created_by) VALUES (:t,'respaldo',:a,:h,'manual',0,:r,:u) RETURNING id`,
    { t: req.tenant, a: archivo, h: sha, r: JSON.stringify({ estado: 'procesando' }), u: req.user.id });
  const id = r[0].id;
  res.status(202).json({ id, estado: 'procesando' });
  const buf = f.buffer; req.file = null;
  setImmediate(() => procesarRespaldo(req, id, buf, { archivo, sha256: sha }));
});
api.get('/sicar/respaldo/:id', async (req, res) => {
  const id = intId(req.params.id);
  const r = id && (await one("SELECT id, archivo, created_at, resumen FROM fz_sicar_imports WHERE id=:id AND tenant_id=:t AND tipo='respaldo'", { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found' });
  const z = r.resumen || {};
  if (z.estado === 'procesando' && new Date(r.created_at) < Date.now() - 15 * 60000) Object.assign(z, { estado: 'error', error: 'interrumpido' });
  res.json({ id: r.id, archivo: r.archivo, creado: r.created_at, ...z, ayuda: z.estado === 'error' ? RESPALDO_AYUDA[z.error] || RESPALDO_AYUDA.error : null });
});

/* ── Subir archivos: todos juntos, cada uno se reconoce solo (como app.synthexsai.com) ── */
const cargarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 12 } });
const TIPO_LBL = { banco: 'Estado de cuenta', cxc: 'Cuentas por cobrar', cxp: 'Cuentas por pagar' };
const PREVIA_CARGA = Symbol('previa_carga');
/** Corre fn(t) en una transacción; en vista previa la deshace al final y devuelve lo mismo. */
async function enTransaccion(aplicar, fn) {
  try {
    return await db.transaction(async (t) => { const r = await fn(t); if (!aplicar && !r.error) throw Object.assign(new Error('previa'), { [PREVIA_CARGA]: r }); return r; });
  } catch (e) { if (e && e[PREVIA_CARGA]) return e[PREVIA_CARGA]; throw e; }
}
/** Qué es este archivo (sin tocar la base). PDF/Excel de SICAR primero; luego estado de cuenta o lista. */
async function clasificarArchivo(buf, nombre, cuentas) {
  const leido = await leerArchivoSicar(buf);
  if (leido.error) return { estado: 'rechazado', motivo: ERR_CARGA[leido.error] || SICAR_AYUDA[leido.error] || MSG_ARCHIVO_RARO };
  if (!(leido.pages || []).some((p) => (p || []).length)) return { estado: 'rechazado', motivo: 'El PDF no tiene texto (parece escaneado o una foto). Descarga el reporte original desde SICAR o desde la banca en línea.' };
  const rep = S.leer(leido.pages);
  if (!rep.error) return { tipo: 'sicar', sicar_tipo: rep.tipo, nombre: rep.nombre, estado: 'auto', por_que: ['título y columnas de SICAR: ' + rep.nombre], _rep: rep, _buf: buf };
  if (rep.error !== 'no_es_reporte_sicar') return { tipo: 'sicar', sicar_tipo: rep.tipo, nombre: S.NOMBRES[rep.tipo] || 'Reporte de SICAR', estado: 'rechazado', motivo: SICAR_AYUDA[rep.error] || rep.ayuda || MSG_ARCHIVO_RARO };
  if (buf.slice(0, 5).toString() === '%PDF-') {
    // Estado de cuenta en PDF (BBVA, HSBC), tal como lo entrega el banco.
    const ec = BP.leer(leido.pages);
    if (ec.error) return { estado: 'rechazado', motivo: 'Este PDF no es un reporte de SICAR ni un estado de cuenta que sepamos leer (por ahora BBVA y HSBC). Para otro banco, descárgalo en Excel o CSV desde la banca en línea.' };
    const rows = BP.aRenglones(ec);
    const c = CG.elegirCuenta(`${nombre} cuenta ${ec.cuenta || ''} ${ec.banco}`, [], cuentas);
    const dmy = (f) => f.split('-').reverse().join('/');
    const por_que = [`del ${dmy(ec.desde)} al ${dmy(ec.hasta)}`, `${ec.movimientos.length} movimientos`];
    if (ec.cuadra) por_que.push('cuadra con el saldo final del banco');
    if (c.por_que) por_que.push('la cuenta ' + c.por_que);
    const motivo = !ec.cuadra ? 'El estado de cuenta no cuadra (' + ec.problemas.join('; ') + '). Revisa que el PDF esté completo antes de cargarlo.'
      : !c.cuenta_id ? 'Es un estado de cuenta, pero no hay ninguna cuenta de banco dada de alta. Agrégala en Bancos.'
      : !c.seguro ? 'Es un estado de cuenta: confirma a qué cuenta pertenece (no se adivina).' : null;
    return { tipo: 'banco', nombre: ec.nombre, estado: ec.cuadra && c.seguro ? 'auto' : 'revisar', motivo, por_que, cuenta_id: c.cuenta_id || null, candidatas: c.candidatas || [], _rows: rows,
      estado_cuenta: { banco: ec.banco, cuenta: ec.cuenta ? '··' + ec.terminacion : null, desde: ec.desde, hasta: ec.hasta, saldo_inicial: ec.saldo_inicial, saldo_final: ec.saldo_final, cuadra: ec.cuadra, problemas: ec.problemas } };
  }
  const p = await parseSheet(buf);
  if (p.error) return { estado: 'rechazado', motivo: ERR_CARGA[p.error] || MSG_ARCHIVO_RARO };
  const c = CG.clasificarTabla(p.rows, nombre, cuentas);
  return { tipo: c.tipo, nombre: TIPO_LBL[c.tipo] || null, estado: c.estado, motivo: c.motivo, por_que: c.por_que || [], cuenta_id: c.cuenta_id || null, candidatas: c.candidatas || [], _rows: p.rows };
}
api.post('/cargar', (req, res, next) => cargarUpload.array('archivos', 12)(req, res, (e) => (e ? res.status(413).json({ error: e.code === 'LIMIT_FILE_SIZE' ? 'archivo_muy_grande' : 'demasiados_archivos' }) : next())), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'falta_archivo' });
  const aplicar = !(req.body && req.body.aplicar === '0');
  let decisiones = {};
  try { decisiones = JSON.parse((req.body && req.body.decisiones) || '{}') || {}; } catch (_) { decisiones = {}; }
  const cuentas = await sel('SELECT id, nombre, banco, terminacion, active FROM fz_cuentas WHERE tenant_id=:t ORDER BY incluir DESC, nombre', { t: req.tenant });
  const items = [], vistos = new Set();
  for (let i = 0; i < files.length; i++) {
    const f = files[i], nombre = str(nombreArchivo(f.originalname), 200) || 'archivo';
    const it = { i, archivo: nombre };
    items.push(it);
    const h = crypto.createHash('sha256').update(f.buffer).digest('hex');
    if (vistos.has(h)) { Object.assign(it, { estado: 'repetido', motivo: 'Es el mismo archivo que otro de esta carga: se lee una sola vez.' }); continue; }
    vistos.add(h);
    const dec = decisiones[String(i)] && typeof decisiones[String(i)] === 'object' ? decisiones[String(i)] : null;
    if (dec && dec.omitir) { Object.assign(it, { estado: 'omitido' }); continue; }
    try { Object.assign(it, await clasificarArchivo(f.buffer, nombre, cuentas)); }
    catch (e) { console.error('[forzza] clasificar', nombre, e && e.message); Object.assign(it, { estado: 'rechazado', motivo: MSG_ARCHIVO_RARO }); continue; }
    if (it.estado === 'rechazado') continue;
    if (dec && ['banco', 'cxc', 'cxp'].includes(dec.tipo)) {
      if (dec.tipo === 'banco' && !(cuentas.some((x) => x.id === intId(dec.cuenta_id)))) { Object.assign(it, { estado: 'revisar', motivo: 'Elige la cuenta.' }); continue; }
      Object.assign(it, { tipo: dec.tipo, nombre: TIPO_LBL[dec.tipo], estado: 'auto', motivo: null, cuenta_id: dec.tipo === 'banco' ? intId(dec.cuenta_id) : null, por_que: (it.por_que || []).concat('confirmado por ti') });
    }
  }
  // Aplicar lo claro, en orden: saldos de SICAR, historial, listas, bancos.
  for (const it of items.filter((x) => x.estado === 'auto').sort((a, b) => CG.orden(a) - CG.orden(b) || a.i - b.i)) {
    try {
      if (it.tipo === 'sicar') {
        const r = await correrSicar(req, it._rep, it._buf, it.archivo, { aplicar, origen: 'manual' });
        if (r.error) { Object.assign(it, { estado: 'rechazado', motivo: r.ayuda }); continue; }
        it.resultado = { conteo: r.conteo, cuadra: r.cuadra, total_impreso: r.total_impreso, total_leido: r.total_leido, n_errores: r.n_errores, filtros: r.filtros, archivo_ya_importado: r.archivo_ya_importado };
      } else if (it.tipo === 'banco') {
        const cta = cuentas.find((x) => x.id === it.cuenta_id);
        const r = await enTransaccion(aplicar, (t) => importarBanco(req, cta, it._rows, { actualizar: true, soloSiMasNuevo: true }, t));
        if (r.error) { Object.assign(it, { estado: 'rechazado', motivo: r.ayuda || MSG_ARCHIVO_RARO }); continue; }
        it.cuenta = cta.nombre;
        it.resultado = { creados: r.creados, conciliados: r.conciliados, duplicados: r.duplicados, otro_formato: r.ya_estaban_otro_formato, no_leidos: r.resultados.filter((x) => !x.ok && x.motivo !== 'ya_estaba').length, saldo_actualizado: r.saldo_actualizado };
        if (aplicar) audit(req, 'movimientos_importados', `${cta.nombre}: ${r.creados} nuevos, ${r.conciliados} conciliados, ${r.duplicados} repetidos (carga)`);
      } else {
        const r = await enTransaccion(aplicar, (t) => importarDocs(it.tipo, req, it._rows, t));
        if (r.error) { Object.assign(it, { estado: 'rechazado', motivo: r.ayuda || MSG_ARCHIVO_RARO }); continue; }
        it.resultado = { creados: r.creados, actualizados: r.actualizados, ya_estaban: r.ya_estaban, diferencias: r.diferencias, no_leidos: r.resultados.filter((x) => !x.ok && !['ya_estaba', 'diferencia'].includes(x.motivo)).length };
        if (aplicar) audit(req, it.tipo + '_importadas', `${r.creados} de ${r.resultados.length} (carga)`);
      }
      it.estado = aplicar ? 'cargado' : 'listo';
    } catch (e) {
      console.error('[forzza] cargar', it.archivo, e && e.message);
      Object.assign(it, { estado: 'error', motivo: 'Este archivo no se pudo guardar en este momento. Vuelve a subirlo en unos minutos; los demás archivos no se afectan y nada se duplica.' });
    }
  }
  res.json({ aplicado: aplicar, archivos: items.map(({ _rep, _buf, _rows, ...x }) => x) });
});
/** multer entrega el nombre como latin1: «Créditos.pdf» llegaba como «CrÃ©ditos.pdf». Se recupera el UTF-8. */
function nombreArchivo(n) {
  const s = String(n || '');
  try { const u = Buffer.from(s, 'latin1').toString('utf8'); return /\uFFFD/.test(u) ? s : u; } catch (_) { return s; }
}
const MSG_ARCHIVO_RARO = 'No pudimos leer este archivo. Puede estar dañado, protegido con contraseña o editado. Descárgalo de nuevo desde SICAR o desde la banca en línea y súbelo tal cual, sin abrirlo ni modificarlo.';
const ERR_CARGA = { archivo_ilegible: MSG_ARCHIVO_RARO, archivo_muy_lento: 'Este archivo tardó demasiado en leerse. Vuelve a subirlo solo; si se repite, genéralo por un periodo más corto (por ejemplo, un mes).',
  formato_no_soportado: 'Este tipo de archivo no se puede leer. Sube el reporte de SICAR en PDF o Excel, o el estado de cuenta en PDF (BBVA, HSBC), Excel o CSV.', archivo_vacio: 'El archivo está vacío. Descárgalo de nuevo y vuelve a subirlo.',
  es_imagen: 'Este archivo es una foto o imagen. Sube el reporte original en PDF o Excel tal como lo descargas de SICAR o de la banca en línea (una foto o captura de pantalla no se puede leer).',
  pdf_ilegible: 'No pudimos leer este PDF. Puede estar dañado o protegido con contraseña. Descárgalo de nuevo desde SICAR o la banca en línea y súbelo tal cual.', demasiados_renglones: 'El archivo es muy grande. Genéralo por periodos más cortos (por ejemplo, un trimestre).' };
/** Qué se ha cargado y cuándo, para la lista "Qué descargar". */
api.get('/cargar/estado', async (req, res) => {
  const sicar = await sel('SELECT tipo, MAX(created_at) AS ultima, MAX(hasta)::text AS hasta FROM fz_sicar_imports WHERE tenant_id=:t GROUP BY tipo', { t: req.tenant });
  const bancos = await sel(`SELECT c.id, c.nombre, c.terminacion, MAX(m.fecha)::text AS hasta FROM fz_cuentas c LEFT JOIN fz_movimientos m ON m.cuenta_id=c.id AND m.tenant_id=c.tenant_id AND m.origen='importado'
    WHERE c.tenant_id=:t AND c.active GROUP BY c.id, c.nombre, c.terminacion ORDER BY c.nombre`, { t: req.tenant });
  res.json({ sicar, bancos, hoy: hoyMx() });
});
/* ── usuarios ────────────────────────────────────────────────────────── */
// Áreas de trabajo (El Marcador): solo valores conocidos; el resto se descarta.
const areasDe = (v) => '{' + [...new Set((Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter((x) => MK.AREAS[x]))].join(',') + '}';
api.get('/usuarios', async (req, res) => {
  // Todos ven la lista (para elegir aprobador en Ajustes); solo admin la edita.
  res.json(await sel('SELECT id,email,name,phone,role,must_change,active,last_login,areas FROM fz_users WHERE tenant_id=:t ORDER BY role, email', { t: req.tenant }));
});
api.post('/usuarios', adminOnly, async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'rol_invalido' });
  if (b.role === 'director' && req.user.role !== 'owner') return res.status(403).json({ error: 'solo_dueno' });
  if (email === OWNER_EMAIL) return res.status(409).json({ error: 'reservado' });
  const pw = tempPassword();
  const [r] = await exec(`INSERT INTO fz_users (tenant_id,email,name,phone,role,password_hash,must_change,areas) VALUES (:t,:e,:n,:p,:r,:h,TRUE,CAST(:ar AS text[]))
    ON CONFLICT DO NOTHING RETURNING id,email,name,role,areas`, { t: req.tenant, e: email, n: strOrNull(b.name, 160), p: strOrNull(b.phone, 40), r: b.role, h: await bcrypt.hash(pw, 12), ar: areasDe(b.areas) });
  if (!r.length) return res.status(409).json({ error: 'ya_existe' });
  audit(req, 'usuario_created', email);
  res.status(201).json({ ...r[0], password_temporal: pw });
});
api.patch('/usuarios/:id', adminOnly, async (req, res) => {
  const id = intId(req.params.id), u = id && (await own('fz_users', id, req.tenant));
  if (!u || u.role === 'owner' || u.id === req.user.id) return res.status(404).json({ error: 'not_found' });
  if (u.role === 'director' && req.user.role !== 'owner') return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  if (b.reset) {
    const pw = tempPassword();
    await exec('UPDATE fz_users SET password_hash=:h, must_change=TRUE WHERE id=:id AND tenant_id=:t', { h: await bcrypt.hash(pw, 12), id, t: req.tenant });
    audit(req, 'usuario_reset', u.email);
    return res.json({ ok: true, password_temporal: pw });
  }
  const role = ROLES.includes(b.role) && (b.role !== 'director' || req.user.role === 'owner') ? b.role : u.role;
  const active = b.active === undefined ? u.active : !!b.active;
  await exec('UPDATE fz_users SET role=:r, active=:a WHERE id=:id AND tenant_id=:t', { r: role, a: active, id, t: req.tenant });
  if (b.areas !== undefined) await exec('UPDATE fz_users SET areas=CAST(:ar AS text[]) WHERE id=:id AND tenant_id=:t', { ar: areasDe(b.areas), id, t: req.tenant });
  // Quien deja de poder aprobar deja de ser el aprobador.
  if (!active || role === 'contador') await exec('UPDATE fz_config SET aprobador_user_id=NULL WHERE tenant_id=:t AND aprobador_user_id=:id', { t: req.tenant, id });
  audit(req, 'usuario_updated', u.email);
  res.json({ ok: true });
});
api.get('/actividad', adminOnly, async (req, res) => {
  res.json(await sel('SELECT action,detail,user_email,created_at FROM fz_activity WHERE tenant_id=:t ORDER BY id DESC LIMIT 200', { t: req.tenant }));
});

/* ── REPORTES: Departamento de Inteligencia de Datos (src/reportes.js) ──────────────────────── */
const RP = require('./reportes');
const repUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 5 } });
const REP_DIA = () => Math.max(1, Number(process.env.FORZZA_REPORTES_DIA) || 40);
/* Cupo: REP_MES reportes incluidos por empresa cada mes calendario (hora de Monterrey). Arriba de eso
 * se usan reportes extra comprados por adelantado con Stripe (USD 1 c/u). Un reporte que falla no
 * cuenta ni gasta crédito; uno borrado SÍ cuenta (si no, borrar y volver a pedir saltaría el cupo). */
const REP_MES = () => Math.max(1, Number(process.env.FORZZA_REPORTES_MES) || 100);
const REP_PRECIO_CENTS = () => Math.max(1, Math.round((Number(process.env.FORZZA_REPORTE_EXTRA_USD) || 1) * 100));
const REP_PAQUETES = [10, 25, 50, 100];
const INICIO_MES = "date_trunc('month', NOW() AT TIME ZONE 'America/Monterrey') AT TIME ZONE 'America/Monterrey'";
async function cupoDe(tenant, t) {
  const r = await one(`SELECT
      (SELECT COUNT(*)::int FROM fz_reportes WHERE tenant_id=:t AND NOT usa_credito AND estado<>'error' AND created_at >= ${INICIO_MES}) AS usados,
      (SELECT COALESCE(SUM(cantidad),0)::int FROM fz_rep_compras WHERE tenant_id=:t AND estado='pagado') AS comprados,
      (SELECT COUNT(*)::int FROM fz_reportes WHERE tenant_id=:t AND usa_credito AND estado<>'error') AS creditos_usados,
      to_char(NOW() AT TIME ZONE 'America/Monterrey', 'YYYY-MM') AS mes`, { t: tenant }, t);
  const incluidos = REP_MES(), restantes = Math.max(0, incluidos - r.usados), creditos = Math.max(0, r.comprados - r.creditos_usados);
  return { mes: r.mes, incluidos, usados: r.usados, restantes_mes: restantes, creditos, disponibles: restantes + creditos, precio_extra_usd: REP_PRECIO_CENTS() / 100, paquetes: REP_PAQUETES };
}
/** Aparta el cupo y crea el reporte en UNA transacción con candado por empresa: dos clics al mismo tiempo no pasan el límite. */
async function apartarReporte(req, res, campos) {
  return db.transaction(async (t) => {
    await exec("SELECT pg_advisory_xact_lock(hashtext('fz_rep_cupo'), :t)", { t: req.tenant }, t);
    const c = await cupoDe(req.tenant, t);
    if (!c.disponibles) {
      res.status(402).json({ error: 'sin_cupo', cupo: c, ayuda: `Ya usaste los ${c.incluidos} reportes incluidos de este mes. Compra reportes extra (USD ${c.precio_extra_usd} cada uno) o espera al próximo mes.` });
      return null;
    }
    const usa = c.restantes_mes === 0;
    const [[r]] = await exec(`INSERT INTO fz_reportes (tenant_id,raiz_id,padre_id,version,titulo,peticion,archivo_ids,incluir_bancos,fuentes,created_by,usa_credito)
      VALUES (:t,:raiz,:padre,:v,:ti,:p,:ids::int[],:b,:f::jsonb,:u,:uc) RETURNING id`,
      { t: req.tenant, raiz: campos.raiz || null, padre: campos.padre || null, v: campos.version || 1, ti: campos.titulo || null, p: campos.peticion, ids: '{' + (campos.ids || []).join(',') + '}', b: !!campos.bancos, f: JSON.stringify(campos.fuentes), u: req.user.id, uc: usa }, t);
    if (!campos.raiz) await exec('UPDATE fz_reportes SET raiz_id=id WHERE id=:id', { id: r.id }, t);
    return { id: r.id, usa_credito: usa };
  });
}
/** Revisa con Stripe las compras pendientes de esta empresa (cubre a quien pagó y cerró la pestaña). */
async function confirmarCompras(tenant) {
  const key = process.env.STRIPE_SECRET_KEY;
  const pend = await sel("SELECT id, cantidad, monto_cents, stripe_session_id FROM fz_rep_compras WHERE tenant_id=:t AND estado='pendiente' AND stripe_session_id IS NOT NULL AND created_at > NOW() - INTERVAL '7 days'", { t: tenant });
  if (!pend.length || !key) return [];
  const stripe = module.exports._stripe || require('stripe')(key);
  const pagadas = [];
  for (const c of pend) {
    try {
      const ss = await stripe.checkout.sessions.retrieve(c.stripe_session_id);
      const m = ss.metadata || {};
      const mio = m.kind === 'forzza_reportes' && String(m.tenant_id) === String(tenant) && Number(m.cantidad) === c.cantidad && Number(ss.amount_total) === c.monto_cents && String(ss.currency).toLowerCase() === 'usd';
      if (ss.payment_status === 'paid' && mio) {
        const [u] = await exec("UPDATE fz_rep_compras SET estado='pagado', pagado_at=NOW() WHERE id=:id AND tenant_id=:t AND estado='pendiente' RETURNING cantidad", { id: c.id, t: tenant });
        if (u.length) pagadas.push(u[0].cantidad);
      } else if (ss.status === 'expired') await exec("UPDATE fz_rep_compras SET estado='cancelado' WHERE id=:id AND tenant_id=:t AND estado='pendiente'", { id: c.id, t: tenant });
    } catch (e) { console.error('[forzza] confirmar compra', c.id, e && e.message); }
  }
  return pagadas;
}
const MSG_REP = {
  sin_tabla: 'No encontré una tabla en este archivo. Funciona mejor con un Excel o CSV que tenga una fila de encabezados (por ejemplo Fecha, Cliente, Total) y los datos debajo.',
  sin_texto: 'Este PDF no tiene texto (parece escaneado o una foto). Súbelo en Excel o como el PDF original.'
};
/** Lee un archivo cualquiera (Excel, CSV o PDF) y devuelve su tabla, o un mensaje claro. */
async function leerTablaReporte(buf) {
  if (!buf || buf.length < 8) return { error: ERR_CARGA.archivo_vacio };
  if (buf.slice(0, 5).toString() === '%PDF-') {
    const p = await parsePdfRows(buf);
    if (p.error) return { error: ERR_CARGA[p.error] || ERR_CARGA.pdf_ilegible };
    const t = RP.tablaDesdePdf(p.pages);
    return t.error ? { error: MSG_REP[t.error] || MSG_ARCHIVO_RARO } : { tabla: t, formato: 'pdf' };
  }
  if (esImagen(buf)) return { error: ERR_CARGA.es_imagen };
  const p = await parseSheet(buf, { todas: true, max: 20000 });
  if (p.error) return { error: ERR_CARGA[p.error] || MSG_ARCHIVO_RARO };
  const t = RP.tablaDesdeFilas(p.rows);
  return t.error ? { error: MSG_REP[t.error] || MSG_ARCHIVO_RARO } : { tabla: t, formato: buf[0] === 0x50 || buf[0] === 0xd0 ? 'excel' : 'csv' };
}
api.post('/reportes/archivos', (req, res, next) => repUpload.array('archivos', 5)(req, res, (e) => (e ? res.status(413).json({ error: e.code === 'LIMIT_FILE_SIZE' ? 'archivo_muy_grande' : 'demasiados_archivos', ayuda: e.code === 'LIMIT_FILE_SIZE' ? undefined : 'Sube máximo 5 archivos a la vez.' }) : next())), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'falta_archivo', ayuda: 'Elige un archivo de Excel, CSV o PDF.' });
  const out = [];
  for (const f of files) {
    const nombre = str(nombreArchivo(f.originalname), 200) || 'archivo';
    let r; try { r = await leerTablaReporte(f.buffer); } catch (e) { console.error('[forzza] reporte archivo', e && e.message); r = { error: MSG_ARCHIVO_RARO }; }
    if (r.error) { out.push({ archivo: nombre, ok: false, motivo: r.error }); continue; }
    const t = r.tabla;
    const sha = crypto.createHash('sha256').update(f.buffer).digest('hex'), firma = firmaCols(t.columnas);
    // 1) El mismo archivo otra vez: se usa el que ya estaba (nada se duplica).
    const igual = await one('SELECT id, nombre, renglones, columnas, notas FROM fz_rep_archivos WHERE tenant_id=:t AND sha256=:h AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { t: req.tenant, h: sha });
    if (igual) { out.push({ archivo: nombre, ok: true, id: igual.id, renglones: igual.renglones, columnas: igual.columnas, ya_estaba: true, notas: [`Este archivo ya lo habías subido${igual.nombre !== nombre ? ' como «' + igual.nombre + '»' : ''}: se usa el mismo, no se duplica.`] }); continue; }
    // 2) Mismo nombre y mismas columnas = una versión nueva del mismo reporte: se parte del archivo nuevo (se reemplaza).
    const mismo = (await sel('SELECT id, nombre, renglones, columnas FROM fz_rep_archivos WHERE tenant_id=:t AND LOWER(nombre)=LOWER(:n) AND deleted_at IS NULL ORDER BY id DESC', { t: req.tenant, n: nombre })).find((x) => firmaCols(x.columnas) === firma);
    if (mismo) {
      await exec(`UPDATE fz_rep_archivos SET columnas=:c::jsonb, filas=:fi::jsonb, notas=:no::jsonb, renglones=:r, sha256=:h, formato=:f, created_at=NOW(), created_by=:u WHERE id=:id AND tenant_id=:t`,
        { id: mismo.id, t: req.tenant, c: JSON.stringify(t.columnas), fi: JSON.stringify(t.filas), no: JSON.stringify(t.notas || []), r: t.filas.length, h: sha, f: r.formato, u: req.user.id });
      audit(req, 'reporte_archivo_actualizado', `${nombre}: ${mismo.renglones} -> ${t.filas.length} renglones`);
      out.push({ archivo: nombre, ok: true, id: mismo.id, renglones: t.filas.length, columnas: t.columnas, actualizado: true, notas: [`Se actualizó «${mismo.nombre}» con este archivo nuevo (antes ${mismo.renglones.toLocaleString('en-US')} renglones, ahora ${t.filas.length.toLocaleString('en-US')}). Los reportes nuevos usan los datos actualizados.`].concat(t.notas || []) });
      continue;
    }
    // 3) Otro archivo con las mismas columnas y renglones en común: se avisa; en un reporte se cuentan una sola vez.
    const pareja = (await sel('SELECT id, nombre, columnas, filas FROM fz_rep_archivos WHERE tenant_id=:t AND deleted_at IS NULL ORDER BY id DESC LIMIT 30', { t: req.tenant })).filter((x) => firmaCols(x.columnas) === firma);
    const avisos = [];
    for (const x of pareja) {
      const ks = new Set(x.filas.map((fi) => JSON.stringify(fi)));
      const comun = t.filas.filter((fi) => ks.has(JSON.stringify(fi))).length;
      if (comun) avisos.push(`${comun.toLocaleString('en-US')} de ${t.filas.length.toLocaleString('en-US')} renglones ya están en «${x.nombre}». Si usas los dos en un reporte, los repetidos se cuentan una sola vez.`);
    }
    const [[row]] = await exec(`INSERT INTO fz_rep_archivos (tenant_id,nombre,formato,columnas,filas,notas,renglones,sha256,created_by) VALUES (:t,:n,:f,:c::jsonb,:fi::jsonb,:no::jsonb,:r,:h,:u) RETURNING id`,
      { t: req.tenant, n: nombre, f: r.formato, c: JSON.stringify(t.columnas), fi: JSON.stringify(t.filas), no: JSON.stringify(t.notas || []), r: t.filas.length, h: sha, u: req.user.id });
    audit(req, 'reporte_archivo', `${nombre}: ${t.filas.length} renglones`);
    out.push({ archivo: nombre, ok: true, id: row.id, renglones: t.filas.length, columnas: t.columnas, notas: avisos.concat(t.notas || []) });
  }
  res.json({ archivos: out });
});
api.get('/reportes/archivos', async (req, res) => {
  res.json(await sel('SELECT id, nombre, formato, columnas, notas, renglones, created_at FROM fz_rep_archivos WHERE tenant_id=:t AND deleted_at IS NULL ORDER BY id DESC LIMIT 100', { t: req.tenant }));
});
api.delete('/reportes/archivos/:id', async (req, res) => {
  const id = intId(req.params.id);
  const [r] = await exec('UPDATE fz_rep_archivos SET deleted_at=NOW() WHERE id=:id AND tenant_id=:t AND deleted_at IS NULL RETURNING id', { id, t: req.tenant });
  if (!r.length) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});
const firmaCols = (cols) => (cols || []).map((c) => String(c.nombre).toLowerCase().trim()).join('|');
/** La fuente «bancos»: los movimientos reales de todas las cuentas activas. */
async function fuenteBancos(tenant) {
  const rows = await sel(`SELECT m.fecha::text AS fecha, c.nombre AS cuenta, COALESCE(c.banco,'') AS banco, m.concepto, m.contraparte, m.categoria, m.referencia, m.monto, c.incluir
    FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=:t AND c.active ORDER BY m.fecha DESC, m.id DESC LIMIT 20000`, { t: tenant });
  const columnas = [['Fecha', 'fecha'], ['Cuenta', 'texto'], ['Banco', 'texto'], ['Concepto', 'texto'], ['Contraparte', 'texto'], ['Categoría', 'texto'], ['Referencia', 'texto'], ['Monto', 'numero'], ['Entrada', 'numero'], ['Salida', 'numero'], ['Suma al efectivo', 'texto']].map(([nombre, tipo]) => ({ nombre, tipo }));
  const filas = rows.map((r) => { const mo = Number(r.monto); return [r.fecha, r.cuenta, r.banco || null, r.concepto, r.contraparte || null, r.categoria, r.referencia || null, mo, mo > 0 ? mo : null, mo < 0 ? -mo : null, r.incluir ? 'sí' : 'no']; });
  return { columnas, filas, notas: rows.length >= 20000 ? ['Se usan los 20,000 movimientos más recientes.'] : [] };
}
async function fuentesReporte(tenant, archivoIds, bancos) {
  const fuentes = [];
  if (archivoIds.length) {
    const arch = await sel('SELECT id, nombre, columnas, filas, notas FROM fz_rep_archivos WHERE tenant_id=:t AND deleted_at IS NULL AND id IN (:ids)', { t: tenant, ids: archivoIds });
    const usados = new Set();
    // Archivos con las mismas columnas se juntan en UNA fuente y un renglón repetido entre ellos cuenta una sola vez
    // (se toma el máximo de veces que aparece en cualquiera de los archivos, no la suma): subir octubre y luego
    // octubre-noviembre no duplica octubre.
    const grupos = new Map();
    for (const a of arch) { const k = firmaCols(a.columnas); if (!grupos.has(k)) grupos.set(k, []); grupos.get(k).push(a); }
    for (const g of grupos.values()) {
      let n = g.map((a) => a.nombre).join(' + '); while (usados.has(n.toLowerCase())) n = n + ' (' + g[0].id + ')'; usados.add(n.toLowerCase());
      if (g.length === 1) { fuentes.push({ id: g[0].id, ids: [g[0].id], nombre: n, tabla: { columnas: g[0].columnas, filas: g[0].filas, notas: g[0].notas || [] } }); continue; }
      const max = new Map(), orden = [];
      for (const a of g) { const c = new Map(); for (const fi of a.filas) { const k = JSON.stringify(fi); c.set(k, (c.get(k) || 0) + 1); } for (const [k, v] of c) { if (!max.has(k)) orden.push(k); max.set(k, Math.max(max.get(k) || 0, v)); } }
      const filas = []; for (const k of orden) for (let i = 0; i < max.get(k); i++) filas.push(JSON.parse(k));
      const total = g.reduce((s2, a) => s2 + a.filas.length, 0);
      fuentes.push({ id: g[0].id, ids: g.map((a) => a.id), nombre: n, tabla: { columnas: g[0].columnas, filas, notas: [`Se juntaron ${g.length} archivos con las mismas columnas; ${(total - filas.length).toLocaleString('en-US')} renglones repetidos se contaron una sola vez.`] } });
    }
  }
  if (bancos) fuentes.push({ id: null, nombre: 'bancos', tabla: await fuenteBancos(tenant) });
  return fuentes;
}
async function correrReporte(id, tenant, empresa, peticion, fuentes, previo) {
  let out;
  try { out = await RP.generar(fuentes, { empresa, hoy: hoyMx(), peticion, previo }); }
  catch (e) { console.error('[forzza] reporte', id, e && e.message); out = { error: 'interno', mensaje: 'No se pudo terminar el reporte. Intenta de nuevo en unos minutos.' }; }
  if (out.ok) await exec(`UPDATE fz_reportes SET estado='listo', titulo=:ti, spec=:s::jsonb, herramientas=:h::jsonb, mensaje=NULL, updated_at=NOW() WHERE id=:id AND tenant_id=:t`, { ti: out.reporte.titulo, s: JSON.stringify(out.reporte), h: JSON.stringify(out.herramientas || []), id, t: tenant });
  // El motivo técnico se guarda en herramientas (nunca se muestra al cliente) para poder diagnosticar el fallo.
  else await exec(`UPDATE fz_reportes SET estado='error', mensaje=:m, herramientas=:h::jsonb, updated_at=NOW() WHERE id=:id AND tenant_id=:t`, { m: out.mensaje || 'No se pudo hacer el reporte. Intenta de nuevo.', h: JSON.stringify((out.herramientas || []).concat(out.detalle ? ['error: ' + out.detalle] : out.problemas ? ['verificador: ' + out.problemas.join(' | ').slice(0, 600)] : [])), id, t: tenant });
}
async function limiteReportes(req, res) {
  const c = await one("SELECT COUNT(*)::int AS n FROM fz_reportes WHERE tenant_id=:t AND created_at > NOW() - INTERVAL '24 hours'", { t: req.tenant });
  if (c.n >= REP_DIA()) { res.status(429).json({ error: 'limite_reportes', ayuda: `Llegaste al límite de ${REP_DIA()} reportes en 24 horas. Intenta de nuevo mañana.` }); return false; }
  const g = await one("SELECT COUNT(*)::int AS n FROM fz_reportes WHERE tenant_id=:t AND estado='generando' AND updated_at > NOW() - INTERVAL '10 minutes'", { t: req.tenant });
  if (g.n >= 3) { res.status(429).json({ error: 'reportes_en_curso', ayuda: 'Ya hay 3 reportes en preparación. Espera a que terminen.' }); return false; }
  return true;
}
const repEmpresa = async (t) => ((await one('SELECT name FROM fz_tenants WHERE id=:t', { t })) || {}).name;
api.post('/reportes', async (req, res) => {
  const b = req.body || {};
  const peticion = str(b.peticion, 2000);
  if (peticion.length < 5) return res.status(400).json({ error: 'falta_peticion', ayuda: 'Escribe qué reporte quieres, por ejemplo: «ventas por cliente del último trimestre, los 10 más grandes, con gráfica».' });
  const ids = [...new Set((Array.isArray(b.archivo_ids) ? b.archivo_ids : []).map(intId).filter(Boolean))].slice(0, 5);
  const bancos = !!b.incluir_bancos;
  if (!ids.length && !bancos) return res.status(400).json({ error: 'sin_fuentes', ayuda: 'Sube un archivo o marca «Incluir mis bancos».' });
  if (!(await limiteReportes(req, res))) return;
  const fuentes = await fuentesReporte(req.tenant, ids, bancos);
  if (fuentes.reduce((n, f) => n + (f.ids ? f.ids.length : 0), 0) !== ids.length) return res.status(404).json({ error: 'archivo_no_encontrado', ayuda: 'Uno de los archivos ya no está. Vuelve a subirlo.' });
  if (bancos && !fuentes.find((f) => f.nombre === 'bancos').tabla.filas.length && !ids.length) return res.status(400).json({ error: 'sin_bancos', ayuda: 'Aún no hay movimientos de banco cargados. Sube un archivo o importa tus estados de cuenta.' });
  const r = await apartarReporte(req, res, { peticion, ids, bancos, fuentes: fuentes.map((f) => ({ id: f.id, nombre: f.nombre, renglones: f.tabla.filas.length })) });
  if (!r) return;
  audit(req, 'reporte_pedido', peticion.slice(0, 200));
  const empresa = await repEmpresa(req.tenant);
  setImmediate(() => correrReporte(r.id, req.tenant, empresa, peticion, fuentes, null).catch((e) => console.error('[forzza] reporte', e && e.message)));
  res.status(202).json({ id: r.id, estado: 'generando', usa_credito: r.usa_credito });
});
// «Entendí:» en vivo mientras el cliente escribe. Solo el intérprete propio: sin IA, sin costo y sin cupo.
const interpHits = new Map(), interpCache = new Map();
api.post('/reportes/interpretar', async (req, res) => {
  const b = req.body || {};
  const peticion = str(b.peticion, 2000);
  const now = Date.now(), l = (interpHits.get(req.tenant) || []).filter((x) => now - x < 60000); l.push(now); interpHits.set(req.tenant, l);
  if (l.length > 90) return res.status(429).json({ error: 'demasiados', ayuda: 'Espera unos segundos.' });
  const ids = [...new Set((Array.isArray(b.archivo_ids) ? b.archivo_ids : []).map(intId).filter(Boolean))].slice(0, 5);
  const bancos = !!b.incluir_bancos;
  if (peticion.length < 3 || (!ids.length && !bancos)) return res.json({ entendido: null });
  // Se llama mientras el cliente escribe: las fuentes leídas se guardan 60 s por empresa y selección.
  const ck = `${req.tenant}|${ids.join(',')}|${bancos}`, c0 = interpCache.get(ck);
  let fuentes = c0 && Date.now() - c0.t < 60000 ? c0.f : null;
  if (!fuentes) { fuentes = await fuentesReporte(req.tenant, ids, bancos); if (interpCache.size > 50) interpCache.clear(); interpCache.set(ck, { t: Date.now(), f: fuentes }); }
  const it = RP.interpretar(peticion, fuentes, { hoy: hoyMx() });
  res.json({ entendido: it.entendido, confianza: it.confianza, ignorado: it.ignorado, sin_ia: !!it.plan.fuente && (it.confianza === 'alta') });
});
api.get('/reportes/cupo', async (req, res) => {
  const pagadas = await confirmarCompras(req.tenant);
  const compras = await sel("SELECT cantidad, monto_cents, estado, created_at, pagado_at FROM fz_rep_compras WHERE tenant_id=:t AND estado<>'cancelado' ORDER BY id DESC LIMIT 10", { t: req.tenant });
  res.json({ ...(await cupoDe(req.tenant)), recien_pagados: pagadas.reduce((a, x) => a + x, 0), compras });
});
const compraHits = new Map();
api.post('/reportes/creditos/comprar', async (req, res) => {
  if (!['owner', 'director'].includes(req.user.role)) return res.status(403).json({ error: 'solo_director', ayuda: 'Solo el director puede comprar reportes extra.' });
  const cantidad = Number((req.body || {}).cantidad);
  if (!REP_PAQUETES.includes(cantidad)) return res.status(400).json({ error: 'paquete_invalido', ayuda: 'Elige un paquete de ' + REP_PAQUETES.join(', ') + ' reportes.' });
  const now = Date.now(), l = (compraHits.get(req.tenant) || []).filter((x) => now - x < 600000); l.push(now); compraHits.set(req.tenant, l);
  if (l.length > 10) return res.status(429).json({ error: 'demasiados', ayuda: 'Demasiados intentos de pago. Espera unos minutos.' });
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return res.status(503).json({ error: 'pagos_no_configurados', ayuda: 'Los pagos en línea no están disponibles en este momento. Escríbenos y te habilitamos los reportes extra.' });
  const cents = REP_PRECIO_CENTS(), monto = cents * cantidad;
  try {
    const stripe = module.exports._stripe || require('stripe')(key);
    const meta = { kind: 'forzza_reportes', tenant_id: String(req.tenant), cantidad: String(cantidad) };
    const ss = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ quantity: cantidad, price_data: { currency: 'usd', unit_amount: cents, product_data: { name: 'Digit2AI · Forzza - Reporte extra de Inteligencia de Datos', images: ['https://aiagent.ringlypro.com/stripe/digit2ai-round.png'] } } }],
      metadata: meta, payment_intent_data: { metadata: meta, statement_descriptor_suffix: 'DIGIT2AI' }, invoice_creation: { enabled: true },
      branding_settings: STRIPE_BRAND, locale: 'es',
      success_url: PUBLIC_URL + '/?rep_pago=ok#reportes', cancel_url: PUBLIC_URL + '/?rep_pago=cancelado#reportes'
    }, { apiVersion: '2025-09-30.clover' });
    await exec('INSERT INTO fz_rep_compras (tenant_id,cantidad,monto_cents,stripe_session_id,created_by) VALUES (:t,:c,:m,:s,:u)', { t: req.tenant, c: cantidad, m: monto, s: ss.id, u: req.user.id });
    audit(req, 'reportes_compra_abierta', `${cantidad} reportes · USD ${monto / 100}`);
    res.json({ url: ss.url });
  } catch (e) {
    console.error('[forzza] comprar reportes:', e && e.message);
    res.status(502).json({ error: 'pago_no_abrio', ayuda: 'No se pudo abrir el pago. Intenta de nuevo en un momento.' });
  }
});
const repEstado = (r) => (r.estado === 'generando' && new Date(r.updated_at) < Date.now() - 10 * 60000 ? { ...r, estado: 'error', mensaje: 'El reporte se interrumpió. Pídelo de nuevo.' } : r);
api.get('/reportes', async (req, res) => {
  const arch = req.query.archivados === '1';
  const rows = await sel(`SELECT id, raiz_id, version, titulo, peticion, estado, mensaje, fuentes, incluir_bancos, editado_a_mano, archivado_at, created_at, updated_at FROM fz_reportes r
    WHERE tenant_id=:t AND deleted_at IS NULL AND archivado_at IS ${arch ? 'NOT ' : ''}NULL AND version = (SELECT MAX(version) FROM fz_reportes x WHERE x.tenant_id=r.tenant_id AND x.raiz_id=r.raiz_id AND x.deleted_at IS NULL) ORDER BY updated_at DESC LIMIT 200`, { t: req.tenant });
  res.json(rows.map(repEstado));
});
api.get('/reportes/:id', async (req, res) => {
  const id = intId(req.params.id);
  const r = id && (await one('SELECT * FROM fz_reportes WHERE id=:id AND tenant_id=:t AND deleted_at IS NULL', { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found', ayuda: 'Ese reporte no existe o fue borrado.' });
  const versiones = await sel('SELECT id, version, estado, created_at FROM fz_reportes WHERE tenant_id=:t AND raiz_id=:r AND deleted_at IS NULL ORDER BY version', { t: req.tenant, r: r.raiz_id });
  const { herramientas, ...publico } = r; // el motivo técnico de un fallo se queda en el servidor
  res.json({ ...repEstado(publico), versiones });
});
// Edición a mano: solo textos (título, resumen, títulos de sección y párrafos). Las cifras no se tocan.
api.patch('/reportes/:id', async (req, res) => {
  const id = intId(req.params.id), b = req.body || {};
  const r = id && (await one("SELECT * FROM fz_reportes WHERE id=:id AND tenant_id=:t AND deleted_at IS NULL AND estado='listo'", { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found', ayuda: 'Ese reporte no existe o aún no está listo.' });
  const spec = r.spec;
  if (b.titulo != null) { const t = str(b.titulo, 200); if (!t) return res.status(400).json({ error: 'falta_titulo', ayuda: 'El reporte necesita un título.' }); spec.titulo = t; }
  if (b.resumen != null) spec.resumen = String(b.resumen).slice(0, 3000);
  for (const x of Array.isArray(b.secciones) ? b.secciones : []) {
    const s = spec.secciones[Number(x.i)]; if (!s) continue;
    if (x.titulo != null) s.titulo = str(x.titulo, 200) || null;
    if (x.texto != null && s.tipo === 'texto') s.texto = String(x.texto).slice(0, 4000);
  }
  await exec('UPDATE fz_reportes SET spec=:s::jsonb, titulo=:ti, editado_a_mano=TRUE, updated_at=NOW() WHERE id=:id AND tenant_id=:t', { s: JSON.stringify(spec), ti: spec.titulo, id, t: req.tenant });
  audit(req, 'reporte_editado', spec.titulo);
  res.json({ ok: true });
});
// Cambio con IA: una versión nueva (la anterior se conserva).
api.post('/reportes/:id/cambiar', async (req, res) => {
  const id = intId(req.params.id), peticion = str((req.body || {}).peticion, 2000);
  if (peticion.length < 3) return res.status(400).json({ error: 'falta_peticion', ayuda: 'Escribe qué quieres cambiar del reporte.' });
  const r = id && (await one("SELECT * FROM fz_reportes WHERE id=:id AND tenant_id=:t AND deleted_at IS NULL AND estado='listo'", { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found', ayuda: 'Ese reporte no existe o aún no está listo.' });
  if (!(await limiteReportes(req, res))) return;
  const fuentes = await fuentesReporte(req.tenant, r.archivo_ids || [], r.incluir_bancos);
  if (!fuentes.length) return res.status(400).json({ error: 'sin_fuentes', ayuda: 'Los archivos de este reporte ya no están. Vuelve a subirlos y crea el reporte de nuevo.' });
  const v = await one('SELECT MAX(version)::int AS v FROM fz_reportes WHERE tenant_id=:t AND raiz_id=:r', { t: req.tenant, r: r.raiz_id });
  const n = await apartarReporte(req, res, { raiz: r.raiz_id, padre: r.id, version: v.v + 1, titulo: r.titulo, peticion, ids: r.archivo_ids || [], bancos: r.incluir_bancos, fuentes: fuentes.map((f) => ({ id: f.id, nombre: f.nombre, renglones: f.tabla.filas.length })) });
  if (!n) return;
  const previo = { titulo: r.spec.titulo, resumen: r.spec.resumen, peticion_original: r.peticion, secciones: r.spec.secciones.map((s) => ({ tipo: s.tipo, titulo: s.titulo, texto: s.texto, forma: s.forma, consulta_usada: s.consulta && r.spec.datos[s.consulta] ? r.spec.datos[s.consulta].consulta : undefined })) };
  audit(req, 'reporte_cambio', peticion.slice(0, 200));
  const empresa = await repEmpresa(req.tenant);
  setImmediate(() => correrReporte(n.id, req.tenant, empresa, peticion, fuentes, previo).catch((e) => console.error('[forzza] reporte', e && e.message)));
  res.status(202).json({ id: n.id, estado: 'generando', usa_credito: n.usa_credito });
});
// Archivar: sale de la lista (con todas sus versiones) sin borrarse; se puede regresar.
api.post('/reportes/:id/archivar', async (req, res) => {
  const id = intId(req.params.id), archivar = (req.body || {}).archivar !== false;
  const r = id && (await one('SELECT raiz_id, titulo FROM fz_reportes WHERE id=:id AND tenant_id=:t AND deleted_at IS NULL', { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found', ayuda: 'Ese reporte no existe o fue borrado.' });
  await exec(`UPDATE fz_reportes SET archivado_at=${archivar ? 'NOW()' : 'NULL'} WHERE tenant_id=:t AND raiz_id=:r AND deleted_at IS NULL`, { t: req.tenant, r: r.raiz_id });
  audit(req, archivar ? 'reporte_archivado' : 'reporte_desarchivado', r.titulo || '');
  res.json({ ok: true });
});
api.delete('/reportes/:id', async (req, res) => {
  const id = intId(req.params.id);
  const r = id && (await one('SELECT raiz_id, titulo FROM fz_reportes WHERE id=:id AND tenant_id=:t AND deleted_at IS NULL', { id, t: req.tenant }));
  if (!r) return res.status(404).json({ error: 'not_found', ayuda: 'Ese reporte no existe o ya fue borrado.' });
  await exec('UPDATE fz_reportes SET deleted_at=NOW() WHERE tenant_id=:t AND raiz_id=:r AND deleted_at IS NULL', { t: req.tenant, r: r.raiz_id });
  audit(req, 'reporte_borrado', r.titulo || '');
  res.json({ ok: true });
});

/* ── El Marcador, bandeja del banco, gasto en efectivo, recibos, estados de cuenta y candado (src/marcador-rutas.js) ── */
const MR = require('./marcador-rutas')(api, { sel, one, exec, db, E, hoyMx, date, intId, str, strOrNull, moneyIn, audit, canAdmin, adminOnly, own, config, cargarEstado, SECRET });

router.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'archivo_muy_grande' });
  console.error('[forzza]', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal' });
});

module.exports = router;
module.exports.ready = ready;
module.exports._verifyOwner = null; // la SIT inyecta aquí la verificación del dueño
module.exports._db = db;
module.exports._waNumero = waNumero;
module.exports._excelDate = excelDate;
module.exports._pdfRows = null;
module.exports._clasificarArchivo = (...a) => clasificarArchivo(...a);
module.exports._marcador = () => MR;
module.exports._daliaDeps = daliaDeps; // la SIT puede inyectar aquí un lector de PDF
