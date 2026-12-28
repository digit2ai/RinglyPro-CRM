'use strict';
/**
 * El Marcador — cuentas puras (sin base de datos, sin red, sin modelo). Toda cifra en centavos.
 *
 * REGLAS QUE NO SE NEGOCIAN (la SIT las ataca):
 *  - Ninguna cifra se inventa: lo que falta (cuenta sin bolsa, proveedor sin clase de pago, cliente sin
 *    forma de pago, límite sin definir) se NOMBRA como faltante y no suma.
 *  - Las recomendaciones salen de reglas fijas sobre saldos, cobros esperados y pagos agendados.
 *  - Un cobro vencido sin fecha prometida no se cuenta como dinero que va a entrar (misma regla que el motor).
 *  - El candado compara; nunca corrige ni borra nada.
 */
const E = require('./engine');

const AREAS = {
  cobranza: 'Cobranza y facturación',
  pagos: 'Pagos y proveedores',
  almacen: 'Almacén y repartos',
  revision: 'Revisión y resumen'
};
const BOLSAS = { fiscal: 'Cuenta fiscal', no_fiscal: 'Cuenta no fiscal (débito)', efectivo: 'Efectivo' };
const FORMAS = { efectivo: 'Efectivo', tarjeta: 'Tarjeta en terminal', debito: 'Transferencia a cuenta no fiscal (sin factura)', fiscal: 'Transferencia a cuenta fiscal (con factura)' };
const TIPOS_GASTO = { GO: 'Gasto operativo', GF: 'Gasto financiero', GNO: 'Gasto no operativo', SOC: 'Socios y capital' };

// ¿Qué es este movimiento? Una sola lista para la bandeja: clave -> [etiqueta, categoría del movimiento, tipo de gasto]
const CLASES = {
  proveedor: ['Pago a proveedor (material)', 'proveedor', null],
  combustible: ['Combustible', 'combustible', 'GO'],
  sueldos: ['Sueldos y salarios', 'nomina', 'GO'],
  imss: ['IMSS e impuestos de nómina', 'imss', 'GO'],
  renta: ['Rentas', 'renta', 'GO'],
  mantenimiento: ['Mantenimiento de vehículos', 'vehiculo', 'GO'],
  herramientas: ['Herramientas y material de operación', 'otro', 'GO'],
  servicios: ['Servicios y telefonía', 'servicios', 'GO'],
  honorarios: ['Honorarios y trámites', 'servicios', 'GO'],
  software: ['Software y sistemas', 'servicios', 'GO'],
  fletes: ['Fletes', 'otro', 'GO'],
  oficina: ['Papelería y suministros', 'otro', 'GNO'],
  personal: ['Suministros para el personal', 'otro', 'GNO'],
  otro_gno: ['Otro gasto no operativo', 'otro', 'GNO'],
  comision: ['Comisión bancaria o de terminal', 'comision_bancaria', 'GF'],
  intereses: ['Intereses de préstamos', 'financiamiento', 'GF'],
  impuestos: ['Impuestos', 'impuestos', 'GF'],
  retiro_socios: ['Retiro de socios', 'retiro_socios', 'SOC'],
  gasto_socios: ['Gasto personal de socios', 'retiro_socios', 'SOC'],
  traspaso: ['Traspaso entre cuentas propias', 'traspaso', null],
  prestamo: ['Préstamo (entra o se paga)', 'prestamo', null],
  cliente: ['Cobro de cliente', 'cliente', null],
  aportacion: ['Aportación de socios', 'aportacion_socios', null],
  otro: ['Otro (sin tipo de gasto)', 'otro', null]
};
// Movimientos clasificados antes de que existiera el concepto: el tipo sale de la categoría. "otro" sin concepto no tiene tipo.
const TIPO_POR_CATEGORIA = { nomina: 'GO', imss: 'GO', renta: 'GO', combustible: 'GO', vehiculo: 'GO', servicios: 'GO',
  comision_bancaria: 'GF', financiamiento: 'GF', impuestos: 'GF', retiro_socios: 'SOC' };
// Categorías que NO son gasto (mueven dinero sin ser gasto del periodo).
const NO_GASTO = ['proveedor', 'traspaso', 'prestamo', 'cliente', 'aportacion_socios', 'factoraje', 'sin_categoria'];

