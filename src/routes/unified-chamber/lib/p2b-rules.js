'use strict';

// =====================================================================
// Reglas del flujo de proyectos P2B (prueba de HISPANOTEC, dic-2026).
//
// "La IA propone y asesora; el promotor decide y valida." Este archivo es
// puro (sin base de datos, sin red, sin modelo) y lo usan las rutas y el
// SIT. Toda cifra que produce sale de los datos del plan; si un dato falta,
// se dice que falta, nunca se estima.
// =====================================================================

// ---------------------------------------------------------------------
// Tipos de proyecto (ficha v10). Solo el empresarial lleva mercado
// (TAM/SAM/SOM) y modelo de ingresos.
// ---------------------------------------------------------------------
const PROJECT_TYPES = {
  empresarial:   { label: 'Empresarial', business: true },
  institucional: { label: 'Institucional', business: false },
  social:        { label: 'Social, cultural o formativo', business: false },
  interno:       { label: 'Interno de HISPANOTEC', business: false },
};
// El tipo vive en la ficha del proyecto (columna projects.ficha).
function projectType(ficha) {
  const t = ficha && ficha.project_type;
  return PROJECT_TYPES[t] ? t : 'empresarial';
}
function isBusiness(ficha) { return PROJECT_TYPES[projectType(ficha)].business; }

// ---------------------------------------------------------------------
// Visibilidad (ficha v10 + la del flujo original).
//   public_plan      plan completo para todos los socios
//   members_summary  socios ven titulo y resumen; plan completo solo equipo e invitados
//   invited_only     solo equipo e invitados
//   reserved         solo el promotor, el equipo, los invitados y la administracion
//   participants_only (tras la firma) equipo; los demas ven solo el titulo
// ---------------------------------------------------------------------
const VISIBILITY = {
  public_plan:       'Plan completo visible para todos los socios',
  members_summary:   'Los socios ven solo el título y el resumen',
  invited_only:      'Solo el equipo y las personas invitadas',
  reserved:          'Reservado: solo el promotor, la administración de la cámara y las personas invitadas',
  participants_only: 'Solo el equipo (proyecto firmado)',
};
const CHOOSABLE_VISIBILITY = ['public_plan', 'members_summary', 'invited_only', 'reserved'];
function normalizeVisibility(v, fallback) {
  return CHOOSABLE_VISIBILITY.includes(v) ? v : (fallback || 'members_summary');
}

// Devuelve 'full' | 'summary' | 'stub' | 'none' para un visitante.
// viewer = { isProposer, isParticipant, isInvited, isAdmin }
function accessLevel(project, viewer) {
  const v = viewer || {};
  if (v.isProposer || v.isParticipant || v.isAdmin) return 'full';
  if (project.plan_status === 'draft') return 'none';
  switch (project.visibility) {
    case 'public_plan': return 'full';
    case 'members_summary': return v.isInvited ? 'full' : 'summary';
    case 'invited_only': return v.isInvited ? 'full' : 'none';
    case 'reserved': return v.isInvited ? 'full' : 'none';
    case 'participants_only': return 'stub';
    case 'archived': return 'none';
    default: return 'full';
  }
}

