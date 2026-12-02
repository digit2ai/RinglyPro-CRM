// src/app.js - Enhanced with Call History Integration, Multi-Client Support, Credit System, User Authentication, and Rachel Voice AI
// Updated: 2026-02-11 - TunjoRacing Fan Portal with password authentication
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Email service
const emailService = require('./services/emailService');

const app = express();

// Multi-Client Configuration
const CLIENT_ID = process.env.CLIENT_ID || 'default';
const CLIENT_NAME = process.env.CLIENT_NAME || 'RinglyPro';
const CLIENT_DOMAIN = process.env.CLIENT_DOMAIN || 'ringlypro.com';

// Middleware - MUST COME BEFORE ROUTES
// Detrás del proxy de Render: IP real del cliente (rate limiting) y req.secure correcto.
app.set('trust proxy', 1);
app.use(cors());

// KanchoAI Stripe webhook - MUST be before body parser for raw body access
try {
  const kanchoCheckout = require('../kancho-ai/src/routes/bridge-checkout');
  app.post('/webhooks/kancho-stripe',
    express.raw({ type: 'application/json' }),
    kanchoCheckout.stripeWebhookHandler
  );
  console.log('✅ Kancho Stripe webhook mounted at /webhooks/kancho-stripe');
} catch (e) {
  console.log('⚠️ Kancho Stripe webhook not available:', e.message);
}

// Subscription Stripe webhook - MUST be before body parser for raw body access
const webhookRoutes = require('./routes/webhooks');
app.use('/webhooks', webhookRoutes);
console.log('✅ Subscription webhook mounted at /webhooks/stripe (before body parser)');

// Per-chamber member-signup Stripe webhook (also requires raw body access)
try {
  const memberStripeWebhook = require('./routes/unified-chamber-stripe-webhook');
  app.use('/api/stripe', memberStripeWebhook);
  console.log('✅ Member-signup Stripe webhook mounted at /api/stripe/member-webhook');
} catch (e) {
  console.log('⚠️ Member-signup Stripe webhook not available:', e.message);
}

// Digit2AI Pricing credit-grant Stripe webhook - MUST be before body parser (raw body)
try {
  const pricingCredits = require('./routes/pricing-credits');
  app.post('/webhooks/pricing-stripe',
    express.raw({ type: 'application/json' }),
    pricingCredits.stripeWebhookHandler
  );
  console.log('✅ Pricing credit webhook mounted at /webhooks/pricing-stripe (before body parser)');
} catch (e) {
  console.log('⚠️ Pricing credit webhook not available:', e.message);
}

// JobUp Stripe webhook — MUST be before the body parser for raw body access.
//
// JobUp's own router already mounts express.raw() on this path, but that router
// is mounted ~2,100 lines below, long after the global express.json() here.
// By then the stream is consumed and req._body is set, so the inner raw()
// SKIPS and the handler falls back to re-serialising the parsed object. Stripe
// signs the exact bytes it sent — pretty-printed JSON — so a re-encode that
// differs only in whitespace fails the signature EVERY time.
//
// This was live: two webhooks rejected, a real $59 taken, no invoice row and
// no referral commission, with a perfectly correct signing secret configured.
// The error text ("Are you passing the raw request body?") says exactly this,
// and it was read as a wrong secret for hours.
//
// Both roots need it: jobup.dev/... (host handler) and /jobup/... (path mount).
app.use(['/api/v1/billing/webhook', '/jobup/api/v1/billing/webhook'], (req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  const isJobUpHost = host === 'jobup.dev' || host === 'www.jobup.dev';
  // On the shared CRM host, only the /jobup-prefixed path is JobUp's.
  if (!isJobUpHost && !req.originalUrl.startsWith('/jobup/')) return next();
  return express.raw({ type: 'application/json' })(req, res, next);
});

// Planea: webhook de Stripe de las cotizaciones. Cuerpo crudo ANTES del parser global
// (mismo motivo que JobUp arriba): una firma de Stripe cubre los bytes exactos.
app.use('/planea/quote/stripe/webhook', express.raw({ type: 'application/json' }));
// Salud Financiera: webhook de Plaid. Su firma (ES256) cubre el SHA-256 de los bytes exactos.
app.use('/projects/api/salud-financiera/plaid/webhook', express.raw({ type: '*/*', limit: '256kb' }));

// WordPress como proveedor de identidad — el webhook monta su propio
// express.raw y DEBE ir antes del parser global: el HMAC cubre los bytes
// exactos que envio WordPress, y si express.json los parsea y reserializa
// primero, ninguna firma vuelve a coincidir. El sintoma seria "401 siempre",
// que desde el lado del socio es indistinguible de un secreto mal copiado.
try {
  app.use('/api/v1/webhooks', require('./routes/wordpressWebhook'));
  console.log('WordPress identity webhook mounted at /api/v1/webhooks/wordpress/users');
} catch (e) { console.log('WordPress identity webhook not loaded:', e.message); }

app.use(express.json({ limit: '500mb' }));
app.use(express.urlencoded({ extended: true, limit: '500mb' }));

// ═════════════════════════════════════════════════════════════════════════
// DOMINIO PROPIO DE ENRUTA: enruta.digit2ai.com
//
// digit2ai.com NO lo sirve esta aplicación. Es un sitio de GoHighLevel
// (sites.ludicrous.cloud detrás de Cloudflare), así que una ruta
// digit2ai.com/enruta NO se puede crear desde este repo por mucho manejador
// de host que se escriba: la petición nunca llega hasta aquí. Esa ruta se
// hace en GHL, con un marco o una redirección.
//
// Lo que sí es nuestro es un subdominio apuntado a Render, y además es la
// mejor opción de las tres: origen propio, el micrófono del orbe de voz no
// depende de permisos prestados por un marco ajeno, y las cookies no serán de
// terceros el día que se encienda ENRUTA_PASSWORD.
//
// Registrado AQUÍ, junto a los demás dominios propios, porque Express empareja
// en orden de registro: el CRM define cientos de rutas más abajo y un
// manejador tardío queda tapado justo en las rutas que el CRM sí define.
//
// El tablero ya pide todo con rutas absolutas /enruta/..., así que lo único
// que hay que mapear es la raíz; el resto pasa sin tocar. Lo que sí hay que
// dejar pasar es el cerebro y la voz del orbe, que los sirve la aplicación
// principal: el orbe deduce su origen del src de su propio script, o sea este
// mismo host, y reescribirle /api/ lo dejaría mudo.
//
// UNA RUTA AJENA TERMINA EN UN 404 DE ENRUTA, NO EN EL CRM. Dejar caer el
// resto serviría el CRM entero en el dominio de la marca: es la lección de
// jobmd.io/admin, que devolvía el login de un producto ajeno.
// ═════════════════════════════════════════════════════════════════════════
const ENRUTA_HOSTS = new Set(['enruta.digit2ai.com', 'www.enruta.digit2ai.com']);
// Servido por la app principal, no por el router de ENRUTA. El orbe de voz
// vive aquí: su script, su cerebro y su voz.
const ENRUTA_PASA_DERECHO = ['/embed/', '/api/voice-agent/', '/api/tts/'];

function enruta404(res) {
  res.status(404).type('html').send('<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<meta name="robots" content="noindex, nofollow"><title>enRuta - página no encontrada</title>' +
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;' +
    'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#fff;' +
    'background:linear-gradient(135deg,#1e3a8a 0%,#3b82f6 100%)}' +
    'h1{font-size:3rem;margin:0}p{opacity:.9;margin:.5rem 0 1.5rem}' +
    'a{display:inline-block;padding:.7rem 1.4rem;border-radius:.5rem;background:#fff;' +
    'color:#1e3a8a;text-decoration:none;font-weight:600}</style></head><body><div>' +
    '<h1>404</h1><p>Esta página no existe en enRuta.</p>' +
    '<a href="/">Ir al tablero</a></div></body></html>');
}

app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!ENRUTA_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://enruta.digit2ai.com' + req.originalUrl);

  const corte = req.url.indexOf('?');
  const ruta = corte === -1 ? req.url : req.url.slice(0, corte);
  const cola = corte === -1 ? '' : req.url.slice(corte);

  // Son datos de ciudadanos: el dominio entero se queda fuera de los índices.
  if (ruta === '/robots.txt') {
    return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  }
  if (ruta === '/' || ruta === '') { req.url = '/enruta/' + cola; return next(); }
  if (ruta === '/health') { req.url = '/enruta/health' + cola; return next(); }
  if (ruta === '/enruta' || ruta.startsWith('/enruta/')) return next();
  if (ENRUTA_PASA_DERECHO.some((pre) => ruta.startsWith(pre))) return next();
  if (ruta === '/favicon.ico' || ruta === '/apple-touch-icon.png') return next();

  return enruta404(res);
});

// ═════════════════════════════════════════════════════════════════════════
// OWN DOMAIN: autodev.digit2ai.com is SpeakUp, the AI Factory.
//
// digit2ai.com/autodev CANNOT be created from this repo — the apex is a
// GoHighLevel site (sites.ludicrous.cloud behind Cloudflare) and the request
// never reaches this app; that path is made in GHL as a redirect or a frame.
// A SUBDOMAIN pointed at Render is ours, and for this product it is the only
// option that works at all: SpeakUp's session cookie is SameSite=Lax, which a
// browser does not send inside a cross-site frame, iPhone Safari blocks
// third-party cookies outright, and a service worker inside someone else's
// frame is refused or partitioned — so an iframe embed would loop on the login
// screen and could never be installed to a home screen.
//
// Registered HERE, beside the other brand domains, because Express matches in
// registration order: the CRM defines hundreds of paths below, and a late
// handler is shadowed on exactly the paths the CRM happens to define.
//
// THE ROOT REDIRECTS; IT DOES NOT REWRITE. Every asset in the vertical is an
// absolute /speakup/... path, the manifest declares scope and start_url under
// /speakup/, and a worker's scope is the directory it was fetched from. Serving
// the app at this host's ROOT would therefore install a PWA whose scope
// EXCLUDES the page that installed it, and register a worker controlling
// nothing — the bug JobUp shipped once and is documented under its own section.
// A 302 keeps the manifest, the worker and every path agreeing with each other.
//
// AN UNOWNED PATH ENDS IN A BRANDED 404, NOT THE CRM. Falling through served
// the whole CRM on a brand domain — the jobmd.io/admin lesson, and what this
// host did before this handler existed: autodev.digit2ai.com/login answered
// with the RinglyPro CRM sign-in, an unrelated product on a Digit2AI address.
// ═════════════════════════════════════════════════════════════════════════
const AUTODEV_HOSTS = new Set(['autodev.digit2ai.com', 'www.autodev.digit2ai.com']);

function autodev404(res) {
  res.status(404).type('html').send('<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<meta name="robots" content="noindex, nofollow"><title>AutoDev - not found</title>' +
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;' +
    'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#fff;background:#0d1117}' +
    'h1{font-size:3rem;margin:0}p{opacity:.72;margin:.5rem 0 1.5rem}' +
    'a{display:inline-block;padding:.7rem 1.4rem;border-radius:.5rem;background:#4fc3e3;' +
    'color:#06222c;text-decoration:none;font-weight:700}</style></head><body><div>' +
    '<h1>404</h1><p>There is no such page on AutoDev.</p>' +
    '<a href="/speakup/">Open AutoDev</a></div></body></html>');
}

app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!AUTODEV_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://autodev.digit2ai.com' + req.originalUrl);

  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  const qs = cut === -1 ? '' : req.url.slice(cut);

  // It is an internal, login-only console over a private repository. The whole
  // domain stays out of every index.
  if (path === '/robots.txt') {
    return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  }
  if (path === '/' || path === '') return res.redirect(302, '/speakup/' + qs);
  if (path === '/health') { req.url = '/speakup/health' + qs; return next(); }
  if (path === '/speakup' || path.startsWith('/speakup/')) return next();
  // A browser asks for these at the root on its own; answer with the app's own
  // marks rather than letting the request fall through to the CRM's.
  if (path === '/favicon.ico') return res.redirect(302, '/speakup/favicon.svg');
  if (path === '/apple-touch-icon.png') return res.redirect(302, '/speakup/apple-touch-icon.png');

  return autodev404(res);
});

// OWN DOMAIN: neohaul.digit2ai.com is the NeoHaul operation platform (verticals/neohaul).
// DNS for digit2ai.com lives in GoHighLevel: a CNAME neohaul -> ringlypro-crm.onrender.com, plus the
// custom domain on Render. The root REDIRECTS to /neohaul/ (it does not rewrite): the session cookie is
// Path=/neohaul and the guide uses absolute /neohaul/ paths. The voice orb's paths pass through. Any other
// path is NeoHaul's own 404, never the CRM.
const NEOHAUL_HOSTS = new Set(['neohaul.digit2ai.com', 'www.neohaul.digit2ai.com']);
function neohaul404(res) {
  res.status(404).type('html').send('<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<meta name="robots" content="noindex, nofollow"><title>NeoHaul - no encontrado</title>' +
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;' +
    'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#fff;background:#14213d}' +
    'h1{font-size:3rem;margin:0}p{opacity:.75;margin:.5rem 0 1.5rem}' +
    'a{display:inline-block;padding:.7rem 1.4rem;border-radius:.5rem;background:#c2410c;' +
    'color:#fff;text-decoration:none;font-weight:700}</style></head><body><div>' +
    '<h1>404</h1><p>Esta página no existe en NeoHaul.</p>' +
    '<a href="/neohaul/">Abrir NeoHaul</a></div></body></html>');
}
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!NEOHAUL_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://neohaul.digit2ai.com' + req.originalUrl);
  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  const qs = cut === -1 ? '' : req.url.slice(cut);
  if (path === '/robots.txt') return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  if (path === '/' || path === '') return res.redirect(302, '/neohaul/' + qs);
  if (path === '/neohaul' || path.startsWith('/neohaul/')) return next();
  if (path.startsWith('/embed/') || path.startsWith('/api/voice-agent/') || path.startsWith('/api/tts/')) return next();
  if (path.startsWith('/d/')) return next(); // facturas y documentos privados de NeoHaul en su propio dominio
  if (path === '/favicon.ico') return res.redirect(302, '/neohaul/favicon-32.png');
  if (path === '/apple-touch-icon.png' || path === '/apple-touch-icon-precomposed.png') return res.redirect(302, '/neohaul/apple-touch-icon.png'); // iOS lo pide en la raíz
  if (path === '/presentacion' || path === '/guia') return res.redirect(302, '/neohaul' + path);
  return neohaul404(res);
});

// ═════════════════════════════════════════════════════════════════════════
// DOMINIO PROPIO: hispanotec.digit2ai.com sirve el recorrido narrado de la
// cámara Hispanotec (cv-105) en su RAÍZ.
//
// digit2ai.com/hispanotec/... NO se puede crear desde este repo. El ápice es
// un sitio de GoHighLevel (sites.ludicrous.cloud detrás de Cloudflare) y la
// petición nunca llega hasta aquí; esa ruta se hace en GHL, con una
// redirección o un marco. Un subdominio apuntado a Render sí es nuestro, y es
// la mejor de las opciones: origen propio, sin permisos prestados por un marco
// ajeno y sin cookies de terceros.
//
// Registrado AQUÍ, junto a los demás dominios propios, porque Express empareja
// en orden de registro: el CRM define cientos de rutas más abajo y un manejador
// tardío queda tapado justo en las rutas que el CRM sí define.
//
// El recorrido pide todo con rutas absolutas (/hispanotec/..., el logo en
// /hispatec/ y la voz en /api/tts/), así que lo único que hay que mapear es la
// raíz. La voz TIENE que pasar sin tocar: la narración la sintetiza la app
// principal en /api/tts/edge, y reescribirle el prefijo dejaría muda a Elvira.
//
// UNA RUTA AJENA TERMINA EN UN 404 DE HISPANOTEC, NO EN EL CRM. Dejar caer el
// resto serviría el CRM entero en el dominio de la marca: es la lección de
// jobmd.io/admin, que devolvía el login de un producto ajeno.
//
// No hace nada hasta que exista el CNAME hacia Render. Mientras tanto el
// recorrido vive en aiagent.ringlypro.com/hispanotec/ecosystem/.
// ═════════════════════════════════════════════════════════════════════════
const HISPANOTEC_HOSTS = new Set(['hispanotec.digit2ai.com', 'www.hispanotec.digit2ai.com']);
// Servido por la app principal: los archivos del recorrido, el logo de la
// cámara y la voz que lo narra.
//
// EL LOGO ES UN ARCHIVO EXACTO, NO EL PREFIJO /hispatec/. Bajo ese prefijo vive
// la plataforma HISPATEC entera — su portada, su whitepaper, su documento
// técnico y su tablero —, y dejar pasar el prefijo la serviría en el dominio de
// marca de la cámara. Es la lección de jobmd.io/admin en pequeño: un producto
// ajeno respondiendo en la dirección de otro. Las cinco referencias de las
// páginas apuntan a este único archivo.
const HISPANOTEC_LOGO = '/hispatec/logo-hispanotec.svg';
const HISPANOTEC_PASA_DERECHO = ['/hispanotec/', '/embed/', '/api/voice-agent/', '/api/tts/'];

function hispanotec404(res) {
  res.status(404).type('html').send('<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>Hispanotec - página no encontrada</title>' +
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;' +
    'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#fff;' +
    'background:radial-gradient(900px 600px at 50% 30%,#0e5387 0%,#07345B 45%,#04182b 100%)}' +
    'h1{font-size:3rem;margin:0}p{opacity:.9;margin:.5rem 0 1.5rem}' +
    'a{display:inline-block;padding:.7rem 1.4rem;border-radius:.5rem;background:#509BCD;' +
    'color:#04182b;text-decoration:none;font-weight:700}</style></head><body><div>' +
    '<h1>404</h1><p>Esta página no existe en Hispanotec.</p>' +
    '<a href="/">Ver el recorrido</a></div></body></html>');
}

app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!HISPANOTEC_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://hispanotec.digit2ai.com' + req.originalUrl);

  const corte = req.url.indexOf('?');
  const ruta = corte === -1 ? req.url : req.url.slice(0, corte);
  const cola = corte === -1 ? '' : req.url.slice(corte);

  if (ruta === '/' || ruta === '') { req.url = '/hispanotec/ecosystem/' + cola; return next(); }
  if (ruta === '/ecosystem' || ruta === '/ecosystem/') { req.url = '/hispanotec/ecosystem/' + cola; return next(); }
  if (ruta === HISPANOTEC_LOGO) return next();
  if (HISPANOTEC_PASA_DERECHO.some((pre) => ruta.startsWith(pre))) return next();
  if (ruta === '/favicon.ico' || ruta === '/apple-touch-icon.png') return next();

  return hispanotec404(res);
});

// ═════════════════════════════════════════════════════════════════════════
// BUYERSLINE DOMAIN: buyersline.app serves the BuyersLine vertical at its ROOT
// (owner request 2026-09-15). www.buyersline.app 301s to the apex.
//
// Registered here with the other brand domains because Express matches in
// registration order. The vertical's router is called directly with baseUrl ''
// so every {{BASE}} in its pages, manifests and worker resolves to the root.
// The voice orb's script, brain and voice are served by the main app and pass
// through untouched; /buyersline/... and /incentiva/... on this host 301 to the
// root equivalent. Anything else ends in the vertical's own 404, never the CRM
// (the jobmd.io/admin lesson). The whole site stays behind the BuyersLine sign-in
// gate until INCENTIVA_SITE_GATE=off.
// ═════════════════════════════════════════════════════════════════════════
const BUYERSLINE_HOSTS = new Set(['buyersline.app', 'www.buyersline.app']);
const BUYERSLINE_PASS_THROUGH = ['/embed/', '/api/voice-agent/', '/api/tts/'];
let buyerslineRootApp = null;
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!BUYERSLINE_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://buyersline.app' + req.originalUrl);
  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  const query = cut === -1 ? '' : req.url.slice(cut);
  if (BUYERSLINE_PASS_THROUGH.some((pre) => path.startsWith(pre))) return next();
  // A SECOND LEADING SLASH IS AN OPEN REDIRECT, NOT A PATH. `//evil.example/x`
  // is a protocol-relative URL: every browser resolves it against the current
  // scheme, so echoing the captured group straight into res.redirect() hands an
  // attacker a phishing link that genuinely begins with this product's own
  // domain. encodeurl() does not touch it and res.location() only special-cases
  // the literal 'back'. Verified against the Express in this repo, then fixed in
  // all three handlers that share this pattern.
  const toPath = (captured) => '/' + String(captured || '').replace(/^\/+/, '');
  const legacy = /^\/(buyersline|incentiva)(\/.*)?$/.exec(path);
  if (legacy) return res.redirect(301, toPath(legacy[2]) + query);
  try {
    if (!buyerslineRootApp) buyerslineRootApp = require('../verticals/incentiva/src/index');
  } catch (e) {
    console.error('[buyersline.app] vertical failed to load:', e.message);
    return res.status(503).type('text').send('BuyersLine is temporarily unavailable.');
  }
  return buyerslineRootApp(req, res, (err) => {
    if (err) return next(err);
    res.status(404).type('text').send('Not found');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// MARAPET DOMAIN: marapet.app serves the MaraPet vertical at its ROOT.
// ISTC x Digit2AI — ISTC owns the device, Digit2AI owns the app and the AI.
//
// Registered here with the other brand domains because Express matches in
// registration order and the CRM defines hundreds of paths below; a handler
// added later would silently shadow only the paths the CRM happens to define.
// The router is called directly with baseUrl '' so every {{BASE}} in its pages,
// its generated manifest and its generated worker resolves to the root — a
// /marapet/-scoped manifest served here would install an app whose scope
// EXCLUDES marapet.app itself (the JobUp PWA bug).
//
// /embed/, /api/voice-agent/ and /api/tts/ pass through to the main app, since
// an orb infers its origin from its own script src. /marapet/... on this host
// 301s to the root equivalent. ANYTHING ELSE ENDS IN MARAPET'S OWN 404, never
// the CRM: falling through served the RinglyPro sign-in on jobmd.io/admin and
// on autodev.digit2ai.com/login, which is a different product with a different
// user table appearing on a customer's domain.
//
// The device ingest endpoint is deliberately NOT redirected anywhere: a collar
// in the field pointed at an older base must keep working.
// ═════════════════════════════════════════════════════════════════════════
const MARAPET_HOSTS = new Set(['marapet.app', 'www.marapet.app']);
// DELIBERATELY EMPTY. The landing now carries Mara (the voice orb), but loads
// it from https://aiagent.ringlypro.com/embed/voice-orb.js, so the orb calls
// that origin's /api/voice-agent/ and /api/tts/ (CORS is open app-wide).
// Forwarding them here would publish an LLM endpoint and a TTS endpoint on a
// second domain for nothing.
const MARAPET_PASS_THROUGH = [];
let marapetRootApp = null;
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!MARAPET_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://marapet.app' + req.originalUrl);
  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  const query = cut === -1 ? '' : req.url.slice(cut);
  if (MARAPET_PASS_THROUGH.some((pre) => path.startsWith(pre))) return next();
  // A SECOND LEADING SLASH IS AN OPEN REDIRECT, NOT A PATH. `//evil.example/x`
  // is a protocol-relative URL: every browser resolves it against the current
  // scheme, so echoing the captured group straight into res.redirect() hands an
  // attacker a phishing link that genuinely begins with this product's own
  // domain. encodeurl() does not touch it and res.location() only special-cases
  // the literal 'back'. Verified against the Express in this repo, then fixed in
  // all three handlers that share this pattern.
  const toPath = (captured) => '/' + String(captured || '').replace(/^\/+/, '');
  const legacy = /^\/marapet(\/.*)?$/.exec(path);
  if (legacy) return res.redirect(301, toPath(legacy[1]) + query);
  try {
    if (!marapetRootApp) marapetRootApp = require('../verticals/marapet/src/index');
  } catch (e) {
    console.error('[marapet.app] vertical failed to load:', e.message);
    return res.status(503).type('text').send('MaraPet is temporarily unavailable.');
  }
  return marapetRootApp(req, res, (err) => {
    if (err) return next(err);
    res.status(404).type('text').send('Not found');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// SYNTHEX AI DOMAIN: synthexsai.com (with the extra 's': the domain the owner
// bought; synthexai.com belongs to someone else) serves the Synthex AI landing at its ROOT
// (client Gustavo; same page as aiagent.ringlypro.com/SynthexAI).
//
// Registered with the other brand domains, near the top, for the same reason:
// Express matches in registration order. www 301s to the apex. ONLY the three
// paths the page itself calls fall through to the main app: the embedded brain
// animation, the narration voice and the demo-request form. Everything else
// ends in a Synthex 404, never the CRM (the jobmd.io/admin lesson). Exact path
// matches only, so no redirect here ever echoes a caller-supplied path.
// ═════════════════════════════════════════════════════════════════════════
const SYNTHEX_HOSTS = new Set(['synthexsai.com', 'www.synthexsai.com']);
const SYNTHEX_PASS_THROUGH = new Set([
  '/ringlypro-architect-factory.html',          // the live MCP brain (iframe, ?brand=synthex)
  '/api/tts/edge',                              // Lina / Ava voice
  '/embed/voice-orb.js',                        // Lina, the conversational assistant
  '/api/voice-agent/config',                    // her persona boot payload
  '/api/voice-agent/chat',                      // her brain (books meetings via /api/synthex-lina, loopback only)
  '/api/synthex-lina/public/slots',             // demo form: free times on 3 days
  '/api/synthex-lina/public/book',              // demo form: book one + Synthex-branded email confirmation
  '/projects/api/v1/intake/public/request',     // "Agendar demostración" form
  '/api/gsm-proposal/config',                   // Global System Monitor proposal: prices
  '/api/gsm-proposal/checkout'                  // Global System Monitor proposal: Stripe checkout
]);
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!SYNTHEX_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://synthexsai.com' + req.originalUrl);
  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  if (SYNTHEX_PASS_THROUGH.has(path)) return next();
  // Synthex SAI Discovery: the Discovery module, in Spanish under the Synthex
  // brand (verticals/discovery picks the brand from this host). It owns every
  // path beneath /discovery, including its own /api, /mcp and /extension.
  if (path === '/discovery' || path.startsWith('/discovery/')) return next();
  if (path === '/' || path === '/index.html') {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(require('path').join(__dirname, '../public/synthexai/index.html'));
  }
  // The narrated business-automation deck (a Synthex copy of vision2ai.app/pymes).
  if (path === '/pymes') return res.redirect(301, '/pymes/');
  if (path === '/pymes/' || path === '/pymes/index.html') {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(require('path').join(__dirname, '../public/synthexai/pymes/index.html'));
  }
  // "Horas liberadas por automatización": its own page, also framed inside the /pymes/ deck.
  if (path === '/pymes/calculadora') return res.redirect(301, '/pymes/calculadora/');
  if (path === '/pymes/calculadora/' || path === '/pymes/calculadora/index.html') {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(require('path').join(__dirname, '../public/synthexai/pymes/calculadora/index.html'));
  }
  if (path === '/pymes/og.jpg') {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(require('path').join(__dirname, '../public/synthexai/pymes/og.jpg'));
  }
  // Link-preview image and icons (WhatsApp, iMessage, LinkedIn read og:image).
  if (path === '/og.jpg' || path === '/icon-512.png' || path === '/apple-touch-icon.png' || path === '/stripe-logo.png' || path === '/stripe-product.png') {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(require('path').join(__dirname, '../public/synthexai', path.slice(1)));
  }
  // Global System Monitor teaser (Dalia deck + simulator). Exact files only, so
  // nothing here serves a path the caller made up.
  if (path === '/global-system-monitor') return res.redirect(301, '/global-system-monitor/');
  const GSM_FILES = { '/global-system-monitor/': 'index.html', '/global-system-monitor/index.html': 'index.html', '/global-system-monitor/style.css': 'style.css', '/global-system-monitor/app.js': 'app.js', '/global-system-monitor/propuesta/': 'propuesta/index.html', '/global-system-monitor/propuesta/index.html': 'propuesta/index.html' };
  if (path === '/global-system-monitor/propuesta') return res.redirect(301, '/global-system-monitor/propuesta/');
  if (GSM_FILES[path]) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(require('path').join(__dirname, '../public/global-system-monitor', GSM_FILES[path]));
  }
  if (path === '/synthexai/icon-512.png') {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(require('path').join(__dirname, '../public/synthexai/icon-512.png'));
  }
  if (path === '/embed/book-meeting.js') return next();          // the "Agendar" button on the teaser's last slide
  if (/^\/synthexai\/?$/i.test(path)) return res.redirect(301, '/');
  res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthex SAI</title><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0B0F17;color:#fff;font:16px Inter,system-ui,sans-serif;text-align:center"><div><p style="color:#94A3B8">Página no encontrada · Page not found</p><a href="/" style="color:#00F2FE">synthexsai.com</a></div></body>');
});

// ═════════════════════════════════════════════════════════════════════════
// LABORA DOMAIN: grupolabora.com (Colombia; Isabel Bueno, Alejandro Rojas, Juan
// Alberto Bueno, Eduardo de Lima, Manuel Stagg). The synthexsai.com landing, deck
// and calculator under the Labora brand, built by scripts/build-grupolabora.js
// into public/grupolabora/. Same rules as the Synthex handler: www 301s to the
// apex, exact files only, only the paths the pages call fall through, and
// everything else ends in a Labora 404, never the CRM (before this handler the
// domain served the CRM dashboard).
// ═════════════════════════════════════════════════════════════════════════
const LABORA_HOSTS = new Set(['grupolabora.com', 'www.grupolabora.com']);
const LABORA_FILES = {
  '/': 'index.html', '/index.html': 'index.html',
  '/pymes/': 'pymes/index.html', '/pymes/index.html': 'pymes/index.html',
  '/pymes/calculadora/': 'pymes/calculadora/index.html', '/pymes/calculadora/index.html': 'pymes/calculadora/index.html',
  '/og.jpg': 'og.jpg', '/pymes/og.jpg': 'pymes/og.jpg', '/icon-512.png': 'icon-512.png',
  '/apple-touch-icon.png': 'apple-touch-icon.png', '/logo.png': 'logo.png'
};
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!LABORA_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://grupolabora.com' + req.originalUrl);
  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  if (SYNTHEX_PASS_THROUGH.has(path) || path === '/embed/book-meeting.js') return next();
  if (path === '/pymes') return res.redirect(301, '/pymes/');
  if (path === '/pymes/calculadora') return res.redirect(301, '/pymes/calculadora/');
  const file = LABORA_FILES[path];
  if (file) {
    res.setHeader('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=86400');
    return res.sendFile(require('path').join(__dirname, '../public/grupolabora', file));
  }
  res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Labora</title><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F7F9FC;color:#021A33;font:16px Inter,system-ui,sans-serif;text-align:center"><div><p style="color:#475569">Página no encontrada · Page not found</p><a href="/" style="color:#02427F">grupolabora.com</a></div></body>');
});

