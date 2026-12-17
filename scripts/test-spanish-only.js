/**
 * Regla: las cámaras hispanas (HISPANOTEC cv-105 y toda cámara con
 * primary_language 'es') están 100 % en español, también para socios nuevos.
 *
 *   node scripts/test-spanish-only.js
 *
 * Falla si:
 *  - un mensaje del servidor en inglés no tiene traducción (y entonces el
 *    socio vería el genérico en vez de un mensaje útil);
 *  - algo en inglés puede salir sin traducir hacia una cámara hispana;
 *  - el panel en español (public/dashboard/index.html) o las páginas de
 *    entrada contienen texto visible en inglés;
 *  - el generador de planes deja de pedir el plan en español;
 *  - cv-105 deja de estar marcada como cámara en español.
 * Sin claves externas. La comprobación de cv-105 es solo lectura.
 */
'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const R = p => path.join(__dirname, '..', p);
const es = require('../src/routes/unified-chamber/lib/es-messages');
const rules = require('../src/routes/unified-chamber/lib/p2b-rules');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (x ? '\n     ' + x : '')); } };

// ---------------------------------------------------------------- servidor
const dir = R('src/routes/unified-chamber');
const files = fs.readdirSync(dir).filter(f => /^[a-z-]+\.js$/.test(f)).map(f => path.join(dir, f))
  .concat(fs.readdirSync(path.join(dir, 'lib')).filter(f => /^[a-z0-9-]+\.js$/.test(f)).map(f => path.join(dir, 'lib', f)));
const missing = [];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/(?:error|message)\s*:\s*(['`])((?:(?!\1)[^\\]|\\.)*)\1/g)) {
    let t = m[2];
    if (!/[a-z]/i.test(t) || !es.looksEnglish(t.replace(/\$\{[^}]*\}/g, 'x'))) continue;
    // Las plantillas se prueban con un valor de ejemplo.
    const sample = t.replace(/\$\{[^}]*status[^}]*\}/g, 'recruiting').replace(/\$\{[^}]*\}/g, '3');
    if (!es.hasTranslation(sample)) missing.push(path.basename(f) + ': ' + t);
  }
}
ok('cada mensaje del servidor en inglés tiene traducción al español', missing.length === 0, missing.join('\n     '));

ok('un mensaje inglés desconocido nunca sale en inglés', !es.looksEnglish(es.translate('Something unexpected failed for this user')));
ok('una plantilla se traduce con su estado', es.translate('Cannot close from status: draft') === 'No se puede cerrar en estado borrador.');
ok('un mensaje en español no se toca', es.translate('Proyecto no encontrado') === 'Proyecto no encontrado');

function runMw(lang, body) {
  let out; const res = { json: b => { out = b; return b; } };
  es.middleware({ chamber: { primary_language: lang } }, res, () => {});
  res.json(body); return out;
}
ok('cámara hispana: el error sale en español', runMw('es', { success: false, error: 'Project not found' }).error === 'Proyecto no encontrado.');
ok('cámara hispana: data.message también', runMw('es', { success: true, data: { message: 'Plan amended. All signatures invalidated.' } }).data.message.startsWith('Plan enmendado'));
ok('cámara en inglés: no se traduce', runMw('en', { success: false, error: 'Project not found' }).error === 'Project not found');
ok('el middleware va antes de todas las rutas', (() => { const s = fs.readFileSync(R('src/routes/unified-chamber/index.js'), 'utf8'); const i = s.indexOf("es-messages').middleware"); return i > 0 && i < s.indexOf("router.use('/directorio'"); })());