// Solo lo que un socio sin acceso completo puede ver.
function summaryView(project) {
  const plan = project.plan_json || {};
  return {
    id: project.id, title: project.title, description: project.description,
    sector: project.sector, countries: project.countries, status: project.status,
    plan_status: project.plan_status, visibility: project.visibility,
    proposer_name: project.proposer_name, recruitment_deadline: project.recruitment_deadline,
    created_at: project.created_at,
    plan_json: { title: plan.title || project.title, executive_summary: plan.executive_summary || project.description || '' },
    is_summary: true,
  };
}

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function txt(v) { return String(v == null ? '' : v).trim(); }
function fold(s) { return txt(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }

// Horizonte del plan en meses = suma de la duracion de las fases. Sin fases
// con duracion, no hay horizonte (null), no se inventa uno.
function horizonMonths(plan) {
  const phases = plan && plan.go_to_market && Array.isArray(plan.go_to_market.phases) ? plan.go_to_market.phases : [];
  let total = 0, any = false;
  for (const ph of phases) {
    const d = num(ph && ph.duration_months);
    if (d && d > 0) { total += d; any = true; }
  }
  return any ? Math.round(total) : null;
}

const PERIODS_PER_YEAR = [
  [/mens|month/, 12], [/trimes|quarter/, 4], [/semes|half|biannual/, 2],
  [/anual|annual|year|yearly|ano\b|año/, 1], [/unico|único|one.?time|proyecto|project|pago unico/, 1],
];
function periodsPerYear(period) {
  const p = fold(period);
  for (const [re, n] of PERIODS_PER_YEAR) if (re.test(p)) return n;
  return null;
}

// Ingresos desde los precios: precio x unidades x periodos por año, solo si
// TODOS los niveles traen precio, periodo reconocible y unidades del año.
function revenueFromTiers(plan, yearKey) {
  const rm = plan && plan.revenue_model;
  const tiers = rm && Array.isArray(rm.pricing_tiers) ? rm.pricing_tiers : [];
  if (!tiers.length) return null;
  let total = 0;
  for (const t of tiers) {
    const price = num(t.price_usd), units = num(t[yearKey]), ppy = periodsPerYear(t.period);
    if (price === null || units === null || ppy === null) return null;
    total += price * units * ppy;
  }
  return Math.round(total);
}

// ---------------------------------------------------------------------
// Recalculo: lo que el promotor pidio que el sistema recalcule solo.
//  - hitos: si cambia la duracion total de las fases, los meses de los hitos
//    se reescalan a la nueva duracion y quedan ordenados y dentro de ella.
//  - ingresos: si cada nivel de precios trae sus unidades, el año 1 y el
//    año 3 salen de la cuenta; si no, quedan como "declarado".
// Devuelve { plan, changes[] }. No toca nada que el promotor no haya
// dejado derivable.
// ---------------------------------------------------------------------
function recalcPlan(input) {
  const plan = JSON.parse(JSON.stringify(input || {}));
  const changes = [];
  const meta = plan.__calc && typeof plan.__calc === 'object' ? plan.__calc : {};
  const horizon = horizonMonths(plan);

  if (Array.isArray(plan.timeline_milestones) && plan.timeline_milestones.length) {
    const prev = num(meta.horizon_months);
    if (horizon && prev && prev !== horizon) {
      for (const m of plan.timeline_milestones) {
        const old = num(m.month);
        if (old === null) continue;
        const nu = Math.min(horizon, Math.max(1, Math.round(old * horizon / prev)));
        if (nu !== old) { changes.push(`Hito "${txt(m.milestone) || 'sin nombre'}": mes ${old} → ${nu}`); m.month = nu; }
      }
    }
    if (horizon) {
      for (const m of plan.timeline_milestones) {
        const old = num(m.month);
        if (old !== null && old > horizon) {
          changes.push(`Hito "${txt(m.milestone) || 'sin nombre'}": mes ${old} → ${horizon} (fin del plan)`);
          m.month = horizon;
        }
      }
    }
    const before = plan.timeline_milestones.map(m => num(m.month)).join(',');
    plan.timeline_milestones.sort((a, b) => (num(a.month) || 0) - (num(b.month) || 0));
    if (plan.timeline_milestones.map(m => num(m.month)).join(',') !== before) changes.push('Hitos ordenados por mes');
  }

  if (plan.revenue_model && typeof plan.revenue_model === 'object') {
    const rm = plan.revenue_model;
    const y1 = revenueFromTiers(plan, 'units_year1');
    const y3 = revenueFromTiers(plan, 'units_year3');
    if (y1 !== null) {
      if (num(rm.year1_revenue_estimate_usd) !== y1) changes.push(`Ingresos año 1 recalculados: ${y1} USD`);
      rm.year1_revenue_estimate_usd = y1;
    }
    if (y3 !== null) {
      if (num(rm.year3_revenue_estimate_usd) !== y3) changes.push(`Ingresos año 3 recalculados: ${y3} USD`);
      rm.year3_revenue_estimate_usd = y3;
    }
    rm.revenue_basis = (y1 !== null && y3 !== null) ? 'calculado' : (y1 !== null || y3 !== null ? 'parcial' : 'declarado');
  }

  plan.__calc = { horizon_months: horizon, recalculated_at: new Date().toISOString() };
  return { plan, changes };
}

// ---------------------------------------------------------------------
// Revision de coherencia (determinista). errors bloquean publicar;
// warnings se muestran y el promotor decide.
// ---------------------------------------------------------------------
const MONTH_RE = /(?:mes|month|m)\s*(\d{1,3})\b|(\d{1,3})\s*(?:meses|months|mes)\b/gi;
function monthsMentioned(s) {
  const out = []; let m;
  const str = String(s || '');
  MONTH_RE.lastIndex = 0;
  while ((m = MONTH_RE.exec(str))) out.push(parseInt(m[1] || m[2], 10));
  return out.filter(n => n > 0);
}

function coherence(plan, ficha) {
  const errors = [], warnings = [];
  const p = plan || {};
  const business = isBusiness(ficha);
  const horizon = horizonMonths(p);

  if (!txt(p.title)) errors.push({ code: 'titulo', msg: 'El proyecto no tiene título.' });
  if (!txt(p.executive_summary)) errors.push({ code: 'resumen', msg: 'Falta el resumen ejecutivo.' });

  const roles = Array.isArray(p.team_roles_required) ? p.team_roles_required : [];
  if (!roles.length) errors.push({ code: 'roles', msg: 'El plan no define ningún perfil del equipo.' });
  roles.forEach((r, i) => { if (!txt(r && r.role_title)) errors.push({ code: 'rol_sin_nombre', msg: `El perfil ${i + 1} no tiene nombre.` }); });

  const risks = Array.isArray(p.risks) ? p.risks : [];
  risks.forEach((r, i) => {
    if (txt(r && r.risk) && !txt(r && r.mitigation)) {
      errors.push({ code: 'riesgo_sin_mitigacion', msg: `El riesgo "${txt(r.risk).slice(0, 80)}" no tiene mitigación.` });
    }
    if (!txt(r && r.risk) && txt(r && r.mitigation)) warnings.push({ code: 'riesgo_vacio', msg: `El riesgo ${i + 1} tiene mitigación pero no dice cuál es el riesgo.` });
  });
  if (!risks.length) warnings.push({ code: 'sin_riesgos', msg: 'El plan no recoge ningún riesgo.' });

  const ms = Array.isArray(p.timeline_milestones) ? p.timeline_milestones : [];
  if (!ms.length) warnings.push({ code: 'sin_hitos', msg: 'El plan no tiene hitos.' });
  if (horizon) {
    ms.forEach(m => {
      const mm = num(m && m.month);
      if (mm !== null && mm > horizon) warnings.push({ code: 'hito_fuera', msg: `El hito "${txt(m.milestone)}" (mes ${mm}) cae después del fin del plan (mes ${horizon}).` });
    });
  } else if (p.go_to_market) {
    warnings.push({ code: 'sin_duracion', msg: 'Las fases no indican su duración en meses; no se puede comprobar el calendario.' });
  }

  const kpis = Array.isArray(p.success_kpis) ? p.success_kpis : (Array.isArray(p.kpis) ? p.kpis : []);
  if (horizon) {
    kpis.forEach(k => {
      const text = `${txt(k && k.kpi)} ${txt(k && k.target)}`;
      for (const mm of monthsMentioned(text)) {
        if (mm > horizon) warnings.push({ code: 'kpi_fuera', msg: `El indicador "${text.trim().slice(0, 90)}" habla del mes ${mm}, pero el plan dura ${horizon} meses.` });
      }
    });
  }

  if (business) {
    const pm = p.problem_market || {};
    const tam = num(pm.tam_usd), sam = num(pm.sam_usd), som = num(pm.som_usd);
    if (tam !== null && sam !== null && sam > tam) warnings.push({ code: 'sam_mayor', msg: 'El SAM es mayor que el TAM.' });
    if (sam !== null && som !== null && som > sam) warnings.push({ code: 'som_mayor', msg: 'El SOM es mayor que el SAM.' });
    const rm = p.revenue_model;
    if (!rm) warnings.push({ code: 'sin_ingresos', msg: 'El proyecto es empresarial y no tiene modelo de ingresos.' });
    else {
      const y1 = num(rm.year1_revenue_estimate_usd), y3 = num(rm.year3_revenue_estimate_usd);
      if (y1 !== null && y3 !== null && y3 < y1) warnings.push({ code: 'ingresos_bajan', msg: 'Los ingresos del año 3 son menores que los del año 1.' });
      if ((y1 || y3) && rm.revenue_basis !== 'calculado') {
        warnings.push({ code: 'ingresos_declarados', msg: 'Los ingresos son una cifra declarada: añade las unidades previstas a cada nivel de precios para que se calculen.' });
      }
    }
  }

  const bb = Array.isArray(p.budget_breakdown) ? p.budget_breakdown : [];
  bb.forEach(b => { const a = num(b && b.amount_usd); if (a !== null && a < 0) errors.push({ code: 'presupuesto_negativo', msg: `La partida "${txt(b.category)}" tiene un importe negativo.` }); });

  return { ok: errors.length === 0, errors, warnings, horizon_months: horizon, project_type: projectType(ficha) };
}

// ---------------------------------------------------------------------
// Aportacion a HISPANOTEC por tramo de presupuesto (ficha v10). Solo con el
// presupuesto en EUR que declara el promotor; sin el, null. Se paga solo al
// pedir la validacion. "Proyectos Pioneros 2027": las 10 primeras
// validaciones pagan el 50 % de la cuota fija.
// ---------------------------------------------------------------------
const CONTRIBUTION_TIERS = [
  { max: 50000,    fixed: 500,  variable_pct: 0 },
  { max: 100000,   fixed: 500,  variable_pct: 2 },
  { max: 500000,   fixed: 1000, variable_pct: 2 },
  { max: 1000000,  fixed: 1500, variable_pct: 1.5 },
  { max: 2000000,  fixed: 2000, variable_pct: 1 },
  { max: 10000000, fixed: 2500, variable_pct: 0.5 },
  { max: Infinity, fixed: 3000, variable_pct: 0.25 },
];
function contribution(budgetEur, opts) {
  const b = num(budgetEur);
  if (b === null || b <= 0) return null;
  const tier = CONTRIBUTION_TIERS.find(t => b <= t.max);
  const pioneer = !!(opts && opts.pioneer);
  return {
    budget_eur: b,
    tramo_hasta_eur: Number.isFinite(tier.max) ? tier.max : null,
    cuota_fija_eur: pioneer ? tier.fixed / 2 : tier.fixed,
    cuota_fija_sin_descuento_eur: tier.fixed,
    variable_pct: tier.variable_pct,
    pionero: pioneer,
    nota: 'La parte variable solo aplica con un Acta de Aportación de Valor firmada. La cuota fija se paga solo al pedir la validación.',
  };
}

// ---------------------------------------------------------------------
// Ficha v10: lo que el promotor declara (no lo escribe la IA).
// ---------------------------------------------------------------------
function cleanFicha(f) {
  const x = f && typeof f === 'object' ? f : {};
  const out = {
    project_type: PROJECT_TYPES[x.project_type] ? x.project_type : 'empresarial',
    modalidad: ['publicar_idea', 'pedir_validacion'].includes(x.modalidad) ? x.modalidad : 'publicar_idea',
    que_pide: txt(x.que_pide).slice(0, 2000),
    presupuesto_eur: num(x.presupuesto_eur),
    confidencialidad_aceptada: x.confidencialidad_aceptada === true,
    exencion_aceptada: x.exencion_aceptada === true,
    conflicto_interes: {
      // Solo cuenta como respondido si el promotor lo dijo: un "tiene:false"
      // por defecto no es una declaracion.
      respondido: !!(x.conflicto_interes && x.conflicto_interes.respondido === true),
      tiene: !!(x.conflicto_interes && x.conflicto_interes.tiene === true),
      detalle: txt(x.conflicto_interes && x.conflicto_interes.detalle).slice(0, 1000),
    },
    otros_sectores: txt(x.otros_sectores).slice(0, 200),
  };
  if (out.presupuesto_eur !== null && out.presupuesto_eur < 0) out.presupuesto_eur = null;
  return out;
}

// ---------------------------------------------------------------------
// Lista de comprobacion antes de firmar / pasar a ejecucion.
// ctx = { fillStatus[], requireFicha, requireAdminValidation, adminValidatedAt, meetingHeld }
// ---------------------------------------------------------------------
function readiness(project, ctx) {
  const c = ctx || {};
  const plan = project.plan_json || {};
  const ficha = cleanFicha(project.ficha);
  const coh = coherence(plan, ficha);
  const items = [];
  const add = (key, label, ok, blocking, detail) => items.push({ key, label, ok: !!ok, blocking: !!blocking, detail: detail || null });

  add('coherencia', 'El plan pasa la revisión de coherencia', coh.ok, true,
    coh.ok ? null : coh.errors.map(e => e.msg).join(' '));
  const fill = Array.isArray(c.fillStatus) ? c.fillStatus : [];
  const missing = fill.filter(r => r.must_have && !(r.filled_count > 0)).map(r => r.role_title);
  add('equipo', 'Todos los perfiles imprescindibles están cubiertos', missing.length === 0, true,
    missing.length ? 'Falta: ' + missing.join(', ') : null);
  const bb = Array.isArray(plan.budget_breakdown) ? plan.budget_breakdown : [];
  const total = bb.reduce((s, b) => s + (num(b && b.amount_usd) || 0), 0);
  add('presupuesto', 'El presupuesto está desglosado', total > 0 || num(project.budget_est) > 0, true,
    total > 0 ? null : 'No hay partidas con importe.');
  if (c.requireFicha) {
    add('conflicto', 'El promotor declaró si hay conflicto de interés', ficha.conflicto_interes.respondido, true);
    add('confidencialidad', 'Compromiso de confidencialidad aceptado', ficha.confidencialidad_aceptada, true);
    add('exencion', 'Exención de responsabilidad aceptada', ficha.exencion_aceptada, true);
  }
  if (c.requireAdminValidation) {
    add('validacion', 'Validación de la cámara (identidad, titular real, sanciones, viabilidad)', !!c.adminValidatedAt, true,
      c.adminValidatedAt ? null : 'La decide una persona de la administración de la cámara.');
  }
  add('reunion', 'Reunión final celebrada', !!c.meetingHeld, false,
    c.meetingHeld ? null : 'Recomendado antes de firmar.');

  const blockers = items.filter(i => i.blocking && !i.ok);
  return { ready: blockers.length === 0, items, blockers: blockers.map(b => b.key), coherence: coh };
}

// ---------------------------------------------------------------------
// Sectores: la IA puede sugerir sectores preferidos para un perfil, pero no
// puede meter un sector que el promotor no eligio (el "Agricultura" que
// aparecia sin escogerlo). Los perfiles se quedan con los sectores elegidos.
// ---------------------------------------------------------------------
function constrainRoleSectors(plan, chosen) {
  const ch = (chosen || []).map(fold).filter(Boolean);
  if (!plan || !Array.isArray(plan.team_roles_required) || !ch.length) return plan;
  for (const r of plan.team_roles_required) {
    const keep = (Array.isArray(r.preferred_sectors) ? r.preferred_sectors : [])
      .filter(s => { const f = fold(s).replace(/\s+/g, '_'); return ch.some(c => f.includes(c) || c.includes(f)); });
    r.preferred_sectors = keep.length ? keep : (chosen || []).slice(0, 3);
  }
  return plan;
}

// Titulo y resumen de las columnas del proyecto: siempre los del plan.
function columnsFromPlan(plan) {
  const p = plan || {};
  return {
    title: txt(p.title).slice(0, 255) || null,
    description: txt(p.executive_summary) || null,
  };
}

// ---------------------------------------------------------------------
// Idioma: en una camara hispana el plan que escribe la IA debe estar en
// español. Cuenta los textos del plan que parecen ingles (claves y enums
// fuera). Devuelve { total, english, share, samples }.
// ---------------------------------------------------------------------
const { looksEnglish } = require('./es-messages');
const SKIP_KEYS = new Set(['likelihood', '__calc', '__origen', '__regeneraciones', 'revenue_basis', 'sectors', 'preferred_regions', 'basis']);
function englishShare(plan) {
  const texts = [];
  (function walk(v, key) {
    if (SKIP_KEYS.has(key)) return;
    if (typeof v === 'string') { if (v.trim().split(/\s+/).length >= 3) texts.push(v); return; }
    if (Array.isArray(v)) { v.forEach(x => walk(x, key)); return; }
    if (v && typeof v === 'object') Object.keys(v).forEach(k => walk(v[k], k));
  })(plan || {}, '');
  const eng = texts.filter(looksEnglish);
  return { total: texts.length, english: eng.length, share: texts.length ? eng.length / texts.length : 0, samples: eng.slice(0, 3) };
}

module.exports = {
  englishShare,
  PROJECT_TYPES, VISIBILITY, CHOOSABLE_VISIBILITY, CONTRIBUTION_TIERS,
  projectType, isBusiness, normalizeVisibility, accessLevel, summaryView,
  horizonMonths, periodsPerYear, revenueFromTiers, recalcPlan, coherence,
  contribution, cleanFicha, readiness, constrainRoleSectors, columnsFromPlan,
  monthsMentioned,
};