// ═════════════════════════════════════════════════════════════════════════
// LEVELUP MEDIA MARKETING DOMAIN: levelupmediamarketing.com serves the
// verticals/levelup router at its ROOT (baseUrl ''), so every {{BASE}} in its
// pages, manifest and worker resolves to the root. www 301s to the apex.
// The voice orb's script, brain and voice pass through to the main app;
// /levelupmediamarketing/... on this host 301s to the root path. Anything else
// ends in LevelUp's own branded 404, never the CRM (the jobmd.io/admin lesson).
// ═════════════════════════════════════════════════════════════════════════
const LEVELUP_HOSTS = new Set(['levelupmediamarketing.com', 'www.levelupmediamarketing.com']);
const LEVELUP_PASS_THROUGH = ['/embed/', '/api/voice-agent/', '/api/tts/'];
let levelupRootApp = null;
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!LEVELUP_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) return res.redirect(301, 'https://levelupmediamarketing.com' + req.originalUrl);
  const cut = req.url.indexOf('?');
  const path = cut === -1 ? req.url : req.url.slice(0, cut);
  const query = cut === -1 ? '' : req.url.slice(cut);
  if (LEVELUP_PASS_THROUGH.some((pre) => path.startsWith(pre))) return next();
  // A SECOND LEADING SLASH IS AN OPEN REDIRECT, NOT A PATH. `//evil.example/x`
  // is a protocol-relative URL: every browser resolves it against the current
  // scheme, so echoing the captured group straight into res.redirect() hands an
  // attacker a phishing link that genuinely begins with this product's own
  // domain. encodeurl() does not touch it and res.location() only special-cases
  // the literal 'back'. Verified against the Express in this repo, then fixed in
  // all three handlers that share this pattern.
  const toPath = (captured) => '/' + String(captured || '').replace(/^\/+/, '');
  const legacy = /^\/levelupmediamarketing(\/.*)?$/.exec(path);
  if (legacy) return res.redirect(301, toPath(legacy[1]) + query);
  try {
    if (!levelupRootApp) levelupRootApp = require('../verticals/levelup/src/index');
  } catch (e) {
    console.error('[levelupmediamarketing.com] vertical failed to load:', e.message);
    return res.status(503).type('text').send('LevelUp Media Marketing is temporarily unavailable.');
  }
  return levelupRootApp(req, res, (err) => {
    if (err) return next(err);
    res.status(404).type('text').send('Not found');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// THE ARCHITECT DISPATCH BOARD — /architect, password-gated
//
// The /ringlypro-architect reference: its modes, the seven build phases, the
// 89-agent bench, the routing table and the house patterns.
//
// digit2ai.com/architect CANNOT BE CREATED FROM THIS REPO. The apex is a
// GoHighLevel site (sites.ludicrous.cloud behind Cloudflare, currently
// 162.159.140.166) and the request never reaches this app — the same wall
// that stopped digit2ai.com/enruta and digit2ai.com/hispanotec. That path is
// made in GHL, as a redirect or a frame. A subdomain pointed at Render IS
// ours, so architect.digit2ai.com is handled here and starts working the
// moment the CNAME exists; until then the board lives at
// aiagent.ringlypro.com/architect.
//
// Registered HERE with the other custom domains because Express matches in
// registration order and the CRM defines hundreds of paths below.
//
// The gate is in routes/architect-board.js; credentials come from
// ARCHITECT_USER / ARCHITECT_PASSWORD and have NO default, so an unset
// variable closes the board rather than opening it. The page itself is in
// src/views/, deliberately outside the express.static root below.
// ═════════════════════════════════════════════════════════════════════════
const ARCHITECT_HOSTS = new Set(['architect.digit2ai.com', 'www.architect.digit2ai.com']);

app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!ARCHITECT_HOSTS.has(host)) return next();
  if (host.startsWith('www.')) {
    return res.redirect(301, 'https://architect.digit2ai.com' + req.originalUrl);
  }
  const cut = req.url.indexOf('?');
  const routePath = cut === -1 ? req.url : req.url.slice(0, cut);
  const tail = cut === -1 ? '' : req.url.slice(cut);

  // The board is the whole point of this host: its root and its health check
  // are the only two things it answers. Everything else would otherwise fall
  // through and serve the entire CRM on a brand subdomain.
  if (routePath === '/' || routePath === '') { req.url = '/architect' + tail; return next(); }
  if (routePath === '/health') { req.url = '/architect/health' + tail; return next(); }
  if (routePath.startsWith('/architect')) return next();
  if (routePath === '/favicon.ico' || routePath === '/apple-touch-icon.png') return next();

  return res.redirect(302, 'https://architect.digit2ai.com/');
});

let architectBoardError = null;
try {
  app.use('/architect', require('./routes/architect-board'));
  console.log('Architect Dispatch Board mounted at /architect' +
    (process.env.ARCHITECT_USER && process.env.ARCHITECT_PASSWORD
      ? ''
      : '  [CLOSED — set ARCHITECT_USER and ARCHITECT_PASSWORD]'));
} catch (e) {
  architectBoardError = e;
  console.error('Architect Dispatch Board failed to mount:', e.message);
}
app.get('/debug/architect-board-error', (req, res) => {
  res.json({
    mounted: !architectBoardError,
    error: architectBoardError ? architectBoardError.message : null,
    stack: architectBoardError ? String(architectBoardError.stack).split('\n').slice(0, 8) : null
  });
});

// ═════════════════════════════════════════════════════════════════════════
// CUSTOM DOMAIN: lawncopilot.com serves the Lawn Co-Pilot app at its ROOT
//
// Registered HERE, before any other route, because Express matches in
// registration order — mounted after the main app's own '/' and '/health'
// this never fires and the domain silently serves RinglyPro instead.
//
// The slug is a company's whole web address and goes on a truck, so it has to
// read lawncopilot.com/green-acres, not lawncopilot.com/lawncopilot/green-acres.
//   1. www redirects to the apex once, so links and cookies have one home
//   2. assets carrying the /lawncopilot prefix are served silently in place,
//      so absolute paths in the HTML resolve with no extra round trip
//   3. prefixed PAGE urls 301 to the clean path, so the address bar ends
//      canonical without paying a redirect on every stylesheet
// aiagent.ringlypro.com/lawncopilot keeps working exactly as before.
// ═════════════════════════════════════════════════════════════════════════
const LAWNCOPILOT_HOSTS = new Set(['lawncopilot.com', 'www.lawncopilot.com']);
const LAWNCOPILOT_ASSET = /\.[a-z0-9]{2,16}$/i;
let lawncopilotRootApp = null;
try {
  lawncopilotRootApp = require('../verticals/lawncopilot/src/index');
} catch (e) {
  console.log('⚠️ Lawn Co-Pilot root mount unavailable:', e.message);
}

app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().split(':')[0];
  if (!LAWNCOPILOT_HOSTS.has(host) || !lawncopilotRootApp) return next();

  if (host === 'www.lawncopilot.com') {
    return res.redirect(301, 'https://lawncopilot.com' + req.originalUrl);
  }

  if (req.url === '/lawncopilot' || req.url.startsWith('/lawncopilot/')) {
    // Collapse leading slashes. Stripping the prefix from '/lawncopilot//api/x'
    // yields '//api/x', which as a Location header is PROTOCOL-RELATIVE — the
    // browser reads it as https://api/x and fails DNS. The same shape is an
    // open redirect ('/lawncopilot//evil.com' -> https://evil.com), so this is
    // a correctness AND a safety fix.
    const clean = (req.url.slice('/lawncopilot'.length) || '/').replace(/^\/{2,}/, '/');
    const pathOnly = clean.split('?')[0];
    if (LAWNCOPILOT_ASSET.test(pathOnly) || req.method !== 'GET') req.url = clean;
    else return res.redirect(301, clean);
  }

  req.lawncopilotRoot = true;
  return lawncopilotRootApp(req, res, next);
});


// ═════════════════════════════════════════════════════════════════════════
// JOBUP HOST ROUTING — jobup.dev and <name>.jobup.dev
//
// REGISTERED HERE, BEFORE THE CRM'S OWN PATHS, FOR THE REASON THE LAWNCOPILOT
// BLOCK ABOVE SPELLS OUT: Express matches in registration order.
//
// These handlers used to sit ~2,000 lines further down, after hundreds of CRM
// routes. Every one of those paths therefore SHADOWED JobUp on jobup.dev, and
// the failure is silent and specific: only the exact paths the CRM happens to
// define break, so the site looks fine until someone opens one of them.
// It was found when jobup.dev/admin served the CamaraVirtual Platform Admin
// login — the CRM registers app.get(['/admin','/admin/']) long before this —
// while jobup.dev/admin/ops, which the CRM does NOT define, worked correctly.
//
// Anything JobUp does not handle still falls through to the CRM, so the two
// shared routes below stay reachable.
// ═════════════════════════════════════════════════════════════════════════
let jobupHostApp = null;
try {
  jobupHostApp = require('../verticals/jobup/src/index');

  // 1. Subscriber sites: <name>.jobup.dev.
  app.use(jobupHostApp.subscriberSite);

  // 2. Apex + www for EVERY BRAND THE ENGINE SERVES.
  //
  // JobMD.io is a replica of JobUp.dev for doctors, surgeons and medical staff
  // — same landing page, same dashboard, same emails, same colours. It is
  // therefore the SAME ENGINE with a different brand record, not a second
  // codebase: see verticals/jobup/src/brand.js. Two copies of 21,000 lines
  // would agree today and disagree by the end of the quarter.
  //
  // The brand is stamped on the request here rather than sniffed deeper down,
  // so exactly one place decides which product a visitor is looking at.
  const JU_BRAND = require('../verticals/jobup/src/brand');
  app.use((req, res, next) => {
    const host = (req.get('host') || '').toLowerCase().split(':')[0];
    const brand = JU_BRAND.byHost(host);
    if (!brand) return next();
    // /api/tts is the shared CRM voice route — let it through untouched.
    if (req.path.startsWith('/api/tts')) return next();
    req.jobupBrand = brand.id;
    return jobupHostApp(req, res, next);
  });
} catch (e) {
  console.log('⚠️ JobUp host routing unavailable:', e.message);
}


// ═════════════════════════════════════════════════════════════════════════
// JOBMD.IO HOST ROUTING — jobmd.io and www.jobmd.io
//
// REGISTERED HERE FOR THE SAME REASON AS THE JOBUP BLOCK ABOVE: Express
// matches in registration order, and the CRM defines hundreds of paths below
// this point. Registering the handler after them would silently shadow only
// the paths the CRM happens to define — jobmd.io/admin would serve someone
// else's login while jobmd.io/health worked fine, which is the worst kind of
// bug to find in production.
//
// The whole domain is served in place so the address bar stays on jobmd.io.
// JobMD self-mounts /api/tts (see verticals/jobmd/src/index.js) so Ava's
// narration is same-origin here; nothing needs to fall through for voice.
// Anything JobMD does not handle still falls through to the CRM.
// ═════════════════════════════════════════════════════════════════════════
//
// STOOD DOWN, NOT DELETED. jobmd.io now serves the JobUp engine under the
// JobMD brand (the block above). The original JobMD vertical — the hospital
// dashboard, the hospital intake, the recruiter intake and the eleven-agent
// pipeline — is intact and still mounted at /jobmd-legacy, because it is
// wanted later. It simply no longer answers on the public domain.
//
// JOBMD_LEGACY_HOST=1 hands jobmd.io back to it, which is the whole point of
// disabling rather than removing: the way back is a variable, not a rebuild.
try {
  const jobmdHostApp = require('../verticals/jobmd/src/index');
  if (process.env.JOBMD_LEGACY_HOST === '1') {
    app.use((req, res, next) => {
      const host = (req.get('host') || '').toLowerCase().split(':')[0];
      if (host !== 'jobmd.io' && host !== 'www.jobmd.io') return next();
      return jobmdHostApp(req, res, next);
    });
    console.log('JobMD LEGACY host routing active (JOBMD_LEGACY_HOST=1)');
  } else {
    console.log('JobMD.io served by the JobUp engine (brand: jobmd); legacy vertical at /jobmd-legacy');
  }
} catch (e) {
  console.log('⚠️ JobMD legacy vertical unavailable:', e.message);
}


// Custom domain: camaravirtual.app
// Root '/' serves the Spanish marketing landing DIRECTLY (no rewrite to
// /chamber/hispamind/, which would now bounce through the legacy 301
// redirect). Other paths pass through unchanged so per-chamber slugs,
// signup, API, and static assets all work normally.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'camaravirtual.app' || host === 'www.camaravirtual.app') {
    const p = req.path;
    // Root: serve the Spanish marketing landing directly. Mark the request
    // as internally rewritten so the legacy /chamber/<prefix>/ redirect skips it.
    if (p === '/' || p === '') {
      req._skipLegacyRedirect = true;
      // Prevent browsers from re-using the old cached 301 to /cv-1/
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      req.url = '/chamber/hispamind/index.html';
      return next();
    }
    // Bare /dashboard/ and /login -- old links/bookmarks. Without a chamber
    // slug the dashboard JS computes BASE='' and login POSTs hit /api/auth/login
    // which does not exist. 301 to /cv-1/* (HispaMind, the original chamber
    // on this domain) so credentials work.
    if (p === '/dashboard' || p === '/dashboard/') {
      return res.redirect(301, '/cv-1/dashboard/');
    }
    if (p === '/login' || p === '/login/') {
      return res.redirect(301, '/cv-1/login');
    }
    // Signup wizard root → Spanish wizard
    if (p === '/signup' || p === '/signup/') {
      req.url = '/signup/index.html';
      return next();
    }
    // Marketing-landing static fallbacks: /presentation.html, /script.js, etc.
    // anything that's not a chamber slug or known route should look under
    // public/chamber/hispamind/ for legacy assets the landing page references.
    const isSlug = /^\/(cv|vc)-\d+(\/|$)/.test(p);
    const isKnownRoute = p.startsWith('/api/') || p.startsWith('/chamber/') ||
                         p.startsWith('/signup/') || p.startsWith('/dashboard/') ||
                         p.startsWith('/audio/') || p.startsWith('/img/') ||
                         p.startsWith('/chamber-landing/') || p.startsWith('/all-in-one/');
    if (!isSlug && !isKnownRoute && /\.(html|css|js|png|jpg|jpeg|gif|svg|webp|ico|mp4|webm|pdf|mp3|m4a|ogg|wav|woff|woff2|ttf|otf|json)$/i.test(p)) {
      const fs = require('fs');
      const candidate = path.join(__dirname, '..', 'public', 'chamber', 'hispamind', p);
      if (fs.existsSync(candidate)) {
        req._skipLegacyRedirect = true;
        req.url = '/chamber/hispamind' + p;
        return next();
      }
    }
  }
  next();
});

// Custom domain: tornaidioma.com → Torna Idioma app (served under /Torna_Idioma).
// The Torna Idioma frontend is a React SPA built with base '/Torna_Idioma/', so we
// keep that mount and send the bare domain there. Host-gated: zero effect on any
// other domain. ACME challenges pass through so Render can issue/renew TLS.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'tornaidioma.com' || host === 'www.tornaidioma.com') {
    const p = req.path;
    if (p.startsWith('/.well-known/')) return next(); // let Render issue SSL certs
    if (p === '/Torna_Idioma' || p.startsWith('/Torna_Idioma/')) return next(); // app + SPA assets
    // Neural TTS (Ava/Dalia/Blessica) must stay same-origin on the custom domain,
    // otherwise the orientation page's voice is a cross-origin request from a host
    // that redirects everything else back to the app.
    if (p.startsWith('/api/tts')) return next();
    // Vanity path: tornaidioma.com/modules serves the curriculum in place, so the
    // address bar keeps the short URL instead of bouncing to /Torna_Idioma/modules.
    // Same for /orientation, the student walkthrough, and /presentation, the
    // Ava-narrated animated explainer.
    const vanity = {
      '/modules': '/Torna_Idioma/modules',
      '/orientation': '/Torna_Idioma/orientation',
      '/presentation': '/Torna_Idioma/presentation',
      '/presentacion': '/Torna_Idioma/presentacion'   // Spanish copy, narrated by Dalia
    };
    const target = vanity[p] || vanity[p.replace(/\/$/, '')];
    if (target) {
      req.url = target + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
      return next();
    }
    return res.redirect(302, '/Torna_Idioma/'); // everything else → the app
  }
  next();
});

// Custom domain: maramed.app → MaraMed rPPG vital-signs app.
// Bare domain root serves the MaraMed marketing landing (public/maramed-landing.html);
// the app itself stays at maramed.app/maramed (existing mount) and static assets
// (/maramed-icon.svg, /maramed-logo.svg) pass through unchanged. Host-gated: zero
// effect on any other domain. ACME challenges pass through for TLS issuance.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'maramed.app' || host === 'www.maramed.app') {
    const p = req.path;
    if (p.startsWith('/.well-known/')) return next(); // let Render issue SSL certs
    if (host === 'www.maramed.app') return res.redirect(301, 'https://maramed.app' + req.originalUrl); // www → apex
    if (p === '/' || p === '' || p === '/index.html') {
      req.url = '/maramed-landing.html'; // static middleware serves it; browser URL stays maramed.app/
      return next();
    }
    return next(); // /maramed (the app), /maramed-icon.svg, etc. all resolve normally
  }
  next();
});

// Once maramed.app is live, forward the old aiagent URL to the vanity domain.
// GATED behind MARAMED_VANITY_REDIRECT so it never breaks the live page before
// DNS/TLS for maramed.app is verified. Set MARAMED_VANITY_REDIRECT=1 in Render
// after the custom domain resolves. Skips when already on the vanity domain.
app.get('/maramed-landing.html', (req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'maramed.app' || host === 'www.maramed.app') return next();
  if (process.env.MARAMED_VANITY_REDIRECT === '1') {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(301, 'https://maramed.app/' + qs);
  }
  next();
});

// Custom domain: equimind.app → Evaluación del Caballo de Paso Fino app.
// The horse app is a self-contained Express sub-app (client-builds/…). For this
// host we invoke it DIRECTLY at the domain root so URLs stay clean
// (equimind.app/inicio, /panel, /juez, /login) and its templates compute BASE='/'
// automatically (req.baseUrl is '' when the sub-app runs unmounted). Host-gated:
// zero effect on any other domain. ACME challenges pass through for TLS issuance.
let __equimindApp = null;
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host !== 'equimind.app' && host !== 'www.equimind.app') return next();
  const p = req.path;
  if (p.startsWith('/.well-known/')) return next(); // let Render issue/renew SSL
  if (!__equimindApp) {
    try { __equimindApp = require('../client-builds/evaluacion-del-caballo-de-paso-fino'); }
    catch (e) { return next(); }
  }
  // Bare domain → the landing page.
  if (p === '/' || p === '') {
    const qs = req.url.indexOf('?') > -1 ? req.url.slice(req.url.indexOf('?')) : '';
    req.url = '/inicio' + qs;
  }
  return __equimindApp(req, res, next);
});

// Custom domain: roundshare.app → RoundShare landing (client-builds/roundshare).
// Self-contained Express sub-app; invoked DIRECTLY at the domain root so the bare
// domain shows the landing (roundshare.app/, /simulator, /app). The landing's
// absolute "/roundshare/..." asset + simulator links are stripped of the mount
// prefix here so the SAME file works on both roundshare.app and
// aiagent.ringlypro.com/roundshare. Shared backend (/api/tts/edge, etc.) and ACME
// challenges pass straight through. Host-gated: zero effect on other domains.
let __roundshareApp = null;
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host !== 'roundshare.app' && host !== 'www.roundshare.app') return next();
  if (req.path.startsWith('/.well-known/')) return next(); // Render SSL issuance
  if (req.url.startsWith('/api/')) return next();          // shared backend (TTS, etc.)
  if (!__roundshareApp) {
    try { __roundshareApp = require('../client-builds/roundshare'); }
    catch (e) { return next(); }
  }
  if (req.url === '/roundshare') req.url = '/';
  else if (req.url.startsWith('/roundshare/')) req.url = req.url.slice('/roundshare'.length);
  return __roundshareApp(req, res, next);
});

// Custom domain: virtualchamber.app
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'virtualchamber.app' || host === 'www.virtualchamber.app') {
    const p = req.path;
    if (p === '/' || p === '') {
      req._skipLegacyRedirect = true;
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      req.url = '/chamber/virtualchamber/index.html';
      return next();
    }
    // Bare /dashboard/ and /login -- 301 to the original VirtualChamber
    // chamber slug so the dashboard JS gets a real chamber to scope to.
    if (p === '/dashboard' || p === '/dashboard/') {
      return res.redirect(301, '/cv-1/dashboard/');
    }
    if (p === '/login' || p === '/login/') {
      return res.redirect(301, '/cv-1/login');
    }
    if (p === '/signup' || p === '/signup/') {
      req.url = '/signup/en.html';
      return next();
    }
    // Marketing-landing static fallbacks for English landing
    const isSlug = /^\/(cv|vc)-\d+(\/|$)/.test(p);
    const isKnownRoute = p.startsWith('/api/') || p.startsWith('/chamber/') ||
                         p.startsWith('/signup/') || p.startsWith('/dashboard/') ||
                         p.startsWith('/audio/') || p.startsWith('/img/') ||
                         p.startsWith('/chamber-landing/') || p.startsWith('/all-in-one/');
    if (!isSlug && !isKnownRoute && /\.(html|css|js|png|jpg|jpeg|gif|svg|webp|ico|mp4|webm|pdf|mp3|m4a|ogg|wav|woff|woff2|ttf|otf|json)$/i.test(p)) {
      const fs = require('fs');
      const candidate = path.join(__dirname, '..', 'public', 'chamber', 'virtualchamber', p);
      if (fs.existsSync(candidate)) {
        req._skipLegacyRedirect = true;
        req.url = '/chamber/virtualchamber' + p;
        return next();
      }
    }
  }
  next();
});

// Custom domain: imagingmind.app -> ImagingMind (/msk)
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'imagingmind.app' || host === 'www.imagingmind.app') {
    const p = req.path;
    // On the custom domain the SPA router basename is '/', so browser-facing SPA
    // routes like /msk/cases/17 don't match any route and render a 404. Redirect
    // navigational /msk/* URLs to their root-relative form. Assets/API/health under
    // /msk must still pass through untouched (they legitimately live at /msk/*).
    if (p.startsWith('/msk/') && req.method === 'GET' &&
        !p.startsWith('/msk/api/') && !p.startsWith('/msk/assets/') &&
        !p.startsWith('/msk/health') && !/\.[a-z0-9]+$/i.test(p)) {
      const stripped = p.slice('/msk'.length) || '/';
      const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      return res.redirect(301, stripped + qs);
    }
    // Already under /msk — pass through
    if (p.startsWith('/msk')) return next();
    // Static assets (audio, images) — pass through
    if (p.startsWith('/audio/') || p.startsWith('/api/')) return next();
    // Demo presentation — serve from public
    if (p === '/demo' || p === '/demo/') {
      req.url = '/imagingmind-demo.html';
      return next();
    }
    // Rewrite root and all other paths to /msk
    req.url = '/msk' + (p === '/' ? '/' : p);
  }
  next();
});

// Custom domain: surgicalmind.app -> redirect naked to www for consistent API calls
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'surgicalmind.app') {
    return res.redirect(301, 'https://www.surgicalmind.app' + req.originalUrl);
  }
  next();
});

// ── SurgicalMind "Intuitive Space" gate (owner request 2026-05-26) ──────────────
// J. Cohen Googled "Surgical Mind AI" and reached the platform publicly. Per meeting
// notes, the entire surgicalmind.app domain must sit behind a username/password.
// HTTP Basic Auth gates EVERYTHING on this host (landing, presentation, whitepaper,
// /intuitive dashboard + API + proposal links). The internal team's own access via
// aiagent.ringlypro.com/intuitive is unaffected. Credentials are env-overridable.
// To open the site back up publicly: set env SURGICALMIND_PUBLIC=1.
const SM_AUTH_USER = process.env.SURGICALMIND_AUTH_USER || 'intuitive';
const SM_AUTH_PASS = process.env.SURGICALMIND_AUTH_PASS || 'IntuitiveSpace2026';
// Owner access: the same account used everywhere else in the ecosystem, so the owner
// never has to remember a second pair for a domain he owns. Username match is
// case-insensitive (an email typed into a browser dialog is not reliably lowercase).
// SURGICALMIND_OWNER_PASS falls back to the shared LAWNCOPILOT_MSTAGG_PASSWORD, so one
// rotation covers both. Set SURGICALMIND_OWNER_PASS='' to disable this pair entirely.
const SM_OWNER_USER = (process.env.SURGICALMIND_OWNER_EMAIL || 'mstagg@digit2ai.com').toLowerCase();
const SM_OWNER_PASS = process.env.SURGICALMIND_OWNER_PASS !== undefined
  ? process.env.SURGICALMIND_OWNER_PASS
  : (process.env.LAWNCOPILOT_MSTAGG_PASSWORD || 'Palindrome@7');
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host !== 'www.surgicalmind.app' && host !== 'surgicalmind.app') return next();
  if (process.env.SURGICALMIND_PUBLIC === '1') return next();
  const hdr = req.get('authorization') || '';
  if (hdr.startsWith('Basic ')) {
    try {
      // Split on the FIRST colon only - a password may legitimately contain one.
      const raw = Buffer.from(hdr.slice(6), 'base64').toString('utf8');
      const i = raw.indexOf(':');
      const u = i === -1 ? raw : raw.slice(0, i);
      const p = i === -1 ? '' : raw.slice(i + 1);
      if (u === SM_AUTH_USER && p === SM_AUTH_PASS) return next();
      if (SM_OWNER_PASS && u.toLowerCase() === SM_OWNER_USER && p === SM_OWNER_PASS) return next();
    } catch (e) {}
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="SurgicalMind - Intuitive Space", charset="UTF-8"');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.status(401).type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Restricted</title><style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#cbd5e1;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}.b{text-align:center;max-width:420px;padding:32px}h1{font-size:20px;color:#fff;margin:0 0 8px}p{font-size:14px;line-height:1.6;color:#94a3b8;margin:0}</style></head><body><div class="b"><h1>Restricted access</h1><p>This is a private workspace. Sign in with the credentials provided to you.</p></div></body></html>');
});

// Custom domain: www.surgicalmind.app -> SurgicalMind AI platform
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'www.surgicalmind.app') {
    const p = req.path;
    // Pass through /intuitive API and dashboard routes
    if (p.startsWith('/intuitive')) return next();
    if (p.startsWith('/api/tts')) return next();
    // Presentation
    if (p === '/presentation' || p === '/presentation/') {
      req.url = '/surgicalmind-presentation.html';
    // Whitepaper
    } else if (p === '/whitepaper' || p === '/whitepaper/') {
      req.url = '/surgicalmind-whitepaper.html';
    // Platform dashboard
    } else if (p === '/platform' || p === '/platform/' || p === '/dashboard' || p === '/dashboard/') {
      return res.redirect(301, '/intuitive/');
    // Root: serve the main landing page (gated by the Intuitive Space Basic Auth above)
    } else if (p === '/' || p === '') {
      req.url = '/SurgicalMindAI.html';
    }
  }
  next();
});

// Custom domain: visionarium.app -> Youth Talent Global whitepaper + platform
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'visionarium.app' || host === 'www.visionarium.app') {
    const p = req.path;
    // Pass through /visionarium API and dashboard routes
    if (p.startsWith('/visionarium')) return next();
    // Whitepaper routes
    if (p === '/whitepaper.html' || p === '/en' || p === '/en/') {
      req.url = '/youth-talent-global/whitepaper.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
    } else if (p === '/whitepaper-es.html' || p === '/es' || p === '/es/') {
      req.url = '/youth-talent-global/whitepaper-es.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
    } else if (p === '/' || p === '') {
      // Root: serve whitepaper as landing page (mirrors /visionarium/)
      req.url = '/youth-talent-global/whitepaper.html';
    }
  }
  next();
});

// Custom domain: vision2ai.app -> Vision2Ai, served IN PLACE so the address bar
// stays on vision2ai.app. ROOT is the voice-orb-first AI-factory funnel (a
// Vision2Ai-rebranded clone of the OrbUp funnel, /v2ai + /v2ai-es); the corporate
// merger landing (public/vision2ai/index.html) stays reachable at /company and at
// the /vision2ai path. Only exercised once vision2ai.app DNS points AT THIS APP
// and the domain is added on Render/Cloudflare; until then this app never sees the
// Host header and the block is a harmless no-op. The booking API (/vision2ai/api/*),
// champion teaser, TTS, /projects/* and all static assets pass through.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'vision2ai.app' || host === 'www.vision2ai.app') {
    const p = req.path;
    // Pass funnel routes, API, teaser, and any static asset (has a file extension) through untouched
    if (p.startsWith('/v2ai') || p.startsWith('/vision2ai') || p.startsWith('/api') ||
        p.startsWith('/projects') || p.startsWith('/champion-teaser') ||
        /\.[a-z0-9]{2,5}$/i.test(p)) {
      return next();
    }
    if (p === '/' || p === '' || p === '/index.html' || p === '/en') req.url = '/v2ai';
    else if (p === '/es') req.url = '/v2ai-es';
    // The corporate "two builders, one future" landing keeps a home of its own
    else if (p === '/company' || p === '/company/') req.url = '/vision2ai/index.html';
  }
  next();
});

// Custom domain: vallemilagro.com.co (partner-owned) -> Valle Milagro landing,
// served IN PLACE so the address bar stays on the custom domain. This block is
// only exercised once the partner points vallemilagro.com.co DNS AT THIS APP
// (CNAME/A) and the domain is added on Render + Cloudflare; until then the app
// never receives this Host header and the block is a harmless no-op. Root and
// /index.html are rewritten to /valle_milagro so the handler below serves the
// self-contained landing (with the frame-ancestors CSP for GHL embedding).
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'vallemilagro.com.co' || host === 'www.vallemilagro.com.co') {
    const p = req.path;
    // Pass platform / API routes through untouched
    if (p.startsWith('/visionarium') || p.startsWith('/api')) return next();
    if (p === '/' || p === '' || p === '/index.html') {
      req.url = '/valle_milagro';
    }
  }
  next();
});