// ---------------------------------------------------------------- IA
const gen = fs.readFileSync(R('chamber-template/lib/plan-generator.js'), 'utf8');
ok('el generador de planes pide el texto en español', /language === 'es'/.test(gen) && /neutral Spanish/.test(gen));
const pj = fs.readFileSync(R('src/routes/unified-chamber/projects.js'), 'utf8');
ok('borrador y regeneración pasan por la comprobación de idioma', (pj.match(/await generateInLanguage\(req/g) || []).length === 2 && !/await planGenerator\.generatePlan\(/.test(pj.replace(/async function generateInLanguage[\s\S]*?\n}\n/, '')));
ok('el puntaje IRS y la verificación escriben el motivo en español', ['lib/project-irs-scorer.js', 'lib/trust-verifier.js'].every(f => /Write "reason" in neutral Spanish/.test(fs.readFileSync(path.join(dir, f), 'utf8'))));
const engPlan = { title: 'Talent bridge for the automotive sector', executive_summary: 'We will build a training program for young technicians and the workshops that need them.', team_roles_required: [{ role_title: 'Training lead for the program', responsibilities: ['Design the curriculum and the schedule'] }] };
const esPlan = { title: 'Puente de talento para la automoción', executive_summary: 'Vamos a crear un programa de formación para jóvenes técnicos y los talleres que los necesitan.', team_roles_required: [{ role_title: 'Responsable de la formación', responsibilities: ['Diseñar el temario y el calendario'] }] };
ok('detecta un plan escrito en inglés', rules.englishShare(engPlan).share > 0.5);
ok('acepta un plan escrito en español', rules.englishShare(esPlan).share === 0);

// ---------------------------------------------------------------- panel y páginas
const EN = /\b(the|your|you|loading|please|click|failed|yet|members?|projects?|invitations?|save|cancel|submit|delete|close|back|signed|team|status|search|profile|new|create|edit|view|send|join|none|select|upload|download|message|meeting|role|task|tasks|milestone|milestones|owner|amendment|warning|nothing|matches|match|bid|score|and|with|for|not)\b/gi;
const ESW = /\b(el|la|los|las|de|del|que|un|una|para|con|por|tu|tus|es|est[aá]|en|y|o|se|sin|al|su|sus|mi|aqu[ií]|a[uú]n|todav[ií]a|socios?|proyectos?|plan|equipo|perfil(es)?|roles|coinciden)\b|[áéíóúñ¿¡]/gi;
const ENT = { aacute:'á', eacute:'é', iacute:'í', oacute:'ó', uacute:'ú', ntilde:'ñ', Aacute:'Á', Eacute:'É', Iacute:'Í', Oacute:'Ó', Uacute:'Ú', Ntilde:'Ñ', iquest:'¿', iexcl:'¡', uuml:'ü' };
const dec = t => t.replace(/&([a-zA-Z]+);/g, (m, k) => ENT[k] || ' ').replace(/&#?[a-z0-9]+;/gi, ' ');
// Español sin tildes ("Camara", "sesion"): también se marca.
const NOACC = /\b(camara|camaras|sesion|contrasena|busqueda|busquedas|informacion|validacion|pagina|aun|todavia|exito|guia|configuracion|conexion|direccion|telefono|ubicacion|accion|evaluacion|ejecucion|creacion|descripcion|reunion|version|invitacion|cotizacion|membresia|electronico)\b/i;
const isEn = t => { const e = (t.match(EN) || []).length, s2 = (t.match(ESW) || []).length; return (e > 0 && e >= s2) || NOACC.test(t); };
const ALLOW = /^(Monte Carlo|IRS|P2B|AI Score|Stripe|WordPress|LinkedIn|Zoom|Google Meet|PDF|Word|Excel|PowerPoint|Trinidad and Tobago|Puerto Rico|CamaraVirtual\.app|Camara Virtual|HISPANOTEC|Digit2AI|Marketing|Retail|Legal|RFQ|TAM|SAM|SOM|KPI|DM|SHA-256|email|e-mail)$/i;
function visibleEnglish(file) {
  const s = fs.readFileSync(R(file), 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  const scriptless = s.replace(/<script[\s\S]*?<\/script>/g, '');
  const out = new Set();
  // Texto de la página fuera de los scripts.
  for (const m of scriptless.matchAll(/>([^<>]{2,})</g)) { const t = m[1].trim(); if (t && isEn(dec(t)) && !ALLOW.test(t)) out.add(t.slice(0, 80)); }
  for (const m of scriptless.matchAll(/(?:placeholder|title|aria-label|alt)="([^"]{2,})"/g)) if (isEn(dec(m[1]))) out.add(m[1].slice(0, 80));
  // Textos dentro de los scripts que acaban en pantalla.
  const scripts = [...s.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1].replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');
  for (const m of scripts.matchAll(/(['`])((?:(?!\1)[^\\\n]|\\.){3,})\1/g)) {
    const raw = m[2];
    if (/^[\w.\-\/#:?=&%[\]$, ]*$/.test(raw) && !/ /.test(raw)) continue;            // ids, rutas, claves
    if (/getElementById|querySelector|addEventListener|apiFetch|function|=>|\bvar\b|\breturn\b|esc\(|\.join\(|\.href|\.download|toLocale|^\s*\+|\+\s*$|escribe la clave/.test(raw)) continue;
    const t = raw.replace(/<[^>]*>/g, ' ').replace(/^[^<>]*>/, ' ').replace(/<[^>]*$/, ' ').replace(/\b[\w-]+="[^"]*"?/g, ' ').replace(/\b[\w-]+="?$/g, ' ').replace(/'\s*\+[^+]*\+\s*'/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || ALLOW.test(t) || !isEn(dec(t))) continue;
    if (/^(GET|POST|PUT|DELETE|PATCH)$/.test(t) || /\b(px|rgba?|var\(--|solid|flex|grid|inline|block|none;)/.test(t)) continue;
    if (!/[a-z]{3,}/i.test(t)) continue;
    out.add(t.slice(0, 80));
  }
  return [...out];
}
for (const page of ['public/dashboard/index.html', 'public/chamber-landing/index.html', 'public/signup-member/index.html', 'public/guide/index.html', 'public/hispanotec/directorio.html']) {
  if (!fs.existsSync(R(page))) { ok(page + ' existe', false); continue; }
  const found = visibleEnglish(page);
  ok(page + ': sin texto visible en inglés', found.length === 0, found.length + ' textos: ' + found.slice(0, 25).join(' | '));
}

// ---------------------------------------------------------------- cv-105
const app = fs.readFileSync(R('src/app.js'), 'utf8');
ok('las páginas en inglés solo se sirven a cámaras en inglés', (app.match(/primary_language === 'en' \? 'en\.html' : 'index\.html'/g) || []).length >= 5);
ok('el idioma de la cámara no se puede cambiar desde la administración', /const allowed = \['name', 'contact_email', 'contact_phone', 'logo_url', 'country'\]/.test(fs.readFileSync(path.join(dir, 'core.js'), 'utf8')));

(async () => {
  try {
    const { Sequelize, QueryTypes } = require('sequelize');
    const sq = new Sequelize(process.env.CRM_DATABASE_URL || process.env.DATABASE_URL, { dialect: 'postgres', dialectOptions: { ssl: { require: true, rejectUnauthorized: false } }, logging: false });
    const [c] = await sq.query(`SELECT primary_language FROM chambers WHERE slug = 'cv-105'`, { type: QueryTypes.SELECT });
    ok('cv-105 está marcada como cámara en español', c && c.primary_language === 'es');
    await sq.close();
  } catch (e) { console.log('SKIP cv-105 en base de datos: ' + e.message); }
  console.log(`\n${pass}/${pass + fail} passed${fail ? ' -- ' + fail + ' FAILED' : ''}`);
  process.exit(fail ? 1 : 0);
})();
