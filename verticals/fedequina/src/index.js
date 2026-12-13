'use strict';
/**
 * Fedequinas · Sistema de Evaluación de Jueces (mounted at /fedequina).
 *
 * Centraliza los resultados de juzgamiento de las exposiciones de caballo criollo
 * colombiano y calcula la desviación de cada juez frente al resultado oficial.
 * El insumo son las tablillas; todas las fórmulas las hace el sistema (engine.js).
 *
 * QUIÉN ENTRA
 *  - superadmin: el dueño de la plataforma (FEDEQUINA_OWNER_EMAIL, por defecto
 *    mstagg@digit2ai.com) con la MISMA contraseña del CRM. No hay contraseña por defecto.
 *  - admin (Fedequinas), digitador (captura), auditor (solo lectura) y juez (solo sus
 *    propios indicadores). Los crea el superadmin/admin con una contraseña temporal
 *    que se cambia en el primer ingreso. No hay registro público.
 *  - Un juez NUNCA ve el detalle de otro juez: todo lo demás le responde 404.
 *
 * tenant_id sale de la sesión, nunca del cuerpo de la petición.
 */
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { Worker } = require('worker_threads');
const db = require('./db');
const schema = require('./schema');
const engine = require('./engine');
const importer = require('./importer');
const makeStore = require('./store');
const reports = require('./reports');

const router = express.Router();
const TENANT = Number(process.env.FEDEQUINA_TENANT_ID || 1);
const OWNER_EMAIL = String(process.env.FEDEQUINA_OWNER_EMAIL || 'mstagg@digit2ai.com').toLowerCase();
const SECRET = process.env.FEDEQUINA_JWT_SECRET || process.env.JWT_SECRET || '';
const COOKIE = 'fq_token';
const AUD = 'fedequina';
const ROLES = ['admin', 'digitador', 'auditor', 'juez'];
const MOTIVOS = ['comparacion', 'desempate', 'correccion_secretaria', 'otro'];
const TIPOS = ['A', 'F1', 'COMPARACION', 'F2', 'DESEMPATE', 'RESULTADOS'];
const store = makeStore(db);
const { sel, one, exec } = store;

let ready = schema.init(db, TENANT).catch((e) => { console.error('[fedequina] schema init failed:', e.message); ready = null; throw e; });
ready.catch(() => {});
function whenReady() {
  if (!ready) { ready = schema.init(db, TENANT).catch((e) => { ready = null; throw e; }); }
  return ready;
}

/* ── helpers ─────────────────────────────────────────────────────── */
const str = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);
const intId = (v) => (/^\d{1,9}$/.test(String(v == null ? '' : v)) ? Number(v) : null);
const dateOrNull = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
const ejList = (v) => (Array.isArray(v) ? v.slice(0, 400) : String(v || '').slice(0, 4000).split(/[\s,;-]+/)).map((x) => intId(x)).filter((x) => x && x < 100000);
function audit(user, action, detail) {
  exec('INSERT INTO fq_activity (tenant_id,user_id,user_email,action,detail) VALUES (:t,:u,:e,:a,:d)',
    { t: TENANT, u: user ? user.id : null, e: user ? user.email : null, a: action, d: str(detail, 500) || null })
    .catch((e) => console.error('[fedequina] audit:', e.message));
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
function setCookie(res, value, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/fedequina; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
const fp = (hash) => crypto.createHmac('sha256', SECRET || 'x').update(String(hash || 'crm')).digest('hex').slice(0, 16);

const attempts = new Map();
function tooMany(k, max = 10) { const n = Date.now(); const a = (attempts.get(k) || []).filter((t) => n - t < 15 * 60 * 1000); if (a.length) attempts.set(k, a); else attempts.delete(k); return a.length >= max; }
function noteAttempt(k) { const a = attempts.get(k) || []; a.push(Date.now()); attempts.set(k, a); }
// Limpieza periódica y tope: el mapa no crece sin límite.
setInterval(() => { for (const k of [...attempts.keys()]) tooMany(k); if (attempts.size > 50000) attempts.clear(); }, 10 * 60 * 1000).unref();

/** Lee el Excel en un hilo aparte con tiempo límite: xlsx@0.18.5 tiene CVE-2023-30533 y CVE-2024-22363. */
function leerExcel(buf) {
  return new Promise((resolve) => {
    const w = new Worker(path.join(__dirname, 'xlsx-worker.js'), { workerData: { buf }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 384 } });
    const to = setTimeout(() => { w.terminate(); resolve({ error: 'tiempo_agotado' }); }, 25000);
    w.on('message', (m) => { clearTimeout(to); w.terminate(); resolve(m); });
    w.on('error', () => { clearTimeout(to); resolve({ error: 'archivo_ilegible' }); });
  });
}

/* ── shell ───────────────────────────────────────────────────────── */
router.use((req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
router.get('/health', async (req, res) => {
  let dbOk = false; try { await whenReady(); await sel('SELECT 1 AS ok'); dbOk = true; } catch (_) {}
  res.json({ service: 'fedequina', ok: dbOk && !!SECRET, database: dbOk, signing_secret: !!SECRET, tenant: TENANT });
});
// Presentación narrada (pública, sin sesión). VA ANTES del static: public/presentacion/ es la carpeta de
// capturas y el static redirigiría la página a /presentacion/. Las imágenes van con ruta absoluta.
router.get(['/presentacion', '/presentacion.html'], (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, '..', 'public', 'presentacion.html')); });
router.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
router.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, '..', 'public', 'app.html')); });

/* ── api ─────────────────────────────────────────────────────────── */
const api = express.Router();
router.use('/api/v1', api);
api.use((req, res, next) => {
  const len = Number(req.headers['content-length'] || 0);
  if (req.is('application/json') && len > 600 * 1024) return res.status(413).json({ error: 'demasiado_grande' });
  next();
});
api.use(express.json({ limit: '600kb' }));
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
api.use(async (req, res, next) => {
  if (!SECRET) return res.status(503).json({ error: 'not_configured' });
  try { await whenReady(); } catch (_) { return res.status(503).json({ error: 'database_unavailable' }); }
  if (!['GET', 'HEAD'].includes(req.method) && req.get('X-Fedequina') !== '1') return res.status(403).json({ error: 'missing_header' });
  next();
});

async function verifyOwnerAgainstCrm(email, password) {
  try {
    const u = await one('SELECT password_hash FROM users WHERE LOWER(email)=:e LIMIT 1', { e: email });
    if (!u || !u.password_hash) return null;
    return (await bcrypt.compare(password, u.password_hash)) ? u.password_hash : null;
  } catch (_) { return null; }
}

// Cuentas con auth_pasofino: la contraseña es la de Paso Fino y se valida contra su login.
// No se guarda ni se registra; solo vale si Paso Fino responde 200 para ese mismo correo.
const PASOFINO_LOGIN_URL = process.env.FEDEQUINA_PASOFINO_LOGIN_URL || 'https://pasofino.app/api/v1/account/login';
let verifyPasoFino = async (email, password) => {
  try {
    const r = await fetch(PASOFINO_LOGIN_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(8000) });
    if (r.status !== 200) return false;
    const j = await r.json().catch(() => null);
    return !!(j && j.user && String(j.user.email || '').toLowerCase() === email);
  } catch (_) { return false; }
};
const pasofinoFp = (u) => 'pasofino|' + u.id + '|' + u.email.toLowerCase();