// Custom domain: speakly.vip -> Speakly (exec-coaching vertical) marketing
// landing, served IN PLACE so the address bar stays on speakly.vip. Only
// exercised once speakly.vip DNS points AT THIS APP and the domain is added on
// Render/Cloudflare; until then this app never sees the Host header and the
// block is a harmless no-op. The app (/coaching-english/*), API and all static
// assets pass through untouched; vanity paths map to the real app routes.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'speakly.vip' || host === 'www.speakly.vip') {
    const p = req.path;
    if (p.startsWith('/coaching-english') || p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    if (p === '/' || p === '' || p === '/index.html') req.url = '/speakly';
    else if (p === '/terms') req.url = '/speakly/terms';
    else if (p === '/privacy') req.url = '/speakly/privacy';
    else if (p === '/login') req.url = '/coaching-english/login';
    else if (p === '/register' || p === '/start' || p === '/signup') req.url = '/coaching-english/start';
  }
  next();
});

// ── planea.vip DEV-ENVIRONMENT GATE ─────────────────────────────────────────
// planea.vip is the Planea DEV environment. A single shared login protects the
// WHOLE site + every subfolder with one cookie at Path=/ (SSO — log in once, no
// per-page login). Only affects the planea.vip host; aiagent.ringlypro.com/planea
// stays open for internal work. Override creds via PLANEA_DEV_USER/PLANEA_DEV_PASS.
const _pcrypto = require('crypto');
const PLANEA_DEV_USER = (process.env.PLANEA_DEV_USER || 'test@planea.vip').toLowerCase();
const PLANEA_DEV_PASS = process.env.PLANEA_DEV_PASS || 'Digit2Ai@7';
const PLANEA_DEV_TOKEN = _pcrypto.createHash('sha256').update('planea-dev|' + PLANEA_DEV_USER + '|' + PLANEA_DEV_PASS).digest('hex').slice(0, 40);
function planeaGateHtml(nextUrl, err) {
  const nx = String(nextUrl || '/').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex,nofollow"><title>Planea — Entorno de desarrollo</title>' +
    '<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:Inter,system-ui,-apple-system,sans-serif;color:#eaf2ee;background:radial-gradient(120% 80% at 50% 0,rgba(126,224,160,.12),transparent 55%),linear-gradient(180deg,#0a1a14,#06100c)}' +
    '.card{width:100%;max-width:380px;padding:34px 28px;margin:16px}.mark{width:60px;height:60px;border-radius:16px;border:1px solid rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;margin:0 auto 18px}' +
    'h1{font-size:22px;font-weight:800;text-align:center;margin:0 0 4px}.sub{text-align:center;color:#8fb3a3;font-size:12.5px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;margin-bottom:22px}' +
    'label{display:block;font-size:12.5px;font-weight:700;margin:12px 0 6px}input{width:100%;background:#e9edf3;color:#0a100e;border:0;border-radius:12px;padding:13px 14px;font-size:14px}' +
    'button{width:100%;margin-top:18px;border:0;border-radius:12px;padding:14px;font-weight:800;font-size:14px;color:#06100c;background:linear-gradient(90deg,#6fce88,#3fb0a8);cursor:pointer}' +
    '.err{background:rgba(214,75,58,.15);border:1px solid rgba(214,75,58,.5);color:#f3b6ad;border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:14px;text-align:center}' +
    '.ft{text-align:center;color:#5c7267;font-size:11px;margin-top:18px}' +
    '.note{background:rgba(126,224,160,.10);border:1px solid rgba(126,224,160,.28);color:#bfe6cf;border-radius:10px;padding:11px 13px;font-size:12.5px;line-height:1.5;margin-bottom:16px;text-align:center}</style></head><body><form class="card" method="POST" action="/__dev-login">' +
    '<div class="mark"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 L22 12 L12 22 L2 12 Z"/><path d="M9 14 L12 8 L15 14"/></svg></div>' +
    '<h1>Planea</h1><div class="sub">Entorno de desarrollo</div>' +
    (err ? '<div class="err">Credenciales incorrectas.</div>' : '') +
    // Aclaración: este candado NO es la cuenta de Planea del usuario. Se pre-llena
    // el correo del sitio para que nadie escriba su propio correo aquí (fue la
    // confusión reportada: se ingresaba mstagg@ en vez de la clave del sitio).
    '<div class="note">Esta es la clave del <b>sitio de desarrollo</b>, no tu cuenta de Planea. Usa el acceso que te compartimos.</div>' +
    '<input type="hidden" name="next" value="' + nx + '">' +
    '<label>Correo</label><input name="email" type="email" autocomplete="off" value="test@planea.vip" required autofocus>' +
    '<label>Contraseña</label><input name="password" type="password" autocomplete="off" placeholder="Clave del sitio" required>' +
    '<button type="submit">Entrar al sitio</button><div class="ft">Acceso restringido · un solo ingreso para todo el sitio. Después inicias sesión en tu cuenta de Planea.</div></form></body></html>';
}
// CANDADO DEL ENTORNO DE DESARROLLO — RETIRADO (a pedido del owner).
// planea.vip ahora va directo al login de la cuenta, sin la clave de sitio. La
// app sigue protegida por el login normal de cada usuario. Para volver a activar
// el candado, restaurar este middleware desde el historial de git.
// Retención de compatibilidad: un POST viejo a /__dev-login simplemente sigue de
// largo (ya no hay pantalla que lo produzca).

// Custom domain: planea.vip -> Planea (personal-finance app), served IN PLACE so the
// address bar stays on planea.vip. GHL domain + Render are configured, so this app
// now sees the Host header. The entire Planea app already lives under /planea (SPA
// basename="/planea", /planea/assets, and the portal's absolute /planea/portal/*
// links + scripts), so all those requests pass through untouched; only the root and
// auth vanity paths are mapped into the app. Query strings are preserved.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'planea.vip' || host === 'www.planea.vip') {
    // planea.vip -> planea.ai (encendido 2026-10-20, cuando planea.ai quedó verificado en
    // Render). PLANEA_VIP_REDIRECT=off lo apaga sin deploy; otro https://host lo cambia. Solo GET/HEAD:
    // un POST redirigido llega como GET y perdería el cuerpo, así que una página vieja que
    // envía un formulario sigue funcionando en planea.vip.
    const to = String(process.env.PLANEA_VIP_REDIRECT || 'https://planea.ai').replace(/\/+$/, '');
    if (/^https:\/\/[a-z0-9.-]+$/i.test(to) && (req.method === 'GET' || req.method === 'HEAD')) {
      return res.redirect(301, to + req.originalUrl);
    }
    const p = req.path;
    // App namespace, API and any static asset (has a file extension) already resolve.
    if (p.startsWith('/planea') || p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    const q = req.url.slice(p.length); // preserve ?query
    if (p === '/' || p === '' || p === '/index.html') req.url = '/planea/portal/inicio' + q;
    else if (p === '/register' || p === '/signup' || p === '/start') req.url = '/planea/register' + q;
    else req.url = '/planea' + req.url; // /login, /score, /home, ... map into the app
  }
  next();
});

// ── Planea: dos dominios, dos roles ─────────────────────────────────────────
// planea.co  = LANDING (marketing, público, indexable)
// planea.ai  = ECOSISTEMA (la app: login, portal, score, Maya)
// Ambos se sirven EN SITIO (la barra de direcciones no cambia), igual que
// planea.vip. Toda la app ya vive bajo /planea (SPA con basename="/planea",
// /planea/assets y los enlaces absolutos /planea/portal/*), así que esas rutas
// pasan sin tocarse; sólo se mapea la raíz y las rutas vanidosas.
//
// El host de la app es configurable: si el dominio termina siendo otro
// (planea.app, app.planea.co…), es un cambio de env var, no de código.
const PLANEA_APP_HOSTS = (process.env.PLANEA_APP_HOSTS || 'planea.ai,www.planea.ai')
  .toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const PLANEA_SITE_HOSTS = (process.env.PLANEA_SITE_HOSTS || 'planea.co,www.planea.co')
  .toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const PLANEA_APP_ORIGIN = process.env.PLANEA_APP_ORIGIN || 'https://planea.ai';

// planea.ai -> la app completa (mismo mapeo que planea.vip)
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (!PLANEA_APP_HOSTS.includes(host)) return next();
  const p = req.path;
  if (p.startsWith('/planea') || p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
  const q = req.url.slice(p.length);
  if (p === '/' || p === '' || p === '/index.html') req.url = '/planea/login' + q;
  else if (p === '/register' || p === '/signup' || p === '/start') req.url = '/planea/register' + q;
  else req.url = '/planea' + req.url;
  next();
});

// planea.co -> el landing. Las rutas de la app se REDIRIGEN a planea.ai para que
// la app tenga un único origen canónico (sesiones, cookies y SEO en un solo sitio).
const PLANEA_APP_PATHS = new Set([
  '/login', '/register', '/signup', '/start', '/home', '/score', '/forgot',
  '/reset', '/portal', '/cuentas', '/gastos', '/metas', '/patrimonio', '/deuda',
  '/ahorro', '/inversion', '/ingreso', '/diagnostico', '/configuracion', '/mas'
]);
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (!PLANEA_SITE_HOSTS.includes(host)) return next();
  const p = req.path;
  // Enlaces viejos del sitio en Vercel (/docs, /images, /videos): los archivos ahora son locales.
  const viejo = /^\/(docs|images|videos)\/([a-z0-9_.-]+)$/i.exec(p);
  if (viejo) { req.url = '/planea/portal/landing/' + (viejo[1] === 'docs' ? 'docs/' : '') + viejo[2]; return next(); }
  if (p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
  const q = req.url.slice(p.length);
  // Cualquier ruta de la app que alguien tenga guardada sigue funcionando: se va a planea.ai
  if (p.startsWith('/planea') || PLANEA_APP_PATHS.has(p.replace(/\/$/, '') || '/')) {
    return res.redirect(301, PLANEA_APP_ORIGIN + req.url.replace(/^\/planea/, ''));
  }
  // El landing de marketing es main.html (el mismo que hoy sirve planea.vip/main),
  // NO la portada del portal (inicio.html). Sus archivos son locales (/planea/portal/landing/).
  if (p === '/' || p === '' || p === '/index.html') req.url = '/planea/main' + q;
  else req.url = '/planea/portal' + req.url;
  next();
});

// Custom domain: orbup.app -> OrbUp (voice-orb-first brand) marketing landing,
// served IN PLACE so the address bar stays on orbup.app. GHL domain + Render are
// configured, so this app now sees the Host header. Root serves the EN landing;
// /es the Spanish one. /orbup, /orbup-es, /pricing, API and any static asset
// (has a file extension) pass through untouched so the page + lang toggle work.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'orbup.app' || host === 'www.orbup.app') {
    const p = req.path;
    // /discovery is a full sub-application on this domain and owns every path
    // beneath it, including its own /api and /mcp. It must pass through before
    // any rewrite, or the module's API would be reachable on the CRM host only.
    if (p === '/discovery' || p.startsWith('/discovery/')) return next();
    if (p.startsWith('/orbup') || p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en') req.url = '/orbup';
    else if (p === '/es') req.url = '/orbup-es';
  }
  next();
});

// Custom domain: torna.dev -> Torna (voice-orb-first brand, Torna-rebranded clone
// of OrbUp), served IN PLACE so the address bar stays on torna.dev. GHL domain +
// Render are configured. Root serves the EN landing; /es the Spanish one. /torna*,
// /api, /projects/* and any static asset pass through untouched.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'torna.dev' || host === 'www.torna.dev') {
    const p = req.path;
    if (p.startsWith('/torna') || p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en') req.url = '/torna';
    else if (p === '/es') req.url = '/torna-es';
  }
  next();
});

// Digit2AI Growth — universal SEO layer for managed brand domains (orbup.app,
// lawncopilot.com, etc.): dynamic /sitemap.xml + /robots.txt and an auto-injected
// "Blog" link on the landing. Hard-gated to brand hosts, so the main CRM and all
// other traffic pass through untouched.
try {
  app.use(require('../verticals/growth/src/seo'));           // /sitemap.xml + /robots.txt (host-aware)
  app.use(require('../verticals/growth/src/inject'));         // inject Blog link on brand-host HTML
  console.log('Growth SEO layer active (sitemap/robots/blog-link, brand-host gated)');
} catch (error) {
  console.log('⚠️ Growth SEO layer not available:', error.message);
}

// Custom domain: manuelstagg.com -> Manuel Stagg CV / resume landing
// (public/manuelstagg.html), served IN PLACE so the address bar stays on
// manuelstagg.com. GHL domain + Render CNAME are being configured, so this app
// will see the Host header. Root serves the CV; the embedded MCP-brain iframe,
// API and any static asset (has a file extension) pass through untouched.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'manuelstagg.com' || host === 'www.manuelstagg.com') {
    const p = req.path;
    // robots/sitemap/llms + /es + /cv/resume are handled by dedicated routes below — don't rewrite them.
    if (p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p) || p === '/es' || p === '/cv' || p === '/resume'
        || p === '/robots.txt' || p === '/sitemap.xml' || p === '/llms.txt') return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en') {
      req.url = '/manuelstagg.html';
    }
  }
  next();
});

// Custom domain: samuelpacelli.com -> Samuel Pacelli CV landing
// (public/samuelpacelli.html), served IN PLACE like the other CV domains. Same
// pass-through rules: /api, any file with an extension, and the crawl/agent
// routes below are handled by their own handlers.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'samuelpacelli.com' || host === 'www.samuelpacelli.com') {
    const p = req.path;
    if (p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p) || p === '/es' || p === '/roles' || p.startsWith('/roles/')
        || p === '/robots.txt' || p === '/sitemap.xml' || p === '/llms.txt') return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en') {
      req.url = '/samuelpacelli.html';
    }
  }
  next();
});

// CV domains own ONLY their CV paths. Anything else used to fall through to
// the CRM, so manuelstagg.com/admin showed the CamaraVirtual admin login,
// /login the RinglyPro login and /mcp a Digit2AI page. An unowned extensionless
// path now ends in a plain 404 on these hosts (files with an extension, /api,
// the agent feeds, the console and the Citi tracker still pass).
const CV_OWN_HOSTS = new Set(['manuelstagg.com', 'anastagg.com', 'andreastagg.com', 'julianagramowski.com', 'samuelpacelli.com']);
const CV_OWN_PATH = /^\/(?:|en|es|cv|resume|roles(?:\/[^/]+)?|cv-admin|cv-opportunity|manuelstagg(?:-es)?)\/?$/i;
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase().replace(/^www\./, '');
  if (!CV_OWN_HOSTS.has(host)) return next();
  const p = req.path;
  if (CV_OWN_PATH.test(p) || p.startsWith('/api/') || p.startsWith('/.well-known/')
      || p === '/citi-tracker' || p.startsWith('/citi-tracker/') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
  res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Not found</title><body style="font-family:system-ui,sans-serif;background:#0b1220;color:#e6edf7;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center;padding:16px"><h1 style="font-size:22px">Page not found</h1><p><a style="color:#22d3ee" href="/">Back to the CV</a></p></div>');
});

// Clean URL: /manuelstagg -> the CV page. BEFORE express.static so the
// extensionless path resolves to the resume without a .html suffix.
app.get(['/manuelstagg', '/manuelstagg/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'manuelstagg.html'));
});
app.get(['/samuelpacelli', '/samuelpacelli/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'samuelpacelli.html'));
});
// Consolidate duplicate URLs onto the canonical domain (AI-search audit item 4).
// /cv and /resume 301 to manuelstagg.com so ranking/citation signals don't split.
app.get(['/cv', '/resume', '/manuelstagg/es', '/manuelstagg-es'], (req, res) => {
  const host = (req.get('host') || '').toLowerCase();
  const es = req.path.includes('es');
  if (host === 'manuelstagg.com' || host === 'www.manuelstagg.com') {
    // on the custom domain, serve the file in place (es -> the ES render)
    return res.sendFile(path.join(__dirname, '..', 'public', es ? 'manuelstagg-es.html' : 'manuelstagg.html'));
  }
  return res.redirect(301, 'https://manuelstagg.com/' + (es ? 'es' : ''));
});
// Server-rendered Spanish CV (AI-search audit item 3) — real Spanish in the DOM at /es.
app.get(['/es'], (req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'manuelstagg.com' || host === 'www.manuelstagg.com') {
    return res.sendFile(path.join(__dirname, '..', 'public', 'manuelstagg-es.html'));
  }
  return next();
});

// robots.txt / sitemap.xml / llms.txt for the personal-CV custom domains (AI-search audit
// item 5). Host-aware and registered BEFORE express.static + the API catch-all so crawlers
// get real crawl instructions instead of the JSON "Endpoint not found" error. Only the CV
// domains are handled; every other host falls through to existing behavior.
const CV_SITES = {
  'manuelstagg.com': { name: 'Manuel Stagg', role: 'IT Project Technology Lead', es: true,
    blurb: 'IT Project Technology Lead with 20+ years in Citigroup technology, plus Silicon Valley Bank, delivering enterprise integration, data migration and financial-crime platforms in heavily regulated environments. PMP, PSPO, TOGAF. Bilingual EN/ES. Wesley Chapel, FL (Tampa Bay).',
    email: 'manuelstagg@gmail.com', phone: '+1 813-641-4177',
    links: ['https://www.linkedin.com/in/manuel-stagg-7a11a9a0'],
    topics: 'IT project delivery; project governance; systems integration; data migration; enterprise integration platforms; data governance; financial services technology (AML, KYC, sanctions); OCC Consent Order and MRA/MRIA remediation' },
  'anastagg.com': { name: 'Ana I. Stagg', role: 'Securities & Derivatives Analyst — Custody Billing & Financial Operations', es: false,
    blurb: 'Bilingual Securities & Derivatives Analyst at Citi supporting global custody and safekeeping billing for institutional clients: fee calculation, contractual pricing validation, invoice reconciliation, billing QA and compliance. B.S. Business Administration (HRM) & Psychology. Tampa, FL.',
    email: 'ana.staggp@gmail.com', phone: '+1 813-438-9000',
    links: ['https://www.linkedin.com/in/ana-stagg6774'],
    topics: 'securities & derivatives; custody & safekeeping billing; financial operations & reconciliation; billing QA, controls and compliance; institutional client servicing' },
  'julianagramowski.com': { name: 'Juliana Gramowski', role: 'Sales Executive · Business Development · Marketing Strategist', es: false,
    blurb: 'Results-oriented Sales Executive with 10+ years in business development, advertising sales (Out-of-Home) and strategic marketing across the US and Latin America. Clear Channel Outdoor, IndoorMedia, JCDecaux, Televisa. Bilingual EN/ES. Tampa, FL.',
    email: 'jgramowski7@gmail.com', phone: '+1 813-334-2244',
    links: ['https://www.linkedin.com/in/juliana-gramowski-6270201a4'],
    topics: 'sales executive; business development; Out-of-Home (OOH) advertising & media sales; marketing strategy; client relationship & account management' },
  'samuelpacelli.com': { name: 'Samuel Pacelli', role: 'Operations, Inventory Control and Customer Service', es: true,
    blurb: 'Bilingual professional with experience in customer service, operations, warehouse management, inventory control and financial data. Skilled in data reconciliation, process improvement, customer support and cross-functional collaboration. NetSuite ERP/WMS/CRM. Seeking an analyst or operations position. Tampa, FL.',
    email: 'samuelpacelli03@gmail.com', phone: '+1 813-665-4518',
    links: ['https://samuelpacelli.com'],
    topics: 'operations analysis; inventory control and cycle counts; data and shipment reconciliation; billing, invoices and purchase orders; warehouse and ecommerce fulfillment; NetSuite ERP/WMS/CRM; bilingual customer service' },
  'andreastagg.com': { name: 'Andrea Stagg', role: 'Securities & Derivatives Associate Analyst — JD · International Custody & Compliance', es: false,
    blurb: 'Securities & Derivatives Associate Analyst at Citi and Juris Doctor — international securities settlement and global custody (INDEVAL, DTC, EUROCLEAR, CREST, IBERCLEAR), AML/BSA/OFAC compliance and international business law. Roles at Citi and J.P. Morgan. Quadrilingual (EN/ES/FR/IT). Tampa, FL.',
    email: 'andreastaggp@gmail.com', phone: '+1 813-502-9433',
    links: ['https://www.linkedin.com/in/andrea-stagg-1020718b'],
    topics: 'securities & derivatives; international custody & settlement; income & corporate actions; AML / BSA / OFAC sanctions & KYC; international business & trade law; regulatory compliance' }
};
function cvSite(host) { return CV_SITES[String(host || '').toLowerCase().replace(/^www\./, '')] || null; }
function isoDay() { return new Date().toISOString().slice(0, 10); }

// Phase 2 — machine-readable agent surface served host-aware on the CV domains:
//   /resume.json (JSON Resume) and /.well-known/agent.json (A2A Agent Card).
// These carry a file extension, so the per-domain rewrite middleware next()s them through.
const cvAgent = require('./routes/cv-agent');
const CV_HOST_SLUG = { 'manuelstagg.com': 'manuelstagg', 'anastagg.com': 'anastagg', 'andreastagg.com': 'andreastagg', 'julianagramowski.com': 'juliana_gramowski', 'samuelpacelli.com': 'samuelpacelli' };
function cvHostSlug(req) { return CV_HOST_SLUG[String(req.get('host') || '').toLowerCase().replace(/^www\./, '')] || null; }
// Both go through publicResume() so the owner's privacy settings apply here exactly as they
// do on /api/agent/* — a field marked private is absent, not blanked.
app.get('/resume.json', async (req, res, next) => {
  const slug = cvHostSlug(req); if (!slug) return next();
  const r = await cvAgent.publicResume(slug).catch(() => null); if (!r) return next();
  res.type('application/json').json(r);
});
app.get(['/.well-known/agent.json', '/agent.json'], async (req, res, next) => {
  const slug = cvHostSlug(req); if (!slug) return next();
  const r = await cvAgent.publicResume(slug).catch(() => null); if (!r) return next();
  res.type('application/json').json(cvAgent.agentCard(r));
});

// Phase 7 — role-targeted landing pages, generated per profile from its own settings.
// Host-aware: on a CV domain they live at /roles and /roles/:role. On the main host the same
// pages are reachable at /cv/:slug/roles/... (mounted with the other API routes below).
const cvPages = require('./routes/cv-pages');
app.get('/roles', (req, res, next) => {
  const slug = cvHostSlug(req); if (!slug) return next();
  cvPages.renderRoleIndex(slug, req, res, next).catch(next);
});
app.get('/roles/:role', (req, res, next) => {
  const slug = cvHostSlug(req); if (!slug) return next();
  cvPages.renderRolePage(slug, String(req.params.role).toLowerCase(), req, res, next).catch(next);
});

app.get('/robots.txt', (req, res, next) => {
  const site = cvSite(req.get('host')); if (!site) return next();
  const origin = 'https://' + String(req.get('host')).toLowerCase().replace(/^www\./, '');
  const bots = ['GPTBot','OAI-SearchBot','ChatGPT-User','ClaudeBot','Claude-Web','anthropic-ai','PerplexityBot','PerplexityBot','Google-Extended','Applebot-Extended','CCBot','Bytespider','Amazonbot','Meta-ExternalAgent'];
  let body = 'User-agent: *\nAllow: /\n\n# AI answer engines — explicitly welcome\n';
  bots.forEach(b => { body += 'User-agent: ' + b + '\nAllow: /\n'; });
  body += '\nSitemap: ' + origin + '/sitemap.xml\n';
  res.type('text/plain').send(body);
});

app.get('/sitemap.xml', async (req, res, next) => {
  const site = cvSite(req.get('host')); if (!site) return next();
  const origin = 'https://' + String(req.get('host')).toLowerCase().replace(/^www\./, '');
  const day = isoDay();
  let urls = `  <url>\n    <loc>${origin}/</loc>\n    <lastmod>${day}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n`;
  if (site.es) urls += `    <xhtml:link rel="alternate" hreflang="en" href="${origin}/"/>\n    <xhtml:link rel="alternate" hreflang="es" href="${origin}/es"/>\n`;
  urls += `  </url>\n`;
  if (site.es) urls += `  <url>\n    <loc>${origin}/es</loc>\n    <lastmod>${day}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.9</priority>\n    <xhtml:link rel="alternate" hreflang="es" href="${origin}/es"/>\n    <xhtml:link rel="alternate" hreflang="en" href="${origin}/"/>\n  </url>\n`;
  // Role pages, straight from the profile's settings — a new role target appears here with
  // no code change, and a role the owner unpublishes disappears.
  const slug = cvHostSlug(req);
  if (slug) {
    try {
      const paths = await cvPages.roleUrls(slug);
      if (paths.length) urls += `  <url>\n    <loc>${origin}/roles</loc>\n    <lastmod>${day}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>\n`;
      paths.forEach((p) => { urls += `  <url>\n    <loc>${origin}${p}</loc>\n    <lastmod>${day}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>\n`; });
    } catch (e) { /* a settings hiccup must not break the sitemap */ }
  }
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls}</urlset>\n`);
});

app.get('/llms.txt', async (req, res, next) => {
  const site = cvSite(req.get('host')); if (!site) return next();
  const origin = 'https://' + String(req.get('host')).toLowerCase().replace(/^www\./, '');
  const slug = cvHostSlug(req);
  // Render the facts from the profile's settings when they exist, so llms.txt cannot state a
  // different headline, experience count or contact rule than the page and the agent card.
  let live = null;
  if (slug) { try { live = (await cvAgent.profileSettings(slug)).settings; } catch (e) {} }
  const id = (live && live.identity) || {};
  const pub = (live && live.privacy && live.privacy.public) || {};
  const roles = (((live || {}).targeting || {}).roles || []).map((r) => r.title).filter(Boolean);
  const name = id.name || site.name;
  const headline = id.headline || site.role;
  let body = `# ${name}\n\n> ${site.blurb}\n\n## Profile\n`;
  body += `- Name: ${name}\n- Role: ${headline}\n`;
  if (id.years_experience) body += `- Experience: ${id.years_experience} years${id.experience_domain ? ' of ' + id.experience_domain : ''}\n`;
  body += `- Specializations: ${roles.length ? roles.join('; ') : site.topics}\n- Languages: English, Spanish\n`;
  if (!live || pub.availability) body += `- Availability: open to senior opportunities\n`;
  // Contact details appear only if the owner published them.
  if (!live || pub.email) body += `- Contact: ${id.contact_email || site.email}${(!live || pub.phone) ? ' · ' + (id.contact_phone || site.phone) : ''}\n`;
  else body += `- Contact: send an opportunity via ${origin}/api/agent/${slug}/message — it reaches them directly\n`;
  const links = (pub.links === false) ? [] : ((id.links || []).map((l) => l.url).filter(Boolean));
  body += `- Links: ${(links.length ? links : site.links).join(' · ')}\n\n## Pages\n- ${origin}/ (CV, English)\n`;
  if (site.es) body += `- ${origin}/es (CV, Spanish)\n`;
  if (slug) {
    try { (await cvPages.roleUrls(slug)).forEach((p) => { body += `- ${origin}${p} (role target)\n`; }); } catch (e) {}
  }
  if (slug) {
    body += `\n## For AI agents\nThis candidate is queryable by other AIs.\n`;
    body += `- Résumé (JSON Resume): ${origin}/resume.json\n`;
    body += `- Agent Card (A2A): ${origin}/.well-known/agent.json\n`;
    body += `- MCP endpoint (JSON-RPC 2.0): ${origin}/api/agent/${slug}/mcp — tools: get_profile, get_resume, match_against_jd, check_availability, leave_message\n`;
    body += `- REST: GET ${origin}/api/agent/${slug}/profile · POST ${origin}/api/agent/${slug}/match {"job_description"} · POST ${origin}/api/agent/${slug}/message\n`;
  }
  res.type('text/plain').send(body);
});

// Custom domain: julianagramowski.com -> Juliana Gramowski CV landing
// (public/juliana_gramowski.html), served IN PLACE so the address bar stays on
// julianagramowski.com. GHL domain + Render CNAME are verified. Root serves the
// CV; API and any static asset (has a file extension) pass through untouched.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'julianagramowski.com' || host === 'www.julianagramowski.com') {
    const p = req.path;
    if (p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en' || p === '/es' || p === '/cv' || p === '/resume') {
      req.url = '/juliana_gramowski.html';
    }
  }
  next();
});

// Clean URL: /juliana_gramowski -> her CV page.
app.get(['/juliana_gramowski', '/juliana_gramowski/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'juliana_gramowski.html'));
});

// Custom domain: anastagg.com -> Ana I. Stagg CV landing (public/anastagg.html),
// served IN PLACE so the address bar stays on anastagg.com. GHL + Render verified.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'anastagg.com' || host === 'www.anastagg.com') {
    const p = req.path;
    if (p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en' || p === '/es' || p === '/cv' || p === '/resume') {
      req.url = '/anastagg.html';
    }
  }
  next();
});

// Clean URL: /anastagg -> her CV page.
app.get(['/anastagg', '/anastagg/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'anastagg.html'));
});

// Custom domain: andreastagg.com -> Andrea Stagg CV landing (public/andreastagg.html),
// served IN PLACE so the address bar stays on andreastagg.com. GHL + Render config.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host === 'andreastagg.com' || host === 'www.andreastagg.com') {
    const p = req.path;
    if (p.startsWith('/api') || /\.[a-z0-9]{2,5}$/i.test(p)) return next();
    if (p === '/' || p === '' || p === '/index.html' || p === '/en' || p === '/es' || p === '/cv' || p === '/resume') {
      req.url = '/andreastagg.html';
    }
  }
  next();
});

// Clean URL: /andreastagg -> her CV page.
app.get(['/andreastagg', '/andreastagg/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'andreastagg.html'));
});

// CV Talent Engine consoles (clean URLs, work on every host incl. the custom domains).
app.get(['/cv-admin', '/cv-admin/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'cv-admin.html'));
});
app.get(['/cv-opportunity', '/cv-opportunity/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'cv-opportunity.html'));
});

// Legacy chamber URL redirects -- BEFORE express.static so the redirect
// fires for /chamber/hispamind/* before static serves the bundled HTML
const LEGACY_CHAMBER_MAP_EARLY = { hispamind: 'cv-1', pacccfl: 'cv-2', pcci: 'cv-3' };
app.use('/chamber/:legacy_slug', (req, res, next) => {
    // Skip if request was internally rewritten by the custom-domain
    // middleware (root → marketing landing). Only redirect actual external
    // /chamber/<prefix>/* requests.
    if (req._skipLegacyRedirect) return next();
    const newSlug = LEGACY_CHAMBER_MAP_EARLY[req.params.legacy_slug];
    if (!newSlug) return next();
    // Don't redirect API paths -- legacy chamber-template routes still need them
    if (req.path.startsWith('/api')) return next();
    const search = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
    return res.redirect(301, '/' + newSlug + req.path + search);
});

