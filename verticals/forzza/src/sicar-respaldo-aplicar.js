'use strict';
/**
 * Aplica el plan de un respaldo de SICAR (sicar-respaldo.js) a la base de Forzza. Corre dentro
 * de UNA transacción: o entra todo o no entra nada.
 *
 * EL RESPALDO ES LA FUENTE DE VERDAD DE LO QUE ES DE SICAR, Y SOLO DE ESO.
 *  - Toca: clientes, proveedores, cuentas por cobrar y por pagar que vienen de SICAR (sicar_ref),
 *    sus abonos de SICAR (ref_externa 'sicar:…'), el historial fz_sicar_docs y el inventario.
 *  - NO toca: bancos, movimientos, gastos fijos, reportes, usuarios, ni documentos capturados a mano.
 *  - Cada documento se ACTUALIZA por su número de SICAR (no se borra y se vuelve a crear), así
 *    que lo que el usuario agregó en la app se conserva: la fecha prometida de un cliente, las
 *    notas, y el flujo programar -> aprobar de un pago a proveedor. Si SICAR cambia el total de
 *    un pago ya aprobado, regresa a "programada" (la misma regla de la app).
 *  - Lo que antes llegaba por reportes de SICAR (PDF/Excel) se borra: el respaldo lo trae todo y
 *    dejarlo contaría dos veces las mismas ventas.
 */
const pesos = (c) => (c == null ? null : Math.round(c) / 100);
const LOTE = 400;

async function bulk(run, sql, cols, filas, cola) {
  const out = [];
  for (let i = 0; i < filas.length; i += LOTE) {
    const parte = filas.slice(i, i + LOTE), vals = [];
    const tuplas = parte.map((f) => { for (const c of cols) vals.push(f[c] === undefined ? null : f[c]); return '(' + cols.map(() => '?').join(',') + ')'; });
    const [r] = await run(sql + ' (' + cols.join(',') + ') VALUES ' + tuplas.join(',') + ' ' + (cola || ''), vals);
    if (Array.isArray(r)) out.push(...r);
  }
  return out;
}