api.post('/auth/login', async (req, res) => {
  const email = str(req.body && req.body.email, 200).toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const key = (req.ip || '') + '|' + email;
  // Límite por IP antes de cualquier bcrypt: cada intento cuenta, con correo nuevo o no.
  if (tooMany('ip|' + (req.ip || ''), 30)) return res.status(429).json({ error: 'too_many_attempts' });
  noteAttempt('ip|' + (req.ip || ''));
  if (tooMany(key) || tooMany('e|' + email)) return res.status(429).json({ error: 'too_many_attempts' });
  if (!email || !password) return res.status(400).json({ error: 'missing_credentials' });
  let user = await one('SELECT * FROM fq_users WHERE LOWER(email)=:e AND tenant_id=:t', { e: email, t: TENANT });
  let ok = false; let crmHash = null;
  let fpSrc = null;
  if (user && user.auth_pasofino) { ok = await verifyPasoFino(email, password); fpSrc = ok ? pasofinoFp(user) : null; }
  else if (user && user.password_hash) ok = await bcrypt.compare(password, user.password_hash);
  else if (email === OWNER_EMAIL && (!user || user.role === 'superadmin')) {
    crmHash = await verifyOwnerAgainstCrm(email, password); ok = !!crmHash;
    if (ok && !user) {
      await exec("INSERT INTO fq_users (tenant_id,email,name,role) VALUES (:t,:e,'Digit2AI','superadmin') ON CONFLICT DO NOTHING", { t: TENANT, e: email });
      user = await one('SELECT * FROM fq_users WHERE LOWER(email)=:e AND tenant_id=:t', { e: email, t: TENANT });
    }
  } else await bcrypt.compare(password, '$2a$12$abcdefghijklmnopqrstuuJcB6W6fK3k0n1i3m3e0YcJ9mL0pQkS.');
  if (!ok || !user || !user.active) { noteAttempt(key); noteAttempt('e|' + email); return res.status(401).json({ error: 'invalid_credentials' }); }
  await exec('UPDATE fq_users SET last_login=NOW() WHERE id=:id', { id: user.id });
  const token = jwt.sign({ uid: user.id, fp: fp(fpSrc || user.password_hash || crmHash) }, SECRET, { audience: AUD, expiresIn: '12h' });
  setCookie(res, token, 12 * 3600);
  audit(user, 'login', null);
  res.json({ ok: true, must_change: !!user.must_change });
});
api.post('/auth/logout', (req, res) => { setCookie(res, '', 0); res.json({ ok: true }); });

api.use(async (req, res, next) => {
  const t = readCookie(req, COOKIE);
  if (!t) return res.status(401).json({ error: 'not_signed_in' });
  let p; try { p = jwt.verify(t, SECRET, { audience: AUD }); } catch (_) { return res.status(401).json({ error: 'not_signed_in' }); }
  const u = await one('SELECT id,tenant_id,email,name,role,judge_id,must_change,active,password_hash,auth_pasofino FROM fq_users WHERE id=:id AND tenant_id=:t', { id: p.uid, t: TENANT });
  if (!u || !u.active) return res.status(401).json({ error: 'not_signed_in' });
  let hash = u.auth_pasofino ? pasofinoFp(u) : u.password_hash;
  if (!hash && u.role === 'superadmin') { const c = await one('SELECT password_hash FROM users WHERE LOWER(email)=:e LIMIT 1', { e: u.email }).catch(() => null); hash = c && c.password_hash; }
  if (fp(hash) !== p.fp) return res.status(401).json({ error: 'not_signed_in' });
  delete u.password_hash;
  req.user = u; next();
});

api.get('/auth/me', async (req, res) => {
  const juez = req.user.judge_id ? await one('SELECT id,nombre_canonico FROM fq_judges WHERE id=:j AND tenant_id=:t', { j: req.user.judge_id, t: TENANT }) : null;
  res.json({ user: req.user, juez, reglas: await store.reglas(TENANT) });
});
api.post('/auth/password', async (req, res) => {
  if (req.user.role === 'superadmin') return res.status(400).json({ error: 'owner_uses_crm_password' });
  if (req.user.auth_pasofino) return res.status(400).json({ error: 'usa_clave_paso_fino' });
  const cur = String((req.body && req.body.current) || ''), nw = String((req.body && req.body.new) || '');
  if (nw.length < 10) return res.status(400).json({ error: 'password_too_short' });
  const row = await one('SELECT password_hash FROM fq_users WHERE id=:id AND tenant_id=:t', { id: req.user.id, t: TENANT });
  if (!row || !(await bcrypt.compare(cur, row.password_hash))) return res.status(401).json({ error: 'wrong_current_password' });
  const hash = await bcrypt.hash(nw, 12);
  await exec('UPDATE fq_users SET password_hash=:h, must_change=FALSE WHERE id=:id AND tenant_id=:t', { h: hash, id: req.user.id, t: TENANT });
  setCookie(res, jwt.sign({ uid: req.user.id, fp: fp(hash) }, SECRET, { audience: AUD, expiresIn: '12h' }), 12 * 3600);
  audit(req.user, 'password_changed', null);
  res.json({ ok: true });
});
api.use((req, res, next) => (req.user.must_change ? res.status(403).json({ error: 'must_change_password' }) : next()));

/* ── roles ───────────────────────────────────────────────────────── */
const R = (req) => req.user.role;
const isAdmin = (req) => ['superadmin', 'admin'].includes(R(req));
const canRead = (req) => ['superadmin', 'admin', 'auditor', 'digitador'].includes(R(req));
const canSeeJudges = (req) => ['superadmin', 'admin', 'auditor'].includes(R(req));
const canCapture = (req) => ['superadmin', 'admin', 'digitador'].includes(R(req));
const gate = (f) => (req, res, next) => (f(req) ? next() : res.status(404).json({ error: 'not_found' }));

/* ── juez: solo sus propios indicadores ──────────────────────────── */
api.get('/mi-ficha', async (req, res) => {
  if (!req.user.judge_id) return res.status(404).json({ error: 'not_found' });
  res.json(await fichaJuez(req.user.judge_id, req.query, { propia: true }));
});