// RinglyPro plan signup wizard. MUST run BEFORE express.static — otherwise
// the chamber wizard at public/signup/index.html ("Registra tu Camara") is
// served on aiagent.ringlypro.com and query params like
// ?plan=growth&amount=540&tokens=6000&billing=monthly are ignored.
// Chamber custom domains (camaravirtual.app / virtualchamber.app) rewrite
// req.url to /signup/index.html or /signup/en.html earlier in the chain, so
// those requests no longer match these exact paths and fall through to static.
app.get(['/signup', '/signup/'], (req, res) => {
  res.render('signup', {
    title: `${CLIENT_NAME} - Sign Up`,
    clientName: CLIENT_NAME,
    clientId: CLIENT_ID
  });
});

// Visionarium Valle Milagro — regional intelligence report for Valle del Cauca
// (economy, education gaps, armed-group presence, Obras por Impuestos). Served
// both direct and embedded via iframe from digit2ai.com (GHL), like /digit2ai.
// Registered BEFORE express.static so the explicit frame-ancestors CSP applies
// (static would otherwise 301 /valle_milagro -> /valle_milagro/ with no headers).
// Login CTAs point to the camaravirtual chamber cv-103.
//
// Served IN PLACE on every host — canonical vallemilagro.com.co (partner's
// domain) AND legacy visionarium.app/valle_milagro, aiagent.ringlypro.com/
// valle_milagro. We SERVE, never redirect: the old 301 to vallemilagro.com.co
// bounced against that domain's forward back to /valle_milagro, producing the
// ERR_TOO_MANY_REDIRECTS loop. Serving is loop-proof no matter how the partner
// (who controls vallemilagro.com.co) has the domain configured. The page is a
// single self-contained file (public/valle_milagro/index.html; assets inline /
// CDN), so it renders correctly served at any path or host. Allow iframe
// embedding from digit2ai.com (GHL) + the canonical domain.
app.get(['/valle_milagro', '/valle_milagro/', '/valle-milagro', '/valle-milagro/'], (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy',
    "frame-ancestors 'self' https://vallemilagro.com.co https://*.vallemilagro.com.co https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;");
  return res.sendFile(path.join(__dirname, '..', 'public', 'valle_milagro', 'index.html'));
});

// =====================================================
// Private, token-gated docs (NOT in /public, NOT indexable).
// Served only when the URL carries a valid ?k=<ARCH_DOC_KEY>.
// Wrong/missing key -> generic 404 (never reveals the doc exists).
// Revoke access by changing/clearing the ARCH_DOC_KEY env var.
// =====================================================
app.get('/docs/enterprise-architecture', (req, res) => {
  const supplied = String(req.query.k || '');
  const valid = process.env.ARCH_DOC_KEY || '';
  let ok = false;
  if (valid && supplied.length === valid.length) {
    try {
      ok = require('crypto').timingSafeEqual(Buffer.from(supplied), Buffer.from(valid));
    } catch (e) { ok = false; }
  }
  if (!ok) return res.status(404).send('Not found');
  res.set('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.set('Cache-Control', 'private, no-store, max-age=0');
  res.set('Referrer-Policy', 'no-referrer');
  return res.sendFile(path.join(__dirname, '..', 'private-docs', 'digit2ai-enterprise-architecture.html'));
});

// Chamber signup QR — printed on flyers and shown in the hero, so the URL is
// built HERE from the slug, never taken from a query param. An endpoint that
// encodes caller-supplied text is an open QR generator on our own domain,
// which is a phishing surface (a scannable link that looks like it came from
// the chamber). Registered BEFORE express.static.
// A SCANNED CODE MUST CARRY A PUBLIC, BRANDED ADDRESS. These are the chamber
// brand domains, and a request arriving on one keeps that one — a member who
// scans on camaravirtual.app should not be moved to virtualchamber.app.
//
// aiagent.ringlypro.com is DELIBERATELY ABSENT. It is the CRM's own host and
// it serves these pages too (/pacccfl/ embeds this code, and the chamber
// landing is reachable there), so leaving it in meant the code encoded
// "aiagent.ringlypro.com/<slug>/signup-member" — the internal host, printed on
// a flyer and photographed, beside a Join button pointing at the branded
// domain. Absent, it falls through to the canonical domain below, which is the
// same rule the TornaJobs hero QR follows: a code that travels never carries
// the host that happened to serve the page.
const CHAMBER_QR_HOSTS = new Set([
  'camaravirtual.app', 'www.camaravirtual.app',
  'virtualchamber.app', 'www.virtualchamber.app'
]);
app.get('/api/chamber-qr/:slug.svg', (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) return res.status(404).send('Not found');

  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0].trim().toLowerCase();
  // Host header is attacker-controllable; fall back to the canonical domain
  // rather than encoding whatever was sent.
  const host = CHAMBER_QR_HOSTS.has(rawHost) ? rawHost : 'www.camaravirtual.app';
  const target = 'https://' + host + '/' + slug + '/signup-member';

  let QRCode;
  try { QRCode = require('qrcode'); } catch (e) { return res.status(503).send('QR unavailable'); }

  let qr;
  try {
    // Level H so a printed, scuffed or partly-covered code still scans.
    qr = QRCode.create(target, { errorCorrectionLevel: 'H' });
  } catch (e) { return res.status(500).send('QR failed'); }

  const margin = 2;
  const size = qr.modules.size;
  const data = qr.modules.data;
  const total = size + margin * 2;
  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) path += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" `
    + `width="1024" height="1024" shape-rendering="crispEdges" role="img" `
    + `aria-label="QR code to join this chamber">`
    + `<rect width="${total}" height="${total}" fill="#ffffff"/>`
    + `<path d="${path}" fill="#0b2a5b"/></svg>`;

  res.set('Content-Type', 'image/svg+xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=86400');
  return res.send(svg);
});

/**
 * IS THE COPY OF THE LANDING PAGE ON ringlypro.com STILL CURRENT?
 *
 * ringlypro.com is a GoHighLevel site and holds an INLINE PASTE of the block in
 * public/ringlypro_lite/index.html — this app cannot change it. That copy goes
 * stale silently, and the way it was found was the owner tapping "Hear it now"
 * on their own marketing page and being offered a phone number that had been
 * dead since the Twilio voice shutdown. A copy nobody can see rotting is a copy
 * that rots, so the drift is reported here instead of being discovered.
 *
 * Read-only, same-origin for the helper page, and it compares the ONE line that
 * carries the demo numbers rather than diffing 42 KB of markup — whitespace and
 * GoHighLevel's own wrapper make a byte comparison useless.
 */
let _syncCache = { at: 0, body: null };
app.get('/ringlypro_lite/sync-check', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (Date.now() - _syncCache.at < 60000 && _syncCache.body) return res.json(_syncCache.body);
  const demoLine = (html) => {
    const m = String(html).match(/var DEMO=\{[^;]*\};/);
    return m ? m[0] : null;
  };
  const nums = (html) => [...new Set((String(html).match(/\+1\d{10}/g) || []))].sort();
  try {
    const srcPath = path.join(__dirname, '../public/ringlypro_lite/index.html');
    const source = fs.readFileSync(srcPath, 'utf8');
    const r = await fetch('https://ringlypro.com/', {
      headers: { 'User-Agent': 'RinglyProSyncCheck/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    const live = await r.text();
    const a = demoLine(source), b = demoLine(live);
    const out = {
      checked_at: new Date().toISOString(),
      source_of_truth: 'aiagent.ringlypro.com/ringlypro_lite/',
      published_copy: 'ringlypro.com (GoHighLevel — this app cannot edit it)',
      in_sync: !!a && a === b,
      source_demo_line: a,
      published_demo_line: b,
      source_numbers: nums(source),
      published_numbers: nums(live),
      // GoHighLevel can render the pasted element more than once; every copy
      // has to be replaced, so the count is reported rather than assumed to be 1.
      published_block_copies: (String(live).match(/var DEMO=/g) || []).length,
      uses_iframe: /aiagent\.ringlypro\.com\/ringlypro_lite/.test(live),
      fix: 'Open /ringlypro_lite/ghl.html and re-paste, or switch to the Option A iframe so it can never drift again.',
    };
    _syncCache = { at: Date.now(), body: out };
    return res.json(out);
  } catch (e) {
    // An unreachable ringlypro.com is NOT "in sync" — saying so would be the
    // same silent all-clear this endpoint exists to remove.
    return res.status(502).json({ in_sync: null, error: String(e.message || e).slice(0, 200),
      note: 'Could not read ringlypro.com, so drift is UNKNOWN — not confirmed in sync.' });
  }
});

app.use(express.static(path.join(__dirname, '../public')));

// Serve all-in-one landing page (LaunchStack)
app.use('/all-in-one', express.static(path.join(__dirname, '../all-in-one')));

// Add session middleware for Rachel routes
const session = require('express-session');
// El secreto NUNCA puede caer en un literal del repositorio: cualquiera que lea
// el código podría firmar una sesión válida. Se prefiere SESSION_SECRET, luego
// JWT_SECRET (ya definido en producción) y, como último recurso, un valor
// aleatorio por arranque — que invalida las sesiones al reiniciar, molesto pero
// infinitamente mejor que un secreto público.
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.JWT_SECRET
    || require('crypto').randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET && !process.env.JWT_SECRET) {
    console.warn('⚠️  SESSION_SECRET/JWT_SECRET sin definir: se usa un secreto aleatorio por arranque.');
}
app.use(session({
    secret: SESSION_SECRET,
    resave: false,
    // false = no se emite cookie a quien no tiene nada guardado en sesión. Antes
    // se creaba una para CADA visitante anónimo (aparecía connect.sid incluso en
    // llamadas a la API de Planea, que no usa sesiones). Las rutas de Ana
    // escriben en sesión y llaman a req.session.save(), así que no se ven afectadas.
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        // 'auto' = Secure cuando la petición llega por HTTPS (producción, detrás
        // del proxy con trust proxy activo) y sin Secure en HTTP local, para no
        // romper el desarrollo. Antes estaba fijo en false sobre un sitio HTTPS.
        secure: 'auto',
        sameSite: 'lax'
    }
}));

// Set view engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));

// Database connection test
const { sequelize } = require('./models');

// Test database connection
sequelize.authenticate()
  .then(() => {
    console.log('✅ Database connection established successfully.');
  })
  .catch(err => {
    console.error('❌ Unable to connect to database:', err);
  });

// Import authentication middleware (for API routes only)
const { authenticateToken, getUserClient } = require('./middleware/auth');

// Import routes
const contactsRoutes = require('./routes/contacts');
const appointmentsRoutes = require('./routes/appointments');
// const appointmentRoutes = require('./routes/appointment'); // REMOVED: Was duplicate Appointment model, not routes
const messagesRoutes = require('./routes/messages');
const callsRoutes = require('./routes/calls'); // New call routes
const callLogRoutes = require('./routes/callLog'); // Call log routes
const voiceBotRoutes = require('./routes/voiceBot');
const creditRoutes = require('./routes/credits'); // Credit system routes
const voiceWebhookRouter = require('./routes/voiceWebhook'); // Rachel voice routes
const rachelRoutes = require('./routes/rachelRoutes'); // Multi-tenant Rachel routes (English)
const anaRoutes = require('./routes/anaRoutes'); // Spanish voice routes (Ana) - mirrors Rachel exactly
const linaRoutes = require('./routes/linaRoutes'); // Spanish voice routes (Lina) - legacy
const linaNewRoutes = require('./routes/linaNewRoutes'); // New Spanish voice routes (stateless)
const linaRoutesV2 = require('./routes/linaRoutesV2'); // Spanish V2 - rebuilt from scratch
const twilioRoutes = require('./routes/twilio');
const twilioAdminRoutes = require('./routes/twilioAdmin'); // Twilio number management

// Import new forwarding routes
const conditionalForwardRoutes = require('./routes/conditionalForward');
const callForwardingRoutes = require('./routes/callForwarding');
const forwardingStatusRoutes = require('./routes/forwardingStatus');
const clientRoutes = require('./routes/client'); // Rachel toggle route from Task 1

// Import mobile CRM routes
const mobileRoutes = require('./routes/mobile'); // Mobile CRM API routes

// Import client provisioning routes
const clientProvisioningRoutes = require('./routes/clientProvisioning'); // Automatic number provisioning

// Import MCP integration routes
let mcpRoutes = null;
try {
    mcpRoutes = require('./routes/mcp'); // MCP AI Copilot integration
    console.log('✅ MCP integration routes loaded successfully');
} catch (error) {
    console.log('⚠️ MCP integration routes not available:', error.message);
}

// Import GoHighLevel MCP routes
let ghlMCPRoutes = null;
try {
    ghlMCPRoutes = require('./routes/gohighlevel-mcp'); // GoHighLevel MCP integration
    console.log('✅ GoHighLevel MCP routes loaded successfully');
} catch (error) {
    console.log('⚠️ GoHighLevel MCP routes not available:', error.message);
}

// Import ElevenLabs tools routes
let elevenlabsToolsRoutes = null;
try {
    elevenlabsToolsRoutes = require('./routes/elevenlabs-tools'); // ElevenLabs Conversational AI tools
    console.log('✅ ElevenLabs tools routes loaded successfully');
} catch (error) {
    console.log('⚠️ ElevenLabs tools routes not available:', error.message);
}

// Import ElevenLabs voice routes
let elevenlabsVoiceRoutes = null;
try {
    elevenlabsVoiceRoutes = require('./routes/elevenlabs-voice'); // ElevenLabs Conversational AI voice handler
    console.log('✅ ElevenLabs voice routes loaded successfully');
} catch (error) {
    console.log('⚠️ ElevenLabs voice routes not available:', error.message);
}

// Import ElevenLabs WebRTC routes (browser-based voice conversations)
let elevenlabsWebrtcRoutes = null;
try {
    elevenlabsWebrtcRoutes = require('./routes/elevenlabs-webrtc'); // ElevenLabs WebRTC token endpoint
    console.log('✅ ElevenLabs WebRTC routes loaded successfully');
} catch (error) {
    console.log('⚠️ ElevenLabs WebRTC routes not available:', error.message);
}

// Import email marketing routes (SendGrid integration)
const emailRoutes = require('./routes/email'); // Email marketing with SendGrid

// Import outbound caller routes
const outboundCallerRoutes = require('./routes/outbound-caller'); // Twilio outbound calling integration
const scheduledCallerRoutes = require('./routes/scheduled-caller'); // Scheduled auto-caller for prospects

// Import token routes (optional - won't crash app if fails)
let tokenRoutes = null;
try {
    tokenRoutes = require('./routes/tokens'); // Token billing system
    console.log('✅ Token routes loaded successfully');
} catch (error) {
    console.error('⚠️ Token routes not loaded (optional feature):', error.message);
    tokenRoutes = null;
}

// Import referral routes (optional - won't crash app if fails)
let referralRoutes = null;
try {
    referralRoutes = require('./routes/referrals'); // Viral referral system
    console.log('✅ Referral routes loaded successfully');
} catch (error) {
    console.error('⚠️ Referral routes not loaded (optional feature):', error.message);
    // Don't print full stack - this is expected before migration
    referralRoutes = null;
}

console.log('📄 About to require auth routes...');
const authRoutes = require('./routes/auth'); // User authentication routes
console.log('✅ Auth routes required successfully, type:', typeof authRoutes);

// Import LaunchStack routes (separate from RinglyPro)
const launchstackRoutes = require('./routes/launchstack'); // LaunchStack registration/login
console.log('✅ LaunchStack routes loaded successfully');

// Import subscription upgrade routes
let subscriptionRoutes = null;
try {
    subscriptionRoutes = require('./routes/subscription'); // Subscription upgrade for existing users
    console.log('✅ Subscription routes loaded successfully');
} catch (error) {
    console.error('⚠️ Subscription routes not loaded (optional feature):', error.message);
    subscriptionRoutes = null;
}

// Import copilot access control routes
const copilotAccessRoutes = require('./routes/copilot-access'); // Copilot authentication
console.log('✅ Copilot access routes loaded successfully');

// Import GHL payment routes
const ghlPaymentRoutes = require('./routes/ghl-payment'); // GHL subscription payments
console.log('✅ GHL payment routes loaded successfully');

// Import Photo Studio routes
const photoStudioRoutes = require('./routes/photo-studio'); // Photo Studio package purchases
console.log('✅ Photo Studio routes loaded successfully');

// Import Photo Upload routes
const photoUploadRoutes = require('./routes/photo-uploads'); // Photo upload handling for all services
console.log('✅ Photo Upload routes loaded successfully');

// Import Google Calendar OAuth routes
const googleOAuthRoutes = require('./routes/google-oauth'); // Google Calendar OAuth integration
console.log('✅ Google Calendar OAuth routes loaded successfully');

// Import Zoho OAuth routes
const zohoOAuthRoutes = require('./routes/zoho-oauth'); // Zoho CRM OAuth integration
console.log('✅ Zoho OAuth routes loaded successfully');

// Import PixlyPro routes
const pixlyproRoutes = require('./routes/pixlypro'); // PixlyPro AI-assisted photo enhancement
const vagaroRoutes = require('./routes/vagaro'); // Vagaro salon/spa scheduling integration
const whatsappRoutes = require('./routes/whatsapp'); // WhatsApp Business integration
const hubspotBookingRoutes = require('./routes/hubspot-booking'); // HubSpot booking integration (isolated)
const e2eTestRoutes = require('./routes/e2e-test'); // E2E testing with self-healing
console.log('✅ PixlyPro routes loaded successfully');
console.log('✅ WhatsApp routes loaded successfully');
console.log('✅ HubSpot Booking routes loaded successfully');
console.log('✅ E2E Test routes loaded successfully');

// Import Storefront routes
const storefrontRoutes = require('./routes/storefront'); // Online storefront & menu system
console.log('✅ Storefront routes loaded successfully');

const ordergoProRoutes = require('./routes/ordergopro'); // OrderGoPro SaaS platform
console.log('✅ OrderGoPro routes loaded successfully');

// Import Project Tracker routes
const projectRoutes = require('./routes/projects'); // Client project tracker
const adminProjectRoutes = require('./routes/admin-projects'); // Admin project tracker
console.log('✅ Project Tracker routes loaded successfully');

// API Routes - Organized by functionality
console.log('📄 About to mount auth routes...');
app.use('/api/auth', authRoutes); // Mount user authentication routes
console.log('✅ Auth routes mounted successfully');

// LaunchStack API routes (separate from RinglyPro)
app.use('/api/launchstack', launchstackRoutes); // Mount LaunchStack routes
console.log('✅ LaunchStack routes mounted at /api/launchstack');

// Mount copilot access control routes
app.use('/api/copilot', copilotAccessRoutes); // Copilot authentication and GHL checks
console.log('✅ Copilot access routes mounted at /api/copilot');

// Mount GHL payment routes
app.use('/api/payment', ghlPaymentRoutes); // GHL subscription payments via Stripe
console.log('✅ GHL payment routes mounted at /api/payment');

// Mount Photo Studio routes
app.use('/api/photo-studio', photoStudioRoutes); // Photo Studio package purchases
console.log('✅ Photo Studio routes mounted at /api/photo-studio');

// Mount PixlyPro routes
app.use('/api/pixlypro', pixlyproRoutes); // PixlyPro AI-assisted photo enhancement
console.log('✅ PixlyPro routes mounted at /api/pixlypro');

app.use('/api/vagaro', require('./config/legacy-features').requireFeature('vagaro'), vagaroRoutes); // off unless VAGARO_ENABLED=on // Vagaro salon/spa scheduling integration
console.log('✅ Vagaro routes mounted at /api/vagaro');

app.use('/api/whatsapp', whatsappRoutes); // WhatsApp Business bilingual AI assistant
console.log('✅ WhatsApp routes mounted at /api/whatsapp');

app.use('/api/integrations/hubspot', hubspotBookingRoutes); // HubSpot booking integration (isolated from GHL)
console.log('✅ HubSpot Booking routes mounted at /api/integrations/hubspot');

app.use('/api/e2e-test', e2eTestRoutes); // E2E testing with self-healing (admin only)
console.log('🧪 E2E Test routes mounted at /api/e2e-test');

// Mount Photo Upload routes
app.use('/api/photo-uploads', photoUploadRoutes); // Photo upload handling for all services
console.log('✅ Photo Upload routes mounted at /api/photo-uploads');

// TTS route for presentation narration
try {
  const presentationTTSRoutes = require('./routes/presentation-tts');
  app.use('/api/tts', presentationTTSRoutes);
  console.log('✅ Presentation TTS routes mounted at /api/tts');
} catch (e) { console.log('⚠️ Presentation TTS routes not loaded:', e.message); }

// Ana — cerebro conversacional del orbe de Defensores de la Patria
try {
  const anaChatRoutes = require('./routes/ana-chat');
  app.use('/api/ana', anaChatRoutes);
  console.log('✅ Ana chat routes mounted at /api/ana');
} catch (e) { console.log('⚠️ Ana chat routes not loaded:', e.message); }

// Voice agent brain — the own-stack replacement for ElevenLabs Conversational
// AI across every page that used to embed <elevenlabs-convai>. Persona comes
// from src/config/voice-agents.js; the FACTS come from the page the orb sits
// on (sent as `context` per turn), so an agent can only say what the page says.
// Client: public/embed/voice-orb.js. Voice: /api/tts/edge. Ear: Web Speech API.
try {
  const voiceAgentRoutes = require('./routes/voice-agent');
  app.use('/api/voice-agent', voiceAgentRoutes);
  console.log('✅ Voice agent routes mounted at /api/voice-agent');
} catch (e) { console.log('⚠️ Voice agent routes not loaded:', e.message); }

// Mount Google Calendar OAuth routes
app.use('/api/google-oauth', googleOAuthRoutes); // Google Calendar OAuth integration
console.log('🗓️ Google Calendar OAuth routes mounted at /api/google-oauth');

// Mount Zoho OAuth routes
app.use('/zoho', zohoOAuthRoutes); // Zoho CRM OAuth integration
console.log('🔗 Zoho OAuth routes mounted at /zoho');

// Mount Storefront routes
app.use('/api/storefront', storefrontRoutes); // Online storefront & menu system
console.log('✅ Storefront routes mounted at /api/storefront');

// Mount OrderGoPro routes
app.use('/api/ordergopro', ordergoProRoutes); // OrderGoPro SaaS platform
console.log('✅ OrderGoPro routes mounted at /api/ordergopro');

// Core CRM API routes
app.use('/api/contacts', contactsRoutes);
app.use('/d', require('./routes/shared-docs')); // enlaces privados a documentos de clientes (facturas): el HTML vive en la base, no en el repo
app.use('/api/conference', require('./routes/conference-signup')); // Build With AI: public sign-up form -> contacts (client 15)
app.use('/api/mcp-checkout', require('./routes/mcp-checkout')); // Digit2AI MCP Neural: $700 setup + $397/mo Stripe checkout for /mcp
app.use('/api/gsm-proposal', require('./routes/gsm-proposal')); // Global System Monitor proposal (Synthex SAI): 30/70 PoC + monthly hypercare Stripe checkout
app.use('/api/synthex-lina', require('./routes/synthex-lina')); // Synthex SAI: Lina's meeting booking (loopback-only tools) + training page
app.use('/api/equimind-pay', require('./routes/equimind-pay')); // EquiMind (equimind.app) credit payments: Stripe keys stay on this service
app.use('/api/cv', require('./routes/cv-analytics')); // First-party page-view analytics for the CV pages
app.use('/api/cv-engine', require('./routes/cv-engine')); // Multi-tenant CV Talent Engine (auth, analytics, opportunities, AI broadcast)
app.use('/api/agent', require('./routes/cv-agent').router); // Phase 2 — public agent surface (resume.json, A2A card, MCP) per CV candidate
app.use('/cv', require('./routes/cv-pages').router);       // Phase 7 — role-targeted landing pages (main-host access)
app.use('/api/appointments', appointmentsRoutes);
app.use('/vision2ai/api', require('./routes/vision2ai')); // Vision2Ai booking calendar (web form + future Lite voice agent)
// app.use('/api/appointment', appointmentRoutes); // REMOVED: Was loading duplicate model, not router
app.use('/api/messages', messagesRoutes);
app.use('/api/calls', callsRoutes);
app.use('/api/call-log', callLogRoutes);
app.use('/api/credits', creditRoutes);

// Token billing system routes
if (tokenRoutes) {
    app.use('/api/tokens', tokenRoutes); // Token billing and purchases
    console.log('💰 Token routes mounted at /api/tokens');
} else {
    console.error('⚠️ Token routes not available - skipping mount');
}

// Subscription upgrade routes (for existing users to upgrade plans)
if (subscriptionRoutes) {
    app.use('/api/subscription', subscriptionRoutes); // Subscription upgrade and management
    console.log('📈 Subscription routes mounted at /api/subscription');
} else {
    console.error('⚠️ Subscription routes not available - skipping mount');
}

// Viral referral system routes
if (referralRoutes) {
    app.use('/api/referrals', referralRoutes); // Viral referral program (new)
    app.use('/api/referral', referralRoutes); // Backward compatibility (old frontend)
    console.log('🎁 Referral routes mounted at /api/referrals and /api/referral (backward compatible)');
} else {
    console.error('⚠️ Referral routes not available - skipping mount');
}

// Client management routes
app.use('/api/client', clientRoutes); // Rachel toggle and client settings
app.use('/api/clients', clientProvisioningRoutes); // Automatic client provisioning with Twilio numbers

// Add Mobile CRM API routes
app.use('/api/mobile', mobileRoutes);

// Admin Portal API routes (info@digit2ai.com only)
const adminRoutes = require('./routes/admin');
app.use('/api/admin', adminRoutes);
console.log('👑 Admin portal API routes mounted at /api/admin');

// Project Tracker API routes
app.use('/api/projects', projectRoutes); // Client project tracker API
app.use('/api/admin/projects', adminProjectRoutes); // Admin project tracker API
console.log('📋 Project Tracker routes mounted at /api/projects and /api/admin/projects');

// Digit2AI Pricing + Credit system API (lovable-style credit checkout)
try {
  const pricingCreditsRoutes = require('./routes/pricing-credits');
  app.use('/api/pricing', pricingCreditsRoutes);
  pricingCreditsRoutes.ensureSchema().catch(e => console.log('⚠️ pricing schema init:', e.message));
  console.log('💳 Digit2AI Pricing/Credits API mounted at /api/pricing');
} catch (e) {
  console.log('⚠️ Pricing/Credits API not available:', e.message);
}

// Digit2AI Pricing page — framable from digit2ai.com (GHL), like /digit2ai
app.get('/pricing', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;");
  res.sendFile(path.join(__dirname, '../public/digit2ai-pricing.html'));
});

// Call forwarding API routes
app.use('/api/call-forwarding', callForwardingRoutes);
app.use('/api/forwarding-status', forwardingStatusRoutes);

// Voice and webhook routes
app.use('/api/voice', voiceBotRoutes);
app.use('/voice', voiceBotRoutes);
app.use('/webhook/twilio', twilioRoutes);

// Twilio number administration (CRITICAL for credit tracking)
app.use('/api/twilio', twilioAdminRoutes);

// MCP AI Copilot integration routes
if (mcpRoutes) {
    app.use('/api/mcp', mcpRoutes);
    console.log('🤖 MCP AI Copilot routes mounted at /api/mcp');
} else {
    console.log('⚠️ MCP routes not available - skipping mount');
}

// AI Generation routes (DALL-E, content generation)
const aiRoutes = require('./routes/ai');
app.use('/api/ai', aiRoutes);
console.log('✨ AI Generation routes mounted at /api/ai');

// GHL API Test Route (for debugging)
const testGHLRoutes = require('./routes/test-ghl');
app.use('/api/test-ghl', testGHLRoutes);
console.log('🧪 GHL API Test routes mounted at /api/test-ghl');

// GoHighLevel MCP integration routes
if (ghlMCPRoutes) {
    app.use('/api/ghl', ghlMCPRoutes);
    console.log('🎯 GoHighLevel MCP routes mounted at /api/ghl');
} else {
    console.log('⚠️ GoHighLevel MCP routes not available - skipping mount');
}

// OEE Tracking MCP routes (shop floor monitoring & OEE calculation)
let mcpOEERoutes = null;
try {
    mcpOEERoutes = require('./routes/mcp-oee');
    app.use('/api/oee', mcpOEERoutes);
    console.log('🏭 OEE Tracking MCP routes mounted at /api/oee');
} catch (error) {
    console.log('⚠️ OEE Tracking routes not available:', error.message);
}

// Medical Tracker (personal health records)
try {
    const medicalTrackerRoutes = require('./routes/medical-tracker');
    app.use('/api/medical-tracker', medicalTrackerRoutes);
    console.log('Medical Tracker routes mounted at /api/medical-tracker');
} catch (error) {
    console.log('Medical Tracker routes not available:', error.message);
}

// HISPATEC Digital Ecosystem
try {
    const hispatecRoutes = require('./routes/hispatec');
    app.use('/hispatec/api', hispatecRoutes);
    console.log('HISPATEC ecosystem mounted at /hispatec/api');
} catch (error) {
    console.log('HISPATEC routes not available:', error.message);
}

// CamaraVirtual.app / VirtualChamber.app Platform Admin (demo requests + ecosystem provisioning)
try {
    const camaravirtualAdmin = require('./routes/camaravirtual-admin');
    app.use('/chamber/hispamind/api', camaravirtualAdmin);
    app.use('/chamber/virtualchamber/api', camaravirtualAdmin);
    console.log('CamaraVirtual admin routes mounted at /chamber/hispamind/api and /chamber/virtualchamber/api');
} catch (error) {
    console.log('CamaraVirtual admin routes not available:', error.message);
}

// Chamber Template Ecosystem (cookie-cutter chamber instances)
try {
    const fs = require('fs');
    const path = require('path');
    const createChamberRouter = require('../chamber-template/routes/index');
    const configsDir = path.join(__dirname, '..', 'configs');
    if (fs.existsSync(configsDir)) {
        const configFiles = fs.readdirSync(configsDir).filter(f => f.endsWith('.json'));
        for (const file of configFiles) {
            try {
                const config = JSON.parse(fs.readFileSync(path.join(configsDir, file), 'utf-8'));
                const mountPath = config.mount_path || `/chamber/${config.slug}`;
                app.use(`${mountPath}/api`, createChamberRouter(config));
                console.log(`Chamber [${config.short_name || config.slug}] mounted at ${mountPath}/api`);
            } catch (e) {
                console.error(`Chamber config ${file} failed:`, e.message);
            }
        }
    }
} catch (error) {
    console.log('Chamber template not available:', error.message);
}

