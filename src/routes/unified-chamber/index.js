/**
 * Unified Chamber Router (cv-* / vc-* slugs)
 *
 * Mounted at /:chamber_slug/api/* by src/app.js after resolveChamberFromSlug
 * middleware. Every handler scopes queries by req.chamber_id.
 *
 * Routers:
 *   workspace.js -- /projects/:id/workspace/* (mounted FIRST so it wins over /:id)
 *   projects.js  -- /projects + lifecycle, invitations, signoff, meetings, plan-versions
 *   wp.js        -- /wp/* WordPress-as-system-of-record sync, webhook, SSO
 *   core.js      -- /public/info, /public/members, /auth, /members, /regions,
 *                   /exchange, /metrics, /payments, /admin, /match
 */
const express = require('express');
const router = express.Router();

// Camaras hispanas: todo mensaje del servidor sale en español (regla del
// dueño, 2026-12-17). Va antes que cualquier ruta.
router.use(require('./lib/es-messages').middleware);

// Motor de Directorio Inteligente HISPANOTEC. El router se auto-limita a
// cv-105 y devuelve 404 para cualquier otro slug, asi que montarlo aqui no
// expone nada a las demas camaras. Va ARRIBA para que core.js no se lo trague.
router.use('/directorio', require('./hispanotec'));
// Documentacion: biblioteca de documentos para todos los miembros. Se
// auto-limita a CHAMBER_DOCS_SLUGS (por defecto cv-105); 404 para las demas.
router.use('/documentos', require('./documentos'));
// Ajustes de la integracion con WordPress. Disponible para cualquier camara:
// aqui no hay nada especifico de un tenant, solo su propia configuracion.
router.use('/integrations', require('./integrations'));
router.use('/projects/:id/workspace', require('./workspace'));
router.use('/projects', require('./projects'));
router.use('/wp', require('./wp'));
router.use('/', require('./core'));

module.exports = router;