async function fichaJuez(judgeId, q, opts = {}) {
  const j = await one('SELECT id,nombre_canonico,codigo,activo,notas FROM fq_judges WHERE id=:j AND tenant_id=:t', { j: judgeId, t: TENANT });
  if (!j) return null;
  const temporada = intId(q.temporada);
  const general = (await store.statsJueces(TENANT, { judge_id: judgeId, temporada }))[0] || null;
  const porAndar = [];
  for (const g of engine.GAITS) {
    const s = (await store.statsJueces(TENANT, { judge_id: judgeId, temporada, seccion: g.code }))[0];
    porAndar.push({ ...(s || {}), seccion: g.code, nombre: g.nombre });
  }
  const expos = await sel(`SELECT e.id,e.nombre,e.fecha_inicio,e.texto_fechas_original FROM fq_expositions e
    WHERE e.tenant_id=:t AND EXISTS (SELECT 1 FROM fq_category_judges cj JOIN fq_categories c ON c.id=cj.category_id WHERE c.exposition_id=e.id AND cj.judge_id=:j)
    ${temporada ? 'AND e.temporada=:tp' : ''} ORDER BY e.fecha_inicio NULLS LAST, e.id`, { t: TENANT, j: judgeId, tp: temporada });
  const tendencia = [];
  for (const e of expos) {
    const s = (await store.statsJueces(TENANT, { judge_id: judgeId, exposition_id: e.id }))[0];
    tendencia.push({ ...(s || {}), exposition_id: e.id, nombre: e.nombre, fecha: e.fecha_inicio });
  }
  const peores = await sel(`SELECT c.id AS category_id, e.id AS exposition_id, e.nombre AS exposicion, c.numero_categoria, c.gait_code, c.video_url,
      SUM(jp.desviacion)::int AS desviacion, COUNT(*)::int AS filas
    FROM fq_judge_placements jp JOIN fq_categories c ON c.id=jp.category_id JOIN fq_expositions e ON e.id=c.exposition_id
    WHERE jp.tenant_id=:t AND jp.judge_id=:j AND c.estado IN ('CERRADA','DISCREPANCIA') ${temporada ? 'AND e.temporada=:tp' : ''}
    GROUP BY c.id, e.id ORDER BY SUM(jp.desviacion) DESC, e.fecha_inicio LIMIT 10`, { t: TENANT, j: judgeId, tp: temporada });
  const out = { juez: j, general, por_andar: porAndar, tendencia, categorias_mayor_desviacion: peores };
  if (!opts.propia) {
    // Concordancia con cada colega: % de filas compartidas en que ambos pusieron el mismo puesto.
    out.concordancia_colegas = await sel(`SELECT b.judge_id, j2.nombre_canonico AS nombre, COUNT(*)::int AS filas_compartidas,
        ROUND(100.0*SUM(CASE WHEN a.puesto_juez=b.puesto_juez THEN 1 ELSE 0 END)/COUNT(*),1)::float AS concordancia,
        ROUND(AVG(ABS(a.puesto_juez-b.puesto_juez))::numeric,2)::float AS diferencia_media
      FROM fq_judge_placements a JOIN fq_judge_placements b ON b.category_id=a.category_id AND b.numero_ejemplar=a.numero_ejemplar AND b.judge_id<>a.judge_id AND b.tenant_id=a.tenant_id
      JOIN fq_judges j2 ON j2.id=b.judge_id JOIN fq_categories c ON c.id=a.category_id JOIN fq_expositions e ON e.id=c.exposition_id
      WHERE a.tenant_id=:t AND a.judge_id=:j AND c.estado IN ('CERRADA','DISCREPANCIA') ${temporada ? 'AND e.temporada=:tp' : ''}
      GROUP BY b.judge_id, j2.nombre_canonico ORDER BY COUNT(*) DESC`, { t: TENANT, j: judgeId, tp: temporada });
  }
  return out;
}

/* Desde aquí, el rol juez no ve nada más. */
api.use((req, res, next) => (R(req) === 'juez' ? res.status(404).json({ error: 'not_found' }) : next()));

/* ── panel y estadística ─────────────────────────────────────────── */
function qFiltros(q) {
  return {
    temporada: intId(q.temporada), exposition_id: intId(q.exposicion),
    seccion: engine.GAITS.some((g) => g.code === q.seccion) ? q.seccion : null,
    desde: dateOrNull(q.desde), hasta: dateOrNull(q.hasta)
  };
}
api.get('/panel', gate(canSeeJudges), async (req, res) => {
  const f = qFiltros(req.query);
  const [k, jueces, temporadas] = await Promise.all([
    store.kpis(TENANT, f), store.statsJueces(TENANT, f),
    sel('SELECT DISTINCT temporada FROM fq_expositions WHERE tenant_id=:t AND temporada IS NOT NULL ORDER BY temporada DESC', { t: TENANT })
  ]);
  res.json({ kpis: k, jueces, temporadas: temporadas.map((x) => x.temporada), filtros: f });
});