// Legacy chamber URL redirects -- /chamber/<old_prefix>/* → /<new_slug>/*
// Preserves bookmarks, email links, and external SEO from the prefix-based era.
// Permanent 301s; new slugs are: hispamind→cv-1, pacccfl→cv-2, pcci→cv-3.
const LEGACY_CHAMBER_MAP = {
    'hispamind': 'cv-1',
    'pacccfl':   'cv-2',
    'pcci':      'cv-3',
    'virtualchamber': 'cv-1' // virtualchamber alias was used as duplicate of hispamind admin endpoints
};
app.use('/chamber/:legacy_slug', (req, res, next) => {
    const newSlug = LEGACY_CHAMBER_MAP[req.params.legacy_slug];
    if (!newSlug) return next();
    // Skip redirect for /chamber/<slug>/api/* if the legacy chamber-template router still wants it.
    // We only redirect non-/api browser navigation. This keeps cv-1/api/* the canonical path while
    // letting legacy /chamber/hispamind/api/* paths still reach the prefix-based router below
    // until smoke test passes (PR-8 drops legacy tables and we can remove the legacy router).
    if (req.path === '' || req.path === '/' || !req.path.startsWith('/api')) {
        const dest = '/' + newSlug + req.path + (req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '');
        return res.redirect(301, dest);
    }
    return next();
});
console.log('🔁 Legacy /chamber/<prefix>/ redirects active for hispamind→cv-1, pacccfl→cv-2, pcci→cv-3');

// Multi-Tenant Chamber Signup + Stripe Billing
try {
    const chamberSignupRouter = require('./routes/chamber-signup');
    app.use('/api/chambers', chamberSignupRouter);
    console.log('💳 Chamber signup + Stripe billing mounted at /api/chambers/*');
} catch (error) {
    console.log('Chamber signup not available:', error.message);
}

// Multi-Tenant Per-Chamber Routing (cv-* / vc-* slugs)
// Serves the per-chamber landing page + dashboard based on chamber.primary_language.
// Mounted BEFORE legacy /chamber/<prefix>/ routes so the unified slugs win.
try {
    const path = require('path');
    const fs = require('fs');
    const { lookupChamber } = require('../chamber-template/lib/chamber-resolver');
    const SLUG_PATTERN = /^(cv|vc)-\d+$/;

    function isChamberSlug(s) { return typeof s === 'string' && SLUG_PATTERN.test(s); }

    // Per-chamber landing page (root: /<slug>/ or /<slug>)
    app.get(['/:chamber_slug', '/:chamber_slug/'], async (req, res, next) => {
        const slug = req.params.chamber_slug;
        if (!isChamberSlug(slug)) return next();
        try {
            const chamber = await lookupChamber(slug);
            if (!chamber) return res.status(404).send('Chamber not found');
            const file = chamber.primary_language === 'en' ? 'en.html' : 'index.html';
            return res.sendFile(path.join(__dirname, '..', 'public', 'chamber-landing', file));
        } catch (e) {
            return next(e);
        }
    });

    // Motor de Directorio Inteligente HISPANOTEC (/<slug>/directorio).
    // Solo cv-105. Cualquier otra camara cae a next() y termina en su 404
    // normal, de modo que la pagina no existe fuera de la Instancia HISPANOTEC.
    app.get(['/:chamber_slug/directorio', '/:chamber_slug/directorio/'], (req, res, next) => {
        if (String(req.params.chamber_slug || '').toLowerCase() !== 'cv-105') return next();
        return res.sendFile(path.join(__dirname, '..', 'public', 'hispanotec', 'directorio.html'));
    });

    // Per-chamber dashboard (/<slug>/dashboard or /<slug>/dashboard/...)
    app.get(['/:chamber_slug/dashboard', '/:chamber_slug/dashboard/'], async (req, res, next) => {
        const slug = req.params.chamber_slug;
        if (!isChamberSlug(slug)) return next();
        try {
            const chamber = await lookupChamber(slug);
            if (!chamber) return res.status(404).send('Chamber not found');
            const file = chamber.primary_language === 'en' ? 'en.html' : 'index.html';
            // Try dashboard/<file>; fall back to existing chamber dashboard if dashboard/ doesn't exist yet
            const targetPath = path.join(__dirname, '..', 'public', 'dashboard', file);
            if (fs.existsSync(targetPath)) return res.sendFile(targetPath);
            // Fallback: hispamind dashboard (Spanish original)
            return res.sendFile(path.join(__dirname, '..', 'public', 'chamber', 'hispamind', 'dashboard', 'index.html'));
        } catch (e) {
            return next(e);
        }
    });

    // Per-chamber static assets under /<slug>/dashboard/* (CSS, images)
    app.use('/:chamber_slug/dashboard', (req, res, next) => {
        if (!isChamberSlug(req.params.chamber_slug)) return next();
        const dashDir = path.join(__dirname, '..', 'public', 'dashboard');
        if (fs.existsSync(dashDir)) {
            return require('express').static(dashDir)(req, res, next);
        }
        return require('express').static(path.join(__dirname, '..', 'public', 'chamber', 'hispamind', 'dashboard'))(req, res, next);
    });

    // Per-chamber member signup page (linked from the landing page).
    // Posts to /:chamber_slug/api/auth/signup-member which already exists in
    // the unified router.
    app.get('/:chamber_slug/signup-member', async (req, res, next) => {
        const slug = req.params.chamber_slug;
        if (!isChamberSlug(slug)) return next();
        try {
            const chamber = await lookupChamber(slug);
            if (!chamber) return res.status(404).send('Chamber not found');
            const file = chamber.primary_language === 'en' ? 'en.html' : 'index.html';
            return res.sendFile(path.join(__dirname, '..', 'public', 'signup-member', file));
        } catch (e) {
            return next(e);
        }
    });

    // Per-chamber login page (separate static file)
    app.get('/:chamber_slug/login', async (req, res, next) => {
        const slug = req.params.chamber_slug;
        if (!isChamberSlug(slug)) return next();
        try {
            const chamber = await lookupChamber(slug);
            if (!chamber) return res.status(404).send('Chamber not found');
            // Chamber login page is the dashboard's same login -- redirects to /dashboard/ which handles auth
            const file = chamber.primary_language === 'en' ? 'en.html' : 'index.html';
            const dashFile = path.join(__dirname, '..', 'public', 'dashboard', file);
            if (fs.existsSync(dashFile)) return res.sendFile(dashFile);
            return res.sendFile(path.join(__dirname, '..', 'public', 'chamber', 'hispamind', 'dashboard', 'index.html'));
        } catch (e) { return next(e); }
    });

    // Per-chamber member guide (Spanish vs English by primary_language)
    app.get(['/:chamber_slug/guide', '/:chamber_slug/guide/'], async (req, res, next) => {
        const slug = req.params.chamber_slug;
        if (!isChamberSlug(slug)) return next();
        try {
            const chamber = await lookupChamber(slug);
            if (!chamber) return res.status(404).send('Chamber not found');
            const file = chamber.primary_language === 'en' ? 'en.html' : 'index.html';
            return res.sendFile(path.join(__dirname, '..', 'public', 'guide', file));
        } catch (e) { return next(e); }
    });

    console.log('🏛️ Per-chamber routing active for cv-*/vc-* slugs (landing + dashboard + login + guide)');
} catch (error) {
    console.log('Per-chamber routing not available:', error.message);
}

// Platform Admin (cross-chamber operator console served at /admin)
try {
    const platformAdminRouter = require('./routes/platform-admin');
    app.use('/api/platform', platformAdminRouter);
    app.get(['/admin', '/admin/'], (req, res) => {
        return res.sendFile(require('path').join(__dirname, '..', 'public', 'platform-admin', 'index.html'));
    });
    console.log('🛡️ Platform Admin mounted: GET /admin (UI) + /api/platform/admin/*');
} catch (error) {
    console.log('Platform admin not available:', error.message);
}

// WordPress como proveedor de identidad — canal A (handoff SSO).
// Va ANTES del router de camaras para que /:slug/auth/wp no lo capture otra
// ruta, y solo responde a slugs cv-N / vc-N con integracion configurada.
try {
    app.use('/', require('./routes/wordpressAuth'));
    console.log('WordPress SSO handoff mounted at /:slug/auth/wp');
} catch (e) { console.log('WordPress SSO handoff not loaded:', e.message); }

// Multi-Tenant Unified Chamber Routes (cv-* / vc-* slugs)
// Mounted under /:chamber_slug/api/* with chamber-resolver middleware.
// Chambers using the unified schema (cv-1, cv-2, cv-3, and any cv-101+ / vc-101+
// created via /signup) flow through here. Legacy /chamber/<prefix>/api/* routes
// above stay live for backwards compatibility until cutover.
try {
    const { resolveChamberFromSlug } = require('../chamber-template/lib/chamber-resolver');
    const unifiedChamberRouter = require('./routes/unified-chamber');
    // Constrain slug to (cv|vc)-<digits> so non-chamber paths like
    // /projects/api/* fall through to their own subapps.
    app.use('/:chamber_slug(cv-[0-9]+|vc-[0-9]+)/api', resolveChamberFromSlug, unifiedChamberRouter);
    console.log('🏛️ Unified chamber routes mounted at /:chamber_slug/api/* (cv-N / vc-N only)');
} catch (error) {
    console.log('Unified chamber router not available:', error.message);
}

// ElevenLabs Conversational AI tools routes
if (elevenlabsToolsRoutes) {
    app.use('/api/elevenlabs/tools', elevenlabsToolsRoutes);
    console.log('🎙️ ElevenLabs tools routes mounted at /api/elevenlabs/tools');
} else {
    console.log('⚠️ ElevenLabs tools routes not available - skipping mount');
}

// ElevenLabs voice webhook routes (Twilio -> ElevenLabs)
if (elevenlabsVoiceRoutes) {
    app.use('/voice/elevenlabs', elevenlabsVoiceRoutes);
    console.log('🎙️ ElevenLabs voice routes mounted at /voice/elevenlabs');
} else {
    console.log('⚠️ ElevenLabs voice routes not available - skipping mount');
}

// ElevenLabs WebRTC routes (browser-based voice conversations)
if (elevenlabsWebrtcRoutes) {
    app.use('/api/elevenlabs-webrtc', elevenlabsWebrtcRoutes);
    console.log('🌐 ElevenLabs WebRTC routes mounted at /api/elevenlabs-webrtc');
} else {
    console.log('⚠️ ElevenLabs WebRTC routes not available - skipping mount');
}

// Twilio ConversationRelay POC — cheaper voice agent (Claude Haiku + Polly).
// TwiML entry point; the websocket handler lives in src/server.js at /voice-relay/ws.
try {
    app.use('/voice/relay', require('./routes/voice-relay'));
    console.log('☎️ ConversationRelay POC routes mounted at /voice/relay');
} catch (e) {
    console.log('⚠️ ConversationRelay POC routes not available:', e.message);
}

// Email Marketing routes (SendGrid integration)
app.use('/api/email', emailRoutes);
console.log('📧 Email Marketing routes mounted at /api/email');

// Press Release Manager routes (TunjoRacing - Clients 15 & 40 only)
const pressRoutes = require('./routes/press');
app.use('/api/press', pressRoutes);
console.log('📰 Press Release Manager routes mounted at /api/press');

// Lina's Treasures E-Commerce routes
const linasTreasuresRoutes = require('./routes/linas-treasures');
const linasTreasuresAdminRoutes = require('./routes/linas-treasures-admin');
const linasTreasuresPartnerRoutes = require('./routes/linas-treasures-partner');

app.use('/api/linas-treasures', linasTreasuresRoutes); // Public routes
app.use('/api/linas-treasures/admin', linasTreasuresAdminRoutes); // Admin routes
app.use('/api/linas-treasures/partner', linasTreasuresPartnerRoutes); // Partner routes
console.log('💍 Lina\'s Treasures e-commerce routes mounted at /api/linas-treasures');

// Outbound Caller routes (Twilio integration)
app.use('/api/outbound-caller', require('./config/legacy-features').requireFeature('outbound_caller'), outboundCallerRoutes); // off unless OUTBOUND_CALLER_ENABLED=on
console.log('📞 Outbound Caller routes mounted at /api/outbound-caller');

// Call Report routes (ElevenLabs daily analytics)
const callReportRoutes = require('./routes/call-report');
app.use('/api/call-report', callReportRoutes);
console.log('📊 Call Report routes mounted at /api/call-report');

// Projects-Bridge routes — surfaces client-15 calls/messages/follow-ups into /projects Hub
const projectsBridgeRoutes = require('./routes/projects-bridge');
app.use('/api/projects-bridge', projectsBridgeRoutes);
console.log('🔗 Projects-Bridge routes mounted at /api/projects-bridge (client 15)');

// RinglyPro Neural Intelligence routes
let neuralRoutes = null;
try {
    neuralRoutes = require('./routes/neural');
    app.use('/api/neural', neuralRoutes);
    console.log('🧠 RinglyPro Neural routes mounted at /api/neural');
} catch (error) {
    console.log('⚠️ Neural routes not available:', error.message);
}

// CRM Expansion routes
try {
    const dealsRoutes = require('./routes/deals');
    app.use('/api/deals', dealsRoutes);
    console.log('📊 Deals/Pipeline routes mounted at /api/deals');
} catch (error) { console.log('⚠️ Deals routes not available:', error.message); }

try {
    const tasksRoutes = require('./routes/tasks');
    app.use('/api/tasks', tasksRoutes);
    console.log('✅ Tasks routes mounted at /api/tasks');
} catch (error) { console.log('⚠️ Tasks routes not available:', error.message); }

try {
    const activitiesRoutes = require('./routes/activities');
    app.use('/api/activities', activitiesRoutes);
    console.log('📋 Activities routes mounted at /api/activities');
} catch (error) { console.log('⚠️ Activities routes not available:', error.message); }

// CRM NLP Agent
try {
    const crmAgentRoutes = require('./routes/crm-agent');
    app.use('/api/crm-agent', crmAgentRoutes);
    console.log('🤖 CRM NLP Agent routes mounted at /api/crm-agent');
} catch (error) { console.log('⚠️ CRM Agent routes not available:', error.message); }

// P2: SMS Templates
try {
    const smsTemplatesRoutes = require('./routes/sms-templates');
    app.use('/api/sms-templates', smsTemplatesRoutes);
    console.log('📝 SMS Templates routes mounted at /api/sms-templates');
} catch (error) { console.log('⚠️ SMS Templates routes not available:', error.message); }

// P2: Scheduled Actions (appointment reminders)
try {
    const scheduledRoutes = require('./routes/scheduled-actions');
    app.use('/api/scheduled-actions', scheduledRoutes);
    console.log('⏰ Scheduled Actions routes mounted at /api/scheduled-actions');
} catch (error) { console.log('⚠️ Scheduled Actions routes not available:', error.message); }

// Client Settings routes (voicemail messages, etc.)
const clientSettingsRoutes = require('./routes/client-settings');
app.use('/api/client-settings', clientSettingsRoutes);
console.log('⚙️ Client Settings routes mounted at /api/client-settings');

// Scheduled Auto-Caller routes (automated prospect calling)
app.use('/api/scheduled-caller', scheduledCallerRoutes);
console.log('⏰ Scheduled Auto-Caller routes mounted at /api/scheduled-caller');

// GoHighLevel Webhook routes (bidirectional sync for contacts and appointments)
const ghlWebhookRoutes = require('./routes/ghl-webhook');
app.use('/api/webhooks/gohighlevel', ghlWebhookRoutes);
console.log('🔄 GoHighLevel Webhook routes mounted at /api/webhooks/gohighlevel');

// A2P 10DLC Business Verification routes
const a2pRoutes = require('./routes/a2p');
app.use('/api', a2pRoutes);
console.log('📝 A2P 10DLC verification routes mounted at /api/clients/:clientId/a2p');

// =====================================================
// STORE HEALTH AI INTEGRATION
// =====================================================

// Mount Store Health AI system at /aiastore
let storeHealthApp = null;
let storeHealthError = null;
try {
  // Try full version with dashboard and database
  storeHealthApp = require('../store-health-ai/src/index');
  app.use('/aiastore', storeHealthApp);
  console.log('🏪 Store Health AI (FULL VERSION) mounted at /aiastore');
  console.log('   - Dashboard UI: /aiastore/');
  console.log('   - Health Check: /aiastore/health');
  console.log('   - API: /aiastore/api/v1/*');
} catch (error) {
  storeHealthError = { message: error.message, stack: error.stack };
  console.log('⚠️ Store Health AI full version failed, trying minimal version');
  console.error('Full version error:', error.message);
  console.error('Full stack:', error.stack);
  try {
    // Fallback to minimal version with mock data
    storeHealthApp = require('../store-health-ai/src/index-minimal');
    app.use('/aiastore', storeHealthApp);
    console.log('🏪 Store Health AI (MINIMAL/FALLBACK) mounted at /aiastore');
    console.log('   - API only with mock data');
  } catch (fallbackError) {
    console.log('⚠️ Store Health AI not available:', fallbackError.message);
  }
}