const sinAcentos = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const norm = (s) => sinAcentos(s).toLowerCase().replace(/\./g, '').replace(/[^a-z0-9]+/g, ' ').trim();
/** Clave de regla de un movimiento: la contraparte; sin ella, el concepto sin números (folios, referencias). */
function claveRegla(m) {
  const c = norm(m && m.contraparte);
  if (c.length >= 3) return 'c:' + c;
  const k = norm(m && m.concepto).replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();
  return k.length >= 4 ? 'k:' + k : null;
}
/** Tipo de gasto de un movimiento (null = no es gasto; 'OTRO' = gasto sin tipo). */
function tipoGasto(m) {
  if (!m || NO_GASTO.includes(m.categoria)) return null;
  if (m.concepto_gasto && CLASES[m.concepto_gasto]) return CLASES[m.concepto_gasto][2] || (m.categoria === 'otro' ? 'OTRO' : null);
  return TIPO_POR_CATEGORIA[m.categoria] || (m.categoria === 'otro' ? 'OTRO' : null);
}

function lunes(f) { const d = new Date(f + 'T00:00:00Z'); return E.addDays(f, -((d.getUTCDay() + 6) % 7)); }
function periodos(hoy) {
  return {
    hoy: { desde: hoy, hasta: hoy },
    semana: { desde: lunes(hoy), hasta: hoy },
    mes: { desde: hoy.slice(0, 8) + '01', hasta: hoy }
  };
}

/** Semáforo de gastos del mes. Sin límite capturado = null (no se pinta verde por omisión). */
function semaforo(gastoPorTipo, lim) {
  const out = {};
  for (const t of Object.keys(TIPOS_GASTO)) {
    const monto = gastoPorTipo[t] || 0;
    const am = lim && lim[t] && lim[t].amarillo != null ? E.toC(lim[t].amarillo) : null;
    const ro = lim && lim[t] && lim[t].rojo != null ? E.toC(lim[t].rojo) : null;
    let estado = null;
    if (ro != null && monto > ro) estado = 'rojo';
    else if (am != null && monto >= am) estado = 'amarillo';
    else if (am != null || ro != null) estado = 'verde';
    out[t] = { monto, amarillo: am, rojo: ro, estado };
  }
  return out;
}

// Rangos de antigüedad de cobranza (los mismos del Excel de cobranza).
const RANGOS = [['vence_7', 'Vence en 7 días'], ['por_vencer', 'Por vencer (más de 7 días)'], ['d1_15', 'Vencido 1-15'], ['d16_30', '16-30'], ['d31_60', '31-60'], ['d61_90', '61-90'], ['d90_mas', '+90']];
function rangoDe(dias) { // dias = hoy - vencimiento (negativo = falta)
  if (dias <= 0) return dias >= -7 ? 'vence_7' : 'por_vencer';
  if (dias <= 15) return 'd1_15';
  if (dias <= 30) return 'd16_30';
  if (dias <= 60) return 'd31_60';
  if (dias <= 90) return 'd61_90';
  return 'd90_mas';
}
function antiguedad(docs, hoy, campo = 'vencimiento') {
  const out = { total: 0, vencido: 0, n: 0, rangos: {} };
  for (const [k, l] of RANGOS) out.rangos[k] = { etiqueta: l, monto: 0, n: 0 };
  for (const x of docs) {
    if (!(x.pendiente > 0)) continue;
    const d = E.diffDays(String(x[campo]).slice(0, 10), hoy);
    const r = rangoDe(d);
    out.rangos[r].monto += x.pendiente; out.rangos[r].n++;
    out.total += x.pendiente; out.n++;
    if (d > 0) out.vencido += x.pendiente;
  }
  return out;
}

/**
 * Cobranza complicada (regla de Maleny: tiempo sin abonar o sin comunicarse, sin compromiso de pago).
 * Automática: tiene saldo vencido, su último abono es de hace más de `dias` (o nunca abonó) y no tiene
 * fecha prometida vigente. La marca manual (si/no) manda sobre la regla.
 */
