'use strict';
/**
 * Fedequinas · lector del Excel de desviaciones que hoy se arma a mano.
 * Puro: recibe las hojas ya leídas ([{ name, rows }], rows = matriz de valores
 * en caché, las fórmulas ya resueltas por xlsx) y devuelve exposiciones,
 * categorías y filas. No escribe nada.
 *
 * Reglas (ver CLAUDE.md, sección Fedequinas):
 *  - Una hoja por exposición; se ignora TABLA DE DATOS y toda hoja sin encabezado "Or EJ.".
 *  - Fila 1 = "NOMBRE - ASOCIACIÓN"; fila 2 = fechas en texto libre (se guarda tal cual).
 *  - Cada bloque empieza en una fila con D = "Or EJ."; pares (juez, DES.) desde F
 *    hasta la columna SUMA. Lo que está a la derecha de SUMA es un resumen manual: se ignora.
 *  - DES. y SUMA son fórmulas: no se leen, se recalculan.
 *  - Fila de inicio de categoría: B y E numéricos. Las siguientes con A/B/C vacías y D numérico
 *    son los demás premiados.
 */
const { discrepancias } = require('./engine');

const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const fold = (s) => norm(s).toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const isNum = (v) => v !== '' && v != null && Number.isFinite(Number(v)) && String(v).trim() !== '';

/** Andar a partir del texto de la columna A. Orden importa: "TROCHA Y GALOPE" antes que "TROCHA". */
function andarDe(texto) {
  const t = fold(texto);
  if (!t) return null;
  if (t.includes('TROTE')) return { code: 'P1', subtipo: null };
  if (t.includes('TROCHA Y GALOPE')) return { code: 'P2', subtipo: null };
  if (t.includes('TROCHA')) return { code: 'P3', subtipo: null };
  if (t.includes('PASO FINO')) return { code: 'P4', subtipo: null };
  for (const [k, sub] of [['ASNAL', 'asnales'], ['MULAR', 'mulares'], ['LOTE', 'lotes'], ['CASTRAD', 'castrados']]) if (t.includes(k)) return { code: 'P5', subtipo: sub };
  return null;
}

/** "MIÉRCOLES 25 FEBRERO PASO FINO (P4)" → "MIÉRCOLES 25 FEBRERO" */
function diaDe(texto) {
  const t = norm(texto);
  const m = /^((LUNES|MARTES|MI[EÉ]RCOLES|JUEVES|VIERNES|S[AÁ]BADO|DOMINGO)\b[^A-Z]*?\d{1,2}\s+(DE\s+)?[A-ZÁÉÍÓÚ]+)/i.exec(t);
  return m ? m[1].trim() : null;
}