// Debug endpoint to see store health AI error
app.get('/debug/store-health-error', (req, res) => {
  res.json({
    mode: storeHealthError ? 'minimal (fallback)' : 'full',
    error: storeHealthError,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// =====================================================
// ENRUTA - Vehicle Document Management System with AI
// =====================================================

// Mount ENRUTA vehicle document management system at /enruta
let enrutaApp = null;
try {
  enrutaApp = require('../enruta/src/index');
  app.use('/enruta', enrutaApp);
  console.log('🚗 ENRUTA Vehicle Document Management mounted at /enruta');
  console.log('   - Dashboard UI: /enruta/');
  console.log('   - Health Check: /enruta/health');
  console.log('   - API: /enruta/api/*');
  console.log('   - Voice: /enruta/voice/laura/*');
} catch (error) {
  console.log('⚠️ ENRUTA not available:', error.message);
}

// =====================================================
// SPARK AI - Martial Arts School Intelligence Platform
// =====================================================

// Mount Spark AI martial arts management system at /spark
let sparkApp = null;
let sparkError = null;
try {
  sparkApp = require('../spark-ai/src/index');
  app.use('/spark', sparkApp);
  console.log('🥋 Spark Martial Arts AI mounted at /spark');
  console.log('   - Dashboard UI: /spark/');
  console.log('   - Health Check: /spark/health');
  console.log('   - API: /spark/api/v1/*');
  console.log('   - Voice Agents: Sensei (EN) & Maestro (ES)');
} catch (error) {
  sparkError = error;
  console.log('⚠️ Spark AI not available:', error.message);
}

// Debug endpoint to see Spark AI error
app.get('/debug/spark-error', (req, res) => {
  res.json({
    service: 'Spark Martial Arts AI',
    available: !sparkError,
    error: sparkError ? { message: sparkError.message, stack: sparkError.stack } : null,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// =====================================================
// KANCHO AI - Martial Arts School Intelligence Platform
// =====================================================

// Mount Kancho AI martial arts management system
// Supports both /kanchoai path AND kanchoai.com custom domain
let kanchoApp = null;
let kanchoError = null;
try {
  kanchoApp = require('../kancho-ai/src/index');

  // Mount at /kanchoai for aiagent.ringlypro.com
  app.use('/kanchoai', kanchoApp);

  // Mount at root for kanchoai.com custom domain
  // This middleware checks the host header and routes kanchoai.com traffic to the Kancho AI app
  app.use((req, res, next) => {
    const host = req.get('host') || '';

    // Check if request is from kanchoai.com domain
    if (host.includes('kanchoai.com')) {
      // For kanchoai.com, serve the Kancho AI app at root
      // Pass the request to the Kancho AI router
      return kanchoApp(req, res, next);
    }

    // For other domains, continue to next middleware
    next();
  });

  console.log('🥋 Kancho Martial Arts AI mounted at /kanchoai');
  console.log('   - Dashboard UI: /kanchoai/ (or kanchoai.com/)');
  console.log('   - Health Check: /kanchoai/health');
  console.log('   - API: /kanchoai/api/v1/*');
  console.log('   - Voice Agents: Kancho (EN) & Maestro (ES)');
  console.log('   - Custom Domain: kanchoai.com (when configured)');
} catch (error) {
  kanchoError = error;
  console.log('⚠️ Kancho AI not available:', error.message);
}

// Debug endpoint to see Kancho AI error
app.get('/debug/kancho-error', (req, res) => {
  res.json({
    service: 'Kancho Martial Arts AI',
    available: !kanchoError,
    error: kanchoError ? { message: kanchoError.message, stack: kanchoError.stack } : null,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// =====================================================
// TUNJORACING - Motorsport Sponsorship & Commerce Platform
// =====================================================

// Mount TunjoRacing platform at /tunjoracing
let tunjoApp = null;
let tunjoError = null;
try {
  tunjoApp = require('../tunjoracing/src/index');
  app.use('/tunjoracing', tunjoApp);
  console.log('🏎️ TunjoRacing Platform mounted at /tunjoracing');
  console.log('   - Dashboard UI: /tunjoracing/');
  console.log('   - Health Check: /tunjoracing/health');
  console.log('   - API: /tunjoracing/api/v1/*');
  console.log('   - Store: /tunjoracing/store');
} catch (error) {
  tunjoError = error;
  console.log('⚠️ TunjoRacing not available:', error.message);
}

// Debug endpoint to see TunjoRacing error
app.get('/debug/tunjoracing-error', (req, res) => {
  res.json({
    service: 'TunjoRacing Platform',
    available: !tunjoError,
    error: tunjoError ? { message: tunjoError.message, stack: tunjoError.stack } : null,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// =====================================================
// RONIN BROTHERHOOD - Martial Arts Federation Ecosystem
// =====================================================

// Mount Ronin Brotherhood platform at /ronin
let roninApp = null;
let roninError = null;
try {
  roninApp = require('../ronin/src/index');
  app.use('/ronin', roninApp);
  console.log('🥋 Ronin Brotherhood Ecosystem mounted at /ronin');
  console.log('   - Dashboard UI: /ronin/');
  console.log('   - Health Check: /ronin/health');
  console.log('   - API: /ronin/api/v1/*');
  console.log('   - Store: /ronin/api/v1/products');
  console.log('   - Training: /ronin/api/v1/training');
  console.log('   - Members: /ronin/api/v1/members');
} catch (error) {
  roninError = error;
  console.log('⚠️ Ronin Brotherhood not available:', error.message);
}

// Debug endpoint to see Ronin Brotherhood error
app.get('/debug/ronin-error', (req, res) => {
  res.json({
    service: 'Ronin Brotherhood Ecosystem',
    available: !roninError,
    error: roninError ? { message: roninError.message, stack: roninError.stack } : null,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// =====================================================
// WEB CALL CENTER - Browser-Only AI Call Center
// =====================================================

let wccApp = null;
let wccError = null;
try {
  wccApp = require('../web-call-center/src/index');
  app.use('/webcallcenter', wccApp);
  console.log('📞 Web Call Center mounted at /webcallcenter');
  console.log('   - Dashboard UI: /webcallcenter/');
  console.log('   - Health Check: /webcallcenter/health');
  console.log('   - API: /webcallcenter/api/v1/*');
} catch (error) {
  wccError = error;
  console.log('⚠️ Web Call Center not available:', error.message);
}

app.get('/debug/wcc-error', (req, res) => {
  res.json({
    service: 'Web Call Center',
    available: !wccError,
    error: wccError ? { message: wccError.message, stack: wccError.stack } : null
  });
});

// =====================================================
// QUICKTASK - Voice-Powered To-Do PWA
// =====================================================

let quicktaskApp = null;
let quicktaskError = null;
try {
  quicktaskApp = require('../quicktask/server');
  // Redirect /quicktask to /quicktask/ only if no trailing slash
  app.get('/quicktask', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/quicktask/');
    next();
  });
  app.use('/quicktask', quicktaskApp);
  console.log('✅ QuickTask mounted at /quicktask');
  console.log('   - Dashboard UI: /quicktask/');
  console.log('   - API: /quicktask/api/tasks');
} catch (error) {
  quicktaskError = error;
  console.log('⚠️ QuickTask not available:', error.message);
}

app.get('/debug/quicktask-error', (req, res) => {
  res.json({
    service: 'QuickTask',
    available: !quicktaskError,
    error: quicktaskError ? { message: quicktaskError.message, stack: quicktaskError.stack } : null
  });
});

// =====================================================
// WAREHOUSE ANALYTICS (served at /pinaxis/)
// =====================================================

let warehouseApp = null;
let warehouseError = null;
try {
  warehouseApp = require('../logistics/src/index');
  app.get('/pinaxis', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/pinaxis/');
    next();
  });
  app.use('/pinaxis', warehouseApp);
  console.log('📊 Warehouse Analytics mounted at /pinaxis');
  console.log('   - Dashboard UI: /pinaxis/');
  console.log('   - Health Check: /pinaxis/health');
  console.log('   - API: /pinaxis/api/v1/*');
} catch (error) {
  warehouseError = error;
  console.log('⚠️ Warehouse Analytics not available:', error.message);
}

app.get('/debug/warehouse-error', (req, res) => {
  res.json({
    service: 'Warehouse Analytics',
    available: !warehouseError,
    error: warehouseError ? { message: warehouseError.message, stack: warehouseError.stack } : null
  });
});

// =====================================================
// INTUITIVE SURGICAL — da Vinci System Matcher (served at /intuitive/)
// =====================================================

let intuitiveApp = null;
let intuitiveError = null;
try {
  intuitiveApp = require('../verticals/intuitive/src/index');
  app.get('/intuitive', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/intuitive/');
    next();
  });
  app.use('/intuitive', intuitiveApp);
  console.log('🏥 Intuitive Surgical Matcher mounted at /intuitive');
  console.log('   - Dashboard UI: /intuitive/');
  console.log('   - Health Check: /intuitive/health');
  console.log('   - API: /intuitive/api/v1/*');
} catch (error) {
  intuitiveError = error;
  console.log('⚠️ Intuitive Surgical Matcher not available:', error.message);
}

app.get('/debug/intuitive-error', (req, res) => {
  res.json({
    service: 'Intuitive Surgical Matcher',
    available: !intuitiveError,
    error: intuitiveError ? { message: intuitiveError.message, stack: intuitiveError.stack } : null
  });
});

// =====================================================
// VERITAS — AI Deepfake Detection & Takedown (served at /veritas/)
// =====================================================

let veritasApp = null;
let veritasError = null;
try {
  veritasApp = require('../verticals/veritas/src/index');
  app.get('/veritas', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/veritas/');
    next();
  });
  app.use('/veritas', veritasApp);
  console.log('Veritas Deepfake Detection mounted at /veritas');
  console.log('   - Dashboard UI: /veritas/');
  console.log('   - Health Check: /veritas/health');
  console.log('   - API: /veritas/api/v1/*');
} catch (error) {
  veritasError = error;
  console.log('⚠️ Veritas not available:', error.message);
}

app.get('/debug/veritas-error', (req, res) => {
  res.json({
    service: 'Veritas Deepfake Detection',
    available: !veritasError,
    error: veritasError ? { message: veritasError.message, stack: veritasError.stack } : null
  });
});

// =====================================================
// LAWN CO-PILOT — The AI office for landscaping companies (served at /lawncopilot/)
// =====================================================

let lawncopilotApp = null;
let lawncopilotError = null;
try {
  lawncopilotApp = lawncopilotRootApp || require('../verticals/lawncopilot/src/index');

  app.get('/lawncopilot', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/lawncopilot/');
    next();
  });
  app.use('/lawncopilot', lawncopilotApp);
  console.log('Lawn Co-Pilot mounted at /lawncopilot and at lawncopilot.com root');
  console.log('   - Marketing site: /lawncopilot/');
  console.log('   - Customer portal: /lawncopilot/portal');
  console.log('   - Admin portal: /lawncopilot/admin');
  console.log('   - Brain (MCP): /lawncopilot/mcp/tools/list');
  console.log('   - Health Check: /lawncopilot/health');
} catch (error) {
  lawncopilotError = error;
  console.log('⚠️ Lawn Co-Pilot not available:', error.message);
}

app.get('/debug/lawncopilot-error', (req, res) => {
  res.json({
    service: 'Lawn Co-Pilot',
    available: !lawncopilotError,
    error: lawncopilotError ? { message: lawncopilotError.message, stack: lawncopilotError.stack } : null
  });
});

// =====================================================
// COACHTRACK — Personal AI Coaching Tracker (served at /coaching/)
// =====================================================

let coachtrackApp = null;
let coachtrackError = null;
try {
  coachtrackApp = require('../verticals/coachtrack/src/index');
  app.get('/coaching', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/coaching/');
    next();
  });
  app.use('/coaching', coachtrackApp);
  console.log('CoachTrack Personal Coaching Tracker mounted at /coaching');
  console.log('   - Dashboard UI: /coaching/');
  console.log('   - Health Check: /coaching/health');
  console.log('   - API: /coaching/api/v1/*');
} catch (error) {
  coachtrackError = error;
  console.log('⚠️ CoachTrack not available:', error.message);
}

app.get('/debug/coachtrack-error', (req, res) => {
  res.json({
    service: 'CoachTrack Personal Coaching Tracker',
    available: !coachtrackError,
    error: coachtrackError ? { message: coachtrackError.message, stack: coachtrackError.stack } : null
  });
});

// =====================================================
// =====================================================
// JOBUP — AI career platform. Mounted at /jobup and served on jobup.dev.
//
// jobup.dev DNS points at ringlypro-crm.onrender.com (GHL CNAME), so JobUp runs
// as a vertical on this service rather than standalone. Shares this database,
// so all of its tables carry the `ju_` prefix. Reuses /api/tts/edge for voice.
// =====================================================
let jobupApp = null;
let jobupError = null;
try {
  jobupApp = require('../verticals/jobup/src/index');
  // The two HOST handlers now live near the top of this file, beside the other
  // custom domains — see the JOBUP HOST ROUTING block. They must be registered
  // before the CRM's own paths or those paths shadow JobUp on jobup.dev.

  // 3. Path mount, so it is reachable on aiagent.ringlypro.com too.
  app.get('/jobup', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/jobup/');
    next();
  });
  app.use('/jobup', jobupApp);

  // TornaJobs.com — the same engine under a third brand (see brand.js). The
  // custom domain is served automatically by the host handler above (byHost
  // iterates the registry), so this path mount exists only so the full funnel
  // is testable on aiagent.ringlypro.com/tornajobs BEFORE tornajobs.com DNS is
  // pointed here. The brand is stamped so signups get <name>.tornajobs.com.
  app.get('/tornajobs', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/tornajobs/');
    next();
  });
  app.use('/tornajobs', (req, res, next) => { req.jobupBrand = 'tornajobs'; return jobupApp(req, res, next); });

  // ColJobs.app — the same engine under a fourth brand (see brand.js). The
  // custom domain is served automatically by the host handler above (byHost
  // iterates the registry), so this path mount exists only so the full funnel is
  // testable on aiagent.ringlypro.com/coljobs BEFORE coljobs.app DNS is pointed
  // here. The brand is stamped so signups get <name>.coljobs.app.
  app.get('/coljobs', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/coljobs/');
    next();
  });
  app.use('/coljobs', (req, res, next) => { req.jobupBrand = 'coljobs'; return jobupApp(req, res, next); });

  console.log('JobUp mounted at /jobup and on jobup.dev');
  console.log('TornaJobs (JobUp engine, brand: tornajobs) mounted at /tornajobs; serves tornajobs.com once DNS points here');
  console.log('ColJobs (JobUp engine, brand: coljobs) mounted at /coljobs; serves coljobs.app once DNS points here');
  console.log('   - Landing: https://jobup.dev/  |  /jobup/');
  console.log('   - Health:  /jobup/health');
  console.log('   - Subscriber sites: <name>.jobup.dev');
} catch (e) {
  jobupError = e;
  console.error('JobUp failed to mount:', e.message);
}
app.get('/debug/jobup-error', (req, res) => {
  res.json({ mounted: Boolean(jobupApp), error: jobupError ? jobupError.message : null,
             stack: jobupError ? String(jobupError.stack).split('\n').slice(0, 8) : null });
});

// =====================================================
// JOBMD — two things share this name, and the split is deliberate.
//
//  /jobmd  and /jobMD      the LIVE product: the JobUp engine under the JobMD
//                          brand, identical to jobup.dev but for doctors,
//                          surgeons and medical staff. Same code as jobmd.io.
//  /jobmd-legacy           the ORIGINAL JobMD vertical: hospital dashboard,
//                          hospital intake, recruiter intake, eleven agents,
//                          matching engine. Kept whole because it is wanted
//                          later; simply not the public product today.
//
// The legacy vertical is DISABLED BY DEFAULT and its own routes refuse the
// hospital and recruiter surfaces (see verticals/jobmd/src/index.js). Deleting
// it would have thrown away a working matching engine and eleven agents to
// save a route table.
// =====================================================
let jobmdApp = null;
let jobmdError = null;
try {
  jobmdApp = require('../verticals/jobmd/src/index');

  // The live product on the shared CRM host. Same engine as jobup.dev, brand
  // stamped so one place decides which product a visitor is looking at.
  const JU_BRAND2 = require('../verticals/jobup/src/brand');
  if (jobupApp) {
    app.get(['/jobmd', '/jobMD'], (req, res, next) => {
      if (!req.originalUrl.endsWith('/')) return res.redirect(req.path + '/');
      next();
    });
    app.use(['/jobmd', '/jobMD'], (req, res, next) => {
      req.jobupBrand = JU_BRAND2.byId('jobmd').id;
      return jobupApp(req, res, next);
    });
  }

  // The legacy vertical, retained and reachable for the owner.
  app.use('/jobmd-legacy', jobmdApp);

  console.log('JobMD (JobUp engine, brand jobmd) at /jobmd; legacy vertical at /jobmd-legacy');
  console.log('   - Landing: /jobmd/');
  console.log('   - Health:  /jobmd/health');
  console.log('   - Architect: GET /jobmd/api/v1/architect/plan');
} catch (e) {
  jobmdError = e;
  console.error('JobMD.io failed to mount:', e.message);
}
app.get('/debug/jobmd-error', (req, res) => {
  res.json({ mounted: Boolean(jobmdApp), error: jobmdError ? jobmdError.message : null,
             stack: jobmdError ? String(jobmdError.stack).split('\n').slice(0, 8) : null });
});

// SPEAKUP — Voice-to-Text + AI editing (internal team tool, served at /speakup/)
// =====================================================

let speakupApp = null;
let speakupError = null;
try {
  speakupApp = require('../verticals/speakup/src/index');
  app.get('/speakup', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/speakup/');
    next();
  });
  app.use('/speakup', speakupApp);
  console.log('SpeakUp Voice-to-Text mounted at /speakup');
  console.log('   - App UI: /speakup/');
  console.log('   - Health Check: /speakup/health');
  console.log('   - API: /speakup/api/v1/*');
} catch (error) {
  speakupError = error;
  console.log('⚠️ SpeakUp not available:', error.message);
}

app.get('/debug/speakup-error', (req, res) => {
  res.json({
    service: 'SpeakUp Voice-to-Text + AI editing',
    available: !speakupError,
    error: speakupError ? { message: speakupError.message, stack: speakupError.stack } : null
  });
});

// =====================================================
// BUYERSLINE — new-construction buyer platform, DIGIT2AI and agent partner (served at /buyersline/)
// Code lives in verticals/incentiva (working name); tables nca_, env INCENTIVA_*.
// Buying power + verified builder incentives compared in payment terms; agent
// console at /buyersline/admin. Not a brokerage, not a lender, nothing auto-sends.
// =====================================================

let buyerslineApp = null;
let buyerslineError = null;
try {
  buyerslineApp = require('../verticals/incentiva/src/index');
  app.get('/buyersline', (req, res, next) => {
    if (!req.originalUrl.split('?')[0].endsWith('/')) return res.redirect('/buyersline/' + (req.originalUrl.includes('?') ? '?' + req.originalUrl.split('?')[1] : ''));
    next();
  });
  // Old working-name links keep working.
  // buyersline.app is the canonical address (owner request 2026-09-15): browser GETs to the old path move there.
  // API calls, webhooks and POSTs are never redirected (a redirected POST loses its body), so Twilio and any
  // cached page keep working. INCENTIVA_CANONICAL_HOST=off keeps serving on this host.
  const blCanonical = () => { const h = String(process.env.INCENTIVA_CANONICAL_HOST || 'buyersline.app').trim(); return h === 'off' ? null : h; };
  app.use(['/buyersline', '/incentiva'], (req, res, next) => {
    const target = blCanonical();
    if (!target || !['GET', 'HEAD'].includes(req.method) || req.path.startsWith('/api/') || req.path === '/health') return next();
    return res.redirect(301, 'https://' + target + (req.url === '/' ? '/' : req.url));
  });
  app.use('/incentiva', (req, res) => res.redirect(301, '/buyersline' + (req.url === '/' ? '/' : req.url)));
  app.use('/buyersline', buyerslineApp);
  console.log('BuyersLine mounted at /buyersline (console /buyersline/admin, health /buyersline/health)');
} catch (error) {
  buyerslineError = error;
  console.log('⚠️ BuyersLine not available:', error.message);
}

app.get('/debug/buyersline-error', (req, res) => {
  res.json({
    service: 'BuyersLine — new-construction buyer platform',
    available: !buyerslineError,
    error: buyerslineError ? { message: buyerslineError.message } : null
  });
});

// =====================================================
// LEVELUP MEDIA MARKETING — MCP-driven creator back office (served at /levelupmediamarketing/)
// =====================================================
let levelupError = null;
try {
  const levelupApp = require('../verticals/levelup/src/index');
  app.use('/levelupmediamarketing', levelupApp);
  console.log('LevelUp Media Marketing mounted at /levelupmediamarketing (also levelupmediamarketing.com)');
} catch (error) {
  levelupError = error;
  console.log('⚠️ LevelUp Media Marketing not available:', error.message);
}
app.get('/debug/levelup-error', (req, res) => {
  res.json({ service: 'LevelUp Media Marketing', available: !levelupError, error: levelupError ? { message: levelupError.message } : null });
});


// =====================================================
// RINGLYPRO SUPPLY — AI outbound sales for hardware / building-material suppliers (served at /supply/)
// Communications run through a provider layer on GoHighLevel; no Twilio dependency.
// =====================================================
let supplyError = null;
try {
  const supplyApp = require('../verticals/supply/src/index');
  app.use('/supply', supplyApp);
  console.log('RinglyPro Supply mounted at /supply');
} catch (error) {
  supplyError = error;
  console.log('⚠️ RinglyPro Supply not available:', error.message);
}
app.get('/debug/supply-error', (req, res) => {
  res.json({ service: 'RinglyPro Supply', available: !supplyError, error: supplyError ? { message: supplyError.message } : null });
});

// =====================================================
// DELCA — del Calor al Sabor (Maracaibo): menu landing, Dalia (chat + voice
// ordering), products table, orders admin. Served at /delca.
// =====================================================
let delcaError = null;
try {
  app.use(['/delca', '/Delca', '/DELCA'], require('../verticals/delca/src/index'));
  console.log('[delca] mounted at /delca');
} catch (error) {
  delcaError = error;
  console.log('⚠️ Delca not available:', error.message);
}
app.get('/debug/delca-error', (req, res) => {
  res.json({ service: 'Delca', available: !delcaError, error: delcaError ? { message: delcaError.message } : null });
});

// =====================================================
// VALLE MILAGRO — Portal de Miembros, Módulo de Backend y dos agentes (Valle y Scout),
// servido en /vallemilagro (también /ValleMilagro; el router redirige a minúsculas
// porque la ruta de la cookie de sesión distingue mayúsculas).
// La página /valle_milagro de más arriba es otra cosa (informe regional).
// =====================================================
let valleMilagroError = null;
try {
  const valleMilagroApp = require('../verticals/vallemilagro/src/index');
  app.use(['/vallemilagro', '/ValleMilagro'], valleMilagroApp);

  // MaraPet (ISTC x Digit2AI) — canine health monitoring. Also served at its
  // own root on marapet.app by the host handler near the top of this file.
  try {
    const marapetApp = require('../verticals/marapet/src/index');
    app.use('/marapet', marapetApp);
    console.log('[marapet] mounted at /marapet');
  } catch (e) {
    console.error('[marapet] failed to mount:', e.message);
  }
  console.log('Valle Milagro mounted at /vallemilagro');
} catch (error) {
  valleMilagroError = error;
  console.log('⚠️ Valle Milagro not available:', error.message);
}
app.get('/debug/vallemilagro-error', (req, res) => {
  res.json({ service: 'Valle Milagro', available: !valleMilagroError, error: valleMilagroError ? { message: valleMilagroError.message } : null });
});

// =====================================================
// FEDEQUINAS — Sistema de Evaluación de Jueces at /fedequina/
// Juzgamiento de exposiciones equinas y desviación de cada juez. Owner signs in with the CRM password.
// =====================================================
let fedequinaError = null;
try {
  const fedequinaApp = require("../verticals/fedequina/src/index");
  app.get("/fedequina", (req, res, next) => {
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(301, "/fedequina/");
    next();
  });
  app.use("/fedequina", fedequinaApp);
  console.log("Fedequinas mounted at /fedequina");
} catch (error) {
  fedequinaError = error;
  console.log("⚠️ Fedequinas not available:", error.message);
}
app.get("/debug/fedequina-error", (req, res) => {
  res.json({ service: "Fedequinas", available: !fedequinaError, error: fedequinaError ? { message: fedequinaError.message } : null });
});

// =====================================================
// CLIENT WORKSPACE — private shared space per client (first: Grupo HITTES) at /workspace/
// Projects, tasks, documents and invoices. Owner signs in with the CRM password.
// =====================================================
try {
  const clientspaceApp = require("../verticals/clientspace/src/index");
  app.get("/workspace", (req, res, next) => {
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(301, "/workspace/");
    next();
  });
  app.use("/workspace", clientspaceApp);
  console.log("Client Workspace mounted at /workspace");
} catch (error) {
  console.log("⚠️ Client Workspace not available:", error.message);
}

// =====================================================
// NEOHAUL — plataforma de operación para Grupo NeoHaul (acarreo para HTR) at /neohaul/
// Pedidos, viajes, estimaciones, facturas, gastos/diésel, nómina, taller y tablero.
// =====================================================
try {
  const neohaulApp = require("../verticals/neohaul/src/index");
  app.get("/neohaul", (req, res, next) => {
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(301, "/neohaul/");
    next();
  });
  app.use("/neohaul", neohaulApp);
  console.log("NeoHaul mounted at /neohaul");
} catch (error) {
  console.log("⚠️ NeoHaul not available:", error.message);
}

// =====================================================
// FORZZA — control de capital (efectivo, por cobrar, por pagar, gastos fijos) at /forzza/app/
// La presentación sigue en /forzza/ (archivos estáticos de public/forzza).
// =====================================================
try {
  const forzzaApp = require("../verticals/forzza/src/index");
  app.get("/forzza/app", (req, res, next) => {
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(301, "/forzza/app/");
    next();
  });
  app.use("/forzza/app", forzzaApp);
  console.log("Forzza mounted at /forzza/app");
} catch (error) {
  console.log("⚠️ Forzza not available:", error.message);
}

// =====================================================
// AI RADAR — capture AI discoveries from the phone share sheet (served at /airadar/)
// =====================================================

let airadarApp = null;
let airadarError = null;
try {
  airadarApp = require('../verticals/airadar/src/index');
  app.get('/airadar', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/airadar/');
    next();
  });
  app.use('/airadar', airadarApp);
  console.log('AI Radar mounted at /airadar');
  console.log('   - App UI: /airadar/');
  console.log('   - Share target: /airadar/share');
  console.log('   - Health Check: /airadar/health');
  console.log('   - API: /airadar/api/v1/*');
} catch (error) {
  airadarError = error;
  console.log('⚠️ AI Radar not available:', error.message);
}

app.get('/debug/airadar-error', (req, res) => {
  res.json({
    service: 'AI Radar — AI discovery capture',
    available: !airadarError,
    error: airadarError ? { message: airadarError.message, stack: airadarError.stack } : null
  });
});

// =====================================================
// MANUEL'S STYLE STUDIO — private AI wardrobe + outfit matcher (/style-studio/)
// Owner-only (CRM password), 100-outfit matrix, rules stylist, illustration
// preview, optional FASHN try-on behind explicit consent, PNG/PDF exports.
// =====================================================
let styleStudioError = null;
try {
  const styleStudioApp = require('../verticals/stylestudio/src/index');
  app.get('/style-studio', (req, res, next) => {
    if (!req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(301, '/style-studio/');
    next();
  });
  app.get(['/wardrobe', '/wardrobe/'], (req, res) => res.redirect(301, '/style-studio/'));
  app.use('/style-studio', styleStudioApp);
  console.log('Style Studio mounted at /style-studio');
} catch (error) {
  styleStudioError = error;
  console.log('⚠️ Style Studio not available:', error.message);
}
app.get('/debug/stylestudio-error', (req, res) => {
  res.json({ service: 'Style Studio', available: !styleStudioError, error: styleStudioError ? { message: styleStudioError.message } : null });
});

// =====================================================
// CITI OPPORTUNITY TRACKER — private job hunter for Citi requisitions (/citi-tracker/)
// Watches Citi's Workday feed daily, scores each requisition against the owner's
// own résumé, tailors a résumé + PDF per requisition, and tracks the board from
// New through Applied, Interview, Offer and Closed.
// =====================================================

let citijobsApp = null;
let citijobsError = null;
try {
  citijobsApp = require('../verticals/citijobs/src/index');
  app.get('/citi-tracker', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/citi-tracker/');
    next();
  });
  app.use('/citi-tracker', citijobsApp);
  console.log('Citi Opportunity Tracker mounted at /citi-tracker');
  console.log('   - App UI: /citi-tracker/');
  console.log('   - Health Check: /citi-tracker/health');
  console.log('   - API: /citi-tracker/api/v1/*');
} catch (error) {
  citijobsError = error;
  console.log('⚠️ Citi Opportunity Tracker not available:', error.message);
}

app.get('/debug/citijobs-error', (req, res) => {
  res.json({
    service: 'Citi Opportunity Tracker',
    available: !citijobsError,
    error: citijobsError ? { message: citijobsError.message, stack: citijobsError.stack } : null
  });
});

// =====================================================
// AI FACTORY RUNTIME — the 102-agent bench as callable, audited, evaluated
// tools (served at /factory/). Registry: verticals/factory/registry/workforce.js
// =====================================================

let factoryRuntimeError = null;
try {
  const factoryRuntime = require('../verticals/factory/src/index');
  app.get('/factory', (req, res, next) => {
    if (!req.originalUrl.split('?')[0].endsWith('/')) return res.redirect('/factory/');
    next();
  });
  app.use('/factory', factoryRuntime);
  console.log('AI Factory Runtime mounted at /factory (health: /factory/health, MCP: /factory/mcp)');
} catch (error) {
  factoryRuntimeError = error;
  console.log('AI Factory Runtime not available:', error.message);
}

app.get('/debug/factory-error', (req, res) => {
  res.json({ loaded: !factoryRuntimeError, error: factoryRuntimeError ? factoryRuntimeError.message : null });
});

// =====================================================
// AI READINESS DEPARTMENT — five agents behind one Brain (served at /ai-readiness/)
// Takes a CEO from fear to confidence: interview, three lane assessments
// (cost / risk / data), a Red-Yellow-Green scorecard and a three-phase roadmap
// a human sponsor presents end to end.
// =====================================================

let aiReadinessApp = null;
let aiReadinessError = null;
try {
  aiReadinessApp = require('../verticals/ai-readiness/src/index');
  app.get('/ai-readiness', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/ai-readiness/');
    next();
  });
  app.use('/ai-readiness', aiReadinessApp);
  console.log('AI Readiness Department mounted at /ai-readiness');
  console.log('   - Sponsor console: /ai-readiness/');
  console.log('   - CEO roadmap link: /ai-readiness/roadmap/:token');
  console.log('   - Health Check: /ai-readiness/health');
  console.log('   - Brain: /ai-readiness/api/v1/tools/list + /tools/call');
} catch (error) {
  aiReadinessError = error;
  console.log('⚠️ AI Readiness Department not available:', error.message);
}

app.get('/debug/ai-readiness-error', (req, res) => {
  res.json({
    service: 'AI Readiness Department',
    available: !aiReadinessError,
    error: aiReadinessError ? { message: aiReadinessError.message, stack: aiReadinessError.stack } : null
  });
});

// =====================================================
// AI DISCOVERY — orbup.app/discovery. Scribe-style process capture feeding the
// AI Readiness engines: observe how the work is actually done, derive the
// processes, and produce a costed roadmap with a diagram. Self-serve, free.
// The API key works both ways: `ingest` pushes captures in, `read` lets the
// company's own AI query the roadmap over MCP at /discovery/mcp.
// =====================================================

let discoveryApp = null;
let discoveryError = null;
try {
  discoveryApp = require('../verticals/discovery/src/index');
  app.get('/discovery', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/discovery/');
    next();
  });
  app.use('/discovery', discoveryApp);
  console.log('AI Discovery mounted at /discovery');
  console.log('   - Landing: /discovery/  (orbup.app/discovery)');
  console.log('   - Connect + keys: /discovery/connect');
  console.log('   - MCP endpoint: /discovery/mcp');
  console.log('   - Ingest: POST /discovery/api/v1/ingest/capture');
  console.log('   - Health Check: /discovery/health');
} catch (error) {
  discoveryError = error;
  console.log('AI Discovery not available:', error.message);
}

app.get('/debug/discovery-error', (req, res) => {
  res.json({
    service: 'AI Discovery',
    available: !discoveryError,
    error: discoveryError ? { message: discoveryError.message, stack: discoveryError.stack } : null
  });
});

// =====================================================
// DIGIT2AI GROWTH — internal owner-only AI CMO for our OWN portfolio (served at /growth/)
// =====================================================

let growthApp = null;
let growthError = null;
try {
  growthApp = require('../verticals/growth/src/index');
  app.get('/growth', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/growth/');
    next();
  });
  app.use('/growth', growthApp);
  console.log('Digit2AI Growth (AI CMO) mounted at /growth');
  console.log('   - Cockpit: /growth/');
  console.log('   - Health Check: /growth/health');
  console.log('   - API: /growth/api/v1/*');
} catch (error) {
  growthError = error;
  console.log('⚠️ Digit2AI Growth not available:', error.message);
}

app.get('/debug/growth-error', (req, res) => {
  res.json({
    service: 'Digit2AI Growth — internal AI CMO',
    available: !growthError,
    error: growthError ? { message: growthError.message, stack: growthError.stack } : null
  });
});

// Public, crawlable blog for Growth-published posts. Host-aware: orbup.app/blog
// shows OrbUp posts; on the main domain use /blog?brand=<slug>. This is the SEO
// destination — approved SEO/Contenido drafts land here as live pages.
try {
  app.use('/blog', require('../verticals/growth/src/blog'));
  console.log('Growth public blog mounted at /blog (host-aware)');
} catch (error) {
  console.log('⚠️ Growth blog not available:', error.message);
}

// =====================================================
// CASEGUARD — Administrative Review & Regulatory Escalation Case Manager (served at /caseguard/)
// =====================================================

let caseguardApp = null;
let caseguardError = null;
try {
  caseguardApp = require('../verticals/caseguard/src/index');
  app.get('/caseguard', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/caseguard/');
    next();
  });
  app.use('/caseguard', caseguardApp);
  console.log('CaseGuard Case Manager mounted at /caseguard');
  console.log('   - App UI: /caseguard/');
  console.log('   - Health Check: /caseguard/health');
  console.log('   - API: /caseguard/api/v1/*');
} catch (error) {
  caseguardError = error;
  console.log('⚠️ CaseGuard not available:', error.message);
}

app.get('/debug/caseguard-error', (req, res) => {
  res.json({
    service: 'CaseGuard Administrative Review Case Manager',
    available: !caseguardError,
    error: caseguardError ? { message: caseguardError.message, stack: caseguardError.stack } : null
  });
});

// =====================================================
// EXECUTIVE ENGLISH COACHING — Digit2AI multi-tenant coaching (served at /coaching-english/)
// =====================================================

let execCoachingApp = null;
let execCoachingError = null;
try {
  execCoachingApp = require('../verticals/exec-coaching/src/index');
  app.get('/coaching-english', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/coaching-english/');
    next();
  });
  app.use('/coaching-english', execCoachingApp);
  console.log('Executive English Coaching mounted at /coaching-english');
  console.log('   - Dashboard UI: /coaching-english/');
  console.log('   - Health Check: /coaching-english/health');
  console.log('   - API: /coaching-english/api/v1/*');
} catch (error) {
  execCoachingError = error;
  console.log('⚠️ Executive English Coaching not available:', error.message);
}

app.get('/debug/exec-coaching-error', (req, res) => {
  res.json({
    service: 'Executive English Coaching',
    available: !execCoachingError,
    error: execCoachingError ? { message: execCoachingError.message, stack: execCoachingError.stack } : null
  });
});

// Public promo landing (bilingual EN/ES) for Executive English Coaching.
app.get(['/executive-english', '/executive-english/', '/coaching-english-landing'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'verticals', 'exec-coaching', 'public', 'landing.html'));
});

// Speakly — premium bilingual marketing landing (domain speakly.vip) for the
// exec-coaching vertical. speakly.vip is the canonical home: when the page is
// requested on ANY other host (e.g. aiagent.ringlypro.com/speakly), 301-redirect
// to the equivalent speakly.vip URL. On speakly.vip itself the custom-domain
// handler above has already rewritten '/', '/terms', '/privacy' -> '/speakly*',
// and the host is still 'speakly.vip', so we serve the file (no redirect loop).
const speaklyDir = path.join(__dirname, '..', 'verticals', 'exec-coaching', 'public');
function speaklyRoute(file, canonicalPath) {
  return (req, res) => {
    const host = (req.get('host') || '').toLowerCase();
    if (host !== 'speakly.vip' && host !== 'www.speakly.vip') {
      return res.redirect(301, 'https://speakly.vip' + canonicalPath);
    }
    res.sendFile(path.join(speaklyDir, file));
  };
}
app.get(['/speakly', '/speakly/'], speaklyRoute('speakly.html', '/'));
app.get(['/speakly/terms', '/speakly/terms/'], speaklyRoute('speakly-terms.html', '/terms'));
app.get(['/speakly/privacy', '/speakly/privacy/'], speaklyRoute('speakly-privacy.html', '/privacy'));

// Public promo landing page for Visionarium Coaching.
// Vision2Ai — corporate landing for the Digit2ai × Visionarium merger.
// AI Factory · Business Ecosystem · Limitless Future. Static, self-contained.
app.get(['/vision2ai', '/vision2ai/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'vision2ai', 'index.html'));
});
// Vision2Ai — booking-requests admin (key-gated in the page + API).
app.get(['/vision2ai/admin', '/vision2ai/admin/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'vision2ai', 'admin.html'));
});

// Reachable at /coachtrack (clean path to map visionarium.app/coachtrack onto)
// and /visionarium/coachtrack. All CTAs are absolute to the app backend so the
// page works verbatim under any host (visionarium.app proxy/redirect, etc.).
app.get(['/coachtrack', '/coachtrack/', '/visionarium/coachtrack', '/visionarium/coachtrack/'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'verticals', 'coachtrack', 'public', 'landing.html'));
});

// GHL-ready embed block. `.txt` (or ?raw=1) serves the source as plain text
// to copy into a GoHighLevel Custom-Code element; otherwise renders a preview.
app.get(['/visionarium/coachtrack-ghl', '/visionarium/coachtrack-ghl.txt'], (req, res) => {
  const fs = require('fs');
  const file = path.join(__dirname, '..', 'verticals', 'coachtrack', 'public', 'landing-ghl.html');
  const raw = req.path.endsWith('.txt') || req.query.raw === '1';
  try {
    const html = fs.readFileSync(file, 'utf8');
    if (raw) { res.type('text/plain; charset=utf-8').send(html); }
    else { res.type('text/html; charset=utf-8').send(html); } // renders (self-contained block)
  } catch (e) {
    res.status(500).send('Not available');
  }
});

// =====================================================
// AGROMERCADO DIGITAL — national agro marketplace (served at /agromercado/)
// Developed by ISTC; AI layer by Digit2AI. Self-contained vertical.
// =====================================================

let agromercadoApp = null;
let agromercadoError = null;
try {
  agromercadoApp = require('../verticals/agromercado/src/index');
  app.get('/agromercado', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/agromercado/');
    next();
  });
  app.use('/agromercado', agromercadoApp);
  console.log('AgroMercadoDigital mounted at /agromercado');
  console.log('   - Dashboard UI: /agromercado/');
  console.log('   - Health Check: /agromercado/health');
  console.log('   - API: /agromercado/api/v1/*');
} catch (error) {
  agromercadoError = error;
  console.log('⚠️ AgroMercado not available:', error.message);
}

app.get('/debug/agromercado-error', (req, res) => {
  res.json({
    service: 'AgroMercadoDigital',
    available: !agromercadoError,
    error: agromercadoError ? { message: agromercadoError.message, stack: agromercadoError.stack } : null
  });
});

// =====================================================
// DIGIT2AI CONTACTS & PROJECTS HUB
// =====================================================

let d2aiProjectsApp = null;
let d2aiProjectsError = null;
try {
  d2aiProjectsApp = require('../digit2ai-projects/src/index');
  app.use('/projects', d2aiProjectsApp);
  console.log('⚡ Digit2AI Contacts & Projects Hub mounted at /projects');
  console.log('   - Dashboard UI: /projects/');
  console.log('   - Health Check: /projects/health');
  console.log('   - API: /projects/api/v1/*');
  console.log('   - NLP: /projects/api/v1/nlp/command');
} catch (error) {
  d2aiProjectsError = error;
  console.log('⚠️ Digit2AI Projects Hub not available:', error.message);
}

app.get('/debug/d2ai-projects-error', (req, res) => {
  res.json({
    service: 'Digit2AI Contacts & Projects Hub',
    available: !d2aiProjectsError,
    error: d2aiProjectsError ? { message: d2aiProjectsError.message, stack: d2aiProjectsError.stack } : null
  });
});

// =====================================================
// CLIENT-BUILDS AUTO-MOUNT
// Each subdirectory of /client-builds/<short_name>/ that exports an
// Express sub-app from its index.js gets auto-mounted at /<short_name>.
// Every mount is wrapped in try/catch so a broken client build never
// crashes the main CRM. This is the runtime side of the architect
// pipeline — the autonomous build (or Manuel, in Push #1) drops files
// into /client-builds/<short_name>/ and Render redeploys, then this
// loop picks them up on next boot.
// =====================================================
const clientBuildsRoot = path.join(__dirname, '..', 'client-builds');
const clientBuildMounts = [];
if (fs.existsSync(clientBuildsRoot)) {
  for (const entry of fs.readdirSync(clientBuildsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const shortName = entry.name;
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(shortName)) {
      console.log(`⚠️ skipping client-builds/${shortName} — invalid short_name`);
      continue;
    }
    const indexPath = path.join(clientBuildsRoot, shortName, 'index.js');
    if (!fs.existsSync(indexPath)) continue;
    try {
      const subApp = require(indexPath);
      app.use('/' + shortName, subApp);
      clientBuildMounts.push(shortName);
      console.log(`📦 Client build mounted: /${shortName}`);
    } catch (mountErr) {
      console.log(`⚠️ client-builds/${shortName} failed to mount: ${mountErr.message}`);
    }
  }
}
app.get('/debug/client-builds', (req, res) => {
  res.json({ mounted: clientBuildMounts, root: clientBuildsRoot });
});

// Short, shareable alias for the Voice-to-Intake app -> the long client-build path.
// Preserves the query string so champion magic links (?c=) and ?lang=es still work.
['/digit2ai-intake', '/digit2ai_intake', '/Digit2ai_Intake', '/Digit2Ai_Intake'].forEach((alias) => {
  app.all(alias, (req, res) => {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(302, '/voice-to-intake-transcript-direct-pipeli/' + qs);
  });
});

// Short, shareable alias for the MaraMed multi-vital rPPG app. Mounts the SAME
// sub-app at /maramed so the short URL PERSISTS (not just a redirect) and every
// sub-path works under it: /maramed/, /maramed/dashboard, /maramed/embed,
// /maramed/api/v1/readings, static assets, etc. Trailing-slash redirect keeps
// the app's relative fetch()/link paths resolving correctly.
try {
  const maramedApp = require('../client-builds/solicitud-por-voz-okay-luis-carlos-tio-e');
  app.get('/maramed', (req, res, next) => {
    const pathOnly = req.originalUrl.split('?')[0];
    if (!pathOnly.endsWith('/')) {
      const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      return res.redirect(302, '/maramed/' + qs);
    }
    next();
  });
  app.use('/maramed', maramedApp);
  console.log('🩺 MaraMed alias mounted at /maramed -> solicitud-por-voz-okay-luis-carlos-tio-e');
} catch (maramedErr) {
  console.log('⚠️ MaraMed alias not mounted:', maramedErr.message);
}

// =====================================================
// CW CARRIERS USA - Freight Logistics CRM
// =====================================================

