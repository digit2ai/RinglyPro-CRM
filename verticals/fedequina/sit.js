'use strict';
/**
 * Fedequinas · SIT. node -e "require('dotenv').config();require('./verticals/fedequina/sit.js')"
 * Cero llaves externas. Corre en un inquilino desechable (990777) y borra lo suyo al final.
 * T4-T6 usan los Excel reales SOLO si están en FEDEQUINA_SAMPLES_DIR (por defecto ~/Desktop):
 * los archivos no van al repositorio porque la evaluación de jueces es información sensible.
 */
process.env.FEDEQUINA_TENANT_ID = '990777';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sit-secret-sit-secret-1234';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const bcrypt = require('bcryptjs');
const XLSX = require('xlsx');
const E = require('./src/engine');
const I = require('./src/importer');

let pass = 0, fail = 0; const skipped = [];
const ok = (c, m) => { if (c) { pass++; } else { fail++; console.log('  FAIL', m); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m + ' — esperado ' + JSON.stringify(b) + ', obtenido ' + JSON.stringify(a));

/* ── motor puro ─────────────────────────────────────────────── */
// T2 · Formato A, cat. 12 Feria de las Flores
const A = E.union([[5, 4, 7, 10, 12, 18], [4, 6, 10, 12, 18], [5, 6, 7, 9, 10, 18]]);
eq(A, [4, 5, 6, 7, 9, 10, 12, 18], 'T2 pasan 8 ejemplares');
ok(!E.requiereF1(A), 'T2 no requiere F1 con 8');
ok(E.requiereF1([1, 2, 3, 4, 5, 6, 7, 8, 9]), 'F1 obligatorio con 9');
// T3 · Comparación
const C3 = E.comparacion([[4, 6, 12], [5, 6, 7]]);
ok(!C3.valida && JSON.stringify(C3.coinciden) === '[6]', 'T3 no hay comparación válida (solo coincide el 6)');
ok(E.comparacion([[4, 6, 12], [4, 6, 7]]).valida, 'comparación válida con 4 y 6');
// T1 · Cómputo
const F2 = [{ key: 'A', f2: [7, 5, 4, 12, 6] }, { key: 'B', f2: [6, 12, 4, 7, 5] }, { key: 'C', f2: [7, 6, 5, 4, 12] }];
const c1 = E.computar({ jueces: F2, nPuestos: 5 });
const tot = Object.fromEntries(c1.filas.map((f) => [f.ejemplar, f.total]));
eq([tot[7], tot[6], tot[5], tot[4], tot[12]], [6, 8, 10, 10, 11], 'T1 totales');
eq(c1.estado, 'REQUIERE_DESEMPATE', 'T1 empate 5 y 4 => REQUIERE_DESEMPATE');
eq(c1.empates[0].ejemplares, [4, 5], 'T1 empatan 4 y 5');
const c1b = E.computar({ jueces: F2, nPuestos: 5, desempate: [5, 4] });
eq(c1b.premiados.map((p) => p.ejemplar), [7, 6, 5, 4, 12], 'T1 resultado tras desempate A-B-C');
eq(c1b.estado, 'COMPUTADA', 'T1 sin empates tras el desempate');
const of = { 7: 1, 6: 2, 5: 3, 4: 4, 12: 5 };
const des = (f2) => f2.reduce((s, e, i) => s + E.desviacion(of[e], i + 1), 0);
eq([des(F2[0].f2), des(F2[1].f2), des(F2[2].f2)], [6, 10, 0], 'T1 desviaciones Duque 6, Beltrán 10, Castelblanco 0');
// validaciones del F-2
eq(E.validarF2([7, 7, 4], A).map((x) => x.error), ['repetido'], 'F-2 con ejemplar repetido');
eq(E.validarF2([7, 99], A).map((x) => x.error), ['no_clasificado'], 'F-2 con ejemplar que no pasó el A');
eq(E.puestoFuera(6), 7, 'convención n+1 con 6 premiados');
eq(E.puestoFuera(5, { puesto_fuera: '9' }), 9, 'convención configurable');
// discrepancia (Rionegro P2 cat 30: el 15 con 6 puntos 1.º sobre el 12 con 5)
ok(E.discrepancias([{ ejemplar: 15, puesto_oficial: 1, total: 6 }, { ejemplar: 12, puesto_oficial: 2, total: 5 }]).length === 1, 'discrepancia detectada');
ok(E.discrepancias([{ ejemplar: 5, puesto_oficial: 3, total: 10 }, { ejemplar: 4, puesto_oficial: 4, total: 10 }]).length === 0, 'un empate no es discrepancia');
const ind = E.indicadores([{ categoria: 1, ejemplar: 7, desviacion: 0, puesto_juez: 1, puesto_oficial: 1, juzgados: 14 }, { categoria: 1, ejemplar: 6, desviacion: 2, puesto_juez: 3, puesto_oficial: 1 + 1, juzgados: 14 }]);
eq([ind.ejemplares_juzgados, ind.dpe, ind.concordancia_exacta, ind.coincidencia_ganador], [14, 1, 50, 100], 'indicadores: JUZ una vez por categoría, DPE, concordancia, ganador');

/* ── importador ─────────────────────────────────────────────── */
eq(I.andarDe('TROCHA Y \n GALOPE (P2)').code, 'P2', 'andar P2 antes que P3');
eq(I.andarDe('TROCHA COLOMBIANA (P3)').code, 'P3', 'andar P3');
eq(I.andarDe('MIÉRCOLES 25 FEBRERO PASO FINO (P4)').code, 'P4', 'andar con día');
eq(I.diaDe('MIÉRCOLES 25 FEBRERO PASO FINO (P4)'), 'MIÉRCOLES 25 FEBRERO', 'día extraído');
eq(I.fechasDe('12 - 13 Y 14 DE JUNI DE 2026'), { inicio: '2026-06-12', fin: '2026-06-14', temporada: 2026 }, 'fecha con error de tipeo');
eq(I.fechasDe('30 - 31 DE MARZO - 1 ABRIL', 2026).fin, '2026-04-01', 'fecha sin año usa la temporada');
// hoja sintética: resumen a la derecha de SUMA, fila TOTAL y número suelto no deben entrar
const sint = [['EXPO PRUEBA - ASOC'], ['1 - 2 DE MAYO DE 2026'],
  ['ANDAR', 'CAT', 'JUZ', 'Or EJ.', 'PTO.', 'JUEZ UNO', 'DES.', 'JUEZ DOS', 'DES.', 'JUEZ TRES', 'DES', 'SUMA', '', 'JUEZ UNO', 17, 43],
  ['', '', '', '', '', 'JUEZ A', '', 'JUEZ B', '', 'JUEZ C', '', ''],
  ['PASO FINO (P4)', 1, 9, 3, 1, 1, 0, 2, 1, 1, 0, 4],
  ['', '', '', 5, 2, 2, 0, 1, 1, 3, 1, 6],
  ['TOTAL', 1, 9, 2, '', '', 1, '', 2, '', 1, '']];
const ps = I.parseSheet('PRUEBA', sint);
eq([ps.categorias.length, ps.categorias[0].filas.length, ps.categorias[0].jueces.length], [1, 2, 3], 'hoja sintética: 1 categoría, 2 filas, 3 jueces (resumen ignorado)');
eq(ps.asociacion, 'ASOC', 'asociación = texto tras el último " - "');
ok(I.parseSheet('TABLA DE DATOS', sint) === null, 'TABLA DE DATOS se ignora');

const DIR = process.env.FEDEQUINA_SAMPLES_DIR || path.join(os.homedir(), 'Desktop');
const RIO = path.join(DIR, 'DESVIACIONES RIONEGRO LAS FLORES 4-8 AGOSTO 2026.xlsx');
const CEJ = path.join(DIR, 'DESVIACIONES 2026 CEJ.xlsx');
const load = (f) => { const wb = XLSX.readFile(f); return wb.SheetNames.map((n) => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' }) })); };
if (fs.existsSync(RIO)) {
  const e = I.parseWorkbook(load(RIO)).exposiciones[0];
  const b1 = e.categorias.filter((c) => c.bloque === 1);
  const td = Object.fromEntries(I.tablaDeDatos(b1).map((r) => [r.juez, r.desviacion]));
  eq([td['FERNANDO VASQUEZ'], td['DANIEL HIGUITA'], td['JAIRO GONZÁLEZ'], td['JORGE DUQUE'], td['HENRY BELTRAN'], td['BAYARDO CASTELBLANCO']], [8, 5, 10, 22, 21, 9], 'T4 totales Trote y Galope Rionegro');
  eq([b1.reduce((s, c) => s + c.juzgados, 0), b1.reduce((s, c) => s + c.premiados, 0)], [170, 64], 'T4 juzgados 170, premiados 64');
  const c30 = e.categorias.find((c) => c.gait_code === 'P2' && c.numero === 30);
  ok(c30 && c30.discrepancias.length > 0, 'T6 cat. 30 Trocha y Galope en discrepancias');
} else skipped.push('T4/T6 (falta el Excel de Rionegro en ' + DIR + ')');
if (fs.existsSync(CEJ)) {
  const p = I.parseWorkbook(load(CEJ));
  let cats = 0, rows = 0, juz = 0;
  for (const x of p.exposiciones) for (const c of x.categorias) { cats++; rows += c.premiados; juz += c.juzgados || 0; }
  eq([p.exposiciones.length, cats, rows, juz], [24, 1383, 5077, 8086], 'T5 CEJ 2026: exposiciones, categorías, filas, juzgados');
} else skipped.push('T5 (falta el Excel CEJ en ' + DIR + ')');

/* ── estructura (lo que una prueba en vivo no ve) ───────────── */
const src = ['index.js', 'store.js', 'engine.js', 'importer.js', 'reports.js', 'schema.js'].map((f) => fs.readFileSync(path.join(__dirname, 'src', f), 'utf8')).join('\n');
ok(!/sendgrid|nodemailer|twilio|anthropic/i.test(src), 'no hay transporte de correo/SMS ni llamada a modelo en la vertical');
ok(!fs.existsSync(path.join(__dirname, '..', '..', 'data', 'fedequina')) && !fs.readdirSync(path.join(__dirname)).some((f) => /\.xlsx$|\.pdf$/i.test(f)), 'los Excel/PDF de jueces no están en el repositorio');
const idx = fs.readFileSync(path.join(__dirname, 'src', 'index.js'), 'utf8');
ok(!/req\.body[^\n]*tenant_id/.test(idx), 'tenant_id nunca se lee del cuerpo');
ok(/api\.use\(\(req, res, next\) => \(R\(req\) === 'juez'/.test(idx) && idx.indexOf("api.get('/mi-ficha'") < idx.indexOf("R(req) === 'juez' ? res.status(404)"), 'el rol juez solo alcanza /mi-ficha');

/* ── presentación narrada ──────────────────────────────────── */
{
  const deck = fs.readFileSync(path.join(__dirname, 'public', 'presentacion.html'), 'utf8');
  const narr = eval(deck.match(/var NARR = (\[[\s\S]*?\]);/)[1]);
  eq((deck.match(/<section class="slide/g) || []).length, narr.length, 'presentación: una narración por lámina');
  ok(narr.every((t) => t.length <= 2000), 'presentación: cada narración cabe en la voz');
  ok([...deck.matchAll(/src="\/fedequina\/presentacion\/([^"]+)"/g)].every((m) => fs.existsSync(path.join(__dirname, 'public', 'presentacion', m[1]))), 'presentación: cada captura existe');
  const reales = require('./src/schema').JUECES.map((j) => I.fold(j[0]));
  ok(!reales.some((n) => I.fold(deck).includes(n)), 'presentación: ningún juez real aparece (datos de ejemplo)');
  ok(idx.indexOf("'/presentacion'") < idx.indexOf('express.static'), 'la ruta /presentacion va antes del static');
}

/* ── HTTP contra la base (inquilino desechable) ─────────────── */
async function http_() {
  const router = require('./src/index');
  const { store, TENANT } = router._test;
  const app = express(); app.use('/fedequina', router);
  const server = http.createServer(app); await new Promise((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port + '/fedequina/api/v1';
  const jar = {};
  async function req(who, method, url, body, opts = {}) {
    const h = { Cookie: jar[who] || '' };
    if (!opts.noHeader) h['X-Fedequina'] = '1';
    let b;
    if (body instanceof FormData) b = body; else if (body) { h['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    const r = await fetch(base + url, { method, headers: h, body: b });
    const sc = r.headers.get('set-cookie'); if (sc) jar[who] = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { s: r.status, j: ct.includes('json') ? await r.json() : null };
  }
  const T = TENANT;
  const clean = async () => {
    for (const t of ['fq_judge_placements', 'fq_placements', 'fq_card_entries', 'fq_cards', 'fq_category_judges', 'fq_categories', 'fq_exposition_judges', 'fq_expositions', 'fq_judge_aliases', 'fq_users', 'fq_activity', 'fq_associations', 'fq_settings']) await store.exec(`DELETE FROM ${t} WHERE tenant_id=:t`, { t: T });
    await store.exec('DELETE FROM fq_judges WHERE tenant_id=:t', { t: T });
  };
  try {
    let h = await fetch(base.replace('/api/v1', '') + '/health').then((r) => r.json());
    ok(h.database, 'health: base de datos');
    await clean();
    const sch = require('./src/schema'); await sch.init(require('./src/db'), T);
    const pw = 'Sit-Clave-Larga-2026';
    const hash = await bcrypt.hash(pw, 4);
    for (const [e, r] of [['sit-fq-admin@example.com', 'admin'], ['sit-fq-aud@example.com', 'auditor']]) await store.exec('INSERT INTO fq_users (tenant_id,email,role,password_hash) VALUES (:t,:e,:r,:h)', { t: T, e, r, h: hash });
    eq((await req('x', 'GET', '/panel')).s, 401, 'sin sesión: 401');
    eq((await req('adm', 'POST', '/auth/login', { email: 'sit-fq-admin@example.com', password: 'mala' })).s, 401, 'contraseña errada: 401');
    eq((await req('adm', 'POST', '/auth/login', { email: 'sit-fq-admin@example.com', password: pw })).s, 200, 'login admin');
    await req('aud', 'POST', '/auth/login', { email: 'sit-fq-aud@example.com', password: pw });
    eq((await req('adm', 'POST', '/exposiciones', { nombre: 'X' }, { noHeader: true })).s, 403, 'sin cabecera X-Fedequina: 403');
    const js = (await req('adm', 'GET', '/jueces')).j;
    const jid = (n) => js.find((j) => j.nombre_canonico === n).id;
    ok(js.length >= 21, 'jueces sembrados');
    const ex = await req('adm', 'POST', '/exposiciones', { nombre: 'SIT 67 FERIA DE LAS FLORES - ASDESILLA', asociacion: 'ASDESILLA', fecha_inicio: '2026-08-04', fecha_fin: '2026-08-08', tenant_id: 1,
      jueces: [{ judge_id: jid('JORGE DUQUE'), letra: 'A' }, { judge_id: jid('HENRY BELTRÁN'), letra: 'B' }, { judge_id: jid('BAYARDO CASTELBLANCO'), letra: 'C' }] });
    eq(ex.s, 201, 'crear exposición');
    ok((await store.one('SELECT tenant_id FROM fq_expositions WHERE id=:i', { i: ex.j.id })).tenant_id === T, 'tenant_id del cuerpo ignorado');
    eq((await req('aud', 'POST', '/exposiciones/' + ex.j.id + '/categorias', { gait_code: 'P1', numero_categoria: 12, jueces: [1] })).s, 404, 'auditor no captura');
    eq((await req('adm', 'POST', '/exposiciones/' + ex.j.id + '/categorias', { gait_code: 'P1', numero_categoria: 12, jueces: [jid('JORGE DUQUE'), jid('HENRY BELTRÁN')] })).s, 400, 'panel par rechazado');
    const cat = await req('adm', 'POST', '/exposiciones/' + ex.j.id + '/categorias', { gait_code: 'P1', numero_categoria: 12, juzgados: 14, jueces: [jid('JORGE DUQUE'), jid('HENRY BELTRÁN'), jid('BAYARDO CASTELBLANCO')] });
    eq(cat.s, 201, 'crear categoría 12');
    const cid = cat.j.id; const card = (b) => req('adm', 'POST', '/categorias/' + cid + '/tarjetas', b);
    await card({ tipo: 'A', judge_id: jid('JORGE DUQUE'), ejemplares: '5 4 7 10 12 18' });
    await card({ tipo: 'A', judge_id: jid('HENRY BELTRÁN'), ejemplares: '4 6 10 12 18' });
    let st = (await card({ tipo: 'A', judge_id: jid('BAYARDO CASTELBLANCO'), ejemplares: '5 6 7 9 10 18' })).j;
    eq(st.formato_a.clasificados, [4, 5, 6, 7, 9, 10, 12, 18], 'T2 por HTTP: 8 clasificados');
    ok(!st.formato_a.requiere_f1, 'T2 por HTTP: sin F1');
    await card({ tipo: 'COMPARACION', judge_id: jid('HENRY BELTRÁN'), ejemplares: '4 6 12' });
    st = (await card({ tipo: 'COMPARACION', judge_id: jid('BAYARDO CASTELBLANCO'), ejemplares: '5 6 7' })).j;
    ok(st.comparacion && !st.comparacion.valida, 'T3 por HTTP: sin comparación');
    eq((await card({ tipo: 'F2', judge_id: jid('JORGE DUQUE'), ejemplares: '7 5 4 12 99' })).s, 400, 'F-2 con ejemplar no clasificado: 400');
    eq((await card({ tipo: 'F2', judge_id: jid('JORGE DUQUE'), ejemplares: '7 5 5 12 6' })).s, 400, 'F-2 con repetido: 400');
    eq((await card({ tipo: 'F2', judge_id: 999999, ejemplares: '7 5 4 12 6' })).s, 400, 'F-2 de un juez fuera de la categoría: 400');
    await card({ tipo: 'F2', judge_id: jid('JORGE DUQUE'), ejemplares: '7 5 4 12 6' });
    await card({ tipo: 'F2', judge_id: jid('HENRY BELTRÁN'), ejemplares: '6 12 4 7 5' });
    st = (await card({ tipo: 'F2', judge_id: jid('BAYARDO CASTELBLANCO'), ejemplares: '7 6 5 4 12' })).j;
    eq(st.categoria && st.categoria.estado, 'REQUIERE_DESEMPATE', 'T1 por HTTP: requiere desempate');
    st = (await req('adm', 'POST', '/categorias/' + cid + '/tarjetas', { tipo: 'DESEMPATE', ejemplares: '5 4' })).j;
    eq([st.categoria.estado, st.computo.premiados.map((p) => p.ejemplar)], ['CAPTURA', [7, 6, 5, 4, 12]], 'T1 por HTTP: desempate A-B-C deja 7 6 5 4 12');
    const cerr = await req('adm', 'POST', '/categorias/' + cid + '/cerrar', { oficial: '7 6 5 4 12' });
    eq([cerr.s, cerr.j.categoria.estado], [200, 'CERRADA'], 'cierre sin discrepancia');
    eq((await card({ tipo: 'F2', judge_id: jid('JORGE DUQUE'), ejemplares: '7 5 4 12 6' })).s, 409, 'una categoría cerrada no se recaptura');
    const fd = async (n) => (await req('adm', 'GET', '/jueces/' + jid(n) + '/ficha')).j.general.desviacion_total;
    eq([await fd('JORGE DUQUE'), await fd('HENRY BELTRÁN'), await fd('BAYARDO CASTELBLANCO')], [6, 10, 0], 'T1 por HTTP: desviaciones 6, 10, 0');
    const fic = (await req('adm', 'GET', '/jueces/' + jid('JORGE DUQUE') + '/ficha')).j;
    eq([fic.por_andar[0].nombre, fic.tendencia[0].nombre], ['Trote y Galope', 'SIT 67 FERIA DE LAS FLORES - ASDESILLA'], 'ficha: el andar y la exposición conservan su nombre (no el del juez)');
    // discrepancia: categoría donde el oficial no sigue los puntos
    const c2 = (await req('adm', 'POST', '/exposiciones/' + ex.j.id + '/categorias', { gait_code: 'P2', numero_categoria: 30, juzgados: 17, jueces: [jid('JORGE DUQUE'), jid('HENRY BELTRÁN'), jid('BAYARDO CASTELBLANCO')] })).j.id;
    const card2 = (j, e) => req('adm', 'POST', '/categorias/' + c2 + '/tarjetas', { tipo: 'F2', judge_id: jid(j), ejemplares: e });
    await card2('JORGE DUQUE', '15 12 2 7 3'); await card2('HENRY BELTRÁN', '15 12 2 7 3'); await card2('BAYARDO CASTELBLANCO', '4 1 3 2 5');
    const sinM = await req('adm', 'POST', '/categorias/' + c2 + '/cerrar', { oficial: '1 15 12 2 7' });
    eq(sinM.s, 409, 'discrepancia sin motivo: 409');
    eq((await req('adm', 'POST', '/categorias/' + c2 + '/cerrar', { oficial: '1 15 12 2 7', motivo: 'correccion_secretaria' })).s, 200, 'discrepancia con motivo cierra');
    const dl = (await req('adm', 'GET', '/discrepancias')).j;
    ok(dl.some((x) => x.id === c2 && x.motivo_discrepancia === 'correccion_secretaria'), 'aparece en el reporte de discrepancias');
    // un desempate registrado que el oficial invierte es discrepancia
    const c3 = (await req('adm', 'POST', '/exposiciones/' + ex.j.id + '/categorias', { gait_code: 'P1', numero_categoria: 13, juzgados: 14, jueces: [jid('JORGE DUQUE'), jid('HENRY BELTRÁN'), jid('BAYARDO CASTELBLANCO')] })).j.id;
    const card3 = (b) => req('adm', 'POST', '/categorias/' + c3 + '/tarjetas', b);
    await card3({ tipo: 'F2', judge_id: jid('JORGE DUQUE'), ejemplares: '7 5 4 12 6' }); await card3({ tipo: 'F2', judge_id: jid('HENRY BELTRÁN'), ejemplares: '6 12 4 7 5' });
    await card3({ tipo: 'F2', judge_id: jid('BAYARDO CASTELBLANCO'), ejemplares: '7 6 5 4 12' }); await card3({ tipo: 'DESEMPATE', ejemplares: '5 4' });
    eq((await req('adm', 'POST', '/categorias/' + c3 + '/cerrar', { oficial: '7 6 4 5 12' })).s, 409, 'oficial que invierte el desempate A-B-C exige motivo');
    eq((await card3({ tipo: 'A', judge_id: jid('JORGE DUQUE'), ejemplares: Array.from({ length: 250 }, (_, i) => i + 1).join(' ') })).s, 400, 'lista de más de 200 ejemplares rechazada');
    eq((await req('adm', 'POST', '/categorias/' + cid + '/reabrir')).s, 200, 'reabrir categoría con tablillas');
    ok(!(await store.one('SELECT 1 AS x FROM fq_placements WHERE category_id=:c', { c: cid })), 'reabrir borra los resultados viejos');
    await req('adm', 'POST', '/categorias/' + cid + '/cerrar', { oficial: '7 6 5 4 12' });
    // rol juez
    const nu = await req('adm', 'POST', '/usuarios', { email: 'sit-fq-juez@example.com', role: 'juez', judge_id: jid('JORGE DUQUE') });
    eq(nu.s, 201, 'crear usuario juez con contraseña temporal');
    await req('juez', 'POST', '/auth/login', { email: 'sit-fq-juez@example.com', password: nu.j.temp_password });
    eq((await req('juez', 'GET', '/mi-ficha')).s, 403, 'debe cambiar la contraseña antes');
    eq((await req('juez', 'POST', '/auth/password', { current: nu.j.temp_password, new: 'Nueva-Clave-Juez-2026' })).s, 200, 'cambio de contraseña');
    const mf = await req('juez', 'GET', '/mi-ficha');
    ok(mf.s === 200 && mf.j.general.desviacion_total === 6 + 9 && !mf.j.concordancia_colegas, 'juez ve solo su ficha, sin colegas');
    eq((await req('juez', 'GET', '/panel')).s, 404, 'juez no ve el panel');
    // cuenta con la contraseña de Paso Fino (verificador falso: nunca se llama a pasofino.app desde la prueba)
    router._test.setPasoFino(async (e, p) => e === 'sit-fq-pf@example.com' && p === 'Clave-De-PasoFino-1');
    const pfu = await req('adm', 'POST', '/usuarios', { email: 'sit-fq-pf@example.com', role: 'auditor', pasofino: true });
    ok(pfu.s === 201 && pfu.j.auth_pasofino && !pfu.j.temp_password, 'usuario con clave de Paso Fino: sin contraseña temporal');
    ok(!(await store.one("SELECT password_hash FROM fq_users WHERE email='sit-fq-pf@example.com' AND tenant_id=:t", { t: T })).password_hash, 'no se guarda ninguna contraseña');
    eq((await req('pf', 'POST', '/auth/login', { email: 'sit-fq-pf@example.com', password: 'otra' })).s, 401, 'clave de Paso Fino errada: 401');
    eq((await req('pf', 'POST', '/auth/login', { email: 'sit-fq-pf@example.com', password: 'Clave-De-PasoFino-1' })).s, 200, 'entra con la clave de Paso Fino');
    eq((await req('pf', 'GET', '/panel')).s, 200, 'sesión válida, sin cambio obligatorio de clave');
    eq((await req('pf', 'POST', '/auth/password', { current: 'x', new: 'Nueva-Clave-Larga-1' })).s, 400, 'no cambia su clave aquí');
    eq((await req('adm', 'PATCH', '/usuarios/' + pfu.j.id, { reset_password: true })).s, 400, 'no se restablece una clave de Paso Fino');
    await req('adm', 'PATCH', '/usuarios/' + pfu.j.id, { active: false });
    eq((await req('pf', 'GET', '/panel')).s, 401, 'desactivar corta la sesión');
    eq((await req('juez', 'GET', '/jueces/' + jid('HENRY BELTRÁN') + '/ficha')).s, 404, 'juez no ve la ficha de otro');
    eq((await req('juez', 'GET', '/exposiciones/' + ex.j.id)).s, 404, 'juez no ve la planilla');
    eq((await req('aud', 'GET', '/panel')).s, 200, 'auditor ve el panel');
    eq((await req('aud', 'POST', '/usuarios', { email: 'x@y.co', role: 'auditor' })).s, 404, 'auditor no crea usuarios');
    eq((await req('adm', 'POST', '/usuarios', { email: 'z@y.co', role: 'admin' })).s, 403, 'solo el superadmin crea admins');
    // otro inquilino no se ve
    const foreign = await store.one("SELECT id FROM fq_expositions WHERE tenant_id<>:t LIMIT 1", { t: T });
    if (foreign) eq((await req('adm', 'GET', '/exposiciones/' + foreign.id)).s, 404, 'exposición de otro inquilino: 404');
    // importación por HTTP
    if (fs.existsSync(RIO)) {
      const fdx = () => { const f = new FormData(); f.append('archivo', new Blob([fs.readFileSync(RIO)]), 'rio.xlsx'); return f; };
      const pv = await req('adm', 'POST', '/importar/vista-previa', fdx());
      ok(pv.s === 200 && pv.j.exposiciones.length === 1 && pv.j.alias_pendientes.length > 0, 'vista previa con alias pendientes');
      const cf = await req('adm', 'POST', '/importar/confirmar', fdx());
      eq([cf.s, cf.j.categorias], [200, 66], 'importación Rionegro: 66 categorías');
      const exi = (await req('adm', 'GET', '/exposiciones')).j.find((x) => /RIONEGRO/.test(x.nombre));
      const pn = (await req('adm', 'GET', '/panel?exposicion=' + exi.id + '&seccion=P1')).j.jueces;
      const by = Object.fromEntries(pn.map((r) => [r.nombre, r.desviacion_total]));
      eq([by['FERNANDO VÁSQUEZ'], by['DANIEL HIGUITA'], by['JAIRO GONZÁLEZ'], by['JORGE DUQUE'], by['HENRY BELTRÁN'], by['BAYARDO CASTELBLANCO']], [8, 5, 10, 22, 21, 9], 'T4 por HTTP: panel P1 de Rionegro');
      const imp = (await req('adm', 'GET', '/exposiciones/' + exi.id)).j.categorias[0].id;
      eq((await req('adm', 'POST', '/categorias/' + imp + '/reabrir')).s, 409, 'una categoría importada no se reabre');
      const again = await req('adm', 'POST', '/importar/confirmar', fdx());
      eq([again.j.importadas.length, again.j.saltadas.length], [0, 1], 'reimportar no duplica');
      const pl = await fetch(base + '/reportes/tabla-de-datos.xlsx?exposicion=' + exi.id, { headers: { Cookie: jar.adm } });
      ok(pl.status === 200 && /spreadsheet/.test(pl.headers.get('content-type')), 'exporta TABLA DE DATOS');
      const pdf = await fetch(base + '/reportes/juez/' + jid('JORGE DUQUE') + '.pdf', { headers: { Cookie: jar.adm } });
      ok(pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 1000, 'exporta informe PDF');
    } else skipped.push('importación por HTTP');
  } finally {
    await clean().catch((e) => console.log('limpieza:', e.message));
    server.close();
  }
}

(async () => {
  if (process.env.DATABASE_URL || process.env.CRM_DATABASE_URL) {
    try { await http_(); } catch (e) { fail++; console.log('  FAIL HTTP', e && (e.stack || e.message)); }
  } else skipped.push('HTTP y base de datos (sin DATABASE_URL)');
  console.log(`\nFedequinas SIT: ${pass}/${pass + fail}${skipped.length ? '  · NO CUBIERTO: ' + skipped.join('; ') : ''}`);
  process.exit(fail ? 1 : 0);
})();
