'use strict';
/**
 * Fedequinas · motor de cálculo. Puro: sin base de datos, sin red, sin modelo.
 * Todas las cifras de la aplicación (totales, puestos propuestos, desviaciones,
 * indicadores) salen de aquí, así la pantalla, el importador y las pruebas no
 * pueden dar números distintos.
 *
 * Reglas configurables (valores por defecto en DEFAULTS, editables en Ajustes):
 *  - puesto_fuera:  puesto que se le asigna a un juez para un ejemplar premiado que
 *                   no ubicó en su F-2: 'n+1' (n = premiados de la categoría).
 *  - comparacion_min_jueces: en cuántos jueces debe coincidir un ejemplar.
 *  - comparacion_min_ejemplares: cuántos ejemplares deben coincidir.
 *  - f1_umbral: más de este número de clasificados obliga a hacer el F1.
 *  - puestos_f2: puestos que se califican en el F-2 (5 por defecto; hay planillas de 6).
 */

const DEFAULTS = Object.freeze({
  puesto_fuera: 'n+1',
  comparacion_min_jueces: 2,
  comparacion_min_ejemplares: 2,
  f1_umbral: 8,
  puestos_f2: 5,
  mj_significado: 'por confirmar'
});

const GAITS = Object.freeze([
  { code: 'P1', nombre: 'Trote y Galope' },
  { code: 'P2', nombre: 'Trocha y Galope' },
  { code: 'P3', nombre: 'Trocha Colombiana' },
  { code: 'P4', nombre: 'Paso Fino Colombiano' },
  { code: 'P5', nombre: 'Lotes, castrados, asnales y mulares' }
]);

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const isEj = (v) => Number.isInteger(v) && v > 0 && v < 100000;

/** Formato A / F1: incluyente. Basta con que un juez incluya al ejemplar. */
function union(lists) {
  const s = new Set();
  for (const l of lists || []) for (const v of l || []) { const n = num(v); if (isEj(n)) s.add(n); }
  return [...s].sort((a, b) => a - b);
}

function requiereF1(clasificados, cfg = DEFAULTS) {
  return (clasificados || []).length > Number(cfg.f1_umbral || DEFAULTS.f1_umbral);
}

/**
 * Formato Comparación: un ejemplar entra a la comparación si lo pidieron al menos
 * `min_jueces` jueces; hay comparación válida solo si son al menos `min_ejemplares`.
 */
function comparacion(lists, cfg = DEFAULTS) {
  const minJ = Number(cfg.comparacion_min_jueces || 2), minE = Number(cfg.comparacion_min_ejemplares || 2);
  const count = new Map();
  for (const l of lists || []) for (const v of new Set((l || []).map(num).filter(isEj))) count.set(v, (count.get(v) || 0) + 1);
  const coinciden = [...count].filter(([, c]) => c >= minJ).map(([v]) => v).sort((a, b) => a - b);
  return { valida: coinciden.length >= minE, coinciden, regla: `${minJ} jueces, ${minE} ejemplares` };
}

/** Errores de un F-2 de un juez: ejemplar repetido, o que no pasó el A/F1. */
function validarF2(f2, habilitados) {
  const errores = []; const vistos = new Set();
  const hab = habilitados && habilitados.length ? new Set(habilitados) : null;
  (f2 || []).forEach((v, i) => {
    const n = num(v);
    if (n === null) return;
    if (!isEj(n)) { errores.push({ puesto: i + 1, error: 'numero_invalido', valor: v }); return; }
    if (vistos.has(n)) errores.push({ puesto: i + 1, error: 'repetido', ejemplar: n });
    vistos.add(n);
    if (hab && !hab.has(n)) errores.push({ puesto: i + 1, error: 'no_clasificado', ejemplar: n });
  });
  return errores;
}

function puestoFuera(nPremiados, cfg = DEFAULTS) {
  const r = String(cfg.puesto_fuera || 'n+1');
  const m = /^n\s*\+\s*(\d+)$/.exec(r);
  if (m) return nPremiados + Number(m[1]);
  const fijo = Number(r);
  return Number.isFinite(fijo) && fijo > 0 ? fijo : nPremiados + 1;
}

/**
 * Cómputo de la categoría a partir de los F-2.
 * jueces: [{ key, f2: [ejemplar del 1.º, del 2.º, ...] }]
 * desempate: [ejemplares en el orden del F-2 conjunto A-B-C] (opcional)
 * Devuelve totales, orden propuesto, empates sin resolver y estado.
 */