let cwCarriersApp = null;
let cwCarriersError = null;
try {
  cwCarriersApp = require('../verticals/cw_carriers/backend/index');
  app.get('/cw_carriers', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/cw_carriers/');
    next();
  });
  app.use('/cw_carriers', cwCarriersApp);
  console.log('🚚 CW Carriers USA mounted at /cw_carriers');
  console.log('   - Dashboard UI: /cw_carriers/');
  console.log('   - Health Check: /cw_carriers/health');
  console.log('   - API: /cw_carriers/api/*');
  console.log('   - NLP: /cw_carriers/api/nlp/command');
} catch (error) {
  cwCarriersError = error;
  console.log('⚠️ CW Carriers not available:', error.message);
}

app.get('/debug/cw-carriers-error', (req, res) => {
  res.json({
    service: 'CW Carriers USA',
    available: !cwCarriersError,
    error: cwCarriersError ? { message: cwCarriersError.message, stack: cwCarriersError.stack } : null,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// ==========================================
// RinglyPro Logistics Platform
// ==========================================
// Logistics Training Platform (LMS) — MUST mount before /logistics wildcard
try {
  const logisticsTrainingRoutes = require('./routes/logistics-training');
  app.use('/logistics/training', logisticsTrainingRoutes);
  console.log('📚 Logistics Training LMS mounted at /logistics/training');
} catch (error) {
  console.log('⚠️ Logistics Training LMS not available:', error.message);
}

let logisticsApp = null;
let logisticsError = null;
try {
  logisticsApp = require('../verticals/logistics/backend/index');
  app.get('/logistics', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/logistics/');
    next();
  });
  app.use('/logistics', logisticsApp);
  console.log('🏭 RinglyPro Logistics mounted at /logistics');
  console.log('   - Dashboard UI: /logistics/');
  console.log('   - Health Check: /logistics/health');
  console.log('   - API: /logistics/api/*');
  console.log('   - MCP Tools: /logistics/api/tools/call');
} catch (error) {
  logisticsError = error;
  console.log('⚠️ Logistics not available:', error.message);
}

app.get('/debug/logistics-error', (req, res) => {
  res.json({
    service: 'RinglyPro Logistics',
    available: !logisticsError,
    error: logisticsError ? { message: logisticsError.message, stack: logisticsError.stack } : null,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      hasDbUrl: !!process.env.DATABASE_URL
    }
  });
});

// ==========================================
// TORNA IDIOMA — Spanish Language Platform
// ==========================================
let tornaIdiomaApp = null;
let tornaIdiomaError = null;
try {
  tornaIdiomaApp = require('../verticals/torna_idioma/backend/index');
  app.use('/Torna_Idioma', tornaIdiomaApp);
  console.log('🇪🇸 Torna Idioma mounted at /Torna_Idioma');
  console.log('   - Landing: /Torna_Idioma/ (static)');
  console.log('   - Dashboard UI: /Torna_Idioma/login');
  console.log('   - Health Check: /Torna_Idioma/health');
  console.log('   - API: /Torna_Idioma/api/*');
} catch (error) {
  tornaIdiomaError = error;
  console.log('⚠️ Torna Idioma not available:', error.message);
}

app.get('/debug/torna-idioma-error', (req, res) => {
  res.json({
    service: 'Torna Idioma',
    available: !tornaIdiomaError,
    error: tornaIdiomaError ? { message: tornaIdiomaError.message, stack: tornaIdiomaError.stack } : null,
  });
});

// ==========================================
// PLANEA — Copiloto financiero personal (Colombia)
// Ionic React + Vite SPA (own Supabase backend). Static dist served at /planea.
// ==========================================
let planeaApp = null;
let planeaError = null;
try {
  planeaApp = require('../verticals/planea/server.cjs');
  app.use('/planea', planeaApp);
  console.log('🇨🇴 Planea mounted at /planea');
  console.log('   - App (SPA): /planea/ (redirects to /planea/login or /planea/home)');
  console.log('   - Diagnóstico/Score: /planea/score');
  console.log('   - Health Check: /planea/health');
} catch (error) {
  planeaError = error;
  console.log('⚠️ Planea not available:', error.message);
}

app.get('/debug/planea-error', (req, res) => {
  res.json({
    service: 'Planea',
    available: !planeaError,
    error: planeaError ? { message: planeaError.message, stack: planeaError.stack } : null,
  });
});

// ── ImagingMind TTS — Lina's demo narration on our own Edge neural engine ──
// Was a per-request call to api.elevenlabs.io with ELEVENLABS_API_KEY. Same
// contract (POST {text, lang} -> a cached MP3 URL), same narrator, $0, and it
// no longer 500s when no key is configured.
const crypto = require('crypto');
app.post('/api/imagingmind-tts', express.json(), async (req, res) => {
  try {
    const { text, lang } = req.body || {};
    if (!text) return res.status(400).json({ error: 'text required' });

    // Deterministic cache key based on text + lang
    const hash = crypto.createHash('md5').update(`${lang || 'en'}:${text}`).digest('hex');
    const audioDir = path.join(__dirname, '..', 'public', 'audio', 'imagingmind');
    if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });

    const cached = path.join(audioDir, `${hash}.mp3`);
    if (fs.existsSync(cached)) {
      return res.json({ success: true, url: `/audio/imagingmind/${hash}.mp3`, cached: true });
    }

    // Lina in Spanish, Ava in English -- both Edge neural.
    const voice = String(lang || 'en').toLowerCase().startsWith('es')
      ? 'es-MX-DaliaNeural'
      : 'en-US-AvaNeural';
    const buffer = await require('./services/edge-tts').synthesize(String(text).slice(0, 2000), {
      voice,
      rate: '-2%'
    });

    fs.writeFileSync(cached, buffer);
    console.log(`[ImagingMind TTS] Generated ${lang || 'en'} (${voice}): ${(buffer.length / 1024).toFixed(1)}KB -> ${hash}.mp3`);
    res.json({ success: true, url: `/audio/imagingmind/${hash}.mp3`, cached: false });
  } catch (err) {
    console.error('[ImagingMind TTS] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── ImagingMind — AI-Powered Imaging Diagnostics Platform ──
let imagingMindApp = null;
let imagingMindError = null;
try {
  imagingMindApp = require('../verticals/msk_intelligence/backend/index');
  app.use('/msk', imagingMindApp);
  console.log('🧠 ImagingMind mounted at /msk');
  console.log('   - Dashboard: /msk/');
  console.log('   - API: /msk/api/v1/*');
  console.log('   - Health: /msk/health');
  console.log('   - MCP Tools: /msk/api/v1/mcp/tools/list');
  console.log('   - Voice Intake: /msk/api/v1/voice/intake');
} catch (error) {
  imagingMindError = error;
  console.log('ImagingMind not available:', error.message);
}

app.get('/debug/imagingmind-error', (req, res) => {
  res.json({
    service: 'ImagingMind',
    available: !imagingMindError,
    error: imagingMindError ? { message: imagingMindError.message, stack: imagingMindError.stack } : null,
  });
});

// ── ImprintIQ — Promotional Products AI Ecosystem ──
let imprintIqApp = null;
let imprintIqError = null;
try {
  imprintIqApp = require('../verticals/imprint_iq/backend/index');
  app.get('/imprint_iq', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/imprint_iq/');
    next();
  });
  app.use('/imprint_iq', imprintIqApp);
  console.log('🖨️ ImprintIQ mounted at /imprint_iq');
  console.log('   - Dashboard: /imprint_iq/dashboard');
  console.log('   - Neural Intelligence: /imprint_iq/neural');
  console.log('   - Health: /imprint_iq/health');
  console.log('   - API: /imprint_iq/api/*');
} catch (error) {
  imprintIqError = error;
  console.log('⚠️ ImprintIQ not available:', error.message);
}

app.get('/debug/imprint-iq-error', (req, res) => {
  res.json({
    service: 'ImprintIQ',
    available: !imprintIqError,
    error: imprintIqError ? { message: imprintIqError.message, stack: imprintIqError.stack } : null,
  });
});

// ============================================================================
// FreightMind AI — E2E Freight Broker SaaS Platform
// ============================================================================
let freightBrokerApp = null;
let freightBrokerError = null;
try {
  freightBrokerApp = require('../verticals/freight_broker/backend/index');
  app.get('/freight_broker', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) return res.redirect('/freight_broker/');
    next();
  });
  app.use('/freight_broker', freightBrokerApp);
  console.log('⚡ FreightMind AI mounted at /freight_broker');
  console.log('   - Command Center: /freight_broker/');
  console.log('   - MCP Server: /freight_broker/mcp/*');
  console.log('   - Health: /freight_broker/health');
  console.log('   - API: /freight_broker/api/*');
} catch (error) {
  freightBrokerError = error;
  console.log('⚠️ FreightMind AI not available:', error.message);
}

app.get('/debug/freightmind-error', (req, res) => {
  res.json({
    service: 'FreightMind AI',
    available: !freightBrokerError,
    error: freightBrokerError ? { message: freightBrokerError.message, stack: freightBrokerError.stack } : null,
  });
});

// Conditional forwarding webhook (for business phone forwarding)
app.use('/webhook', conditionalForwardRoutes);

// Rachel Voice webhook routes (ElevenLabs integration - English) - DEPRECATED
// app.use('/voice/rachel', voiceWebhookRouter);
// console.log('🎤 Rachel Voice webhook routes mounted at /voice/rachel/*');

// Multi-tenant Rachel routes with client identification (English)
app.use('/', rachelRoutes);
console.log('🎯 Multi-tenant Rachel routes mounted - Client identification active');

// Ana Voice routes (Spanish) - mirrors Rachel exactly
app.use('/', anaRoutes);
console.log('🇪🇸 Ana Spanish voice routes mounted - Mirrors Rachel flow exactly');

// Lina Voice routes (ElevenLabs integration - Spanish) - legacy
app.use('/', linaRoutes);
console.log('🇪🇸 Lina Spanish voice routes mounted - Bilingual support active (legacy)');

// NEW Lina Voice routes (stateless, mirrors English flow)
app.use('/', linaNewRoutes);
console.log('🇪🇸 Lina NEW Spanish voice routes mounted - Stateless flow active');

// Lina V2 Voice routes - rebuilt from scratch based on Rachel
app.use('/', linaRoutesV2);
console.log('🇪🇸 Lina V2 Spanish voice routes mounted - Clean rebuild active');

// =====================================================
// PROTECTED ROUTES - Require Authentication
// =====================================================

// Dashboard route - client-side authentication
app.get('/', async (req, res) => {
  try {
    // Render dashboard - authentication and clientId extraction happens client-side via JavaScript
    res.render('dashboard', {
      title: `${CLIENT_NAME} CRM Dashboard`,
      currentDate: new Date().toLocaleDateString(),
      voiceEnabled: process.env.VOICE_ENABLED === 'true' || false,
      clientName: CLIENT_NAME,
      client: null // Client info loaded client-side via JWT
    });
  } catch (error) {
    console.error('Dashboard error:', error);
    res.status(500).send('Error loading dashboard');
  }
});

// Admin login page - no authentication required
app.get('/admin/login', (req, res) => {
  res.render('admin-login', {
    title: 'Admin Portal - Sign In'
  });
});

// Photo Studio Admin login page - separate from main admin
app.get('/photo-studio-admin-login', (req, res) => {
  res.render('photo-studio-admin-login', {
    title: 'Photo Studio Admin - Sign In'
  });
});

// Admin portal route - for info@digit2ai.com only
app.get('/admin', async (req, res) => {
  try {
    res.render('admin', {
      title: 'RinglyPro Admin Portal',
      currentDate: new Date().toLocaleDateString(),
      clientName: CLIENT_NAME
    });
  } catch (error) {
    console.error('Admin portal error:', error);
    res.status(500).send('Error loading admin portal');
  }
});

// Admin Client Manager utility
app.get('/admin/client-manager', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/admin-client-manager.html'));
});

// =====================================================
// PUBLIC ROUTES - No authentication required
// =====================================================

// A2P 10DLC Onboarding page - public with clientId query param
app.get('/a2p', async (req, res) => {
  try {
    res.render('a2p-onboarding', {
      title: 'A2P 10DLC Business Verification | RinglyPro'
    });
  } catch (error) {
    console.error('A2P onboarding page error:', error);
    res.status(500).send('Error loading A2P onboarding page');
  }
});

// GHL Signup page - for users without GoHighLevel account
app.get('/ghl-signup', async (req, res) => {
  try {
    const clientId = req.query.client_id;
    res.render('ghl-signup', {
      clientId: clientId || null
    });
  } catch (error) {
    console.error('Error loading GHL signup:', error);
    res.status(500).send('Error loading page');
  }
});

// User Guide - serve markdown file
app.get('/USER_GUIDE.md', (req, res) => {
  res.sendFile(path.join(__dirname, '../USER_GUIDE.md'));
});

// Login page route
app.get('/login', (req, res) => {
  res.render('login', {
    title: `${CLIENT_NAME} - Sign In`,
    clientName: CLIENT_NAME,
    clientId: CLIENT_ID
  });
});

// Signup page route is registered earlier (before express.static) so the
// RinglyPro signup.ejs wins over the chamber static wizard. See above.

// Register page route (alias for signup - used by all-in-one landing page)
app.get('/register', (req, res) => {
  res.redirect('/signup');
});

// Signup completing page (after Stripe checkout redirect)
app.get('/signup/completing', (req, res) => {
  res.render('signup-completing', {
    title: `${CLIENT_NAME} - Setting Up Your Account`
  });
});

// Web Call Center signup page
app.get('/signup/webcallcenter', (req, res) => {
  res.render('signup-wcc', {
    title: `${CLIENT_NAME} - Web Call Center - Sign Up`
  });
});

// Web Call Center completing page (after Stripe checkout redirect)
app.get('/signup/webcallcenter/completing', (req, res) => {
  res.render('signup-wcc-completing', {
    title: `${CLIENT_NAME} - Setting Up Your Web Call Center`
  });
});

// Change password page (OTP first login)
app.get('/change-password', (req, res) => {
  res.render('change-password', { title: 'RinglyPro - Set New Password' });
});

// Forgot password page route
app.get('/forgot-password', (req, res) => {
  res.render('forgot-password', {
    title: `${CLIENT_NAME} - Forgot Password`,
    clientName: CLIENT_NAME,
    clientId: CLIENT_ID
  });
});

// Reset password page route
app.get('/reset-password', (req, res) => {
  const token = req.query.token;
  res.render('reset-password', {
    title: `${CLIENT_NAME} - Reset Password`,
    clientName: CLIENT_NAME,
    clientId: CLIENT_ID,
    token: token || ''
  });
});

// Purchase tokens page route
app.get('/purchase-tokens', (req, res) => {
  res.render('purchase-tokens', {
    title: `${CLIENT_NAME} - Purchase Tokens`,
    clientName: CLIENT_NAME,
    clientId: CLIENT_ID
  });
});

// Purchase success page route
app.get('/purchase-success', (req, res) => {
  res.render('purchase-success', {
    title: `${CLIENT_NAME} - Purchase Successful`,
    clientName: CLIENT_NAME,
    clientId: CLIENT_ID,
    sessionId: req.query.session_id || ''
  });
});

// Pricing page route - token-based pricing tiers
app.get('/pricing', (req, res) => {
  res.sendFile(path.join(__dirname, '../views/pricing-table.html'));
});

// Call Center Enterprise landing page
app.get('/call-center-enterprise', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/call-center-enterprise.html'));
});

// Photo Studio success page route
// Photo Studio landing page route
app.get('/photo-studio', (req, res) => {
  res.render('pixlypro-studio', {
    title: 'PixlyPro Photo Studio - Instant Photo Enhancement'
  });
});

app.get('/photo-studio-success', (req, res) => {
  res.render('photo-studio-success', {
    title: 'Order Confirmed - RinglyPro Photo Studio',
    sessionId: req.query.session_id || ''
  });
});

// Photo Studio authentication page route
app.get('/photo-studio-auth', (req, res) => {
  res.render('photo-studio-auth', {
    title: 'Sign In - RinglyPro Photo Studio'
  });
});

// Photo Studio customer portal route
app.get('/photo-studio-portal', (req, res) => {
  res.render('photo-studio-portal', {
    title: 'My Photo Studio Orders - RinglyPro'
  });
});

// Photo Studio upload page (cart model)
app.get('/photo-studio-upload', (req, res) => {
  res.render('photo-studio-upload', {
    title: 'Upload Photos - PixlyPro Photo Studio'
  });
});

// Photo Studio admin dashboard route
app.get('/photo-studio-admin-dashboard', (req, res) => {
  res.render('photo-studio-admin-dashboard', {
    title: 'Admin Dashboard - Photo Studio - RinglyPro'
  });
});

// =====================================================
// PIXLYPRO ROUTES (AI-Assisted Photo Enhancement)
// =====================================================

// PixlyPro landing page
app.get('/pixlypro', (req, res) => {
  res.render('pixlypro-landing', {
    title: 'PixlyPro - AI-Assisted Photo Enhancement | RinglyPro'
  });
});

// PixlyPro AI Studio (main interface)
app.get('/pixlypro-studio', (req, res) => {
  res.render('pixlypro-studio', {
    title: 'PixlyPro AI Studio - Instant Photo Enhancement | RinglyPro'
  });
});

// PixlyPro authentication page (login/signup)
app.get('/pixlypro-auth', (req, res) => {
  res.render('pixlypro-auth', {
    title: 'Sign In - PixlyPro AI Enhancement | RinglyPro'
  });
});

// PixlyPro customer portal
app.get('/pixlypro-portal', (req, res) => {
  res.render('pixlypro-portal', {
    title: 'My PixlyPro Orders - RinglyPro'
  });
});

// PixlyPro upload page
app.get('/pixlypro-upload', (req, res) => {
  res.render('pixlypro-upload', {
    title: 'Upload Photos - PixlyPro - RinglyPro'
  });
});

// Vagaro Integration Settings
app.get('/settings/vagaro', (req, res) => {
  res.render('settings-vagaro', {
    title: 'Vagaro Integration - RinglyPro Settings',
    APP_URL: process.env.APP_URL || process.env.WEBHOOK_BASE_URL || 'https://aiagent.ringlypro.com'
  });
});

// Vagaro Setup Guide (self-service integration help)
app.get('/settings/vagaro/guide', (req, res) => {
  res.render('vagaro-setup-guide', {
    title: 'Vagaro Setup Guide - RinglyPro'
  });
});

// WhatsApp Integration Settings
app.get('/settings/whatsapp', (req, res) => {
  res.render('settings-whatsapp', {
    title: 'WhatsApp Integration - RinglyPro Settings',
    APP_URL: process.env.APP_URL || process.env.WEBHOOK_BASE_URL || 'https://aiagent.ringlypro.com'
  });
});

// GoHighLevel Integration Settings
app.get('/settings/ghl', (req, res) => {
  res.render('settings-ghl', {
    title: 'GoHighLevel Integration - RinglyPro Settings'
  });
});

// HubSpot Integration Settings
app.get('/settings/hubspot', (req, res) => {
  res.render('settings-hubspot', {
    title: 'HubSpot Integration - RinglyPro Settings'
  });
});

// SendGrid Email Marketing Settings
app.get('/settings/sendgrid', (req, res) => {
  res.render('settings-sendgrid', {
    title: 'SendGrid Email Marketing - RinglyPro Settings'
  });
});

// Zoho CRM Integration Settings
app.get('/settings/zoho', (req, res) => {
  res.render('settings-zoho', {
    title: 'Zoho CRM Integration - RinglyPro Settings'
  });
});

// RinglyPro Calendar Settings
app.get('/settings/calendar', (req, res) => {
  res.render('settings-calendar', {
    title: 'RinglyPro Calendar - RinglyPro Settings'
  });
});

// Business Settings (Client Requirements)
app.get('/settings/business', (req, res) => {
  res.render('settings-business', {
    title: 'Business Settings - RinglyPro'
  });
});

// Google Calendar Integration Settings
app.get('/settings/google-calendar', (req, res) => {
  res.render('settings-google-calendar', {
    title: 'Google Calendar Integration - RinglyPro Settings'
  });
});

// PixlyPro admin dashboard
app.get('/pixlypro-admin-dashboard', (req, res) => {
  res.render('pixlypro-admin-dashboard', {
    title: 'Admin Dashboard - PixlyPro - RinglyPro'
  });
});

// Online Storefront public page route
app.get('/storefront/:businessSlug', (req, res) => {
  res.render('storefront-public-v2', {
    title: 'Online Menu & Storefront',
    businessSlug: req.params.businessSlug
  });
});

// Storefront admin management route
app.get('/storefront-admin', (req, res) => {
  res.render('storefront-admin', {
    title: 'Storefront Manager - RinglyPro'
  });
});

// OrderGoPro SaaS Platform routes
app.get('/ordergopro', (req, res) => {
  res.render('ordergopro-landing', {
    title: 'OrderGoPro - Online Ordering Platform'
  });
});

app.get('/ordergopro/signup', (req, res) => {
  res.render('ordergopro-signup', {
    title: 'Sign Up - OrderGoPro'
  });
});

app.get('/ordergopro/login', (req, res) => {
  res.render('ordergopro-login', {
    title: 'Login - OrderGoPro'
  });
});

app.get('/ordergopro/dashboard', (req, res) => {
  res.render('ordergopro-dashboard', {
    title: 'Dashboard - OrderGoPro'
  });
});

// =====================================================
// PROJECT TRACKER ROUTES
// =====================================================

// Client Project Tracker page
app.get('/project-tracker', (req, res) => {
  res.render('project-tracker', {
    title: 'Project Tracker - RinglyPro'
  });
});

// Admin Project Tracker page
app.get('/admin/projects', (req, res) => {
  res.render('admin-projects', {
    title: 'Project Tracker - Admin Portal'
  });
});

// Confidential Pre-Seed Valuation & Investment Memorandum
app.get(['/pre-seed-valuation', '/pre-seed_valuation', '/valuation'], (req, res) => {
  res.sendFile(path.join(__dirname, '../public/pre-seed-valuation.html'));
});

// Investor deck (visual pre-seed opportunity — modeled on the neural-intelligence deck)
app.get(['/investor', '/investors', '/investor.html'], (req, res) => {
  res.sendFile(path.join(__dirname, '../public/investor.html'));
});

// Investor summary — the investor-facing "The Ask" / plan (linked from the deck)
app.get(['/investor-summary', '/investor-plan', '/the-ask'], (req, res) => {
  res.sendFile(path.join(__dirname, '../public/investor-summary.html'));
});

// Privacy Policy page route (required for App Store)
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/privacy.html'));
});

// Terms of Service page route
app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/terms.html'));
});

// Delete Account page route (required for Google Play)
app.get('/delete-account', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/delete-account.html'));
});

// Partnership roadmap page route
app.get('/partnership-roadmap', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/partnership-roadmap.html'));
});

// Partnership contract page route
app.get('/partnership', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/partnership.html'));
});

// Partnership contract form page route
app.get('/contract', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/contract.html'));
});

// Partnership success page route
app.get('/partnership-success', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/partnership-success.html'));
});

// Unsubscribe page route
app.get('/unsubscribe', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/unsubscribe.html'));
});

// Partnership agreement (full legal document)
app.get('/partnership-agreement', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/partnership-agreement.html'));
});

// Marketing guidelines and branding standards
app.get('/marketing-guidelines', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/marketing-guidelines.html'));
});

// DIGIT2AI investor page with Open Graph meta tags
// Served via iframe from digit2ai.com (GHL). Keep X-Frame-Options OFF for this route.
//
// Language routing:
//   - Default: English at /digit2ai
//   - Spanish-speaking countries (geo-detected client-side) auto-redirect to /digit2ai-es
//   - User override via ?lang=en|es persists in localStorage to suppress future redirects
const D2AI_GEO_REDIRECT_SCRIPT = (targetLang) => `<script>
(function(){
  try {
    var TARGET = ${JSON.stringify(targetLang)}; // 'en' or 'es' = the page being served
    var url = new URL(window.location.href);
    var override = url.searchParams.get('lang');
    var STORE_KEY = 'd2ai_lang';
    var safeGet = function(){ try { return localStorage.getItem(STORE_KEY); } catch(e){ return null; } };
    var safeSet = function(v){ try { localStorage.setItem(STORE_KEY, v); } catch(e){} };
    // Navigate the top window when embedded in an iframe (e.g. digit2ai.com via GHL).
    // Falls back to in-frame navigation if cross-origin access to top is blocked.
    var nav = function(path){
      var dest = 'https://aiagent.ringlypro.com' + path;
      try {
        if (window.top && window.top !== window.self) {
          window.top.location.replace(dest);
          return;
        }
      } catch(e) { /* cross-origin: fall through */ }
      window.location.replace(path);
    };
    // Explicit override wins and persists
    if (override === 'en' || override === 'es') {
      safeSet(override);
      if (override !== TARGET) {
        nav(override === 'es' ? '/digit2ai-es' : '/digit2ai');
      }
      return;
    }
    var stored = safeGet();
    if (stored === 'en' || stored === 'es') {
      if (stored !== TARGET) {
        nav(stored === 'es' ? '/digit2ai-es' : '/digit2ai');
      }
      return;
    }
    // First visit: geo-detect, but only redirect FROM English TO Spanish.
    // Spanish-speaking visitors landing on /digit2ai-es directly should stay there.
    if (TARGET === 'es') { safeSet('es'); return; }
    var SPANISH_COUNTRIES = ['ES','MX','AR','CO','PE','VE','CL','EC','GT','CU','BO','DO','HN','PY','SV','NI','CR','PR','UY','GQ'];
    var done = false;
    var html = document.documentElement;
    html.style.visibility = 'hidden';
    var finish = function(toEs){
      if (done) return; done = true;
      html.style.visibility = '';
      if (toEs) { safeSet('es'); nav('/digit2ai-es'); }
      else { safeSet('en'); }
    };
    // Safety: never block render for more than 1200ms
    setTimeout(function(){ finish(false); }, 1200);
    fetch('https://ipapi.co/json/', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        var c = d && d.country_code ? String(d.country_code).toUpperCase() : '';
        finish(SPANISH_COUNTRIES.indexOf(c) !== -1);
      })
      .catch(function(){ finish(false); });
  } catch(e) { /* fail open: stay on current page */ }
})();
</script>`;

// Neural Intelligence deck — clean, framable URL so digit2ai.com (GHL) can use it
// as a landing page (full-bleed iframe or redirect). Serves the standalone doc as-is.
app.get('/neural-intelligence', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;");
  res.sendFile(path.join(__dirname, '../public/neural-intelligence.html'));
});

app.get('/digit2ai', (req, res) => {
  const contentPath = path.join(__dirname, '../digit2ai.html');
  const content = fs.readFileSync(contentPath, 'utf8');
  const ogImage = 'https://storage.googleapis.com/msgsndr/3lSeAHXNU9t09Hhp9oai/media/6993610c54da04ac2f53e10e.png';
  // Allow framing from digit2ai.com
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${D2AI_GEO_REDIRECT_SCRIPT('en')}
<title>DIGIT2AI — Describe it. We build it.</title>
<meta name="description" content="Describe the AI tool your business needs in plain language. Digit2AI's AI workforce scopes it, builds it, and ships it live. 21 platforms across 22 verticals.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://digit2ai.com">
<meta property="og:title" content="DIGIT2AI — Describe it. We build it.">
<meta property="og:description" content="Describe your idea and get a real AI build plan in seconds. An AI-native software firm — voice agents, dashboards, automations, full platforms.">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="DIGIT2AI — Describe it. We build it.">
<meta name="twitter:description" content="Describe your idea and get a real AI build plan in seconds.">
<meta name="twitter:image" content="${ogImage}">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`;
  res.send(html);
});

// DIGIT2AI investor page (Spanish) with Open Graph meta tags
app.get('/digit2ai-es', (req, res) => {
  const contentPath = path.join(__dirname, '../digit2ai-es.html');
  const content = fs.readFileSync(contentPath, 'utf8');
  const ogImage = 'https://storage.googleapis.com/msgsndr/3lSeAHXNU9t09Hhp9oai/media/6993610c54da04ac2f53e10e.png';
  // Allow framing from digit2ai.com (same as /digit2ai)
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;");
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${D2AI_GEO_REDIRECT_SCRIPT('es')}
<title>DIGIT2AI — Descríbelo. Lo construimos.</title>
<meta name="description" content="DIGIT2AI construye y escala plataformas verticales con AI. 21 productos en vivo en 22 industrias. El sistema operativo del AI vertical.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://aiagent.ringlypro.com/digit2ai-es">
<meta property="og:title" content="DIGIT2AI — Plataformas AI-Nativas para Pequeñas Empresas">
<meta property="og:description" content="21 plataformas AI en vivo en 22 verticales industriales. Agentes de voz, SaaS vertical y automatización.">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="DIGIT2AI — Plataformas AI-Nativas para Pequeñas Empresas">
<meta name="twitter:description" content="21 plataformas AI en vivo en 22 verticales industriales.">
<meta name="twitter:image" content="${ogImage}">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`;
  res.send(html);
});

// ============================================================
// ORBUP — orbup.com brand (voice-orb-first clone of /digit2ai).
// The talking Neural orb is the center of attraction; no logo,
// enlarged orb, "it's time to OrbUp" messaging. Same AI-native
// firm, same live backend (triage/intake/voice) — new brand.
// Framable from orbup.com / digit2ai.com (GHL), like /digit2ai.
// ============================================================
const ORBUP_GEO_REDIRECT_SCRIPT = (targetLang) => `<script>
(function(){
  try {
    var TARGET = ${JSON.stringify(targetLang)};
    var url = new URL(window.location.href);
    var override = url.searchParams.get('lang');
    var STORE_KEY = 'orbup_lang';
    var safeGet = function(){ try { return localStorage.getItem(STORE_KEY); } catch(e){ return null; } };
    var safeSet = function(v){ try { localStorage.setItem(STORE_KEY, v); } catch(e){} };
    var nav = function(path){
      var dest = 'https://aiagent.ringlypro.com' + path;
      try { if (window.top && window.top !== window.self) { window.top.location.replace(dest); return; } } catch(e){}
      window.location.replace(path);
    };
    if (override === 'en' || override === 'es') {
      safeSet(override);
      if (override !== TARGET) nav(override === 'es' ? '/orbup-es' : '/orbup');
      return;
    }
    var stored = safeGet();
    if (stored === 'en' || stored === 'es') {
      if (stored !== TARGET) nav(stored === 'es' ? '/orbup-es' : '/orbup');
      return;
    }
    if (TARGET === 'es') { safeSet('es'); return; }
    var SPANISH_COUNTRIES = ['ES','MX','AR','CO','PE','VE','CL','EC','GT','CU','BO','DO','HN','PY','SV','NI','CR','PR','UY','GQ'];
    var done = false; var html = document.documentElement; html.style.visibility = 'hidden';
    var finish = function(toEs){ if (done) return; done = true; html.style.visibility='';
      if (toEs) { safeSet('es'); nav('/orbup-es'); } else { safeSet('en'); } };
    setTimeout(function(){ finish(false); }, 1200);
    fetch('https://ipapi.co/json/', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){ var c = d && d.country_code ? String(d.country_code).toUpperCase() : '';
        finish(SPANISH_COUNTRIES.indexOf(c) !== -1); })
      .catch(function(){ finish(false); });
  } catch(e) {}
})();
</script>`;

