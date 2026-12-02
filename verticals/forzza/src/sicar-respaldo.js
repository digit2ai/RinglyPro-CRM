'use strict';
/**
 * Respaldo de SICAR (.sr) — lector puro: sin base de datos y sin red.
 *
 * QUÉ ES UN .sr (medido en el respaldo real de Forzza, 1-dic-2026): un ZIP con tres archivos,
 *   respaldo_AAMMDD.html  (página de presentación, se ignora)
 *   respaldo_AAMMDD.xml   (manifiesto: empresa, fecha y CUÁNTOS RENGLONES tiene cada tabla)
 *   respaldo_AAMMDD_.sql  (volcado completo de MySQL 5.6 de la base «sicar»: 308 tablas)
 * Sin contraseña ni cifrado. El texto viene en UTF-8 aunque la base diga latin1.
 *
 * CÓMO SE LEE
 *  - El ZIP se recorre a mano (directorio central) y el .sql se descomprime en flujo: nunca está
 *    entero en memoria (pesa ~110 MB y crece). Solo se guardan las tablas que la app usa
 *    (TABLAS); el resto (usuarios, contraseñas, sellos digitales, certificados) se salta sin leer.
 *  - Cada tabla leída se compara con el conteo del manifiesto: un respaldo cortado o editado
 *    no cuadra y se rechaza entero (nunca se carga a medias).
 *
 * plan(d, hoy) convierte las tablas en lo que la app guarda: clientes, proveedores, cuentas por
 * cobrar y por pagar (con sus abonos y notas de crédito), historial de ventas/compras/abonos y
 * el inventario. Es la misma regla de SICAR: saldo = total − abonos vigentes − notas de crédito
 * aplicadas. Comprobado en el respaldo real: los 6,025 créditos «pagados» dan saldo 0 exacto y
 * los 353 abiertos dan saldo positivo.
 */
const zlib = require('zlib');

// Columnas que se leen de cada tabla (las demás se descartan al leer).
const TABLAS = {
  cliente: ['cli_id', 'nombre', 'rfc', 'telefono', 'celular', 'status', 'limite', 'diasCredito'],
  proveedor: ['pro_id', 'nombre', 'rfc', 'telefono', 'celular', 'status', 'diasCredito'],
  venta: ['ven_id', 'fecha', 'total', 'totalCompra', 'totalUtilidad', 'status', 'tic_id', 'not_id', 'rem_id', 'caj_id'],
  nota: ['not_id', 'cli_id'],
  ticket: ['tic_id', 'cli_id'],
  remision: ['rem_id', 'cli_id'],
  facturacfdiven: ['fcf_id', 'ven_id', 'status'],
  creditocliente: ['ccl_id', 'fechaLimite', 'total', 'status', 'cli_id', 'ven_id'],
  abonocliente: ['acl_id', 'fecha', 'total', 'status', 'ccl_id', 'tpa_id'],
  creditoclientenotcre: ['ccl_id', 'ncr_id', 'total', 'status'],
  notacredito: ['ncr_id', 'folio', 'serieFolio', 'fecha', 'total', 'totalCompra', 'totalUtilidad', 'status', 'cli_id', 'caj_id'],
  compra: ['com_id', 'folio', 'serieFolio', 'fecha', 'total', 'gasto', 'status', 'pro_id', 'caj_id'],
  creditoproveedor: ['cpr_id', 'fechaLimite', 'total', 'status', 'pro_id', 'com_id'],
  abonoproveedor: ['apr_id', 'fecha', 'total', 'status', 'cpr_id', 'tpa_id'],
  creditoproveedornotcre: ['cpr_id', 'ncp_id', 'total', 'status'],
  notacreditopro: ['ncp_id', 'folio', 'serieFolio', 'fecha', 'total', 'status', 'pro_id'],
  articulo: ['art_id', 'clave', 'descripcion', 'servicio', 'existencia', 'precioCompra', 'preCompraProm', 'precio1', 'status', 'cat_id'],
  categoria: ['cat_id', 'nombre', 'dep_id'],
  departamento: ['dep_id', 'nombre'],
  tipopago: ['tpa_id', 'nombre', 'abr'],
  caja: ['caj_id', 'nombre']
};
// Sin estas no hay nada que cargar.
const OBLIGATORIAS = ['cliente', 'proveedor', 'venta', 'creditocliente', 'abonocliente', 'compra', 'creditoproveedor', 'abonoproveedor'];
const MAX_SQL = 3 * 1024 * 1024 * 1024; // tope de lo descomprimido (bomba ZIP)
const MAX_LINEA = 96 * 1024 * 1024;

