/**
 * SIT: proyectos P2B tras la prueba de HISPANOTEC (dic-2026).
 *
 *   node scripts/test-p2b-hispanotec.js
 *
 * "La IA propone y asesora; el promotor decide y valida." Ataca esa regla y
 * los fallos que encontro el probador: publicar perdia el titulo y el resumen,
 * la IA invitaba sin permiso, no habia visibilidad, nada se comprobaba antes
 * de firmar, el sector "Agricultura" aparecia sin elegirlo.
 *
 * SEGURIDAD: corre en una camara de prueba (cv-99002) que este script crea y
 * borra. Nunca lee ni escribe cv-105. El generador de planes es falso: no hay
 * llamada a ningun modelo, ni clave necesaria.
 */
'use strict';

require('dotenv').config();
// El generador es falso: el interruptor de la IA se abre solo dentro de esta prueba.
process.env.ANTHROPIC_ENABLED_CAMARAVIRTUAL = 'true';
if (!process.env.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = 'sit-fake-key-not-used';
const path = require('path');
const fs = require('fs');
const express = require('express');
const { Sequelize, QueryTypes } = require('sequelize');

const sequelize = new Sequelize(process.env.CRM_DATABASE_URL || process.env.DATABASE_URL, {
  dialect: 'postgres', dialectOptions: { ssl: { require: true, rejectUnauthorized: false } }, logging: false
});

const TEST_SLUG = 'cv-99002';
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? '  ' + extra : '')); }
}

// ---------------------------------------------------------------------------
// Generador de planes falso (sin modelo). Trae los defectos que vio el
// probador: un sector no elegido, un hito fuera de plazo, un indicador al mes
// 36 y un riesgo sin mitigacion.
// ---------------------------------------------------------------------------
let GEN_CALLS = 0;
let FAKE_ENGLISH = false; let LAST_LANG = null; // la IA "responde en ingles"
function fakePlan(tag) {
  return {
    title: 'Puente de talento ' + tag,
    executive_summary: 'Resumen generado por la IA ' + tag,
    problem_market: { problem_statement: 'Falta talento', tam_usd: 1000000, sam_usd: 2000000, som_usd: 50000, target_segments: ['Talleres'] },
    solution: { description: 'Formación y colocación', key_differentiators: ['Red'], tech_stack_or_methodology: ['Mentoría'] },
    go_to_market: { phases: [{ name: 'Piloto', duration_months: 6, activities: ['a'] }, { name: 'Escala', duration_months: 6, activities: ['b'] }],
      channel_strategy: 'Cámaras', regional_priorities: [{ region: 'España', rationale: 'origen' }] },
    revenue_model: { pricing_tiers: [{ name: 'Básico', price_usd: 100, period: 'monthly' }], year1_revenue_estimate_usd: 999, year3_revenue_estimate_usd: 5000 },
    team_roles_required: [
      { role_title: 'Responsable de formación', responsibilities: ['x'], required_skills: ['formacion profesional'], preferred_sectors: ['Agricultura', 'Automoción'], preferred_regions: ['Spain'], commitment_pct: 50, must_have: true },
      { role_title: 'Enlace con empresas', responsibilities: ['y'], required_skills: ['ventas b2b'], preferred_sectors: ['Agricultura'], preferred_regions: ['Mexico'], commitment_pct: 30, must_have: false },
    ],
    budget_breakdown: [{ category: 'Personal', amount_usd: 40000, phase: 'Piloto' }],
    timeline_milestones: [{ month: 9, milestone: 'Primer grupo', deliverable: 'd' }, { month: 3, milestone: 'Lanzamiento', deliverable: 'd' }, { month: 30, milestone: 'Lejano', deliverable: 'd' }],
    risks: [{ risk: 'Poca demanda', likelihood: 'medium', mitigation: '' }],
    success_kpis: [{ kpi: 'Colocaciones', target: '20 colocaciones en el mes 36', measurement_period: 'mensual' }],
  };
}
const realGen = require('../chamber-template/lib/plan-generator');
const genPath = require.resolve('../chamber-template/lib/plan-generator');
require.cache[genPath].exports = Object.assign({}, realGen, {
  generatePlan: async (args) => {
    GEN_CALLS++; LAST_LANG = args.language;
    if (FAKE_ENGLISH) return { usage: {}, plan: { title: 'Talent bridge for the automotive sector', executive_summary: 'We will build a training program for young technicians and the workshops that need them.',
      team_roles_required: [{ role_title: 'Training lead for the program', responsibilities: ['Design the curriculum and the schedule'], required_skills: ['training'] }],
      timeline_milestones: [{ month: 1, milestone: 'Launch of the pilot', deliverable: 'The first cohort starts the program' }], risks: [{ risk: 'Low demand from the workshops', likelihood: 'low', mitigation: 'Sign the agreements with the workshops first' }] } };
    return { plan: fakePlan(String(GEN_CALLS)), usage: { input_tokens: 0, output_tokens: 0 } };
  },
});