const orbupFrameCsp = "frame-ancestors 'self' https://orbup.app https://*.orbup.app https://orbup.com https://*.orbup.com https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;";

// PWA head (favicon + app icons + manifest + SW). SW registers ONLY on orbup.app
// so it never installs a service worker on aiagent.ringlypro.com (main CRM).
// Canonical + hreflang + Search Console verification for the OrbUp brand pages.
// WHY canonical: orbup.app/ and orbup.app/orbup serve byte-identical HTML, so
// without this Google sees duplicate content and splits or discards the signal.
// WHY hreflang: the Spanish landing is a second language of traffic, and the pair
// must be declared reciprocally or Google treats them as duplicates too.
function ORBUP_SEO_HEAD(lang) {
  const v = (process.env.GOOGLE_SITE_VERIFICATION || '').replace(/^google/i, '').replace(/\.html$/i, '').trim();
  return [
    `<link rel="canonical" href="https://orbup.app/${lang === 'es' ? 'es' : ''}">`,
    '<link rel="alternate" hreflang="en" href="https://orbup.app/">',
    '<link rel="alternate" hreflang="es" href="https://orbup.app/es">',
    '<link rel="alternate" hreflang="x-default" href="https://orbup.app/">',
    v ? `<meta name="google-site-verification" content="${v}">` : ''
  ].filter(Boolean).join('\n');
}

const ORBUP_PWA_HEAD = `<meta name="theme-color" content="#0a0a0e">
<link rel="icon" type="image/png" sizes="32x32" href="/orbup-assets/favicon-32.png">
<link rel="apple-touch-icon" href="/orbup-assets/apple-touch-icon.png">
<link rel="manifest" href="/orbup-assets/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="OrbUp">
<script>if('serviceWorker' in navigator && location.hostname.indexOf('orbup.app')!==-1){window.addEventListener('load',function(){navigator.serviceWorker.register('/orbup-sw.js',{scope:'/'}).catch(function(){});});}</script>`;

// Google Search Console verification. Driven by env so a property can be verified
// without a code change: set GOOGLE_SITE_VERIFICATION to the token Google gives
// you (the part between "google" and ".html", or the content= value of the meta
// tag) and BOTH accepted methods start working immediately — the HTML file and
// the meta tag, which is injected into the brand pages below.
app.get(/^\/google([0-9a-f]{16,32})\.html$/i, (req, res, next) => {
  const want = (process.env.GOOGLE_SITE_VERIFICATION || '').replace(/^google/i, '').replace(/\.html$/i, '').trim();
  if (!want || req.params[0].toLowerCase() !== want.toLowerCase()) return next();
  res.type('text/html').send('google-site-verification: google' + want + '.html');
});

// Synthex AI landing (client Gustavo): /SynthexAI in any capitalisation. The file
// lives in public/synthexai/ but Render's filesystem is case-sensitive, so the
// mixed-case address the client shares would otherwise 404.
app.get(/^\/synthexai\/?$/i, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, '../public/synthexai/index.html'));
});

app.get('/orbup', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup.html'), 'utf8');
  const ogImage = 'https://assets.cdn.filesafe.space/3lSeAHXNU9t09Hhp9oai/media/6a580cb0850486cc574d737d.png';
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${ORBUP_GEO_REDIRECT_SCRIPT('en')}
<title>OrbUp — Talk to it. We build it.</title>
${ORBUP_PWA_HEAD}
${ORBUP_SEO_HEAD('en')}
<meta name="description" content="It's time to OrbUp. Tap the orb and talk — let your website and AI ecosystem speak for themselves. An AI-native software firm: voice agents, dashboards, automations, full platforms.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://orbup.app">
<meta property="og:title" content="OrbUp — Talk to it. We build it.">
<meta property="og:description" content="Tap the orb and describe your idea. OrbUp's AI workforce scopes it, builds it, and ships it live.">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="OrbUp — Talk to it. We build it.">
<meta name="twitter:description" content="It's time to OrbUp. Let the website and ecosystem speak.">
<meta name="twitter:image" content="${ogImage}">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

// OrbUp Free-tier signup + onboarding wizard (workspace-private projects).
// Sign form -> pick style -> role -> company size -> workspace prompt.
app.get('/orbup/start', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-start.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Get started — OrbUp</title>
${ORBUP_PWA_HEAD}
<meta name="description" content="Create your free OrbUp workspace — workspace-private projects, 5 build credits a day, no credit card.">
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

// OrbUp signed-in workspace (workspace-private projects). Passwordless free
// tier — the client-side page reads the account email from localStorage.
app.get('/orbup/workspace', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-workspace.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Workspace — OrbUp</title>
${ORBUP_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

// OrbUp passwordless "return by email" login — get back into your workspace.
app.get('/orbup/login', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-login.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Log in — OrbUp</title>
${ORBUP_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/orbup/privacy', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-privacy.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Privacy Policy — OrbUp</title>
${ORBUP_PWA_HEAD}
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/orbup/terms', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-terms.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Terms of Service — OrbUp</title>
${ORBUP_PWA_HEAD}
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/orbup/forgot', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-forgot.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Reset your password — OrbUp</title>
${ORBUP_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/orbup/reset', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-reset.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Set a new password — OrbUp</title>
${ORBUP_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/orbup-es', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../orbup-es.html'), 'utf8');
  const ogImage = 'https://assets.cdn.filesafe.space/3lSeAHXNU9t09Hhp9oai/media/6a580cb0850486cc574d737d.png';
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', orbupFrameCsp);
  res.setHeader('Cache-Control', 'no-cache'); // revalidate so a deploy is picked up immediately (behind Cloudflare)
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${ORBUP_GEO_REDIRECT_SCRIPT('es')}
<title>OrbUp — Háblale. Lo construimos.</title>
${ORBUP_PWA_HEAD}
${ORBUP_SEO_HEAD('es')}
<meta name="description" content="Es hora de OrbUp. Toca el orbe y habla — deja que tu sitio web y tu ecosistema de IA hablen por sí mismos. Firma de software AI-native: agentes de voz, tableros, automatizaciones y plataformas completas.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://orbup.app">
<meta property="og:title" content="OrbUp — Háblale. Lo construimos.">
<meta property="og:description" content="Toca el orbe y describe tu idea. La fuerza de trabajo con IA de OrbUp la dimensiona, la construye y la lanza en vivo.">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="OrbUp — Háblale. Lo construimos.">
<meta name="twitter:image" content="${ogImage}">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
console.log('🔮 OrbUp brand pages mounted at /orbup and /orbup-es');

// ============================================================
// TORNA — torna.dev brand (Torna-rebranded clone of OrbUp).
// Same voice-orb-first funnel + same live backend (triage/intake/
// voice/booking/SMS) — new brand, served on torna.dev.
// ============================================================
const TORNA_GEO_REDIRECT_SCRIPT = (targetLang) => `<script>
(function(){
  try {
    var TARGET = ${JSON.stringify(targetLang)};
    var url = new URL(window.location.href);
    var override = url.searchParams.get('lang');
    var STORE_KEY = 'torna_lang';
    var safeGet = function(){ try { return localStorage.getItem(STORE_KEY); } catch(e){ return null; } };
    var safeSet = function(v){ try { localStorage.setItem(STORE_KEY, v); } catch(e){} };
    var nav = function(path){
      var dest = 'https://aiagent.ringlypro.com' + path;
      try { if (window.top && window.top !== window.self) { window.top.location.replace(dest); return; } } catch(e){}
      window.location.replace(path);
    };
    if (override === 'en' || override === 'es') {
      safeSet(override);
      if (override !== TARGET) nav(override === 'es' ? '/torna-es' : '/torna');
      return;
    }
    var stored = safeGet();
    if (stored === 'en' || stored === 'es') {
      if (stored !== TARGET) nav(stored === 'es' ? '/torna-es' : '/torna');
      return;
    }
    if (TARGET === 'es') { safeSet('es'); return; }
    var SPANISH_COUNTRIES = ['ES','MX','AR','CO','PE','VE','CL','EC','GT','CU','BO','DO','HN','PY','SV','NI','CR','PR','UY','GQ'];
    var done = false; var html = document.documentElement; html.style.visibility = 'hidden';
    var finish = function(toEs){ if (done) return; done = true; html.style.visibility='';
      if (toEs) { safeSet('es'); nav('/torna-es'); } else { safeSet('en'); } };
    setTimeout(function(){ finish(false); }, 1200);
    fetch('https://ipapi.co/json/', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){ var c = d && d.country_code ? String(d.country_code).toUpperCase() : '';
        finish(SPANISH_COUNTRIES.indexOf(c) !== -1); })
      .catch(function(){ finish(false); });
  } catch(e) {}
})();
</script>`;

const tornaFrameCsp = "frame-ancestors 'self' https://torna.dev https://*.torna.dev https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;";

const TORNA_PWA_HEAD = `<meta name="theme-color" content="#0a0a0e">
<link rel="icon" type="image/png" sizes="32x32" href="/torna-assets/favicon-32.png">
<link rel="apple-touch-icon" href="/torna-assets/apple-touch-icon.png">
<link rel="manifest" href="/torna-assets/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Torna">
<script>if('serviceWorker' in navigator && location.hostname.indexOf('torna.dev')!==-1){window.addEventListener('load',function(){navigator.serviceWorker.register('/torna-sw.js',{scope:'/'}).catch(function(){});});}</script>`;

const TORNA_OG = 'https://torna.dev/torna-assets/torna-logo.svg';

app.get('/torna', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${TORNA_GEO_REDIRECT_SCRIPT('en')}
<title>Torna — Talk to it. We build it.</title>
${TORNA_PWA_HEAD}
<meta name="description" content="It's time to Torna. Tap the orb and talk — let your website and AI ecosystem speak for themselves. An AI-native software firm: voice agents, dashboards, automations, full platforms.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://torna.dev">
<meta property="og:title" content="Torna — Talk to it. We build it.">
<meta property="og:description" content="Tap the orb and describe your idea. Torna's AI workforce scopes it, builds it, and ships it live.">
<meta property="og:image" content="${TORNA_OG}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Torna — Talk to it. We build it.">
<meta name="twitter:image" content="${TORNA_OG}">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/torna/start', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-start.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Get started — Torna</title>
${TORNA_PWA_HEAD}
<meta name="description" content="Create your free Torna workspace — workspace-private projects, 5 build credits a day, no credit card.">
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/torna/workspace', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-workspace.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Workspace — Torna</title>
${TORNA_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/torna/login', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-login.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Log in — Torna</title>
${TORNA_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/torna/privacy', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-privacy.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Privacy Policy — Torna</title>
${TORNA_PWA_HEAD}
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/torna/terms', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-terms.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Terms of Service — Torna</title>
${TORNA_PWA_HEAD}
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/torna/forgot', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-forgot.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Reset your password — Torna</title>
${TORNA_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/torna/reset', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-reset.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Set a new password — Torna</title>
${TORNA_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/torna-es', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../torna-es.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', tornaFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${TORNA_GEO_REDIRECT_SCRIPT('es')}
<title>Torna — Háblale. Lo construimos.</title>
${TORNA_PWA_HEAD}
<meta name="description" content="Es hora de Torna. Toca el orbe y habla — deja que tu sitio web y tu ecosistema de IA hablen por sí mismos. Firma de software AI-native: agentes de voz, tableros, automatizaciones y plataformas completas.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://torna.dev">
<meta property="og:title" content="Torna — Háblale. Lo construimos.">
<meta property="og:description" content="Toca el orbe y describe tu idea. La fuerza de trabajo con IA de Torna la dimensiona, la construye y la lanza en vivo.">
<meta property="og:image" content="${TORNA_OG}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Torna — Háblale. Lo construimos.">
<meta name="twitter:image" content="${TORNA_OG}">
<style>html,body{margin:0;padding:0;background:#0a0a0e;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
console.log('🌀 Torna brand pages mounted at /torna and /torna-es');

// ============================================================
// VISION2AI — vision2ai.app brand (Vision2Ai-rebranded clone of
// the OrbUp funnel, positioned on the AI Factory). Same voice-orb-
// first funnel + same live backend (triage/intake/voice/booking/
// SMS) — new brand, served at the root of vision2ai.app. The
// corporate merger landing lives on at /vision2ai and /company.
// ============================================================
const V2AI_GEO_REDIRECT_SCRIPT = (targetLang) => `<script>
(function(){
  try {
    var TARGET = ${JSON.stringify(targetLang)};
    var url = new URL(window.location.href);
    var override = url.searchParams.get('lang');
    var STORE_KEY = 'v2ai_lang';
    var safeGet = function(){ try { return localStorage.getItem(STORE_KEY); } catch(e){ return null; } };
    var safeSet = function(v){ try { localStorage.setItem(STORE_KEY, v); } catch(e){} };
    var nav = function(path){
      var dest = 'https://aiagent.ringlypro.com' + path;
      try { if (window.top && window.top !== window.self) { window.top.location.replace(dest); return; } } catch(e){}
      window.location.replace(path);
    };
    if (override === 'en' || override === 'es') {
      safeSet(override);
      if (override !== TARGET) nav(override === 'es' ? '/v2ai-es' : '/v2ai');
      return;
    }
    var stored = safeGet();
    if (stored === 'en' || stored === 'es') {
      if (stored !== TARGET) nav(stored === 'es' ? '/v2ai-es' : '/v2ai');
      return;
    }
    if (TARGET === 'es') { safeSet('es'); return; }
    var SPANISH_COUNTRIES = ['ES','MX','AR','CO','PE','VE','CL','EC','GT','CU','BO','DO','HN','PY','SV','NI','CR','PR','UY','GQ'];
    var done = false; var html = document.documentElement; html.style.visibility = 'hidden';
    var finish = function(toEs){ if (done) return; done = true; html.style.visibility='';
      if (toEs) { safeSet('es'); nav('/v2ai-es'); } else { safeSet('en'); } };
    setTimeout(function(){ finish(false); }, 1200);
    fetch('https://ipapi.co/json/', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){ var c = d && d.country_code ? String(d.country_code).toUpperCase() : '';
        finish(SPANISH_COUNTRIES.indexOf(c) !== -1); })
      .catch(function(){ finish(false); });
  } catch(e) {}
})();
</script>`;

const v2aiFrameCsp = "frame-ancestors 'self' https://vision2ai.app https://*.vision2ai.app https://digit2ai.com https://*.digit2ai.com https://*.gohighlevel.com https://*.msgsndr.com https://*.leadconnectorhq.com;";

const V2AI_PWA_HEAD = `<meta name="theme-color" content="#06081a">
<link rel="icon" type="image/png" sizes="32x32" href="/v2ai-assets/favicon-32.png">
<link rel="apple-touch-icon" href="/v2ai-assets/apple-touch-icon.png">
<link rel="manifest" href="/v2ai-assets/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Vision2Ai">
<script>if('serviceWorker' in navigator && location.hostname.indexOf('vision2ai.app')!==-1){window.addEventListener('load',function(){navigator.serviceWorker.register('/v2ai-sw.js',{scope:'/'}).catch(function(){});});}</script>`;

const V2AI_OG = 'https://vision2ai.app/v2ai-assets/vision2ai-logo.svg';

app.get('/v2ai', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${V2AI_GEO_REDIRECT_SCRIPT('en')}
<title>Vision2Ai — Your AI factory. On call.</title>
${V2AI_PWA_HEAD}
<meta name="description" content="Tap the orb and describe what your business needs. The Vision2Ai AI factory scopes it, an 83-role AI workforce builds it, and we ship it live — voice agents, dashboards, automations, full platforms.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://vision2ai.app">
<meta property="og:title" content="Vision2Ai — Your AI factory. On call.">
<meta property="og:description" content="Tap the orb and describe your idea. The factory scopes it, builds it, and ships it live.">
<meta property="og:image" content="${V2AI_OG}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Vision2Ai — Your AI factory. On call.">
<meta name="twitter:image" content="${V2AI_OG}">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/v2ai/start', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-start.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Get started — Vision2Ai</title>
${V2AI_PWA_HEAD}
<meta name="description" content="Create your free Vision2Ai workspace — workspace-private projects, 5 build credits a day, no credit card.">
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/v2ai/workspace', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-workspace.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Workspace — Vision2Ai</title>
${V2AI_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/v2ai/login', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-login.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Log in — Vision2Ai</title>
${V2AI_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/v2ai/privacy', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-privacy.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Privacy Policy — Vision2Ai</title>
${V2AI_PWA_HEAD}
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/v2ai/terms', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-terms.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Terms of Service — Vision2Ai</title>
${V2AI_PWA_HEAD}
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/v2ai/forgot', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-forgot.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Reset your password — Vision2Ai</title>
${V2AI_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
app.get('/v2ai/reset', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-reset.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Set a new password — Vision2Ai</title>
${V2AI_PWA_HEAD}
<meta name="robots" content="noindex">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});

app.get('/v2ai-es', (req, res) => {
  const content = fs.readFileSync(path.join(__dirname, '../v2ai-es.html'), 'utf8');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', v2aiFrameCsp);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${V2AI_GEO_REDIRECT_SCRIPT('es')}
<title>Vision2Ai — Tu fábrica de IA. A la orden.</title>
${V2AI_PWA_HEAD}
<meta name="description" content="Toca el orbe y describe lo que tu empresa necesita. La fábrica de IA de Vision2Ai lo dimensiona, una fuerza de trabajo de IA con 83 roles lo construye y lo lanzamos en vivo — agentes de voz, tableros, automatizaciones y plataformas completas.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://vision2ai.app">
<meta property="og:title" content="Vision2Ai — Tu fábrica de IA. A la orden.">
<meta property="og:description" content="Toca el orbe y describe tu idea. La fábrica la dimensiona, la construye y la lanza en vivo.">
<meta property="og:image" content="${V2AI_OG}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Vision2Ai — Tu fábrica de IA. A la orden.">
<meta name="twitter:image" content="${V2AI_OG}">
<style>html,body{margin:0;padding:0;background:#06081a;}</style>
</head>
<body>
${content}
</body>
</html>`);
});
console.log('🛰️ Vision2Ai brand pages mounted at /v2ai and /v2ai-es');

// Presto — 5-minute executive mini-demo (EN/ES toggle in-page)
app.get('/presto', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/presto.html'));
});

// Unsubscribe API endpoint
app.post('/api/unsubscribe', async (req, res) => {
  try {
    const { email, preferences, feedback } = req.body;

    if (!email || !preferences || preferences.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Email and preferences are required'
      });
    }

    // Log unsubscribe request
    console.log('Unsubscribe request:', {
      email,
      preferences,
      feedback: feedback || 'No feedback provided',
      timestamp: new Date().toISOString()
    });

    // TODO: Save unsubscribe preferences to database
    // TODO: Update user email preferences
    // TODO: Add to SendGrid suppression list if needed

    // For now, just log and return success
    console.log(`✅ User ${email} unsubscribed from: ${preferences.join(', ')}`);

    res.status(200).json({
      success: true,
      message: 'Unsubscribe preferences updated successfully'
    });

  } catch (error) {
    console.error('Error processing unsubscribe request:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to process unsubscribe request'
    });
  }
});

// Partnership agreement submission endpoint
app.post('/api/partnership/submit', async (req, res) => {
  try {
    console.log('Partnership submission received:', req.body);

    const {
      firstName,
      lastName,
      email,
      phone,
      company,
      address,
      city,
      state,
      zip,
      taxId,
      signature,
      timestamp
    } = req.body;

    // Validate required fields
    if (!firstName || !lastName || !email || !phone || !address || !city || !state || !zip || !taxId || !signature) {
      console.log('Validation failed - missing required fields');
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // TODO: Save partnership agreement to database
    // For now, log the submission
    console.log('Partnership Agreement Submitted:', {
      name: `${firstName} ${lastName}`,
      email,
      phone,
      company: company || 'N/A',
      address: `${address}, ${city}, ${state} ${zip}`,
      timestamp: timestamp || new Date().toISOString()
    });

    // Send confirmation email to partner
    try {
      await emailService.sendPartnershipConfirmationEmail({
        email,
        firstName,
        lastName,
        company
      });
      console.log('✅ Partnership confirmation email sent to partner');
    } catch (emailError) {
      console.error('⚠️ Failed to send partnership confirmation email:', emailError);
      // Don't fail the request if email fails
    }

    // Send notification email to admin
    try {
      await emailService.sendPartnershipAdminNotification({
        firstName,
        lastName,
        email,
        phone,
        company,
        address,
        city,
        state,
        zip,
        taxId,
        timestamp: timestamp || new Date().toISOString()
      });
      console.log('✅ Partnership admin notification sent');
    } catch (emailError) {
      console.error('⚠️ Failed to send admin notification email:', emailError);
      // Don't fail the request if email fails
    }

    // Return success
    console.log('Partnership agreement submitted successfully');
    res.status(200).json({
      success: true,
      message: 'Partnership agreement submitted successfully'
    });

  } catch (error) {
    console.error('Error submitting partnership agreement:', error);
    res.status(500).json({ error: 'Failed to submit partnership agreement' });
  }
});

// Redirect root to dashboard if authenticated, otherwise to login
app.get('/auth-check', (req, res) => {
  // This would check JWT token when we add middleware later
  res.redirect('/login');
});

// =====================================================
// HEALTH CHECK & STATUS ENDPOINTS
// =====================================================

// Health check endpoint
app.get('/deploy-check', (req, res) => {
  res.json({ deployed_at: '2026-03-09T23:40:00Z', commit: '38c6c35', build: 'v2' });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    client: CLIENT_NAME,
    clientId: CLIENT_ID,
    timestamp: new Date().toISOString(),
    services: {
      database: 'connected',
      twilio: process.env.TWILIO_ACCOUNT_SID ? 'configured' : 'not configured',
      voice: process.env.ELEVENLABS_API_KEY ? 'configured' : 'not configured',
      rachel_voice: process.env.ELEVENLABS_API_KEY ? 'active' : 'disabled',
      stripe: process.env.STRIPE_SECRET_KEY ? 'configured' : 'not configured',
      sendgrid: process.env.SENDGRID_API_KEY ? 'configured' : 'not configured',
      authentication: 'enabled',
      client_identification: 'enabled',
      call_forwarding: 'enabled',
      referral_system: referralRoutes ? 'enabled' : 'disabled',
      email_marketing: process.env.SENDGRID_API_KEY ? 'enabled' : 'disabled'
    },
    webhooks: {
      twilio_voice: `${process.env.WEBHOOK_BASE_URL || 'http://localhost:3000'}/webhook/twilio/voice`,
      rachel_voice: `${process.env.WEBHOOK_BASE_URL || 'http://localhost:3000'}/voice/rachel/`,
      conditional_forward: `${process.env.WEBHOOK_BASE_URL || 'http://localhost:3000'}/webhook/conditional-forward`,
      rachel_client_test: `${process.env.WEBHOOK_BASE_URL || 'http://localhost:3000'}/voice/rachel/test-client/+18886103810`,
      sendgrid_events: `${process.env.WEBHOOK_BASE_URL || 'http://localhost:3000'}/api/email/webhooks/sendgrid`
    },
    api_endpoints: {
      rachel_toggle: '/api/client/rachel-toggle',
      call_forwarding_setup: '/api/call-forwarding/setup/:carrier',
      forwarding_status: '/api/forwarding-status',
      email_send: '/api/email/send',
      email_stats: '/api/email/stats',
      email_events: '/api/email/events'
    }
  });
});

// API status endpoint
app.get('/api/status', async (req, res) => {
  try {
    // Test database connection
    await sequelize.authenticate();
    
    // Get quick stats
    const { Contact, Appointment, Message, Call, User } = require('./models');
    
    const stats = await Promise.all([
      Contact.count(),
      Appointment.count(),
      Message.count(),
      Call.count(),
      User.count()
    ]);

    res.json({
      status: 'operational',
      client: CLIENT_NAME,
      clientId: CLIENT_ID,
      timestamp: new Date().toISOString(),
      database: 'connected',
      stats: {
        contacts: stats[0],
        appointments: stats[1],
        messages: stats[2],
        calls: stats[3],
        users: stats[4]
      },
      features: {
        voice_ai: process.env.ELEVENLABS_API_KEY ? 'enabled' : 'disabled',
        rachel_voice: process.env.ELEVENLABS_API_KEY ? 'enabled' : 'disabled',
        sms: process.env.TWILIO_ACCOUNT_SID ? 'enabled' : 'disabled',
        calls: process.env.TWILIO_ACCOUNT_SID ? 'enabled' : 'disabled',
        credits: process.env.STRIPE_SECRET_KEY ? 'enabled' : 'disabled',
        authentication: 'enabled',
        client_identification: 'enabled',
        call_forwarding: 'enabled'
      }
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      client: CLIENT_NAME,
      clientId: CLIENT_ID,
      timestamp: new Date().toISOString(),
      error: error.message
    });
  }
});

// Get dashboard data endpoint
app.get('/api/dashboard', async (req, res) => {
  try {
    const { Contact, Appointment, Message, Call, User } = require('./models');
    const { Op } = require('sequelize');
    const jwt = require('jsonwebtoken');

    // Extract and verify JWT token
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const token = authHeader.substring(7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-super-secret-jwt-key');
    const clientId = decoded.clientId;

    if (!clientId) {
      return res.status(401).json({ success: false, error: 'No client associated with this account' });
    }

    console.log(`📊 Loading dashboard for client ${clientId}`);

    // Get today's date range
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    // Get counts and today's data - ALL FILTERED BY CLIENT ID
    const [
      totalContacts,
      todaysAppointments,
      todaysMessages,
      todaysCalls,
      recentContacts,
      recentAppointments,
      recentMessages,
      recentCalls
    ] = await Promise.all([
      // Counts
      Contact.count({ where: { clientId } }),
      Appointment.count({
        where: {
          clientId,
          appointmentDate: {
            [Op.between]: [todayStart, todayEnd]
          }
        }
      }),
      Message.count({
        where: {
          clientId,
          createdAt: {
            [Op.between]: [todayStart, todayEnd]
          }
        }
      }),
      Call.count({
        where: {
          clientId,
          createdAt: {
            [Op.between]: [todayStart, todayEnd]
          }
        }
      }),

      // Recent data
      Contact.findAll({
        where: { clientId },
        limit: 5,
        order: [['createdAt', 'DESC']],
        attributes: ['id', 'firstName', 'lastName', 'phone', 'email']
      }),
      Appointment.findAll({
        where: {
          clientId,
          appointmentDate: {
            [Op.between]: [todayStart, todayEnd]
          }
        },
        limit: 10,
        order: [['appointmentTime', 'ASC']],
        include: [{
          model: Contact,
          as: 'contact',
          required: false,
          attributes: ['firstName', 'lastName', 'phone']
        }]
      }),
      Message.findAll({
        where: {
          clientId,
          createdAt: {
            [Op.between]: [todayStart, todayEnd]
          }
        },
        limit: 10,
        order: [['createdAt', 'DESC']],
        include: [{
          model: Contact,
          as: 'contact',
          required: false,
          attributes: ['firstName', 'lastName', 'phone']
        }]
      }),
      Call.findAll({
        where: {
          clientId,
          createdAt: {
            [Op.between]: [todayStart, todayEnd]
          }
        },
        limit: 10,
        order: [['createdAt', 'DESC']],
        include: [{
          model: Contact,
          as: 'contact',
          required: false,
          attributes: ['firstName', 'lastName', 'phone']
        }]
      })
    ]);

    // Calculate call statistics
    const callStats = {
      total: todaysCalls,
      incoming: recentCalls.filter(call => call.direction === 'incoming').length,
      outgoing: recentCalls.filter(call => call.direction === 'outgoing').length,
      missed: recentCalls.filter(call => call.status === 'no-answer' || call.status === 'busy').length,
      answered: recentCalls.filter(call => call.status === 'completed').length,
      totalDuration: recentCalls.reduce((sum, call) => sum + (call.duration || 0), 0),
      averageDuration: recentCalls.length > 0 ? 
        Math.round(recentCalls.reduce((sum, call) => sum + (call.duration || 0), 0) / recentCalls.length) : 0
    };

    res.json({
      success: true,
      client: CLIENT_NAME,
      clientId: CLIENT_ID,
      stats: {
        contacts: totalContacts,
        appointments: todaysAppointments,
        messages: todaysMessages,
        calls: todaysCalls
      },
      data: {
        contacts: recentContacts,
        appointments: recentAppointments,
        messages: recentMessages,
        calls: recentCalls
      },
      callStats: callStats,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error fetching dashboard data:', error);
    res.status(500).json({
      success: false,
      client: CLIENT_NAME,
      clientId: CLIENT_ID,
      error: 'Failed to fetch dashboard data'
    });
  }
});

// =====================================================
// VISIONARIUM - Youth Leadership Fellowship Platform
// =====================================================

let visionariumApp = null;
let visionariumError = null;
try {
  visionariumApp = require('../visionarium/src/index');
  app.use('/visionarium', visionariumApp);
  console.log('[Visionarium] Platform mounted at /visionarium');
  console.log('   - Health Check: /visionarium/health');
  console.log('   - API: /visionarium/api/v1/*');
  console.log('   - Dashboard: /visionarium/');
} catch (error) {
  visionariumError = error;
  console.log('[Visionarium] Not available:', error.message);
}

app.get('/debug/visionarium-error', (req, res) => {
  res.json({
    service: 'Visionarium Foundation Platform',
    available: !visionariumError,
    error: visionariumError ? { message: visionariumError.message, stack: visionariumError.stack } : null,
    env: { NODE_ENV: process.env.NODE_ENV, hasDbUrl: !!process.env.DATABASE_URL }
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Server Error:', err.stack);
  // Show details for tunjoracing routes to help with debugging
  const fullPath = req.originalUrl || req.path;
  const showDetails = process.env.NODE_ENV === 'development' || fullPath.startsWith('/tunjoracing') || fullPath.startsWith('/kanchoai') || fullPath.startsWith('/cw_carriers') || fullPath.startsWith('/Torna_Idioma') || fullPath.startsWith('/visionarium');
  res.status(500).json({
    success: false,
    error: showDetails ? err.message : 'Something went wrong!',
    ...(showDetails && { stack: err.stack?.split('\n').slice(0, 3) })
  });
});

// 404 handler
app.use((req, res) => {
  console.log('404 handler hit for:', req.method, req.path);
  res.status(404).json({
    success: false,
    error: 'Endpoint not found'
  });
});

module.exports = app;