/* ── ZIP: directorio central ─────────────────────────────────────────── */
function entradasZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) return { error: 'no_es_respaldo' };
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return { error: 'respaldo_danado' };
  const n = buf.readUInt16LE(eocd + 10), off = buf.readUInt32LE(eocd + 16);
  const out = [];
  let p = off;
  for (let k = 0; k < n; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return { error: 'respaldo_danado' };
    const metodo = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const ln = buf.readUInt16LE(p + 28), le = buf.readUInt16LE(p + 30), lc = buf.readUInt16LE(p + 32), loc = buf.readUInt32LE(p + 42);
    const nombre = buf.slice(p + 46, p + 46 + ln).toString('utf8');
    out.push({ nombre, metodo, csize, usize, loc });
    p += 46 + ln + le + lc;
  }
  return { entradas: out };
}
function datosEntrada(buf, e) {
  if (e.loc + 30 > buf.length || buf.readUInt32LE(e.loc) !== 0x04034b50) throw new Error('respaldo_danado');
  const ini = e.loc + 30 + buf.readUInt16LE(e.loc + 26) + buf.readUInt16LE(e.loc + 28);
  if (ini + e.csize > buf.length) throw new Error('respaldo_danado');
  return buf.subarray(ini, ini + e.csize);
}
function flujoEntrada(buf, e) {
  const datos = datosEntrada(buf, e);
  if (e.metodo === 0) { const { PassThrough } = require('stream'); const s = new PassThrough(); s.end(datos); return s; }
  if (e.metodo !== 8) throw new Error('respaldo_danado');
  const s = zlib.createInflateRaw(); s.end(datos); return s;
}

/* ── Manifiesto XML ──────────────────────────────────────────────────── */
function leerManifiesto(xml) {
  const base = (xml.match(/<basededatos\s+name="([^"]*)"/) || [])[1];
  const tag = (t) => { const m = xml.match(new RegExp('<' + t + '>([^<]*)</' + t + '>')); return m ? m[1].trim() : null; };
  const conteos = {};
  const re = /<tabla nombre="(\w+)">(\d+)<\/tabla>/g; let m;
  while ((m = re.exec(xml))) conteos[m[1]] = Number(m[2]);
  return { base, empresa: tag('empresa'), fecha: tag('fecha'), version: tag('version'), conteos };
}

