'use strict';
/**
 * El Marcador y el candado de cobranza — rutas (28-dic-2026). Se montan en el mismo router /api/v1 de
 * index.js, detrás del inicio de sesión, del candado de solo lectura y con el tenant de la sesión.
 *
 * REGLAS QUE NO SE NEGOCIAN (la SIT las ataca):
 *  - Ventas, utilidad, cobranza, por cobrar y compras salen de SICAR (respaldo diario): aquí nadie las captura.
 *  - Gastos y pagos salen del banco CLASIFICADO; lo único que se captura a mano es el gasto en efectivo.
 *  - El tenant sale de la sesión; un id de otra empresa responde 404.
 *  - Un recibo nunca se borra: se cancela con motivo y solo el director. Su folio es consecutivo.
 *  - Un estado de cuenta lo genera Forzza desde los documentos; se guarda lo emitido y un código para verificarlo.
 *  - El candado solo avisa. Nunca corrige SICAR ni el banco.
 */
const crypto = require('crypto');
const M = require('./marcador');

module.exports = function montar(api, d) {
  const { sel, one, exec, db, E, hoyMx, date, intId, str, strOrNull, moneyIn, audit, canAdmin, adminOnly, own, config, cargarEstado, SECRET } = d;
  const TABLAS_CUENTA = "c.active AND (c.incluir OR c.bolsa IS NOT NULL)";
  const sum3 = (rows, fn) => rows.reduce((a, r) => a + fn(r), 0);
  // La regla lleva el signo: lo aprendido de un pago no clasifica un depósito de la misma contraparte (ni al revés).
  const claveSig = (m) => { const k = M.claveRegla(m); return k ? (Number(m.monto) < 0 ? '-' : '+') + k : null; };

  /* ── reglas aprendidas de clasificación ─────────────────────────── */
  async function aplicarReglas(tenant) {
    const reglas = await sel('SELECT clave, clase FROM fz_reglas WHERE tenant_id=:t', { t: tenant });
    if (!reglas.length) return 0;
    const mapa = new Map(reglas.map((r) => [r.clave, r.clase]));
    const pend = await sel("SELECT id, contraparte, concepto, monto FROM fz_movimientos WHERE tenant_id=:t AND categoria='sin_categoria' LIMIT 5000", { t: tenant });
    const porClase = new Map();
    for (const m of pend) {
      const k = claveSig(m), cl = k && mapa.get(k);
      if (cl && M.CLASES[cl]) (porClase.get(cl) || porClase.set(cl, []).get(cl)).push(m.id);
    }
    let n = 0;
    for (const [cl, ids] of porClase) {
      const [r] = await exec("UPDATE fz_movimientos SET categoria=:c, concepto_gasto=:k WHERE tenant_id=:t AND categoria='sin_categoria' AND id IN (:ids) RETURNING id",
        { c: M.CLASES[cl][1], k: cl, t: tenant, ids });
      n += r.length;
    }
    return n;
  }

  /* ── datos comunes ──────────────────────────────────────────────── */
  async function cfgMarcador(tenant) {
    const c = await config(tenant);
    const m = (c && c.marcador) || {};
    return { cfg: c, m, dias_complicada: Number.isFinite(Number(m.dias_complicada)) && Number(m.dias_complicada) > 0 ? Number(m.dias_complicada) : 45 };
  }
  async function porCobrar(tenant) {
    return (await sel(`SELECT x.id, x.cliente_id, x.folio, x.fecha::text AS fecha, x.vencimiento::text AS vencimiento, x.compromiso_fecha::text AS compromiso_fecha, x.tipo_doc, x.total, k.nombre AS cliente,
        COALESCE((SELECT SUM(a.monto) FROM fz_cxc_abonos a WHERE a.cxc_id=x.id AND a.tenant_id=x.tenant_id),0) AS abonado
      FROM fz_cxc x JOIN fz_clientes k ON k.id=x.cliente_id AND k.tenant_id=x.tenant_id WHERE x.tenant_id=:t AND x.estado='abierta'`, { t: tenant }))
      .map((x) => ({ ...x, pendiente: E.pendiente(x.total, [{ monto: x.abonado }]) }));
  }
  async function porPagar(tenant) {
    return (await sel(`SELECT x.id, x.proveedor_id, x.folio, x.fecha::text AS fecha, x.vencimiento::text AS vencimiento, x.fecha_programada::text AS fecha_programada, x.estado, x.total,
        p.nombre AS proveedor, p.clase_pago, p.limite_credito,
        COALESCE((SELECT SUM(a.monto) FROM fz_cxp_pagos a WHERE a.cxp_id=x.id AND a.tenant_id=x.tenant_id),0) AS pagado
      FROM fz_cxp x JOIN fz_proveedores p ON p.id=x.proveedor_id AND p.tenant_id=x.tenant_id WHERE x.tenant_id=:t AND x.estado IN ('abierta','programada','aprobada')`, { t: tenant }))
      .map((x) => ({ ...x, pendiente: E.pendiente(x.total, [{ monto: x.pagado }]) }));
  }
  /** Forma habitual de cada cliente con saldo (capturada o aprendida de SICAR). */
  async function formasClientes(tenant, clientes, hoy) {
    const desde = E.addDays(hoy, -365);
    const ab = await sel(`SELECT LOWER(parte) AS p, doc, SUM(total) AS s, COUNT(*)::int AS n FROM fz_sicar_docs WHERE tenant_id=:t AND tipo='abono_cliente' AND fecha >= :d GROUP BY 1,2`, { t: tenant, d: desde });
    const porNom = new Map();
    for (const a of ab) (porNom.get(a.p) || porNom.set(a.p, []).get(a.p)).push({ doc: a.doc, total: E.toC(a.s), n: a.n });
    const fac = await sel(`SELECT cliente_id, AVG(CASE WHEN tipo_doc='factura' THEN 1.0 ELSE 0 END) AS p FROM fz_cxc WHERE tenant_id=:t AND fecha >= :d GROUP BY 1`, { t: tenant, d: desde });
    const pf = new Map(fac.map((x) => [x.cliente_id, Number(x.p)]));
    const out = new Map();
    for (const k of clientes) out.set(k.id, M.formaHabitual(k, porNom.get(String(k.nombre).toLowerCase()), pf.has(k.id) ? pf.get(k.id) : null));
    return out;
  }
  async function ultimaFechaSicar(tenant) {
    const r = await one("SELECT resumen->>'fecha_respaldo' AS f FROM fz_sicar_imports WHERE tenant_id=:t AND tipo='respaldo' AND resumen->>'estado'='listo' ORDER BY id DESC LIMIT 1", { t: tenant });
    if (r && r.f) return String(r.f).slice(0, 10);
    const x = await one('SELECT MAX(fecha)::text AS f FROM fz_sicar_docs WHERE tenant_id=:t', { t: tenant });
    return x && x.f;
  }

  /* ── El Marcador ────────────────────────────────────────────────── */
  async function marcadorDe(tenant, query) {
    const hoy = date(query.fecha) || hoyMx();
    const dias = [7, 14, 30].includes(Number(query.dias)) ? Number(query.dias) : 7;
    const hasta = E.addDays(hoy, dias - 1);
    const P = M.periodos(hoy);
    await aplicarReglas(tenant);
    const { cfg, m, dias_complicada } = await cfgMarcador(tenant);
    const rp = { t: tenant, hd: P.hoy.desde, sd: P.semana.desde, md: P.mes.desde, lo: P.semana.desde < P.mes.desde ? P.semana.desde : P.mes.desde, h: hoy };
    const tres = (expr, where) => `SUM(CASE WHEN fecha=:hd AND ${where} THEN ${expr} ELSE 0 END) AS hoy,
      SUM(CASE WHEN fecha BETWEEN :sd AND :h AND ${where} THEN ${expr} ELSE 0 END) AS semana,
      SUM(CASE WHEN fecha BETWEEN :md AND :h AND ${where} THEN ${expr} ELSE 0 END) AS mes`;
    const toC3 = (r) => ({ hoy: E.toC(r.hoy || 0), semana: E.toC(r.semana || 0), mes: E.toC(r.mes || 0) });
    const SIG = "CASE WHEN doc IN ('DEV','NC') THEN -total ELSE total END";
    const [ven] = await sel(`SELECT ${tres(SIG, "tipo='venta' AND (est='V' OR doc='DEV')")} FROM fz_sicar_docs WHERE tenant_id=:t AND fecha BETWEEN :lo AND :h`, rp);
    const [uti] = await sel(`SELECT ${tres("CASE WHEN doc='NC' THEN -utilidad ELSE utilidad END", "tipo='utilidad'")} FROM fz_sicar_docs WHERE tenant_id=:t AND fecha BETWEEN :lo AND :h`, rp);
    const [adq] = await sel(`SELECT ${tres(SIG, "tipo='compra' AND doc<>'GAS' AND (est='V' OR doc='DEV')")}, ${tres('total', "tipo='compra' AND doc='GAS' AND est='V'").replace(/AS (hoy|semana|mes)/g, 'AS gas_$1')} FROM fz_sicar_docs WHERE tenant_id=:t AND fecha BETWEEN :lo AND :h`, rp);
    const cob = await sel(`SELECT doc, ${tres('total', "tipo='abono_cliente'")} FROM fz_sicar_docs WHERE tenant_id=:t AND tipo='abono_cliente' AND fecha BETWEEN :lo AND :h GROUP BY doc`, rp);
    const cobranza = { hoy: 0, semana: 0, mes: 0, por_forma: { efectivo: 0, transferencia: 0, tarjeta: 0, otro: 0 } };
    for (const r of cob) {
      const c = toC3(r); cobranza.hoy += c.hoy; cobranza.semana += c.semana; cobranza.mes += c.mes;
      cobranza.por_forma[M.formaAbono(r.doc) || 'otro'] += c.mes;
    }
    // Gastos y pagos: movimientos del banco (y caja) del mes.
    const movs = await sel(`SELECT m.id, m.fecha::text AS fecha, m.monto, m.categoria, m.concepto_gasto FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
      WHERE m.tenant_id=:t AND m.fecha BETWEEN :lo AND :h AND ${TABLAS_CUENTA}`, rp);
    const gastos = { hoy: {}, semana: {}, mes: {} }, pagosHechos = { hoy: 0, semana: 0, mes: 0 };
    let sinClas = { n: 0, monto: 0 };
    for (const x of movs) {
      const c = E.toC(x.monto); if (c >= 0) continue;
      const per = (x.fecha >= P.mes.desde ? ['mes'] : []).concat(x.fecha >= P.semana.desde ? ['semana'] : []).concat(x.fecha === hoy ? ['hoy'] : []);
      if (x.categoria === 'sin_categoria') { sinClas.n++; sinClas.monto += -c; continue; }
      if (x.categoria === 'proveedor') { for (const p of per) pagosHechos[p] += -c; continue; }
      const t = M.tipoGasto(x); if (!t) continue;
      for (const p of per) gastos[p][t] = (gastos[p][t] || 0) - c;
    }
    const totalG = (o) => Object.values(o).reduce((a, v) => a + v, 0);
    const [sc] = await sel(`SELECT COUNT(*)::int AS n, COALESCE(SUM(-m.monto),0) AS s FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
      WHERE m.tenant_id=:t AND m.categoria='sin_categoria' AND m.monto < 0 AND ${TABLAS_CUENTA}`, rp);
    // Por cobrar y por pagar.
    const cxc = await porCobrar(tenant), cxp = await porPagar(tenant);
    const clientes = await sel('SELECT id, nombre, telefono, forma_pago, complicada FROM fz_clientes WHERE tenant_id=:t', { t: tenant });
    const ult = new Map((await sel(`SELECT x.cliente_id AS id, MAX(a.fecha)::text AS f FROM fz_cxc_abonos a JOIN fz_cxc x ON x.id=a.cxc_id AND x.tenant_id=a.tenant_id WHERE a.tenant_id=:t GROUP BY 1`, { t: tenant })).map((r) => [r.id, r.f]));
    const compl = M.complicados(clientes, cxc, ult, hoy, dias_complicada);
    // Bolsas: saldo de cada cuenta con bolsa, cobros esperados y pagos agendados de los próximos días.
    const st = await cargarEstado(tenant, hoy);
    const saldos = { fiscal: 0, no_fiscal: 0, efectivo: 0 }, cuentasSinBolsa = [];
    const cuentasSinSaldo = [];
    for (const c of st.cuentas) {
      if (M.BOLSAS[c.bolsa] && c.tipo === 'efectivo' && !c.fecha_saldo && !Number(c.saldo_inicial)) { cuentasSinSaldo.push(c.nombre); continue; } // caja sin efectivo capturado: su saldo no es real
      if (M.BOLSAS[c.bolsa]) saldos[c.bolsa] += c.saldo; else if (c.incluir) cuentasSinBolsa.push(c.nombre);
    }
    const formas = await formasClientes(tenant, clientes.filter((k) => cxc.some((x) => x.cliente_id === k.id)), hoy);
    const cobros = [], clientesSinForma = new Set();
    for (const x of cxc) {
      if (!(x.pendiente > 0)) continue;
      const f = x.compromiso_fecha && x.compromiso_fecha >= hoy ? x.compromiso_fecha : x.vencimiento;
      if (!f || f < hoy || f > hasta) continue; // vencido sin promesa no se cuenta como dinero que llega
      const fh = formas.get(x.cliente_id) || { forma: null };
      const bolsa = M.bolsaDeForma(fh.forma, m.bolsa_tarjeta);
      if (!bolsa) clientesSinForma.add(x.cliente);
      cobros.push({ bolsa, monto: x.pendiente, cliente: x.cliente, fecha: f });
    }
    const saldoProv = new Map();
    for (const x of cxp) saldoProv.set(x.proveedor_id, (saldoProv.get(x.proveedor_id) || 0) + x.pendiente);
    const pagos = [], provSinClase = new Set();
    for (const x of cxp) {
      if (!(x.pendiente > 0)) continue;
      const f = x.fecha_programada || x.vencimiento;
      if (!f || f > hasta) continue;
      const bolsa = x.clase_pago === 'fiscal' ? 'fiscal' : x.clase_pago === 'efectivo' ? 'efectivo' : null;
      if (!bolsa) provSinClase.add(x.proveedor);
      const lim = x.limite_credito != null ? E.toC(x.limite_credito) : null;
      pagos.push({ tipo: 'proveedor', id: x.id, bolsa, monto: x.pendiente, quien: x.proveedor, folio: x.folio, fecha: f, vencido: f < hoy, sobre_limite: lim != null && saldoProv.get(x.proveedor_id) > lim });
    }
    const fijosB = await sel('SELECT id, bolsa FROM fz_fijos WHERE tenant_id=:t', { t: tenant });
    const bf = new Map(fijosB.map((f) => [f.id, f.bolsa]));
    for (const f of st.fijos) for (const o of E.ocurrencias(f, hoy, hasta)) pagos.push({ tipo: 'fijo', id: f.id, bolsa: M.BOLSAS[bf.get(f.id)] ? bf.get(f.id) : null, monto: E.toC(f.monto), quien: f.concepto, fecha: o, vencido: false, sobre_limite: false });
    const bolsas = M.recomendar({ saldos, cobros, pagos, faltantes: { cuentas_sin_bolsa: cuentasSinBolsa, cuentas_sin_saldo: cuentasSinSaldo, proveedores_sin_clase: [...provSinClase], clientes_sin_forma: [...clientesSinForma].slice(0, 30) } });
    // Proveedores pasados de su límite de crédito.
    const provs = await sel('SELECT id, nombre, limite_credito, clase_pago FROM fz_proveedores WHERE tenant_id=:t AND active', { t: tenant });
    const sobreLimite = provs.filter((p) => p.limite_credito != null && (saldoProv.get(p.id) || 0) > E.toC(p.limite_credito))
      .map((p) => ({ proveedor: p.nombre, saldo: saldoProv.get(p.id), limite: E.toC(p.limite_credito), exceso: saldoProv.get(p.id) - E.toC(p.limite_credito) })).sort((a, b) => b.exceso - a.exceso);
    const sem = M.semaforo(gastos.mes, m.limites);
    const fechaSicar = await ultimaFechaSicar(tenant);
    const bancoHasta = await one(`SELECT MAX(m.fecha)::text AS f FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=:t AND m.origen='importado' AND c.incluir`, { t: tenant });
    const [ev] = await sel('SELECT COUNT(*)::int AS n FROM fz_candado_eventos WHERE tenant_id=:t AND visto_at IS NULL', { t: tenant });
    const [rec] = await sel("SELECT COUNT(*)::int AS n, COALESCE(SUM(monto),0) AS s FROM fz_recibos WHERE tenant_id=:t AND fecha=:h AND cancelado_at IS NULL", rp);
    const meta = m.meta_ventas_mes != null ? E.toC(m.meta_ventas_mes) : null;
    const ventas = toC3(ven), utilidad = toC3(uti);
    const ag = M.antiguedad(cxc, hoy);
    const alertas = [];
    if (fechaSicar && fechaSicar < E.addDays(hoy, -1)) alertas.push({ nivel: 'medio', texto: `Los datos de SICAR llegan hasta el ${fechaSicar}. Sube el respaldo de hoy para ver ventas y cobranza al día.`, enlace: 'cargar' });
    if (bancoHasta && bancoHasta.f && bancoHasta.f < E.addDays(hoy, -3)) alertas.push({ nivel: 'medio', texto: `Los estados de cuenta llegan hasta el ${bancoHasta.f}. Súbelos para ver gastos y pagos al día.`, enlace: 'cargar' });
    if (sc.n) alertas.push({ nivel: 'medio', texto: `${sc.n} cargos del banco sin clasificar (${(E.toC(sc.s) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}). Mientras no se clasifiquen no cuentan como gasto ni como pago.`, enlace: 'clasificar' });
    for (const p of sobreLimite.slice(0, 5)) alertas.push({ nivel: 'alto', texto: `${p.proveedor} está ${(p.exceso / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} arriba de su límite de crédito.`, enlace: 'cxp' });
    for (const [t, s] of Object.entries(sem)) if (s.estado === 'rojo') alertas.push({ nivel: 'alto', texto: `${M.TIPOS_GASTO[t]} del mes en rojo: ${(s.monto / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}.`, enlace: 'marcador' });
    if (ev.n) alertas.push({ nivel: 'alto', texto: `${ev.n} cambios en SICAR por revisar en el candado de cobranza (notas o abonos modificados).`, enlace: 'candado' });
    if (meta == null) alertas.push({ nivel: 'info', texto: 'Falta la meta mensual de ventas. Captúrala en Ajustes del marcador.', enlace: 'ajustes_marcador' });
    return {
      hoy, hasta, dias, periodos: P, fecha_sicar: fechaSicar, banco_hasta: bancoHasta && bancoHasta.f,
      ventas, utilidad, meta_mes: meta, avance_meta: meta ? Math.round((ventas.mes / meta) * 1000) / 10 : null,
      cobranza, por_cobrar: { total: ag.total, vencido: ag.vencido, n: ag.n, rangos: ag.rangos }, complicados: { total: sum3(compl, (c) => c.vencido), n: compl.length, lista: compl.slice(0, 15), dias: dias_complicada },
      gastos: { hoy: { tipos: gastos.hoy, total: totalG(gastos.hoy) }, semana: { tipos: gastos.semana, total: totalG(gastos.semana) }, mes: { tipos: gastos.mes, total: totalG(gastos.mes) } },
      semaforo: sem, sin_clasificar: { n: sc.n, monto: E.toC(sc.s) }, gas_sicar: { hoy: E.toC(adq.gas_hoy || 0), semana: E.toC(adq.gas_semana || 0), mes: E.toC(adq.gas_mes || 0) },
      pagos: { hechos: pagosHechos, por_hacer: { lista: M.ordenPagos(pagos).slice(0, 40), total: sum3(pagos, (p) => p.monto), vencido: sum3(pagos.filter((p) => p.vencido), (p) => p.monto) }, por_pagar_total: sum3(cxp, (x) => x.pendiente) },
      adquisiciones: toC3(adq), bolsas, sobre_limite: sobreLimite, candado: { sin_ver: ev.n }, recibos_hoy: { n: rec.n, monto: E.toC(rec.s) },
      alertas, tipos_gasto: M.TIPOS_GASTO, reserva: cfg.reserva_minima != null ? E.toC(cfg.reserva_minima) : null
    };
  }
  api.get('/marcador', async (req, res) => res.json(await marcadorDe(req.tenant, req.query)));

  /* ── ajustes del marcador (solo director) ───────────────────────── */
  api.get('/marcador/config', async (req, res) => { const { m, dias_complicada } = await cfgMarcador(req.tenant); res.json({ ...m, dias_complicada }); });
  api.put('/marcador/config', adminOnly, async (req, res) => {
    const b = req.body || {}, out = {};
    const money = (v) => (v === '' || v == null ? null : moneyIn(v));
    if (b.meta_ventas_mes !== undefined) { out.meta_ventas_mes = money(b.meta_ventas_mes); if (b.meta_ventas_mes !== '' && b.meta_ventas_mes != null && out.meta_ventas_mes == null) return res.status(400).json({ error: 'monto_invalido' }); }
    out.limites = {}; // los límites se mandan completos (el formulario los trae todos)
    for (const t of Object.keys(M.TIPOS_GASTO)) {
      const am = money(b['lim_' + t + '_amarillo']), ro = money(b['lim_' + t + '_rojo']);
      if (am != null && ro != null && am > ro) return res.status(400).json({ error: 'amarillo_mayor_que_rojo' });
      if (am != null || ro != null) out.limites[t] = { amarillo: am, rojo: ro };
    }
    if (b.dias_complicada !== undefined && b.dias_complicada !== '') { const n = Math.round(Number(b.dias_complicada)); if (!(n >= 1 && n <= 365)) return res.status(400).json({ error: 'dias_invalidos' }); out.dias_complicada = n; }
    if (b.bolsa_tarjeta !== undefined) out.bolsa_tarjeta = M.BOLSAS[b.bolsa_tarjeta] ? b.bolsa_tarjeta : null;
    if (b.comision_tarjeta_pct !== undefined && b.comision_tarjeta_pct !== '') { const n = Number(b.comision_tarjeta_pct); if (!(n >= 0 && n <= 20)) return res.status(400).json({ error: 'porcentaje_invalido' }); out.comision_tarjeta_pct = n; }
    await exec("INSERT INTO fz_config (tenant_id, marcador) VALUES (:t, CAST(:m AS jsonb)) ON CONFLICT (tenant_id) DO UPDATE SET marcador=COALESCE(fz_config.marcador,'{}'::jsonb) || CAST(:m AS jsonb), updated_at=NOW()", { t: req.tenant, m: JSON.stringify(out) });
    audit(req, 'marcador_config', JSON.stringify(out));
    res.json(out);
  });

  /* ── bandeja: clasificar los movimientos del banco ─────────────── */
  api.get('/clasificar', async (req, res) => {
    const aplicadas = await aplicarReglas(req.tenant);
    const tipo = req.query.tipo === 'entradas' ? 'AND m.monto > 0' : req.query.tipo === 'todos' ? '' : 'AND m.monto < 0';
    const rows = await sel(`SELECT m.id, m.fecha::text AS fecha, m.concepto, m.referencia, m.contraparte, m.monto, m.categoria, c.nombre AS cuenta FROM fz_movimientos m
      JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=:t AND m.categoria='sin_categoria' ${tipo} ORDER BY m.fecha DESC, m.id DESC LIMIT 400`, { t: req.tenant });
    // Agrupa por la misma contraparte para clasificar varios de un golpe.
    const grupos = new Map();
    for (const r of rows) { const k = claveSig(r) || 'id:' + r.id; const g = grupos.get(k) || grupos.set(k, { clave: k, ejemplo: r.contraparte || r.concepto, ids: [], monto: 0 }).get(k); g.ids.push(r.id); g.monto += E.toC(r.monto); }
    const reglas = await sel('SELECT id, clave, clase, ejemplo, created_at FROM fz_reglas WHERE tenant_id=:t ORDER BY id DESC', { t: req.tenant });
    res.json({ movimientos: rows, grupos: [...grupos.values()].sort((a, b) => b.ids.length - a.ids.length), reglas, clases: Object.entries(M.CLASES).map(([k, v]) => ({ clave: k, etiqueta: v[0], tipo: v[2] })), aplicadas_ahora: aplicadas });
  });
  api.post('/clasificar', async (req, res) => {
    const b = req.body || {};
    const clase = String(b.clase || '');
    if (!M.CLASES[clase]) return res.status(400).json({ error: 'clase_invalida' });
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(intId).filter(Boolean).slice(0, 500);
    if (!ids.length) return res.status(400).json({ error: 'faltan_movimientos' });
    const [r] = await exec('UPDATE fz_movimientos SET categoria=:c, concepto_gasto=:k, clasificado_por=:u WHERE tenant_id=:t AND id IN (:ids) RETURNING id, contraparte, concepto, monto',
      { c: M.CLASES[clase][1], k: clase, u: req.user.id, t: req.tenant, ids });
    if (!r.length) return res.status(404).json({ error: 'not_found' });
    let regla = null, extra = 0;
    if (b.recordar) {
      const claves = [...new Set(r.map(claveSig).filter(Boolean))];
      for (const k of claves) {
        await exec(`INSERT INTO fz_reglas (tenant_id, clave, clase, ejemplo, created_by) VALUES (:t,:k,:c,:e,:u) ON CONFLICT (tenant_id, clave) DO UPDATE SET clase=EXCLUDED.clase, ejemplo=EXCLUDED.ejemplo`,
          { t: req.tenant, k, c: clase, e: str((r.find((x) => claveSig(x) === k) || {}).contraparte || (r.find((x) => claveSig(x) === k) || {}).concepto, 120), u: req.user.id });
      }
      regla = claves.length;
      extra = await aplicarReglas(req.tenant);
    }
    audit(req, 'clasificar', `${r.length} -> ${clase}${regla ? ' (regla)' : ''}`);
    res.json({ ok: true, clasificados: r.length, reglas: regla, aplicados_por_regla: extra });
  });
  api.delete('/reglas/:id', adminOnly, async (req, res) => {
    const id = intId(req.params.id);
    const [r] = await exec('DELETE FROM fz_reglas WHERE id=:id AND tenant_id=:t RETURNING id', { id: id || 0, t: req.tenant });
    if (!r.length) return res.status(404).json({ error: 'not_found' });
    audit(req, 'regla_borrada', id);
    res.json({ ok: true });
  });

  /* ── gasto en efectivo (lo único de gastos que se captura a mano) ── */
  async function caja(tenant, crear) {
    let c = await one("SELECT * FROM fz_cuentas WHERE tenant_id=:t AND active AND tipo='efectivo' ORDER BY id LIMIT 1", { t: tenant });
    if (!c && crear) {
      // incluir=FALSE: hasta que se capture el efectivo que hay hoy, la caja no mueve el "efectivo en bancos" del tablero.
      const [r] = await exec(`INSERT INTO fz_cuentas (tenant_id,nombre,tipo,uso,incluir,bolsa,notas) VALUES (:t,'Caja (efectivo)','efectivo','operacion',FALSE,'efectivo',
        'Creada sola al capturar el primer gasto en efectivo. Captura el efectivo que hay hoy para que el saldo sea real.') RETURNING *`, { t: tenant });
      c = r[0];
    }
    return c;
  }
  const CLASES_EFECTIVO = Object.keys(M.CLASES).filter((k) => !['cliente', 'traspaso', 'aportacion', 'prestamo'].includes(k));
  api.get('/efectivo', async (req, res) => {
    const c = await caja(req.tenant, false);
    const f = date(req.query.fecha) || hoyMx();
    const rows = c ? await sel("SELECT id, fecha::text AS fecha, concepto, contraparte, monto, concepto_gasto, categoria FROM fz_movimientos WHERE tenant_id=:t AND cuenta_id=:c AND fecha BETWEEN :d AND :h ORDER BY fecha DESC, id DESC",
      { t: req.tenant, c: c.id, d: E.addDays(f, -30), h: f }) : [];
    res.json({ caja: c ? { id: c.id, nombre: c.nombre, saldo_capturado: c.fecha_saldo != null } : null, movimientos: rows, clases: CLASES_EFECTIVO.map((k) => ({ clave: k, etiqueta: M.CLASES[k][0] })) });
  });
  api.post('/efectivo', async (req, res) => {
    const b = req.body || {};
    if (!CLASES_EFECTIVO.includes(b.clase)) return res.status(400).json({ error: 'clase_invalida' });
    const monto = moneyIn(b.monto), fecha = date(b.fecha) || hoyMx();
    if (!monto) return res.status(400).json({ error: 'monto_invalido' });
    if (fecha > hoyMx()) return res.status(400).json({ error: 'fecha_futura' });
    if (fecha < E.addDays(hoyMx(), -60) && !canAdmin(req)) return res.status(400).json({ error: 'fecha_muy_vieja' });
    const concepto = str(b.concepto, 300) || M.CLASES[b.clase][0];
    const c = await caja(req.tenant, true);
    const [r] = await exec(`INSERT INTO fz_movimientos (tenant_id,cuenta_id,fecha,concepto,contraparte,monto,categoria,concepto_gasto,origen,created_by,clasificado_por)
      VALUES (:t,:c,:f,:co,:cp,:m,:cat,:k,'manual',:u,:u) RETURNING id, fecha::text AS fecha, concepto, monto`, { t: req.tenant, c: c.id, f: fecha, co: concepto, cp: strOrNull(b.contraparte, 200),
      m: -monto, cat: M.CLASES[b.clase][1], k: b.clase, u: req.user.id });
    audit(req, 'gasto_efectivo', `${r[0].id} ${monto} ${b.clase}`);
    res.status(201).json(r[0]);
  });

  /* ── recibos de pago y corte de caja ────────────────────────────── */
  api.post('/recibos', async (req, res) => {
    const b = req.body || {};
    const cli = await own('fz_clientes', intId(b.cliente_id) || 0, req.tenant);
    if (!cli) return res.status(404).json({ error: 'cliente_not_found' });
    const monto = moneyIn(b.monto), fecha = date(b.fecha) || hoyMx();
    if (!monto) return res.status(400).json({ error: 'monto_invalido' });
    if (fecha > hoyMx()) return res.status(400).json({ error: 'fecha_futura' });
    if (fecha < E.addDays(hoyMx(), -3) && !canAdmin(req)) return res.status(400).json({ error: 'fecha_muy_vieja' });
    const forma = ['efectivo', 'tarjeta', 'transferencia', 'cheque'].includes(b.forma) ? b.forma : 'efectivo';
    const r = await db.transaction(async (t) => {
      await exec("SELECT pg_advisory_xact_lock(hashtext('fz_recibo_' || :t))", { t: req.tenant }, t);
      const [n] = await sel('SELECT COALESCE(MAX(folio),0)+1 AS f FROM fz_recibos WHERE tenant_id=:t', { t: req.tenant }, t);
      const [x] = await exec(`INSERT INTO fz_recibos (tenant_id,folio,cliente_id,fecha,monto,forma,nota,recibio_user_id) VALUES (:t,:f,:c,:d,:m,:fo,:n,:u) RETURNING *, fecha::text AS fecha`,
        { t: req.tenant, f: n.f, c: cli.id, d: fecha, m: monto, fo: forma, n: strOrNull(b.nota, 300), u: req.user.id }, t);
      return x[0];
    });
    audit(req, 'recibo', `${r.folio} ${cli.nombre} ${monto} ${forma}`);
    res.status(201).json({ ...r, cliente: cli.nombre, recibio: req.user.name || req.user.email });
  });
  api.get('/recibos', async (req, res) => {
    const hoy = hoyMx(), desde = date(req.query.desde) || E.addDays(hoy, -30), hasta = date(req.query.hasta) || hoy;
    res.json(await sel(`SELECT r.*, r.fecha::text AS fecha, k.nombre AS cliente, u.name AS recibio, u.email AS recibio_email FROM fz_recibos r JOIN fz_clientes k ON k.id=r.cliente_id AND k.tenant_id=r.tenant_id
      LEFT JOIN fz_users u ON u.id=r.recibio_user_id AND u.tenant_id=r.tenant_id WHERE r.tenant_id=:t AND r.fecha BETWEEN :d AND :h ORDER BY r.folio DESC LIMIT 500`, { t: req.tenant, d: desde, h: hasta }));
  });
  api.get('/recibos/:id', async (req, res) => {
    const id = intId(req.params.id);
    const r = id && (await one(`SELECT r.*, r.fecha::text AS fecha, k.nombre AS cliente, u.name AS recibio, u.email AS recibio_email FROM fz_recibos r JOIN fz_clientes k ON k.id=r.cliente_id AND k.tenant_id=r.tenant_id
      LEFT JOIN fz_users u ON u.id=r.recibio_user_id AND u.tenant_id=r.tenant_id WHERE r.id=:id AND r.tenant_id=:t`, { id, t: req.tenant }));
    if (!r) return res.status(404).json({ error: 'not_found' });
    res.json(r);
  });
  api.post('/recibos/:id/cancelar', adminOnly, async (req, res) => {
    const id = intId(req.params.id), motivo = str((req.body || {}).motivo, 300);
    if (!motivo) return res.status(400).json({ error: 'falta_motivo' });
    const [r] = await exec('UPDATE fz_recibos SET cancelado_at=NOW(), cancelado_por=:u, motivo_cancelacion=:m WHERE id=:id AND tenant_id=:t AND cancelado_at IS NULL RETURNING folio',
      { u: req.user.id, m: motivo, id: id || 0, t: req.tenant });
    if (!r.length) return res.status(404).json({ error: 'not_found' });
    audit(req, 'recibo_cancelado', `${r[0].folio}: ${motivo}`);
    res.json({ ok: true });
  });
  /** Corte de caja: recibos vs abonos en efectivo de SICAR, y abonos por transferencia vs depósitos del banco. */
  async function corteDe(tenant, q) {
    const hoy = hoyMx(), hasta = date(q.hasta) || hoy, desde = date(q.desde) || E.addDays(hasta, -6);
    const fechaSicar = await ultimaFechaSicar(tenant);
    const [ini] = await sel('SELECT MIN(fecha)::text AS f FROM fz_recibos WHERE tenant_id=:t AND cancelado_at IS NULL', { t: tenant });
    const recibos = (await sel(`SELECT r.id, r.folio, r.fecha::text AS fecha, r.monto, r.forma, k.nombre AS cliente FROM fz_recibos r JOIN fz_clientes k ON k.id=r.cliente_id AND k.tenant_id=r.tenant_id
      WHERE r.tenant_id=:t AND r.cancelado_at IS NULL AND r.forma='efectivo' AND r.fecha BETWEEN :d AND :h`, { t: tenant, d: desde, h: hasta })).map((r) => ({ ...r, monto: E.toC(r.monto) }));
    const abonos = (await sel(`SELECT folio, fecha::text AS fecha, parte, doc, total FROM fz_sicar_docs WHERE tenant_id=:t AND tipo='abono_cliente' AND fecha BETWEEN :d AND :h2`,
      { t: tenant, d: desde, h2: E.addDays(hasta, 2) })).map((a) => ({ ...a, total: E.toC(a.total) }));
    const ef = abonos.filter((a) => M.formaAbono(a.doc) === 'efectivo');
    const caja = ini.f ? M.cruceCaja(recibos, ef.filter((a) => a.fecha >= ini.f)) : null;
    if (caja) caja.sicar_sin_recibo = caja.sicar_sin_recibo.filter((a) => a.fecha <= hasta);
    // Transferencias: solo hasta donde el banco está cargado.
    const bh = await one(`SELECT MAX(m.fecha)::text AS f FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=:t AND m.origen='importado'`, { t: tenant });
    const tope = bh && bh.f ? (bh.f < hasta ? bh.f : hasta) : null;
    let transf = null;
    if (tope) {
      const deps = (await sel(`SELECT m.id, m.fecha::text AS fecha, m.monto, m.concepto, c.nombre AS cuenta FROM fz_movimientos m JOIN fz_cuentas c ON c.id=m.cuenta_id AND c.tenant_id=m.tenant_id
        WHERE m.tenant_id=:t AND c.active AND m.monto > 0 AND m.fecha BETWEEN :d AND :h AND m.categoria NOT IN ('traspaso','prestamo','aportacion_socios','factoraje')`, { t: tenant, d: E.addDays(desde, -3), h: E.addDays(tope, 3) }))
        .map((x) => ({ ...x, monto: E.toC(x.monto) }));
      transf = M.cruceTransferencias(abonos.filter((a) => M.formaAbono(a.doc) === 'transferencia' && a.fecha <= tope), deps);
    }
    const tarjeta = abonos.filter((a) => M.formaAbono(a.doc) === 'tarjeta' && a.fecha <= hasta);
    return { desde, hasta, fecha_sicar: fechaSicar, banco_hasta: bh && bh.f, recibos_desde: ini.f, caja, transferencias: transf, tarjeta: { n: tarjeta.length, total: tarjeta.reduce((a, x) => a + x.total, 0) } };
  }
  api.get('/corte', async (req, res) => res.json(await corteDe(req.tenant, req.query)));

  /* ── estado de cuenta del cliente (lo genera Forzza; se guarda lo emitido) ── */
  async function estadoDe(tenant, clienteId) {
    const cli = await own('fz_clientes', clienteId, tenant);
    if (!cli) return null;
    const hoy = hoyMx();
    const notas = (await porCobrar(tenant)).filter((x) => x.cliente_id === cli.id && x.pendiente > 0)
      .map((x) => ({ folio: x.folio, fecha: x.fecha, vencimiento: x.vencimiento, total: E.toC(x.total), abonado: E.toC(x.abonado), pendiente: x.pendiente, dias_vencida: Math.max(0, E.diffDays(x.vencimiento, hoy)) }))
      .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
    const abonos = (await sel(`SELECT a.fecha::text AS fecha, a.monto, x.folio FROM fz_cxc_abonos a JOIN fz_cxc x ON x.id=a.cxc_id AND x.tenant_id=a.tenant_id
      WHERE a.tenant_id=:t AND x.cliente_id=:c ORDER BY a.fecha DESC, a.id DESC LIMIT 10`, { t: tenant, c: cli.id })).map((a) => ({ ...a, monto: E.toC(a.monto) }));
    const saldo = notas.reduce((a, n) => a + n.pendiente, 0), vencido = notas.filter((n) => n.dias_vencida > 0).reduce((a, n) => a + n.pendiente, 0);
    return { cliente: { id: cli.id, nombre: cli.nombre, telefono: cli.telefono }, fecha: hoy, fecha_sicar: await ultimaFechaSicar(tenant), saldo, vencido, notas, abonos };
  }
  const codigoDe = (tenant, folio, saldo) => crypto.createHmac('sha256', SECRET).update(`ec|${tenant}|${folio}|${saldo}`).digest('hex').slice(0, 10).toUpperCase();
  api.get('/clientes/:id/estado', async (req, res) => {
    const e = await estadoDe(req.tenant, intId(req.params.id) || 0);
    if (!e) return res.status(404).json({ error: 'not_found' });
    const emitidos = await sel('SELECT folio, fecha::text AS fecha, saldo, created_at FROM fz_estados_emitidos WHERE tenant_id=:t AND cliente_id=:c ORDER BY id DESC LIMIT 10', { t: req.tenant, c: e.cliente.id });
    res.json({ ...e, emitidos });
  });
  api.post('/clientes/:id/estado', async (req, res) => {
    const e = await estadoDe(req.tenant, intId(req.params.id) || 0);
    if (!e) return res.status(404).json({ error: 'not_found' });
    const r = await db.transaction(async (t) => {
      await exec("SELECT pg_advisory_xact_lock(hashtext('fz_estado_' || :t))", { t: req.tenant }, t);
      const [n] = await sel("SELECT COUNT(*)::int + 1 AS n FROM fz_estados_emitidos WHERE tenant_id=:t", { t: req.tenant }, t);
      const folio = `EC-${e.fecha.replace(/-/g, '')}-${String(n.n).padStart(4, '0')}`;
      const codigo = codigoDe(req.tenant, folio, e.saldo);
      const [x] = await exec(`INSERT INTO fz_estados_emitidos (tenant_id,folio,cliente_id,fecha,saldo,codigo,detalle,emitido_por) VALUES (:t,:f,:c,:d,:s,:co,CAST(:det AS jsonb),:u)
        RETURNING id, folio, codigo, fecha::text AS fecha`, { t: req.tenant, f: folio, c: e.cliente.id, d: e.fecha, s: e.saldo / 100, co: codigo, det: JSON.stringify(e), u: req.user.id }, t);
      return x[0];
    });
    audit(req, 'estado_cuenta', `${r.folio} ${e.cliente.nombre} ${e.saldo / 100}`);
    res.status(201).json({ ...e, folio: r.folio, codigo: r.codigo });
  });
  /** Verificar un estado de cuenta que alguien muestra: folio + código. Devuelve lo que Forzza emitió. */
  api.get('/estados/verificar', async (req, res) => {
    const folio = str(req.query.folio, 40).toUpperCase(), codigo = str(req.query.codigo, 20).toUpperCase();
    const r = folio && (await one(`SELECT e.folio, e.codigo, e.fecha::text AS fecha, e.saldo, e.detalle, e.created_at, k.nombre AS cliente, u.name AS emitio, u.email AS emitio_email FROM fz_estados_emitidos e
      JOIN fz_clientes k ON k.id=e.cliente_id AND k.tenant_id=e.tenant_id LEFT JOIN fz_users u ON u.id=e.emitido_por AND u.tenant_id=e.tenant_id WHERE e.tenant_id=:t AND e.folio=:f`, { t: req.tenant, f: folio }));
    const a = Buffer.from(String(r ? r.codigo : 'x'.repeat(10))), b = Buffer.from(codigo.padEnd(10, '_').slice(0, 10));
    if (!r || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(404).json({ error: 'no_coincide' });
    delete r.codigo;
    res.json({ ok: true, ...r });
  });

  /* ── candado: cambios en SICAR entre respaldos ──────────────────── */
  async function revisarCambios(tenant) {
    return db.transaction(async (t) => {
      // Un respaldo y una "foto" a mano a la vez leerían la misma foto vieja: se forman en fila por empresa.
      await exec("SELECT pg_advisory_xact_lock(hashtext('fz_candado_' || :t))", { t: tenant }, t);
      const docs = await sel(`SELECT x.id, x.total, x.estado, x.folio, k.nombre AS cliente FROM fz_cxc x JOIN fz_clientes k ON k.id=x.cliente_id AND k.tenant_id=x.tenant_id
        WHERE x.tenant_id=:t AND x.sicar_ref IS NOT NULL`, { t: tenant }, t);
      const ab = await sel(`SELECT a.cxc_id, a.ref_externa, a.monto FROM fz_cxc_abonos a WHERE a.tenant_id=:t AND a.ref_externa LIKE 'sicar:%'`, { t: tenant }, t);
      const ahora = new Map(docs.map((x) => [x.id, { total: Number(x.total), estado: x.estado, folio: x.folio, cliente: x.cliente, abonos: {} }]));
      for (const a of ab) { const x = ahora.get(a.cxc_id); if (x) x.abonos[a.ref_externa] = Number(a.monto); }
      const prevRows = await sel('SELECT cxc_id, total, estado, abonos FROM fz_candado_foto WHERE tenant_id=:t', { t: tenant }, t);
      const prev = new Map(prevRows.map((p) => [p.cxc_id, { total: Number(p.total), estado: p.estado, abonos: p.abonos || {}, folio: (ahora.get(p.cxc_id) || {}).folio, cliente: (ahora.get(p.cxc_id) || {}).cliente }]));
      const ev = M.compararFotos(prev, ahora);
      const lotes = async (filas, cols, tabla, fila) => {
        for (let i = 0; i < filas.length; i += 500) {
          const rp = { t: tenant };
          const vals = filas.slice(i, i + 500).map((x, j) => { const v = fila(x); return '(:t,' + v.map((val, n) => { const k = `p${j}_${n}`; rp[k] = val; return cols[n] === 'abonos' ? `CAST(:${k} AS jsonb)` : ':' + k; }).join(',') + ')'; }).join(',');
          await exec(`INSERT INTO ${tabla} (tenant_id,${cols.join(',')}) VALUES ${vals}`, rp, t);
        }
      };
      await lotes(ev, ['tipo', 'cxc_id', 'cliente', 'folio', 'antes', 'despues', 'monto'], 'fz_candado_eventos', (e) => [e.tipo, e.cxc_id, e.cliente || null, e.folio || null, e.antes, e.despues, e.monto]);
      await exec('DELETE FROM fz_candado_foto WHERE tenant_id=:t', { t: tenant }, t);
      await lotes([...ahora.entries()], ['cxc_id', 'total', 'estado', 'abonos'], 'fz_candado_foto', ([id, x]) => [id, x.total, x.estado, JSON.stringify(x.abonos)]);
      return { eventos: ev.length, base: !prev.size };
    });
  }
  api.get('/candado', async (req, res) => {
    const ev = await sel('SELECT id, tipo, cliente, folio, antes, despues, monto, visto_at, created_at FROM fz_candado_eventos WHERE tenant_id=:t ORDER BY id DESC LIMIT 300', { t: req.tenant });
    const [f] = await sel('SELECT COUNT(*)::int AS n, MAX(updated_at) AS u FROM fz_candado_foto WHERE tenant_id=:t', { t: req.tenant });
    res.json({ eventos: ev.map((e) => ({ ...e, etiqueta: M.EVENTOS[e.tipo] || e.tipo })), foto: { notas: f.n, desde: f.u }, corte: await corteDe(req.tenant, req.query) });
  });
  api.post('/candado/:id/visto', adminOnly, async (req, res) => {
    const id = intId(req.params.id);
    const [r] = await exec('UPDATE fz_candado_eventos SET visto_at=NOW(), visto_por=:u WHERE id=:id AND tenant_id=:t AND visto_at IS NULL RETURNING id', { u: req.user.id, id: id || 0, t: req.tenant });
    if (!r.length) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  });
  /** Tomar la foto base a mano (p. ej. la primera vez, antes del siguiente respaldo). */
  api.post('/candado/foto', adminOnly, async (req, res) => res.json(await revisarCambios(req.tenant)));

  return { revisarCambios, marcadorDe, corteDe, aplicarReglas };
};