function computar({ jueces, desempate, nPuestos, cfg = DEFAULTS }) {
  const n = Number(nPuestos || cfg.puestos_f2 || 5);
  const candidatos = union((jueces || []).map((j) => j.f2));
  const fuera = puestoFuera(n, cfg);
  const filas = candidatos.map((ej) => {
    const puestos = {}; let total = 0;
    for (const j of jueces) {
      const i = (j.f2 || []).map(num).indexOf(ej);
      const p = i >= 0 ? i + 1 : fuera;
      puestos[j.key] = p; total += p;
    }
    return { ejemplar: ej, puestos, total };
  }).sort((a, b) => a.total - b.total || a.ejemplar - b.ejemplar);

  // Grupos de empate que afectan los puestos premiados.
  const orden = []; const empates = [];
  const ordDes = (desempate || []).map(num).filter(isEj);
  let i = 0;
  while (i < filas.length && orden.length < n) {
    let k = i; while (k + 1 < filas.length && filas[k + 1].total === filas[i].total) k++;
    const grupo = filas.slice(i, k + 1);
    if (grupo.length > 1) {
      const resueltos = grupo.every((f) => ordDes.includes(f.ejemplar));
      if (resueltos) {
        grupo.sort((a, b) => ordDes.indexOf(a.ejemplar) - ordDes.indexOf(b.ejemplar));
        grupo.forEach((f) => orden.push({ ...f, desempate: true }));
      } else {
        empates.push({ total: grupo[0].total, ejemplares: grupo.map((f) => f.ejemplar), desde_puesto: orden.length + 1 });
        grupo.forEach((f) => orden.push({ ...f, empatado: true }));
      }
    } else orden.push(grupo[0]);
    i = k + 1;
  }
  const premiados = orden.slice(0, n).map((f, idx) => ({ ...f, puesto: f.empatado ? null : idx + 1 }));
  return {
    filas,
    premiados,
    empates,
    estado: empates.length ? 'REQUIERE_DESEMPATE' : 'COMPUTADA',
    puesto_fuera: fuera
  };
}

/** Desviación de un juez en una fila. */
const desviacion = (oficial, puestoJuez) => Math.abs(Number(oficial) - Number(puestoJuez));

/**
 * ¿El resultado oficial respeta el orden por puntos? Un ejemplar con más puntos
 * no puede quedar por encima de uno con menos. Los empates no cuentan: los
 * resuelve el desempate, que el Excel no registra.
 * filas: [{ ejemplar, puesto_oficial, total }]
 */
function discrepancias(filas) {
  const ord = [...filas].filter((f) => f.total != null).sort((a, b) => a.puesto_oficial - b.puesto_oficial);
  const casos = [];
  for (let a = 0; a < ord.length; a++) for (let b = a + 1; b < ord.length; b++) {
    if (ord[a].total > ord[b].total) casos.push({ arriba: ord[a].ejemplar, puesto_arriba: ord[a].puesto_oficial, total_arriba: ord[a].total, abajo: ord[b].ejemplar, puesto_abajo: ord[b].puesto_oficial, total_abajo: ord[b].total });
  }
  return casos;
}

/**
 * Indicadores de un juez a partir de sus filas.
 * filas: [{ categoria, desviacion, puesto_juez, puesto_oficial, juzgados }]
 * `juzgados` es el JUZ de la categoría; se cuenta una sola vez por categoría.
 */
function indicadores(filas) {
  const cats = new Map();
  let desv = 0, exactas = 0;
  for (const f of filas) {
    desv += Number(f.desviacion || 0);
    if (Number(f.desviacion) === 0) exactas++;
    if (!cats.has(f.categoria)) cats.set(f.categoria, { juzgados: Number(f.juzgados || 0), ganadorJuez: null, ganadorOficial: null });
    const c = cats.get(f.categoria);
    if (Number(f.puesto_juez) === 1) c.ganadorJuez = f.ejemplar;
    if (Number(f.puesto_oficial) === 1) c.ganadorOficial = f.ejemplar;
  }
  let juzgados = 0, ganador = 0, conGanador = 0;
  for (const c of cats.values()) {
    juzgados += c.juzgados;
    if (c.ganadorOficial != null) { conGanador++; if (c.ganadorJuez === c.ganadorOficial) ganador++; }
  }
  const premiados = filas.length;
  return {
    categorias: cats.size,
    desviacion_total: desv,
    ejemplares_premiados: premiados,
    ejemplares_juzgados: juzgados,
    dpe: premiados ? Math.round((desv / premiados) * 1000) / 1000 : null,
    concordancia_exacta: premiados ? Math.round((exactas / premiados) * 1000) / 10 : null,
    coincidencia_ganador: conGanador ? Math.round((ganador / conGanador) * 1000) / 10 : null
  };
}

module.exports = { DEFAULTS, GAITS, union, requiereF1, comparacion, validarF2, puestoFuera, computar, desviacion, discrepancias, indicadores };