/* ── Volcado SQL ─────────────────────────────────────────────────────── */
// Valores de un INSERT de mysqldump: ('a',1,NULL),(...);  Escapes de MySQL con \.
function valoresInsert(s, i, cb) {
  let row = null, cur = '', inS = false, quoted = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (inS) {
      if (c === '\\') { const n = s[++i]; cur += ({ n: '\n', r: '\r', t: '\t', 0: '\0', Z: '\x1a' })[n] ?? n; }
      else if (c === "'") inS = false;
      else cur += c;
      continue;
    }
    if (c === '(' && !row) { row = []; cur = ''; quoted = false; continue; }
    if (c === "'") { inS = true; quoted = true; continue; }
    if (c === ',' && row) { row.push(quoted ? cur : cur === 'NULL' ? null : cur); cur = ''; quoted = false; continue; }
    if (c === ')' && row) { row.push(quoted ? cur : cur === 'NULL' ? null : cur); cb(row); row = null; cur = ''; continue; }
    if (c === ';' && !row) break;
    if (row) cur += c;
  }
}
/** Lee el .sql en flujo. Devuelve { tablas: {nombre:[{col:valor}]}, leidas: {nombre:n} }. */
function leerSql(stream) {
  return new Promise((resolve, reject) => {
    const tablas = {}, leidas = {}, columnas = {};
    let creando = null, cols = [], pend = [], pendLen = 0, total = 0, cabecera = '', fallo = null;
    const linea = (b) => {
      if (b.length < 6) return;
      const c0 = b[0];
      if (creando) {
        const s = b.toString('utf8');
        if (s.startsWith(')')) { columnas[creando] = cols; creando = null; return; }
        const m = s.match(/^\s*`(\w+)`/); if (m) cols.push(m[1]);
        return;
      }
      if (c0 === 0x43 /* C */) {
        const s = b.toString('utf8', 0, Math.min(b.length, 120));
        const m = s.match(/^CREATE TABLE `(\w+)`/);
        if (m && TABLAS[m[1]]) { creando = m[1]; cols = []; }
        return;
      }
      if (c0 === 0x49 /* I */) {
        const head = b.toString('utf8', 0, Math.min(b.length, 80));
        const m = head.match(/^INSERT INTO `(\w+)` VALUES /);
        if (!m || !TABLAS[m[1]]) return;
        const t = m[1], cs = columnas[t];
        if (!cs) { fallo = new Error('respaldo_danado'); return; }
        const quiero = TABLAS[t].map((c) => cs.indexOf(c));
        const arr = tablas[t] || (tablas[t] = []);
        valoresInsert(b.toString('utf8'), m[0].length, (row) => {
          if (row.length !== cs.length) { fallo = new Error('respaldo_danado'); return; }
          const o = {}; TABLAS[t].forEach((c, k) => { o[c] = quiero[k] >= 0 ? row[quiero[k]] : null; });
          arr.push(o);
        });
        leidas[t] = arr.length;
      }
    };
    stream.on('data', (chunk) => {
      if (fallo) return;
      total += chunk.length;
      if (total > MAX_SQL) { fallo = new Error('respaldo_muy_grande'); stream.destroy(); return reject(fallo); }
      if (cabecera.length < 400) cabecera += chunk.toString('utf8', 0, Math.min(chunk.length, 400));
      let ini = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 0x0a) continue;
        const parte = chunk.subarray(ini, i);
        if (pend.length) { pend.push(parte); linea(Buffer.concat(pend)); pend = []; pendLen = 0; } else linea(parte);
        ini = i + 1;
      }
      if (ini < chunk.length) {
        pend.push(Buffer.from(chunk.subarray(ini))); pendLen += chunk.length - ini;
        if (pendLen > MAX_LINEA) { fallo = new Error('respaldo_danado'); stream.destroy(); reject(fallo); }
      }
    });
    stream.on('error', () => reject(fallo || new Error('respaldo_danado')));
    stream.on('end', () => {
      if (pend.length) linea(Buffer.concat(pend));
      if (fallo) return reject(fallo);
      if (!/MySQL dump/i.test(cabecera) || !/Database:\s*sicar/i.test(cabecera)) return reject(new Error('no_es_respaldo'));
      resolve({ tablas, leidas, columnas });
    });
  });
}

/** buffer del .sr -> { empresa, fecha, tablas, cuadra:[{tabla, manifiesto, leidas}] } o { error }. */
async function leer(buf) {
  const z = entradasZip(buf);
  if (z.error) return z;
  const sql = z.entradas.find((e) => /^respaldo_[\w-]*\.sql$/i.test(e.nombre));
  const xml = z.entradas.find((e) => /^respaldo_[\w-]*\.xml$/i.test(e.nombre));
  if (!sql || !xml) return { error: 'no_es_respaldo' };
  let man;
  try {
    const x = datosEntrada(buf, xml);
    man = leerManifiesto((xml.metodo === 8 ? zlib.inflateRawSync(x, { maxOutputLength: 20 * 1024 * 1024 }) : x).toString('utf8'));
  } catch (_) { return { error: 'respaldo_danado' }; }
  if (man.base !== 'sicar') return { error: 'no_es_respaldo' };
  let r;
  try { r = await leerSql(flujoEntrada(buf, sql)); } catch (e) { return { error: /^(no_es_respaldo|respaldo_muy_grande)$/.test(e.message) ? e.message : 'respaldo_danado' }; }
  for (const t of OBLIGATORIAS) if (!r.columnas[t]) return { error: 'respaldo_incompleto', tabla: t };
  const cuadra = Object.keys(TABLAS).filter((t) => man.conteos[t] != null || r.leidas[t]).map((t) => ({ tabla: t, manifiesto: man.conteos[t] ?? null, leidas: r.leidas[t] || 0 }));
  const malas = cuadra.filter((c) => c.manifiesto != null && c.manifiesto !== c.leidas);
  if (malas.length) return { error: 'respaldo_incompleto', tablas: malas };
  for (const t of Object.keys(TABLAS)) if (!r.tablas[t]) r.tablas[t] = [];
  return { empresa: man.empresa, fecha: man.fecha, version: man.version, tablas: r.tablas, cuadra };
}