function complicados(clientes, cxc, ultimoAbono, hoy, dias) {
  const porCli = new Map();
  for (const x of cxc) {
    if (!(x.pendiente > 0)) continue;
    const c = porCli.get(x.cliente_id) || { saldo: 0, vencido: 0, promesa: false, mas_vieja: null };
    c.saldo += x.pendiente;
    const v = String(x.vencimiento).slice(0, 10);
    if (v < hoy) { c.vencido += x.pendiente; if (!c.mas_vieja || v < c.mas_vieja) c.mas_vieja = v; }
    if (x.compromiso_fecha && String(x.compromiso_fecha).slice(0, 10) >= hoy) c.promesa = true;
    porCli.set(x.cliente_id, c);
  }
  const out = [];
  for (const k of clientes) {
    const c = porCli.get(k.id);
    if (!c) continue;
    const ult = ultimoAbono.get(k.id) || null;
    const sinAbonar = ult ? E.diffDays(ult, hoy) : null;
    const auto = c.vencido > 0 && !c.promesa && (ult == null || sinAbonar > dias);
    const es = k.complicada === 'si' ? true : k.complicada === 'no' ? false : auto;
    if (!es) continue;
    out.push({ cliente_id: k.id, cliente: k.nombre, telefono: k.telefono || null, saldo: c.saldo, vencido: c.vencido, ultimo_abono: ult, dias_sin_abonar: sinAbonar,
      vencido_desde: c.mas_vieja, origen: k.complicada === 'si' ? 'marcado' : 'regla' });
  }
  return out.sort((a, b) => b.vencido - a.vencido);
}

/** Forma de un abono de SICAR por su abreviatura (EF, TR, TA, CH, VA). */
function formaAbono(abr) {
  const a = String(abr || '').toUpperCase();
  if (a.startsWith('EF')) return 'efectivo';
  if (a.startsWith('TA')) return 'tarjeta';
  if (a.startsWith('TR') || a.startsWith('CH')) return 'transferencia';
  return null;
}
/**
 * Forma habitual de pago de cada cliente. La capturada por cobranza manda; si no, se aprende de sus abonos
 * en SICAR (la forma con más dinero, con al menos 2 abonos). abonos: [{doc, total (centavos), n (cuántos, 1 si falta)}]. Una transferencia cae en la cuenta fiscal si la
 * mayoría de sus notas son factura; si no, en la no fiscal. Sin datos suficientes = null (no se adivina).
 */
function formaHabitual(cliente, abonos, partFactura) {
  if (cliente.forma_pago && FORMAS[cliente.forma_pago]) return { forma: cliente.forma_pago, origen: 'capturada' };
  const suma = {}; let n = 0;
  for (const a of abonos || []) { const f = formaAbono(a.doc); if (!f) continue; suma[f] = (suma[f] || 0) + a.total; n += a.n || 1; }
  if (n < 2) return { forma: null, origen: null };
  const f = Object.keys(suma).sort((x, y) => suma[y] - suma[x])[0];
  if (f === 'transferencia') return { forma: partFactura == null ? null : partFactura >= 0.5 ? 'fiscal' : 'debito', origen: 'aprendida' };
  return { forma: f, origen: 'aprendida' };
}
function bolsaDeForma(forma, bolsaTarjeta) {
  if (forma === 'efectivo') return 'efectivo';
  if (forma === 'fiscal') return 'fiscal';
  if (forma === 'debito') return 'no_fiscal';
  if (forma === 'tarjeta') return BOLSAS[bolsaTarjeta] ? bolsaTarjeta : null;
  return null;
}

/**
 * Recomendaciones por bolsa para los próximos días.
 *  saldos: { fiscal, no_fiscal, efectivo } en centavos (solo cuentas con bolsa).
 *  cobros: [{ bolsa|null, monto, cliente, fecha }]  pagos: [{ bolsa|null, monto, quien, fecha, vencido }]
 */