const rules = require('../src/routes/unified-chamber/lib/p2b-rules');
const exporter = require('../src/routes/unified-chamber/lib/p2b-export');

function startApp() {
  const { resolveChamberFromSlug } = require('../chamber-template/lib/chamber-resolver');
  const router = require('../src/routes/unified-chamber');
  const app = express();
  app.use(express.json());
  app.use('/:chamber_slug(cv-[0-9]+|vc-[0-9]+)/api', resolveChamberFromSlug, router);
  return new Promise(r => { const srv = app.listen(0, () => r({ srv, base: 'http://127.0.0.1:' + srv.address().port })); });
}

async function pureTests() {
  // --- recalculo de hitos al cambiar la duracion
  let plan = fakePlan('p');
  let r1 = rules.recalcPlan(plan);
  ok('recalc: hitos ordenados por mes', r1.plan.timeline_milestones.map(m => m.month).join(',') === '3,9,12');
  ok('recalc: hito fuera de plazo se lleva al fin del plan', r1.changes.some(c => /30 → 12/.test(c)));
  ok('recalc: guarda el horizonte', r1.plan.__calc.horizon_months === 12);
  const p2 = JSON.parse(JSON.stringify(r1.plan));
  p2.go_to_market.phases[1].duration_months = 18; // 6+18 = 24
  const r2 = rules.recalcPlan(p2);
  ok('recalc: al duplicar la duración los hitos se reescalan', r2.plan.timeline_milestones.map(m => m.month).join(',') === '6,18,24', r2.plan.timeline_milestones.map(m => m.month).join(','));
  // --- ingresos desde precios
  const p3 = fakePlan('r');
  ok('ingresos: sin clientes son "declarado"', rules.recalcPlan(p3).plan.revenue_model.revenue_basis === 'declarado');
  p3.revenue_model.pricing_tiers[0].units_year1 = 10; p3.revenue_model.pricing_tiers[0].units_year3 = 50;
  const r3 = rules.recalcPlan(p3).plan.revenue_model;
  ok('ingresos: precio x clientes x 12 meses', r3.year1_revenue_estimate_usd === 12000 && r3.year3_revenue_estimate_usd === 60000);
  ok('ingresos: marcados como calculados', r3.revenue_basis === 'calculado');
  const p4 = fakePlan('n'); p4.revenue_model.pricing_tiers[0].units_year1 = null;
  ok('ingresos: un dato vacío no cuenta como cero', rules.recalcPlan(p4).plan.revenue_model.year1_revenue_estimate_usd === 999);
  // --- coherencia
  const c1 = rules.coherence(rules.recalcPlan(fakePlan('c')).plan, {});
  ok('coherencia: riesgo sin mitigación bloquea', !c1.ok && c1.errors.some(e => e.code === 'riesgo_sin_mitigacion'));
  ok('coherencia: indicador al mes 36 con plan de 12 avisa', c1.warnings.some(w => w.code === 'kpi_fuera'));
  ok('coherencia: SAM mayor que TAM avisa', c1.warnings.some(w => w.code === 'sam_mayor'));
  ok('coherencia: ingresos declarados avisa', c1.warnings.some(w => w.code === 'ingresos_declarados'));
  const c2 = rules.coherence({ title: 't', executive_summary: 's', team_roles_required: [{ role_title: 'a' }], timeline_milestones: [] }, { project_type: 'social' });
  ok('coherencia: proyecto social no pide modelo de ingresos', !c2.warnings.some(w => w.code === 'sin_ingresos'));
  ok('coherencia: plan sin título no publica', !rules.coherence({ executive_summary: 's', team_roles_required: [{ role_title: 'a' }] }, {}).ok);
  // --- aportacion (ficha v10)
  const t = b => { const c = rules.contribution(b, {}); return c ? c.cuota_fija_eur + '/' + c.variable_pct : 'null'; };
  ok('aportación: hasta 50.000 EUR = 500, 0 %', t(50000) === '500/0');
  ok('aportación: 50.001 EUR = 500, 2 %', t(50001) === '500/2');
  ok('aportación: 500.000 EUR = 1000, 2 %', t(500000) === '1000/2');
  ok('aportación: 1.000.000 EUR = 1500, 1,5 %', t(1000000) === '1500/1.5');
  ok('aportación: 2.000.000 EUR = 2000, 1 %', t(2000000) === '2000/1');
  ok('aportación: 10.000.000 EUR = 2500, 0,5 %', t(10000000) === '2500/0.5');
  ok('aportación: más de 10 M = 3000, 0,25 %', t(10000001) === '3000/0.25');
  ok('aportación: pionero paga el 50 % de la fija', rules.contribution(80000, { pioneer: true }).cuota_fija_eur === 250);
  ok('aportación: sin presupuesto no se inventa', rules.contribution(null) === null && rules.contribution('abc') === null);
  // --- visibilidad
  const L = (vis, v, st) => rules.accessLevel({ visibility: vis, plan_status: st || 'recruiting' }, v);
  ok('visibilidad: resumen para socios', L('members_summary', {}) === 'summary');
  ok('visibilidad: invitado ve completo', L('members_summary', { isInvited: true }) === 'full');
  ok('visibilidad: solo invitados oculta a los demás', L('invited_only', {}) === 'none');
  ok('visibilidad: reservado oculto a socios', L('reserved', {}) === 'none' && L('reserved', { isAdmin: true }) === 'full');
  ok('visibilidad: borrador oculto a todos menos promotor', L('public_plan', {}, 'draft') === 'none' && L('public_plan', { isProposer: true }, 'draft') === 'full');
  ok('visibilidad: valor desconocido cae a resumen', rules.normalizeVisibility('everyone') === 'members_summary');
  // --- sectores
  const cs = rules.constrainRoleSectors(fakePlan('s'), ['automotriz']);
  ok('sectores: la IA no mete Agricultura si no se eligió', cs.team_roles_required.every(r => !r.preferred_sectors.some(x => /agricultura/i.test(x))));
  // --- ficha
  const f = rules.cleanFicha({ project_type: 'hack', modalidad: 'x', confidencialidad_aceptada: 'true', presupuesto_eur: -5 });
  ok('ficha: un conflicto no declarado sigue sin declarar tras guardar', rules.cleanFicha(rules.cleanFicha({})).conflicto_interes.respondido === false);
  ok('ficha: valores no válidos se normalizan', f.project_type === 'empresarial' && f.modalidad === 'publicar_idea' && f.confidencialidad_aceptada === false && f.presupuesto_eur === null);
  // --- export / import
  ok('importar: binario rechazado', exporter.kindOf(Buffer.from([0, 1, 2, 3, 4, 5]), 'x.bin') === null);
  ok('importar: texto aceptado', exporter.kindOf(Buffer.from('hola mundo'), 'a.txt') === 'txt');
  const md = exporter.toMarkdown({ plan_json: rules.recalcPlan(fakePlan('m')).plan, visibility: 'reserved', plan_status: 'draft', title: 'x' }, {});
  ok('exportar: markdown lleva título e hitos', /# Puente de talento m/.test(md) && /## Hitos/.test(md));
}

function sourceTests() {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/unified-chamber/projects.js'), 'utf8');
  const pub = src.slice(src.indexOf("router.post('/:id/publish'"), src.indexOf("// POST /:id/close-recruitment"));
  ok('fuente: publicar no inserta invitaciones', pub.length > 100 && !/INSERT INTO project_invitations/.test(pub));
  const im = src.slice(src.indexOf("router.post('/:id/invite-matches'"), src.indexOf("router.post('/:id/invite-member'"));
  const iPreview = im.indexOf('if (!sendMode)'), iInsert = im.indexOf('INSERT INTO project_invitations');
  ok('fuente: invite-matches solo escribe en modo envío', iPreview > 0 && iInsert > iPreview);
  ok('fuente: rules no toca la base ni la red', !/sequelize|require\('http|fetch\(/.test(fs.readFileSync(path.join(__dirname, '../src/routes/unified-chamber/lib/p2b-rules.js'), 'utf8')));
}

async function main() {
  await pureTests();
  sourceTests();

  const app = await startApp();
  const API = app.base + '/' + TEST_SLUG + '/api';
  const { signToken } = require('../src/routes/unified-chamber/lib/shared');
  let chamberId;
  const tok = {};
  const call = async (who, method, p, body, raw) => {
    const headers = { Authorization: 'Bearer ' + tok[who] };
    let payload;
    if (raw) payload = raw; else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const r = await fetch(API + p, { method, headers, body: payload });
    const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) { j = { _raw: text }; }
    return [r.status, j, text];
  };
  const q = (sql, rep) => sequelize.query(sql, { replacements: Object.assign({ c: chamberId }, rep || {}), type: QueryTypes.SELECT });

  try {
    await sequelize.query(`DELETE FROM chambers WHERE slug = :s`, { replacements: { s: TEST_SLUG } });
    const [ch] = await sequelize.query(
      `INSERT INTO chambers (slug, name, primary_language, country, status, contact_email, theme_config)
       VALUES (:s, 'SIT P2B', 'es', 'Spain', 'active', 'sit@example.com', '{"p2b_ficha":true,"require_admin_validation":true}'::jsonb) RETURNING id`,
      { replacements: { s: TEST_SLUG }, type: QueryTypes.SELECT });
    chamberId = ch.id;
    const mk = async (key, extra) => {
      const e = Object.assign({ level: 'member', bio: '', sector: 'tecnologia', country: 'Spain' }, extra || {});
      const [m] = await q(`INSERT INTO members (chamber_id, email, password_hash, first_name, last_name, access_level, status, trust_score, bio, sector, country)
        VALUES (:c, :e, 'x', :fn, 'Prueba', :lvl, 'active', 0.8, :bio, :sec, :cty) RETURNING id`,
        { e: key + '@sit-p2b.test', fn: key, lvl: e.level, bio: e.bio, sec: e.sector, cty: e.country });
      tok[key] = signToken({ member_id: m.id, chamber_id: chamberId, chamber_slug: TEST_SLUG, email: key + '@sit-p2b.test', access_level: e.level });
      return m.id;
    };
    const P = await mk('promotor');
    const A = await mk('admin', { level: 'admin_global' });
    const O = await mk('outsider');
    const C1 = await mk('cand1', { bio: 'Experta en formacion profesional de automocion', sector: 'automotriz' });
    const C2 = await mk('cand2', { bio: 'ventas b2b en Mexico', country: 'Mexico' });

    // ---------------- borrador
    let raw;
    let [s, j] = await call('promotor', 'POST', '/projects/draft', {
      vision: 'Queremos un puente de talento entre talleres de automoción de España y jóvenes técnicos de México, con formación dual.',
      sectors: ['automotriz'], countries: ['Spain', 'Mexico'], budget_tier: 'small', visibility: 'invited_only',
      ficha: { project_type: 'empresarial', presupuesto_eur: 80000, confidencialidad_aceptada: true },
    });
    ok('borrador creado', s === 201 && j.success, s + ' ' + JSON.stringify(j).slice(0, 200));
    const pid = j.data.project_id;
    const plan0 = j.data.plan_json;
    ok('borrador: guarda la visión original', plan0.__origen && /puente de talento/.test(plan0.__origen.vision));
    ok('borrador: perfiles sin Agricultura', plan0.team_roles_required.every(r => !r.preferred_sectors.some(x => /agricultura/i.test(x))));
    ok('borrador: TAM marcado como estimación de la IA', /Estimación de la IA/.test(plan0.problem_market.basis || ''));
    let [row] = await q(`SELECT visibility, ficha FROM projects WHERE chamber_id = :c AND id = :p`, { p: pid });
    ok('borrador: visibilidad elegida guardada', row.visibility === 'invited_only');
    ok('borrador: ficha en su columna', row.ficha && row.ficha.presupuesto_eur === 80000);

    [s, j] = await call('promotor', 'POST', '/projects/draft', {
      vision: 'Un programa social de formación para jóvenes sin empleo en barrios de Madrid, con mentores de la red.',
      sectors: ['educacion'], countries: ['Spain'], budget_tier: 'small', ficha: { project_type: 'social' } });
    ok('borrador social: sin modelo de ingresos ni TAM', j.success && !j.data.plan_json.revenue_model && j.data.plan_json.problem_market.tam_usd === undefined);
    const socialId = j.data.project_id;
    ok('idioma: el generador recibe "es" en una cámara hispana', LAST_LANG === 'es');
    FAKE_ENGLISH = true;
    const callsBefore = GEN_CALLS;
    const [{ n: nBefore }] = await q(`SELECT COUNT(*)::int AS n FROM projects WHERE chamber_id = :c`);
    [s, j] = await call('promotor', 'POST', '/projects/draft', { vision: 'Un plan cualquiera con suficiente texto para pasar la longitud mínima exigida.', sectors: ['educacion'], countries: ['Spain'], budget_tier: 'small' });
    FAKE_ENGLISH = false;
    const [{ n: nAfter }] = await q(`SELECT COUNT(*)::int AS n FROM projects WHERE chamber_id = :c`);
    ok('idioma: un plan en inglés se reintenta una vez y no se guarda', s === 502 && j.code === 'plan_no_en_espanol' && GEN_CALLS === callsBefore + 2 && nAfter === nBefore, s + ' ' + JSON.stringify(j));
    [s, j] = await call('outsider', 'GET', '/projects/999999999');
    ok('idioma: los errores del servidor salen en español', s === 404 && /Proyecto no encontrado/.test(j.error));

    // ---------------- editar: el titulo y el resumen deben llegar a la lista (fallo P0)
    const edited = JSON.parse(JSON.stringify(plan0));
    edited.title = 'Título editado por el promotor';
    edited.executive_summary = 'Resumen editado por el promotor';
    edited.__origen = { vision: 'manipulada' };
    [s, j] = await call('promotor', 'PUT', `/projects/${pid}/plan`, { plan_json: edited });
    ok('editar plan: 200', s === 200 && j.success, JSON.stringify(j).slice(0, 200));
    [row] = await q(`SELECT title, description, plan_json FROM projects WHERE chamber_id = :c AND id = :p`, { p: pid });
    ok('editar plan: el título llega a la columna', row.title === 'Título editado por el promotor');
    ok('editar plan: el resumen llega a la columna', row.description === 'Resumen editado por el promotor');
    ok('editar plan: la visión original no la cambia el editor', /puente de talento/.test(row.plan_json.__origen.vision));
    ok('editar plan: devuelve revisión de coherencia', j.coherence && j.coherence.errors.some(e => e.code === 'riesgo_sin_mitigacion'));
    [s] = await call('outsider', 'PUT', `/projects/${pid}/plan`, { plan_json: edited });
    ok('editar plan: otro socio no puede', s === 403);

    // ---------------- publicar: bloqueado mientras haya un riesgo sin mitigacion
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/publish`, { visibility: 'members_summary' });
    ok('publicar: bloqueado por riesgo sin mitigación', s === 400 && j.code === 'incoherente');
    edited.risks[0].mitigation = 'Acuerdos previos con talleres';
    edited.go_to_market.phases[1].duration_months = 18;
    [s, j] = await call('promotor', 'PUT', `/projects/${pid}/plan`, { plan_json: edited, autosave: true });
    ok('autoguardado en borrador', s === 200 && j.success);
    ok('editar plan: hitos recalculados al cambiar la duración', j.changes && j.changes.length > 0 && j.plan_json.timeline_milestones.every(m => m.month <= 24));
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/publish`, { visibility: 'invited_only' });
    ok('publicar: 200 tras corregir', s === 200 && j.success, JSON.stringify(j).slice(0, 200));
    let [inv] = await q(`SELECT COUNT(*)::int AS n FROM project_invitations WHERE chamber_id = :c AND project_id = :p`, { p: pid });
    ok('publicar: CERO invitaciones enviadas', inv.n === 0);
    [row] = await q(`SELECT title, visibility, plan_status FROM projects WHERE chamber_id = :c AND id = :p`, { p: pid });
    ok('publicar: conserva el título editado', row.title === 'Título editado por el promotor');
    ok('publicar: aplica la visibilidad elegida', row.visibility === 'invited_only');

    // ---------------- visibilidad "solo invitados"
    [s, j] = await call('outsider', 'GET', `/projects/${pid}`);
    ok('solo invitados: un socio de fuera recibe 404', s === 404);
    [s, j] = await call('outsider', 'GET', `/projects?limit=100`);
    ok('solo invitados: no aparece en la lista de fuera', s === 200 && !j.data.projects.some(x => x.id === pid));
    [s, j] = await call('outsider', 'GET', `/projects/${pid}/export`);
    ok('solo invitados: no se puede exportar desde fuera', s === 404);

    // ---------------- la IA propone; el promotor decide
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/invite-matches`, { top_n: 5 });
    ok('match: por defecto es solo una propuesta', s === 200 && j.data.mode === 'preview' && j.data.invitations_created === 0);
    const proposed = j.data.by_role.flatMap(r => r.candidates.map(c => c.member_id));
    ok('match: propone candidatos', proposed.includes(C1));
    ok('match: nunca se propone al promotor', !proposed.includes(P));
    [inv] = await q(`SELECT COUNT(*)::int AS n FROM project_invitations WHERE chamber_id = :c AND project_id = :p`, { p: pid });
    ok('match: la propuesta no escribe invitaciones', inv.n === 0);
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/invite-matches`, { mode: 'send', selections: [] });
    ok('match: enviar sin elegir a nadie se rechaza', s === 400);
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/invite-matches`, { mode: 'send', selections: [
      { member_id: C1, role_index: 0 }, { member_id: P, role_index: 0 }, { member_id: 999999999, role_index: 1 }, { member_id: C2, role_index: 7 } ] });
    ok('match: solo se invita a quien se eligió y es válido', s === 200 && j.data.invitations_created === 1, JSON.stringify(j).slice(0, 200));
    [s] = await call('outsider', 'POST', `/projects/${pid}/invite-matches`, { mode: 'send', selections: [{ member_id: O, role_index: 0 }] });
    ok('match: otro socio no puede invitar', s === 403);

    [s, j] = await call('cand1', 'GET', `/projects/${pid}`);
    ok('solo invitados: el invitado ve el plan completo', s === 200 && j.data.plan_json && Array.isArray(j.data.plan_json.team_roles_required));

    // ---------------- resumen para socios
    await q(`UPDATE projects SET visibility = 'members_summary' WHERE chamber_id = :c AND id = :p`, { p: pid });
    [s, j] = await call('outsider', 'GET', `/projects/${pid}`);
    ok('resumen: el socio ve título y resumen', s === 200 && j.data.is_summary && j.data.plan_json.executive_summary);
    ok('resumen: el socio no ve los perfiles ni el presupuesto', !j.data.plan_json.team_roles_required && !j.data.plan_json.budget_breakdown && !j.data.team);
    [s, j] = await call('outsider', 'GET', `/projects?limit=100`);
    const inList = j.data.projects.find(x => x.id === pid);
    ok('resumen: en la lista va sin el plan completo', inList && inList.is_summary && !inList.plan_json.team_roles_required);
    ok('resumen: en la lista no van presupuesto, Monte Carlo ni puntaje', inList && inList.budget_est === undefined && inList.monte_carlo_result === undefined && inList.irs_score === undefined);
    [s] = await call('outsider', 'GET', `/projects/${pid}/plan-versions`);
    ok('versiones: un socio con solo resumen no ve el historial', s === 404);
    [s] = await call('outsider', 'GET', `/projects/${socialId}/plan-versions`);
    ok('versiones: el historial de un borrador es solo del promotor', s === 404);
    [s, j] = await call('promotor', 'PUT', `/projects/${pid}`, { title: null });
    [row] = await q(`SELECT plan_json FROM projects WHERE chamber_id = :c AND id = :p`, { p: pid });
    ok('editar título vacío no borra el plan', row.plan_json && Array.isArray(row.plan_json.team_roles_required));
    [s] = await call('outsider', 'POST', `/projects/${pid}/request-join`, { role_index: 0 });
    ok('resumen: un socio puede pedir entrar', s === 201);
    [s, j] = await call('outsider', 'GET', `/projects/${pid}`);
    ok('resumen: pedir entrar NO abre el plan completo', s === 200 && j.data.is_summary);
    const [selfInv] = await q(`SELECT id FROM project_invitations WHERE chamber_id = :c AND project_id = :p AND member_id = :m`, { p: pid, m: O });
    [s] = await call('outsider', 'POST', `/projects/${pid}/invitations/${selfInv.id}/respond`, { action: 'accept' });
    ok('resumen: no se acepta la propia solicitud', s === 403);
    await q(`DELETE FROM project_invitations WHERE chamber_id = :c AND id = :i`, { i: selfInv.id });
    [s] = await call('promotor', 'PUT', `/projects/${pid}`, { visibility: 'everyone' });
    ok('visibilidad: valor inventado rechazado', s === 400);
    await q(`UPDATE projects SET visibility = 'reserved' WHERE chamber_id = :c AND id = :p`, { p: pid });
    [s] = await call('outsider', 'GET', `/projects/${pid}`);
    ok('reservado: oculto a los socios', s === 404);
    [s] = await call('outsider', 'POST', `/projects/${pid}/request-join`, { role_index: 0 });
    ok('reservado: no se puede pedir entrar', s === 404);
    [s] = await call('outsider', 'POST', `/projects/${pid}/join`, {});
    ok('reservado: no se puede unir directamente', s === 403);
    [s, j] = await call('admin', 'GET', `/projects/${pid}`);
    ok('reservado: la administración lo ve', s === 200 && j.data.plan_json && j.data.plan_json.team_roles_required);
    [s, j] = await call('cand1', 'GET', `/projects/${pid}`);
    ok('reservado: la persona invitada ve el plan para decidir', s === 200 && j.data.plan_json && j.data.plan_json.team_roles_required);

    // ---------------- editar tras publicar: queda en el historial
    const [{ n: v0 }] = await q(`SELECT COUNT(*)::int AS n FROM project_plan_versions WHERE chamber_id = :c AND project_id = :p`, { p: pid });
    edited.executive_summary = 'Resumen corregido durante la convocatoria';
    [s, j] = await call('promotor', 'PUT', `/projects/${pid}/plan`, { plan_json: edited, reason: 'Ajuste del resumen' });
    ok('tras publicar: se puede editar', s === 200 && j.versioned === true);
    const [{ n: v1 }] = await q(`SELECT COUNT(*)::int AS n FROM project_plan_versions WHERE chamber_id = :c AND project_id = :p`, { p: pid });
    ok('tras publicar: la versión anterior queda guardada', v1 === v0 + 1);
    [s] = await call('promotor', 'PUT', `/projects/${pid}/plan`, { plan_json: edited, autosave: true });
    ok('tras publicar: no hay autoguardado silencioso', s === 400);
    const reordered = JSON.parse(JSON.stringify(edited));
    reordered.team_roles_required = [reordered.team_roles_required[1], reordered.team_roles_required[0]];
    [s, j] = await call('promotor', 'PUT', `/projects/${pid}/plan`, { plan_json: reordered });
    ok('tras publicar: no se reordena un perfil con invitaciones', s === 409 && j.code === 'perfiles_en_uso');
    const removed = JSON.parse(JSON.stringify(edited)); removed.team_roles_required = [];
    [s] = await call('promotor', 'PUT', `/projects/${pid}/plan`, { plan_json: removed });
    ok('tras publicar: no se borran los perfiles', s === 400 || s === 409);
    [s] = await call('promotor', 'POST', `/projects/${pid}/regenerate`, {});
    ok('regenerar: no en un plan publicado', s === 400);

    // ---------------- regenerar el borrador social (max 3)
    const before = GEN_CALLS;
    for (let i = 0; i < 3; i++) [s, j] = await call('promotor', 'POST', `/projects/${socialId}/regenerate`, { vision: 'Programa social de formación con mentores voluntarios de la red en barrios de Madrid, versión ' + i });
    ok('regenerar: tres veces', s === 200 && j.data.restantes === 0 && GEN_CALLS === before + 3);
    ok('regenerar: sigue sin ingresos al ser social', !j.data.plan_json.revenue_model);
    [s, j] = await call('promotor', 'POST', `/projects/${socialId}/regenerate`, {});
    ok('regenerar: el cuarto intento se rechaza', s === 409 && j.code === 'max_regeneraciones' && GEN_CALLS === before + 3);
    const [{ n: sv }] = await q(`SELECT COUNT(*)::int AS n FROM project_plan_versions WHERE chamber_id = :c AND project_id = :p`, { p: socialId });
    ok('regenerar: cada plan anterior queda en el historial', sv === 3);
    [s] = await call('admin', 'POST', `/projects/${socialId}/validate`, { approved: true });
    ok('validar: no se valida un borrador', s === 400, String(s));
    [s] = await call('outsider', 'POST', `/projects/${socialId}/regenerate`, {});
    ok('regenerar: otro socio no puede', s === 403);

    // ---------------- requisitos antes de firmar
    await q(`INSERT INTO project_members (chamber_id, project_id, member_id, role, role_index, joined_at) VALUES (:c, :p, :m, 'collaborator', 0, NOW())`, { p: pid, m: C1 });
    await q(`UPDATE projects SET plan_status = 'pending_signoff', recruitment_closed_at = NOW() WHERE chamber_id = :c AND id = :p`, { p: pid });
    [s, j] = await call('promotor', 'GET', `/projects/${pid}/readiness`);
    ok('requisitos: lista visible al promotor', s === 200 && Array.isArray(j.data.items), s + JSON.stringify(j).slice(0,300));
    ok('requisitos: falta conflicto de interés y validación', j.data.blockers.includes('conflicto') && j.data.blockers.includes('validacion'), JSON.stringify(j.data.items));
    ok('requisitos: equipo imprescindible cubierto', j.data.items.find(i => i.key === 'equipo').ok === true);
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/signoff`, { typed_name: 'Promotor Prueba', agreed: true });
    ok('firmar: bloqueado con requisitos pendientes', s === 409 && j.code === 'requisitos_pendientes');
    let [{ n: sig }] = await q(`SELECT COUNT(*)::int AS n FROM project_signoffs WHERE chamber_id = :c AND project_id = :p`, { p: pid });
    ok('firmar: no se guardó ninguna firma', sig === 0);
    [s, j] = await call('outsider', 'GET', `/projects/${pid}/readiness`);
    ok('requisitos: un socio de fuera no los ve', s === 404);

    [s] = await call('promotor', 'PUT', `/projects/${pid}/ficha`, { ficha: { project_type: 'empresarial', presupuesto_eur: 80000,
      confidencialidad_aceptada: true, exencion_aceptada: true, conflicto_interes: { respondido: true, tiene: false } } });
    ok('ficha: el promotor la completa', s === 200);
    [s] = await call('outsider', 'PUT', `/projects/${pid}/ficha`, { ficha: {} });
    ok('ficha: otro socio no puede', s === 403);

    [s] = await call('promotor', 'POST', `/projects/${pid}/validate`, { approved: true });
    ok('validar: el promotor no puede validarse', s === 404 || s === 403);
    [s] = await call('outsider', 'POST', `/projects/${pid}/validate`, { approved: true });
    ok('validar: un socio normal no puede', s === 404);
    [s] = await call('admin', 'POST', `/projects/${pid}/validate`, { approved: false });
    ok('validar: denegar exige motivo', s === 400);
    [s, j] = await call('admin', 'POST', `/projects/${pid}/validate`, { approved: true, note: 'Identidad y sanciones revisadas' });
    ok('validar: la administración valida', s === 200 && j.data.admin_validated_at);
    await call('promotor', 'PUT', `/projects/${pid}/ficha`, { ficha: { project_type: 'empresarial', presupuesto_eur: 90000,
      confidencialidad_aceptada: true, exencion_aceptada: true, conflicto_interes: { respondido: true, tiene: false } } });
    [s, j] = await call('promotor', 'GET', `/projects/${pid}/readiness`);
    ok('validar: cambiar la ficha después anula la validación', j.data.blockers.includes('validacion'));
    [s] = await call('admin', 'POST', `/projects/${pid}/validate`, { approved: true, note: 'Revisado de nuevo' });
    [s, j] = await call('promotor', 'GET', `/projects/${pid}/readiness`);
    ok('requisitos: completos tras ficha y validación', j.data.ready === true, JSON.stringify(j.data.blockers));
    ok('requisitos: aportación calculada de la ficha', j.data.contribution && j.data.contribution.cuota_fija_eur === 500 && j.data.contribution.variable_pct === 2);
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/signoff`, { typed_name: 'Promotor Prueba', agreed: true });
    ok('firmar: ahora sí', s === 200 && j.data.signed);

    // ---------------- exportar e importar
    [s, j, raw] = await call('promotor', 'GET', `/projects/${pid}/export`);
    ok('exportar: markdown para el promotor', s === 200 && /# Título editado por el promotor/.test(raw));
    [s, j] = await call('promotor', 'GET', `/projects/${pid}/export?format=json`);
    ok('exportar: json sin el campo interno de cálculo', s === 200 && j.plan && j.plan.__calc === undefined);
    var fd = new FormData(); fd.append('file', new Blob([Buffer.from('Visión importada desde un documento de texto.')]), 'idea.txt');
    [s, j] = await call('promotor', 'POST', `/projects/import-text`, null, fd);
    ok('importar: texto de un documento', s === 200 && /Visión importada/.test(j.data.text));
    fd = new FormData(); fd.append('file', new Blob([Buffer.from([0, 255, 0, 1, 2, 3, 4, 5, 6])]), 'x.exe');
    [s] = await call('promotor', 'POST', `/projects/import-text`, null, fd);
    ok('importar: un binario se rechaza', s === 415);

    // ---------------- archivos en el espacio de trabajo
    fd = new FormData(); fd.append('file', new Blob([Buffer.from('Acta de la reunión')]), 'acta.txt'); fd.append('title', 'Acta');
    [s, j] = await call('promotor', 'POST', `/projects/${pid}/workspace/documents/upload`, null, fd);
    ok('workspace: subir un archivo', s === 201 && j.data.uploaded && /documents\/\d+\/file/.test(j.data.file_url), JSON.stringify(j).slice(0, 200));
    const docUrl = j.data && j.data.file_url;
    [s, j, raw] = await call('cand1', 'GET', `/projects/${pid}/workspace/${docUrl}`);
    ok('workspace: el equipo lo descarga', s === 200 && /Acta de la reunión/.test(raw));
    [s] = await call('outsider', 'GET', `/projects/${pid}/workspace/${docUrl}`);
    ok('workspace: alguien de fuera no lo descarga', s === 403);
    [s] = await call('promotor', 'POST', `/projects/${pid}/workspace/documents`, { title: 'malo', file_url: 'javascript:alert(1)' });
    ok('workspace: un enlace javascript: se rechaza', s === 400);
  } finally {
    if (chamberId) {
      for (const t of ['project_document_files', 'project_documents', 'project_signoffs', 'project_plan_versions', 'project_invitations',
        'project_members', 'project_messages', 'project_meetings']) {
        try { await sequelize.query(`DELETE FROM ${t} WHERE chamber_id = :c`, { replacements: { c: chamberId } }); } catch (_) {}
      }
      try { await sequelize.query(`DELETE FROM projects WHERE chamber_id = :c`, { replacements: { c: chamberId } }); } catch (_) {}
      try { await sequelize.query(`DELETE FROM members WHERE chamber_id = :c`, { replacements: { c: chamberId } }); } catch (_) {}
      await sequelize.query(`DELETE FROM chambers WHERE id = :c`, { replacements: { c: chamberId } });
    }
    app.srv.close();
    await sequelize.close();
    console.log(`\n${pass}/${pass + fail} passed${fail ? ' -- ' + fail + ' FAILED' : ''}`);
    console.log('No cubierto: una llamada real al modelo (el generador es falso), el navegador y la camara cv-105 real.');
    process.exit(fail ? 1 : 0);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
