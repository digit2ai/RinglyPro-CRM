'use strict';
/**
 * Órdenes de Dalia. ESTE ARCHIVO NO ESCRIBE NADA Y NO LLEGA A NINGÚN MODELO: cada herramienta de orden
 * solo LEE para resolver de qué camión, obra, viaje o factura se habla y devuelve una PROPUESTA:
 *   { tipo, titulo, lineas[], alertas[], pasos:[{method, path, body}], opciones?, cantidades?, enlace? }
 * La propuesta se guarda en el servidor (index.js) y la persona la confirma con un botón. Al confirmar,
 * index.js llama, con la sesión de ESA persona, la MISMA ruta que usa la pantalla: mismos permisos,
 * mismas validaciones, mismo cálculo del dinero. Dalia nunca puede hacer algo que la persona no podría.
 *
 * Reglas que viven aquí, en código:
 *  - Si un nombre coincide con varias cosas («el de Santiago», «el 03»), se pregunta; nunca se escoge.
 *  - El importe de un viaje y el de una requisición NO se dictan: salen de la tarifa y de la estimación.
 *  - Nada se borra ni se cancela por aquí: no hay ningún paso DELETE (PASOS_PERMITIDOS lo impide).
 */
const DOCS = require('./docs');
const M = require('./money');

