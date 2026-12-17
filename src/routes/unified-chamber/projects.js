/**
 * Unified projects + invitations + meetings + signoff + plan-versions router.
 * Mounted under /:chamber_slug/api -- all queries scoped by req.chamber_id.
 *
 * Ported from chamber-template/routes/projects.js to unified schema (single
 * `projects`, `project_invitations`, `project_signoffs`, etc. tables with
 * chamber_id FK).
 */
const express = require('express');
const crypto = require('crypto');
const { sequelize, QueryTypes, jwt, JWT_SECRET, authMiddleware, isSuperadmin } = require('./lib/shared');
const { scoreMember } = require('./lib/scoring');
const { runCascade, maybeAutoClose } = require('./lib/p2b-cascade');
const { autoInitWorkspaceFromPlan } = require('./lib/workspace-init');
const planGenerator = require('../../../chamber-template/lib/plan-generator');
const ical = require('../../../chamber-template/lib/ical');

const rules = require('./lib/p2b-rules');

const router = express.Router();
const LIFECYCLE_PHASES = ['proposal', 'analysis', 'team', 'resources', 'execution', 'completed'];
const ADMIN_LEVELS = ['superadmin', 'admin_global', 'admin_regional'];
const MAX_REGENERATIONS = 3;

// ---------------------------------------------------------------------
// Esquema adicional (idempotente, una vez por proceso). La ficha vive en su
// propia columna: es una declaracion del promotor, no contenido del plan, asi
// que editarla no cambia el hash que firma el equipo.
// ---------------------------------------------------------------------
let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      // Se mira antes de alterar: un ALTER aunque no haga nada toma un
      // bloqueo exclusivo sobre projects y haria cola tras cualquier consulta larga.
      const want = { ficha: 'JSONB', admin_validated_at: 'TIMESTAMPTZ', admin_validated_by: 'INTEGER', admin_validation_note: 'TEXT' };
      const have = await sequelize.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'projects' AND column_name IN (:cols)`,
        { replacements: { cols: Object.keys(want) }, type: QueryTypes.SELECT }
      );
      const present = new Set(have.map(r => r.column_name));
      for (const [col, type] of Object.entries(want)) {
        if (!present.has(col)) await sequelize.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS ${col} ${type}`);
      }
    })().catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}
router.use((req, res, next) => { ensureSchema().then(() => next(), next); });

// Reglas de la camara (theme_config): ficha obligatoria y validacion por la
// administracion antes de firmar. HISPANOTEC (cv-105) las tiene por defecto.
async function chamberRules(chamberId) {
  const [ch] = await sequelize.query(
    `SELECT slug, theme_config FROM chambers WHERE id = :c`,
    { replacements: { c: chamberId }, type: QueryTypes.SELECT }
  );
  const tc = (ch && ch.theme_config) || {};
  const isHispanotec = ch && ch.slug === 'cv-105';
  return {
    requireFicha: tc.p2b_ficha !== undefined ? !!tc.p2b_ficha : !!isHispanotec,
    requireAdminValidation: tc.require_admin_validation !== undefined ? !!tc.require_admin_validation : !!isHispanotec,
  };
}