/* ── Plan: de tablas de SICAR a lo que guarda la app ───────────────────── */
const toC = (v) => Math.round(Number(v || 0) * 100);
const dia = (v) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) && v.slice(0, 10) !== '0000-00-00' ? v.slice(0, 10) : null);
const limpio = (s, max) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max || 200);
const folioDe = (serie, folio, id, pref) => limpio((serie || '') + (folio || '')) || pref + ' ' + id;

function plan(d, hoy) {
  const T = d.tablas, by = (arr, k) => new Map(arr.map((x) => [x[k], x]));
  const tipo = by(T.tipopago, 'tpa_id'), caja = by(T.caja, 'caj_id');
  const nota = by(T.nota, 'not_id'), tic = by(T.ticket, 'tic_id'), rem = by(T.remision, 'rem_id');
  const ventas = by(T.venta, 'ven_id'), compras = by(T.compra, 'com_id'), ncCli = by(T.notacredito, 'ncr_id'), ncPro = by(T.notacreditopro, 'ncp_id');
  const facturada = new Set(T.facturacfdiven.filter((f) => f.status === '1').map((f) => f.ven_id));

  // Nombres únicos (la app no admite dos clientes con el mismo nombre; SICAR sí).
  // Activos primero: si dos se llaman igual, el activo conserva el nombre limpio. Un inactivo
  // solo entra si tiene créditos (borrado en SICAR y sin historia = no se trae).
  function partes(arr, idk, pref, usadosPor) {
    const out = [], usados = new Map(), porId = new Map();
    const orden = arr.filter((p) => p.status !== '-1' || usadosPor.has(String(p[idk])))
      .sort((a, b) => (a.status === '-1') - (b.status === '-1') || Number(a[idk]) - Number(b[idk]));
    for (const p of orden) {
      let nombre = limpio(p.nombre) || pref + ' ' + p[idk];
      const k = nombre.toLowerCase();
      if (usados.has(k)) nombre = limpio(nombre, 185) + ' (SICAR ' + p[idk] + ')';
      usados.set(nombre.toLowerCase(), true);
      const o = { sicar_id: String(p[idk]), nombre, rfc: limpio(p.rfc, 20) || null, telefono: limpio(p.celular || p.telefono, 30) || null,
        dias_credito: Number(p.diasCredito) > 0 ? Math.min(Number(p.diasCredito), 365) : null,
        limite_credito: p.limite != null && Number(p.limite) > 0 ? toC(p.limite) : null, activo: p.status !== '-1' };
      out.push(o); porId.set(o.sicar_id, o);
    }
    return { lista: out, porId };
  }
  const cli = partes(T.cliente, 'cli_id', 'Cliente', new Set(T.creditocliente.map((c) => String(c.cli_id))));
  const pro = partes(T.proveedor, 'pro_id', 'Proveedor', new Set(T.creditoproveedor.map((c) => String(c.pro_id))));
  const nomTodos = (arr, idk) => new Map(arr.map((p) => [String(p[idk]), limpio(p.nombre) || null]));
  const nc0 = nomTodos(T.cliente, 'cli_id'), np0 = nomTodos(T.proveedor, 'pro_id');
  // En el historial va el nombre del catálogo de la app; si la persona no se trajo (inactiva), el de SICAR.
  const nomCli = (id) => (cli.porId.get(String(id)) || {}).nombre || nc0.get(String(id)) || null;
  const nomPro = (id) => (pro.porId.get(String(id)) || {}).nombre || np0.get(String(id)) || null;
  const cliVenta = (v) => (v.not_id && nota.get(v.not_id) ? nota.get(v.not_id).cli_id : v.tic_id && tic.get(v.tic_id) ? tic.get(v.tic_id).cli_id : v.rem_id && rem.get(v.rem_id) ? rem.get(v.rem_id).cli_id : null);
  const docVenta = (v) => (v.not_id ? ['NOT', v.not_id] : v.tic_id ? ['TIC', v.tic_id] : v.rem_id ? ['REM', v.rem_id] : ['VEN', v.ven_id]);

  /* Cuentas por cobrar: un documento por crédito de SICAR. */
  const abCli = new Map(), ncCredCli = new Map();
  for (const a of T.abonocliente) if (a.status === '1' && toC(a.total) > 0) (abCli.get(a.ccl_id) || abCli.set(a.ccl_id, []).get(a.ccl_id)).push(a);
  for (const n of T.creditoclientenotcre) if (n.status === '1' && toC(n.total) > 0) (ncCredCli.get(n.ccl_id) || ncCredCli.set(n.ccl_id, []).get(n.ccl_id)).push(n);
  const cxc = [], folios = new Set();
  for (const c of T.creditocliente) {
    const total = toC(c.total);
    if (total <= 0) continue;
    const v = ventas.get(c.ven_id) || {};
    const [doc, num] = v.ven_id ? docVenta(v) : ['CRE', c.ccl_id];
    let folio = doc + ' ' + num;
    const fk = c.cli_id + '|' + folio;
    if (folios.has(fk)) folio += ' (' + c.ccl_id + ')';
    folios.add(c.cli_id + '|' + folio);
    const fecha = dia(v.fecha) || dia(c.fechaLimite) || hoy;
    const venc = dia(c.fechaLimite) && dia(c.fechaLimite) >= fecha ? dia(c.fechaLimite) : fecha;
    const pagos = (abCli.get(c.ccl_id) || []).map((a) => ({ ref: 'sicar:acl:' + a.acl_id, fecha: dia(a.fecha) || fecha, monto: toC(a.total), nota: 'Abono SICAR' + (tipo.get(a.tpa_id) ? ' · ' + tipo.get(a.tpa_id).nombre : '') }))
      .concat((ncCredCli.get(c.ccl_id) || []).map((n) => { const nc = ncCli.get(n.ncr_id) || {}; return { ref: 'sicar:nccl:' + c.ccl_id + ':' + n.ncr_id, fecha: dia(nc.fecha) || fecha, monto: toC(n.total), nota: 'Nota de crédito SICAR ' + folioDe(nc.serieFolio, nc.folio, n.ncr_id, 'NC') }; }));
    const pagado = pagos.reduce((a, p) => a + p.monto, 0);
    cxc.push({ ref: 'ccl:' + c.ccl_id, cliente: String(c.cli_id), folio, tipo_doc: facturada.has(c.ven_id) ? 'factura' : 'remision', fecha, vencimiento: venc, total,
      estado: c.status === '-1' ? 'cancelada' : c.status === '2' ? 'pagada' : 'abierta', pendiente: Math.max(0, total - pagado), pagos: c.status === '-1' ? [] : pagos });
  }

  /* Cuentas por pagar. */
  const abPro = new Map(), ncCredPro = new Map();
  for (const a of T.abonoproveedor) if (a.status === '1' && toC(a.total) > 0) (abPro.get(a.cpr_id) || abPro.set(a.cpr_id, []).get(a.cpr_id)).push(a);
  for (const n of T.creditoproveedornotcre) if (n.status === '1' && toC(n.total) > 0) (ncCredPro.get(n.cpr_id) || ncCredPro.set(n.cpr_id, []).get(n.cpr_id)).push(n);
  const cxp = [], foliosP = new Set();
  for (const c of T.creditoproveedor) {
    const total = toC(c.total);
    if (total <= 0) continue;
    const co = compras.get(c.com_id) || {};
    let folio = co.com_id ? folioDe(co.serieFolio, co.folio, co.com_id, 'COM') : 'CRE ' + c.cpr_id;
    if (foliosP.has(c.pro_id + '|' + folio)) folio += ' (' + c.cpr_id + ')';
    foliosP.add(c.pro_id + '|' + folio);
    const fecha = dia(co.fecha) || dia(c.fechaLimite) || hoy;
    const venc = dia(c.fechaLimite) && dia(c.fechaLimite) >= fecha ? dia(c.fechaLimite) : fecha;
    const pagos = (abPro.get(c.cpr_id) || []).map((a) => ({ ref: 'sicar:apr:' + a.apr_id, fecha: dia(a.fecha) || fecha, monto: toC(a.total), nota: 'Abono SICAR' + (tipo.get(a.tpa_id) ? ' · ' + tipo.get(a.tpa_id).nombre : '') }))
      .concat((ncCredPro.get(c.cpr_id) || []).map((n) => { const nc = ncPro.get(n.ncp_id) || {}; return { ref: 'sicar:ncpr:' + c.cpr_id + ':' + n.ncp_id, fecha: dia(nc.fecha) || fecha, monto: toC(n.total), nota: 'Nota de crédito SICAR' }; }));
    const pagado = pagos.reduce((a, p) => a + p.monto, 0);
    cxp.push({ ref: 'cpr:' + c.cpr_id, proveedor: String(c.pro_id), folio, fecha, vencimiento: venc, total,
      estado: c.status === '-1' ? 'cancelada' : c.status === '2' ? 'pagada' : 'abierta', pendiente: Math.max(0, total - pagado), pagos: c.status === '-1' ? [] : pagos });
  }

  /* Historial para análisis (fz_sicar_docs). clave 'r:' = vino de un respaldo. */
  const docs = [];
  const cajaN = (id) => (caja.get(id) || {}).nombre || null;
  for (const v of T.venta) {
    const f = dia(v.fecha); if (!f) continue;
    const [doc, num] = docVenta(v), parte = nomCli(cliVenta(v));
    const est = v.status === '1' ? 'V' : 'X';
    docs.push({ clave: 'r:v:' + v.ven_id, tipo: 'venta', doc, folio: String(num), fecha: f, parte, caja: cajaN(v.caj_id), est, total: toC(v.total), costo: toC(v.totalCompra), utilidad: toC(v.totalUtilidad) });
    if (est === 'V') docs.push({ clave: 'r:u:' + v.ven_id, tipo: 'utilidad', doc, folio: String(num), fecha: f, parte, caja: cajaN(v.caj_id), est: null, total: toC(v.total), costo: toC(v.totalCompra), utilidad: toC(v.totalUtilidad) });
  }
  for (const n of T.notacredito) {
    const f = dia(n.fecha); if (!f || n.status !== '1') continue;
    const folio = folioDe(n.serieFolio, n.folio, n.ncr_id, 'NC'), parte = nomCli(n.cli_id);
    docs.push({ clave: 'r:nc:' + n.ncr_id, tipo: 'venta', doc: 'DEV', folio, fecha: f, parte, caja: cajaN(n.caj_id), est: 'V', total: toC(n.total), costo: toC(n.totalCompra), utilidad: toC(n.totalUtilidad) });
    docs.push({ clave: 'r:unc:' + n.ncr_id, tipo: 'utilidad', doc: 'NC', folio, fecha: f, parte, caja: cajaN(n.caj_id), est: null, total: toC(n.total), costo: toC(n.totalCompra), utilidad: toC(n.totalUtilidad) });
  }
  for (const c of T.compra) {
    const f = dia(c.fecha); if (!f) continue;
    docs.push({ clave: 'r:c:' + c.com_id, tipo: 'compra', doc: c.gasto === '1' ? 'GAS' : 'COM', folio: folioDe(c.serieFolio, c.folio, c.com_id, 'COM'), fecha: f, parte: nomPro(c.pro_id), caja: cajaN(c.caj_id), est: c.status === '1' ? 'V' : 'X', total: toC(c.total), costo: null, utilidad: null });
  }
  for (const n of T.notacreditopro) {
    const f = dia(n.fecha); if (!f || n.status !== '1') continue;
    docs.push({ clave: 'r:ncp:' + n.ncp_id, tipo: 'compra', doc: 'DEV', folio: folioDe(n.serieFolio, n.folio, n.ncp_id, 'NC'), fecha: f, parte: nomPro(n.pro_id), caja: null, est: 'V', total: toC(n.total), costo: null, utilidad: null });
  }
  const cred = by(T.creditocliente, 'ccl_id'), credP = by(T.creditoproveedor, 'cpr_id');
  for (const a of T.abonocliente) {
    const f = dia(a.fecha); if (!f || a.status !== '1' || toC(a.total) <= 0) continue;
    const c = cred.get(a.ccl_id) || {};
    docs.push({ clave: 'r:ac:' + a.acl_id, tipo: 'abono_cliente', doc: (tipo.get(a.tpa_id) || {}).abr || null, folio: String(a.acl_id), fecha: f, parte: nomCli(c.cli_id), caja: null, est: 'V', total: toC(a.total), costo: null, utilidad: null });
  }
  for (const a of T.abonoproveedor) {
    const f = dia(a.fecha); if (!f || a.status !== '1' || toC(a.total) <= 0) continue;
    const c = credP.get(a.cpr_id) || {};
    docs.push({ clave: 'r:ap:' + a.apr_id, tipo: 'abono_proveedor', doc: (tipo.get(a.tpa_id) || {}).abr || null, folio: String(a.apr_id), fecha: f, parte: nomPro(c.pro_id), caja: null, est: 'V', total: toC(a.total), costo: null, utilidad: null });
  }

  /* Inventario: foto del día del respaldo, valuado a costo promedio de compra. */
  const cat = by(T.categoria, 'cat_id'), dep = by(T.departamento, 'dep_id');
  const articulos = T.articulo.filter((a) => a.status === '1' && a.servicio !== '1').map((a) => {
    const existencia = Number(a.existencia) || 0, costo = toC(Number(a.preCompraProm) > 0 ? a.preCompraProm : a.precioCompra);
    const c = cat.get(a.cat_id) || {};
    return { clave: limpio(a.clave, 60) || null, descripcion: limpio(a.descripcion, 200) || null, categoria: c.nombre || null, departamento: (dep.get(c.dep_id) || {}).nombre || null,
      existencia, precio_c: costo, precio: toC(a.precio1), total: existencia > 0 ? Math.round(existencia * costo) : 0 }; // una existencia negativa (error de captura en SICAR) no resta valor
  });

  /* Totales para comprobar contra SICAR. */
  const abiertas = cxc.filter((x) => x.estado === 'abierta' && x.pendiente > 0), abiertasP = cxp.filter((x) => x.estado === 'abierta' && x.pendiente > 0);
  const totales = {
    cxc_pendiente: abiertas.reduce((a, x) => a + x.pendiente, 0), cxc_vencido: abiertas.filter((x) => x.vencimiento < hoy).reduce((a, x) => a + x.pendiente, 0),
    cxc_clientes: new Set(abiertas.map((x) => x.cliente)).size, cxc_documentos: abiertas.length,
    cxp_pendiente: abiertasP.reduce((a, x) => a + x.pendiente, 0), cxp_vencido: abiertasP.filter((x) => x.vencimiento < hoy).reduce((a, x) => a + x.pendiente, 0),
    cxp_proveedores: new Set(abiertasP.map((x) => x.proveedor)).size, cxp_documentos: abiertasP.length,
    inventario: articulos.reduce((a, x) => a + x.total, 0),
    ventas_desde: docs.filter((x) => x.tipo === 'venta').map((x) => x.fecha).sort()[0] || null,
    ventas_hasta: docs.filter((x) => x.tipo === 'venta').map((x) => x.fecha).sort().slice(-1)[0] || null
  };
  // Pagados con saldo o abiertos sin saldo: SICAR y la regla no coinciden (no debería pasar; se reporta).
  totales.no_cuadran = cxc.concat(cxp).filter((x) => (x.estado === 'pagada' && x.pendiente !== 0) || (x.estado === 'abierta' && x.pendiente === 0)).length;
  return { clientes: cli.lista, proveedores: pro.lista, cxc, cxp, docs, articulos, totales };
}

module.exports = { leer, plan, entradasZip, leerManifiesto, valoresInsert, TABLAS };
