'use strict';

// Exportar e importar el plan de un proyecto P2B.
// - Exportar: Markdown legible (se abre en Word/Docs) o JSON.
// - Importar: texto de un PDF, Word, PowerPoint, Excel o texto plano para
//   rellenar la vision del asistente. Solo se lee texto: nada se ejecuta,
//   ninguna formula se calcula, ningun macro corre.

const rules = require('./p2b-rules');

function publicPlan(plan) {
  const p = JSON.parse(JSON.stringify(plan || {}));
  delete p.__calc;
  return p;
}

function money(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString('es-ES') + ' USD' : 'sin dato';
}
function line(s) { return String(s == null ? '' : s).replace(/\r?\n/g, ' ').trim(); }
function list(arr) { return (arr || []).filter(Boolean).map(x => `- ${line(x)}`).join('\n'); }

function toMarkdown(project, ficha) {
  const p = project.plan_json || {};
  const f = ficha || rules.cleanFicha(project.ficha);
  const out = [];
  out.push(`# ${line(p.title || project.title)}`);
  out.push('');
  out.push(`Promotor: ${line(project.proposer_name) || 'sin dato'} · Estado: ${line(project.plan_status)} · Tipo: ${rules.PROJECT_TYPES[rules.projectType(f)].label}`);
  out.push(`Visibilidad: ${rules.VISIBILITY[project.visibility] || line(project.visibility)}`);
  out.push('');
  if (p.executive_summary) { out.push('## Resumen ejecutivo', '', line(p.executive_summary), ''); }
  if (p.__origen && p.__origen.vision) { out.push('## Visión original del promotor', '', line(p.__origen.vision), ''); }
  if (f.que_pide) { out.push('## Qué pide a la cámara', '', line(f.que_pide), ''); }
  const pm = p.problem_market;
  if (pm) {
    out.push('## Problema y mercado', '', line(pm.problem_statement), '');
    if (pm.tam_usd != null || pm.sam_usd != null || pm.som_usd != null) {
      out.push(`TAM ${money(pm.tam_usd)} · SAM ${money(pm.sam_usd)} · SOM ${money(pm.som_usd)}`);
      if (pm.basis) out.push(`Base: ${line(pm.basis)}`);
      out.push('');
    }
    if (pm.target_segments && pm.target_segments.length) out.push('Segmentos:', list(pm.target_segments), '');
  }
  if (p.solution) {
    out.push('## Solución', '', line(p.solution.description), '');
    if (p.solution.key_differentiators) out.push('Diferenciadores:', list(p.solution.key_differentiators), '');
  }
  const gtm = p.go_to_market;
  if (gtm) {
    out.push('## Plan de salida al mercado', '');
    if (gtm.channel_strategy) out.push(`Canales: ${line(gtm.channel_strategy)}`, '');
    for (const ph of gtm.phases || []) {
      out.push(`### ${line(ph.name)} (${ph.duration_months != null ? ph.duration_months + ' meses' : 'duración sin dato'})`);
      out.push(list(ph.activities), '');
    }
  }
  const rm = p.revenue_model;
  if (rm) {
    out.push('## Modelo de ingresos', '');
    for (const t of rm.pricing_tiers || []) out.push(`- ${line(t.name)}: ${money(t.price_usd)} / ${line(t.period)}`);
    out.push('', `Año 1: ${money(rm.year1_revenue_estimate_usd)} · Año 3: ${money(rm.year3_revenue_estimate_usd)} (${rm.revenue_basis === 'calculado' ? 'calculado desde precios y unidades' : 'cifra declarada'})`, '');
  }
  if (Array.isArray(p.team_roles_required)) {
    out.push('## Perfiles del equipo', '');
    p.team_roles_required.forEach(r => out.push(`- ${line(r.role_title)}${r.must_have ? ' (imprescindible)' : ''}: ${(r.required_skills || []).map(line).join(', ')}`));
    out.push('');
  }
  if (Array.isArray(p.budget_breakdown) && p.budget_breakdown.length) {
    out.push('## Presupuesto', '');
    p.budget_breakdown.forEach(b => out.push(`- ${line(b.category)} (${line(b.phase)}): ${money(b.amount_usd)}`));
    out.push('');
  }
  if (Array.isArray(p.timeline_milestones)) {
    out.push('## Hitos', '');
    p.timeline_milestones.forEach(m => out.push(`- Mes ${m.month}: ${line(m.milestone)} — ${line(m.deliverable)}`));
    out.push('');
  }
  if (Array.isArray(p.risks)) {
    out.push('## Riesgos', '');
    p.risks.forEach(r => out.push(`- ${line(r.risk)} (${line(r.likelihood)}). Mitigación: ${line(r.mitigation) || 'sin definir'}`));
    out.push('');
  }
  if (Array.isArray(p.success_kpis)) {
    out.push('## Indicadores', '');
    p.success_kpis.forEach(k => out.push(`- ${line(k.kpi)}: ${line(k.target)} (${line(k.measurement_period)})`));
    out.push('');
  }
  out.push('---', 'Exportado de la plataforma digital. Las cifras de mercado generadas por la IA son estimaciones sin fuentes verificadas salvo que el promotor indique otra cosa.');
  return out.join('\n');
}

