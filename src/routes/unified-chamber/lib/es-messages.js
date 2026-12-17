'use strict';

// =====================================================================
// Mensajes del servidor en español para las cámaras hispanas.
//
// Regla (dueño, 2026-12-17): en una cámara con primary_language 'es'
// (HISPANOTEC cv-105 y las demás hispanas) TODO lo que ve el socio está en
// español. El servidor es compartido con cámaras en inglés, así que los
// mensajes no se cambian en el origen: se traducen al salir (middleware en
// index.js). Si llega un mensaje que no está en esta lista y parece inglés,
// se sustituye por un mensaje genérico en español: nunca llega inglés a la
// pantalla. scripts/test-spanish-only.js falla si aparece un mensaje nuevo
// en inglés en las rutas sin su traducción aquí.
// =====================================================================

const GENERIC = 'No se pudo completar la acción. Inténtalo de nuevo o avisa a la administración de la cámara.';

const ST = {
  draft: 'borrador', published: 'publicado', recruiting: 'convocatoria abierta', fully_staffed: 'equipo completo',
  pending_signoff: 'pendiente de firma', signed_off: 'firmado', executing: 'en ejecución', completed: 'terminado',
  recruitment_failed: 'convocatoria sin equipo', pending: 'pendiente', accepted: 'aceptada', declined: 'rechazada',
  cancelled: 'cancelada', expired: 'caducada', open: 'abierta', closed: 'cerrada', awarded: 'adjudicada',
};
const st = s => ST[s] || s;

