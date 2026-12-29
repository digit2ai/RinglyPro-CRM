'use strict';
/**
 * Motor de consultas de los reportes (puro: sin base, sin red, sin modelo). Lo usan los reportes de Forzza
 * y el cerebro de Dalia en NeoHaul. Una tabla es { columnas:[{nombre,tipo:'texto'|'numero'|'fecha'}], filas:[[...]] }.
 */
/* ── motor de consultas (las cuentas las hace el código) ─────────────── */
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const norm = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function colIdx(tabla, nombre) {
  const n = norm(nombre).trim();
  let j = tabla.columnas.findIndex((c) => norm(c.nombre) === n);
  if (j < 0) j = tabla.columnas.findIndex((c) => norm(c.nombre).includes(n) && n.length >= 3);
  return j;
}
function periodo(v, por) {
  if (!v || typeof v !== 'string') return null;
  if (por === 'año') return v.slice(0, 4);
  if (por === 'mes') return v.slice(0, 7);
  if (por === 'trimestre') return v.slice(0, 4) + '-T' + Math.ceil(Number(v.slice(5, 7)) / 3);
  if (por === 'semana') { const d = new Date(v + 'T12:00:00Z'), w = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - w); return d.toISOString().slice(0, 10); }
  return v;
}
function cumple(v, f, tipo) {
  const op = f.op || '=';
  if (op === 'vacio') return v == null; if (op === 'no_vacio') return v != null;
  if (v == null) return op === '!=' || op === 'no_contiene' || op === 'no_en';
  if (op === 'contiene' || op === 'no_contiene') { const h = norm(v).includes(norm(f.valor)); return op === 'contiene' ? h : !h; }
  if (op === 'en' || op === 'no_en') { const h = (Array.isArray(f.valor) ? f.valor : [f.valor]).some((x) => norm(x) === norm(v)); return op === 'en' ? h : !h; }
  const cmp = (a, b) => (tipo === 'numero' ? Number(a) - Number(b) : String(a).localeCompare(String(b)));
  const a = tipo === 'texto' ? norm(v) : v, b = tipo === 'texto' ? norm(f.valor) : (tipo === 'numero' ? Number(f.valor) : String(f.valor));
  switch (op) {
    case '=': return tipo === 'texto' ? a === b : cmp(a, b) === 0;
    case '!=': return tipo === 'texto' ? a !== b : cmp(a, b) !== 0;
    case '>': return cmp(a, b) > 0; case '>=': return cmp(a, b) >= 0;
    case '<': return cmp(a, b) < 0; case '<=': return cmp(a, b) <= 0;
    case 'entre': return cmp(a, b) >= 0 && cmp(a, tipo === 'numero' ? Number(f.valor2) : String(f.valor2)) <= 0;
    default: return true;
  }
}
const OPS = ['suma', 'promedio', 'conteo', 'minimo', 'maximo', 'conteo_distinto'];
/** Una consulta: filtros, grupos (con periodo para fechas), métricas, orden y límite. */
function consultar(tabla, a) {
  a = a || {};
  const err = (m) => ({ error: m });
  for (const f of a.filtros || []) { f._j = colIdx(tabla, f.columna); if (f._j < 0) return err(`No existe la columna «${f.columna}». Columnas: ${tabla.columnas.map((c) => c.nombre).join(', ')}`); }
  let filas = tabla.filas.filter((r) => (a.filtros || []).every((f) => cumple(r[f._j], f, tabla.columnas[f._j].tipo)));
  const grupos = (a.agrupar_por || []).map((g) => (typeof g === 'string' ? { columna: g } : g || {}));
  for (const g of grupos) { g._j = colIdx(tabla, g.columna); if (g._j < 0) return err(`No existe la columna «${g.columna}».`); }
  const mets = (a.metricas || []).map((m) => m || {});
  for (const m of mets) {
    if (!OPS.includes(m.op)) return err(`Métrica «${m.op}» no válida. Usa: ${OPS.join(', ')}.`);
    if (m.op !== 'conteo') { m._j = colIdx(tabla, m.columna); if (m._j < 0) return err(`No existe la columna «${m.columna}».`); if (['suma', 'promedio'].includes(m.op) && tabla.columnas[m._j].tipo !== 'numero') return err(`La columna «${m.columna}» no es numérica.`); }
    m.nombre = String(m.nombre || (m.op === 'conteo' ? 'Renglones' : `${m.op} de ${tabla.columnas[m._j].nombre}`)).slice(0, 60);
  }
  let columnas, salida;
  if (grupos.length || mets.length) {
    const map = new Map();
    for (const r of filas) {
      const k = grupos.map((g) => (g.periodo && tabla.columnas[g._j].tipo === 'fecha' ? periodo(r[g._j], g.periodo) : r[g._j]));
      const key = JSON.stringify(k);
      if (!map.has(key)) map.set(key, { k, rs: [] });
      map.get(key).rs.push(r);
    }
    if (!grupos.length && !map.size) map.set('[]', { k: [], rs: [] });
    columnas = grupos.map((g) => ({ nombre: g.nombre || (g.periodo ? `${g.periodo} de ${tabla.columnas[g._j].nombre}` : tabla.columnas[g._j].nombre), tipo: g.periodo ? 'texto' : tabla.columnas[g._j].tipo }))
      .concat(mets.map((m) => ({ nombre: m.nombre, tipo: 'numero' })));
    salida = [...map.values()].map(({ k, rs }) => k.concat(mets.map((m) => {
      if (m.op === 'conteo') return rs.length;
      const vs = rs.map((r) => r[m._j]).filter((v) => v != null);
      if (m.op === 'conteo_distinto') return new Set(vs.map(String)).size;
      if (!vs.length) return null;
      if (m.op === 'suma') return r2(vs.reduce((x, y) => x + y, 0));
      if (m.op === 'promedio') return r2(vs.reduce((x, y) => x + y, 0) / vs.length);
      const t = tabla.columnas[m._j].tipo, s = vs.slice().sort((x, y) => (t === 'numero' ? x - y : String(x).localeCompare(String(y))));
      return m.op === 'minimo' ? s[0] : s[s.length - 1];
    })));
  } else {
    const sel = (a.columnas && a.columnas.length ? a.columnas : tabla.columnas.map((c) => c.nombre)).map((n) => colIdx(tabla, n));
    if (sel.some((j) => j < 0)) return err('Alguna columna pedida no existe.');
    columnas = sel.map((j) => tabla.columnas[j]);
    salida = filas.map((r) => sel.map((j) => r[j]));
  }
  if (a.orden && a.orden.columna) {
    const j = columnas.findIndex((c) => norm(c.nombre) === norm(a.orden.columna));
    if (j >= 0) { const d = a.orden.dir === 'asc' ? 1 : -1; salida.sort((x, y) => { const p = x[j], q = y[j]; if (p == null) return 1; if (q == null) return -1; return (typeof p === 'number' ? p - q : String(p).localeCompare(String(q))) * d; }); }
  } else if (grupos.length && grupos.every((g) => g.periodo || tabla.columnas[g._j].tipo === 'fecha')) salida.sort((x, y) => String(x[0]).localeCompare(String(y[0])));
  const total_filas = salida.length;
  const limite = Math.max(1, Math.min(Number(a.limite) || 50, 200));
  let resto = null;
  if (salida.length > limite) {
    if (a.agrupar_resto && mets.length && grupos.length === 1) {
      const fuera = salida.slice(limite);
      resto = [`Otros (${fuera.length})`].concat(mets.map((m, i) => (['suma', 'conteo'].includes(m.op) ? r2(fuera.reduce((s, r) => s + (r[1 + i] || 0), 0)) : null)));
    }
    salida = salida.slice(0, limite);
  }
  if (resto) salida.push(resto);
  const totales = {};
  columnas.forEach((c, j) => { if (c.tipo === 'numero' && !(mets[j - grupos.length] && ['promedio', 'minimo', 'maximo'].includes(mets[j - grupos.length].op))) totales[c.nombre] = r2(salida.reduce((s, r) => s + (Number(r[j]) || 0), 0)); });
  return { columnas: columnas.map((c) => ({ nombre: c.nombre, tipo: c.tipo })), filas: salida, total_filas, mostradas: salida.length, totales, renglones_filtrados: filas.length };
}


module.exports = { consultar, r2, norm, colIdx, periodo, cumple, OPS };
