/**
 * Prueba de navegador del flujo P2B (HISPANOTEC dic-2026).
 *
 *   node scripts/test-p2b-hispanotec-ui.js [--shots=/ruta]
 *
 * Abre el panel real (public/dashboard/index.html) contra el router real, con
 * una camara de prueba (cv-99003) que crea y borra, y un generador de planes
 * falso. Recorre: nuevo proyecto (ficha) -> editor en español con revision de
 * coherencia -> publicar eligiendo visibilidad -> candidatos que NO se invitan
 * solos -> enviar solo a los marcados. A 1440 y 390 px. Sin puppeteer, avisa.
 */
'use strict';
require('dotenv').config();
process.env.ANTHROPIC_ENABLED_CAMARAVIRTUAL = 'true';
if (!process.env.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = 'sit-fake-key-not-used';
const path = require('path');
const express = require('express');
const { Sequelize, QueryTypes } = require('sequelize');
let puppeteer;
try { puppeteer = require('puppeteer'); } catch (e) { console.log('SKIP: puppeteer no instalado; la prueba de navegador NO se ejecutó.'); process.exit(0); }

const sequelize = new Sequelize(process.env.CRM_DATABASE_URL || process.env.DATABASE_URL, {
  dialect: 'postgres', dialectOptions: { ssl: { require: true, rejectUnauthorized: false } }, logging: false });
const SLUG = 'cv-99003';
const SHOTS = (process.argv.find(a => a.startsWith('--shots=')) || '').slice(8) || null;
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (x ? '  ' + x : '')); } };

const realGen = require('../chamber-template/lib/plan-generator');
require.cache[require.resolve('../chamber-template/lib/plan-generator')].exports = Object.assign({}, realGen, {
  generatePlan: async () => ({ usage: {}, plan: {
    title: 'Puente de talento', executive_summary: 'Resumen de la IA',
    problem_market: { problem_statement: 'p', tam_usd: 1000000, sam_usd: 500000, som_usd: 20000, target_segments: ['a'] },
    solution: { description: 's', key_differentiators: ['d'], tech_stack_or_methodology: ['m'] },
    go_to_market: { phases: [{ name: 'Piloto', duration_months: 6, activities: ['x'] }], channel_strategy: 'c', regional_priorities: [] },
    revenue_model: { pricing_tiers: [{ name: 'Básico', price_usd: 100, period: 'monthly' }], year1_revenue_estimate_usd: 1000, year3_revenue_estimate_usd: 2000 },
    team_roles_required: [{ role_title: 'Formador', responsibilities: ['r'], required_skills: ['formacion profesional'], preferred_sectors: ['Agricultura'], preferred_regions: ['Spain'], commitment_pct: 50, must_have: true }],
    budget_breakdown: [{ category: 'Personal', amount_usd: 1000, phase: 'Piloto' }],
    timeline_milestones: [{ month: 3, milestone: 'Inicio', deliverable: 'd' }],
    risks: [{ risk: 'Poca demanda', likelihood: 'medium', mitigation: '' }],
    success_kpis: [{ kpi: 'Colocaciones', target: '20 en el mes 36', measurement_period: 'mensual' }],
  } }),
});