/* ── jueces ──────────────────────────────────────────────────────── */
api.get('/jueces', gate(canRead), async (req, res) => {
  const rows = await sel(`SELECT j.id,j.nombre_canonico,j.codigo,j.activo,j.notas,
      COALESCE(json_agg(json_build_object('id',a.id,'alias',a.alias,'confirmado',a.confirmado) ORDER BY a.alias) FILTER (WHERE a.id IS NOT NULL),'[]') AS alias
    FROM fq_judges j LEFT JOIN fq_judge_aliases a ON a.judge_id=j.id AND a.tenant_id=j.tenant_id
    WHERE j.tenant_id=:t GROUP BY j.id ORDER BY j.nombre_canonico`, { t: TENANT });
  res.json(rows);
});
api.post('/jueces', gate(isAdmin), async (req, res) => {
  const n = str(req.body && req.body.nombre, 120).toUpperCase();
  if (!n) return res.status(400).json({ error: 'nombre_requerido' });
  const [rows] = await exec('INSERT INTO fq_judges (tenant_id,nombre_canonico,codigo) VALUES (:t,:n,:c) ON CONFLICT DO NOTHING RETURNING *', { t: TENANT, n, c: str(req.body.codigo, 40) || null });
  if (!rows.length) return res.status(409).json({ error: 'ya_existe' });
  await exec('INSERT INTO fq_judge_aliases (tenant_id,judge_id,alias,alias_key) VALUES (:t,:j,:a,:k) ON CONFLICT DO NOTHING', { t: TENANT, j: rows[0].id, a: n, k: importer.fold(n) });
  audit(req.user, 'juez_creado', n);
  res.status(201).json(rows[0]);
});
api.patch('/jueces/:id', gate(isAdmin), async (req, res) => {
  const j = await one('SELECT * FROM fq_judges WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!j) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  const [rows] = await exec('UPDATE fq_judges SET nombre_canonico=:n,codigo=:c,activo=:a,notas=:x WHERE id=:id AND tenant_id=:t RETURNING *', {
    n: b.nombre !== undefined ? (str(b.nombre, 120).toUpperCase() || j.nombre_canonico) : j.nombre_canonico,
    c: b.codigo !== undefined ? (str(b.codigo, 40) || null) : j.codigo,
    a: b.activo !== undefined ? !!b.activo : j.activo,
    x: b.notas !== undefined ? (str(b.notas, 2000) || null) : j.notas, id: j.id, t: TENANT });
  audit(req.user, 'juez_editado', rows[0].nombre_canonico);
  res.json(rows[0]);
});
/** Confirmar un alias, o moverlo a otro juez (corrige una grafía mal asignada). Reasigna sus filas. */
api.patch('/alias/:id', gate(isAdmin), async (req, res) => {
  const a = await one('SELECT * FROM fq_judge_aliases WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!a) return res.status(404).json({ error: 'not_found' });
  const destino = intId(req.body && req.body.judge_id);
  if (destino && destino !== a.judge_id) {
    if (!(await one('SELECT id FROM fq_judges WHERE id=:j AND tenant_id=:t', { j: destino, t: TENANT }))) return res.status(404).json({ error: 'juez_no_encontrado' });
    return res.status(409).json({ error: 'mover_alias_no_disponible', detalle: 'Para mover una grafía a otro juez, fusione los jueces desde la ficha.' });
  }
  await exec('UPDATE fq_judge_aliases SET confirmado=:c WHERE id=:id AND tenant_id=:t', { c: req.body && req.body.confirmado !== false, id: a.id, t: TENANT });
  audit(req.user, 'alias_confirmado', a.alias);
  res.json({ ok: true });
});
/** Fusionar: todas las filas, alias y paneles del juez origen pasan al destino. */
api.post('/jueces/:id/fusionar', gate(isAdmin), async (req, res) => {
  const origen = intId(req.params.id), destino = intId(req.body && req.body.destino);
  if (!origen || !destino || origen === destino) return res.status(400).json({ error: 'datos_invalidos' });
  const a = await one('SELECT * FROM fq_judges WHERE id=:id AND tenant_id=:t', { id: origen, t: TENANT });
  const b = await one('SELECT * FROM fq_judges WHERE id=:id AND tenant_id=:t', { id: destino, t: TENANT });
  if (!a || !b) return res.status(404).json({ error: 'not_found' });
  await db.transaction(async (t) => {
    for (const [tabla, extra] of [['fq_judge_placements', ''], ['fq_category_judges', ''], ['fq_exposition_judges', ''], ['fq_cards', '']]) {
      // las filas que chocarían (mismo destino ya presente) se descartan; quedan las del destino
      if (tabla === 'fq_judge_placements') await exec(`DELETE FROM fq_judge_placements x USING fq_judge_placements y WHERE x.judge_id=:o AND y.judge_id=:d AND x.category_id=y.category_id AND x.numero_ejemplar=y.numero_ejemplar AND x.tenant_id=:t`, { o: origen, d: destino, t: TENANT }, t);
      if (tabla === 'fq_category_judges') await exec(`DELETE FROM fq_category_judges x USING fq_category_judges y WHERE x.judge_id=:o AND y.judge_id=:d AND x.category_id=y.category_id AND x.tenant_id=:t`, { o: origen, d: destino, t: TENANT }, t);
      if (tabla === 'fq_cards') await exec(`DELETE FROM fq_cards x USING fq_cards y WHERE x.judge_id=:o AND y.judge_id=:d AND x.category_id=y.category_id AND x.tipo=y.tipo AND x.tenant_id=:t`, { o: origen, d: destino, t: TENANT }, t);
      if (tabla === 'fq_exposition_judges') await exec(`DELETE FROM fq_exposition_judges x USING fq_exposition_judges y WHERE x.judge_id=:o AND y.judge_id=:d AND x.exposition_id=y.exposition_id AND x.tenant_id=:t`, { o: origen, d: destino, t: TENANT }, t);
      await exec(`UPDATE ${tabla} SET judge_id=:d WHERE judge_id=:o AND tenant_id=:t${extra}`, { o: origen, d: destino, t: TENANT }, t);
    }
    await exec('UPDATE fq_judge_aliases SET judge_id=:d WHERE judge_id=:o AND tenant_id=:t', { o: origen, d: destino, t: TENANT }, t);
    await exec('UPDATE fq_users SET judge_id=:d WHERE judge_id=:o AND tenant_id=:t', { o: origen, d: destino, t: TENANT }, t);
    await exec('DELETE FROM fq_judges WHERE id=:o AND tenant_id=:t', { o: origen, t: TENANT }, t);
  });
  audit(req.user, 'jueces_fusionados', a.nombre_canonico + ' → ' + b.nombre_canonico);
  res.json({ ok: true });
});
api.get('/jueces/:id/ficha', gate(canSeeJudges), async (req, res) => {
  const f = await fichaJuez(intId(req.params.id), req.query);
  if (!f) return res.status(404).json({ error: 'not_found' });
  res.json(f);
});

/* ── exposiciones ────────────────────────────────────────────────── */
api.get('/asociaciones', gate(canRead), async (req, res) => res.json(await sel('SELECT id,sigla,nombre FROM fq_associations WHERE tenant_id=:t ORDER BY sigla', { t: TENANT })));
api.get('/exposiciones', gate(canRead), async (req, res) => {
  const tp = intId(req.query.temporada);
  res.json(await sel(`SELECT e.id,e.nombre,e.ciudad,e.fecha_inicio,e.fecha_fin,e.texto_fechas_original,e.grado,e.temporada,e.fuente,a.sigla AS asociacion,
      (SELECT COUNT(*) FROM fq_categories c WHERE c.exposition_id=e.id)::int AS categorias,
      (SELECT COUNT(*) FROM fq_categories c WHERE c.exposition_id=e.id AND c.estado='DISCREPANCIA')::int AS discrepancias,
      (SELECT COUNT(*) FROM fq_categories c WHERE c.exposition_id=e.id AND c.estado IN ('CAPTURA','REQUIERE_DESEMPATE'))::int AS en_captura
    FROM fq_expositions e LEFT JOIN fq_associations a ON a.id=e.association_id
    WHERE e.tenant_id=:t ${tp ? 'AND e.temporada=:tp' : ''} ORDER BY e.fecha_inicio DESC NULLS LAST, e.id DESC`, { t: TENANT, tp }));
});
async function saveExpo(req, res, existing) {
  const b = req.body || {};
  const nombre = str(b.nombre, 200) || (existing && existing.nombre);
  if (!nombre) return res.status(400).json({ error: 'nombre_requerido' });
  let jueces = null;
  if (Array.isArray(b.jueces)) {
    if (b.jueces.length > 12) return res.status(400).json({ error: 'demasiados_jueces' });
    jueces = []; const letras = new Set(); const vistos = new Set();
    for (const j of b.jueces) {
      const jid = intId(j && j.judge_id); const l = str(j && j.letra, 2).toUpperCase(); const panel = intId(j && j.panel) === 2 ? 2 : 1;
      if (!jid || vistos.has(jid) || !(await one('SELECT id FROM fq_judges WHERE id=:j AND tenant_id=:t', { j: jid, t: TENANT }))) return res.status(400).json({ error: 'juez_invalido' });
      if (l && letras.has(l + panel)) return res.status(400).json({ error: 'letra_repetida' });
      vistos.add(jid); if (l) letras.add(l + panel); jueces.push({ jid, l: l || null, panel });
    }
  }
  const sigla = str(b.asociacion, 40);
  const assoc = sigla ? await store.assocFor(TENANT, sigla.toUpperCase()) : (existing ? existing.association_id : null);
  const fi = dateOrNull(b.fecha_inicio) || (existing && existing.fecha_inicio) || null;
  const v = { t: TENANT, n: nombre, a: assoc, c: str(b.ciudad, 120) || (existing && existing.ciudad) || null, fi, ff: dateOrNull(b.fecha_fin) || (existing && existing.fecha_fin) || fi,
    g: str(b.grado, 40) || (existing && existing.grado) || null, tp: fi ? Number(String(fi).slice(0, 4)) : (existing && existing.temporada) || null };
  const row = await db.transaction(async (t) => {
    let r;
    if (existing) [[r]] = await exec('UPDATE fq_expositions SET nombre=:n,association_id=:a,ciudad=:c,fecha_inicio=:fi,fecha_fin=:ff,grado=:g,temporada=:tp WHERE id=:id AND tenant_id=:t RETURNING *', { ...v, id: existing.id }, t);
    else [[r]] = await exec("INSERT INTO fq_expositions (tenant_id,nombre,association_id,ciudad,fecha_inicio,fecha_fin,grado,temporada,fuente) VALUES (:t,:n,:a,:c,:fi,:ff,:g,:tp,'captura') RETURNING *", v, t);
    if (jueces) {
      await exec('DELETE FROM fq_exposition_judges WHERE exposition_id=:e AND tenant_id=:t', { e: r.id, t: TENANT }, t);
      for (const j of jueces) await exec('INSERT INTO fq_exposition_judges (tenant_id,exposition_id,judge_id,letra,panel) VALUES (:t,:e,:j,:l,:p) ON CONFLICT DO NOTHING', { t: TENANT, e: r.id, j: j.jid, l: j.l, p: j.panel }, t);
    }
    return r;
  });
  audit(req.user, existing ? 'exposicion_editada' : 'exposicion_creada', nombre);
  res.status(existing ? 200 : 201).json(row);
}
api.post('/exposiciones', gate(canCapture), (req, res) => saveExpo(req, res, null));
api.patch('/exposiciones/:id', gate(canCapture), async (req, res) => {
  const e = await one('SELECT * FROM fq_expositions WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!e) return res.status(404).json({ error: 'not_found' });
  return saveExpo(req, res, e);
});
api.delete('/exposiciones/:id', gate(isAdmin), async (req, res) => {
  const e = await one('SELECT * FROM fq_expositions WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!e) return res.status(404).json({ error: 'not_found' });
  if (!req.body || req.body.confirmar !== e.nombre) return res.status(400).json({ error: 'confirmacion_requerida' });
  await exec('DELETE FROM fq_expositions WHERE id=:id AND tenant_id=:t', { id: e.id, t: TENANT });
  audit(req.user, 'exposicion_borrada', e.nombre);
  res.json({ ok: true });
});
api.get('/exposiciones/:id', gate(canRead), async (req, res) => {
  const p = await store.planilla(TENANT, intId(req.params.id));
  if (!p) return res.status(404).json({ error: 'not_found' });
  res.json(p);
});

/* ── categorías y captura ────────────────────────────────────────── */
async function catOf(req) {
  const id = intId(req.params.id);
  return id ? one(`SELECT c.*, e.nombre AS exposicion FROM fq_categories c JOIN fq_expositions e ON e.id=c.exposition_id
    WHERE c.id=:id AND c.tenant_id=:t`, { id, t: TENANT }) : null;
}
api.post('/exposiciones/:id/categorias', gate(canCapture), async (req, res) => {
  const e = await one('SELECT id FROM fq_expositions WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!e) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  const g = engine.GAITS.find((x) => x.code === b.gait_code);
  const n = intId(b.numero_categoria);
  if (!g || !n) return res.status(400).json({ error: 'andar_y_numero_requeridos' });
  const jueces = (b.jueces || []).map(intId).filter(Boolean);
  if (jueces.length % 2 === 0) return res.status(400).json({ error: 'jueces_numero_impar', detalle: 'El panel activo de la categoría debe tener un número impar de jueces.' });
  for (const j of jueces) if (!(await one('SELECT id FROM fq_judges WHERE id=:j AND tenant_id=:t', { j, t: TENANT }))) return res.status(400).json({ error: 'juez_invalido' });
  const ord = await one('SELECT COALESCE(MAX(orden),0)+1 AS n FROM fq_categories WHERE exposition_id=:e AND tenant_id=:t', { e: e.id, t: TENANT });
  const [[c]] = await exec(`INSERT INTO fq_categories (tenant_id,exposition_id,gait_code,subtipo,seccion,numero_categoria,descripcion,juzgados,dia,estado,orden)
    VALUES (:t,:e,:g,:s,:sec,:n,:d,:j,:dia,'CAPTURA',:o) RETURNING *`,
    { t: TENANT, e: e.id, g: g.code, s: str(b.subtipo, 40) || null, sec: g.code, n, d: str(b.descripcion, 200) || null, j: intId(b.juzgados), dia: str(b.dia, 60) || null, o: ord.n });
  const letras = ['A', 'B', 'C', 'D', 'E'];
  for (let i = 0; i < jueces.length; i++) await exec('INSERT INTO fq_category_judges (tenant_id,category_id,judge_id,letra) VALUES (:t,:c,:j,:l) ON CONFLICT DO NOTHING', { t: TENANT, c: c.id, j: jueces[i], l: letras[i] });
  audit(req.user, 'categoria_creada', `${g.code} cat ${n}`);
  res.status(201).json(c);
});

async function estadoCaptura(cat) {
  const reglas = await store.reglas(TENANT);
  const jueces = await sel(`SELECT cj.judge_id, cj.letra, j.nombre_canonico FROM fq_category_judges cj JOIN fq_judges j ON j.id=cj.judge_id
    WHERE cj.category_id=:c AND cj.tenant_id=:t ORDER BY cj.letra, cj.id`, { c: cat.id, t: TENANT });
  const cards = await sel(`SELECT k.id,k.tipo,k.judge_id,k.total_ejemplares_declarado,(k.imagen IS NOT NULL) AS tiene_imagen,
      COALESCE(json_agg(json_build_object('posicion',e.posicion,'fila_especial',e.fila_especial,'ejemplar',e.numero_ejemplar) ORDER BY e.posicion NULLS LAST, e.id) FILTER (WHERE e.id IS NOT NULL),'[]') AS entradas
    FROM fq_cards k LEFT JOIN fq_card_entries e ON e.card_id=k.id WHERE k.category_id=:c AND k.tenant_id=:t GROUP BY k.id ORDER BY k.id`, { c: cat.id, t: TENANT });
  const lista = (tipo, jid) => { const k = cards.find((x) => x.tipo === tipo && (jid === undefined || x.judge_id === jid)); return k ? k.entradas.filter((e) => !e.fila_especial).map((e) => e.ejemplar) : null; };
  const A = jueces.map((j) => lista('A', j.judge_id)).filter(Boolean);
  const clasificadosA = engine.union(A);
  const F1 = jueces.map((j) => lista('F1', j.judge_id)).filter(Boolean);
  const finalistas = F1.length ? engine.union(F1) : clasificadosA;
  const comp = jueces.map((j) => lista('COMPARACION', j.judge_id)).filter(Boolean);
  const f2 = jueces.map((j) => ({ key: j.judge_id, letra: j.letra, nombre: j.nombre_canonico, f2: (cards.find((x) => x.tipo === 'F2' && x.judge_id === j.judge_id) || { entradas: [] }).entradas.filter((e) => !e.fila_especial).sort((a, b) => a.posicion - b.posicion).map((e) => e.ejemplar) }));
  const listos = f2.every((x) => x.f2.length);
  const validaciones = f2.map((x) => ({ judge_id: x.key, errores: engine.validarF2(x.f2, finalistas.length ? finalistas : null) }));
  const desempate = lista('DESEMPATE');
  const puestos = Number(reglas.puestos_f2) || 5;
  const computo = listos ? engine.computar({ jueces: f2, desempate, nPuestos: Math.max(puestos, ...f2.map((x) => x.f2.length)), cfg: reglas }) : null;
  const oficial = await sel('SELECT numero_ejemplar,puesto_oficial,total_puntos FROM fq_placements WHERE category_id=:c AND tenant_id=:t ORDER BY puesto_oficial', { c: cat.id, t: TENANT });
  const puestosJueces = await sel('SELECT judge_id,numero_ejemplar,puesto_juez,desviacion FROM fq_judge_placements WHERE category_id=:c AND tenant_id=:t', { c: cat.id, t: TENANT });
  return {
    categoria: cat, jueces, tarjetas: cards, reglas,
    formato_a: { listas: A.length, clasificados: clasificadosA, requiere_f1: engine.requiereF1(clasificadosA, reglas) },
    f1: { listas: F1.length, finalistas: F1.length ? finalistas : null },
    comparacion: comp.length ? engine.comparacion(comp, reglas) : null,
    validaciones, computo, oficial, puestos_jueces: puestosJueces
  };
}
api.get('/categorias/:id', gate(canRead), async (req, res) => {
  const c = await catOf(req); if (!c) return res.status(404).json({ error: 'not_found' });
  res.json(await estadoCaptura(c));
});
api.patch('/categorias/:id', gate(canCapture), async (req, res) => {
  const c = await catOf(req); if (!c) return res.status(404).json({ error: 'not_found' });
  let b = req.body || {};
  // Cerrada: un digitador solo puede poner el enlace del video; el motivo de una discrepancia
  // abierta se puede registrar, pero lo demás solo lo cambia un admin.
  if ((c.estado === 'CERRADA' || c.estado === 'DISCREPANCIA') && !isAdmin(req)) {
    b = { video_url: b.video_url, ...(c.estado === 'DISCREPANCIA' && !c.motivo_discrepancia ? { motivo_discrepancia: b.motivo_discrepancia, nota_discrepancia: b.nota_discrepancia } : {}) };
  }
  const motivo = b.motivo_discrepancia !== undefined ? (MOTIVOS.includes(b.motivo_discrepancia) ? b.motivo_discrepancia : null) : c.motivo_discrepancia;
  const vurl = b.video_url !== undefined ? (/^https:\/\/[^\s<>"']{4,500}$/.test(String(b.video_url)) ? String(b.video_url) : null) : c.video_url;
  const [[row]] = await exec(`UPDATE fq_categories SET juzgados=:j,descripcion=:d,dia=:dia,video_url=:v,motivo_discrepancia=:m,nota_discrepancia=:n,updated_at=NOW()
    WHERE id=:id AND tenant_id=:t RETURNING *`, {
    j: b.juzgados !== undefined ? intId(b.juzgados) : c.juzgados, d: b.descripcion !== undefined ? (str(b.descripcion, 200) || null) : c.descripcion,
    dia: b.dia !== undefined ? (str(b.dia, 60) || null) : c.dia, v: vurl, m: motivo,
    n: b.nota_discrepancia !== undefined ? (str(b.nota_discrepancia, 1000) || null) : c.nota_discrepancia, id: c.id, t: TENANT });
  audit(req.user, 'categoria_editada', `${c.exposicion} cat ${c.numero_categoria}`);
  res.json(row);
});

const imgUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 30 } });
function sniffImg(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}
/** Guarda (reemplaza) una tablilla: tipo + juez (o conjunto para DESEMPATE/RESULTADOS). */
api.post('/categorias/:id/tarjetas', gate(canCapture), imgUpload.single('imagen'), async (req, res) => {
  const c = await catOf(req); if (!c) return res.status(404).json({ error: 'not_found' });
  if (c.estado === 'CERRADA' || c.estado === 'DISCREPANCIA') return res.status(409).json({ error: 'categoria_cerrada' });
  let b = req.body || {};
  if (typeof b.datos === 'string') { try { b = JSON.parse(b.datos); } catch (_) { return res.status(400).json({ error: 'datos_invalidos' }); } }
  const tipo = String(b.tipo || '').toUpperCase();
  if (!TIPOS.includes(tipo) || tipo === 'RESULTADOS') return res.status(400).json({ error: 'tipo_invalido' });
  const conjunto = tipo === 'DESEMPATE';
  const jid = conjunto ? null : intId(b.judge_id);
  if (!conjunto && !(await one('SELECT 1 AS x FROM fq_category_judges WHERE category_id=:c AND judge_id=:j AND tenant_id=:t', { c: c.id, j: jid, t: TENANT }))) return res.status(400).json({ error: 'juez_no_esta_en_la_categoria' });
  const entradas = ejList(b.ejemplares);
  if (entradas.length > 200) return res.status(400).json({ error: 'demasiados_ejemplares' });
  if (new Set(entradas).size !== entradas.length) return res.status(400).json({ error: 'ejemplar_repetido' });
  if (tipo === 'F2') {
    const st = await estadoCaptura(c);
    const hab = st.f1.finalistas || st.formato_a.clasificados;
    const errs = engine.validarF2(entradas, hab.length ? hab : null);
    if (errs.length) return res.status(400).json({ error: 'f2_invalido', errores: errs });
  }
  let mime = null;
  if (req.file) { mime = sniffImg(req.file.buffer); if (!mime) return res.status(400).json({ error: 'imagen_no_valida' }); }
  await db.transaction(async (t) => {
    await exec('SELECT pg_advisory_xact_lock(:k)', { k: 770000000 + c.id }, t);
    const prev = await sel(`SELECT id FROM fq_cards WHERE category_id=:c AND tenant_id=:t AND tipo=:k AND ${conjunto ? 'judge_id IS NULL' : 'judge_id=:j'}`, { c: c.id, t: TENANT, k: tipo, j: jid }, t);
    let imagen = req.file ? req.file.buffer : null;
    if (!imagen && prev.length) { const old = await one('SELECT imagen,imagen_mime FROM fq_cards WHERE id=:id', { id: prev[0].id }, t); if (old && old.imagen) { imagen = old.imagen; mime = old.imagen_mime; } }
    for (const p of prev) await exec('DELETE FROM fq_cards WHERE id=:id AND tenant_id=:t', { id: p.id, t: TENANT }, t);
    const [[k]] = await exec(`INSERT INTO fq_cards (tenant_id,category_id,judge_id,tipo,total_ejemplares_declarado,imagen,imagen_mime,capturado_por) VALUES (:t,:c,:j,:k,:n,:img,:m,:u) RETURNING id`,
      { t: TENANT, c: c.id, j: jid, k: tipo, n: intId(b.total_ejemplares), img: imagen, m: mime, u: req.user.id }, t);
    let pos = 0;
    for (const ej of entradas) await exec('INSERT INTO fq_card_entries (tenant_id,card_id,posicion,numero_ejemplar) VALUES (:t,:k,:p,:e)', { t: TENANT, k: k.id, p: (tipo === 'F2' || tipo === 'DESEMPATE') ? ++pos : null, e: ej }, t);
    if (tipo === 'F2') for (const fe of ['GC', 'GCR', 'MJ']) { const v = intId(b[fe.toLowerCase()]); if (v) await exec('INSERT INTO fq_card_entries (tenant_id,card_id,fila_especial,numero_ejemplar) VALUES (:t,:k,:f,:e)', { t: TENANT, k: k.id, f: fe, e: v }, t); }
  });
  const st = await estadoCaptura(c);
  const nuevo = st.computo && st.computo.estado === 'REQUIERE_DESEMPATE' ? 'REQUIERE_DESEMPATE' : 'CAPTURA';
  if (nuevo !== c.estado) await exec('UPDATE fq_categories SET estado=:e,updated_at=NOW() WHERE id=:id AND tenant_id=:t', { e: nuevo, id: c.id, t: TENANT });
  audit(req.user, 'tablilla_capturada', `${c.exposicion} cat ${c.numero_categoria} ${tipo}`);
  res.json(await estadoCaptura({ ...c, estado: nuevo }));
});
api.get('/tarjetas/:id/imagen', gate(canRead), async (req, res) => {
  const k = await one('SELECT imagen,imagen_mime FROM fq_cards WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!k || !k.imagen) return res.status(404).json({ error: 'not_found' });
  res.set({ 'Content-Type': k.imagen_mime || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'", 'Cache-Control': 'private, max-age=300' });
  res.send(k.imagen);
});

/**
 * Cierre: la Hoja de Resultados oficial es la fuente de verdad. Si difiere del orden
 * por puntos (fuera de un desempate registrado) no se sobrescribe: la categoría
 * queda en DISCREPANCIA y exige un motivo.
 */
api.post('/categorias/:id/cerrar', gate(canCapture), async (req, res) => {
  const c = await catOf(req); if (!c) return res.status(404).json({ error: 'not_found' });
  if (c.estado === 'CERRADA' || c.estado === 'DISCREPANCIA') return res.status(409).json({ error: 'categoria_cerrada' });
  const st = await estadoCaptura(c);
  if (!st.computo) return res.status(400).json({ error: 'faltan_f2' });
  const oficial = ejList(req.body && req.body.oficial).slice(0, 30);
  if (!oficial.length || new Set(oficial).size !== oficial.length) return res.status(400).json({ error: 'resultado_invalido' });
  const propuesto = st.computo.premiados.map((p) => p.ejemplar);
  const total = new Map(st.computo.filas.map((f) => [f.ejemplar, f.total]));
  for (const e of oficial) if (!total.has(e)) return res.status(400).json({ error: 'ejemplar_sin_f2', ejemplar: e });
  // La Hoja de Resultados es la fuente de verdad: también resuelve un empate. Si había empate y no se
  // capturó el F-2 conjunto A-B-C, queda anotado para que se vea que el desempate no se registró.
  const sinDesempate = st.computo.empates.length && !st.tarjetas.some((k) => k.tipo === 'DESEMPATE');
  const filas = oficial.map((e, i) => ({ ejemplar: e, puesto_oficial: i + 1, total: total.get(e) }));
  // Los candidatos que quedaron fuera del oficial cuentan como n+1: uno con menos puntos que un premiado también es discrepancia.
  const fueraDelOficial = st.computo.filas.filter((f) => !oficial.includes(f.ejemplar)).map((f) => ({ ejemplar: f.ejemplar, puesto_oficial: oficial.length + 1, total: f.total }));
  const disc = engine.discrepancias([...filas, ...fueraDelOficial]);
  // Un desempate A-B-C registrado que el oficial invierte también es discrepancia.
  const ordDes = (st.tarjetas.find((k) => k.tipo === 'DESEMPATE') || { entradas: [] }).entradas.map((e) => e.ejemplar);
  for (let a = 0; a < filas.length; a++) for (let b = a + 1; b < filas.length; b++) {
    const ia = ordDes.indexOf(filas[a].ejemplar), ib = ordDes.indexOf(filas[b].ejemplar);
    if (filas[a].total === filas[b].total && ia >= 0 && ib >= 0 && ia > ib) disc.push({ arriba: filas[a].ejemplar, puesto_arriba: filas[a].puesto_oficial, total_arriba: filas[a].total, abajo: filas[b].ejemplar, puesto_abajo: filas[b].puesto_oficial, total_abajo: filas[b].total, desempate_invertido: true });
  }
  const motivo = MOTIVOS.includes(req.body.motivo) ? req.body.motivo : null;
  const esDisc = disc.length > 0;
  if (esDisc && !motivo) return res.status(409).json({ error: 'discrepancia_requiere_motivo', propuesto, oficial, casos: disc });
  const fuera = st.computo.puesto_fuera; // el mismo valor con que se sumaron los totales
  await db.transaction(async (t) => {
    await exec('DELETE FROM fq_placements WHERE category_id=:c AND tenant_id=:t', { c: c.id, t: TENANT }, t);
    await exec('DELETE FROM fq_judge_placements WHERE category_id=:c AND tenant_id=:t', { c: c.id, t: TENANT }, t);
    for (const f of filas) await exec('INSERT INTO fq_placements (tenant_id,category_id,numero_ejemplar,puesto_oficial,total_puntos) VALUES (:t,:c,:e,:p,:tp)', { t: TENANT, c: c.id, e: f.ejemplar, p: f.puesto_oficial, tp: f.total }, t);
    const [[k]] = await exec("INSERT INTO fq_cards (tenant_id,category_id,tipo,capturado_por) VALUES (:t,:c,'RESULTADOS',:u) RETURNING id", { t: TENANT, c: c.id, u: req.user.id }, t);
    for (const f of filas) await exec('INSERT INTO fq_card_entries (tenant_id,card_id,posicion,numero_ejemplar) VALUES (:t,:k,:p,:e)', { t: TENANT, k: k.id, p: f.puesto_oficial, e: f.ejemplar }, t);
    for (const j of st.computo.premiados.length ? Object.keys(st.computo.filas[0].puestos) : []) {
      const f2 = (st.tarjetas.find((x) => x.tipo === 'F2' && String(x.judge_id) === String(j)) || { entradas: [] }).entradas.filter((e) => !e.fila_especial).sort((a, b) => a.posicion - b.posicion).map((e) => e.ejemplar);
      for (const f of filas) {
        const i = f2.indexOf(f.ejemplar); const pj = i >= 0 ? i + 1 : fuera;
        await exec('INSERT INTO fq_judge_placements (tenant_id,category_id,judge_id,numero_ejemplar,puesto_juez,desviacion) VALUES (:t,:c,:j,:e,:p,:d)',
          { t: TENANT, c: c.id, j: Number(j), e: f.ejemplar, p: pj, d: engine.desviacion(f.puesto_oficial, pj) }, t);
      }
    }
    await exec('UPDATE fq_categories SET estado=:e, motivo_discrepancia=:m, nota_discrepancia=:n, updated_at=NOW() WHERE id=:id AND tenant_id=:t',
      { e: esDisc ? 'DISCREPANCIA' : 'CERRADA', m: esDisc ? motivo : null, n: [str(req.body.nota, 1000), sinDesempate ? 'Empate resuelto en la Hoja de Resultados sin F-2 conjunto A-B-C registrado.' : ''].filter(Boolean).join(' ') || null, id: c.id, t: TENANT }, t);
  });
  audit(req.user, 'categoria_cerrada', `${c.exposicion} cat ${c.numero_categoria}${esDisc ? ' (discrepancia: ' + motivo + ')' : ''}`);
  res.json(await estadoCaptura({ ...c, estado: esDisc ? 'DISCREPANCIA' : 'CERRADA' }));
});
api.post('/categorias/:id/reabrir', gate(isAdmin), async (req, res) => {
  const c = await catOf(req); if (!c) return res.status(404).json({ error: 'not_found' });
  // Una categoría importada no tiene tablillas: reabrirla la dejaría sin poder cerrarse nunca.
  if (!(await one("SELECT 1 AS x FROM fq_cards WHERE category_id=:c AND tenant_id=:t AND tipo='F2' LIMIT 1", { c: c.id, t: TENANT }))) return res.status(409).json({ error: 'importada_no_se_reabre' });
  await db.transaction(async (t) => {
    await exec('DELETE FROM fq_judge_placements WHERE category_id=:c AND tenant_id=:t', { c: c.id, t: TENANT }, t);
    await exec('DELETE FROM fq_placements WHERE category_id=:c AND tenant_id=:t', { c: c.id, t: TENANT }, t);
    await exec("DELETE FROM fq_cards WHERE category_id=:c AND tenant_id=:t AND tipo='RESULTADOS'", { c: c.id, t: TENANT }, t);
    await exec("UPDATE fq_categories SET estado='CAPTURA',motivo_discrepancia=NULL,updated_at=NOW() WHERE id=:id AND tenant_id=:t", { id: c.id, t: TENANT }, t);
  });
  audit(req.user, 'categoria_reabierta', `${c.exposicion} cat ${c.numero_categoria}`);
  res.json({ ok: true });
});

/* ── discrepancias ───────────────────────────────────────────────── */
api.get('/discrepancias', gate(canSeeJudges), async (req, res) => {
  const tp = intId(req.query.temporada);
  const cats = await sel(`SELECT c.id,c.numero_categoria,c.gait_code,c.seccion,c.motivo_discrepancia,c.nota_discrepancia,c.video_url,e.id AS exposition_id,e.nombre AS exposicion,e.fecha_inicio
    FROM fq_categories c JOIN fq_expositions e ON e.id=c.exposition_id WHERE c.tenant_id=:t AND c.estado='DISCREPANCIA' ${tp ? 'AND e.temporada=:tp' : ''}
    ORDER BY e.fecha_inicio, c.orden`, { t: TENANT, tp });
  for (const c of cats) {
    const filas = await sel('SELECT numero_ejemplar AS ejemplar,puesto_oficial,total_puntos AS total FROM fq_placements WHERE category_id=:c AND tenant_id=:t ORDER BY puesto_oficial', { c: c.id, t: TENANT });
    c.filas = filas; c.casos = engine.discrepancias(filas);
  }
  res.json(cats);
});

/* ── importar ────────────────────────────────────────────────────── */
const xlsUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } });
async function parseUpload(req, res) {
  if (!req.file) { res.status(400).json({ error: 'archivo_requerido' }); return null; }
  const b = req.file.buffer;
  if (!(b[0] === 0x50 && b[1] === 0x4b)) { res.status(400).json({ error: 'no_es_xlsx', detalle: 'Suba el archivo .xlsx tal como lo genera Excel.' }); return null; }
  const r = await leerExcel(b);
  if (r.error) { res.status(400).json({ error: r.error }); return null; }
  return importer.parseWorkbook(r.sheets);
}
api.post('/importar/vista-previa', gate(isAdmin), xlsUpload.single('archivo'), async (req, res) => {
  const parsed = await parseUpload(req, res); if (!parsed) return;
  res.json(await store.preview(TENANT, parsed));
});
api.post('/importar/confirmar', gate(isAdmin), xlsUpload.single('archivo'), async (req, res) => {
  const parsed = await parseUpload(req, res); if (!parsed) return;
  const out = await store.importParsed(TENANT, parsed);
  audit(req.user, 'importacion', `${out.importadas.length} exposiciones, ${out.categorias} categorías`);
  res.json(out);
});

/* ── reportes ────────────────────────────────────────────────────── */
api.get('/reportes/tabla-de-datos.xlsx', gate(canSeeJudges), async (req, res) => {
  const f = qFiltros(req.query);
  const secciones = [['GENERAL', null], ...engine.GAITS.map((g) => [g.code + ' ' + g.nombre, g.code])];
  const hojas = [];
  for (const [nombre, sec] of secciones) hojas.push({ nombre, filas: await store.statsJueces(TENANT, { ...f, seccion: sec }) });
  const buf = reports.tablaDeDatosXlsx(hojas);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="tabla-de-datos.xlsx"' });
  audit(req.user, 'reporte_tabla_de_datos', null);
  res.send(buf);
});
api.get('/reportes/planilla/:id.xlsx', gate(canRead), async (req, res) => {
  const p = await store.planilla(TENANT, intId(req.params.id));
  if (!p) return res.status(404).json({ error: 'not_found' });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="planilla-desviaciones.xlsx"' });
  res.send(reports.planillaXlsx(p));
});
api.get('/reportes/juez/:id.pdf', gate(canSeeJudges), async (req, res) => {
  const f = await fichaJuez(intId(req.params.id), req.query);
  if (!f) return res.status(404).json({ error: 'not_found' });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="informe-juez.pdf"' });
  audit(req.user, 'reporte_juez', f.juez.nombre_canonico);
  reports.juezPdf(f, res);
});

/* ── usuarios y ajustes ──────────────────────────────────────────── */
api.get('/usuarios', gate(isAdmin), async (req, res) => {
  res.json(await sel(`SELECT u.id,u.email,u.name,u.role,u.judge_id,u.active,u.must_change,u.auth_pasofino,u.last_login,j.nombre_canonico AS juez
    FROM fq_users u LEFT JOIN fq_judges j ON j.id=u.judge_id WHERE u.tenant_id=:t ORDER BY u.role,u.email`, { t: TENANT }));
});
api.post('/usuarios', gate(isAdmin), async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'rol_invalido' });
  if (b.role === 'admin' && R(req) !== 'superadmin') return res.status(403).json({ error: 'solo_superadmin_crea_admin' });
  if (email === OWNER_EMAIL) return res.status(409).json({ error: 'reservado' });
  const jid = b.role === 'juez' ? intId(b.judge_id) : null;
  if (b.role === 'juez' && !(jid && await one('SELECT id FROM fq_judges WHERE id=:j AND tenant_id=:t', { j: jid, t: TENANT }))) return res.status(400).json({ error: 'juez_requerido' });
  const pf = b.pasofino === true;
  const pw = pf ? null : tempPassword();
  const [rows] = await exec(`INSERT INTO fq_users (tenant_id,email,name,role,judge_id,password_hash,must_change,auth_pasofino) VALUES (:t,:e,:n,:r,:j,:h,:m,:pf)
    ON CONFLICT DO NOTHING RETURNING id,email,role,auth_pasofino`, { t: TENANT, e: email, n: str(b.name, 120) || null, r: b.role, j: jid, h: pf ? null : await bcrypt.hash(pw, 12), m: !pf, pf });
  if (!rows.length) return res.status(409).json({ error: 'ya_existe' });
  audit(req.user, 'usuario_creado', email + ' (' + b.role + (pf ? ', clave de Paso Fino' : '') + ')');
  res.status(201).json({ ...rows[0], temp_password: pw });
});
api.patch('/usuarios/:id', gate(isAdmin), async (req, res) => {
  const u = await one('SELECT * FROM fq_users WHERE id=:id AND tenant_id=:t', { id: intId(req.params.id), t: TENANT });
  if (!u || u.role === 'superadmin' || u.id === req.user.id) return res.status(404).json({ error: 'not_found' });
  if (u.role === 'admin' && R(req) !== 'superadmin') return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  let pw = null;
  if (b.reset_password && u.auth_pasofino) return res.status(400).json({ error: 'usa_clave_paso_fino' });
  if (b.reset_password) {
    pw = tempPassword();
    await exec('UPDATE fq_users SET password_hash=:h, must_change=TRUE WHERE id=:id AND tenant_id=:t', { h: await bcrypt.hash(pw, 12), id: u.id, t: TENANT });
  }
  if (b.active !== undefined) await exec('UPDATE fq_users SET active=:a WHERE id=:id AND tenant_id=:t', { a: !!b.active, id: u.id, t: TENANT });
  audit(req.user, 'usuario_editado', u.email + (pw ? ' (contraseña restablecida)' : '') + (b.active !== undefined ? (b.active ? ' activado' : ' desactivado') : ''));
  res.json({ ok: true, temp_password: pw });
});
api.get('/ajustes', gate(canRead), async (req, res) => res.json({ reglas: await store.reglas(TENANT), por_defecto: engine.DEFAULTS }));
api.put('/ajustes', gate(isAdmin), async (req, res) => {
  const b = req.body || {}; const r = {};
  if (b.puesto_fuera !== undefined) { const v = String(b.puesto_fuera).replace(/\s/g, ''); if (!/^(n\+\d|\d{1,2})$/.test(v)) return res.status(400).json({ error: 'puesto_fuera_invalido' }); r.puesto_fuera = v; }
  for (const [k, lo, hi] of [['comparacion_min_jueces', 2, 5], ['comparacion_min_ejemplares', 1, 10], ['f1_umbral', 1, 30], ['puestos_f2', 3, 10]]) {
    if (b[k] !== undefined) { const v = Number(b[k]); if (!Number.isInteger(v) || v < lo || v > hi) return res.status(400).json({ error: k + '_invalido' }); r[k] = v; }
  }
  if (b.mj_significado !== undefined) r.mj_significado = str(b.mj_significado, 80) || engine.DEFAULTS.mj_significado;
  await exec("UPDATE fq_settings SET reglas = reglas || CAST(:r AS jsonb), updated_at=NOW() WHERE tenant_id=:t", { r: JSON.stringify(r), t: TENANT });
  audit(req.user, 'reglas_editadas', JSON.stringify(r));
  res.json({ reglas: await store.reglas(TENANT) });
});
api.get('/actividad', gate(isAdmin), async (req, res) => {
  res.json(await sel('SELECT user_email,action,detail,created_at FROM fq_activity WHERE tenant_id=:t ORDER BY id DESC LIMIT 200', { t: TENANT }));
});

api.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'archivo_muy_grande' });
  console.error('[fedequina]', err && err.message);
  res.status(500).json({ error: 'internal' });
});

// Express 4 no atrapa rechazos de manejadores async: un error no debe tumbar el proceso.
function wrapAll(r) {
  for (const layer of r.stack) {
    const ls = layer.route ? layer.route.stack : [layer];
    for (const l of ls) {
      const h = l.handle;
      if (typeof h !== 'function' || h.length > 3 || h.__fq) continue;
      const w = function (req, res, next) { try { const p = h(req, res, next); if (p && typeof p.catch === 'function') p.catch(next); } catch (e) { next(e); } };
      w.__fq = true; l.handle = w;
    }
  }
}
wrapAll(api);

module.exports = router;
module.exports._test = { store, engine, importer, TENANT, setPasoFino: (f) => { verifyPasoFino = f; } };