async function aplicar(ctx, p, meta, t) {
  const { exec, sel, tenant, user, waNumero, importId } = ctx;
  const q = (s, r) => sel(s, { ...(r || {}), t: tenant }, t);
  const run = (s, r) => exec(s, Array.isArray(r) ? r : { ...(r || {}), t: tenant }, t);
  const conteo = {};
  const suma = (k, n) => { conteo[k] = (conteo[k] || 0) + (n == null ? 1 : n); };

  await run('SELECT pg_advisory_xact_lock(hashtext(:k))', { k: 'forzza_sicar_' + tenant });

  /* 1. Lo que llegó por reportes de SICAR se va (el respaldo lo trae completo). */
  const [, rd] = await run("DELETE FROM fz_sicar_docs WHERE tenant_id=:t AND clave NOT LIKE 'r:%'");
  const [, ri] = await run("DELETE FROM fz_sicar_imports WHERE tenant_id=:t AND tipo <> 'respaldo'"); // con sus saldos y artículos
  conteo.reportes_viejos_borrados = (rd && rd.rowCount) || 0;
  conteo.importaciones_viejas_borradas = (ri && ri.rowCount) || 0;

  /* 2. Clientes y proveedores. */
  async function partes(tabla, lista, conLimite) {
    const ex = await q(`SELECT id, nombre, sicar_id, telefono, rfc, dias_credito ${conLimite ? ', limite_credito' : ''} FROM ${tabla} WHERE tenant_id=:t`);
    const porSicar = new Map(ex.filter((x) => x.sicar_id).map((x) => [x.sicar_id, x]));
    const porNombre = new Map(ex.map((x) => [String(x.nombre).toLowerCase(), x]));
    const mapa = new Map(), nuevos = [];
    for (const c of lista) {
      let r = porSicar.get(c.sicar_id);
      if (!r) {
        const mismo = porNombre.get(c.nombre.toLowerCase());
        if (mismo && !mismo.sicar_id) { r = mismo; mismo.sicar_id = c.sicar_id; } // ya estaba (lo trajo un reporte o se capturó): se adopta
      }
      const tel = c.telefono && waNumero(c.telefono) ? '+' + waNumero(c.telefono) : null;
      if (!r) { nuevos.push({ ...c, tel }); continue; }
      mapa.set(c.sicar_id, r.id);
      let nombre = r.nombre;
      if (String(r.nombre).toLowerCase() !== c.nombre.toLowerCase() && !porNombre.has(c.nombre.toLowerCase())) nombre = c.nombre; // renombrado en SICAR
      const cambia = nombre !== r.nombre || r.sicar_id !== c.sicar_id || (c.rfc && c.rfc !== r.rfc) || (c.dias_credito != null && c.dias_credito !== r.dias_credito) || (!r.telefono && tel)
        || (conLimite && c.limite_credito != null && Math.round(Number(r.limite_credito || 0) * 100) !== c.limite_credito);
      if (!cambia) continue;
      await run(`UPDATE ${tabla} SET nombre=:n, sicar_id=:s, rfc=COALESCE(:r,rfc), dias_credito=COALESCE(:d,dias_credito), telefono=COALESCE(telefono,:tel)
        ${conLimite ? ', limite_credito=COALESCE(:l,limite_credito)' : ''} WHERE id=:id AND tenant_id=:t`,
        { n: nombre, s: c.sicar_id, r: c.rfc, d: c.dias_credito, tel, l: conLimite ? pesos(c.limite_credito) : null, id: r.id });
      porNombre.set(nombre.toLowerCase(), r);
      suma(tabla === 'fz_clientes' ? 'clientes_actualizados' : 'proveedores_actualizados');
    }
    for (const c of nuevos) {
      let nombre = c.nombre;
      if (porNombre.has(nombre.toLowerCase())) nombre = (nombre.slice(0, 185) + ' (SICAR ' + c.sicar_id + ')');
      porNombre.set(nombre.toLowerCase(), true);
      c.nombre = nombre;
    }
    const cols = ['tenant_id', 'nombre', 'rfc', 'telefono', 'dias_credito', 'sicar_id'].concat(conLimite ? ['limite_credito'] : []);
    const ins = await bulk(run, `INSERT INTO ${tabla}`, cols,
      nuevos.map((c) => ({ tenant_id: tenant, nombre: c.nombre, rfc: c.rfc, telefono: c.tel, dias_credito: c.dias_credito, sicar_id: c.sicar_id, limite_credito: conLimite ? pesos(c.limite_credito) : undefined })),
      'RETURNING id, sicar_id');
    for (const r of ins) mapa.set(r.sicar_id, r.id);
    suma(tabla === 'fz_clientes' ? 'clientes_nuevos' : 'proveedores_nuevos', ins.length);
    return mapa;
  }
  const cli = await partes('fz_clientes', p.clientes, true);
  const pro = await partes('fz_proveedores', p.proveedores, false);

  /* 3. Documentos (cobrar o pagar) y sus abonos. */
  async function documentos(lado, lista, mapaPartes) {
    const D = lado === 'cxc'
      ? { tabla: 'fz_cxc', pagos: 'fz_cxc_abonos', fk: 'cxc_id', parte: 'cliente_id', ref: 'sicar:acl:', ref2: 'sicar:nccl:', campo: 'cliente' }
      : { tabla: 'fz_cxp', pagos: 'fz_cxp_pagos', fk: 'cxp_id', parte: 'proveedor_id', ref: 'sicar:apr:', ref2: 'sicar:ncpr:', campo: 'proveedor' };
    const ex = await q(`SELECT id, sicar_ref, ${D.parte} AS parte, LOWER(folio) AS folio FROM ${D.tabla} WHERE tenant_id=:t`);
    const porRef = new Map(ex.filter((x) => x.sicar_ref).map((x) => [x.sicar_ref, x.id]));
    const libres = new Map(ex.filter((x) => !x.sicar_ref && x.folio).map((x) => [x.parte + '|' + x.folio, x.id]));
    const filas = [];
    for (const d of lista) {
      const pid = mapaPartes.get(d[D.campo]);
      if (!pid) { suma(lado + '_sin_persona'); continue; }
      if (!porRef.has(d.ref)) {
        const adopt = libres.get(pid + '|' + d.folio.toLowerCase());
        if (adopt) { await run(`UPDATE ${D.tabla} SET sicar_ref=:r WHERE id=:id AND tenant_id=:t`, { r: d.ref, id: adopt }); porRef.set(d.ref, adopt); suma(lado + '_adoptados'); }
      }
      if (d.estado === 'cancelada' && !porRef.has(d.ref)) continue; // cancelado en SICAR y nunca estuvo en la app
      filas.push({ tenant_id: tenant, parte: pid, folio: d.folio, fecha: d.fecha, vencimiento: d.vencimiento, total: pesos(d.total), estado: d.estado, origen: 'sicar', sicar_ref: d.ref, created_by: user.id, _d: d });
    }
    const cols = ['tenant_id', D.parte, 'folio', 'fecha', 'vencimiento', 'total', 'estado', 'origen', 'sicar_ref', 'created_by'].concat(lado === 'cxc' ? ['tipo_doc'] : []);
    for (const f of filas) { f[D.parte] = f.parte; if (lado === 'cxc') f.tipo_doc = f._d.tipo_doc; }
    // cxp: el flujo de la app (programada/aprobada) se respeta mientras SICAR diga que sigue abierta.
    const estado = lado === 'cxc' ? 'estado=EXCLUDED.estado'
      : `estado=CASE WHEN EXCLUDED.estado='abierta' AND fz_cxp.estado IN ('programada','aprobada')
           THEN CASE WHEN fz_cxp.estado='aprobada' AND fz_cxp.total<>EXCLUDED.total THEN 'programada' ELSE fz_cxp.estado END ELSE EXCLUDED.estado END,
         aprobado_por=CASE WHEN fz_cxp.estado='aprobada' AND fz_cxp.total<>EXCLUDED.total THEN NULL ELSE fz_cxp.aprobado_por END,
         aprobado_at=CASE WHEN fz_cxp.estado='aprobada' AND fz_cxp.total<>EXCLUDED.total THEN NULL ELSE fz_cxp.aprobado_at END`;
    const r = await bulk(run, `INSERT INTO ${D.tabla}`, cols, filas,
      `ON CONFLICT (tenant_id, sicar_ref) WHERE sicar_ref IS NOT NULL DO UPDATE SET ${D.parte}=EXCLUDED.${D.parte}, folio=EXCLUDED.folio, fecha=EXCLUDED.fecha,
        vencimiento=EXCLUDED.vencimiento, total=EXCLUDED.total, origen='sicar', ${lado === 'cxc' ? 'tipo_doc=EXCLUDED.tipo_doc, ' : ''}${estado}
       RETURNING id, sicar_ref, (xmax = 0) AS nuevo`);
    const ids = new Map(r.map((x) => [x.sicar_ref, x.id]));
    suma(lado + '_nuevos', r.filter((x) => x.nuevo).length);
    suma(lado + '_actualizados', r.filter((x) => !x.nuevo).length);
    // Documentos de SICAR que ya no vienen en el respaldo: se cancelan (no se borran).
    const vigentes = new Set(lista.map((d) => d.ref));
    const fuera = ex.filter((x) => x.sicar_ref && !vigentes.has(x.sicar_ref)).map((x) => x.id);
    if (fuera.length) { await run(`UPDATE ${D.tabla} SET estado='cancelada' WHERE tenant_id=:t AND id IN (:ids) AND estado<>'cancelada'`, { ids: fuera }); suma(lado + '_ya_no_estan', fuera.length); }

    const pagos = [];
    for (const f of filas) for (const pg of f._d.pagos) if (ids.has(f.sicar_ref)) pagos.push({ tenant_id: tenant, [D.fk]: ids.get(f.sicar_ref), fecha: pg.fecha, monto: pesos(pg.monto), nota: pg.nota, ref_externa: pg.ref, created_by: user.id });
    await bulk(run, `INSERT INTO ${D.pagos}`, ['tenant_id', D.fk, 'fecha', 'monto', 'nota', 'ref_externa', 'created_by'], pagos,
      `ON CONFLICT (tenant_id, ref_externa) WHERE ref_externa IS NOT NULL DO UPDATE SET ${D.fk}=EXCLUDED.${D.fk}, fecha=EXCLUDED.fecha, monto=EXCLUDED.monto, nota=EXCLUDED.nota`);
    // Abonos de SICAR que se cancelaron allá: se quitan. También los "abonado según SICAR" de los reportes viejos.
    const refs = pagos.map((x) => x.ref_externa);
    const [, rb] = await run(`DELETE FROM ${D.pagos} WHERE tenant_id=:t AND (ref_externa LIKE 'sicar-ini:%' OR ref_externa LIKE 'sicar-corte:%'
      OR ((ref_externa LIKE :a OR ref_externa LIKE :b) ${refs.length ? 'AND ref_externa NOT IN (:refs)' : ''}))`, { a: D.ref + '%', b: D.ref2 + '%', refs });
    suma(lado + '_abonos', pagos.length);
    if (rb && rb.rowCount) suma(lado + '_abonos_quitados', rb.rowCount);
    // Un documento abierto cuyos pagos ya cubren el total queda pagado (p. ej. se pagó desde la app).
    await run(`UPDATE ${D.tabla} x SET estado='pagada' WHERE x.tenant_id=:t AND x.sicar_ref IS NOT NULL AND x.estado IN ('abierta','programada','aprobada')
      AND x.total <= (SELECT COALESCE(SUM(a.monto),0) FROM ${D.pagos} a WHERE a.${D.fk}=x.id AND a.tenant_id=x.tenant_id)`);
    // Pagos capturados en la app sobre documentos de SICAR: si SICAR también los registra, se contarían dos veces.
    const [dob] = await q(`SELECT COUNT(*)::int AS n FROM ${D.pagos} a JOIN ${D.tabla} x ON x.id=a.${D.fk} AND x.tenant_id=a.tenant_id
      WHERE a.tenant_id=:t AND a.ref_externa IS NULL AND x.sicar_ref IS NOT NULL AND x.estado NOT IN ('cancelada')`);
    if (dob.n) suma(lado + '_pagos_de_la_app', dob.n);
  }
  await documentos('cxc', p.cxc, cli);
  await documentos('cxp', p.cxp, pro);

  /* 4. Historial (ventas, compras, gastos, abonos, utilidad). */
  const docs = p.docs.map((d) => ({ tenant_id: tenant, tipo: d.tipo, doc: d.doc, folio: d.folio, fecha: d.fecha, parte: d.parte, caja: d.caja, est: d.est,
    total: pesos(d.total), costo: pesos(d.costo), utilidad: pesos(d.utilidad), clave: d.clave, import_id: importId }));
  await bulk(run, 'INSERT INTO fz_sicar_docs', ['tenant_id', 'tipo', 'doc', 'folio', 'fecha', 'parte', 'caja', 'est', 'total', 'costo', 'utilidad', 'clave', 'import_id'], docs,
    `ON CONFLICT (tenant_id, clave) DO UPDATE SET tipo=EXCLUDED.tipo, doc=EXCLUDED.doc, folio=EXCLUDED.folio, fecha=EXCLUDED.fecha, parte=EXCLUDED.parte, caja=EXCLUDED.caja,
      est=EXCLUDED.est, total=EXCLUDED.total, costo=EXCLUDED.costo, utilidad=EXCLUDED.utilidad, import_id=EXCLUDED.import_id`);
  const [, rx] = await run("DELETE FROM fz_sicar_docs WHERE tenant_id=:t AND clave LIKE 'r:%' AND import_id IS DISTINCT FROM :i", { i: importId });
  conteo.historial = docs.length;
  if (rx && rx.rowCount) conteo.historial_quitado = rx.rowCount;

  /* 5. Inventario: una foto por respaldo (la anterior se borró en el paso 1). */
  const [inv] = await run(`INSERT INTO fz_sicar_imports (tenant_id,tipo,archivo,sha256,origen,hasta,filas,cuadra,resumen,created_by)
    VALUES (:t,'inventario',:a,:h,'manual',:f,:n,TRUE,:r,:u) RETURNING id`,
    { a: meta.archivo, h: meta.sha256, f: meta.fecha, n: p.articulos.length, u: user.id, r: JSON.stringify({ base: 'costo promedio de compra', respaldo_id: importId, conteo: { articulos: p.articulos.length } }) });
  await bulk(run, 'INSERT INTO fz_sicar_articulos', ['tenant_id', 'import_id', 'tipo', 'clave', 'descripcion', 'departamento', 'categoria', 'existencia', 'precio', 'precio_c', 'total'],
    p.articulos.map((a) => ({ tenant_id: tenant, import_id: inv[0].id, tipo: 'inventario', clave: a.clave, descripcion: a.descripcion, departamento: a.departamento, categoria: a.categoria,
      existencia: a.existencia, precio: pesos(a.precio), precio_c: pesos(a.precio_c), total: pesos(a.total) })));
  conteo.articulos = p.articulos.length;
  return conteo;
}

module.exports = { aplicar };