function recomendar({ saldos, cobros, pagos, faltantes }) {
  const B = Object.keys(BOLSAS);
  const fila = {};
  for (const b of B) fila[b] = { bolsa: b, etiqueta: BOLSAS[b], saldo: saldos[b] || 0, entra: 0, sale: 0, queda: 0 };
  let cobroSinBolsa = 0, pagoSinBolsa = 0;
  for (const c of cobros) { if (fila[c.bolsa]) fila[c.bolsa].entra += c.monto; else cobroSinBolsa += c.monto; }
  for (const p of pagos) { if (fila[p.bolsa]) fila[p.bolsa].sale += p.monto; else pagoSinBolsa += p.monto; }
  for (const b of B) fila[b].queda = fila[b].saldo + fila[b].entra - fila[b].sale;
  const consejos = [];
  const queda = Object.fromEntries(B.map((b) => [b, fila[b].queda]));
  // De dónde sale el dinero cuando a una bolsa le falta (el orden refleja cómo opera la empresa).
  const FUENTES = { fiscal: ['efectivo', 'no_fiscal'], efectivo: ['no_fiscal', 'fiscal'], no_fiscal: ['efectivo', 'fiscal'] };
  const VERBO = (de, a) => (a === 'efectivo' ? `Retira ${'{m}'} de la ${BOLSAS[de].toLowerCase()} para el efectivo` : de === 'efectivo' ? `Deposita ${'{m}'} del efectivo a la ${BOLSAS[a].toLowerCase()}` : `Pasa ${'{m}'} de la ${BOLSAS[de].toLowerCase()} a la ${BOLSAS[a].toLowerCase()}`);
  const fmt = (c) => (c < 0 ? '-$' : '$') + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  for (const b of B) {
    if (queda[b] >= 0) continue;
    let falta = -queda[b];
    consejos.push({ nivel: 'alto', bolsa: b, texto: `En ${BOLSAS[b].toLowerCase()} faltan ${fmt(falta)} para los pagos de estos días (tienes ${fmt(fila[b].saldo)}, entran ${fmt(fila[b].entra)} y salen ${fmt(fila[b].sale)}).` });
    for (const de of FUENTES[b]) {
      if (falta <= 0) break;
      if (queda[de] <= 0) continue;
      const m = Math.min(falta, queda[de]);
      consejos.push({ nivel: 'medio', bolsa: b, de, a: b, monto: m, texto: VERBO(de, b).replace('{m}', fmt(m)) + '.' });
      queda[de] -= m; queda[b] += m; falta -= m;
    }
    if (falta > 0) {
      const porCobrar = cobros.filter((c) => c.bolsa === b).sort((x, y) => y.monto - x.monto).slice(0, 3);
      consejos.push({ nivel: 'alto', bolsa: b, texto: `Aun moviendo dinero faltan ${fmt(falta)}. ` + (porCobrar.length ? 'Asegura primero estos cobros: ' + porCobrar.map((c) => `${c.cliente} (${fmt(c.monto)})`).join(', ') + '.' : 'Revisa qué pagos pueden esperar.') });
    }
  }
  for (const b of B) {
    if (fila[b].queda >= 0 && (fila[b].sale > 0 || fila[b].entra > 0)) consejos.push({ nivel: 'info', bolsa: b, texto: `${BOLSAS[b]}: alcanza para sus pagos de estos días y quedan ${fmt(fila[b].queda)}.` + (b === 'fiscal' ? ' Deja ahí lo que entre de clientes con factura.' : '') });
  }
  if (cobroSinBolsa) consejos.push({ nivel: 'info', texto: `Hay ${fmt(cobroSinBolsa)} por cobrar de clientes sin forma de pago conocida: no se sumaron a ninguna bolsa.` });
  if (pagoSinBolsa) consejos.push({ nivel: 'medio', texto: `Hay ${fmt(pagoSinBolsa)} por pagar a proveedores o gastos sin bolsa definida: no se restaron de ninguna bolsa.` });
  if (consejos.some((c) => c.de)) consejos.push({ nivel: 'info', texto: 'Mover dinero entre la cuenta fiscal, la no fiscal y el efectivo conviene validarlo con su contador.' });
  return { bolsas: B.map((b) => fila[b]), consejos, faltantes: faltantes || {} };
}

/** Orden sugerido de pago: vencidos primero (el más viejo antes), luego proveedores pasados de su límite, luego por fecha. */
function ordenPagos(pagos) {
  return pagos.slice().sort((a, b) => (b.vencido - a.vencido) || ((b.sobre_limite ? 1 : 0) - (a.sobre_limite ? 1 : 0)) || String(a.fecha).localeCompare(String(b.fecha)));
}