const MESES = { ENERO: 1, FEBRERO: 2, MARZO: 3, ABRIL: 4, MAYO: 5, JUNIO: 6, JUNI: 6, JULIO: 7, AGOSTO: 8, SEPTIEMBRE: 9, SETIEMBRE: 9, OCTUBRE: 10, NOVIEMBRE: 11, DICIEMBRE: 12 };
/** Lo que se pueda de "4 -5 - 6 - 7 - 8 DE AGOSTO DE 2026"; nunca inventa: null si no se entiende. */
function fechasDe(texto, temporadaPorDefecto) {
  const t = fold(texto).replace(/,/g, ' ');
  const anio = (/(20\d\d)/.exec(t) || [])[1] ? Number(/(20\d\d)/.exec(t)[1]) : (temporadaPorDefecto || null);
  const toks = t.split(/[^A-Z0-9]+/).filter(Boolean);
  const pares = []; let pend = [];
  for (const k of toks) {
    if (/^\d{1,2}$/.test(k)) pend.push(Number(k));
    else if (MESES[k]) { for (const d of pend) pares.push([MESES[k], d]); pend = []; }
  }
  if (!pares.length || !anio) return { inicio: null, fin: null, temporada: anio };
  const f = ([m, d]) => `${anio}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { inicio: f(pares[0]), fin: f(pares[pares.length - 1]), temporada: anio };
}

function encabezadoExpo(a1) {
  const s = norm(a1);
  const i = s.lastIndexOf(' - ');
  if (i < 0) return { nombre: s, asociacion: null };
  return { nombre: s, asociacion: norm(s.slice(i + 3)) || null };
}

/** Lee una hoja. Devuelve null si no es una hoja de desviaciones. */
function parseSheet(name, rows) {
  if (/TABLA\s+DE\s+DATOS/i.test(name)) return null;
  const cell = (r, c) => (rows[r] && rows[r][c] != null ? rows[r][c] : '');
  const headers = [];
  for (let r = 0; r < rows.length; r++) if (fold(cell(r, 3)).startsWith('OR EJ')) headers.push(r);
  if (!headers.length) return null;

  const expo = encabezadoExpo(cell(0, 0));
  const textoFechas = norm(cell(1, 0));
  const avisos = [];
  const categorias = [];
  const juecesHoja = new Map(); // nombre -> letra/panel

  headers.forEach((h, hi) => {
    const fin = hi + 1 < headers.length ? headers[hi + 1] : rows.length;
    const etiqueta = norm(cell(h, 0));
    const grado = /GRADO/i.test(etiqueta);
    // columnas de jueces: desde F (5) en pares, hasta SUMA
    const cols = [];
    let sumaCol = null;
    for (let c = 5; c < (rows[h] || []).length + 1; c++) {
      if (fold(cell(h, c)) === 'SUMA') { sumaCol = c; break; }
    }
    if (sumaCol == null) { avisos.push({ hoja: name, fila: h + 1, aviso: 'encabezado_sin_suma' }); return; }
    let idx = 0;
    for (let c = 5; c < sumaCol; c += 2) {
      const nombre = norm(cell(h, c));
      const letra = (/JUEZ\s+([A-Z])/i.exec(norm(cell(h + 1, c))) || [])[1] || null;
      const panel = (sumaCol - 5) / 2 > 4 ? (idx < 3 ? 1 : 2) : 1;
      if (nombre && !/^DES\.?$/i.test(nombre) && !isNum(nombre)) {
        cols.push({ col: c, nombre, letra: letra ? letra.toUpperCase() : null, panel });
        if (!juecesHoja.has(nombre)) juecesHoja.set(nombre, { letra, panel });
      }
      idx++;
    }
    let actual = null; let ultimoAndar = null;
    for (let r = h + 2; r < fin; r++) {
      const A = cell(r, 0), B = cell(r, 1), C = cell(r, 2), D = cell(r, 3), E = cell(r, 4);
      if (/^TOTAL/i.test(norm(A))) { actual = null; continue; }
      const inicio = isNum(B) && isNum(E);
      if (inicio) {
        const a = andarDe(A) || (norm(A) ? null : ultimoAndar);
        if (norm(A) && !andarDe(A)) avisos.push({ hoja: name, fila: r + 1, aviso: 'andar_no_reconocido', texto: norm(A) });
        if (a) ultimoAndar = a;
        actual = {
          hoja: name, fila: r + 1, bloque: hi + 1, etiqueta_bloque: etiqueta || 'ANDAR', grado,
          seccion: grado ? 'P5' : (a ? a.code : null),
          gait_code: a ? a.code : null, subtipo: a ? a.subtipo : null,
          texto_andar: norm(A) || null, dia: diaDe(A),
          numero: Number(B), juzgados: isNum(C) ? Number(C) : null,
          filas: []
        };
        categorias.push(actual);
      } else {
        if (!isNum(D) || norm(B)) continue;
        if (!actual) { avisos.push({ hoja: name, fila: r + 1, aviso: 'fila_sin_categoria' }); continue; }
      }
      if (!actual || !isNum(D) || !isNum(E)) continue;
      const entero = (v) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 99999;
      if (!entero(D) || !entero(E)) { avisos.push({ hoja: name, fila: r + 1, aviso: 'numero_no_entero', valor: !entero(D) ? D : E }); continue; }
      const fila = { ejemplar: Number(D), puesto_oficial: Number(E), jueces: [] };
      for (const j of cols) {
        const v = cell(r, j.col);
        if (!isNum(v)) continue;
        const p = Number(v);
        if (!Number.isInteger(p) || p < 1 || p > 99999) { avisos.push({ hoja: name, fila: r + 1, aviso: 'puesto_no_entero', juez: j.nombre, valor: v }); continue; }
        if (p > 10) avisos.push({ hoja: name, fila: r + 1, aviso: 'puesto_sospechoso', juez: j.nombre, valor: p });
        fila.jueces.push({ nombre: j.nombre, letra: j.letra, panel: j.panel, puesto: p });
      }
      fila.total = fila.jueces.reduce((s, j) => s + j.puesto, 0);
      actual.filas.push(fila);
    }
  });

  const cats = categorias.filter((c) => c.filas.length);
  for (const c of cats) {
    const n = new Set(c.filas.map((f) => f.jueces.length));
    c.jueces = [...new Set(c.filas.flatMap((f) => f.jueces.map((j) => j.nombre)))];
    c.premiados = c.filas.length;
    const evaluables = c.filas.filter((f) => f.jueces.length > 0);
    c.discrepancias = evaluables.length ? discrepancias(evaluables) : [];
    if (n.size > 1) avisos.push({ hoja: name, fila: c.fila, aviso: 'jueces_distintos_por_fila', categoria: c.numero });
    if (c.jueces.length && c.jueces.length % 2 === 0) avisos.push({ hoja: name, fila: c.fila, aviso: 'jueces_numero_par', categoria: c.numero, jueces: c.jueces.length });
  }
  return {
    hoja: name, nombre: expo.nombre, asociacion: expo.asociacion, texto_fechas: textoFechas || null,
    ...fechasDe(textoFechas, 2026),
    jueces: [...juecesHoja].map(([nombre, v]) => ({ nombre, ...v })),
    categorias: cats, avisos
  };
}

/** Clave para no importar dos veces la misma exposición (nombre + fechas). */
function claveExpo(e) { return fold(e.nombre) + '|' + fold(e.texto_fechas || ''); }

function parseWorkbook(sheets) {
  const expos = []; const vistas = new Set(); const duplicadas = [];
  for (const s of sheets) {
    const e = parseSheet(s.name, s.rows);
    if (!e) continue;
    const k = claveExpo(e);
    if (vistas.has(k)) { duplicadas.push(e.hoja); continue; }
    vistas.add(k); expos.push(e);
  }
  return { exposiciones: expos, duplicadas };
}

/** Totales por juez (nombre crudo) para un conjunto de categorías — la "TABLA DE DATOS". */
function tablaDeDatos(categorias) {
  const t = new Map();
  for (const c of categorias) {
    for (const nombre of c.jueces) {
      const r = t.get(nombre) || { juez: nombre, desviacion: 0, premiados: 0, juzgados: 0 };
      r.juzgados += c.juzgados || 0;
      for (const f of c.filas) {
        const j = f.jueces.find((x) => x.nombre === nombre);
        if (!j) continue;
        r.premiados++; r.desviacion += Math.abs(f.puesto_oficial - j.puesto);
      }
      t.set(nombre, r);
    }
  }
  return [...t.values()];
}

module.exports = { parseSheet, parseWorkbook, tablaDeDatos, andarDe, diaDe, fechasDe, claveExpo, fold, norm };
