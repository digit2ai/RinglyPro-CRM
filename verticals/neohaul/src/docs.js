'use strict';
/**
 * Lectores PUROS de los documentos reales de NeoHaul (sin base de datos, sin red),
 * escritos contra los archivos que mandaron el 10-nov-2026:
 *
 *  - cleanOcr      la propuesta del lector de tickets (vale HTR No. 41971): valida cada
 *                  campo, convierte kg -> t de forma determinista y avisa cuando algo no cuadra.
 *  - diesel*       el CFDI de la gasolinera (Estación de Servicio J6, factura CC-17637,
 *                  33 cargas, $82,649.57) en PDF de Gas Manager o en XML CFDI 4.0.
 *  - parsePps      su «Propuesta de Pagos Semanal» (PPS S46, 95 facturas, 16 columnas).
 *
 * REGLA: nada se adivina. Un dato que no se lee queda null; una factura cuyas cargas no
 * suman exactamente su total no se acepta; una fila del PPS inválida se reporta, no se brinca.
 */
const M = require('./money');

const str = (v, max) => (v == null ? '' : String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const strOrNull = (v, max) => str(v, max) || null;
const isoDate = (s) => (M.lunes(s) ? s : null);
const num = (v) => { if (v === '' || v == null) return null; if (typeof v === 'number') return Number.isFinite(v) ? v : null; const n = Number(String(v).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? n : null; };
const cents = (v) => Math.round(Number(v) * 100);
const fold = (s) => String(s == null ? '' : s).toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const alnum = (s) => fold(s).replace(/[^A-Z0-9]/g, '');
/** Para COMPARAR placas: O y 0, I y 1 se confunden a mano y en fotos. Nunca se guarda así. */
const placaKey = (s) => alnum(s).replace(/O/g, '0').replace(/I/g, '1');

/** dd/mm/aaaa, dd-mm-aa o aaaa-mm-dd -> aaaa-mm-dd válido, o null. */
function fechaMx(s) {
  const t = String(s == null ? '' : s).trim();
  if (isoDate(t.slice(0, 10)) && /^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
  const m = t.match(/^(\d{1,2})\s*(?:[/\-.]|\s)\s*(\d{1,2})\s*(?:[/\-.]|\s)\s*(\d{2,4})\b/);
  if (!m) return null;
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  return isoDate(`${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`);
}
/** "21070 kg" -> {kg:21070}; "21.07 t" -> {t:21.07}. Sin unidad explícita no se interpreta. */
function peso(s) {
  const m = String(s == null ? '' : s).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(kg|kgs|kilos?|t|ton|tons|toneladas?)\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  return /^k/i.test(m[2]) ? { kg: n } : { t: n };
}
const ID_RE = /^[A-Za-z0-9\-/ ]{1,30}$/;
const idOrNull = (v) => (ID_RE.test(String(v == null ? '' : v).trim()) ? String(v).trim() : null);

/**
 * Normaliza la propuesta del lector. Idempotente: limpiar su propia salida da lo mismo
 * (así se puede guardar en nh_viajes.ocr sin perder datos).
 */
function cleanOcr(o) {
  if (!o || typeof o !== 'object') return null;
  const avisos = [];
  const bruto = peso(o.peso_bruto), tara = peso(o.peso_tara), neto = peso(o.peso_neto);
  let toneladas = num(typeof o.toneladas === 'number' ? o.toneladas : String(o.toneladas == null ? '' : o.toneladas).replace(/[^\d.,]/g, '').replace(',', '.'));
  let origen_t = toneladas != null ? 'impreso' : null;
  if (toneladas == null && neto) { toneladas = neto.kg != null ? Math.round(neto.kg) / 1000 : neto.t; origen_t = neto.kg != null ? 'kg_a_t' : 'impreso'; }
  if (toneladas != null && !(toneladas > 0 && toneladas <= 80)) { toneladas = null; origen_t = null; avisos.push('peso_fuera_de_rango'); }
  if (bruto && tara && neto && bruto.kg != null && tara.kg != null && neto.kg != null && Math.abs(bruto.kg - tara.kg - neto.kg) > 1) avisos.push('neto_no_cuadra');
  if (o.peso_tara && /manual/i.test(String(o.peso_tara))) avisos.push('tara_manual');
  const fecha = fechaMx(o.fecha);
  const fechaEscrita = fechaMx(o.fecha_escrita);
  if (fecha && fechaEscrita && fecha !== fechaEscrita) avisos.push('fecha_escrita_distinta');
  const placas = strOrNull(o.placas, 20), placasEscritas = strOrNull(o.placas_escritas, 20);
  if (placas && placasEscritas && placaKey(placas) !== placaKey(placasEscritas)) avisos.push('placas_distintas');
  const transportista = strOrNull(o.transportista, 80);
  if (transportista && !/NEO\s*HAUL/i.test(transportista)) avisos.push('otro_transportista');
  const folio = idOrNull(o.folio), vale = idOrNull(o.vale_no);
  return {
    ticket_no: idOrNull(o.ticket_no) || folio,
    vale_no: vale, folio, pedido: idOrNull(o.pedido),
    fecha: fecha || fechaEscrita, fecha_impresa: strOrNull(o.fecha_impresa || o.fecha, 30), fecha_escrita: strOrNull(o.fecha_escrita, 30), hora: strOrNull(o.hora, 8),
    placas, placas_escritas: placasEscritas, cliente: strOrNull(o.cliente, 60), producto: strOrNull(o.producto, 60), destino: strOrNull(o.destino, 60),
    operador: strOrNull(o.operador, 80), temperatura: strOrNull(o.temperatura, 20), transportista,
    entrego: strOrNull(o.entrego, 80), firmado: ['si', 'no'].includes(o.firmado) ? o.firmado : null,
    peso_bruto: strOrNull(o.peso_bruto, 30), peso_tara: strOrNull(o.peso_tara, 30), peso_neto: strOrNull(o.peso_neto, 30),
    toneladas, origen_toneladas: o.origen_toneladas === 'kg_a_t' && origen_t === 'impreso' ? 'kg_a_t' : origen_t,
    legible: ['si', 'parcial', 'no'].includes(o.legible) ? o.legible : 'parcial',
    avisos
  };
}

/** Sugiere camión, obra y chofer a partir de la lectura. Solo sugiere: Andrés confirma. */
function sugerir(p, cat) {
  const out = { truck_id: null, obra_id: null, driver_id: null };
  if (!p) return out;
  const pk = [p.placas, p.placas_escritas].filter(Boolean).map(placaKey);
  const tr = (cat.trucks || []).filter((t) => t.active !== false && t.placas && pk.includes(placaKey(t.placas)));
  if (tr.length === 1) out.truck_id = tr[0].id;
  const dk = alnum(p.destino);
  if (dk.length >= 2) {
    const ob = (cat.obras || []).filter((o) => o.active !== false && ((o.clave && alnum(o.clave) === dk) || alnum(o.nombre).endsWith(dk)));
    if (ob.length === 1) out.obra_id = ob[0].id;
  }
  const toks = fold(p.operador).split(/[^A-Z]+/).filter((x) => x.length >= 3);
  if (toks.length) {
    const scored = (cat.drivers || []).filter((d) => d.active !== false).map((d) => {
      const dt = fold(d.nombre).split(/[^A-Z]+/).filter(Boolean);
      return { d, s: toks.filter((t) => dt.some((x) => x.startsWith(t) || t.startsWith(x))).length };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    if (scored.length && (scored.length === 1 || scored[0].s > scored[1].s)) out.driver_id = scored[0].d.id;
  }
  return out;
}

/* ── diésel: CFDI de la gasolinera ───────────────────────────────────── */
const MESES = { ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, SEP: 9, SEPT: 9, OCT: 10, NOV: 11, DIC: 12 };
function fechaGm(s) { // "28/MAY/26 07:56:19"
  const m = String(s || '').match(/(\d{2})\/([A-Z]{3,4})\/(\d{2,4})(?:\s+(\d{2}:\d{2}:\d{2}))?/);
  if (!m || !MESES[m[2]]) return null;
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  const f = isoDate(`${y}-${String(MESES[m[2]]).padStart(2, '0')}-${m[1]}`);
  return f ? { fecha: f, hora: m[4] || null } : null;
}
const money = (s) => num(String(s).replace(/^\$/, ''));
/** Comprueba y resume. Las cargas DEBEN sumar exactamente lo que la factura dice. */
const UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
function cerrarDiesel(doc) {
  if (doc.cargas.length > 2000) return { error: 'demasiadas_cargas' };
  if (doc.uuid != null && !UUID_RE.test(String(doc.uuid))) doc.uuid = null;
  if (doc.folio != null) doc.folio = String(doc.folio).slice(0, 60);
  // Una carga sin litros o con importe negativo no es una carga: la factura se rechaza, no se corrige.
  if (doc.cargas.some((c) => !(c.litros > 0 && c.litros < 1e5) || !(c.importe >= 0 && c.importe < 1e7) || !(c.iva >= 0 && c.iva < 1e7))) return { error: 'carga_invalida' };
  const sum = (k) => doc.cargas.reduce((a, c) => a + cents(c[k]), 0) / 100;
  const calc = { importe: sum('importe'), iva: sum('iva'), total: sum('total') };
  const folios = new Set(); const repetidas = [];
  for (const c of doc.cargas) { if (folios.has(c.folio_despacho)) repetidas.push(c.folio_despacho); folios.add(c.folio_despacho); }
  const cuadra = doc.total != null && cents(calc.total) === cents(doc.total)
    && (doc.subtotal == null || cents(calc.importe) === cents(doc.subtotal)) && (doc.iva == null || cents(calc.iva) === cents(doc.iva));
  const litros = doc.cargas.reduce((a, c) => a + Math.round(c.litros * 1000), 0) / 1000;
  const porProducto = {};
  for (const c of doc.cargas) porProducto[c.producto] = Math.round(((porProducto[c.producto] || 0) + c.litros) * 1000) / 1000;
  return { ...doc, calculado: calc, cuadra, repetidas, litros, por_producto: porProducto };
}
/** Texto del PDF de Gas Manager (como lo da pdf-parse). */
function dieselFromPdfText(text) {
  const t = String(text || '');
  if (!/LTR\s*-\s*LITROS/.test(t)) return { error: 'no_es_factura_de_combustible' };
  const L = t.split(/\r?\n/).map((x) => x.trim());
  const uuid = (t.match(/[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i) || [])[0] || null;
  let folio = null, fecha = null;
  const iu = uuid ? L.indexOf(uuid) : -1;
  if (iu >= 0) { folio = /^[A-Z]{0,5}-?\d{1,12}$/.test(L[iu + 1] || '') ? L[iu + 1] : null; const f = fechaGm(L[iu + 2]); fecha = f && f.fecha; }
  const prov = (t.match(/^E\d+\s*-\s*(.+)$/m) || [])[1] || null;
  const rfcs = [...t.matchAll(/RFC:\s*([A-ZÑ&]{3,4}-?\d{6}-?[A-Z0-9]{3})/g)].map((m) => m[1].replace(/-/g, ''));
  const tarjeta = (t.match(/Tarjeta:\s*(\d+)/) || [])[1] || null;
  const placasTarjeta = ((t.match(/Placas:[ \t]*([^\n]*)/) || [])[1] || '').trim() || null;
  const cargas = [];
  const re = /^(\d{8})(\d+\.\d{3})LTR\s*-\s*LITROS\$([\d,]+\.\d+)\$([\d,]+\.\d{2})\$([\d,]+\.\d{2})\$([\d,]+\.\d{2})([A-ZÑ ]+?)[A-Z]{2}\/[\w/]+-(\d+)$/;
  for (let i = 0; i < L.length; i++) {
    const m = L[i].match(re); if (!m) continue;
    const f = fechaGm(L[i + 1] || '');
    const importe = money(m[6]), iva = money(m[5]);
    cargas.push({ folio_despacho: m[8], fecha: f ? f.fecha : null, hora: f ? f.hora : null, producto: m[7].trim(), litros: Number(m[2]),
      precio: money(m[3]), importe, iva, total: M.fromCents(cents(importe) + cents(iva)) });
  }
  const tot = t.match(/\n\$([\d,]+\.\d{2})\n\$([\d,]+\.\d{2})\n\$([\d,]+\.\d{2})\n[\d.]+\nTasa/);
  if (!cargas.length) return { error: 'sin_cargas' };
  return cerrarDiesel({ formato: 'pdf', uuid, folio, fecha, proveedor: prov ? prov.trim() : null, rfc_emisor: rfcs[0] || null, rfc_receptor: rfcs[1] || null,
    tarjeta, placas_tarjeta: placasTarjeta, subtotal: tot ? money(tot[1]) : null, iva: tot ? money(tot[2]) : null, total: tot ? money(tot[3]) : null, cargas });
}
/** XML CFDI 4.0 (estándar del SAT). Sin muestra real de J6 todavía: las fechas de despacho no vienen en el XML. */
function dieselFromXml(xml) {
  let doc;
  try {
    const { XMLParser } = require('fast-xml-parser');
    doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', removeNSPrefix: true, processEntities: false, allowBooleanAttributes: true }).parse(String(xml));
  } catch (_) { return { error: 'xml_ilegible' }; }
  const c = doc && doc.Comprobante;
  if (!c) return { error: 'no_es_cfdi' };
  const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const conceptos = arr(c.Conceptos && c.Conceptos.Concepto);
  const cargas = [];
  for (const k of conceptos) {
    const litros = num(k.Cantidad), importe = num(k.Importe);
    if (litros == null || importe == null) continue;
    const iva = arr(k.Impuestos && k.Impuestos.Traslados && k.Impuestos.Traslados.Traslado).filter((x) => String(x.Impuesto) === '002').reduce((a, x) => a + cents(num(x.Importe) || 0), 0) / 100;
    const ident = String(k.NoIdentificacion || '');
    cargas.push({ folio_despacho: (ident.match(/(\d+)$/) || [])[1] || ident.slice(-40) || String(cargas.length + 1), fecha: null, hora: null,
      producto: str(k.Descripcion, 30).toUpperCase() || 'COMBUSTIBLE', litros, precio: num(k.ValorUnitario), importe, iva, total: M.fromCents(cents(importe) + cents(iva)) });
  }
  if (!cargas.length) return { error: 'sin_cargas' };
  const tfd = c.Complemento && c.Complemento.TimbreFiscalDigital;
  const ivaTot = c.Impuestos && c.Impuestos.TotalImpuestosTrasladados != null ? num(c.Impuestos.TotalImpuestosTrasladados) : null;
  return cerrarDiesel({ formato: 'xml', uuid: tfd ? tfd.UUID : null, folio: [c.Serie, c.Folio].filter(Boolean).join('-') || null, fecha: fechaMx(c.Fecha),
    proveedor: c.Emisor ? str(c.Emisor.Nombre, 200) : null, rfc_emisor: c.Emisor ? c.Emisor.Rfc : null, rfc_receptor: c.Receptor ? c.Receptor.Rfc : null,
    tarjeta: null, placas_tarjeta: null, subtotal: num(c.SubTotal), iva: ivaTot, total: num(c.Total), cargas });
}

/* ── PPS: propuesta de pagos semanal ─────────────────────────────────── */
const PPS_COLS = ['ORDEN', 'EMPRESA', 'NUM FACT', 'FECHA', 'TIPO', 'SALDO', 'PROVEEDOR', 'TOTAL FACT', 'CONCEPTO', 'CC', 'DESC CC', 'EXPLICACION', 'PRIORIDAD', 'SI NO PARCIAL', 'PAGO PARCIAL', 'PROPUESTA'];
function excelDate(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  return fechaMx(v);
}
function prioridad(v) {
  const s = fold(v).trim();
  if (!s) return null;
  if (/^(1|A|ALTA|URGENTE)/.test(s)) return 'alta';
  if (/^(2|M|MEDIA)/.test(s)) return 'media';
  if (/^(3|B|BAJA)/.test(s)) return 'baja';
  return null;
}
function categoria(proveedor) {
  const p = fold(proveedor);
  if (/ESTACION DE SERV|GASOLIN|COMBUSTIB|PEMEX/.test(p)) return 'diesel';
  if (/REFACCI|PARTES|AUTOPARTE/.test(p)) return 'refacciones';
  if (/LLANT/.test(p)) return 'llantas';
  if (/RECURSOS HUMANOS|NOMINA/.test(p)) return 'nomina';
  if (/TALLER|MECANIC/.test(p)) return 'taller';
  return 'otros';
}
/** rows = arreglo de arreglos (como sale de la hoja). */
function parsePps(rows) {
  const H = (c) => fold(c).replace(/\s+/g, ' ').trim();
  const hi = rows.findIndex((r) => r && r.map(H).includes('NUM FACT') && r.map(H).includes('PROVEEDOR'));
  if (hi < 0) return { error: 'no_es_pps', ayuda: 'No encontré las columnas NUM FACT y PROVEEDOR de la propuesta de pagos.' };
  const head = rows[hi].map(H);
  const col = (n) => head.indexOf(n);
  const ix = Object.fromEntries(PPS_COLS.map((n) => [n, col(n)]));
  for (const n of ['NUM FACT', 'FECHA', 'SALDO', 'PROVEEDOR', 'TOTAL FACT']) if (ix[n] < 0) return { error: 'falta_columna', columna: n };
  const g = (r, n) => (ix[n] >= 0 ? r[ix[n]] : '');
  const filas = [], errores = [], vistos = new Set();
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every((c) => String(c).trim() === '')) continue;
    const renglon = i + 1;
    const folio = str(g(r, 'NUM FACT'), 60), proveedor = str(g(r, 'PROVEEDOR'), 200);
    const fecha = excelDate(g(r, 'FECHA')), saldo = num(g(r, 'SALDO')), total = num(g(r, 'TOTAL FACT'));
    let motivo = null;
    if (!proveedor) motivo = 'sin_proveedor'; else if (!folio) motivo = 'sin_folio'; else if (!fecha) motivo = 'fecha';
    else if (total == null || total <= 0 || total > 1e9) motivo = 'total'; else if (saldo == null || saldo < 0 || cents(saldo) > cents(total)) motivo = 'saldo';
    const key = fold(proveedor) + '|' + fold(folio);
    if (!motivo && vistos.has(key)) motivo = 'repetida_en_el_archivo';
    if (motivo) { errores.push({ renglon, folio, proveedor, motivo }); continue; }
    vistos.add(key);
    const propuesta = num(g(r, 'PROPUESTA')), parcial = num(g(r, 'PAGO PARCIAL'));
    const ord = num(g(r, 'ORDEN'));
    filas.push({ renglon, orden: Number.isInteger(ord) && ord >= 0 && ord < 1e6 ? ord : null, empresa: strOrNull(g(r, 'EMPRESA'), 60), folio, fecha, tipo: strOrNull(g(r, 'TIPO'), 30), saldo: M.fromCents(cents(saldo)),
      proveedor, total: M.fromCents(cents(total)), concepto: strOrNull(g(r, 'CONCEPTO'), 300), cc: strOrNull(g(r, 'CC'), 60), desc_cc: strOrNull(g(r, 'DESC CC'), 120),
      explicacion: strOrNull(g(r, 'EXPLICACION'), 300), prioridad: prioridad(g(r, 'PRIORIDAD')), si_no_parcial: strOrNull(g(r, 'SI NO PARCIAL'), 20),
      pago_parcial: parcial != null && parcial > 0 ? parcial : null, propuesta: propuesta != null && propuesta > 0 ? propuesta : null, categoria: categoria(proveedor) });
  }
  // Su primer renglón trae los totales de la hoja: si existe, comprobamos que leímos lo mismo.
  const sumRow = hi > 0 ? rows[hi - 1] : null;
  const resumen = { facturas: filas.length, saldo: M.sum(filas.map((f) => f.saldo)), total: M.sum(filas.map((f) => f.total)) };
  let control = null;
  if (sumRow && num(sumRow[ix.SALDO]) != null) {
    control = { facturas: num(sumRow[0]), saldo: M.fromCents(cents(num(sumRow[ix.SALDO]))), total: M.fromCents(cents(num(sumRow[ix['TOTAL FACT']]))) };
    control.cuadra = cents(control.saldo) === cents(resumen.saldo) && cents(control.total) === cents(resumen.total) && (control.facturas == null || control.facturas === filas.length);
  }
  return { filas, errores, resumen, control };
}

/** Teléfono para wa.me: 10 dígitos = México (+52). Cualquier otro país debe escribirse con su lada (+1 813...). */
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


/**
 * Lista pegada de personas: "Nombre Apellido 8261697318", con el teléfono en la misma línea o en la siguiente.
 * Devuelve [{nombre, telefono_crudo}]. No inventa: un nombre sin teléfono o un teléfono sin nombre se reporta aparte.
 */
function parseListaPersonas(texto) {
  const t = String(texto || '').slice(0, 20000).replace(/\r/g, '');
  const out = [], sueltos = [];
  const rx = /(\+?\d[\d\s().-]{8,18}\d)/g;
  let last = 0, m;
  while ((m = rx.exec(t))) {
    const antes = t.slice(last, m.index).replace(/[\s,;:|·\-–]+/g, ' ').trim();
    const nombre = antes.replace(/^(tel(éfono|efono)?|cel(ular)?|whatsapp)\b\.?\s*/i, '').replace(/\s+(tel(éfono|efono)?|cel(ular)?|whatsapp)\.?$/i, '').trim();
    if (nombre && /[A-Za-zÁÉÍÓÚÑáéíóúñü]/.test(nombre)) out.push({ nombre: nombre.slice(0, 160), telefono_crudo: m[1].trim() });
    else sueltos.push(m[1].trim());
    last = m.index + m[0].length;
  }
  const resto = t.slice(last).replace(/\s+/g, ' ').trim();
  if (resto) sueltos.push(resto.slice(0, 160));
  return { personas: out, sin_pareja: sueltos };
}

/* ── 2026-12-01: remisión de obra, tarifa por planta, pedido de WhatsApp y cruce con el Excel de la planta ── */

/**
 * La remisión que se firma en la obra (ejemplo real: remisión 5200, Plaza Tarantella, obra Barrial, unidad 006,
 * base, 14 m³, 20 t, 7 viajes). Igual que cleanOcr: cada dato se valida; lo que no se lee queda null.
 */
function cleanRemision(o) {
  if (!o || typeof o !== 'object') return null;
  const n = (v, max) => { const x = num(typeof v === 'number' ? v : String(v == null ? '' : v).replace(/[^\d.,]/g, '').replace(',', '.')); return x != null && x > 0 && x <= max ? x : null; };
  // "14 Mts" escrito en la columna de toneladas son METROS: se mueve a m3, nunca se cobra como 14 t.
  const enMetros = (v) => typeof v === 'string' && /\d\s*(m|mts?|mt|m3|m³|metros?)\b/i.test(v) && !/\b(t|ton|tons|toneladas?)\b/i.test(v);
  let m3 = n(o.m3, 60), toneladas = n(o.toneladas, 80);
  if (enMetros(o.toneladas)) { if (m3 == null) m3 = n(o.toneladas, 60); toneladas = null; }
  return {
    folio: idOrNull(o.folio), fecha: fechaMx(o.fecha), cliente: strOrNull(o.cliente, 80), obra: strOrNull(o.obra, 80),
    placas: strOrNull(o.placas, 20), unidad: strOrNull(o.unidad, 20), material: strOrNull(o.material, 60), m3, toneladas,
    horas_maquina: n(o.horas_maquina, 24), viajes: (() => { const v = n(o.viajes, 60); return v != null ? Math.round(v) : null; })(),
    entrega: strOrNull(o.entrega, 80), firmada: ['si', 'no'].includes(o.firmada) ? o.firmada : null,
    legible: ['si', 'parcial', 'no'].includes(o.legible) ? o.legible : 'parcial'
  };
}
/** Camión por placas (o por número económico si es único) y obra por las palabras de la remisión. Solo sugiere. */
const PAL_VACIAS = new Set(['PARA', 'OBRA', 'PRIV', 'PRIVADA', 'CALLE', 'COLONIA', 'DEL', 'LAS', 'LOS', 'CON', 'POR', 'PLANTA']);
function sugerirRemision(r, cat) {
  const out = { truck_id: null, obra_id: null };
  if (!r) return out;
  const act = (cat.trucks || []).filter((t) => t.active !== false);
  if (r.placas) { const tr = act.filter((t) => t.placas && placaKey(t.placas) === placaKey(r.placas)); if (tr.length === 1) out.truck_id = tr[0].id; }
  if (!out.truck_id && r.unidad) { const ne = numeroEconomico(r.unidad); const tr = ne != null ? act.filter((t) => numeroEconomico(t.unidad) === ne) : []; if (tr.length === 1) out.truck_id = tr[0].id; }
  const words = (s) => fold(s).split(/[^A-Z0-9]+/).filter((w) => w.length >= 4 && !PAL_VACIAS.has(w));
  const rw = words(r.obra);
  if (rw.length) {
    const sc = (cat.obras || []).filter((o) => o.active !== false).map((o) => ({ o, s: words(o.nombre + ' ' + (o.clave || '')).filter((w) => rw.includes(w)).length })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    if (sc.length && (sc.length === 1 || sc[0].s > sc[1].s)) out.obra_id = sc[0].o.id;
  }
  return out;
}
/** Número económico de una unidad: "RG-06-35-B (01)" -> 1, "006" -> 6. null si no hay uno claro. */
function numeroEconomico(s) {
  const t = String(s == null ? '' : s);
  const m = t.match(/\((\d{1,4})\)\s*$/) || t.match(/^\s*(\d{1,4})\s*$/) || t.match(/(?:^|\D)(\d{1,4})\s*$/);
  return m ? Number(m[1]) : null;
}
const ALERTA_TXT = {
  remision_unidad_distinta: 'La unidad de la remisión no es el camión del viaje.',
  remision_placas_distintas: 'Las placas de la remisión no son las del camión del viaje.',
  toneladas_distintas: 'Las toneladas de la boleta y de la remisión no coinciden.',
  fecha_distinta: 'La fecha de la boleta y la de la remisión no coinciden.',
  cantidad_distinta: 'La cantidad capturada no es el neto de la boleta.',
  remision_sin_firma: 'La remisión no está firmada.',
  cliente_distinto: 'El cliente de la boleta y el de la remisión no coinciden.'
};
/** Compara la boleta, la remisión y lo capturado. Devuelve avisos; nunca corrige nada. */
function compararDocs({ boleta, remision, camion, placas, fecha, cantidad, unidad }) {
  const out = [];
  const b = boleta || {}, r = remision || {};
  if (placas && r.placas && placaKey(placas) !== placaKey(r.placas)) out.push('remision_placas_distintas');
  const ne = camion ? numeroEconomico(camion) : null, nr = r.unidad ? numeroEconomico(r.unidad) : null;
  if (ne != null && nr != null && ne !== nr) out.push('remision_unidad_distinta');
  if (b.toneladas != null && r.toneladas != null) { const d = Math.abs(b.toneladas - r.toneladas); if (d > 0.3 && d / b.toneladas > 0.03) out.push('toneladas_distintas'); }
  if (b.fecha && r.fecha && b.fecha !== r.fecha) out.push('fecha_distinta');
  if (unidad === 'tonelada' && b.toneladas != null && cantidad != null && Math.abs(Number(cantidad) - b.toneladas) > 0.05) out.push('cantidad_distinta');
  if (r.firmada === 'no') out.push('remision_sin_firma');
  const cb = alnum(b.cliente), cr = alnum(r.cliente);
  if (cb.length >= 3 && cr.length >= 3 && !cb.includes(cr) && !cr.includes(cb)) out.push('cliente_distinto');
  return out.map((codigo) => ({ codigo, texto: ALERTA_TXT[codigo] }));
}

/**
 * La tarifa la deciden la planta, la obra y el material. Una tarifa ligada a otra planta u otra obra queda fuera.
 * Si dos quedan empatadas no se elige: se devuelven como candidatas.
 */
function elegirTarifa(tarifas, q) {
  const mat = alnum(q && q.material);
  const sc = (tarifas || []).filter((t) => t.active !== false).map((t) => {
    if (t.obra_id && q.obra_id && Number(t.obra_id) !== Number(q.obra_id)) return null;
    if (t.planta_id && q.planta_id && Number(t.planta_id) !== Number(q.planta_id)) return null;
    const tm = alnum(t.material);
    if (tm && mat && !tm.includes(mat) && !mat.includes(tm)) return null;
    let s = 0;
    if (t.obra_id && q.obra_id) s += 4;
    if (t.planta_id && q.planta_id) s += 2;
    if (tm && mat) s += 1;
    return { t, s };
  }).filter((x) => x && x.s > 0).sort((a, b) => b.s - a.s);
  if (!sc.length) return { tarifa_id: null, candidatas: [] };
  const top = sc.filter((x) => x.s === sc[0].s);
  return { tarifa_id: top.length === 1 ? top[0].t.id : null, candidatas: top.map((x) => x.t.id) };
}

/* Pedido de WhatsApp: "Para Santiago, cuatro camiones cortos para mañana". Propone; nunca guarda. */
const NUM_PAL = { UN: 1, UNO: 1, UNA: 1, DOS: 2, TRES: 3, CUATRO: 4, CINCO: 5, SEIS: 6, SIETE: 7, OCHO: 8, NUEVE: 9, DIEZ: 10, ONCE: 11, DOCE: 12,
  TRECE: 13, CATORCE: 14, QUINCE: 15, DIECISEIS: 16, DIECISIETE: 17, DIECIOCHO: 18, DIECINUEVE: 19, VEINTE: 20 };
const DIAS_PAL = { LUNES: 0, MARTES: 1, MIERCOLES: 2, JUEVES: 3, VIERNES: 4, SABADO: 5, DOMINGO: 6 };
const MATERIALES = ['carpeta', 'escombro', 'recuperado', 'fresado', 'base', 'arena', 'grava', 'mixto', 'tierra', 'despalme', 'sello', 'asfalto'];
const VACIAS = new Set(['PARA', 'PRIV', 'PRIVADA', 'OBRA', 'CARRETERA', 'NACIONAL', 'SICT', 'DEL', 'LAS', 'LOS', 'CON', 'POR', 'EN', 'DE', 'LA', 'EL', 'VIAJES', 'INTERNOS', 'PLANTAS', 'PLANTA']);
function parsePedido(texto, ctx) {
  const t = fold(texto).replace(/[^A-Z0-9/ ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const hoy = (ctx && ctx.hoy) || null, entendido = [], dudas = [];
  const out = { fecha: null, camiones: null, tipo: null, material: null, obra_id: null, obra_candidatas: [], entendido, dudas };
  if (!t) { dudas.push('El mensaje está vacío.'); return out; }
  const cm = t.match(/\b(\d{1,2}|UN|UNO|UNA|DOS|TRES|CUATRO|CINCO|SEIS|SIETE|OCHO|NUEVE|DIEZ|ONCE|DOCE|TRECE|CATORCE|QUINCE|DIECISEIS|DIECISIETE|DIECIOCHO|DIECINUEVE|VEINTE)\s+(CAMIONES|CAMION|UNIDADES|UNIDAD|TORTONS?|VOLTEOS?|CORTOS?|TOLVAS?|PLATAFORMAS?|GONDOLAS?)\b/);
  if (cm) { const n = /^\d+$/.test(cm[1]) ? Number(cm[1]) : NUM_PAL[cm[1]]; if (n >= 1 && n <= 60) { out.camiones = n; entendido.push(`${n} camión(es)`); } }
  if (/\b(CORTOS?|TORTONS?)\b/.test(t)) out.tipo = 'Torton'; else if (/\b(TOLVAS?|LARGOS?|GONDOLAS?)\b/.test(t)) out.tipo = 'Tolva'; else if (/\bPLATAFORMAS?\b/.test(t)) out.tipo = 'Plataforma';
  if (out.tipo) entendido.push('tipo ' + out.tipo);
  if (hoy) {
    let f = null;
    if (/\bPASADO MANANA\b/.test(t)) f = M.sumarDias(hoy, 2);
    else if (/\b(PARA|DE) MANANA\b|^MANANA\b|\bMANANA (TEMPRANO|EN LA|A LAS|POR LA)\b/.test(t) && !/\b(EN|POR|DE) LA MANANA\b/.test(t.replace(/\b(PARA|DE) MANANA\b/, ''))) f = M.sumarDias(hoy, 1);
    else if (/\bHOY\b/.test(t)) f = hoy;
    if (!f) {
      const dm = t.match(/\b(LUNES|MARTES|MIERCOLES|JUEVES|VIERNES|SABADO|DOMINGO)\b/);
      if (dm) { const dHoy = (new Date(hoy + 'T00:00:00Z').getUTCDay() + 6) % 7; let k = (DIAS_PAL[dm[1]] - dHoy + 7) % 7; if (k === 0) k = 7; f = M.sumarDias(hoy, k); }
    }
    if (!f) { const dd = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/); if (dd) f = fechaMx(`${dd[1]}/${dd[2]}/${dd[3] || hoy.slice(0, 4)}`); }
    if (f) { out.fecha = f; entendido.push('fecha ' + f); } else dudas.push('No encontré la fecha; quedó hoy.');
  }
  const mat = MATERIALES.find((m) => new RegExp('\\b' + fold(m) + '\\b').test(t));
  if (mat) { out.material = mat; entendido.push('material ' + mat); }
  const palabras = new Set(t.split(' '));
  const sc = ((ctx && ctx.obras) || []).filter((o) => o.active !== false).map((o) => {
    let s = 0;
    if (o.clave && alnum(o.clave).length >= 2 && palabras.has(alnum(o.clave))) s += 3;
    const toks = fold(o.nombre).split(/[^A-Z0-9]+/).filter((w) => w.length >= 3 && !VACIAS.has(w));
    s += toks.filter((w) => palabras.has(w)).length;
    return { o, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  if (sc.length) {
    const top = sc.filter((x) => x.s === sc[0].s);
    out.obra_candidatas = top.map((x) => x.o.id);
    if (top.length === 1) { out.obra_id = top[0].o.id; entendido.push('obra ' + top[0].o.nombre); } else dudas.push('El mensaje puede ser de varias obras: elige una.');
  } else dudas.push('No reconocí la obra: elígela.');
  if (out.camiones == null) dudas.push('No encontré cuántos camiones; quedó 1.');
  return out;
}

/**
 * Lee el Excel de viajes que manda el gerente de plantas: encabezados con fecha, boleta/ticket/folio y toneladas
 * (placas o unidad, opcional). Cada renglón válido queda con su número; los inválidos se reportan.
 */
function filasPlanta(rows) {
  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
  const hi = (rows || []).findIndex((r) => r.some((c) => /fecha/.test(norm(c))) && r.some((c) => /ticket|boleta|folio/.test(norm(c))));
  if (hi < 0) return { error: 'sin_encabezados' };
  const head = rows[hi].map(norm), col = (re) => head.findIndex((h) => re.test(h));
  const cF = col(/fecha/), cT = col(/ticket|boleta|folio/), cQ = col(/tonelada|^ton|peso|neto|cantidad/), cP = col(/placa|unidad|camion|economico/);
  if (cQ < 0) return { error: 'sin_columna_toneladas' };
  const filas = [], errores = [];
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every((c) => String(c).trim() === '')) continue;
    if (r.some((c) => /^\s*(gran\s+)?total(es)?\s*:?\s*$/i.test(String(c)))) continue;
    const fecha = excelDate(r[cF]), ticket = idOrNull(r[cT]), q = num(r[cQ]);
    if (!fecha || q == null || q <= 0 || q > 10000) { errores.push({ renglon: i + 1, motivo: !fecha ? 'fecha' : 'cantidad' }); continue; }
    filas.push({ renglon: i + 1, fecha, ticket, toneladas: q, placa: cP >= 0 ? strOrNull(r[cP], 30) : null });
  }
  return { filas, errores };
}
/** Cruza el Excel de la planta con los viajes de NeoHaul de esas fechas. No escribe nada. */
function cruzarViajes(filas, viajes) {
  const k = (s) => alnum(s);
  const porTicket = new Map();
  for (const v of viajes || []) if (v.ticket_no) { const key = k(v.ticket_no); porTicket.set(key, (porTicket.get(key) || []).concat(v)); }
  const usados = new Set(), coinciden = [], diferencias = [], solo_planta = [];
  for (const f of filas || []) {
    const cand = f.ticket ? (porTicket.get(k(f.ticket)) || []).filter((v) => !usados.has(v.id)) : [];
    if (!cand.length) { solo_planta.push(f); continue; }
    const v = cand.find((x) => String(x.fecha).slice(0, 10) === f.fecha) || cand[0];
    usados.add(v.id);
    const dif = [];
    if (String(v.fecha).slice(0, 10) !== f.fecha) dif.push('fecha');
    if (v.unidad === 'tonelada' && Math.abs(Number(v.cantidad) - f.toneladas) > 0.01) dif.push('toneladas');
    if (f.placa && v.placas && placaKey(f.placa) !== placaKey(v.placas) && numeroEconomico(f.placa) !== numeroEconomico(v.camion)) dif.push('camion');
    (dif.length ? diferencias : coinciden).push({ ...f, viaje_id: v.id, viaje_fecha: String(v.fecha).slice(0, 10), viaje_cantidad: Number(v.cantidad), viaje_unidad: v.unidad, camion: v.camion || null, estado: v.estado, diferencias: dif });
  }
  const solo_neohaul = (viajes || []).filter((v) => !usados.has(v.id)).map((v) => ({ viaje_id: v.id, fecha: String(v.fecha).slice(0, 10), ticket: v.ticket_no, cantidad: Number(v.cantidad), unidad: v.unidad, camion: v.camion || null, estado: v.estado }));
  return { coinciden, diferencias, solo_planta, solo_neohaul };
}

module.exports = { sugerirRemision, cleanOcr, sugerir, placaKey, fechaMx, peso, dieselFromPdfText, dieselFromXml, cerrarDiesel, parsePps, PPS_COLS, excelDate, categoria, waNumero, parseListaPersonas,
  cleanRemision, numeroEconomico, compararDocs, ALERTA_TXT, elegirTarifa, parsePedido, filasPlanta, cruzarViajes };