// [patron exacto o RegExp, traduccion (texto o funcion de las capturas)]
const PAIRS = [
  ['Public directory is not enabled for this chamber', 'El directorio público no está activado en esta cámara.'],
  ['email and password required', 'Escribe el correo y la contraseña.'],
  ['Invalid credentials', 'Correo o contraseña incorrectos.'],
  ['Membership payment incomplete. Please finish checkout to activate your account.', 'El pago de la cuota no se completó. Termina el pago para activar tu cuenta.'],
  ['Failed to process reset request', 'No se pudo procesar la solicitud de cambio de contraseña.'],
  ['Failed to reset password', 'No se pudo cambiar la contraseña.'],
  ['email, password, first_name, last_name required', 'Faltan datos: correo, contraseña, nombre y apellidos.'],
  ['Password must be at least 8 characters', 'La contraseña debe tener al menos 8 caracteres.'],
  ['Invalid country -- pick one from the dropdown list', 'País no válido: elígelo de la lista.'],
  ['Invalid country -- pick from the dropdown', 'País no válido: elígelo de la lista.'],
  ['Email already registered in this chamber', 'Ese correo ya está registrado en esta cámara.'],
  ['Payments are not configured for this chamber yet. Contact the association.', 'Los pagos todavía no están configurados en esta cámara. Contacta con la asociación.'],
  ['session_id required', 'Falta la sesión de pago.'],
  ['Stripe is not configured', 'Los pagos no están configurados.'],
  ['Checkout session not found', 'No se encontró la sesión de pago.'],
  [/^Payment not completed \(status: (.*)\)$/, 'El pago no se completó.'],
  ['Session does not belong to this chamber', 'La sesión de pago no pertenece a esta cámara.'],
  ['Session missing member_id metadata', 'La sesión de pago no identifica al socio.'],
  ['Member not found', 'Socio no encontrado.'],
  ['Cannot edit other members', 'No puedes editar a otros socios.'],
  ['No fields to update', 'No hay cambios que guardar.'],
  ['RFQ not found', 'Solicitud de cotización no encontrada.'],
  ['proposal_text is required', 'Escribe tu propuesta.'],
  [/^RFQ is (\w+) -- no longer accepting proposals$/, m => `La solicitud está ${st(m[1])}: ya no admite propuestas.`],
  ['You cannot respond to your own RFQ', 'No puedes responder a tu propia solicitud.'],
  ['You already submitted a proposal for this RFQ', 'Ya enviaste una propuesta para esta solicitud.'],
  ['Only the RFQ owner can accept proposals', 'Solo quien publicó la solicitud puede aceptar propuestas.'],
  ['RFQ is closed -- cannot accept new proposals', 'La solicitud está cerrada: no admite propuestas nuevas.'],
  ['Proposal not found', 'Propuesta no encontrada.'],
  ['Only the RFQ owner can close it', 'Solo quien publicó la solicitud puede cerrarla.'],
  ['title is required', 'Falta el título.'],
  ['title required', 'Falta el título.'],
  ['description is required', 'Falta la descripción.'],
  ['sector is required', 'Falta el sector.'],
  ['title, description and sector are required', 'Faltan el título, la descripción y el sector.'],
  [/^Invalid country: ?(.*)$/, 'País no válido.'],
  ['Invalid member id', 'Socio no válido.'],
  ['You can only verify your own trust score', 'Solo puedes verificar tu propio puntaje de confianza.'],
  ['Invalid membership type', 'Tipo de membresía no válido.'],
  ['Chamber not found', 'Cámara no encontrada.'],
  ['name cannot be empty', 'El nombre no puede quedar vacío.'],
  ['Invalid contact_email', 'Correo de contacto no válido.'],
  ['logo_url must start with http(s)://', 'El enlace del logo debe empezar por http:// o https://'],
  ['No editable fields supplied', 'No hay cambios que guardar.'],
  ['email, first_name, last_name are required', 'Faltan el correo, el nombre y los apellidos.'],
  ['Invalid email', 'Correo no válido.'],
  ['You cannot delete yourself', 'No puedes darte de baja a ti mismo desde aquí.'],
  ['Invalid access_level', 'Nivel de acceso no válido.'],
  ['Only superadmin can grant superadmin', 'Solo un superadministrador puede nombrar a otro.'],
  ['membership_type required', 'Falta el tipo de membresía.'],
  ['At least one filter or query_text required', 'Escribe qué buscas o elige al menos un filtro.'],
  ['Invalid id', 'Identificador no válido.'],
  ['Invalid other_id', 'Identificador no válido.'],
  ['Cannot message yourself', 'No puedes enviarte un mensaje a ti mismo.'],
  ['Member not found in this chamber', 'Ese socio no está en esta cámara.'],
  ['recipient_id required', 'Elige el destinatario.'],
  ['Message body required', 'Escribe el mensaje.'],
  ['Recipient not found in this chamber', 'El destinatario no está en esta cámara.'],
  ['Group name required', 'Escribe el nombre del grupo.'],
  [/^Invalid member ids: (.*)$/, 'Algunos socios elegidos no son válidos.'],
  ['Invalid group id', 'Grupo no válido.'],
  ['Group not found or you are not a member', 'El grupo no existe o no formas parte de él.'],
  ['You are not a member of this group', 'No formas parte de este grupo.'],
  ['No members to add', 'No hay socios que añadir.'],
  ['Groups are capped at 100 members', 'Un grupo admite como máximo 100 socios.'],
  ['None of the ids are active members of this chamber', 'Ninguno de los elegidos es socio activo de esta cámara.'],
  ['Not found', 'No encontrado.'],
  ['triage object (with verdict) is required', 'Falta el resultado del análisis.'],
  ['Project not found', 'Proyecto no encontrado.'],
  ['Draft is private to proposer', 'El borrador solo lo ve su promotor.'],
  ['Only the proposer can edit', 'Solo el promotor puede editar.'],
  ['Cannot advance', 'No se puede avanzar de fase.'],
  ['Already a project member', 'Ya formas parte del proyecto.'],
  ['Only the project owner can close recruitment', 'Solo el promotor puede cerrar la convocatoria.'],
  [/^Cannot close from status: (\w+)$/, m => `No se puede cerrar en estado ${st(m[1])}.`],
  ['Only the project owner can reopen recruitment', 'Solo el promotor puede reabrir la convocatoria.'],
  [/^Cannot reopen from status: (\w+)$/, m => `No se puede reabrir en estado ${st(m[1])}.`],
  ['Only the proposer can invite', 'Solo el promotor puede invitar.'],
  ['Plan must be published before inviting', 'Publica el plan antes de invitar.'],
  ['Plan has no team_roles_required', 'El plan no tiene perfiles de equipo.'],
  ['member_id required', 'Elige un socio.'],
  ['role_index required', 'Elige el perfil.'],
  ['Only the project owner can invite members', 'Solo el promotor puede invitar a socios.'],
  ['Plan must be published or recruiting to invite', 'Publica el plan antes de invitar.'],
  [/^role_index (\d+) out of range \(plan has (\d+) roles\)$/, 'Ese perfil no existe en el plan.'],
  ['Cannot invite yourself', 'No puedes invitarte a ti mismo.'],
  ['Member not found or not active in this chamber', 'El socio no existe o no está activo en esta cámara.'],
  [/^Member already has a (\w+) invitation for this role$/, m => `El socio ya tiene una invitación ${st(m[1])} para este perfil.`],
  ['Member is already on this project team', 'El socio ya está en el equipo del proyecto.'],
  ['action must be accept or decline', 'Elige aceptar o rechazar.'],
  ['Invitation not found', 'Invitación no encontrada.'],
  ['Not your invitation', 'Esta invitación no es tuya.'],
  [/^Invitation already (\w+)$/, m => `La invitación ya está ${st(m[1])}.`],
  [/^Cannot request join in status: (\w+)$/, m => `No se puede pedir entrar en estado ${st(m[1])}.`],
  ['Invalid role_index', 'Perfil no válido.'],
  [/^Already (\w+) for this role$/, m => `Ya tienes una solicitud ${st(m[1])} para este perfil.`],
  ['Not authorized', 'No tienes permiso.'],
  ['Only the project owner can cancel invitations', 'Solo el promotor puede cancelar invitaciones.'],
  [/^Cannot cancel a (\w+) invitation$/, m => `No se puede cancelar una invitación ${st(m[1])}.`],
  ['Only the project owner can book the final meeting', 'Solo el promotor puede programar la reunión final.'],
  [/^Cannot book in status: (\w+)$/, m => `No se puede programar en estado ${st(m[1])}.`],
  ['Invalid proposed_datetime', 'Fecha y hora no válidas.'],
  ['Meeting must be in the future', 'La reunión debe ser en el futuro.'],
  ['Must agree to plan', 'Marca que aceptas el plan.'],
  ['Type your full name to sign', 'Escribe tu nombre completo para firmar.'],
  [/^Cannot sign off in status: (\w+)$/, m => `No se puede firmar en estado ${st(m[1])}.`],
  ['Not a project participant', 'No formas parte del equipo de este proyecto.'],
  ['Already signed', 'Ya firmaste.'],
  ['plan_json required', 'Falta el plan.'],
  ['Only the project owner can amend the plan', 'Solo el promotor puede enmendar el plan.'],
  [/^Cannot amend in status: (\w+)$/, m => `No se puede enmendar en estado ${st(m[1])}.`],
  ['Version not found', 'Versión no encontrada.'],
  ['Project has no plan to score', 'El proyecto no tiene plan que puntuar.'],
  ['Project Owner only (proposer or superadmin)', 'Solo el promotor o un superadministrador.'],
  ['Task not found', 'Tarea no encontrada.'],
  ['Only owner, creator, or assignee can update', 'Solo el promotor, quien creó la tarea o su responsable pueden cambiarla.'],
  ['No fields (or insufficient permissions)', 'No hay cambios que guardar o no tienes permiso.'],
  ['No fields (or insufficient permissions for fields requested)', 'No hay cambios que guardar o no tienes permiso.'],
  ['lead_member_ids must be an array', 'Elige a los responsables.'],
  ['Some member_ids are not participants', 'Algunos elegidos no forman parte del equipo.'],
  ['Milestone not found', 'Hito no encontrado.'],
  ['Only Project Owner or assigned milestone lead can update', 'Solo el promotor o el responsable del hito pueden cambiarlo.'],
  ['body required', 'Escribe el mensaje.'],
  ['title and file_url required', 'Faltan el título y el enlace.'],
  ['Only proposer or superadmin can initialize', 'Solo el promotor o un superadministrador pueden preparar el espacio de trabajo.'],
  ['workspace already initialized', 'El espacio de trabajo ya está preparado.'],
  ['site_url is not configured', 'Falta la dirección del sitio web.'],
  ['WordPress sync is not enabled for this chamber', 'La sincronización con WordPress no está activada en esta cámara.'],
  ['event and member.email are required', 'Faltan el evento y el correo del socio.'],
  ['Token required', 'Inicia sesión para continuar.'],
  ['Token does not match this chamber', 'Tu sesión es de otra cámara. Inicia sesión aquí.'],
  ['Invalid or expired token', 'Tu sesión caducó. Vuelve a iniciar sesión.'],
  ['Admin access required', 'Necesitas permisos de administración.'],
  ['Not a project participant', 'No formas parte del equipo de este proyecto.'],
  ['missing field: title', 'Falta el título del plan.'],
  ['missing field: executive_summary', 'Falta el resumen ejecutivo.'],
  ['missing field: team_roles_required', 'Faltan los perfiles del equipo.'],
  ['missing field: timeline_milestones', 'Faltan los hitos.'],
  ['team_roles_required must be a non-empty array', 'El plan debe tener al menos un perfil de equipo.'],
  ['plan must be an object', 'El plan no es válido.'],
  ['Session expired', 'Tu sesión caducó. Vuelve a iniciar sesión.'],
  ['Request submitted; awaiting proposer review', 'Solicitud enviada. El promotor decidirá.'],
  ['Plan amended. All signatures invalidated.', 'Plan enmendado. Todas las firmas anteriores quedan anuladas.'],
];