async function main() {
  const { resolveChamberFromSlug } = require('../chamber-template/lib/chamber-resolver');
  const router = require('../src/routes/unified-chamber');
  const { signToken } = require('../src/routes/unified-chamber/lib/shared');
  const app = express();
  app.use(express.json());
  app.get('/' + SLUG + '/dashboard/', (req, res) => res.sendFile(path.join(__dirname, '../public/dashboard/index.html')));
  app.use('/:chamber_slug(cv-[0-9]+|vc-[0-9]+)/api', resolveChamberFromSlug, router);
  const srv = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = 'http://127.0.0.1:' + srv.address().port;
  let chamberId, browser;
  const q = (sql, rep) => sequelize.query(sql, { replacements: Object.assign({ c: chamberId }, rep || {}), type: QueryTypes.SELECT });
  try {
    await sequelize.query(`DELETE FROM chambers WHERE slug = :s`, { replacements: { s: SLUG } });
    const [ch] = await sequelize.query(`INSERT INTO chambers (slug, name, primary_language, country, status, contact_email, theme_config)
      VALUES (:s, 'SIT UI', 'es', 'Spain', 'active', 'ui@example.com', '{"p2b_ficha":true,"require_admin_validation":true}'::jsonb) RETURNING id`,
      { replacements: { s: SLUG }, type: QueryTypes.SELECT });
    chamberId = ch.id;
    const [P] = await q(`INSERT INTO members (chamber_id, email, password_hash, first_name, last_name, access_level, status, trust_score, sector, country)
      VALUES (:c, 'p@ui.test', 'x', 'Paula', 'Promotora', 'member', 'active', 0.8, 'automotriz', 'Spain') RETURNING id`);
    const [C] = await q(`INSERT INTO members (chamber_id, email, password_hash, first_name, last_name, access_level, status, trust_score, sector, country, bio)
      VALUES (:c, 'c@ui.test', 'x', 'Carla', 'Candidata', 'member', 'active', 0.8, 'automotriz', 'Spain', 'formacion profesional') RETURNING id`);
    const token = signToken({ member_id: P.id, chamber_id: chamberId, chamber_slug: SLUG, email: 'p@ui.test', access_level: 'member' });

    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
    for (const width of [1440, 390]) {
      const page = await browser.newPage();
      await page.setViewport({ width, height: 900 });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.evaluateOnNewDocument((k, t) => localStorage.setItem(k, t), 'cv_' + SLUG + '_token', token);
      await page.goto(base + '/' + SLUG + '/dashboard/', { waitUntil: 'networkidle0' });
      await page.evaluate(() => { const n = document.querySelector('[data-page="projects"]'); if (n) n.click(); });
      await page.waitForSelector('#newProjectBtn', { timeout: 15000 });
      await page.click('#newProjectBtn');
      await page.waitForSelector('#newProjForm');
      const formText = await page.$eval('#newProjForm', f => f.textContent);
      const visibleLabels = await page.$$eval('#newProjForm label', ls => ls.filter(l => l.offsetParent !== null).length);
      ok(width + ': las etiquetas del asistente se ven', visibleLabels > 10, String(visibleLabels));
      ok(width + ': el asistente está en español con tildes', /Visión/.test(formText) && /Qué pides/.test(formText) && /Conflicto de interés/.test(formText));
      ok(width + ': países agrupados hispanos / destinos', /Territorios hispanos/.test(formText) && /Destinos no hispanos/.test(formText));
      ok(width + ': sectores nuevos (Automoción, Robótica)', /Automoción/.test(formText) && /Robótica/.test(formText));
      ok(width + ': ningún sector viene marcado', await page.$$eval('input[name="np_sectors"]:checked', a => a.length) === 0);
      await page.type('textarea[name="vision"]', 'Puente de talento entre talleres de automoción de España y jóvenes técnicos de México con formación dual.');
      await page.evaluate(() => {
        document.querySelector('input[name="confidencialidad"]').click();
        document.querySelector('input[name="np_sectors"][value="automotriz"]').click();
        document.querySelector('input[name="conflicto"][value="no"]').click();
      });
      await page.click('#generateBtn');
      await page.waitForFunction(() => /Editor del plan de negocio/.test(document.body.innerText), { timeout: 20000 });
      await page.waitForFunction(() => document.getElementById('planCoh') && document.getElementById('planCoh').innerText.length > 5, { timeout: 15000 });
      const ed = await page.evaluate(() => document.querySelector('#modalContent').innerText);
      ok(width + ': editor en español', /Guardar borrador/.test(ed) && /Publicar plan/.test(ed) && !/Business Plan Editor/.test(ed));
      ok(width + ': la visión original se ve en el editor', /Visión original del promotor/.test(ed));
      ok(width + ': la revisión marca el riesgo sin mitigación', /no tiene mitigación/.test(ed));
      ok(width + ': avisa del indicador fuera de plazo', /mes 36/.test(ed));
      ok(width + ': clientes por nivel para calcular ingresos', /Clientes año 1/.test(ed));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `p2b-editor-${width}.png`) });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      ok(width + ': sin desplazamiento horizontal', !overflow);
      // Escribir la mitigacion -> guardado automatico
      await page.evaluate(() => { const el = document.querySelector('[data-pe-path="risks.0.mitigation"]'); el.value = 'Acuerdos con talleres'; el.dispatchEvent(new Event('input')); });
      await page.waitForFunction(() => /Guardado automáticamente/.test((document.getElementById('peAutoState') || {}).innerText || ''), { timeout: 15000 });
      ok(width + ': guardado automático', true);
      await page.click('#publishPlanBtn');
      await page.waitForSelector('input[name="pubVis"]', { timeout: 10000 });
      ok(width + ': publicar pide la visibilidad', await page.$$eval('input[name="pubVis"]', a => a.length) === 4);
      const pubText = await page.evaluate(() => document.querySelector('#modalContent').innerText);
      ok(width + ': publicar dice que no se invita a nadie', /No se envía ninguna invitación/.test(pubText));
      await page.click('#pubGoBtn');
      await page.waitForFunction(() => /Candidatos propuestos por la IA/.test(document.body.innerText) && document.querySelector('.candPick, #candLaterBtn'), { timeout: 15000 });
      const [{ n: inv0 }] = await q(`SELECT COUNT(*)::int AS n FROM project_invitations WHERE chamber_id = :c`);
      ok(width + ': tras publicar no hay invitaciones', inv0 === 0);
      ok(width + ': la candidata aparece propuesta', await page.$$eval('.candPick', a => a.length) >= 1);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `p2b-candidatos-${width}.png`) });
      page.on('dialog', d => d.accept());
      await page.evaluate(() => document.querySelector('.candPick').click());
      await page.click('#candSendBtn');
      await page.waitForFunction(() => /Invitaciones enviadas: 1/.test(document.body.innerText), { timeout: 15000 });
      const [{ n: inv1 }] = await q(`SELECT COUNT(*)::int AS n FROM project_invitations WHERE chamber_id = :c AND member_id = :m`, { m: C.id });
      ok(width + ': solo se invitó a la marcada', inv1 === 1);
      const [row] = await q(`SELECT title, visibility FROM projects WHERE chamber_id = :c ORDER BY id DESC LIMIT 1`);
      ok(width + ': visibilidad por defecto = resumen para socios', row.visibility === 'members_summary');
      ok(width + ': sin errores de JavaScript', errors.length === 0, errors.join(' | '));
      await q(`DELETE FROM project_invitations WHERE chamber_id = :c`);
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    if (chamberId) {
      for (const t of ['project_invitations', 'project_plan_versions', 'project_members']) { try { await sequelize.query(`DELETE FROM ${t} WHERE chamber_id = :c`, { replacements: { c: chamberId } }); } catch (_) {} }
      try { await sequelize.query(`DELETE FROM projects WHERE chamber_id = :c`, { replacements: { c: chamberId } }); } catch (_) {}
      try { await sequelize.query(`DELETE FROM members WHERE chamber_id = :c`, { replacements: { c: chamberId } }); } catch (_) {}
      await sequelize.query(`DELETE FROM chambers WHERE id = :c`, { replacements: { c: chamberId } });
    }
    srv.close(); await sequelize.close();
    console.log(`\n${pass}/${pass + fail} passed${fail ? ' -- ' + fail + ' FAILED' : ''}`);
    process.exit(fail ? 1 : 0);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