/** Las únicas rutas que una propuesta puede llamar. Ningún DELETE; facturas solo a emitida o cobrada. */
const PASOS_PERMITIDOS = [
  ['POST', /^\/pedidos$/], ['POST', /^\/pedidos\/\d+\/asignar$/], ['POST', /^\/viajes$/], ['POST', /^\/viajes\/confirmar$/],
  ['POST', /^\/estimaciones$/], ['PATCH', /^\/estimaciones\/\d+$/], ['POST', /^\/estimaciones\/\d+\/requisicion$/],
  ['PATCH', /^\/facturas\/\d+$/], ['POST', /^\/gastos$/], ['POST', /^\/taller$/], ['PUT', /^\/nomina$/],
  ['POST', /^\/gastos\/\d+\/autorizar$/], ['PUT', /^\/pps\/disponible$/], ['POST', /^\/pps\/decision$/],
  ['POST', /^\/trucks$/], ['PATCH', /^\/trucks\/\d+$/], ['POST', /^\/drivers$/], ['PATCH', /^\/drivers\/\d+$/],
  ['POST', /^\/obras$/], ['PATCH', /^\/obras\/\d+$/], ['POST', /^\/tarifas$/], ['PATCH', /^\/tarifas\/\d+$/], ['POST', /^\/nomina\/cerrar$/],
  // Archivos que se suben en la conversación: el archivo ya está guardado y el paso solo dice cuál es.
  ['POST', /^\/diesel\/importar$/], ['POST', /^\/gastos\/importar-pps$/]
];
function pasoPermitido(p) {
  if (!p || typeof p !== 'object') return false;
  const ok = PASOS_PERMITIDOS.some(([m, rx]) => m === p.method && rx.test(String(p.path || '')));
  if (!ok) return false;
  if (p.method === 'PATCH' && /^\/facturas\//.test(p.path) && !['emitida', 'cobrada'].includes(p.body && p.body.estado)) return false;
  if (p.method === 'PATCH' && /^\/estimaciones\//.test(p.path) && !['enviada', 'aprobada'].includes(p.body && p.body.estado)) return false;
  const conArchivo = /^\/(diesel\/importar|gastos\/importar-pps)$/.test(p.path);
  if (conArchivo !== !!p.archivo) return false; // solo esas dos rutas llevan archivo, y siempre lo llevan
  if (p.archivo && !(Number.isInteger(p.archivo.file_id) && p.archivo.file_id > 0)) return false;
  return true;
}

const EDITAN = ['owner', 'soporte', 'director', 'administrador', 'capturista'];
const ADMIN = ['owner', 'soporte', 'director', 'administrador'];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const fecha = (v) => (FECHA.test(String(v || '')) && M.lunes(String(v)) ? String(v) : null);
const fold = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const alnum = (s) => fold(s).replace(/ /g, '');
const pesos = (v) => M.pesos(v);
const fmtF = (f) => { if (!f) return ''; const [y, m, d] = String(f).slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
const VACIAS = new Set(['OBRA', 'DE', 'LA', 'EL', 'LOS', 'LAS', 'DEL', 'PARA', 'POR', 'CON', 'SICT', 'PLANTA', 'BACHEO', 'VIAJES', 'CAMION']);
const UN = { tonelada: 't', viaje: 'viaje', dia: 'día' };

/* ── encontrar camión, obra, chofer (si hay duda se pregunta) ─────────── */
async function camionesDe(ctx) {
  return ctx.sel(`SELECT k.id, k.unidad, k.placas, k.empresa, k.propio, k.chofer_id, d.nombre AS chofer FROM nh_trucks k
    LEFT JOIN nh_drivers d ON d.id=k.chofer_id AND d.tenant_id=k.tenant_id WHERE k.tenant_id=:t AND k.active ORDER BY k.propio DESC, k.unidad`);
}
/** «el 03», «03», «GNH003», «RG-06-36-B», «camión 5». Varias coincidencias: si solo una es propia, esa; si no, se pregunta. */
function buscarCamion(lista, texto) {
  const t = String(texto == null ? '' : texto).trim();
  if (!t) return [];
  const pk = DOCS.placaKey(t);
  let m = pk.length >= 5 ? lista.filter((k) => k.placas && DOCS.placaKey(k.placas) === pk) : [];
  if (m.length) return m;
  m = lista.filter((k) => alnum(k.unidad) === alnum(t));
  if (m.length) return m;
  const n = (t.match(/(\d{1,4})\s*$/) || [])[1];
  if (n != null) {
    m = lista.filter((k) => DOCS.numeroEconomico(k.unidad) === Number(n));
    const propios = m.filter((k) => k.propio);
    if (m.length > 1 && propios.length === 1) return propios;
    if (m.length) return m;
  }
  const f = fold(t);
  return f.length >= 3 ? lista.filter((k) => fold(k.unidad).includes(f) || fold(k.empresa) === f) : [];
}
async function obrasDe(ctx) { return ctx.sel('SELECT id, nombre, clave, client_id, ingeniero FROM nh_obras WHERE tenant_id=:t AND active ORDER BY nombre'); }
function buscarObra(lista, texto) {
  const t = fold(texto);
  if (!t) return [];
  let m = lista.filter((o) => o.clave && alnum(o.clave) === alnum(t));
  if (m.length) return m;
  m = lista.filter((o) => fold(o.nombre) === t);
  if (m.length) return m;
  const pals = t.split(' ').filter((w) => w.length >= 3 && !VACIAS.has(w));
  if (!pals.length) return [];
  const puntos = lista.map((o) => ({ o, p: pals.filter((w) => fold(o.nombre).split(' ').some((x) => x.startsWith(w) || w.startsWith(x) && x.length >= 4)).length }));
  const max = Math.max(0, ...puntos.map((x) => x.p));
  return max ? puntos.filter((x) => x.p === max).map((x) => x.o) : [];
}
async function choferesDe(ctx) { return ctx.sel('SELECT id, nombre, puesto, empresa, salario_semanal, comision_pct FROM nh_drivers WHERE tenant_id=:t AND active ORDER BY nombre'); }
function buscarChofer(lista, texto) {
  const pals = fold(texto).split(' ').filter((w) => w.length >= 3);
  if (!pals.length) return [];
  const exactos = lista.filter((d) => fold(d.nombre) === fold(texto));
  if (exactos.length) return exactos;
  return lista.filter((d) => pals.every((w) => fold(d.nombre).split(' ').some((x) => x.startsWith(w))));
}
const nombres = (xs, f) => xs.slice(0, 6).map(f).join(', ') + (xs.length > 6 ? ` y ${xs.length - 6} más` : '');
const pregunta = (texto) => ({ pregunta: texto });

/* ── las órdenes ─────────────────────────────────────────────────────── */
const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' };
const OBJ = (props, req) => ({ type: 'object', properties: props, ...(req ? { required: req } : {}) });
const TOOLS = [
  { name: 'proponer_pedido', rol: 'editar', description: 'ORDEN (se confirma con un botón). Registrar un pedido del ingeniero. texto = el mensaje de WhatsApp tal cual, o lo que dijo la persona ("cuatro cortos para Santiago mañana"). obra, fecha (AAAA-MM-DD), camiones y material son opcionales si ya vienen en el texto.', input_schema: OBJ({ texto: S, obra: S, fecha: S, camiones: N, material: S }) },
  { name: 'proponer_asignacion', rol: 'editar', description: 'ORDEN. Asignar camiones (y su chofer habitual) a un pedido. pedido_id si se sabe; si no, obra y fecha del pedido. camiones = lista como los dice la persona ("03", "el 05", placas).', input_schema: OBJ({ pedido_id: N, obra: S, fecha: S, camiones: { type: 'array', items: S } }, ['camiones']) },
  { name: 'proponer_confirmar_viajes', rol: 'editar', description: 'ORDEN. Confirmar los viajes capturados (sin confirmar) de una fecha o un rango, opcionalmente de una obra o un camión.', input_schema: OBJ({ desde: S, hasta: S, obra: S, camion: S }) },
  { name: 'proponer_estimacion', rol: 'editar', description: 'ORDEN. Armar la estimación semanal de una obra con sus viajes confirmados sin estimar. fecha = cualquier día de la semana operativa (jueves a miércoles); sin fecha = la semana pasada.', input_schema: OBJ({ obra: S, fecha: S }, ['obra']) },
  { name: 'proponer_estado_estimacion', rol: 'editar', description: 'ORDEN. Marcar una estimación como enviada (al ingeniero) o aprobada (HTR la aprobó). estimacion_id si se sabe; si no, la obra.', input_schema: OBJ({ estimacion_id: N, obra: S, estado: { type: 'string', enum: ['enviada', 'aprobada'] } }, ['estado']) },
  { name: 'proponer_requisicion', rol: 'editar', description: 'ORDEN. Hacer la requisición (FOR-FYC-01) de una estimación aprobada. El importe sale de la estimación. NeoHaul no timbra: la factura se timbra en el sistema de facturación y luego se anota el folio.', input_schema: OBJ({ estimacion_id: N, obra: S }) },
  { name: 'proponer_folio', rol: 'editar', description: 'ORDEN. Anotar el folio del CFDI de una requisición (queda emitida). factura_id si se sabe; si no, la obra.', input_schema: OBJ({ factura_id: N, obra: S, folio: S, fecha: S }, ['folio']) },
  { name: 'proponer_cobro', rol: 'editar', description: 'ORDEN. Marcar como cobrada una factura emitida. factura_id, folio u obra.', input_schema: OBJ({ factura_id: N, folio: S, obra: S, fecha: S }) },
  { name: 'proponer_gasto', rol: 'editar', description: 'ORDEN. Registrar un gasto: caseta, maniobra, talacha, llanta, refacción, renta de plataforma. total = el monto que dijo la persona. caja_chica = true si se pagó en efectivo de la caja chica (entonces necesita camión u obra). viaje_id si es gasto de un viaje.', input_schema: OBJ({ concepto: S, total: N, categoria: { type: 'string', enum: ['casetas', 'maniobras', 'talachas', 'llantas', 'refacciones', 'taller', 'renta_equipo', 'diesel', 'otros'] }, camion: S, obra: S, caja_chica: B, proveedor: S, fecha: S, viaje_id: N }, ['concepto', 'total']) },
  { name: 'proponer_taller', rol: 'editar', description: 'ORDEN. Registrar un servicio de taller. cliente = NeoHaul (camión propio) o la empresa hermana a la que se le cobra.', input_schema: OBJ({ camion: S, unidad_externa: S, cliente: S, trabajos: S, refacciones: N, mano_obra: N, mecanico: S, fecha: S }, ['trabajos']) },
  { name: 'proponer_incidencia', rol: 'editar', description: 'ORDEN. Anotar en la nómina la asistencia de un día: asistio, retardo, falto, incapacidad, vacaciones o descanso.', input_schema: OBJ({ chofer: S, fecha: S, incidencia: { type: 'string', enum: ['asistio', 'retardo', 'falto', 'incapacidad', 'vacaciones', 'descanso'] } }, ['chofer', 'fecha', 'incidencia']) },
  { name: 'proponer_camion', rol: 'editar', description: 'ORDEN. Dar de alta un camión o cambiar uno (placas, chofer habitual, tipo, capacidad, o darlo de baja con activo=false). accion alta|cambio. Para cambio, camion = el que ya existe ("el 03", placas).', input_schema: OBJ({ accion: { type: 'string', enum: ['alta', 'cambio'] }, camion: S, empresa: { type: 'string', enum: ['NeoHaul', 'TTS', 'SEMAQSA', 'Externo'] }, numero: S, placas: S, tipo: S, capacidad_m3: N, chofer: S, activo: B }, ['accion']) },
  { name: 'proponer_chofer', rol: 'editar', description: 'ORDEN. Dar de alta o cambiar una persona de Choferes y nómina (teléfono, salario semanal, comisión, puesto, fecha de ingreso o de baja). accion alta|cambio. Para cambio, chofer = su nombre.', input_schema: OBJ({ accion: { type: 'string', enum: ['alta', 'cambio'] }, chofer: S, nombre: S, telefono: S, empresa: { type: 'string', enum: ['NeoHaul', 'TTS', 'SEMAQSA', 'Externo'] }, puesto: { type: 'string', enum: ['chofer', 'mecanico'] }, salario_semanal: N, comision_pct: N, fecha_ingreso: S, fecha_baja: S }, ['accion']) },
  { name: 'proponer_obra', rol: 'editar', description: 'ORDEN. Dar de alta o cambiar una obra (nombre, clave, cliente, ingeniero y su teléfono). accion alta|cambio. Para cambio, obra = la que ya existe.', input_schema: OBJ({ accion: { type: 'string', enum: ['alta', 'cambio'] }, obra: S, nombre: S, clave: S, cliente: S, ingeniero: S, ingeniero_tel: S }, ['accion']) },
  { name: 'proponer_tarifa', rol: 'admin', description: 'ORDEN (director o administrador). Dar de alta o cambiar una tarifa: nombre, material, origen, destino, unidad (tonelada, viaje o dia) y precio. Los viajes ya capturados conservan su precio. accion alta|cambio; para cambio, tarifa = la que ya existe.', input_schema: OBJ({ accion: { type: 'string', enum: ['alta', 'cambio'] }, tarifa: S, nombre: S, material: S, origen: S, destino: S, unidad: { type: 'string', enum: ['tonelada', 'viaje', 'dia'] }, precio: N, obra: S }, ['accion']) },
  { name: 'proponer_cerrar_nomina', rol: 'editar', description: 'ORDEN. Cerrar la nómina de una semana (ya no se puede cambiar). semana = cualquier día de esa semana; sin semana = esta.', input_schema: OBJ({ semana: S }) },
  { name: 'proponer_autorizar_diesel', rol: 'admin', description: 'ORDEN (director o administrador). Autorizar facturas de diésel de la gasolinera para que se puedan programar. folio o proveedor; sin nada = todas las pendientes de autorizar.', input_schema: OBJ({ folio: S, proveedor: S }) },
  { name: 'proponer_saldo_banco', rol: 'admin', description: 'ORDEN (director o administrador). Capturar el saldo en banco de la semana para la decisión del jueves.', input_schema: OBJ({ monto: N, semana: S, nota: S }, ['monto']) },
  { name: 'proponer_decision_pago', rol: 'admin', description: 'ORDEN (director o administrador). Decidir pagos del jueves: decision si (todo el saldo), parcial (con monto) o no. Cada renglón: proveedor y/o folio.', input_schema: OBJ({ semana: S, decisiones: { type: 'array', items: OBJ({ proveedor: S, folio: S, decision: { type: 'string', enum: ['si', 'parcial', 'no'] }, monto: N }, ['decision']) } }, ['decisiones']) }
];
const NOMBRES = new Set(TOOLS.map((t) => t.name));
/** Las órdenes que ve un rol: el contador ninguna; el capturista sin las del director. */
function toolsPara(rol) {
  if (!EDITAN.includes(rol)) return [];
  return TOOLS.filter((t) => t.rol === 'editar' || ADMIN.includes(rol)).map(({ rol: _r, ...t }) => t);
}

async function proponer(nombre, a, ctx) {
  a = a && typeof a === 'object' ? a : {};
  const hoy = ctx.hoy, sel = ctx.sel;
  if (!NOMBRES.has(nombre)) return { error: 'orden desconocida' };
  const tool = TOOLS.find((t) => t.name === nombre);
  if (!EDITAN.includes(ctx.rol) || (tool.rol === 'admin' && !ADMIN.includes(ctx.rol))) return { error: 'Tu rol no puede dar esta orden.' };
  switch (nombre) {
    case 'proponer_pedido': {
      const obras = await obrasDe(ctx);
      const p = DOCS.parsePedido([a.texto, a.obra].filter(Boolean).join(' '), { obras, hoy });
      let obra = p.obra_id ? obras.find((o) => o.id === p.obra_id) : null;
      if (!obra && a.obra) { const c = buscarObra(obras, a.obra); if (c.length > 1) return pregunta(`¿Para qué obra? Encontré varias: ${nombres(c, (o) => o.nombre)}.`); obra = c[0] || null; }
      if (!obra) return pregunta(p.obra_candidatas && p.obra_candidatas.length ? `¿Para qué obra es? Puede ser: ${nombres(p.obra_candidatas.map((id) => obras.find((o) => o.id === id)).filter(Boolean), (o) => o.nombre)}.` : '¿Para qué obra es el pedido?');
      const fe = fecha(a.fecha) || p.fecha || hoy;
      const cam = Math.max(1, Math.min(60, Math.round(Number(a.camiones) || p.camiones || 1)));
      const material = a.material || p.material || null;
      const tarifas = await sel('SELECT id, nombre, material, planta_id, obra_id, unidad, precio, active FROM nh_tarifas WHERE tenant_id=:t AND active');
      const el = DOCS.elegirTarifa(tarifas, { obra_id: obra.id, material });
      const ta = el.tarifa_id ? tarifas.find((x) => x.id === el.tarifa_id) : null;
      return { tipo: 'pedido', titulo: `Registrar pedido: ${cam} ${cam === 1 ? 'camión' : 'camiones'} para ${obra.nombre}`,
        lineas: [`Obra: ${obra.nombre}`, `Fecha: ${fmtF(fe)}`, `Camiones: ${cam}${p.tipo ? ' (' + p.tipo + ')' : ''}`, material ? `Material: ${material}` : null, ta ? `Tarifa: ${ta.nombre} (${pesos(ta.precio)}/${UN[ta.unidad]})` : 'Tarifa: se elige al capturar el viaje'].filter(Boolean),
        alertas: (p.dudas || []).slice(0, 4),
        pasos: [{ method: 'POST', path: '/pedidos', body: { fecha: fe, obra_id: obra.id, tarifa_id: ta ? ta.id : null, material, camiones: cam, notas: 'Registrado vía Dalia' } }],
        enlace: 'pedidos' };
    }
    case 'proponer_asignacion': {
      let ped = null;
      if (a.pedido_id) ped = (await sel('SELECT p.*, o.nombre AS obra FROM nh_pedidos p JOIN nh_obras o ON o.id=p.obra_id AND o.tenant_id=p.tenant_id WHERE p.tenant_id=:t AND p.id=:id', { id: Math.round(Number(a.pedido_id)) || 0 }))[0];
      else {
        const obras = await obrasDe(ctx);
        const c = a.obra ? buscarObra(obras, a.obra) : [];
        if (a.obra && c.length > 1) return pregunta(`¿Qué obra? Encontré varias: ${nombres(c, (o) => o.nombre)}.`);
        const fe = fecha(a.fecha);
        const ps = await sel(`SELECT p.*, o.nombre AS obra FROM nh_pedidos p JOIN nh_obras o ON o.id=p.obra_id AND o.tenant_id=p.tenant_id
          WHERE p.tenant_id=:t AND p.estado IN ('abierto','asignado') ${c.length ? 'AND p.obra_id=:o' : ''} ${fe ? 'AND p.fecha=:f' : 'AND p.fecha>=:h'} ORDER BY p.fecha, p.id LIMIT 10`, { o: c[0] && c[0].id, f: fe, h: hoy });
        if (ps.length > 1) return pregunta(`¿A qué pedido? Hay varios abiertos: ${nombres(ps, (p) => `${p.obra} del ${fmtF(p.fecha)} (pedido ${p.id})`)}.`);
        ped = ps[0];
      }
      if (!ped) return pregunta('No encontré un pedido abierto con esos datos. ¿De qué obra y qué fecha es?');
      if (!['abierto', 'asignado'].includes(ped.estado)) return pregunta(`El pedido ${ped.id} está ${ped.estado}; ya no se le asignan camiones.`);
      const lista = await camionesDe(ctx), pasos = [], lineas = [`Pedido ${ped.id}: ${ped.obra}, ${fmtF(ped.fecha)}, pidieron ${ped.camiones}`], alertas = [];
      const ocupados = await sel(`SELECT a.truck_id, p.id FROM nh_asignaciones a JOIN nh_pedidos p ON p.id=a.pedido_id AND p.tenant_id=a.tenant_id
        WHERE a.tenant_id=:t AND p.fecha=:f AND p.estado IN ('abierto','asignado') AND p.id<>:p`, { f: String(ped.fecha).slice(0, 10), p: ped.id });
      const vistos = new Set();
      for (const txt of (Array.isArray(a.camiones) ? a.camiones : []).slice(0, 20)) {
        const c = buscarCamion(lista, txt);
        if (!c.length) return pregunta(`No encontré el camión «${String(txt).slice(0, 30)}». ¿Cuál es (número o placas)?`);
        if (c.length > 1) return pregunta(`«${String(txt).slice(0, 30)}» puede ser ${nombres(c, (k) => `${k.empresa} ${k.unidad}`)}. ¿Cuál?`);
        const k = c[0];
        if (vistos.has(k.id)) continue; vistos.add(k.id);
        const oc = ocupados.find((x) => x.truck_id === k.id);
        if (oc) { alertas.push(`${k.unidad} ya está en el pedido ${oc.id} ese día; no lo incluí.`); continue; }
        pasos.push({ method: 'POST', path: `/pedidos/${ped.id}/asignar`, body: { truck_id: k.id, driver_id: k.chofer_id || null } });
        lineas.push(`${k.empresa} ${k.unidad}${k.placas ? ' · ' + k.placas : ''} con ${k.chofer || 'chofer por definir'}`);
      }
      if (!pasos.length) return pregunta(alertas.length ? alertas.join(' ') : '¿Qué camiones asigno?');
      if (pasos.length > ped.camiones) alertas.push(`Pidieron ${ped.camiones} y estás asignando ${pasos.length}.`);
      return { tipo: 'asignacion', titulo: `Asignar ${pasos.length} ${pasos.length === 1 ? 'camión' : 'camiones'} al pedido de ${ped.obra}`, lineas, alertas, pasos, enlace: 'pedidos',
        despues: 'Para avisar a cada chofer, abre Pedidos y toca «Avisar»: se abre su WhatsApp con el mensaje escrito.' };
    }
    case 'proponer_confirmar_viajes': {
      const d = fecha(a.desde) || ctx.ayer, h = fecha(a.hasta) || (fecha(a.desde) ? fecha(a.desde) : ctx.ayer);
      const w = ["v.tenant_id=:t", "v.estado='capturado'", 'v.fecha BETWEEN :d AND :h'], p = { d, h };
      if (a.obra) { const c = buscarObra(await obrasDe(ctx), a.obra); if (c.length !== 1) return pregunta(c.length ? `¿Qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra}».`); w.push('v.obra_id=:o'); p.o = c[0].id; }
      if (a.camion) { const c = buscarCamion(await camionesDe(ctx), a.camion); if (c.length !== 1) return pregunta(c.length ? `¿Qué camión? ${nombres(c, (k) => k.unidad)}.` : `No encontré el camión «${a.camion}».`); w.push('v.truck_id=:k'); p.k = c[0].id; }
      const vs = await sel(`SELECT v.id, v.fecha, v.importe, v.alertas, o.nombre AS obra, k.unidad FROM nh_viajes v JOIN nh_obras o ON o.id=v.obra_id AND o.tenant_id=v.tenant_id
        LEFT JOIN nh_trucks k ON k.id=v.truck_id AND k.tenant_id=v.tenant_id WHERE ${w.join(' AND ')} ORDER BY v.fecha, v.id LIMIT 500`, p);
      if (!vs.length) return pregunta(`No hay viajes sin confirmar del ${fmtF(d)}${h !== d ? ' al ' + fmtF(h) : ''} con esos datos.`);
      const conAlerta = vs.filter((v) => Array.isArray(v.alertas) && v.alertas.length);
      const porObra = {}; vs.forEach((v) => { porObra[v.obra] = (porObra[v.obra] || 0) + 1; });
      return { tipo: 'confirmar_viajes', titulo: `Confirmar ${vs.length} ${vs.length === 1 ? 'viaje' : 'viajes'} (${fmtF(d)}${h !== d ? ' al ' + fmtF(h) : ''})`,
        lineas: [`Importe antes de IVA: ${pesos(M.sum(vs.map((v) => v.importe)))}`, ...Object.entries(porObra).map(([o, n]) => `${o}: ${n}`)],
        alertas: conAlerta.length ? [`${conAlerta.length} de estos viajes tienen la boleta, la remisión o la captura que no cuadran. Revísalos en Viajes antes si tienes duda.`] : [],
        pasos: [{ method: 'POST', path: '/viajes/confirmar', body: { ids: vs.map((v) => v.id) } }], enlace: 'viajes' };
    }
    case 'proponer_estimacion': {
      const c = buscarObra(await obrasDe(ctx), a.obra);
      if (c.length !== 1) return pregunta(c.length ? `¿De qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra}».`);
      const o = c[0];
      const desde = fecha(a.fecha) ? await ctx.iniSem(a.fecha) : M.sumarDias(await ctx.iniSem(hoy), -7), hasta = M.sumarDias(desde, 6);
      const [x] = await sel(`SELECT COUNT(*) FILTER (WHERE estado='confirmado' AND estimacion_id IS NULL)::int AS n, COALESCE(SUM(importe) FILTER (WHERE estado='confirmado' AND estimacion_id IS NULL),0) AS s,
        COUNT(*) FILTER (WHERE estado='capturado')::int AS sin FROM nh_viajes WHERE tenant_id=:t AND obra_id=:o AND fecha BETWEEN :d AND :h`, { o: o.id, d: desde, h: hasta });
      if (!x.n) return pregunta(`${o.nombre} no tiene viajes confirmados sin estimar del ${fmtF(desde)} al ${fmtF(hasta)}${x.sin ? `; hay ${x.sin} sin confirmar` : ''}.`);
      return { tipo: 'estimacion', titulo: `Armar la estimación de ${o.nombre}, semana S${M.numeroSemana(desde)}`,
        lineas: [`Periodo: ${fmtF(desde)} al ${fmtF(hasta)}`, `Viajes confirmados: ${x.n}`, `Subtotal antes de IVA: ${pesos(x.s)}`],
        alertas: x.sin ? [`Hay ${x.sin} viajes de esa semana sin confirmar; no entran en la estimación.`] : [],
        pasos: [{ method: 'POST', path: '/estimaciones', body: { obra_id: o.id, desde, hasta } }], enlace: 'estimaciones' };
    }
    case 'proponer_estado_estimacion': {
      const de = a.estado === 'enviada' ? 'borrador' : a.estado === 'aprobada' ? 'enviada' : null;
      if (!de) return { error: 'estado debe ser enviada o aprobada' };
      const e = await unaEstimacion(ctx, a, [de]);
      if (e.pregunta) return e;
      return { tipo: 'estado_estimacion', titulo: `Marcar ${a.estado} la estimación de ${e.obra} (${fmtF(e.desde)} al ${fmtF(e.hasta)})`,
        lineas: [`Estimación ${e.id}: ${e.viajes} viajes, ${pesos(e.subtotal)} antes de IVA`, `Pasa de ${e.estado} a ${a.estado}`],
        alertas: a.estado === 'enviada' && e.ingeniero_tel ? [] : [], pasos: [{ method: 'PATCH', path: `/estimaciones/${e.id}`, body: { estado: a.estado } }], enlace: 'estimaciones',
        despues: a.estado === 'enviada' ? 'Para mandarla al ingeniero por WhatsApp, abre Estimaciones.' : null };
    }
    case 'proponer_requisicion': {
      const e = await unaEstimacion(ctx, a, ['aprobada'], true);
      if (e.pregunta) return e;
      const t = M.facturaTotals(Number(e.subtotal), true);
      return { tipo: 'requisicion', titulo: `Hacer la requisición de ${e.obra} (${fmtF(e.desde)} al ${fmtF(e.hasta)})`,
        lineas: [`Subtotal: ${pesos(t.subtotal)}`, `IVA 16%: ${pesos(t.iva)}`, `Retención 4%: ${pesos(t.retencion)}`, `Total: ${pesos(t.total)}`],
        alertas: [], pasos: [{ method: 'POST', path: `/estimaciones/${e.id}/requisicion`, body: {} }], enlace: 'facturas',
        despues: 'Queda en Facturas como requisición. Cuando el sistema de facturación dé el folio del CFDI, dímelo o anótalo con «Anotar folio».' };
    }
    case 'proponer_folio': {
      const folio = String(a.folio || '').trim().slice(0, 60);
      if (!folio) return pregunta('¿Cuál es el folio del CFDI?');
      const f = await unaFactura(ctx, a, 'requisicion');
      if (f.pregunta) return f;
      const fe = fecha(a.fecha) || hoy;
      return { tipo: 'folio', titulo: `Anotar el folio ${folio} a la requisición de ${f.obra || f.concepto}`,
        lineas: [`Total: ${pesos(f.total)}`, `Fecha de emisión: ${fmtF(fe)}`, 'La estimación queda facturada'], alertas: [],
        pasos: [{ method: 'PATCH', path: `/facturas/${f.id}`, body: { estado: 'emitida', folio, fecha_emision: fe } }], enlace: 'facturas' };
    }
    case 'proponer_cobro': {
      const f = await unaFactura(ctx, a, 'emitida');
      if (f.pregunta) return f;
      const fe = fecha(a.fecha) || hoy;
      return { tipo: 'cobro', titulo: `Marcar cobrada la factura ${f.folio || f.id}${f.obra ? ' de ' + f.obra : ''}`,
        lineas: [`Total: ${pesos(f.total)}`, `Fecha de cobro: ${fmtF(fe)}`], alertas: [],
        pasos: [{ method: 'PATCH', path: `/facturas/${f.id}`, body: { estado: 'cobrada', fecha_cobro: fe } }], enlace: 'facturas' };
    }
    case 'proponer_gasto': {
      const total = Math.round(Number(a.total) * 100) / 100;
      if (!(total > 0 && total <= 1e7)) return pregunta('¿De cuánto fue el gasto?');
      const body = { fecha: fecha(a.fecha) || hoy, proveedor: String(a.proveedor || (a.caja_chica ? 'Caja chica' : '')).trim().slice(0, 200), concepto: String(a.concepto || '').trim().slice(0, 300),
        categoria: a.categoria || 'otros', total };
      if (!body.proveedor) return pregunta('¿A qué proveedor se le pagó? Si fue en efectivo de la caja chica, dime y lo anoto así.');
      const lineas = [`Concepto: ${body.concepto}`, `Total: ${pesos(total)}`, `Categoría: ${body.categoria}`, `Fecha: ${fmtF(body.fecha)}`];
      if (a.camion) { const c = buscarCamion(await camionesDe(ctx), a.camion); if (c.length !== 1) return pregunta(c.length ? `¿Qué camión? ${nombres(c, (k) => k.unidad)}.` : `No encontré el camión «${a.camion}».`); body.truck_id = c[0].id; lineas.push(`Camión: ${c[0].unidad}`); }
      if (a.obra) { const c = buscarObra(await obrasDe(ctx), a.obra); if (c.length !== 1) return pregunta(c.length ? `¿Qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra}».`); body.obra_id = c[0].id; lineas.push(`Obra: ${c[0].nombre}`); }
      if (a.viaje_id) { const v = (await sel('SELECT id, fecha, obra_id FROM nh_viajes WHERE tenant_id=:t AND id=:id', { id: Math.round(Number(a.viaje_id)) || 0 }))[0]; if (!v) return pregunta('No encontré ese viaje.'); body.viaje_id = v.id; lineas.push(`Del viaje ${v.id} (${fmtF(v.fecha)})`); }
      if (a.caja_chica) {
        if (!body.truck_id && !body.obra_id && !body.viaje_id) return pregunta('Un gasto de caja chica va a un camión o a una obra. ¿A cuál?');
        body.pago = 'caja_chica'; lineas.push('Pagado con caja chica (no entra al PPS)');
      } else lineas.push('Queda por pagar al proveedor');
      return { tipo: 'gasto', titulo: `Registrar gasto: ${body.concepto || body.categoria} por ${pesos(total)}`, lineas, alertas: [], pasos: [{ method: 'POST', path: '/gastos', body }], enlace: a.caja_chica ? 'caja' : 'gastos' };
    }
    case 'proponer_taller': {
      const body = { fecha: fecha(a.fecha) || hoy, cliente: String(a.cliente || 'NeoHaul').trim().slice(0, 160), trabajos: String(a.trabajos || '').trim().slice(0, 1000),
        refacciones: Math.max(0, Number(a.refacciones) || 0), mano_obra: Math.max(0, Number(a.mano_obra) || 0), mecanico: a.mecanico ? String(a.mecanico).slice(0, 160) : null };
      if (!body.trabajos) return pregunta('¿Qué trabajos se hicieron?');
      const lineas = [`Trabajos: ${body.trabajos}`, `Cliente: ${body.cliente}`, `Refacciones: ${pesos(body.refacciones)}`, `Mano de obra: ${pesos(body.mano_obra)}`, `Total: ${pesos(M.sum([body.refacciones, body.mano_obra]))}`];
      if (a.camion) { const c = buscarCamion(await camionesDe(ctx), a.camion); if (c.length !== 1) return pregunta(c.length ? `¿Qué camión? ${nombres(c, (k) => k.unidad)}.` : `No encontré el camión «${a.camion}». Si es de otra empresa, dime la unidad y la empresa.`); body.truck_id = c[0].id; lineas.unshift(`Camión: ${c[0].unidad}`); }
      else if (a.unidad_externa) { body.unidad_externa = String(a.unidad_externa).slice(0, 80); lineas.unshift(`Unidad: ${body.unidad_externa}`); }
      return { tipo: 'taller', titulo: `Registrar servicio de taller${body.truck_id ? '' : ''}`, lineas,
        alertas: body.cliente.toLowerCase() !== 'neohaul' ? [`Queda por cobrar a ${body.cliente}.`] : [], pasos: [{ method: 'POST', path: '/taller', body }], enlace: 'taller' };
    }
    case 'proponer_incidencia': {
      const fe = fecha(a.fecha); if (!fe) return pregunta('¿De qué día es la incidencia?');
      const c = buscarChofer(await choferesDe(ctx), a.chofer);
      if (c.length !== 1) return pregunta(c.length ? `¿Quién? ${nombres(c, (d) => d.nombre)}.` : `No encontré a «${a.chofer}» en Choferes y nómina.`);
      const d = c[0], semana = await ctx.iniSem(fe), dia = ctx.diaClave(fe);
      const prev = (await sel('SELECT * FROM nh_nomina WHERE tenant_id=:t AND driver_id=:d AND semana=:s', { d: d.id, s: semana }))[0];
      if (prev && prev.cerrada) return pregunta(`La nómina de esa semana ya está cerrada para ${d.nombre}.`);
      const dias = Object.assign({}, prev ? prev.dias || {} : {}, { [dia]: a.incidencia });
      const body = { semana, driver_id: d.id, dias, salario: prev ? prev.salario : d.salario_semanal, bonos: prev ? Number(prev.bonos) || 0 : 0,
        bonos_nota: prev ? prev.bonos_nota : null, comision_pct: prev ? Number(prev.comision_pct) : (d.comision_pct != null ? Number(d.comision_pct) : null) };
      return { tipo: 'incidencia', titulo: `Nómina: ${d.nombre}, ${fmtF(fe)} = ${a.incidencia}`,
        lineas: [`Semana S${M.numeroSemana(semana)} (${fmtF(semana)} al ${fmtF(M.sumarDias(semana, 6))})`, 'Los bonos, descuentos y el total los recalcula la nómina con sus reglas'],
        alertas: prev ? [] : ['Esta persona aún no tiene la nómina de esa semana guardada; se guarda con su salario y comisión normales.'],
        pasos: [{ method: 'PUT', path: '/nomina', body }], enlace: 'nomina' };
    }
    case 'proponer_camion': {
      const body = {}, lineas = [];
      let prev = null;
      if (a.accion === 'cambio') {
        const c = buscarCamion(await sel('SELECT k.id, k.unidad, k.placas, k.empresa, k.propio, k.chofer_id FROM nh_trucks k WHERE k.tenant_id=:t ORDER BY k.propio DESC, k.unidad'), a.camion);
        if (c.length !== 1) return pregunta(c.length ? `¿Qué camión? ${nombres(c, (k) => k.unidad)}.` : `No encontré el camión «${a.camion || ''}».`);
        prev = c[0];
      } else {
        if (!a.numero && !a.placas) return pregunta('¿Qué número económico y qué placas tiene el camión?');
        body.empresa = a.empresa || 'NeoHaul'; body.unidad = String(a.numero || a.placas).slice(0, 60); lineas.push(`Empresa: ${body.empresa}`);
      }
      if (a.placas) { body.placas = String(a.placas).slice(0, 30); lineas.push(`Placas: ${body.placas}`); }
      if (a.numero && prev) { body.unidad = String(a.numero).slice(0, 60); lineas.push(`Número: ${body.unidad}`); }
      if (!prev && a.numero) lineas.push(`Número: ${a.numero}`);
      if (a.tipo) { body.tipo = String(a.tipo).slice(0, 60); lineas.push(`Tipo: ${body.tipo}`); }
      if (a.capacidad_m3 != null) { body.capacidad_m3 = Number(a.capacidad_m3); lineas.push(`Capacidad: ${body.capacidad_m3} m³`); }
      if (a.chofer) { const d = buscarChofer(await choferesDe(ctx), a.chofer); if (d.length !== 1) return pregunta(d.length ? `¿Qué chofer? ${nombres(d, (x) => x.nombre)}.` : `No encontré al chofer «${a.chofer}».`); body.chofer_id = d[0].id; lineas.push(`Chofer habitual: ${d[0].nombre}`); }
      if (a.activo === false && prev) { body.active = false; lineas.push('Se da de baja (deja de salir en las listas; su historia se conserva)'); }
      if (prev && !Object.keys(body).length) return pregunta(`¿Qué le cambio a ${prev.unidad}?`);
      return { tipo: 'camion', titulo: prev ? `Cambiar el camión ${prev.unidad}` : `Dar de alta el camión ${body.unidad}`, lineas, alertas: [],
        pasos: [prev ? { method: 'PATCH', path: `/trucks/${prev.id}`, body } : { method: 'POST', path: '/trucks', body }], enlace: 'catalogos' };
    }
    case 'proponer_chofer': {
      const body = {}, lineas = [];
      let prev = null;
      if (a.accion === 'cambio') {
        const c = buscarChofer(await sel('SELECT id, nombre FROM nh_drivers WHERE tenant_id=:t ORDER BY nombre'), a.chofer);
        if (c.length !== 1) return pregunta(c.length ? `¿Quién? ${nombres(c, (d) => d.nombre)}.` : `No encontré a «${a.chofer || ''}».`);
        prev = c[0];
      } else {
        if (!a.nombre) return pregunta('¿Cómo se llama la persona?');
        body.empresa = a.empresa || 'NeoHaul'; body.puesto = a.puesto || 'chofer';
      }
      if (a.nombre) body.nombre = String(a.nombre).slice(0, 160);
      if (a.telefono) body.telefono = String(a.telefono).slice(0, 30);
      if (a.empresa && prev) body.empresa = a.empresa;
      if (a.puesto && prev) body.puesto = a.puesto;
      if (a.salario_semanal != null) body.salario_semanal = Number(a.salario_semanal);
      if (a.comision_pct != null) body.comision_pct = Number(a.comision_pct);
      if (fecha(a.fecha_ingreso)) body.fecha_ingreso = fecha(a.fecha_ingreso);
      if (fecha(a.fecha_baja)) body.fecha_baja = fecha(a.fecha_baja);
      const L = { nombre: 'Nombre', telefono: 'Teléfono', empresa: 'Empresa', puesto: 'Puesto', salario_semanal: 'Salario semanal', comision_pct: 'Comisión', fecha_ingreso: 'Ingreso', fecha_baja: 'Baja' };
      for (const [k, v] of Object.entries(body)) lineas.push(`${L[k]}: ${k === 'salario_semanal' ? pesos(v) : k === 'comision_pct' ? v + '%' : String(k).startsWith('fecha') ? fmtF(v) : v}`);
      if (prev && !Object.keys(body).length) return pregunta(`¿Qué le cambio a ${prev.nombre}?`);
      return { tipo: 'chofer', titulo: prev ? `Cambiar a ${prev.nombre}` : `Dar de alta a ${body.nombre}`, lineas,
        alertas: body.telefono ? ['Un teléfono de 10 dígitos se toma como de México (+52); de otro país, escríbelo con su lada.'] : [],
        pasos: [prev ? { method: 'PATCH', path: `/drivers/${prev.id}`, body } : { method: 'POST', path: '/drivers', body }], enlace: 'personal' };
    }
    case 'proponer_obra': {
      const body = {}, lineas = [];
      let prev = null;
      if (a.accion === 'cambio') {
        const c = buscarObra(await obrasDe(ctx), a.obra);
        if (c.length !== 1) return pregunta(c.length ? `¿Qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra || ''}».`);
        prev = c[0];
      } else if (!a.nombre) return pregunta('¿Cómo se llama la obra?');
      if (a.cliente || !prev) {
        const cls = await sel('SELECT id, nombre FROM nh_clients WHERE tenant_id=:t AND active ORDER BY nombre');
        const f0 = fold(a.cliente || 'HTR');
        const c = cls.filter((x) => fold(x.nombre).includes(f0));
        if (c.length !== 1) return pregunta(c.length ? `¿De qué cliente? ${nombres(c, (x) => x.nombre)}.` : `No encontré el cliente «${a.cliente || 'HTR'}»; dalo de alta en Catálogos.`);
        body.client_id = c[0].id; lineas.push(`Cliente: ${c[0].nombre}`);
      }
      for (const [k, l] of [['nombre', 'Nombre'], ['clave', 'Clave'], ['ingeniero', 'Ingeniero'], ['ingeniero_tel', 'Teléfono del ingeniero']]) if (a[k]) { body[k] = String(a[k]).slice(0, 200); lineas.push(`${l}: ${body[k]}`); }
      if (prev && !Object.keys(body).length) return pregunta(`¿Qué le cambio a ${prev.nombre}?`);
      return { tipo: 'obra', titulo: prev ? `Cambiar la obra ${prev.nombre}` : `Dar de alta la obra ${body.nombre}`, lineas, alertas: [],
        pasos: [prev ? { method: 'PATCH', path: `/obras/${prev.id}`, body } : { method: 'POST', path: '/obras', body }], enlace: 'catalogos' };
    }
    case 'proponer_tarifa': {
      const body = {}, lineas = [];
      let prev = null;
      const tarifas = await sel('SELECT id, nombre, unidad, precio FROM nh_tarifas WHERE tenant_id=:t AND active ORDER BY nombre');
      if (a.accion === 'cambio') {
        const f0 = fold(a.tarifa); const c = f0 ? tarifas.filter((x) => fold(x.nombre).includes(f0)) : [];
        if (c.length !== 1) return pregunta(c.length ? `¿Qué tarifa? ${nombres(c, (x) => x.nombre)}.` : `No encontré la tarifa «${a.tarifa || ''}».`);
        prev = c[0];
      } else if (!a.nombre || !a.unidad || !(Number(a.precio) > 0)) return pregunta('Para la tarifa necesito el nombre, la unidad (tonelada, viaje o día) y el precio.');
      for (const k of ['nombre', 'material', 'origen', 'destino', 'unidad']) if (a[k]) body[k] = String(a[k]).slice(0, 200);
      if (a.precio != null) { if (!(Number(a.precio) > 0 && Number(a.precio) < 1e7)) return pregunta('¿Cuál es el precio?'); body.precio = Math.round(Number(a.precio) * 100) / 100; }
      if (a.obra) { const c = buscarObra(await obrasDe(ctx), a.obra); if (c.length !== 1) return pregunta(c.length ? `¿Qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra}».`); body.obra_id = c[0].id; lineas.push(`Solo para la obra: ${c[0].nombre}`); }
      if (body.nombre) lineas.unshift(`Nombre: ${body.nombre}`);
      if (body.precio != null) lineas.push(`Precio: ${pesos(body.precio)} por ${UN[body.unidad || (prev && prev.unidad)] || body.unidad}${prev ? ' (antes ' + pesos(prev.precio) + ')' : ''}`);
      for (const k of ['material', 'origen', 'destino']) if (body[k]) lineas.push(`${k[0].toUpperCase() + k.slice(1)}: ${body[k]}`);
      if (prev && !Object.keys(body).length) return pregunta(`¿Qué le cambio a ${prev.nombre}?`);
      return { tipo: 'tarifa', titulo: prev ? `Cambiar la tarifa ${prev.nombre}` : `Dar de alta la tarifa ${body.nombre}`, lineas,
        alertas: prev && body.precio != null ? ['Los viajes ya capturados conservan su precio; el nuevo aplica a los que se capturen después. El cambio queda en la bitácora con el precio anterior y el nuevo.'] : [],
        pasos: [prev ? { method: 'PATCH', path: `/tarifas/${prev.id}`, body } : { method: 'POST', path: '/tarifas', body }], enlace: 'catalogos' };
    }
    case 'proponer_cerrar_nomina': {
      const semana = await ctx.iniSem(fecha(a.semana) || hoy);
      const [x] = await sel('SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE NOT cerrada)::int AS abiertas, COALESCE(SUM(total),0) AS s FROM nh_nomina WHERE tenant_id=:t AND semana=:s', { s: semana });
      if (!x.n) return pregunta(`La nómina de la S${M.numeroSemana(semana)} aún no tiene renglones guardados. Captúrala en Nómina antes de cerrarla.`);
      if (!x.abiertas) return pregunta(`La nómina de la S${M.numeroSemana(semana)} ya está cerrada.`);
      return { tipo: 'cerrar_nomina', titulo: `Cerrar la nómina de la S${M.numeroSemana(semana)}`, lineas: [`Semana del ${fmtF(semana)} al ${fmtF(M.sumarDias(semana, 6))}`, `${x.abiertas} renglones por cerrar de ${x.n}`, `Total de la semana: ${pesos(x.s)}`],
        alertas: ['Después de cerrarla ya no se puede cambiar.'], pasos: [{ method: 'POST', path: '/nomina/cerrar', body: { semana } }], enlace: 'nomina' };
    }
    case 'proponer_autorizar_diesel': {
      const w = ["tenant_id=:t", "categoria='diesel'", "origen='cfdi'", 'autorizado_at IS NULL', "estado<>'pagado'"], p = {};
      if (a.folio) { w.push('folio ILIKE :fo'); p.fo = '%' + String(a.folio).slice(0, 40).replace(/[\\%_]/g, '') + '%'; }
      if (a.proveedor) { w.push('proveedor ILIKE :pr'); p.pr = '%' + String(a.proveedor).slice(0, 60).replace(/[\\%_]/g, '') + '%'; }
      const gs = await sel(`SELECT id, proveedor, folio, fecha, total FROM nh_gastos WHERE ${w.join(' AND ')} ORDER BY fecha LIMIT 30`, p);
      if (!gs.length) return pregunta('No hay facturas de diésel pendientes de autorizar con esos datos.');
      return { tipo: 'autorizar_diesel', titulo: `Autorizar ${gs.length} ${gs.length === 1 ? 'factura' : 'facturas'} de diésel`,
        lineas: gs.map((g) => `${g.proveedor} ${g.folio || ''} del ${fmtF(g.fecha)}: ${pesos(g.total)}`), alertas: [],
        pasos: gs.map((g) => ({ method: 'POST', path: `/gastos/${g.id}/autorizar`, body: {} })), enlace: 'pps' };
    }
    case 'proponer_saldo_banco': {
      const monto = Math.round(Number(a.monto) * 100) / 100;
      if (!Number.isFinite(monto) || Math.abs(monto) > 1e9) return pregunta('¿Cuánto hay en banco?');
      const semana = await ctx.iniSem(fecha(a.semana) || hoy);
      return { tipo: 'saldo_banco', titulo: `Saldo en banco de la S${M.numeroSemana(semana)}: ${pesos(monto)}`, lineas: [`Semana del ${fmtF(semana)} al ${fmtF(M.sumarDias(semana, 6))}`, a.nota ? `Nota: ${String(a.nota).slice(0, 200)}` : null].filter(Boolean),
        alertas: [], pasos: [{ method: 'PUT', path: '/pps/disponible', body: { semana, disponible: monto, nota: a.nota ? String(a.nota).slice(0, 300) : null } }], enlace: 'pps' };
    }
    case 'proponer_decision_pago': {
      const semana = await ctx.iniSem(fecha(a.semana) || hoy);
      const pend = await sel(`SELECT id, proveedor, folio, saldo, categoria, origen, autorizado_at FROM nh_gastos WHERE tenant_id=:t AND estado<>'pagado' AND saldo>0 AND pago<>'caja_chica' ORDER BY fecha`);
      const pasos = [], lineas = [], alertas = [];
      for (const d of (Array.isArray(a.decisiones) ? a.decisiones : []).slice(0, 30)) {
        const pr = fold(d.proveedor), fo = alnum(d.folio);
        const c = pend.filter((g) => (!pr || fold(g.proveedor).includes(pr)) && (!fo || alnum(g.folio) === fo));
        if (!pr && !fo) continue;
        if (!c.length) return pregunta(`No encontré una factura pendiente de «${d.proveedor || d.folio}».`);
        if (c.length > 1 && !fo) {
          if (d.decision === 'parcial') return pregunta(`${d.proveedor} tiene ${c.length} facturas pendientes; para un pago parcial dime el folio.`);
        }
        for (const g of c.slice(0, 20)) {
          if (g.categoria === 'diesel' && g.origen === 'cfdi' && !g.autorizado_at && d.decision !== 'no') { alertas.push(`${g.proveedor} ${g.folio || ''} es diésel sin autorizar; autorízala primero.`); continue; }
          const body = { semana, gasto_id: g.id, decision: d.decision };
          if (d.decision === 'parcial') {
            const monto = Math.round(Number(d.monto) * 100) / 100;
            if (!(monto > 0) || M.toCents(monto) > M.toCents(g.saldo)) return pregunta(`¿Cuánto le pago a ${g.proveedor}? El saldo de esa factura es ${pesos(g.saldo)}.`);
            body.monto = monto;
          }
          pasos.push({ method: 'POST', path: '/pps/decision', body });
          lineas.push(`${g.proveedor} ${g.folio || ''}: ${d.decision === 'si' ? 'pagar ' + pesos(g.saldo) : d.decision === 'parcial' ? 'abonar ' + pesos(body.monto) + ' de ' + pesos(g.saldo) : 'no se paga esta semana'}`);
        }
      }
      if (!pasos.length) return pregunta(alertas.length ? alertas.join(' ') : '¿A qué proveedores y cuánto?');
      return { tipo: 'decision_pago', titulo: `Decisión de pagos de la S${M.numeroSemana(semana)} (${pasos.length})`, lineas, alertas, pasos, enlace: 'pps' };
    }
  }
  return { error: 'orden desconocida' };
}

async function unaEstimacion(ctx, a, estados, sinRequisicion) {
  const p = { es: estados };
  let w = 'e.tenant_id=:t AND e.estado IN (:es)';
  if (a.estimacion_id) { w += ' AND e.id=:id'; p.id = Math.round(Number(a.estimacion_id)) || 0; }
  else if (a.obra) {
    const c = buscarObra(await obrasDe(ctx), a.obra);
    if (c.length !== 1) return pregunta(c.length ? `¿De qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra}».`);
    w += ' AND e.obra_id=:o'; p.o = c[0].id;
  } else return pregunta('¿De qué obra es la estimación?');
  if (sinRequisicion) w += " AND NOT EXISTS (SELECT 1 FROM nh_facturas f WHERE f.estimacion_id=e.id AND f.tenant_id=e.tenant_id AND f.estado<>'cancelada')";
  const es = await ctx.sel(`SELECT e.*, o.nombre AS obra, o.ingeniero_tel FROM nh_estimaciones e JOIN nh_obras o ON o.id=e.obra_id AND o.tenant_id=e.tenant_id WHERE ${w} ORDER BY e.desde DESC LIMIT 6`, p);
  if (!es.length) return pregunta(`No encontré una estimación ${estados.join(' o ')}${sinRequisicion ? ' sin requisición' : ''} con esos datos.`);
  if (es.length > 1) return pregunta(`Hay varias: ${nombres(es, (e) => `${e.obra} del ${fmtF(e.desde)} (estimación ${e.id})`)}. ¿Cuál?`);
  return es[0];
}
async function unaFactura(ctx, a, estado) {
  const p = { es: estado };
  let w = 'f.tenant_id=:t AND f.estado=:es';
  if (a.factura_id) { w += ' AND f.id=:id'; p.id = Math.round(Number(a.factura_id)) || 0; }
  else if (a.folio && estado === 'emitida') { w += ' AND f.folio=:fo'; p.fo = String(a.folio).slice(0, 60); }
  else if (a.obra) {
    const c = buscarObra(await obrasDe(ctx), a.obra);
    if (c.length !== 1) return pregunta(c.length ? `¿De qué obra? ${nombres(c, (o) => o.nombre)}.` : `No encontré la obra «${a.obra}».`);
    w += ' AND f.obra_id=:o'; p.o = c[0].id;
  }
  const fs = await ctx.sel(`SELECT f.*, o.nombre AS obra FROM nh_facturas f LEFT JOIN nh_obras o ON o.id=f.obra_id AND o.tenant_id=f.tenant_id WHERE ${w} ORDER BY f.fecha_requisicion DESC LIMIT 6`, p);
  if (!fs.length) return pregunta(`No encontré una factura en estado ${estado} con esos datos.`);
  if (fs.length > 1) return pregunta(`Hay varias: ${nombres(fs, (f) => `${f.obra || f.concepto} por ${pesos(f.total)} (requisición ${f.id})`)}. ¿Cuál?`);
  return fs[0];
}

/**
 * Viaje propuesto a partir de lo que leyó la foto (boleta y/o remisión). PURA: no lee la base.
 * cat: { trucks, obras, drivers, tarifas }, sug: sugerencias ya calculadas. Lo que falta va en opciones
 * (la persona escoge entre ellas; el servidor valida que la elección sea una de las guardadas).
 */
function viajeDesdeLectura({ boleta, remision, sug, sugRem, cat, hoy, files }) {
  const b = boleta || {}, r = remision || {}, s = sug || {}, sr = sugRem || {};
  const fechaV = b.fecha || r.fecha || hoy;
  const truck_id = s.truck_id || sr.truck_id || null, obra_id = s.obra_id || sr.obra_id || null;
  const truck = truck_id ? (cat.trucks || []).find((k) => k.id === truck_id) : null;
  const driver_id = s.driver_id || (truck && truck.chofer_id) || null;
  const tarifas = (cat.tarifas || []).filter((t) => t.active !== false);
  let tarifa = s.tarifa_id ? tarifas.find((t) => t.id === s.tarifa_id) : null;
  if (!tarifa && obra_id) { const el = DOCS.elegirTarifa(tarifas, { obra_id, material: r.material || null }); if (el.tarifa_id) tarifa = tarifas.find((t) => t.id === el.tarifa_id); }
  const cantidades = { tonelada: b.toneladas != null ? b.toneladas : (r.toneladas != null ? r.toneladas : null), viaje: 1, dia: 1 };
  const body = { fecha: fechaV, obra_id, tarifa_id: tarifa ? tarifa.id : null, truck_id, driver_id, ticket_no: b.ticket_no || null, vale_no: b.vale_no || null,
    ticket_file_id: files.boleta || null, remision_file_id: files.remision || null, remision_no: r.folio || null, ocr: boleta || undefined, remision_ocr: remision || undefined, notas: 'Registrado vía Dalia desde la foto' };
  const opciones = {}, faltan = [];
  if (!obra_id) { opciones.obra_id = (cat.obras || []).filter((o) => o.active !== false).slice(0, 60).map((o) => ({ id: o.id, label: o.nombre })); faltan.push('obra'); }
  if (!tarifa) { opciones.tarifa_id = tarifas.slice(0, 60).map((t) => ({ id: t.id, label: `${t.nombre} · ${pesos(t.precio)}/${UN[t.unidad] || t.unidad}`, unidad: t.unidad })); faltan.push('tarifa'); }
  if (!truck_id) { opciones.truck_id = (cat.trucks || []).filter((k) => k.active !== false).slice(0, 60).map((k) => ({ id: k.id, label: `${k.empresa} ${k.unidad}${k.placas ? ' · ' + k.placas : ''}` })); }
  const obra = obra_id ? (cat.obras || []).find((o) => o.id === obra_id) : null;
  const cant = tarifa ? cantidades[tarifa.unidad] : null;
  body.cantidad = cant;
  const lineas = [
    `Fecha: ${fmtF(fechaV)}`, obra ? `Obra: ${obra.nombre}` : null, truck ? `Camión: ${truck.empresa} ${truck.unidad}${truck.placas ? ' · ' + truck.placas : ''}` : 'Camión: no lo reconocí',
    b.ticket_no ? `Boleta / folio báscula: ${b.ticket_no}` : null, b.vale_no ? `Vale: ${b.vale_no}` : null, r.folio ? `Remisión: ${r.folio}` : null,
    b.toneladas != null ? `Neto: ${b.toneladas} t${b.origen_toneladas === 'kg_a_t' ? ' (convertido de kg)' : ''}` : null,
    r.m3 != null ? `Volumen: ${r.m3} m³` : null, r.material ? `Material: ${r.material}` : null,
    tarifa ? `Tarifa: ${tarifa.nombre} (${pesos(tarifa.precio)}/${UN[tarifa.unidad] || tarifa.unidad})` : null,
    tarifa && cant != null ? `Importe antes de IVA: ${pesos(M.importe(cant, Number(tarifa.precio)))}` : null
  ].filter(Boolean);
  const AV = { otro_transportista: `La boleta es de otro transportista (${b.transportista || 'no NeoHaul'}): no es un camión de NeoHaul.`, tara_manual: 'La tara de la báscula es MANUAL.',
    neto_no_cuadra: 'Bruto menos tara no da el neto.', fecha_escrita_distinta: 'La fecha escrita a mano no es la impresa; se usa la impresa.', placas_distintas: 'Las placas escritas a mano no son las impresas.', peso_fuera_de_rango: 'El peso leído no es creíble; revísalo.' };
  const alertas = (b.avisos || []).map((x) => AV[x] || x);
  if (b.firmado === 'no') alertas.push('La boleta no está firmada de recibido.');
  if (truck && r.placas && truck.placas && DOCS.placaKey(r.placas) !== DOCS.placaKey(truck.placas)) alertas.push(DOCS.ALERTA_TXT.remision_placas_distintas);
  if (b.fecha && r.fecha && b.fecha !== r.fecha) alertas.push(DOCS.ALERTA_TXT.fecha_distinta);
  if (b.toneladas != null && r.toneladas != null && Math.abs(b.toneladas - r.toneladas) > 0.3) alertas.push(DOCS.ALERTA_TXT.toneladas_distintas);
  if (!truck_id && (b.placas || r.placas)) alertas.push(`Las placas ${b.placas || r.placas} no son de ningún camión registrado.`);
  if (tarifa && cant == null) alertas.push('No leí el peso y la tarifa es por tonelada: captúralo en Viajes.');
  return { tipo: 'viaje', titulo: `Registrar viaje del ${fmtF(fechaV)}${obra ? ' a ' + obra.nombre : ''}`, lineas, alertas,
    pasos: [{ method: 'POST', path: '/viajes', body }], opciones: Object.keys(opciones).length ? opciones : null, cantidades, faltan, enlace: 'viajes' };
}

module.exports = { TOOLS, toolsPara, proponer, pasoPermitido, PASOS_PERMITIDOS, viajeDesdeLectura, buscarCamion, buscarObra, buscarChofer, NOMBRES };