async function viewerContext(req, project) {
  const [m] = await sequelize.query(
    `SELECT access_level FROM members WHERE chamber_id = :c AND id = :m`,
    { replacements: { c: req.chamber_id, m: req.member.id }, type: QueryTypes.SELECT }
  );
  const lvl = m && m.access_level;
  const [pm] = await sequelize.query(
    `SELECT 1 FROM project_members WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
    { replacements: { c: req.chamber_id, p: project.id, m: req.member.id }, type: QueryTypes.SELECT }
  );
  const [inv] = await sequelize.query(
    // Solo cuenta una invitacion emitida por otra persona (promotor o camara).
    // Una auto-candidatura no abre un proyecto oculto.
    `SELECT 1 FROM project_invitations WHERE chamber_id = :c AND project_id = :p AND member_id = :m
       AND invited_by_member_id IS NOT NULL AND invited_by_member_id <> :m AND status IN ('pending', 'accepted')`,
    { replacements: { c: req.chamber_id, p: project.id, m: req.member.id }, type: QueryTypes.SELECT }
  );
  return {
    isSuperadmin: lvl === 'superadmin',
    isAdmin: ADMIN_LEVELS.includes(lvl),
    isProposer: project.proposer_member_id === req.member.id,
    isParticipant: !!pm,
    isInvited: !!inv,
  };
}

async function fillStatusOf(chamberId, project) {
  const members = await sequelize.query(
    `SELECT pm.role_index, pm.member_id, m.first_name, m.last_name
     FROM project_members pm JOIN members m ON m.id = pm.member_id
     WHERE pm.chamber_id = :c AND pm.project_id = :p`,
    { replacements: { c: chamberId, p: project.id }, type: QueryTypes.SELECT }
  );
  const roles = (project.plan_json && project.plan_json.team_roles_required) || [];
  return roles.map((role, idx) => {
    const filled = members.filter(pm => pm.role_index === idx);
    return {
      role_index: idx, role_title: role.role_title, must_have: !!role.must_have,
      filled_count: filled.length,
      filled_by: filled.map(f => ({ member_id: f.member_id, name: `${f.first_name} ${f.last_name}` })),
    };
  });
}

async function readinessOf(chamberId, project) {
  const cr = await chamberRules(chamberId);
  const fillStatus = await fillStatusOf(chamberId, project);
  let meetingHeld = false;
  try {
    const [mt] = await sequelize.query(
      `SELECT 1 FROM project_meetings WHERE chamber_id = :c AND project_id = :p AND scheduled_at < NOW() LIMIT 1`,
      { replacements: { c: chamberId, p: project.id }, type: QueryTypes.SELECT }
    );
    meetingHeld = !!mt;
  } catch (_) { /* tabla de reuniones ausente: se informa como no celebrada */ }
  return rules.readiness(project, {
    fillStatus, requireFicha: cr.requireFicha,
    requireAdminValidation: cr.requireAdminValidation,
    adminValidatedAt: project.admin_validated_at, meetingHeld,
  });
}

// Un cambio en el plan o en la ficha despues de validar anula la validacion:
// la camara valido otra cosa.
async function clearValidation(chamberId, project, memberId, what) {
  if (!project.admin_validated_at) return false;
  await sequelize.query(
    `UPDATE projects SET admin_validated_at = NULL, admin_validated_by = NULL,
            admin_validation_note = :n WHERE chamber_id = :c AND id = :id`,
    { replacements: { c: chamberId, id: project.id, n: `Validación retirada automáticamente: ${what} cambió después de validarse.` } }
  );
  try {
    await sequelize.query(
      `INSERT INTO project_messages (chamber_id, project_id, member_id, body, created_at) VALUES (:c, :p, :m, :b, NOW())`,
      { replacements: { c: chamberId, p: project.id, m: memberId, b: `[SISTEMA] ${what} cambió después de la validación de la cámara. Hay que volver a validarlo.` } }
    );
  } catch (_) { /* sin tabla de mensajes */ }
  return true;
}

// Durante la convocatoria hay invitaciones y miembros apuntando a perfiles por
// su posicion. Borrar o reordenar esos perfiles los dejaria apuntando a otro.
async function roleChangeProblem(chamberId, project, newPlan) {
  const used = await sequelize.query(
    `SELECT DISTINCT role_index FROM project_invitations WHERE chamber_id = :c AND project_id = :p AND role_index IS NOT NULL
     UNION SELECT DISTINCT role_index FROM project_members WHERE chamber_id = :c AND project_id = :p AND role_index IS NOT NULL`,
    { replacements: { c: chamberId, p: project.id }, type: QueryTypes.SELECT }
  );
  const oldRoles = (project.plan_json && project.plan_json.team_roles_required) || [];
  const newRoles = (newPlan && newPlan.team_roles_required) || [];
  const norm = t => String(t || '').trim().toLowerCase();
  for (const { role_index: ri } of used) {
    if (ri >= newRoles.length) return `El perfil "${(oldRoles[ri] || {}).role_title || ri + 1}" tiene invitaciones o miembros: no se puede borrar.`;
    const oldT = norm((oldRoles[ri] || {}).role_title), newT = norm(newRoles[ri].role_title);
    if (oldT && oldT !== newT && newRoles.some((r, j) => j !== ri && norm(r.role_title) === oldT)) {
      return `El perfil "${(oldRoles[ri] || {}).role_title}" tiene invitaciones o miembros: no se puede cambiar de posición.`;
    }
  }
  return null;
}

async function snapshotPlan(chamberId, project, memberId, reason) {
  const h = crypto.createHash('sha256').update(JSON.stringify(project.plan_json || {})).digest('hex');
  await sequelize.query(
    `INSERT INTO project_plan_versions
     (chamber_id, project_id, plan_json, plan_version_hash, created_by_member_id, amendment_reason, created_at)
     VALUES (:c, :p, :pj, :h, :m, :r, NOW())`,
    { replacements: { c: chamberId, p: project.id, pj: JSON.stringify(project.plan_json || {}), h, m: memberId, r: reason } }
  );
}

// Lo que la IA no puede decidir por el promotor: el tipo de proyecto quita
// mercado e ingresos a los proyectos que no son empresariales, y los perfiles
// no reciben sectores que el promotor no eligio.
function shapeGeneratedPlan(plan, ficha, sectorsArr) {
  if (!plan || typeof plan !== 'object') return plan;
  if (sectorsArr && sectorsArr.length) plan.sectors = sectorsArr;
  rules.constrainRoleSectors(plan, sectorsArr);
  if (!rules.isBusiness(ficha)) {
    delete plan.revenue_model;
    if (plan.problem_market) { delete plan.problem_market.tam_usd; delete plan.problem_market.sam_usd; delete plan.problem_market.som_usd; }
  } else if (plan.problem_market) {
    plan.problem_market.basis = 'Estimación de la IA a partir de la visión. No cita fuentes: el promotor debe confirmarla o sustituirla.';
  }
  return rules.recalcPlan(plan).plan;
}

function chamberLanguage(req) { return (req.chamber && req.chamber.primary_language) === 'en' ? 'en' : 'es'; }

// Genera el plan en el idioma de la camara. En una camara hispana, si la IA
// devuelve el plan en ingles se repite una vez; si sigue en ingles, no se
// guarda y se dice (nunca se entrega un plan en ingles a un socio hispano).
async function generateInLanguage(req, args) {
  const language = chamberLanguage(req);
  let out = await planGenerator.generatePlan({ ...args, language });
  if (language !== 'es') return out;
  if (rules.englishShare(out.plan).share > 0.2) {
    out = await planGenerator.generatePlan({ ...args, language,
      vision: args.vision + '\n\n(IMPORTANTE: responde con todo el texto en español.)'.slice(0, 1500 + 60) });
    if (rules.englishShare(out.plan).share > 0.2) {
      const e = new Error('plan_not_spanish'); e.code = 'PLAN_NOT_SPANISH'; throw e;
    }
  }
  return out;
}

function plannerSectorText(sectorsArr, ficha) {
  const base = sectorsArr.length ? sectorsArr.join(', ') : 'general';
  const t = rules.projectType(ficha);
  if (t === 'empresarial') return base;
  return `${base}. Tipo de proyecto: ${rules.PROJECT_TYPES[t].label} (sin ánimo de lucro: no incluyas tamaño de mercado ni modelo de ingresos).`;
}

// ---------------------------------------------------------------------
// Project invite "magic link" tokens (stateless, signed JWT -- no table).
// The board/proposer generates a link; any chamber member who opens it can
// join the project as a participant. Mirrors the self-contained token
// pattern used for member password-reset links.
// ---------------------------------------------------------------------
const INVITE_TOKEN_EXPIRY = '45d';
function signInviteToken(chamberId, projectId) {
  return jwt.sign(
    { chamber_id: chamberId, project_id: projectId, type: 'project_invite' },
    JWT_SECRET,
    { expiresIn: INVITE_TOKEN_EXPIRY }
  );
}
function verifyInviteToken(token, chamberId) {
  const d = jwt.verify(token, JWT_SECRET);
  if (d.type !== 'project_invite') throw new Error('Not a project invite token');
  if (chamberId != null && d.chamber_id !== chamberId) throw new Error('Token does not match this chamber');
  return d;
}

// =====================================================================
// LIST (with scope filter: mine | invited | open_rfq | all)
// =====================================================================
router.get('/', authMiddleware, async (req, res) => {
  try {
    const { status, sector, country, plan_status, scope, page = 1, limit = 20 } = req.query;
    const offset = (Math.max(1, parseInt(page)) - 1) * parseInt(limit);
    const conditions = ['p.chamber_id = :c'];
    const replacements = { c: req.chamber_id, current_member_id: req.member.id };

    if (status) { conditions.push('p.status = :status'); replacements.status = status; }
    if (sector) { conditions.push('p.sector = :sector'); replacements.sector = sector; }
    if (country) { conditions.push(':country = ANY(p.countries)'); replacements.country = country; }
    if (plan_status) { conditions.push('p.plan_status = :plan_status'); replacements.plan_status = plan_status; }

    if (scope === 'mine') {
      conditions.push('p.proposer_member_id = :current_member_id');
    } else if (scope === 'invited') {
      conditions.push(`(
        EXISTS (SELECT 1 FROM project_invitations i WHERE i.chamber_id = :c AND i.project_id = p.id AND i.member_id = :current_member_id)
        OR EXISTS (SELECT 1 FROM project_members pmx WHERE pmx.chamber_id = :c AND pmx.project_id = p.id AND pmx.member_id = :current_member_id)
      )`);
    } else if (scope === 'open_rfq') {
      conditions.push(`p.plan_status = 'recruiting'`);
      conditions.push(`p.recruitment_closed_at IS NULL`);
      conditions.push(`p.proposer_member_id != :current_member_id`);
      conditions.push(`NOT EXISTS (SELECT 1 FROM project_invitations i WHERE i.chamber_id = :c AND i.project_id = p.id AND i.member_id = :current_member_id)`);
      conditions.push(`NOT EXISTS (SELECT 1 FROM project_members pmx WHERE pmx.chamber_id = :c AND pmx.project_id = p.id AND pmx.member_id = :current_member_id)`);
    }

    const sa = await isSuperadmin(req.member.id, req.chamber_id);
    const [viewerRow] = await sequelize.query(
      `SELECT access_level FROM members WHERE chamber_id = :c AND id = :m`,
      { replacements: { c: req.chamber_id, m: req.member.id }, type: QueryTypes.SELECT }
    );
    const viewerIsAdmin = !!(viewerRow && ADMIN_LEVELS.includes(viewerRow.access_level));
    replacements.viewer_is_admin = viewerIsAdmin;

    conditions.push(`(
      p.visibility != 'archived'
      AND (p.plan_status NOT IN ('draft') OR p.proposer_member_id = :current_member_id)
    )`);
    // Visibilidad elegida por el promotor: "solo invitados" y "reservado" no
    // aparecen en la lista de quien no es del proyecto.
    conditions.push(`(
      p.visibility NOT IN ('invited_only', 'reserved')
      OR :viewer_is_admin
      OR p.proposer_member_id = :current_member_id
      OR EXISTS (SELECT 1 FROM project_members pmv WHERE pmv.chamber_id = :c AND pmv.project_id = p.id AND pmv.member_id = :current_member_id)
      OR EXISTS (SELECT 1 FROM project_invitations iv WHERE iv.chamber_id = :c AND iv.project_id = p.id AND iv.member_id = :current_member_id
                 AND iv.invited_by_member_id IS NOT NULL AND iv.invited_by_member_id <> :current_member_id AND iv.status IN ('pending', 'accepted'))
    )`);

    const where = 'WHERE ' + conditions.join(' AND ');
    const countResult = await sequelize.query(
      `SELECT COUNT(*) AS total FROM projects p ${where}`,
      { replacements, type: QueryTypes.SELECT }
    );
    const total = parseInt(countResult[0].total);
    const projects = await sequelize.query(
      `SELECT p.id, p.title, p.description, p.sector, p.countries, p.pilot_type,
              p.budget_min, p.budget_est, p.budget_max,
              p.timeline_min_months, p.timeline_est_months, p.timeline_max_months,
              p.status, p.plan_status, p.visibility, p.proposer_member_id,
              p.recruitment_deadline, p.recruitment_closed_at, p.recruitment_closed_by,
              p.monte_carlo_result,
              p.irs_score, p.irs_grade, p.irs_computed_at,
              p.created_at, p.updated_at,
              CASE
                WHEN p.visibility = 'participants_only' AND p.proposer_member_id != :current_member_id
                     AND NOT EXISTS (SELECT 1 FROM project_members pm
                                     WHERE pm.chamber_id = :c AND pm.project_id = p.id AND pm.member_id = :current_member_id)
                THEN NULL
                ELSE p.plan_json
              END AS plan_json,
              m.first_name || ' ' || m.last_name AS proposer_name,
              (p.proposer_member_id = :current_member_id) AS is_mine,
              EXISTS (SELECT 1 FROM project_members pm2 WHERE pm2.chamber_id = :c AND pm2.project_id = p.id AND pm2.member_id = :current_member_id) AS is_participant,
              EXISTS (SELECT 1 FROM project_invitations i2 WHERE i2.chamber_id = :c AND i2.project_id = p.id AND i2.member_id = :current_member_id) AS has_invite,
              EXISTS (SELECT 1 FROM project_invitations i3 WHERE i3.chamber_id = :c AND i3.project_id = p.id AND i3.member_id = :current_member_id
                      AND i3.invited_by_member_id IS NOT NULL AND i3.invited_by_member_id <> :current_member_id AND i3.status IN ('pending', 'accepted')) AS has_issued_invite
       FROM projects p LEFT JOIN members m ON m.id = p.proposer_member_id ${where}
       ORDER BY p.created_at DESC LIMIT :limit OFFSET :offset`,
      { replacements: { ...replacements, limit: parseInt(limit), offset }, type: QueryTypes.SELECT }
    );

    let viewerProfile = null;
    if (scope === 'open_rfq' && projects.length > 0) {
      const [vp] = await sequelize.query(
        `SELECT id, country, region_id, sector, sub_specialty, bio, company_name, trust_score
         FROM members WHERE chamber_id = :c AND id = :id`,
        { replacements: { c: req.chamber_id, id: req.member.id }, type: QueryTypes.SELECT }
      );
      viewerProfile = vp;
    }

    const enriched = projects.map(p0 => {
      const level = rules.accessLevel(p0, {
        isProposer: p0.is_mine, isParticipant: p0.is_participant, isInvited: p0.has_issued_invite, isAdmin: viewerIsAdmin || sa,
      });
      const fullPlan = p0.plan_json;
      // Un socio con acceso de resumen no recibe presupuesto, plazos, Monte
      // Carlo ni puntajes: solo lo que lleva summaryView.
      const p = level === 'summary'
        ? { ...rules.summaryView(p0), is_mine: p0.is_mine, is_participant: p0.is_participant, has_invite: p0.has_invite }
        : { ...p0 };
      const isStub = (p.visibility === 'participants_only' && p.plan_json === null && !sa);
      const planForMatch = fullPlan;
      let matched_roles = null;
      if (scope === 'open_rfq' && viewerProfile && planForMatch && Array.isArray(planForMatch.team_roles_required)) {
        matched_roles = planForMatch.team_roles_required
          .map((role, idx) => ({
            role_index: idx,
            role_title: role.role_title,
            must_have: !!role.must_have,
            commitment_pct: role.commitment_pct || null,
            required_skills: role.required_skills || [],
            score: scoreMember(viewerProfile, role)
          }))
          .filter(r => r.score >= 0.25)
          .sort((a, b) => b.score - a.score);
      }
      return { ...p, is_stub: isStub, matched_roles };
    });
    const finalProjects = scope === 'open_rfq'
      ? enriched.filter(p => p.matched_roles && p.matched_roles.length > 0)
      : enriched;

    return res.json({
      success: true,
      data: {
        projects: finalProjects,
        pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / parseInt(limit)) }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// CREATE (manual, non-AI)
// =====================================================================
router.post('/', authMiddleware, async (req, res) => {
  try {
    const { title, description, sector, countries, pilot_type, budget_min, budget_est, budget_max,
            timeline_min_months, timeline_est_months, timeline_max_months } = req.body;
    if (!title || !description || !sector) {
      return res.status(400).json({ success: false, error: 'title, description and sector are required' });
    }
    const countriesArray = Array.isArray(countries) ? countries : [];
    const countriesSql = countriesArray.length > 0
      ? `ARRAY[${countriesArray.map((_, i) => `:cc${i}`).join(',')}]::TEXT[]`
      : "ARRAY[]::TEXT[]";
    const cr = {}; countriesArray.forEach((c, i) => { cr[`cc${i}`] = c; });
    const result = await sequelize.query(
      `INSERT INTO projects
       (chamber_id, title, description, sector, countries, pilot_type,
        budget_min, budget_est, budget_max,
        timeline_min_months, timeline_est_months, timeline_max_months,
        status, proposer_member_id, created_at, updated_at)
       VALUES (:c, :title, :description, :sector, ${countriesSql}, :pilot_type,
               :budget_min, :budget_est, :budget_max,
               :timeline_min_months, :timeline_est_months, :timeline_max_months,
               'proposal', :proposer, NOW(), NOW())
       RETURNING *`,
      {
        replacements: {
          c: req.chamber_id, title, description, sector, pilot_type: pilot_type || null,
          budget_min: budget_min || null, budget_est: budget_est || null, budget_max: budget_max || null,
          timeline_min_months: timeline_min_months || null,
          timeline_est_months: timeline_est_months || null,
          timeline_max_months: timeline_max_months || null,
          proposer: req.member.id, ...cr
        },
        type: QueryTypes.SELECT
      }
    );
    return res.status(201).json({ success: true, data: result[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// AI plan draft generation (P2B Stage 0)
// =====================================================================
router.post('/draft', authMiddleware, async (req, res) => {
  try {
    const { vision, countries, budget_tier } = req.body;
    // Several sectors may be chosen. The column holds one (the first, the
    // primary); the full list travels in plan_json.sectors and to the planner.
    const sectorsArr = (Array.isArray(req.body.sectors) ? req.body.sectors : [req.body.sector])
      .map(x => String(x || '').trim()).filter(Boolean).slice(0, 10);
    const sector = sectorsArr[0] || null;
    if (!vision || vision.trim().length < 50) {
      return res.status(400).json({ success: false, error: 'La visión debe tener al menos 50 caracteres.' });
    }
    if (vision.length > 1500) {
      return res.status(400).json({ success: false, error: 'La visión debe tener menos de 1500 caracteres.' });
    }
    const ficha = rules.cleanFicha(req.body.ficha);
    const visibility = rules.normalizeVisibility(req.body.visibility, 'members_summary');

    require('../../config/anthropic-flags').assertAnthropic('camaravirtual'); // soft switch (chamber only; plan-generator is shared)
    const { plan: generated, usage } = await generateInLanguage(req, {
      vision: vision.trim(), sector: plannerSectorText(sectorsArr, ficha), countries, budget_tier
    });
    require('./lib/scoring').capRoleTargets(generated);
    const plan = shapeGeneratedPlan(generated, ficha, sectorsArr);
    // La vision original se guarda tal cual: el promotor puede volver a ella,
    // editarla y regenerar el plan (maximo 3 veces).
    plan.__origen = {
      vision: vision.trim(), sectors: sectorsArr,
      countries: Array.isArray(countries) ? countries : [], budget_tier: budget_tier || null,
      created_at: new Date().toISOString(),
    };
    plan.__regeneraciones = 0;

    const countriesArray = Array.isArray(countries) ? countries : [];
    const countriesSql = countriesArray.length > 0
      ? `ARRAY[${countriesArray.map((_, i) => `:cc${i}`).join(',')}]::TEXT[]`
      : "ARRAY[]::TEXT[]";
    const cr = {}; countriesArray.forEach((c, i) => { cr[`cc${i}`] = c; });
    const cols = rules.columnsFromPlan(plan);

    const result = await sequelize.query(
      `INSERT INTO projects
       (chamber_id, title, description, sector, countries, plan_json, plan_status, visibility,
        status, proposer_member_id, ficha, created_at, updated_at)
       VALUES (:c, :title, :description, :sector, ${countriesSql},
               :plan_json, 'draft', :visibility, 'proposal', :proposer, :ficha::jsonb, NOW(), NOW())
       RETURNING *`,
      {
        replacements: {
          c: req.chamber_id,
          title: cols.title || 'Proyecto sin título',
          description: cols.description || '',
          sector: sector || null,
          plan_json: JSON.stringify(plan),
          visibility,
          proposer: req.member.id,
          ficha: JSON.stringify(ficha),
          ...cr
        },
        type: QueryTypes.SELECT
      }
    );
    return res.status(201).json({ success: true, data: {
      project_id: result[0].id, plan_json: plan, ficha, visibility, usage,
      coherence: rules.coherence(plan, ficha),
    } });
  } catch (err) {
    return aiError(res, err, '[unified plan-draft]');
  }
});

// Errores del modelo en palabras del socio, no el cuerpo crudo de la API.
function aiError(res, err, tag) {
  console.error(tag, err.message);
  if (err.code === 'PLAN_NOT_SPANISH') {
    return res.status(502).json({ success: false, code: 'plan_no_en_espanol',
      error: 'La IA devolvió el plan en otro idioma. No se ha guardado. Vuelve a intentarlo.' });
  }
  if (err.code === 'ANTHROPIC_DISABLED') {
    return res.status(503).json({ success: false, code: 'ai_disabled',
      error: 'La generación de planes con IA está pausada en esta plataforma. Inténtalo más tarde o avisa al administrador.' });
  }
  if (/credit balance is too low|billing/i.test(String(err.message))) {
    return res.status(503).json({ success: false, code: 'ai_credit_exhausted',
      error: 'El asistente de IA no está disponible en este momento (la cuenta de IA de la plataforma no tiene saldo). Inténtalo de nuevo más tarde o avisa al administrador.' });
  }
  return res.status(500).json({ success: false, error: err.message });
}

// =====================================================================
// Importar texto de un documento (PDF, Word, PowerPoint, Excel, texto) para
// rellenar la vision. No guarda el archivo ni crea proyecto: devuelve texto.
// =====================================================================
const importUpload = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
router.post('/import-text', authMiddleware, (req, res, next) => {
  importUpload.single('file')(req, res, err => {
    if (err) return res.status(413).json({ success: false, error: 'El archivo supera 15 MB.' });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'Falta el archivo.' });
    const out = await require('./lib/p2b-export').extractText(req.file.buffer, req.file.originalname);
    return res.json({ success: true, data: out });
  } catch (err) {
    return res.status(err.status || 422).json({ success: false, error: err.status ? err.message : 'No se pudo leer el archivo.' });
  }
});

// =====================================================================
// Regenerar el plan desde la vision (borrador, solo el promotor, max 3).
// El plan anterior queda en el historial de versiones. La ficha no cambia.
// =====================================================================
router.post('/:id/regenerate', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Solo el promotor puede regenerar el plan' });
    }
    if (project.plan_status !== 'draft') {
      return res.status(400).json({ success: false, error: 'Solo se regenera un borrador. Un plan publicado se edita y queda en el historial.' });
    }
    const old = project.plan_json || {};
    const used = parseInt(old.__regeneraciones || 0, 10) || 0;
    if (used >= MAX_REGENERATIONS) {
      return res.status(409).json({ success: false, code: 'max_regeneraciones',
        error: `Ya se regeneró ${MAX_REGENERATIONS} veces. Edita el plan a mano.` });
    }
    const origen = old.__origen || {};
    const vision = String((req.body && req.body.vision) || origen.vision || '').trim();
    if (vision.length < 50 || vision.length > 1500) {
      return res.status(400).json({ success: false, error: 'La visión debe tener entre 50 y 1500 caracteres.' });
    }
    const sectorsArr = Array.isArray(origen.sectors) && origen.sectors.length
      ? origen.sectors : (old.sectors || (project.sector ? [project.sector] : []));
    const ficha = rules.cleanFicha(project.ficha);

    require('../../config/anthropic-flags').assertAnthropic('camaravirtual');
    const { plan: generated, usage } = await generateInLanguage(req, {
      vision, sector: plannerSectorText(sectorsArr, ficha),
      countries: origen.countries || project.countries || [], budget_tier: origen.budget_tier || null
    });
    require('./lib/scoring').capRoleTargets(generated);
    const plan = shapeGeneratedPlan(generated, ficha, sectorsArr);
    plan.__origen = { ...origen, vision, sectors: sectorsArr, vision_editada: vision !== origen.vision };
    plan.__regeneraciones = used + 1;

    await snapshotPlan(req.chamber_id, project, req.member.id, `Regeneración ${used + 1} de ${MAX_REGENERATIONS}`);
    const cols = rules.columnsFromPlan(plan);
    const [updated] = await sequelize.query(
      `UPDATE projects SET plan_json = :pj, title = COALESCE(:t, title), description = COALESCE(:d, description), updated_at = NOW()
       WHERE chamber_id = :c AND id = :id RETURNING *`,
      { replacements: { c: req.chamber_id, id: req.params.id, pj: JSON.stringify(plan), t: cols.title, d: cols.description }, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: {
      project: updated, plan_json: plan, usage,
      regeneraciones: plan.__regeneraciones, restantes: MAX_REGENERATIONS - plan.__regeneraciones,
      coherence: rules.coherence(plan, ficha),
    } });
  } catch (err) {
    return aiError(res, err, '[unified plan-regenerate]');
  }
});

// =====================================================================
// Persist a pre-computed AI Triage as a project (P2B Stage 0 -- triage flow)
//
// The triage verdict itself is produced by the SHARED agent at
//   POST /projects/api/v1/intake/public-triage-preview
// (the same TRIAGE_SYSTEM_PROMPT + claude-sonnet-4-6 engine that powers the
// "Run AI Triage" button on champion-teaser.html). The frontend runs that
// agent, shows the verdict, then POSTs the verdict here to save it. This
// endpoint does NOT call any LLM -- it only stores the result as a
// triage-kind plan_json so the project list + detail can render it.
// =====================================================================
router.post('/triage', authMiddleware, async (req, res) => {
  try {
    const { vision, sector, countries, budget_tier, triage } = req.body || {};
    if (!triage || typeof triage !== 'object' || !triage.verdict) {
      return res.status(400).json({ success: false, error: 'triage object (with verdict) is required' });
    }

    const countriesArray = Array.isArray(countries) ? countries.filter(Boolean) : [];
    const countriesSql = countriesArray.length > 0
      ? `ARRAY[${countriesArray.map((_, i) => `:cc${i}`).join(',')}]::TEXT[]`
      : "ARRAY[]::TEXT[]";
    const cr = {}; countriesArray.forEach((c, i) => { cr[`cc${i}`] = c; });

    const planJson = {
      __kind: 'triage',
      triage,
      source: {
        vision: vision || '',
        sector: sector || null,
        countries: countriesArray,
        budget_tier: budget_tier || null
      }
    };
    const title = String(triage.project_title_suggested || 'Proyecto sin titulo').slice(0, 200);
    const description = String(triage.problem_in_our_words || '').slice(0, 2000);

    const result = await sequelize.query(
      `INSERT INTO projects
       (chamber_id, title, description, sector, countries, plan_json, plan_status, visibility,
        status, proposer_member_id, created_at, updated_at)
       VALUES (:c, :title, :description, :sector, ${countriesSql},
               :plan_json, 'draft', 'public_plan', 'proposal', :proposer, NOW(), NOW())
       RETURNING *`,
      {
        replacements: {
          c: req.chamber_id,
          title,
          description,
          sector: sector || null,
          plan_json: JSON.stringify(planJson),
          proposer: req.member.id,
          ...cr
        },
        type: QueryTypes.SELECT
      }
    );
    return res.status(201).json({ success: true, data: { project_id: result[0].id, plan_json: planJson } });
  } catch (err) {
    console.error('[unified triage-draft]', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Magic-link invite: PUBLIC preview (no auth). Chamber-resolver still sets
// req.chamber_id. Returns just enough to render an invitation landing.
// Placed BEFORE /:id so the literal "invite" segment wins.
// =====================================================================
router.get('/invite/:token', async (req, res) => {
  try {
    let decoded;
    try { decoded = verifyInviteToken(req.params.token, req.chamber_id); }
    catch (e) { return res.status(400).json({ success: false, error: 'Enlace de invitacion invalido o expirado' }); }

    const [proj] = await sequelize.query(
      `SELECT p.id, p.title, p.sector, p.countries, p.description, p.plan_json, p.plan_status, p.status,
              m.first_name || ' ' || m.last_name AS proposer_name
       FROM projects p LEFT JOIN members m ON m.id = p.proposer_member_id
       WHERE p.chamber_id = :c AND p.id = :id`,
      { replacements: { c: req.chamber_id, id: decoded.project_id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });

    let triage = null;
    if (proj.plan_json && proj.plan_json.__kind === 'triage') triage = proj.plan_json.triage;
    return res.json({
      success: true,
      data: {
        project_id: proj.id, title: proj.title, sector: proj.sector, countries: proj.countries,
        description: proj.description, proposer_name: proj.proposer_name,
        plan_status: proj.plan_status, status: proj.status, triage
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Magic-link invite: ACCEPT (auth required). The logged-in member joins
// the project as a participant. Idempotent (owner / existing member -> ok).
// =====================================================================
router.post('/invite/:token/accept', authMiddleware, async (req, res) => {
  try {
    let decoded;
    try { decoded = verifyInviteToken(req.params.token, req.chamber_id); }
    catch (e) { return res.status(400).json({ success: false, error: 'Enlace de invitacion invalido o expirado' }); }
    const projectId = decoded.project_id;

    const [proj] = await sequelize.query(
      `SELECT id, proposer_member_id FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: projectId }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (proj.proposer_member_id === req.member.id) {
      return res.json({ success: true, data: { project_id: projectId, already: 'owner' } });
    }
    const existing = await sequelize.query(
      `SELECT id FROM project_members WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
      { replacements: { c: req.chamber_id, p: projectId, m: req.member.id }, type: QueryTypes.SELECT }
    );
    if (existing.length > 0) return res.json({ success: true, data: { project_id: projectId, already: 'member' } });

    await sequelize.query(
      `INSERT INTO project_members (chamber_id, project_id, member_id, role, joined_at)
       VALUES (:c, :p, :m, 'collaborator', NOW())`,
      { replacements: { c: req.chamber_id, p: projectId, m: req.member.id } }
    );
    return res.status(201).json({ success: true, data: { project_id: projectId, joined: true } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Generate (or re-issue) a project invite magic-link token. Proposer or
// admin only. Returns the raw token; the frontend builds the full URL.
// =====================================================================
router.get('/:id/invite-link', authMiddleware, async (req, res) => {
  try {
    const [proj] = await sequelize.query(
      `SELECT id, proposer_member_id, title FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    const isProposer = proj.proposer_member_id === req.member.id;
    const isAdmin = ['superadmin', 'admin_global', 'admin_regional'].includes(req.member.access_level);
    if (!isProposer && !isAdmin) {
      return res.status(403).json({ success: false, error: 'Solo el proponente o un administrador puede generar el enlace de invitacion' });
    }
    const token = signInviteToken(req.chamber_id, proj.id);
    return res.json({ success: true, data: { token, project_id: proj.id, title: proj.title } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// LIST invitations inbox (must be BEFORE /:id so /invitations doesn't match)
// =====================================================================
router.get('/invitations/inbox', authMiddleware, async (req, res) => {
  try {
    const inv = await sequelize.query(
      `SELECT i.*, p.title AS project_title, p.plan_status,
              m.first_name || ' ' || m.last_name AS invited_by_name
       FROM project_invitations i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN members m ON m.id = i.invited_by_member_id
       WHERE i.chamber_id = :c AND i.member_id = :me
       ORDER BY i.invited_at DESC`,
      { replacements: { c: req.chamber_id, me: req.member.id }, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: inv });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// GET single project (with team + fill_status + viewer role)
// =====================================================================
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    let projects = await sequelize.query(
      `SELECT p.*, m.first_name || ' ' || m.last_name AS proposer_name
       FROM projects p LEFT JOIN members m ON m.id = p.proposer_member_id
       WHERE p.chamber_id = :c AND p.id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (projects.length === 0) return res.status(404).json({ success: false, error: 'Project not found' });

    await maybeAutoClose(sequelize, req.chamber_id, projects[0]);
    projects = await sequelize.query(
      `SELECT p.*, m.first_name || ' ' || m.last_name AS proposer_name
       FROM projects p LEFT JOIN members m ON m.id = p.proposer_member_id
       WHERE p.chamber_id = :c AND p.id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    const project = projects[0];

    const vc = await viewerContext(req, project);
    const sa = vc.isSuperadmin;
    const isProposer = vc.isProposer;
    const isParticipant = vc.isParticipant;
    const level = rules.accessLevel(project, { ...vc, isAdmin: vc.isAdmin || sa });
    if (level === 'none' && project.plan_status !== 'draft') {
      return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    }
    if (level === 'summary') {
      return res.json({ success: true, data: {
        ...rules.summaryView(project),
        viewer_role: { is_superadmin: sa, is_proposer: false, is_participant: false, is_invited: vc.isInvited },
      } });
    }

    if (project.visibility === 'participants_only') {
      if (!isParticipant && !sa && !isProposer) {
        return res.json({
          success: true,
          data: {
            id: project.id, title: project.title, status: project.status,
            plan_status: project.plan_status, visibility: project.visibility,
            is_stub: true, participant_count: 0
          }
        });
      }
    }
    if (project.plan_status === 'draft' && !isProposer && !sa) {
      return res.status(403).json({ success: false, error: 'Draft is private to proposer' });
    }

    const members = await sequelize.query(
      `SELECT pm.*, m.first_name, m.last_name, m.email, m.country, m.sector, m.trust_score
       FROM project_members pm JOIN members m ON m.id = pm.member_id
       WHERE pm.chamber_id = :c AND pm.project_id = :id ORDER BY pm.joined_at ASC`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );

    let fill_status = null;
    if (project.plan_json && Array.isArray(project.plan_json.team_roles_required)) {
      fill_status = project.plan_json.team_roles_required.map((role, idx) => {
        const filled = members.filter(pm => pm.role_index === idx);
        return {
          role_index: idx,
          role_title: role.role_title,
          must_have: !!role.must_have,
          filled_count: filled.length,
          filled_by: filled.map(f => ({ member_id: f.member_id, name: `${f.first_name} ${f.last_name}` }))
        };
      });
    }

    const ficha = rules.cleanFicha(project.ficha);
    const extra = {};
    if (isProposer || vc.isAdmin || sa) {
      extra.coherence = rules.coherence(project.plan_json || {}, ficha);
      extra.contribution = rules.contribution(ficha.presupuesto_eur, {});
      extra.chamber_rules = await chamberRules(req.chamber_id);
    }
    return res.json({
      success: true,
      data: {
        ...project,
        ficha,
        ...extra,
        team: members,
        fill_status,
        viewer_role: { is_superadmin: sa, is_admin: vc.isAdmin, is_proposer: isProposer, is_participant: isParticipant, is_invited: vc.isInvited }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// UPDATE (proposer only)
// =====================================================================
router.put('/:id', authMiddleware, async (req, res) => {
  try {
    const projects = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (projects.length === 0) return res.status(404).json({ success: false, error: 'Project not found' });
    if (projects[0].proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the proposer can edit' });
    }

    const allowed = ['title', 'description', 'sector', 'pilot_type',
      'budget_min', 'budget_est', 'budget_max',
      'timeline_min_months', 'timeline_est_months', 'timeline_max_months'];
    const sets = []; const r = { c: req.chamber_id, id: req.params.id };
    for (const k of allowed) {
      if (k in req.body) { sets.push(`${k} = :${k}`); r[k] = req.body[k]; }
    }
    if ('visibility' in req.body) {
      if (!rules.CHOOSABLE_VISIBILITY.includes(req.body.visibility)) {
        return res.status(400).json({ success: false, error: 'Visibilidad no válida' });
      }
      if (['signed_off', 'executing', 'completed'].includes(projects[0].plan_status)) {
        return res.status(400).json({ success: false, error: 'Un proyecto firmado queda visible solo para su equipo.' });
      }
      sets.push('visibility = :visibility'); r.visibility = req.body.visibility;
    }
    // El titulo y el resumen viven en dos sitios (columna y plan): se escriben
    // juntos para que la lista y el plan nunca digan cosas distintas.
    const signed = ['signed_off', 'executing', 'completed'].includes(projects[0].plan_status);
    if (signed && ('title' in req.body || 'description' in req.body)) {
      return res.status(400).json({ success: false, error: 'El plan está firmado: el título y el resumen se cambian con una enmienda.' });
    }
    const hasText = k => (k in req.body) && typeof req.body[k] === 'string' && req.body[k].trim() !== '';
    if (projects[0].plan_json && !projects[0].plan_json.__kind) {
      let expr = `COALESCE(plan_json,'{}'::jsonb)`;
      if (hasText('title')) expr = `jsonb_set(${expr}, '{title}', to_jsonb(CAST(:title AS text)))`;
      if (hasText('description')) expr = `jsonb_set(${expr}, '{executive_summary}', to_jsonb(CAST(:description AS text)))`;
      if (hasText('title') || hasText('description')) sets.push(`plan_json = ${expr}`);
    }
    if (sets.length === 0) return res.status(400).json({ success: false, error: 'No fields to update' });
    sets.push('updated_at = NOW()');
    const result = await sequelize.query(
      `UPDATE projects SET ${sets.join(', ')} WHERE chamber_id = :c AND id = :id RETURNING *`,
      { replacements: r, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: result[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// PUT /:id/plan
// =====================================================================
router.put('/:id/plan', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Solo el promotor puede editar el plan' });
    }
    // Despues de publicar el plan sigue editable mientras dura la
    // convocatoria; cada cambio guarda la version anterior. Tras cerrar la
    // convocatoria, el cambio es una enmienda (invalida firmas).
    const editable = project.plan_status === 'draft' || project.plan_status === 'published'
      || (project.plan_status === 'recruiting' && !project.recruitment_closed_at);
    if (!editable) {
      return res.status(400).json({ success: false, error: `En estado ${project.plan_status} el plan se modifica con una enmienda.` });
    }
    const { plan_json } = req.body;
    const validation = planGenerator.validatePlan(plan_json);
    if (!validation.ok) return res.status(400).json({ success: false, error: validation.error });

    // Lo que no es del editor no lo cambia el editor: vision original y
    // contador de regeneraciones vienen siempre de la base.
    const incoming = JSON.parse(JSON.stringify(plan_json));
    const prev = project.plan_json || {};
    if (prev.__origen) incoming.__origen = prev.__origen; else delete incoming.__origen;
    incoming.__regeneraciones = prev.__regeneraciones || 0;
    if (prev.__calc && !incoming.__calc) incoming.__calc = prev.__calc;
    delete incoming.ficha;

    const { plan, changes } = rules.recalcPlan(incoming);
    const ficha = rules.cleanFicha(project.ficha);
    const cols = rules.columnsFromPlan(plan);

    const isAutosave = req.body.autosave === true;
    if (project.plan_status !== 'draft') {
      if (isAutosave) return res.status(400).json({ success: false, error: 'El guardado automático solo aplica al borrador.' });
      const roleProblem = await roleChangeProblem(req.chamber_id, project, plan);
      if (roleProblem) return res.status(409).json({ success: false, code: 'perfiles_en_uso', error: roleProblem });
      await snapshotPlan(req.chamber_id, project, req.member.id,
        String(req.body.reason || 'Edición del plan durante la convocatoria').slice(0, 500));
    }

    const [updated] = await sequelize.query(
      `UPDATE projects SET plan_json = :pj, title = COALESCE(:t, title), description = COALESCE(:d, description), updated_at = NOW()
       WHERE chamber_id = :c AND id = :id RETURNING *`,
      { replacements: { c: req.chamber_id, id: req.params.id, pj: JSON.stringify(plan), t: cols.title, d: cols.description }, type: QueryTypes.SELECT }
    );
    const validationCleared = JSON.stringify(prev) !== JSON.stringify(plan)
      ? await clearValidation(req.chamber_id, project, req.member.id, 'El plan') : false;
    return res.json({ success: true, data: updated, plan_json: plan, changes, coherence: rules.coherence(plan, ficha),
      versioned: project.plan_status !== 'draft', validation_cleared: validationCleared });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Ficha del proyecto (HISPANOTEC v10): lo que declara el promotor.
// Editable hasta que el equipo firma.
// =====================================================================
router.put('/:id/ficha', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT id, proposer_member_id, plan_status, plan_json, ficha, admin_validated_at FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Solo el promotor puede editar la ficha' });
    }
    if (['signed_off', 'executing', 'completed'].includes(project.plan_status)) {
      return res.status(400).json({ success: false, error: 'La ficha de un proyecto firmado ya no se modifica.' });
    }
    const ficha = rules.cleanFicha(req.body && req.body.ficha);
    const changed = JSON.stringify(rules.cleanFicha(project.ficha)) !== JSON.stringify(ficha);
    const [updated] = await sequelize.query(
      `UPDATE projects SET ficha = :f::jsonb, updated_at = NOW() WHERE chamber_id = :c AND id = :id RETURNING id, ficha`,
      { replacements: { c: req.chamber_id, id: req.params.id, f: JSON.stringify(ficha) }, type: QueryTypes.SELECT }
    );
    if (changed) await clearValidation(req.chamber_id, project, req.member.id, 'La ficha');
    return res.json({ success: true, data: {
      ficha: updated.ficha,
      contribution: rules.contribution(ficha.presupuesto_eur, {}),
      coherence: rules.coherence(project.plan_json || {}, ficha),
    } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Revision de coherencia sin guardar (el editor la pide al cambiar campos).
router.post('/:id/check', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT id, proposer_member_id, ficha FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Solo el promotor' });
    }
    const ficha = rules.cleanFicha(project.ficha);
    const { plan, changes } = rules.recalcPlan((req.body && req.body.plan_json) || {});
    return res.json({ success: true, data: { plan_json: plan, changes, coherence: rules.coherence(plan, ficha) } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/advance (lifecycle phase)
// =====================================================================
router.post('/:id/advance', authMiddleware, async (req, res) => {
  try {
    const projects = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (projects.length === 0) return res.status(404).json({ success: false, error: 'Project not found' });
    const cur = LIFECYCLE_PHASES.indexOf(projects[0].status);
    if (cur === -1 || cur === LIFECYCLE_PHASES.length - 1) {
      return res.status(400).json({ success: false, error: 'Cannot advance' });
    }
    const next = LIFECYCLE_PHASES[cur + 1];
    const result = await sequelize.query(
      `UPDATE projects SET status = :n, updated_at = NOW() WHERE chamber_id = :c AND id = :id RETURNING *`,
      { replacements: { c: req.chamber_id, id: req.params.id, n: next }, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: result[0], transition: { from: projects[0].status, to: next } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/join
// =====================================================================
router.post('/:id/join', authMiddleware, async (req, res) => {
  try {
    const proj = await sequelize.query(
      `SELECT id, visibility, proposer_member_id FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (proj.length === 0) return res.status(404).json({ success: false, error: 'Project not found' });
    // Unirse directamente solo en proyectos abiertos a todos los socios; en
    // los demas decide el promotor.
    if (proj[0].visibility && proj[0].visibility !== 'public_plan' && proj[0].proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Este proyecto no admite unirse directamente: pide unirte y el promotor decidirá.' });
    }
    const existing = await sequelize.query(
      `SELECT id FROM project_members WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
      { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id }, type: QueryTypes.SELECT }
    );
    if (existing.length > 0) return res.status(409).json({ success: false, error: 'Already a project member' });
    const result = await sequelize.query(
      `INSERT INTO project_members (chamber_id, project_id, member_id, role, joined_at)
       VALUES (:c, :p, :m, :role, NOW()) RETURNING *`,
      {
        replacements: {
          c: req.chamber_id, p: req.params.id, m: req.member.id, role: req.body.role || 'collaborator'
        },
        type: QueryTypes.SELECT
      }
    );
    return res.status(201).json({ success: true, data: result[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/evaluate (Monte Carlo - cached or computed)
// =====================================================================
router.post('/:id/evaluate', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });

    if (project.monte_carlo_result) {
      return res.json({ success: true, data: project.monte_carlo_result, cached: true });
    }

    const { monteCarloProject } = require('../../../chamber-template/chamber-math');
    const teamMembers = await sequelize.query(
      `SELECT pm.member_id, m.trust_score
       FROM project_members pm JOIN members m ON m.id = pm.member_id
       WHERE pm.chamber_id = :c AND pm.project_id = :p`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    const teamSize = teamMembers.length || 1;
    const avgTrust = teamMembers.length > 0
      ? teamMembers.reduce((s, m) => s + parseFloat(m.trust_score || 0.7), 0) / teamMembers.length
      : 0.7;
    const teamRoles = (project.plan_json && project.plan_json.team_roles_required) || [];
    const teamScore = Math.min(1, teamSize / Math.max(1, teamRoles.length || 1));

    const budgetEst = parseFloat(project.budget_est) || 200000;
    const budgetMin = parseFloat(project.budget_min) || budgetEst * 0.75;
    const budgetMax = parseFloat(project.budget_max) || budgetEst * 1.5;
    const timeEst = parseInt(project.timeline_est_months) || 6;
    const timeMin = parseInt(project.timeline_min_months) || Math.max(2, Math.floor(timeEst * 0.7));
    const timeMax = parseInt(project.timeline_max_months) || Math.ceil(timeEst * 1.5);

    const mc = monteCarloProject({
      budget_min: budgetMin, budget_est: budgetEst, budget_max: budgetMax,
      budget_available: budgetMax,
      timeline_min: timeMin, timeline_est: timeEst, timeline_max: timeMax,
      deadline_months: timeMax,
      team_score: teamScore, alignment_score: avgTrust
    }, 10000);

    return res.json({
      success: true,
      data: {
        ...mc,
        success_probability: mc.viabilityScore,
        risk_score: mc.semaphore.toLowerCase(),
        iterations: 10000,
        budget: { p10: Math.round(mc.percentiles.p10), p50: Math.round(mc.percentiles.p50), p90: Math.round(mc.percentiles.p90), mean: Math.round(mc.percentiles.p50) },
        timeline_months: { p10: timeMin, p50: timeEst, p90: timeMax },
        team_size: teamSize, avg_trust: avgTrust, cached: false
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/publish (draft -> recruiting + 30d deadline + auto AI invitations)
// =====================================================================
router.post('/:id/publish', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Solo el promotor puede publicar' });
    }
    if (project.plan_status !== 'draft') {
      return res.status(400).json({ success: false, error: `Ya está ${project.plan_status}` });
    }
    const validation = planGenerator.validatePlan(project.plan_json);
    if (!validation.ok) return res.status(400).json({ success: false, error: validation.error });

    const ficha = rules.cleanFicha(project.ficha);
    const { plan } = rules.recalcPlan(project.plan_json);
    const coh = rules.coherence(plan, ficha);
    if (!coh.ok) {
      return res.status(400).json({ success: false, code: 'incoherente',
        error: 'El plan tiene datos por completar antes de publicar.', coherence: coh });
    }
    const cr = await chamberRules(req.chamber_id);
    if (cr.requireFicha && !ficha.confidencialidad_aceptada) {
      return res.status(400).json({ success: false, code: 'ficha_incompleta',
        error: 'Acepta el compromiso de confidencialidad en la ficha antes de publicar.' });
    }
    const visibility = rules.normalizeVisibility(req.body && req.body.visibility,
      rules.CHOOSABLE_VISIBILITY.includes(project.visibility) ? project.visibility : 'members_summary');
    const cols = rules.columnsFromPlan(plan);

    const deadline = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const [updated] = await sequelize.query(
      `UPDATE projects
       SET plan_status = 'recruiting', visibility = :vis, plan_json = :pj,
           title = COALESCE(:t, title), description = COALESCE(:d, description),
           recruitment_deadline = :dl, updated_at = NOW()
       WHERE chamber_id = :c AND id = :id AND plan_status = 'draft' RETURNING *`,
      { replacements: { c: req.chamber_id, id: req.params.id, dl: deadline, vis: visibility,
          pj: JSON.stringify(plan), t: cols.title, d: cols.description }, type: QueryTypes.SELECT }
    );
    if (!updated) return res.status(409).json({ success: false, error: 'El proyecto cambió de estado mientras se publicaba.' });

    // Auto-compute IRS on publish. Deterministic-only (no AI on hot path);
    // the proposer can click "Recompute (AI)" later for the cohesion lift.
    try {
      const irsScorer = require('./lib/project-irs-scorer');
      const irsResult = await irsScorer.scoreProject(updated, [], { useAi: false, language: chamberLanguage(req) });
      await sequelize.query(
        `UPDATE projects SET irs_score = :s, irs_components = :comp::jsonb,
                             irs_evidence = :ev::jsonb, irs_grade = :g, irs_computed_at = NOW()
         WHERE chamber_id = :c AND id = :id`,
        {
          replacements: {
            c: req.chamber_id, id: req.params.id,
            s: irsResult.score,
            comp: JSON.stringify(irsResult.components),
            ev: JSON.stringify({ ai: irsResult.ai, base_score: irsResult.base_score, auto: 'publish' }),
            g: irsResult.grade
          }
        }
      );
    } catch (e) { console.error('[publish auto-IRS]', e.message); }

    // Publicar NO invita a nadie. La IA propone candidatos (invite-matches en
    // modo vista previa) y el promotor elige a quien se envia la invitacion.
    return res.json({ success: true, data: { ...updated, invitations_created: 0, next: 'proponer_candidatos', coherence: coh } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/close-recruitment
// =====================================================================
router.post('/:id/close-recruitment', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT id, proposer_member_id, plan_status, recruitment_closed_at
       FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });

    // Project-modification action: proposer ONLY. Superadmin override removed
    // intentionally -- ownership must stay with whoever proposed the project.
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the project owner can close recruitment' });
    }
    if (!['recruiting', 'fully_staffed'].includes(project.plan_status)) {
      return res.status(400).json({ success: false, error: `Cannot close from status: ${project.plan_status}` });
    }

    if (!project.recruitment_closed_at) {
      await sequelize.query(
        `UPDATE projects
         SET recruitment_closed_at = NOW(), recruitment_closed_by = 'manual', updated_at = NOW()
         WHERE chamber_id = :c AND id = :id`,
        { replacements: { c: req.chamber_id, id: req.params.id } }
      );
    }
    const cascadeResult = await runCascade(sequelize, req.chamber_id, req.params.id);
    return res.json({ success: true, data: cascadeResult });
  } catch (err) {
    console.error('[unified close-recruitment]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/reopen-recruitment
// =====================================================================
router.post('/:id/reopen-recruitment', authMiddleware, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(60, parseInt(req.body && req.body.days_extension) || 14));
    const [project] = await sequelize.query(
      `SELECT id, proposer_member_id, plan_status FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });

    // Project-modification action: proposer ONLY.
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the project owner can reopen recruitment' });
    }
    if (!['recruitment_failed', 'fully_staffed', 'pending_signoff'].includes(project.plan_status)) {
      return res.status(400).json({ success: false, error: `Cannot reopen from status: ${project.plan_status}` });
    }

    const newDeadline = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    await sequelize.query(
      `UPDATE projects
       SET plan_status = 'recruiting', recruitment_closed_at = NULL, recruitment_closed_by = NULL,
           recruitment_deadline = :dl, monte_carlo_result = NULL, monte_carlo_at = NULL,
           updated_at = NOW()
       WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id, dl: newDeadline } }
    );
    return res.json({ success: true, data: { plan_status: 'recruiting', recruitment_deadline: newDeadline, days_extension: days } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/invite-matches
// =====================================================================
router.post('/:id/invite-matches', authMiddleware, async (req, res) => {
  try {
    const projects = await sequelize.query(
      `SELECT id, proposer_member_id, plan_json, plan_status FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (projects.length === 0) return res.status(404).json({ success: false, error: 'Project not found' });
    const project = projects[0];
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the proposer can invite' });
    }
    if (project.plan_status !== 'published' && project.plan_status !== 'recruiting') {
      return res.status(400).json({ success: false, error: 'Plan must be published before inviting' });
    }
    const plan = project.plan_json;
    if (!plan || !Array.isArray(plan.team_roles_required) || plan.team_roles_required.length === 0) {
      return res.status(400).json({ success: false, error: 'Plan has no team_roles_required' });
    }

    const members = await sequelize.query(
      `SELECT id, first_name, last_name, email, country, region_id, sector,
              sub_specialty, bio, company_name, trust_score
       FROM members WHERE chamber_id = :c AND id != :proposer AND status = 'active'`,
      { replacements: { c: req.chamber_id, proposer: project.proposer_member_id }, type: QueryTypes.SELECT }
    );

    const N = Math.max(1, Math.min(10, parseInt(req.body.top_n || 3, 10) || 3));
    // La IA propone; el promotor decide. Sin "send" + lista de elegidos, esta
    // ruta solo devuelve candidatos y no escribe nada.
    const sendMode = req.body.mode === 'send';

    // ALREADY-INVITED guard: don't re-invite anyone who already has an invitation
    // on this project from a prior run of invite-matches.
    const priorInvites = await sequelize.query(
      `SELECT member_id, role_index, status FROM project_invitations
       WHERE chamber_id = :c AND project_id = :p`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    const alreadyInvitedMemberIds = new Set(priorInvites.map(p => p.member_id));
    const priorByRole = new Map(); // role_index -> [{member_id, status}, ...]
    for (const p of priorInvites) {
      if (!priorByRole.has(p.role_index)) priorByRole.set(p.role_index, []);
      priorByRole.get(p.role_index).push(p);
    }

    // Build every (member, role) pair with score, then greedily assign each
    // member to their single best-matching open role. This enforces the rule
    // "one invitation per member per project" -- avoids the bug where a small
    // chamber's only candidate gets invited for every role at once.
    const allPairs = [];
    for (let i = 0; i < plan.team_roles_required.length; i++) {
      const role = plan.team_roles_required[i];
      for (const m of members) {
        allPairs.push({ member: m, roleIndex: i, role, score: scoreMember(m, role) });
      }
    }
    allPairs.sort((a, b) => b.score - a.score);

    const roleSlotCount = new Map(); // role_index -> filled count (including priors)
    for (const [ri, list] of priorByRole.entries()) roleSlotCount.set(ri, list.length);
    const assignedMemberIds = new Set(alreadyInvitedMemberIds);
    const newAssignments = []; // [{member, roleIndex, role, score}, ...]
    for (const pair of allPairs) {
      if (assignedMemberIds.has(pair.member.id)) continue;
      const filled = roleSlotCount.get(pair.roleIndex) || 0;
      if (filled >= N) continue;
      assignedMemberIds.add(pair.member.id);
      roleSlotCount.set(pair.roleIndex, filled + 1);
      newAssignments.push(pair);
    }

    // Razones visibles del puntaje (sin la cuenta interna).
    function reasonsFor(m, role) {
      const out = [];
      const f = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const hay = f([m.bio, m.sub_specialty, m.company_name, m.sector].join(' '));
      for (const sk of (role.required_skills || [])) { if (sk && hay.includes(f(sk).slice(0, 8))) out.push('Habilidad: ' + sk); }
      for (const sc of (role.preferred_sectors || [])) { if (sc && f(m.sector).includes(f(sc).slice(0, 6))) out.push('Sector: ' + sc); }
      for (const rg of (role.preferred_regions || [])) { if (rg && f(m.country).includes(f(rg).slice(0, 5))) out.push('País: ' + m.country); }
      return out.slice(0, 4);
    }

    if (!sendMode) {
      const candidates = plan.team_roles_required.map((role, i) => ({
        role_index: i, role_title: role.role_title, must_have: !!role.must_have,
        already_invited: (priorByRole.get(i) || []).length,
        candidates: newAssignments.filter(a => a.roleIndex === i).map(a => ({
          member_id: a.member.id, name: `${a.member.first_name} ${a.member.last_name}`,
          company: a.member.company_name || null, country: a.member.country || null,
          sector: a.member.sector || null, score: Number(a.score.toFixed(3)),
          reasons: reasonsFor(a.member, a.role),
        })),
      }));
      return res.json({ success: true, data: { mode: 'preview', invitations_created: 0, by_role: candidates,
        note: 'Propuesta de la IA. No se ha enviado ninguna invitación.' } });
    }

    // Envio: solo los pares que el promotor marco, comprobados uno a uno.
    const picked = Array.isArray(req.body.selections) ? req.body.selections : [];
    if (!picked.length) return res.status(400).json({ success: false, error: 'Elige al menos una persona.' });
    const byId = new Map(members.map(m => [m.id, m]));
    const seen = new Set();
    const chosen = [];
    for (const sel of picked.slice(0, 100)) {
      const mid = parseInt(sel && sel.member_id, 10), ri = parseInt(sel && sel.role_index, 10);
      if (!byId.has(mid) || !(ri >= 0 && ri < plan.team_roles_required.length)) continue;
      if (alreadyInvitedMemberIds.has(mid) || seen.has(mid)) continue;
      seen.add(mid);
      const role = plan.team_roles_required[ri];
      chosen.push({ member: byId.get(mid), roleIndex: ri, role, score: scoreMember(byId.get(mid), role) });
    }
    if (!chosen.length) return res.status(400).json({ success: false, error: 'Ninguna de las personas elegidas se puede invitar (ya invitada o no es socia activa).' });

    let invitationsCreated = 0;
    for (const a of chosen) {
      await sequelize.query(
        `INSERT INTO project_invitations
         (chamber_id, project_id, member_id, role_index, role_title, status, match_score, invited_by_member_id, invited_at)
         VALUES (:c, :p, :m, :i, :rt, 'pending', :s, :inv, NOW())`,
        {
          replacements: {
            c: req.chamber_id, p: req.params.id, m: a.member.id, i: a.roleIndex,
            rt: a.role.role_title || `Role ${a.roleIndex + 1}`, s: a.score.toFixed(3), inv: req.member.id
          }
        }
      );
      invitationsCreated++;
    }

    // Build response grouped by role for the UI.
    const byRole = plan.team_roles_required.map((role, i) => {
      const newForRole = chosen
        .filter(a => a.roleIndex === i)
        .map(a => ({
          member_id: a.member.id,
          name: `${a.member.first_name} ${a.member.last_name}`,
          score: a.score, status: 'pending'
        }));
      return { role_index: i, role_title: role.role_title, must_have: !!role.must_have, invitees: newForRole };
    });

    if (project.plan_status === 'published') {
      await sequelize.query(
        `UPDATE projects SET plan_status = 'recruiting', updated_at = NOW()
         WHERE chamber_id = :c AND id = :id`,
        { replacements: { c: req.chamber_id, id: req.params.id } }
      );
    }
    return res.json({ success: true, data: { mode: 'send', invitations_created: invitationsCreated, by_role: byRole } });
  } catch (err) {
    console.error('[unified invite-matches]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/invite-member -- proposer manually invites a specific member
// Body: { member_id, role_index }
// =====================================================================
router.post('/:id/invite-member', authMiddleware, async (req, res) => {
  try {
    const memberId = parseInt(req.body && req.body.member_id);
    const roleIndex = parseInt(req.body && req.body.role_index);
    if (!memberId) return res.status(400).json({ success: false, error: 'member_id required' });
    if (!(roleIndex >= 0)) return res.status(400).json({ success: false, error: 'role_index required' });

    const [project] = await sequelize.query(
      `SELECT id, proposer_member_id, plan_json, plan_status FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });

    // Proposer-only: manual invitation is a project-modification action.
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the project owner can invite members' });
    }
    if (project.plan_status !== 'published' && project.plan_status !== 'recruiting') {
      return res.status(400).json({ success: false, error: 'Plan must be published or recruiting to invite' });
    }
    const plan = project.plan_json;
    if (!plan || !Array.isArray(plan.team_roles_required) || plan.team_roles_required.length === 0) {
      return res.status(400).json({ success: false, error: 'Plan has no team_roles_required' });
    }
    if (roleIndex >= plan.team_roles_required.length) {
      return res.status(400).json({ success: false, error: `role_index ${roleIndex} out of range (plan has ${plan.team_roles_required.length} roles)` });
    }
    if (memberId === project.proposer_member_id) {
      return res.status(400).json({ success: false, error: 'Cannot invite yourself' });
    }

    // Recipient must be an active member of the same chamber.
    const [recipient] = await sequelize.query(
      `SELECT id, first_name, last_name, email FROM members
       WHERE chamber_id = :c AND id = :id AND status = 'active'`,
      { replacements: { c: req.chamber_id, id: memberId }, type: QueryTypes.SELECT }
    );
    if (!recipient) return res.status(404).json({ success: false, error: 'Member not found or not active in this chamber' });

    // Don't double-invite to the same role on the same project.
    const [dupe] = await sequelize.query(
      `SELECT id, status FROM project_invitations
       WHERE chamber_id = :c AND project_id = :p AND member_id = :m AND role_index = :i`,
      { replacements: { c: req.chamber_id, p: req.params.id, m: memberId, i: roleIndex }, type: QueryTypes.SELECT }
    );
    if (dupe) {
      if (dupe.status === 'pending') {
        // Una auto-candidatura pendiente: el promotor la convierte en invitacion.
        const [conv] = await sequelize.query(
          `UPDATE project_invitations SET invited_by_member_id = :inv WHERE chamber_id = :c AND id = :id
             AND (invited_by_member_id IS NULL OR invited_by_member_id = member_id) RETURNING *`,
          { replacements: { c: req.chamber_id, id: dupe.id, inv: req.member.id }, type: QueryTypes.SELECT });
        if (conv) return res.status(200).json({ success: true, data: conv, converted_request: true });
      }
      return res.status(409).json({ success: false, error: `Member already has a ${dupe.status} invitation for this role` });
    }

    // Don't invite a member who is already on the team (in any role).
    const [onTeam] = await sequelize.query(
      `SELECT 1 AS x FROM project_members WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
      { replacements: { c: req.chamber_id, p: req.params.id, m: memberId }, type: QueryTypes.SELECT }
    );
    if (onTeam) {
      return res.status(409).json({ success: false, error: 'Member is already on this project team' });
    }

    const role = plan.team_roles_required[roleIndex];
    // match_score is left NULL to distinguish manual invites from AI-matched ones.
    const [row] = await sequelize.query(
      `INSERT INTO project_invitations
       (chamber_id, project_id, member_id, role_index, role_title, status, match_score, invited_by_member_id, invited_at)
       VALUES (:c, :p, :m, :i, :rt, 'pending', NULL, :inv, NOW())
       RETURNING id, status, role_title, invited_at`,
      {
        replacements: {
          c: req.chamber_id, p: req.params.id, m: memberId, i: roleIndex,
          rt: role.role_title || `Role ${roleIndex + 1}`, inv: req.member.id
        },
        type: QueryTypes.SELECT
      }
    );

    // Promote status to 'recruiting' on first invite if still 'published'.
    if (project.plan_status === 'published') {
      await sequelize.query(
        `UPDATE projects SET plan_status = 'recruiting', updated_at = NOW()
         WHERE chamber_id = :c AND id = :id`,
        { replacements: { c: req.chamber_id, id: req.params.id } }
      );
    }

    return res.status(201).json({
      success: true,
      data: {
        invitation: row,
        recipient: {
          id: recipient.id,
          name: `${recipient.first_name} ${recipient.last_name}`,
          email: recipient.email
        }
      }
    });
  } catch (err) {
    console.error('[unified invite-member]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/invitations/:inv_id/respond (accept/decline + auto-cascade if all roles filled)
// =====================================================================
router.post('/:id/invitations/:inv_id/respond', authMiddleware, async (req, res) => {
  try {
    const { action, message } = req.body;
    if (!['accept', 'decline'].includes(action)) {
      return res.status(400).json({ success: false, error: 'action must be accept or decline' });
    }
    const [inv] = await sequelize.query(
      `SELECT * FROM project_invitations
       WHERE chamber_id = :c AND id = :inv AND project_id = :p`,
      { replacements: { c: req.chamber_id, inv: req.params.inv_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!inv) return res.status(404).json({ success: false, error: 'Invitation not found' });
    if (inv.member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Not your invitation' });
    }
    if (inv.status !== 'pending') {
      return res.status(400).json({ success: false, error: `Invitation already ${inv.status}` });
    }
    if (action === 'accept' && (!inv.invited_by_member_id || inv.invited_by_member_id === req.member.id)) {
      const [pv] = await sequelize.query(`SELECT visibility FROM projects WHERE chamber_id = :c AND id = :p`,
        { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT });
      if (pv && pv.visibility !== 'public_plan') {
        return res.status(403).json({ success: false, error: 'Tu solicitud está pendiente: el promotor decide si te invita.' });
      }
    }
    const newStatus = action === 'accept' ? 'accepted' : 'declined';
    await sequelize.query(
      `UPDATE project_invitations
       SET status = :s, responded_at = NOW(), message = :msg
       WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, s: newStatus, msg: message || null, id: req.params.inv_id } }
    );

    if (action === 'accept') {
      const [exists] = await sequelize.query(
        `SELECT id FROM project_members WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
        { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id }, type: QueryTypes.SELECT }
      );
      if (!exists) {
        await sequelize.query(
          `INSERT INTO project_members
           (chamber_id, project_id, member_id, role, role_title, role_index, invitation_id, joined_at)
           VALUES (:c, :p, :m, 'collaborator', :rt, :ri, :inv, NOW())`,
          {
            replacements: {
              c: req.chamber_id, p: req.params.id, m: req.member.id,
              rt: inv.role_title, ri: inv.role_index, inv: inv.id
            }
          }
        );
      }

      // Supersede any OTHER pending invitations from this same project to
      // this same member. Once they're on the team, the other role-specific
      // invites are moot and confused the proposer's "View Invitations"
      // panel by appearing stuck on PENDING.
      await sequelize.query(
        `DELETE FROM project_invitations
         WHERE chamber_id = :c AND project_id = :p AND member_id = :m
           AND status = 'pending' AND id != :inv`,
        { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id, inv: req.params.inv_id } }
      );

      const [proj] = await sequelize.query(
        `SELECT plan_json FROM projects WHERE chamber_id = :c AND id = :id`,
        { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
      );
      const plan = proj && proj.plan_json;
      if (plan && Array.isArray(plan.team_roles_required) && plan.team_roles_required.length > 0) {
        const filled = await sequelize.query(
          `SELECT role_index, COUNT(*) AS n FROM project_members
           WHERE chamber_id = :c AND project_id = :p AND role_index IS NOT NULL
           GROUP BY role_index`,
          { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
        );
        const filledMap = {};
        filled.forEach(r => { filledMap[r.role_index] = parseInt(r.n); });
        const allRolesFilled = plan.team_roles_required.every((r, i) => filledMap[i] && filledMap[i] >= 1);
        if (allRolesFilled) {
          await sequelize.query(
            `UPDATE projects
             SET plan_status = 'fully_staffed',
                 recruitment_closed_at = COALESCE(recruitment_closed_at, NOW()),
                 recruitment_closed_by = COALESCE(recruitment_closed_by, 'auto_team_locked'),
                 updated_at = NOW()
             WHERE chamber_id = :c AND id = :id AND plan_status IN ('published','recruiting')`,
            { replacements: { c: req.chamber_id, id: req.params.id } }
          );
          try {
            await runCascade(sequelize, req.chamber_id, req.params.id);
          } catch (e) {
            console.error('[unified respond auto-cascade]', e.message);
          }
        }
      }
    }
    return res.json({ success: true, data: { invitation_id: inv.id, status: newStatus } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/request-join
// =====================================================================
router.post('/:id/request-join', authMiddleware, async (req, res) => {
  try {
    const { role_index, message } = req.body;
    if (typeof role_index !== 'number') {
      return res.status(400).json({ success: false, error: 'role_index required' });
    }
    const [proj] = await sequelize.query(
      `SELECT plan_json, plan_status, visibility FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });
    // En un proyecto solo para invitados o reservado no se pide entrar: es
    // como si no existiera para quien no fue invitado.
    if (['invited_only', 'reserved'].includes(proj.visibility)) return res.status(404).json({ success: false, error: 'Project not found' });
    if (!['published', 'recruiting'].includes(proj.plan_status)) {
      return res.status(400).json({ success: false, error: `Cannot request join in status: ${proj.plan_status}` });
    }
    const role = proj.plan_json && proj.plan_json.team_roles_required && proj.plan_json.team_roles_required[role_index];
    if (!role) return res.status(400).json({ success: false, error: 'Invalid role_index' });

    const [existing] = await sequelize.query(
      `SELECT id, status FROM project_invitations
       WHERE chamber_id = :c AND project_id = :p AND member_id = :m AND role_index = :i`,
      { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id, i: role_index }, type: QueryTypes.SELECT }
    );
    if (existing) return res.status(409).json({ success: false, error: `Already ${existing.status} for this role` });

    await sequelize.query(
      `INSERT INTO project_invitations
       (chamber_id, project_id, member_id, role_index, role_title, status, match_score, message, invited_at)
       VALUES (:c, :p, :m, :i, :rt, 'pending', NULL, :msg, NOW())`,
      {
        replacements: {
          c: req.chamber_id, p: req.params.id, m: req.member.id, i: role_index,
          rt: role.role_title, msg: message || 'Self-nominated'
        }
      }
    );
    return res.status(201).json({ success: true, data: { message: 'Request submitted; awaiting proposer review' } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// GET /:id/invitations (proposer view)
// =====================================================================
router.get('/:id/invitations', authMiddleware, async (req, res) => {
  try {
    const [proj] = await sequelize.query(
      `SELECT proposer_member_id FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });
    const sa = await isSuperadmin(req.member.id, req.chamber_id);
    if (proj.proposer_member_id !== req.member.id && !sa) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    const inv = await sequelize.query(
      `SELECT i.*, m.first_name, m.last_name, m.email, m.sector, m.country
       FROM project_invitations i JOIN members m ON m.id = i.member_id
       WHERE i.chamber_id = :c AND i.project_id = :p
       ORDER BY i.role_index, i.match_score DESC NULLS LAST, i.invited_at DESC`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: inv });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// DELETE /:id/invitations/:inv_id -- proposer cancels a pending invitation
// =====================================================================
router.delete('/:id/invitations/:inv_id', authMiddleware, async (req, res) => {
  try {
    const [proj] = await sequelize.query(
      `SELECT proposer_member_id FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });
    // Proposer-only: removing invites is a project-modification action.
    if (proj.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the project owner can cancel invitations' });
    }

    const [inv] = await sequelize.query(
      `SELECT id, status FROM project_invitations
       WHERE chamber_id = :c AND project_id = :p AND id = :inv`,
      { replacements: { c: req.chamber_id, p: req.params.id, inv: req.params.inv_id }, type: QueryTypes.SELECT }
    );
    if (!inv) return res.status(404).json({ success: false, error: 'Invitation not found' });
    // Only PENDING invites can be cancelled. Accepted ones would orphan a
    // team member without removing them from project_members -- a different
    // flow ("remove team member") should handle that. Declined ones are
    // already terminal.
    if (inv.status !== 'pending') {
      return res.status(400).json({ success: false, error: `Cannot cancel a ${inv.status} invitation` });
    }

    await sequelize.query(
      `DELETE FROM project_invitations
       WHERE chamber_id = :c AND project_id = :p AND id = :inv`,
      { replacements: { c: req.chamber_id, p: req.params.id, inv: req.params.inv_id } }
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('[unified delete invitation]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/book-final-meeting
// =====================================================================
router.post('/:id/book-final-meeting', authMiddleware, async (req, res) => {
  try {
    const [proj] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });

    // Project-modification action: proposer ONLY (creates a meeting + invites).
    if (proj.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the project owner can book the final meeting' });
    }
    if (proj.plan_status !== 'fully_staffed' && proj.plan_status !== 'pending_signoff') {
      return res.status(400).json({ success: false, error: `Cannot book in status: ${proj.plan_status}` });
    }

    const participants = await sequelize.query(
      `SELECT pm.member_id, m.first_name, m.last_name, m.email
       FROM project_members pm JOIN members m ON m.id = pm.member_id
       WHERE pm.chamber_id = :c AND pm.project_id = :p`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    const [proposer] = await sequelize.query(
      `SELECT id AS member_id, first_name, last_name, email FROM members WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: proj.proposer_member_id }, type: QueryTypes.SELECT }
    );
    const allAttendees = [...participants];
    if (proposer && !participants.some(p => p.member_id === proposer.member_id)) {
      allAttendees.push(proposer);
    }
    const attendeeIds = allAttendees.map(a => a.member_id);

    // proposed_datetime + duration come from the proposer's form. If absent,
    // default to "tomorrow at 14:00 UTC" (sane fallback rather than 7 days
    // out -- the old auto-book delay no longer makes sense now that the
    // owner is picking the time themselves).
    const proposed = req.body.proposed_datetime
      ? new Date(req.body.proposed_datetime)
      : new Date(Date.now() + 24 * 60 * 60 * 1000);
    if (!req.body.proposed_datetime) proposed.setUTCHours(14, 0, 0, 0);
    if (isNaN(proposed.getTime())) {
      return res.status(400).json({ success: false, error: 'Invalid proposed_datetime' });
    }
    if (proposed.getTime() < Date.now() - 60000) {
      return res.status(400).json({ success: false, error: 'Meeting must be in the future' });
    }
    const duration = parseInt(req.body.duration_minutes) || 60;
    const ownerNote = (req.body.message || '').toString().trim().slice(0, 2000);

    const uid = ical.generateUID(req.params.id, 'final_review');
    const videoLink = ical.generateJitsiLink(req.params.id);
    const planTitle = (proj.plan_json && proj.plan_json.title) || proj.title;
    const icsBody = ical.buildICal({
      uid, startsAt: proposed, durationMinutes: duration,
      summary: chamberLanguage(req) === 'es' ? `Revisión final -- ${planTitle}` : `Final Review -- ${planTitle}`,
      description: chamberLanguage(req) === 'es'
        ? `Revisión final y firma digital del plan de negocio de "${planTitle}".\n\nEnlace de vídeo: ${videoLink}`
        : `Final review and digital sign-off of the business plan for "${planTitle}".\n\nVideo link: ${videoLink}`,
      location: videoLink,
      organizerEmail: 'noreply@camaravirtual.app',
      organizerName: 'CamaraVirtual.app',
      attendees: allAttendees.map(a => ({ email: a.email, name: `${a.first_name} ${a.last_name}` }))
    });

    const [meeting] = await sequelize.query(
      `INSERT INTO project_meetings
       (chamber_id, project_id, meeting_type, scheduled_at, duration_minutes, video_link, ical_event_uid, attendees, status, created_at, updated_at)
       VALUES (:c, :p, 'final_review', :sa, :d, :vl, :uid, :att::int[], 'scheduled', NOW(), NOW())
       RETURNING *`,
      {
        replacements: {
          c: req.chamber_id, p: req.params.id, sa: proposed, d: duration, vl: videoLink, uid,
          att: '{' + attendeeIds.join(',') + '}'
        },
        type: QueryTypes.SELECT
      }
    );
    await sequelize.query(
      `UPDATE projects SET plan_status = 'pending_signoff', updated_at = NOW()
       WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id } }
    );

    // Send an internal DM to each stakeholder (except the proposer themselves).
    // This replaces the old "email an iCal" flow -- stakeholders see the
    // invite in their in-platform Inbox with the meeting details + the
    // proposer's optional note. Each DM creates/updates the chamber_conversation
    // pair so threading works for follow-up replies.
    const esLang = chamberLanguage(req) === 'es';
    const meetingWhen = proposed.toLocaleString(esLang ? 'es-ES' : 'en-US', {
      weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    });
    let dmBody;
    if (esLang) {
      dmBody = `Reunión de revisión final programada para "${planTitle}"\n\n`;
      dmBody += `Cuándo: ${meetingWhen} (${duration} min)\n`;
      dmBody += `Vídeo: ${videoLink}\n`;
      if (ownerNote) dmBody += `\n${ownerNote}\n`;
      dmBody += `\nLa programó el promotor del proyecto. Confirma tu disponibilidad o responde si tienes otro compromiso.`;
    } else {
      dmBody = `Final Review meeting scheduled for "${planTitle}"\n\n`;
      dmBody += `When: ${meetingWhen} (${duration} min)\n`;
      dmBody += `Video: ${videoLink}\n`;
      if (ownerNote) dmBody += `\n${ownerNote}\n`;
      dmBody += `\nThis meeting was scheduled by the project owner. Please confirm your availability or reply with conflicts.`;
    }

    const proposerId = proj.proposer_member_id;
    let dmsSent = 0;
    for (const a of allAttendees) {
      if (a.member_id === proposerId) continue; // don't message yourself
      try {
        const [aSorted, bSorted] = proposerId < a.member_id
          ? [proposerId, a.member_id]
          : [a.member_id, proposerId];
        const [existingConv] = await sequelize.query(
          `SELECT id FROM chamber_conversations
           WHERE chamber_id = :c AND member_a_id = :a AND member_b_id = :b`,
          { replacements: { c: req.chamber_id, a: aSorted, b: bSorted }, type: QueryTypes.SELECT }
        );
        let convId;
        if (existingConv) {
          convId = existingConv.id;
        } else {
          const [newConv] = await sequelize.query(
            `INSERT INTO chamber_conversations
             (chamber_id, member_a_id, member_b_id, last_message_at, created_at, updated_at)
             VALUES (:c, :a, :b, NOW(), NOW(), NOW()) RETURNING id`,
            { replacements: { c: req.chamber_id, a: aSorted, b: bSorted }, type: QueryTypes.SELECT }
          );
          convId = newConv.id;
        }
        await sequelize.query(
          `INSERT INTO chamber_messages
           (chamber_id, conversation_id, sender_id, recipient_id, body, created_at)
           VALUES (:c, :cid, :s, :r, :b, NOW())`,
          { replacements: { c: req.chamber_id, cid: convId, s: proposerId, r: a.member_id, b: dmBody } }
        );
        const preview = dmBody.length > 200 ? dmBody.slice(0, 197) + '...' : dmBody;
        await sequelize.query(
          `UPDATE chamber_conversations
           SET last_message_at = NOW(), last_message_preview = :p, last_sender_id = :s, updated_at = NOW()
           WHERE id = :cid`,
          { replacements: { cid: convId, p: preview, s: proposerId } }
        );
        dmsSent++;
      } catch (dmErr) {
        console.error('[book-meeting DM]', a.member_id, dmErr.message);
      }
    }

    return res.status(201).json({
      success: true,
      data: {
        meeting, ics: icsBody, attendee_count: allAttendees.length,
        dms_sent: dmsSent,
        attendees: allAttendees.map(a => ({ email: a.email, name: `${a.first_name} ${a.last_name}` }))
      }
    });
  } catch (err) {
    console.error('[unified book-meeting]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// GET /:id/meetings
// =====================================================================
router.get('/:id/meetings', authMiddleware, async (req, res) => {
  try {
    const meetings = await sequelize.query(
      `SELECT * FROM project_meetings
       WHERE chamber_id = :c AND project_id = :p ORDER BY scheduled_at DESC`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: meetings });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// GET /:id/meetings/:mid/ics (no auth -- people add to calendar from email link)
// =====================================================================
router.get('/:id/meetings/:mid/ics', async (req, res) => {
  try {
    const [meeting] = await sequelize.query(
      `SELECT m.*, p.title, p.plan_json
       FROM project_meetings m JOIN projects p ON p.id = m.project_id
       WHERE m.chamber_id = :c AND m.id = :mid AND m.project_id = :p`,
      { replacements: { c: req.chamber_id, mid: req.params.mid, p: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!meeting) return res.status(404).send('Meeting not found');

    const attendees = await sequelize.query(
      `SELECT id, first_name, last_name, email FROM members
       WHERE chamber_id = :c AND id = ANY(:ids::int[])`,
      {
        replacements: { c: req.chamber_id, ids: '{' + (meeting.attendees || []).join(',') + '}' },
        type: QueryTypes.SELECT
      }
    );

    const planTitle = (meeting.plan_json && meeting.plan_json.title) || meeting.title;
    const ics = ical.buildICal({
      uid: meeting.ical_event_uid,
      startsAt: new Date(meeting.scheduled_at),
      durationMinutes: meeting.duration_minutes,
      summary: chamberLanguage(req) === 'es' ? `Revisión final -- ${planTitle}` : `Final Review -- ${planTitle}`,
      description: chamberLanguage(req) === 'es'
        ? `Revisión final y firma digital del plan de negocio.\n\nEnlace de vídeo: ${meeting.video_link}`
        : `Final review and digital sign-off of the business plan.\n\nVideo link: ${meeting.video_link}`,
      location: meeting.video_link,
      organizerEmail: 'noreply@camaravirtual.app',
      organizerName: 'CamaraVirtual.app',
      attendees: attendees.map(a => ({ email: a.email, name: `${a.first_name} ${a.last_name}` }))
    });
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="final-review-${req.params.id}.ics"`);
    return res.send(ics);
  } catch (err) {
    return res.status(500).send(err.message);
  }
});

// =====================================================================
// POST /:id/signoff
// =====================================================================
router.post('/:id/signoff', authMiddleware, async (req, res) => {
  try {
    const { typed_name, agreed } = req.body;
    if (!agreed) return res.status(400).json({ success: false, error: 'Must agree to plan' });
    if (!typed_name || typed_name.trim().length < 3) {
      return res.status(400).json({ success: false, error: 'Type your full name to sign' });
    }
    const [proj] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });
    if (!['pending_signoff', 'fully_staffed'].includes(proj.plan_status)) {
      return res.status(400).json({ success: false, error: `Cannot sign off in status: ${proj.plan_status}` });
    }

    // Antes de firmar se comprueban los requisitos (coherencia, equipo,
    // presupuesto, ficha y, si la camara lo pide, su validacion).
    const ready = await readinessOf(req.chamber_id, proj);
    if (!ready.ready) {
      return res.status(409).json({ success: false, code: 'requisitos_pendientes',
        error: 'Faltan requisitos antes de firmar.', readiness: ready });
    }

    const isProposer = proj.proposer_member_id === req.member.id;
    let isParticipant = isProposer;
    if (!isParticipant) {
      const [pm] = await sequelize.query(
        `SELECT 1 FROM project_members WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
        { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id }, type: QueryTypes.SELECT }
      );
      isParticipant = !!pm;
    }
    if (!isParticipant) return res.status(403).json({ success: false, error: 'Not a project participant' });

    const planVersionHash = crypto.createHash('sha256')
      .update(JSON.stringify(proj.plan_json || {})).digest('hex');

    const [existing] = await sequelize.query(
      `SELECT id FROM project_signoffs
       WHERE chamber_id = :c AND project_id = :p AND member_id = :m`,
      { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id }, type: QueryTypes.SELECT }
    );
    if (existing) return res.status(409).json({ success: false, error: 'Already signed' });

    await sequelize.query(
      `INSERT INTO project_signoffs
       (chamber_id, project_id, member_id, signed_at, plan_version_hash, signature_method, signature_payload, ip_address, user_agent)
       VALUES (:c, :p, :m, NOW(), :h, 'typed_name', :sig, :ip, :ua)`,
      {
        replacements: {
          c: req.chamber_id, p: req.params.id, m: req.member.id, h: planVersionHash,
          sig: typed_name.trim(),
          ip: req.ip || (req.connection && req.connection.remoteAddress) || null,
          ua: (req.headers['user-agent'] || '').substring(0, 500)
        }
      }
    );

    const [{ count: participantCount }] = await sequelize.query(
      `SELECT COUNT(*) AS count FROM (
         SELECT proposer_member_id AS member_id FROM projects WHERE chamber_id = :c AND id = :p
         UNION
         SELECT member_id FROM project_members WHERE chamber_id = :c AND project_id = :p
       ) sub`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    const [{ count: signedCount }] = await sequelize.query(
      `SELECT COUNT(*) AS count FROM project_signoffs WHERE chamber_id = :c AND project_id = :p`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );

    const allSigned = parseInt(signedCount) >= parseInt(participantCount);
    let newStatus = 'pending_signoff';
    let workspaceInit = null;
    if (allSigned) {
      newStatus = 'signed_off';
      await sequelize.query(
        `UPDATE projects SET plan_status = 'signed_off', visibility = 'participants_only', updated_at = NOW()
         WHERE chamber_id = :c AND id = :id`,
        { replacements: { c: req.chamber_id, id: req.params.id } }
      );
      try {
        workspaceInit = await autoInitWorkspaceFromPlan(sequelize, req.chamber_id, req.params.id, req.member.id);
        if (!workspaceInit.skipped) newStatus = 'executing';
      } catch (e) {
        console.error('[unified auto-init workspace]', e.message);
      }
    }
    return res.json({
      success: true,
      data: {
        signed: true, all_signed: allSigned,
        signed_count: parseInt(signedCount), total_participants: parseInt(participantCount),
        new_status: newStatus, workspace_init: workspaceInit
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// GET /:id/signoff-status
// =====================================================================
router.get('/:id/signoff-status', authMiddleware, async (req, res) => {
  try {
    const [proj] = await sequelize.query(
      `SELECT id, proposer_member_id, plan_status FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });

    const participants = await sequelize.query(
      `SELECT DISTINCT m.id, m.first_name, m.last_name, m.email
       FROM members m
       WHERE m.chamber_id = :c
         AND (m.id = :proposer
              OR m.id IN (SELECT member_id FROM project_members WHERE chamber_id = :c AND project_id = :p))`,
      { replacements: { c: req.chamber_id, proposer: proj.proposer_member_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    const signoffs = await sequelize.query(
      `SELECT member_id, signed_at, signature_payload FROM project_signoffs
       WHERE chamber_id = :c AND project_id = :p`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    const signedSet = new Set(signoffs.map(s => s.member_id));
    const result = participants.map(p => ({
      member_id: p.id, name: `${p.first_name} ${p.last_name}`, email: p.email,
      signed: signedSet.has(p.id),
      signed_at: signoffs.find(s => s.member_id === p.id)?.signed_at || null
    }));
    return res.json({
      success: true,
      data: {
        plan_status: proj.plan_status,
        total_participants: participants.length,
        signed_count: signoffs.length,
        all_signed: signoffs.length >= participants.length,
        participants: result
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/amend-plan
// =====================================================================
router.post('/:id/amend-plan', authMiddleware, async (req, res) => {
  try {
    const { plan_json, reason } = req.body;
    if (!plan_json) return res.status(400).json({ success: false, error: 'plan_json required' });
    const validation = planGenerator.validatePlan(plan_json);
    if (!validation.ok) return res.status(400).json({ success: false, error: validation.error });

    const [project] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });

    // Project-modification action: proposer ONLY (invalidates all signatures).
    if (project.proposer_member_id !== req.member.id) {
      return res.status(403).json({ success: false, error: 'Only the project owner can amend the plan' });
    }
    if (!['fully_staffed', 'pending_signoff'].includes(project.plan_status)) {
      return res.status(400).json({ success: false, error: `Cannot amend in status: ${project.plan_status}` });
    }

    const oldHash = crypto.createHash('sha256').update(JSON.stringify(project.plan_json || {})).digest('hex');
    await sequelize.query(
      `INSERT INTO project_plan_versions
       (chamber_id, project_id, plan_json, plan_version_hash, created_by_member_id, amendment_reason, created_at)
       VALUES (:c, :p, :pj, :h, :m, :r, NOW())`,
      {
        replacements: {
          c: req.chamber_id, p: req.params.id,
          pj: JSON.stringify(project.plan_json || {}), h: oldHash, m: req.member.id,
          r: reason || 'Amendment'
        }
      }
    );
    await sequelize.query(
      `UPDATE projects SET plan_json = :pj, plan_status = 'pending_signoff', updated_at = NOW()
       WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id, pj: JSON.stringify(plan_json) } }
    );
    await clearValidation(req.chamber_id, project, req.member.id, 'El plan (enmienda)');
    const [{ count: signaturesInvalidated }] = await sequelize.query(
      `WITH d AS (DELETE FROM project_signoffs WHERE chamber_id = :c AND project_id = :p RETURNING id)
       SELECT COUNT(*) AS count FROM d`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    try {
      await sequelize.query(
        `INSERT INTO project_messages (chamber_id, project_id, member_id, body, created_at)
         VALUES (:c, :p, :m, :b, NOW())`,
        {
          replacements: {
            c: req.chamber_id, p: req.params.id, m: req.member.id,
            b: chamberLanguage(req) === 'es'
              ? '[SISTEMA] Plan enmendado. Las firmas anteriores quedan anuladas y todo el equipo debe volver a firmar.\n\nMotivo: ' + (reason || '(sin motivo)')
              : '[SYSTEM] Plan amended. All previous signatures invalidated. All participants must re-sign.\n\nReason: ' + (reason || '(no reason provided)')
          }
        }
      );
    } catch (e) { /* table may not exist yet */ }

    return res.json({
      success: true,
      data: {
        message: 'Plan amended. All signatures invalidated.',
        signatures_invalidated: parseInt(signaturesInvalidated),
        new_status: 'pending_signoff', re_sign_required: true
      }
    });
  } catch (err) {
    console.error('[unified amend-plan]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// GET /:id/plan-versions
// =====================================================================
async function canSeeFullPlan(req, projectId) {
  const [project] = await sequelize.query(
    `SELECT id, proposer_member_id, plan_status, visibility FROM projects WHERE chamber_id = :c AND id = :id`,
    { replacements: { c: req.chamber_id, id: projectId }, type: QueryTypes.SELECT }
  );
  if (!project) return false;
  const vc = await viewerContext(req, project);
  // Las versiones de un borrador (regeneraciones) son del promotor.
  if (project.plan_status === 'draft') return vc.isProposer;
  return rules.accessLevel(project, { ...vc, isAdmin: vc.isAdmin || vc.isSuperadmin }) === 'full';
}

router.get('/:id/plan-versions', authMiddleware, async (req, res) => {
  try {
    if (!(await canSeeFullPlan(req, req.params.id))) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    const versions = await sequelize.query(
      `SELECT v.id, v.plan_version_hash, v.created_at, v.amendment_reason,
              m.first_name || ' ' || m.last_name AS created_by_name
       FROM project_plan_versions v LEFT JOIN members m ON m.id = v.created_by_member_id
       WHERE v.chamber_id = :c AND v.project_id = :p
       ORDER BY v.created_at DESC`,
      { replacements: { c: req.chamber_id, p: req.params.id }, type: QueryTypes.SELECT }
    );
    return res.json({ success: true, data: versions });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/:id/plan-versions/:vid', authMiddleware, async (req, res) => {
  try {
    if (!(await canSeeFullPlan(req, req.params.id))) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    const [v] = await sequelize.query(
      `SELECT v.*, m.first_name || ' ' || m.last_name AS created_by_name
       FROM project_plan_versions v LEFT JOIN members m ON m.id = v.created_by_member_id
       WHERE v.chamber_id = :c AND v.project_id = :p AND v.id = :vid`,
      { replacements: { c: req.chamber_id, p: req.params.id, vid: req.params.vid }, type: QueryTypes.SELECT }
    );
    if (!v) return res.status(404).json({ success: false, error: 'Version not found' });
    return res.json({ success: true, data: v });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Requisitos antes de firmar (lista visible para el equipo y la camara)
// =====================================================================
router.get('/:id/readiness', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    const vc = await viewerContext(req, project);
    if (!(vc.isProposer || vc.isParticipant || vc.isAdmin)) {
      return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    }
    const ready = await readinessOf(req.chamber_id, project);
    const ficha = rules.cleanFicha(project.ficha);
    return res.json({ success: true, data: { ...ready,
      admin_validated_at: project.admin_validated_at, admin_validation_note: project.admin_validation_note,
      contribution: rules.contribution(ficha.presupuesto_eur, {}) } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Validacion de la camara: la decide una persona de la administracion
// (identidad, titular real, sanciones UE/ONU, viabilidad). La plataforma no
// valida nada sola; solo registra quien decidio y cuando.
// =====================================================================
router.post('/:id/validate', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT id, proposer_member_id, plan_status FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    const vc = await viewerContext(req, project);
    if (!vc.isAdmin) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    if (vc.isProposer) return res.status(403).json({ success: false, error: 'El promotor no puede validar su propio proyecto.' });
    if (!['published', 'recruiting', 'fully_staffed', 'pending_signoff', 'recruitment_failed'].includes(project.plan_status)) {
      return res.status(400).json({ success: false, error: `No se valida un proyecto en estado ${project.plan_status}.` });
    }
    const approved = req.body && req.body.approved === true;
    const note = String((req.body && req.body.note) || '').trim().slice(0, 2000);
    if (!approved && !note) return res.status(400).json({ success: false, error: 'Indica el motivo al retirar o denegar la validación.' });
    const [updated] = await sequelize.query(
      `UPDATE projects SET admin_validated_at = ${approved ? 'NOW()' : 'NULL'},
              admin_validated_by = ${approved ? ':m' : 'NULL'}, admin_validation_note = :n, updated_at = NOW()
       WHERE chamber_id = :c AND id = :id RETURNING id, admin_validated_at, admin_validation_note`,
      { replacements: { c: req.chamber_id, id: req.params.id, m: req.member.id, n: note || null }, type: QueryTypes.SELECT }
    );
    try {
      await sequelize.query(
        `INSERT INTO project_messages (chamber_id, project_id, member_id, body, created_at) VALUES (:c, :p, :m, :b, NOW())`,
        { replacements: { c: req.chamber_id, p: req.params.id, m: req.member.id,
          b: approved ? '[SISTEMA] La cámara validó el proyecto.' + (note ? ' Nota: ' + note : '')
                      : '[SISTEMA] La cámara no validó el proyecto. Motivo: ' + note } }
      );
    } catch (_) { /* sin tabla de mensajes */ }
    return res.json({ success: true, data: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// Exportar el plan (Markdown o JSON) para quien tiene acceso completo.
// =====================================================================
router.get('/:id/export', authMiddleware, async (req, res) => {
  try {
    const [project] = await sequelize.query(
      `SELECT p.*, m.first_name || ' ' || m.last_name AS proposer_name
       FROM projects p LEFT JOIN members m ON m.id = p.proposer_member_id
       WHERE p.chamber_id = :c AND p.id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!project) return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    const vc = await viewerContext(req, project);
    const level = rules.accessLevel(project, { ...vc, isAdmin: vc.isAdmin || vc.isSuperadmin });
    if (level !== 'full' || (project.plan_status === 'draft' && !vc.isProposer)) {
      return res.status(404).json({ success: false, error: 'Proyecto no encontrado' });
    }
    const exporter = require('./lib/p2b-export');
    const name = `proyecto-${project.id}`;
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${name}.json"`);
      return res.send(JSON.stringify({ project: { id: project.id, title: project.title, plan_status: project.plan_status },
        ficha: rules.cleanFicha(project.ficha), plan: exporter.publicPlan(project.plan_json) }, null, 2));
    }
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.md"`);
    return res.send(exporter.toMarkdown(project, rules.cleanFicha(project.ficha)));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================================================
// POST /:id/compute-irs -- run the IRS scorer + persist to projects.irs_*
// Anyone who can view the project can recompute; the AI synthesis pass
// will be skipped for non-proposers to keep token cost contained.
// =====================================================================
router.post('/:id/compute-irs', authMiddleware, async (req, res) => {
  try {
    const [proj] = await sequelize.query(
      `SELECT * FROM projects WHERE chamber_id = :c AND id = :id`,
      { replacements: { c: req.chamber_id, id: req.params.id }, type: QueryTypes.SELECT }
    );
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found' });
    if (!proj.plan_json) {
      return res.status(400).json({ success: false, error: 'Project has no plan to score' });
    }

    // Build the team payload the scorer expects: trust scores + proposer flag.
    const teamRows = await sequelize.query(
      `SELECT pm.member_id, m.trust_score,
              (m.id = :proposer) AS is_proposer
       FROM project_members pm JOIN members m ON m.id = pm.member_id
       WHERE pm.chamber_id = :c AND pm.project_id = :p
       UNION
       SELECT m.id AS member_id, m.trust_score, true AS is_proposer
       FROM members m WHERE m.chamber_id = :c AND m.id = :proposer`,
      {
        replacements: { c: req.chamber_id, p: req.params.id, proposer: proj.proposer_member_id },
        type: QueryTypes.SELECT
      }
    );

    // Allow self-recompute by proposer + admins to use AI; everyone else gets
    // the deterministic-only pass (still 0..100, just no LLM cohesion bump).
    const isProposer = proj.proposer_member_id === req.member.id;
    const isAdmin = ['superadmin','admin_global','admin_regional'].includes(req.member.access_level);
    const allowAi = isProposer || isAdmin;
    const explicitAi = req.body && req.body.useAi;
    const useAi = explicitAi === false ? false : allowAi;

    const scorer = require('./lib/project-irs-scorer');
    const result = await scorer.scoreProject(proj, teamRows, { useAi, language: chamberLanguage(req) });

    await sequelize.query(
      `UPDATE projects
       SET irs_score = :s, irs_components = :comp::jsonb, irs_evidence = :ev::jsonb,
           irs_grade = :g, irs_computed_at = NOW(), updated_at = NOW()
       WHERE chamber_id = :c AND id = :id`,
      {
        replacements: {
          c: req.chamber_id, id: req.params.id,
          s: result.score,
          comp: JSON.stringify(result.components),
          ev: JSON.stringify({ ai: result.ai, base_score: result.base_score }),
          g: result.grade
        }
      }
    );

    return res.json({
      success: true,
      data: {
        project_id: parseInt(req.params.id),
        score: result.score,
        score_100: result.score_100,
        base_score: result.base_score,
        grade: result.grade,
        components: result.components,
        ai: result.ai,
        computed_at: result.computed_at
      }
    });
  } catch (err) {
    console.error('[compute-irs]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