// ---------------------------------------------------------------------
// Importar texto
// ---------------------------------------------------------------------
const MAX_TEXT = 20000;

function kindOf(buf, name) {
  if (!buf || buf.length < 4) return null;
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(String(name || '')) || [])[1];
  const e = ext ? ext.toLowerCase() : '';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04) {
    const probe = buf.toString('latin1');
    if (probe.includes('word/')) return 'docx';
    if (probe.includes('ppt/')) return 'pptx';
    if (probe.includes('xl/')) return 'xlsx';
    return null;
  }
  if (buf.includes(0)) return null;
  const s = buf.toString('utf8');
  if (s.includes('�')) return null;
  return e === 'md' ? 'md' : 'txt';
}

function xmlText(xml) {
  return String(xml)
    .replace(/<a:br\s*\/>|<\/a:p>|<\/w:p>|<\/si>|<\/row>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/\n\s+/g, '\n');
}

async function zipText(buf, prefix, re) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files).filter(n => n.startsWith(prefix) && re.test(n))
    .sort((a, b) => (parseInt((a.match(/(\d+)\.xml$/) || [])[1] || 0, 10)) - (parseInt((b.match(/(\d+)\.xml$/) || [])[1] || 0, 10)));
  let out = '';
  for (const n of names.slice(0, 200)) {
    out += xmlText(await zip.files[n].async('string')) + '\n';
    if (out.length > MAX_TEXT * 2) break;
  }
  return out;
}

async function extractText(buf, name) {
  const kind = kindOf(buf, name);
  if (!kind) { const e = new Error('Formato no admitido. Sube un PDF, Word, PowerPoint, Excel o texto.'); e.status = 415; throw e; }
  let text = '';
  if (kind === 'pdf') {
    const pdf = require('pdf-parse/lib/pdf-parse.js');
    text = (await pdf(buf)).text || '';
  } else if (kind === 'docx') {
    text = (await require('mammoth').extractRawText({ buffer: buf })).value || '';
  } else if (kind === 'pptx') {
    text = await zipText(buf, 'ppt/slides/', /slide\d+\.xml$/);
  } else if (kind === 'xlsx') {
    text = await zipText(buf, 'xl/', /sharedStrings\.xml$/);
  } else {
    text = buf.toString('utf8');
  }
  text = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) { const e = new Error('El archivo no tiene texto que se pueda leer (¿es un escaneo?).'); e.status = 422; throw e; }
  return { kind, text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT, chars: Math.min(text.length, MAX_TEXT) };
}

module.exports = { toMarkdown, publicPlan, extractText, kindOf, xmlText };