/**
 * Candado 1 — corte de caja: recibos de Forzza contra los abonos en efectivo registrados en SICAR.
 * Empareja por cliente (nombre normalizado) y monto exacto, con el abono el mismo día o hasta 2 días después.
 */
function cruceCaja(recibos, abonosEF) {
  const libres = abonosEF.map((a) => ({ ...a, k: norm(a.parte), usado: false }));
  const coinciden = [], soloRecibo = [];
  for (const r of recibos.slice().sort((x, y) => String(x.fecha).localeCompare(String(y.fecha)))) {
    const k = norm(r.cliente);
    const a = libres.find((x) => !x.usado && x.k === k && x.total === r.monto && E.diffDays(r.fecha, x.fecha) >= 0 && E.diffDays(r.fecha, x.fecha) <= 2);
    if (a) { a.usado = true; coinciden.push({ recibo: r, abono: a }); } else soloRecibo.push(r);
  }
  return { coinciden, recibo_sin_sicar: soloRecibo, sicar_sin_recibo: libres.filter((x) => !x.usado) };
}
/**
 * Candado 2 — cada abono por transferencia o cheque en SICAR debe tener un depósito del mismo monto en el
 * banco (±3 días). La tarjeta no se cruza uno a uno: la terminal deposita en lotes y descuenta comisión.
 */
function cruceTransferencias(abonos, depositos) {
  const libres = depositos.map((d) => ({ ...d, usado: false }));
  const coinciden = [], sinDeposito = [];
  for (const a of abonos.slice().sort((x, y) => String(x.fecha).localeCompare(String(y.fecha)))) {
    const d = libres.find((x) => !x.usado && x.monto === a.total && Math.abs(E.diffDays(a.fecha, x.fecha)) <= 3);
    if (d) { d.usado = true; coinciden.push({ abono: a, deposito: d }); } else sinDeposito.push(a);
  }
  return { coinciden, sin_deposito: sinDeposito };
}
/**
 * Candado 3 — qué cambió en SICAR entre dos respaldos. prev/ahora: Map cxc_id -> { total, estado, abonos:{ref:monto}, cliente, folio }.
 * Sin foto anterior (primera vez) no hay eventos: solo se guarda la base.
 */
function compararFotos(prev, ahora) {
  const ev = [];
  if (!prev || !prev.size) return ev;
  for (const [id, p] of prev) {
    const a = ahora.get(id);
    if (!a) { ev.push({ tipo: 'nota_borrada', cxc_id: id, cliente: p.cliente, folio: p.folio, antes: String(p.total), despues: null, monto: p.total }); continue; }
    const info = { cxc_id: id, cliente: a.cliente || p.cliente, folio: a.folio || p.folio };
    if (E.toC(p.total) !== E.toC(a.total)) ev.push({ tipo: 'total_cambio', ...info, antes: String(p.total), despues: String(a.total), monto: Math.round((Number(a.total) - Number(p.total)) * 100) / 100 });
    if (p.estado !== 'cancelada' && a.estado === 'cancelada') ev.push({ tipo: 'nota_cancelada', ...info, antes: p.estado, despues: 'cancelada', monto: a.total });
    const pa = p.abonos || {}, aa = a.abonos || {};
    for (const ref of Object.keys(pa)) {
      if (!(ref in aa)) ev.push({ tipo: 'abono_quitado', ...info, antes: String(pa[ref]), despues: null, monto: pa[ref] });
      else if (E.toC(pa[ref]) !== E.toC(aa[ref])) ev.push({ tipo: 'abono_cambio', ...info, antes: String(pa[ref]), despues: String(aa[ref]), monto: aa[ref] });
    }
  }
  return ev;
}
const EVENTOS = { total_cambio: 'Cambió el total de una nota', nota_cancelada: 'Se canceló una nota', nota_borrada: 'Una nota desapareció de SICAR', abono_quitado: 'Se quitó un abono', abono_cambio: 'Cambió el monto de un abono' };

module.exports = { AREAS, BOLSAS, FORMAS, TIPOS_GASTO, CLASES, NO_GASTO, RANGOS, EVENTOS, norm, claveRegla, tipoGasto, lunes, periodos, semaforo, antiguedad, rangoDe,
  complicados, formaAbono, formaHabitual, bolsaDeForma, recomendar, ordenPagos, cruceCaja, cruceTransferencias, compararFotos };
