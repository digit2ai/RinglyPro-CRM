'use strict';
/**
 * Fedequinas · reportes. Excel (TABLA DE DATOS y planilla de desviaciones) con xlsx,
 * que aquí solo ESCRIBE (los CVE de xlsx son de lectura). Informe por juez en PDF con pdfkit.
 * Ninguna cifra se calcula aquí: todo viene ya hecho por engine/store.
 */
const XLSX = require('xlsx');

const NOTA = 'La desviación mide concordancia con el resultado oficial; no determina por sí sola si un juez acertó.';

function tablaDeDatosXlsx(hojas) {
  const wb = XLSX.utils.book_new();
  for (const h of hojas) {
    const aoa = [[h.nombre], [NOTA], [],
      ['JUEZ', 'DESVIACIÓN', 'EJM. PREMIADOS', 'EJM. JUZGADOS', 'DPE (desv. por premiado)', '% CONCORDANCIA EXACTA', '% COINCIDENCIA DEL GANADOR', 'CATEGORÍAS']];
    for (const r of h.filas) aoa.push([r.nombre, r.desviacion_total, r.ejemplares_premiados, r.ejemplares_juzgados, r.dpe, r.concordancia_exacta, r.coincidencia_ganador, r.categorias]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 28 }, { wch: 12 }, { wch: 15 }, { wch: 15 }, { wch: 22 }, { wch: 22 }, { wch: 26 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws, h.nombre.slice(0, 31));
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function planillaXlsx(p) {
  const e = p.exposicion;
  const head = ['ANDAR', 'CAT', 'JUZ', 'Or EJ.', 'PTO.'];
  for (const j of p.jueces) head.push(j.nombre_canonico, 'DES.');
  head.push('SUMA');
  const letras = ['', '', '', '', ''];
  for (const j of p.jueces) letras.push(j.letra ? 'JUEZ ' + j.letra + (j.panel > 1 ? ' (panel ' + j.panel + ')' : '') : '', '');
  const aoa = [[e.nombre], [e.texto_fechas_original || [e.fecha_inicio, e.fecha_fin].filter(Boolean).join(' a ')], head, letras];
  let seccion = null; const tot = {};
  const flush = () => {
    if (!seccion) return;
    const row = ['TOTAL ' + seccion, '', '', '', ''];
    for (const j of p.jueces) row.push('', tot[j.judge_id] || 0);
    aoa.push(row, []);
  };
  for (const c of p.categorias) {
    if (c.seccion !== seccion) { flush(); seccion = c.seccion; for (const j of p.jueces) tot[j.judge_id] = 0; }
    c.filas.forEach((f, i) => {
      const row = [i ? '' : (c.texto_andar || c.gait_code), i ? '' : c.numero_categoria, i ? '' : c.juzgados, f.ejemplar, f.puesto_oficial];
      for (const j of p.jueces) { const x = f.jueces[j.judge_id]; row.push(x ? x.puesto : '', x ? x.des : ''); if (x) tot[j.judge_id] += x.des; }
      row.push(f.total);
      aoa.push(row);
    });
  }
  flush();
  aoa.push([NOTA]);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'DESVIACIONES');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function juezPdf(f, res) {
  const PDF = require('pdfkit');
  const doc = new PDF({ size: 'LETTER', margin: 50, info: { Title: 'Informe del juez' } });
  doc.pipe(res);
  const g = f.general || {};
  doc.fontSize(9).fillColor('#5d6470').text('FEDEQUINAS · SISTEMA DE EVALUACIÓN DE JUECES');
  doc.moveDown(0.3).fontSize(20).fillColor('#10231c').text(f.juez.nombre_canonico);
  doc.moveDown(0.3).fontSize(9).fillColor('#8a5a00').text(NOTA);
  doc.moveDown(1).fontSize(12).fillColor('#10231c').text('Resumen');
  const linea = (k, v) => doc.fontSize(10).fillColor('#1d1f24').text(`${k}: ${v == null ? 'sin dato' : v}`);
  linea('Categorías juzgadas', g.categorias); linea('Ejemplares juzgados', g.ejemplares_juzgados); linea('Ejemplares premiados', g.ejemplares_premiados);
  linea('Desviación total', g.desviacion_total); linea('DPE (desviación por ejemplar premiado)', g.dpe);
  linea('% concordancia exacta', g.concordancia_exacta == null ? null : g.concordancia_exacta + ' %');
  linea('% coincidencia del ganador', g.coincidencia_ganador == null ? null : g.coincidencia_ganador + ' %');
  doc.moveDown(1).fontSize(12).text('Por andar');
  for (const a of f.por_andar) doc.fontSize(10).text(`${a.seccion} ${a.nombre}: ${a.ejemplares_premiados ? `DPE ${a.dpe} · desviación ${a.desviacion_total} · premiados ${a.ejemplares_premiados}` : 'no juzgó'}`);
  doc.moveDown(1).fontSize(12).text('Por exposición');
  for (const t of f.tendencia) doc.fontSize(10).text(`${t.fecha || ''}  ${t.nombre}: DPE ${t.dpe == null ? 'sin dato' : t.dpe} · desviación ${t.desviacion_total ?? 0}`);
  if (f.concordancia_colegas && f.concordancia_colegas.length) {
    doc.moveDown(1).fontSize(12).text('Concordancia con colegas (filas compartidas)');
    for (const c of f.concordancia_colegas) doc.fontSize(10).text(`${c.nombre}: ${c.concordancia} % en ${c.filas_compartidas} filas · diferencia media ${c.diferencia_media}`);
  }
  doc.moveDown(1).fontSize(12).text('Categorías con mayor desviación');
  for (const c of f.categorias_mayor_desviacion) doc.fontSize(10).text(`${c.exposicion} · ${c.gait_code} cat. ${c.numero_categoria}: desviación ${c.desviacion}${c.video_url ? ' · video: ' + c.video_url : ''}`);
  doc.end();
}

module.exports = { tablaDeDatosXlsx, planillaXlsx, juezPdf, NOTA };
