'use strict';
/**
 * Fedequinas · acceso a datos. TODA consulta filtra por tenant_id, que llega de la
 * sesión (nunca del cuerpo de la petición). Las cifras se calculan con engine.js.
 */
const { QueryTypes } = require('sequelize');
const engine = require('./engine');
const { fold, norm } = require('./importer');

function make(db) {
  const sel = (sql, r = {}, t) => db.query(sql, { replacements: r, type: QueryTypes.SELECT, transaction: t });
  const one = async (sql, r, t) => (await sel(sql, r, t))[0] || null;
  const exec = (sql, r = {}, t) => db.query(sql, { replacements: r, transaction: t });

  async function reglas(tenant) {
    const r = await one('SELECT reglas FROM fq_settings WHERE tenant_id=:t', { t: tenant });
    return { ...engine.DEFAULTS, ...((r && r.reglas) || {}) };
  }

  /* ── jueces y alias ─────────────────────────────────────────────── */
  async function aliasMap(tenant, t) {
    const rows = await sel(`SELECT a.alias_key, a.confirmado, j.id, j.nombre_canonico FROM fq_judge_aliases a
      JOIN fq_judges j ON j.id=a.judge_id AND j.tenant_id=a.tenant_id WHERE a.tenant_id=:t`, { t: tenant }, t);
    const m = new Map(); for (const r of rows) m.set(r.alias_key, r); return m;
  }

  /** Vista previa de una importación: no escribe nada. */
  async function preview(tenant, parsed) {
    const am = await aliasMap(tenant);
    const claves = new Set((await sel('SELECT clave FROM fq_expositions WHERE tenant_id=:t AND clave IS NOT NULL', { t: tenant })).map((r) => r.clave));
    const desconocidos = new Map(); const pendientes = new Map();
    const expos = parsed.exposiciones.map((e) => {
      const nombres = new Set(e.categorias.flatMap((c) => c.jueces));
      for (const n of nombres) {
        const a = am.get(fold(n));
        if (!a) desconocidos.set(fold(n), n);
        else if (!a.confirmado) pendientes.set(fold(n), { alias: n, juez: a.nombre_canonico });
      }
      const filas = e.categorias.reduce((s, c) => s + c.premiados, 0);
      return {
        hoja: e.hoja, nombre: e.nombre, asociacion: e.asociacion, texto_fechas: e.texto_fechas, inicio: e.inicio, fin: e.fin,
        categorias: e.categorias.length, filas, juzgados: e.categorias.reduce((s, c) => s + (c.juzgados || 0), 0),
        discrepancias: e.categorias.filter((c) => c.discrepancias.length).length,
        ya_importada: claves.has(require('./importer').claveExpo(e)),
        avisos: e.avisos
      };
    });
    return { exposiciones: expos, duplicadas: parsed.duplicadas, jueces_desconocidos: [...desconocidos.values()], alias_pendientes: [...pendientes.values()] };
  }

  async function judgeFor(tenant, nombre, am, t) {
    const k = fold(nombre);
    if (am.has(k)) return am.get(k).id;
    const limpio = norm(nombre).toUpperCase();
    await exec('INSERT INTO fq_judges (tenant_id,nombre_canonico,notas) VALUES (:t,:n,:x) ON CONFLICT DO NOTHING', { t: tenant, n: limpio, x: 'Creado por la importación; confirmar.' }, t);
    const j = await one('SELECT id,nombre_canonico FROM fq_judges WHERE tenant_id=:t AND UPPER(nombre_canonico)=UPPER(:n)', { t: tenant, n: limpio }, t);
    await exec(`INSERT INTO fq_judge_aliases (tenant_id,judge_id,alias,alias_key,confirmado) VALUES (:t,:j,:a,:k,FALSE) ON CONFLICT (tenant_id,alias_key) DO NOTHING`, { t: tenant, j: j.id, a: norm(nombre), k }, t);
    am.set(k, { alias_key: k, confirmado: false, id: j.id, nombre_canonico: j.nombre_canonico });
    return j.id;
  }

  async function assocFor(tenant, sigla, t) {
    if (!sigla) return null;
    await exec('INSERT INTO fq_associations (tenant_id,sigla) VALUES (:t,:s) ON CONFLICT DO NOTHING', { t: tenant, s: sigla }, t);
    return (await one('SELECT id FROM fq_associations WHERE tenant_id=:t AND UPPER(sigla)=UPPER(:s)', { t: tenant, s: sigla }, t)).id;
  }

  /** Guarda lo leído del Excel. Una exposición ya importada (misma clave) se salta. */
  async function importParsed(tenant, parsed) {
    const { claveExpo } = require('./importer');
    const out = { importadas: [], saltadas: [], categorias: 0, filas: 0 };
    for (const e of parsed.exposiciones) {
      const clave = claveExpo(e);
      await db.transaction(async (t) => {
        await exec("SELECT pg_advisory_xact_lock(hashtext('fedequina_import'))", {}, t);
        if (await one('SELECT id FROM fq_expositions WHERE tenant_id=:t AND clave=:c', { t: tenant, c: clave }, t)) { out.saltadas.push(e.nombre); return; }
        const am = await aliasMap(tenant, t);
        const assoc = await assocFor(tenant, e.asociacion, t);
        const ciudad = norm(e.nombre.split(' - ')[0]) || null;
        const [[x]] = await exec(`INSERT INTO fq_expositions (tenant_id,nombre,association_id,ciudad,fecha_inicio,fecha_fin,texto_fechas_original,temporada,fuente,hoja_origen,clave)
          VALUES (:t,:n,:a,:c,:fi,:ff,:tx,:tp,'import',:h,:k) RETURNING id`,
          { t: tenant, n: e.nombre, a: assoc, c: ciudad, fi: e.inicio, ff: e.fin, tx: e.texto_fechas, tp: e.temporada, h: e.hoja, k: clave }, t);
        const panel = new Map();
        for (const j of e.jueces) {
          const id = await judgeFor(tenant, j.nombre, am, t);
          if (!panel.has(id)) panel.set(id, j);
        }
        for (const [id, j] of panel) {
          await exec('INSERT INTO fq_exposition_judges (tenant_id,exposition_id,judge_id,letra,panel) VALUES (:t,:e,:j,:l,:p) ON CONFLICT DO NOTHING',
            { t: tenant, e: x.id, j: id, l: j.letra || null, p: j.panel || 1 }, t);
        }
        let orden = 0;
        for (const c of e.categorias) {
          const estado = c.discrepancias.length ? 'DISCREPANCIA' : 'CERRADA';
          const [[cat]] = await exec(`INSERT INTO fq_categories (tenant_id,exposition_id,gait_code,subtipo,seccion,bloque,grado,numero_categoria,texto_andar,juzgados,dia,estado,orden)
            VALUES (:t,:e,:g,:s,:sec,:b,:gr,:n,:ta,:j,:d,:es,:o) RETURNING id`,
            { t: tenant, e: x.id, g: c.gait_code, s: c.subtipo, sec: c.seccion, b: c.bloque, gr: !!c.grado, n: c.numero, ta: c.texto_andar, j: c.juzgados, d: c.dia, es: estado, o: ++orden }, t);
          const jids = new Map();
          for (const f of c.filas) for (const jj of f.jueces) if (!jids.has(jj.nombre)) jids.set(jj.nombre, { id: await judgeFor(tenant, jj.nombre, am, t), letra: jj.letra });
          const vistos = new Set();
          for (const v of jids.values()) {
            if (vistos.has(v.id)) continue; vistos.add(v.id);
            await exec('INSERT INTO fq_category_judges (tenant_id,category_id,judge_id,letra) VALUES (:t,:c,:j,:l) ON CONFLICT DO NOTHING', { t: tenant, c: cat.id, j: v.id, l: v.letra || null }, t);
          }
          const pE = [], pO = [], pT = []; const jC = [], jJ = [], jE = [], jP = [], jD = [];
          for (const f of c.filas) {
            pE.push(f.ejemplar); pO.push(f.puesto_oficial); pT.push(f.jueces.length ? f.total : null);
            for (const jj of f.jueces) { jC.push(cat.id); jJ.push(jids.get(jj.nombre).id); jE.push(f.ejemplar); jP.push(jj.puesto); jD.push(engine.desviacion(f.puesto_oficial, jj.puesto)); }
          }
          await db.query(`INSERT INTO fq_placements (tenant_id,category_id,numero_ejemplar,puesto_oficial,total_puntos)
            SELECT $1,$2,u.e,u.o,u.t FROM unnest($3::int[],$4::int[],$5::int[]) AS u(e,o,t) ON CONFLICT DO NOTHING`, { bind: [tenant, cat.id, pE, pO, pT], transaction: t });
          if (jC.length) await db.query(`INSERT INTO fq_judge_placements (tenant_id,category_id,judge_id,numero_ejemplar,puesto_juez,desviacion)
            SELECT $1,u.c,u.j,u.e,u.p,u.d FROM unnest($2::int[],$3::int[],$4::int[],$5::int[],$6::int[]) AS u(c,j,e,p,d) ON CONFLICT DO NOTHING`, { bind: [tenant, jC, jJ, jE, jP, jD], transaction: t });
          out.categorias++; out.filas += c.filas.length;
        }
        out.importadas.push(e.nombre);
      });
    }
    return out;
  }

  /* ── estadística ────────────────────────────────────────────────── */
  function filtros(q, r) {
    const w = [];
    if (q.temporada) { w.push('e.temporada=:temporada'); r.temporada = q.temporada; }
    if (q.exposition_id) { w.push('e.id=:expo'); r.expo = q.exposition_id; }
    if (q.seccion) { w.push('c.seccion=:seccion'); r.seccion = q.seccion; }
    if (q.desde) { w.push('COALESCE(e.fecha_fin,e.fecha_inicio)>=:desde'); r.desde = q.desde; }
    if (q.hasta) { w.push('COALESCE(e.fecha_inicio,e.fecha_fin)<=:hasta'); r.hasta = q.hasta; }
    if (q.judge_id) { w.push('jp.judge_id=:juez'); r.juez = q.judge_id; }
    return w.length ? ' AND ' + w.join(' AND ') : '';
  }

  /** Indicadores por juez; misma regla que engine.indicadores. */
  async function statsJueces(tenant, q = {}) {
    const r = { t: tenant };
    const rows = await sel(`SELECT jp.judge_id, j.nombre_canonico, jp.category_id AS categoria, jp.numero_ejemplar AS ejemplar,
        jp.desviacion, jp.puesto_juez, p.puesto_oficial, c.juzgados
      FROM fq_judge_placements jp
      JOIN fq_placements p ON p.category_id=jp.category_id AND p.numero_ejemplar=jp.numero_ejemplar AND p.tenant_id=jp.tenant_id
      JOIN fq_categories c ON c.id=jp.category_id AND c.tenant_id=jp.tenant_id
      JOIN fq_expositions e ON e.id=c.exposition_id AND e.tenant_id=c.tenant_id
      JOIN fq_judges j ON j.id=jp.judge_id AND j.tenant_id=jp.tenant_id
      WHERE jp.tenant_id=:t AND c.estado IN ('CERRADA','DISCREPANCIA')${filtros(q, r)}`, r);
    const by = new Map();
    for (const x of rows) { if (!by.has(x.judge_id)) by.set(x.judge_id, { judge_id: x.judge_id, nombre: x.nombre_canonico, filas: [] }); by.get(x.judge_id).filas.push(x); }
    return [...by.values()].map((g) => ({ judge_id: g.judge_id, nombre: g.nombre, ...engine.indicadores(g.filas) }))
      .sort((a, b) => (a.dpe ?? 99) - (b.dpe ?? 99) || a.nombre.localeCompare(b.nombre));
  }

  async function kpis(tenant, q = {}) {
    const r = { t: tenant }; const w = [];
    if (q.temporada) { w.push('e.temporada=:temporada'); r.temporada = q.temporada; }
    if (q.exposition_id) { w.push('e.id=:expo'); r.expo = q.exposition_id; }
    if (q.seccion) { w.push('c.seccion=:seccion'); r.seccion = q.seccion; }
    if (q.desde) { w.push('COALESCE(e.fecha_fin,e.fecha_inicio)>=:desde'); r.desde = q.desde; }
    if (q.hasta) { w.push('COALESCE(e.fecha_inicio,e.fecha_fin)<=:hasta'); r.hasta = q.hasta; }
    const f = w.length ? ' AND ' + w.join(' AND ') : '';
    return one(`SELECT COUNT(DISTINCT e.id)::int AS exposiciones, COUNT(c.id)::int AS categorias,
        COALESCE(SUM(c.juzgados),0)::int AS ejemplares_juzgados,
        COUNT(c.id) FILTER (WHERE c.estado='DISCREPANCIA')::int AS discrepancias,
        (SELECT COUNT(DISTINCT cj.judge_id) FROM fq_category_judges cj JOIN fq_categories c2 ON c2.id=cj.category_id
           JOIN fq_expositions e ON e.id=c2.exposition_id WHERE cj.tenant_id=:t${f.replace(/\bc\./g, 'c2.')})::int AS jueces_activos
      FROM fq_categories c JOIN fq_expositions e ON e.id=c.exposition_id AND e.tenant_id=c.tenant_id WHERE c.tenant_id=:t${f}`, r);
  }

  /** Planilla de desviaciones de una exposición (réplica de la hoja de Excel). */
  async function planilla(tenant, expoId) {
    const expo = await one(`SELECT e.*, a.sigla AS asociacion FROM fq_expositions e LEFT JOIN fq_associations a ON a.id=e.association_id
      WHERE e.id=:e AND e.tenant_id=:t`, { e: expoId, t: tenant });
    if (!expo) return null;
    const jueces = await sel(`SELECT ej.judge_id, ej.letra, ej.panel, j.nombre_canonico FROM fq_exposition_judges ej
      JOIN fq_judges j ON j.id=ej.judge_id WHERE ej.exposition_id=:e AND ej.tenant_id=:t ORDER BY ej.panel, ej.id`, { e: expoId, t: tenant });
    const cats = await sel(`SELECT c.id,c.gait_code,c.subtipo,c.seccion,c.bloque,c.grado,c.numero_categoria,c.texto_andar,c.juzgados,c.dia,c.estado,c.motivo_discrepancia,c.video_url
      FROM fq_categories c WHERE c.exposition_id=:e AND c.tenant_id=:t ORDER BY c.orden NULLS LAST, c.id`, { e: expoId, t: tenant });
    const pl = await sel(`SELECT p.category_id,p.numero_ejemplar,p.puesto_oficial,p.total_puntos FROM fq_placements p JOIN fq_categories c ON c.id=p.category_id
      WHERE c.exposition_id=:e AND p.tenant_id=:t ORDER BY p.category_id, p.puesto_oficial`, { e: expoId, t: tenant });
    const jp = await sel(`SELECT jp.category_id,jp.judge_id,jp.numero_ejemplar,jp.puesto_juez,jp.desviacion FROM fq_judge_placements jp JOIN fq_categories c ON c.id=jp.category_id
      WHERE c.exposition_id=:e AND jp.tenant_id=:t`, { e: expoId, t: tenant });
    const idx = new Map(); for (const x of jp) idx.set(x.category_id + ':' + x.numero_ejemplar + ':' + x.judge_id, x);
    for (const c of cats) {
      c.filas = pl.filter((p) => p.category_id === c.id).map((p) => ({
        ejemplar: p.numero_ejemplar, puesto_oficial: p.puesto_oficial, total: p.total_puntos,
        jueces: Object.fromEntries(jueces.map((j) => { const x = idx.get(c.id + ':' + p.numero_ejemplar + ':' + j.judge_id); return [j.judge_id, x ? { puesto: x.puesto_juez, des: x.desviacion } : null]; }))
      }));
    }
    return { exposicion: expo, jueces, categorias: cats };
  }

  return { sel, one, exec, reglas, aliasMap, preview, importParsed, statsJueces, kpis, planilla, judgeFor, assocFor };
}

module.exports = make;