const SPANISH_HINT = /[áéíóúñ¿¡]|\b(el|la|los|las|de|del|que|no|un|una|para|con|por|tu|es|está|esta|solo|falta|cámara|proyecto|socio|plan)\b/i;
const ENGLISH_HINT = /\b(the|not|is|are|be|must|only|cannot|can't|already|invalid|required|found|failed|your|you|this|to|of|for|and|with|missing|error|denied|unauthorized|expired|status)\b/i;

function looksEnglish(s) {
  const t = String(s || '');
  if (!/[a-z]/i.test(t)) return false;
  const en = (t.match(new RegExp(ENGLISH_HINT.source, 'gi')) || []).length;
  const es = (t.match(new RegExp(SPANISH_HINT.source, 'gi')) || []).length;
  return en > 0 && en >= es;
}

function translate(msg) {
  if (typeof msg !== 'string' || !msg) return msg;
  const t = msg.trim();
  for (const [pat, out] of PAIRS) {
    if (typeof pat === 'string') { if (pat === t) return typeof out === 'function' ? out([t]) : out; }
    else { const m = pat.exec(t); if (m) return typeof out === 'function' ? out(m) : out; }
  }
  return looksEnglish(t) ? GENERIC : msg;
}

function hasTranslation(msg) {
  const t = String(msg).trim();
  return PAIRS.some(([pat]) => typeof pat === 'string' ? pat === t : pat.test(t));
}

// Para cámaras hispanas: traduce error/message del cuerpo JSON antes de salir.
function middleware(req, res, next) {
  const lang = req.chamber && req.chamber.primary_language;
  if (lang === 'en') return next();
  const json = res.json.bind(res);
  res.json = body => {
    try {
      if (body && typeof body === 'object') {
        if (typeof body.error === 'string') body.error = translate(body.error);
        if (typeof body.message === 'string') body.message = translate(body.message);
        if (body.data && typeof body.data === 'object' && !Array.isArray(body.data) && typeof body.data.message === 'string') {
          body.data.message = translate(body.data.message);
        }
      }
    } catch (_) { /* nunca romper la respuesta por traducir */ }
    return json(body);
  };
  next();
}

module.exports = { translate, hasTranslation, looksEnglish, middleware, GENERIC, statusEs: st };
