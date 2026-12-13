'use strict';
/* Fedequinas · Evaluación de Jueces — app de una página. Ninguna cifra se calcula aquí:
   la pantalla solo dibuja lo que responde el servidor (engine.js). */
(function () {
  const API = 'api/v1';
  let LANG = 'es';
  try { LANG = localStorage.getItem('fq_lang') || 'es'; } catch (_) {}
  const D = {
    es: { NOTA: 'La desviación mide concordancia con el resultado oficial; no determina por sí sola si un juez acertó.' }, en: {
      login_t: 'Judge Evaluation System', login_p: 'Sign in with your email and password.', correo: 'Email', clave: 'Password', entrar: 'Sign in',
      otro_idioma: 'Español', pw_t: 'Change your password', pw_p: 'First sign-in. Choose a password of at least 10 characters.', clave_temp: 'Temporary password', clave_nueva: 'New password',
      guardar: 'Save', salir: 'Sign out', app: 'Judge Evaluation',
      'Panel de temporada': 'Season dashboard', 'Exposiciones': 'Shows', 'Jueces': 'Judges', 'Discrepancias': 'Discrepancies', 'Importar Excel': 'Import Excel',
      'Reportes': 'Reports', 'Usuarios': 'Users', 'Ajustes': 'Settings', 'Mi ficha': 'My record', 'Análisis': 'Analysis', 'Captura': 'Capture', 'Administración': 'Administration',
      'Exposiciones (filtro)': 'Shows', 'Categorías': 'Categories', 'Ejemplares juzgados': 'Entries judged', 'Jueces activos': 'Active judges', 'Ejemplares premiados': 'Entries placed',
      'Desviación': 'Deviation', 'Temporada': 'Season', 'Exposición': 'Show', 'Todas': 'All', 'Desde': 'From', 'Hasta': 'To', 'General': 'General',
      NOTA: 'Deviation measures agreement with the official result; on its own it does not determine whether a judge was right.',
      'Juez': 'Judge', 'DPE': 'DPP', '% concordancia exacta': '% exact agreement', '% coincidencia del ganador': '% winner match', 'Ranking por DPE (menor = más concordante)': 'Ranking by DPP (lower = more agreement)',
      'Nueva exposición': 'New show', 'Abrir': 'Open', 'Cerrar': 'Close'
    }
  };
  const t = (k) => (LANG === 'en' && D.en[k]) || D.es[k] || k;
  const $ = (s, el) => (el || document).querySelector(s);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, d) => (v == null || v === '' ? '—' : (typeof v === 'number' ? v.toLocaleString(LANG === 'en' ? 'en-US' : 'es-CO', { maximumFractionDigits: d == null ? 2 : d }) : esc(v)));
  const fecha = (s) => (s ? new Date(String(s).slice(0, 10) + 'T12:00:00').toLocaleDateString(LANG === 'en' ? 'en-US' : 'es-CO', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  const ERR = {
    invalid_credentials: 'Correo o contraseña incorrectos.', too_many_attempts: 'Demasiados intentos. Espere 15 minutos.', not_configured: 'El sistema no está configurado (falta la clave de firma).',
    database_unavailable: 'La base de datos no responde. Intente en un minuto.', password_too_short: 'La contraseña debe tener al menos 10 caracteres.', wrong_current_password: 'La contraseña temporal no es correcta.',
    f2_invalido: 'El F-2 tiene errores.', ejemplar_repetido: 'Hay un número de ejemplar repetido.', jueces_numero_impar: 'El número de jueces de la categoría debe ser impar.',
    discrepancia_requiere_motivo: 'El resultado oficial no sigue el orden por puntos. Indique el motivo.', requiere_desempate: 'Hay un empate sin resolver: capture el desempate A-B-C o incluya los empatados en el oficial.',
    categoria_cerrada: 'La categoría ya está cerrada.', no_es_xlsx: 'Suba el archivo .xlsx tal como lo genera Excel.', archivo_ilegible: 'No se pudo leer el archivo.', tiempo_agotado: 'El archivo tardó demasiado en leerse.',
    confirmacion_requerida: 'Escriba el nombre exacto de la exposición para confirmar.', ya_existe: 'Ya existe.', juez_requerido: 'Elija el juez para la cuenta de rol juez.', email_invalido: 'Correo no válido.',
    faltan_f2: 'Faltan F-2 de algún juez.', resultado_invalido: 'Resultado oficial no válido.', internal: 'Error interno. Intente de nuevo.'
  };
  const errMsg = (e) => ERR[e && e.error] || (e && e.detalle) || 'Error: ' + esc((e && e.error) || 'desconocido');

  async function call(method, url, body, isForm) {
    const opt = { method, headers: { 'X-Fedequina': '1' }, credentials: 'same-origin' };
    if (body && !isForm) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    if (isForm) opt.body = body;
    let r; try { r = await fetch(API + url, opt); } catch (_) { throw { error: 'sin_conexion', detalle: 'Sin conexión.' }; }
    if (r.status === 401 && !url.startsWith('/auth/login')) { showLogin(); throw { error: 'not_signed_in' }; }
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : null;
    if (!r.ok) throw data || { error: 'http_' + r.status };
    return data;
  }
  const GET = (u) => call('GET', u), POST = (u, b) => call('POST', u, b || {}), PATCH = (u, b) => call('PATCH', u, b || {}), PUT = (u, b) => call('PUT', u, b || {});

  let ME = null; let REG = null;
  const SECC = [['', 'General'], ['P1', 'P1 Trote y Galope'], ['P2', 'P2 Trocha y Galope'], ['P3', 'P3 Trocha Colombiana'], ['P4', 'P4 Paso Fino'], ['P5', 'P5 Lotes, castrados, asnales y mulares']];

  function applyLang() {
    document.documentElement.lang = LANG;
    document.querySelectorAll('[data-t]').forEach((el) => { const k = el.getAttribute('data-t'); if (!el.__es) el.__es = el.textContent; el.textContent = LANG === 'en' && D.en[k] ? D.en[k] : el.__es; });
  }
  document.querySelectorAll('.lang').forEach((b) => b.addEventListener('click', () => { LANG = LANG === 'es' ? 'en' : 'es'; try { localStorage.setItem('fq_lang', LANG); } catch (_) {} applyLang(); if (ME) { side(); route(); } }));

  function showLogin() { $('#shell').hidden = true; $('#pw').hidden = true; $('#login').hidden = false; }
  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault(); $('#loginErr').hidden = true;
    try {
      const r = await POST('/auth/login', { email: $('#le').value, password: $('#lp').value });
      $('#lp').value = '';
      if (r.must_change) { $('#login').hidden = true; $('#pw').hidden = false; return; }
      boot();
    } catch (e) { $('#loginErr').textContent = errMsg(e); $('#loginErr').hidden = false; }
  });
  $('#pwForm').addEventListener('submit', async (ev) => {
    ev.preventDefault(); $('#pwErr').hidden = true;
    try { await POST('/auth/password', { current: $('#pc').value, new: $('#pn').value }); boot(); } catch (e) { $('#pwErr').textContent = errMsg(e); $('#pwErr').hidden = false; }
  });
  $('#out').addEventListener('click', async () => { try { await POST('/auth/logout'); } catch (_) {} ME = null; showLogin(); });
  $('#burger').addEventListener('click', () => { const o = document.body.classList.toggle('menu'); $('#burger').setAttribute('aria-expanded', o); });
  $('#scrim').addEventListener('click', () => document.body.classList.remove('menu'));
  $('#mx').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
  function modal(html) { $('#mbody').innerHTML = html; $('#modal').hidden = false; }
  function closeModal() { $('#modal').hidden = true; $('#mbody').innerHTML = ''; }

  const role = () => (ME ? ME.user.role : null);
  const isAdmin = () => ['superadmin', 'admin'].includes(role());
  const seesJudges = () => ['superadmin', 'admin', 'auditor'].includes(role());
  const captures = () => ['superadmin', 'admin', 'digitador'].includes(role());

  function side() {
    const items = [];
    if (role() === 'juez') items.push(['', 'Mi ficha', '#mi-ficha']);
    else {
      items.push(['Análisis']);
      if (seesJudges()) items.push(['', 'Panel de temporada', '#panel']);
      items.push(['', 'Exposiciones', '#exposiciones']);
      if (seesJudges()) items.push(['', 'Jueces', '#jueces'], ['', 'Discrepancias', '#discrepancias'], ['', 'Reportes', '#reportes']);
      if (isAdmin()) items.push(['Administración'], ['', 'Importar Excel', '#importar'], ['', 'Usuarios', '#usuarios']);
      items.push(['', 'Ajustes', '#ajustes']);
    }
    $('#side').innerHTML = items.map((i) => (i.length === 1 ? `<div class="g">${esc(t(i[0]))}</div>` : `<a href="${i[2]}">${esc(t(i[1]))}</a>`)).join('');
  }
  function markSide() {
    const h = location.hash.split('/')[0] || '#';
    document.querySelectorAll('#side a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === h || (h === '#expo' && a.getAttribute('href') === '#exposiciones') || (h === '#captura' && a.getAttribute('href') === '#exposiciones') || (h === '#juez' && a.getAttribute('href') === '#jueces')));
  }

  async function boot() {
    try { ME = await GET('/auth/me'); } catch (e) { if (e && e.error === 'must_change_password') { $('#login').hidden = true; $('#pw').hidden = false; } else if (e && e.error !== 'not_signed_in') { showLogin(); $('#loginErr').textContent = errMsg(e); $('#loginErr').hidden = false; } return; }
    REG = ME.reglas;
    $('#login').hidden = true; $('#pw').hidden = true; $('#shell').hidden = false;
    $('#who').textContent = (ME.user.name || ME.user.email) + ' · ' + ME.user.role;
    side(); applyLang();
    if (!location.hash) location.hash = role() === 'juez' ? '#mi-ficha' : (seesJudges() ? '#panel' : '#exposiciones');
    route();
  }
  window.addEventListener('hashchange', () => { document.body.classList.remove('menu'); route(); });

  const MOT = { comparacion: 'Comparación', desempate: 'Desempate', correccion_secretaria: 'Corrección de secretaría', otro: 'Otro' };
  const main = () => $('#main');
  async function route() {
    if (!ME) return;
    markSide();
    const [h, a] = location.hash.slice(1).split('/');
    main().innerHTML = '<p class="muted">Cargando…</p>';
    try {
      if (role() === 'juez') return await vFicha(null, true);
      if (h === 'panel') return await vPanel();
      if (h === 'exposiciones') return await vExpos();
      if (h === 'expo') return await vExpo(a);
      if (h === 'captura') return await vCaptura(a);
      if (h === 'jueces') return await vJueces();
      if (h === 'juez') return await vFicha(a);
      if (h === 'discrepancias') return await vDisc();
      if (h === 'importar') return await vImportar();
      if (h === 'reportes') return await vReportes();
      if (h === 'usuarios') return await vUsuarios();
      if (h === 'ajustes') return await vAjustes();
      main().innerHTML = '<p>No encontrado.</p>';
    } catch (e) { if (e && e.error === 'not_signed_in') return; main().innerHTML = `<div class="err">${errMsg(e)}</div>`; }
  }

  /* ── gráfica: verde = juzgados, rojo = premiados, azul = desviación ── */
  function chart(rows) {
    if (!rows.length) return '<p class="muted">Sin datos para este filtro.</p>';
    const W = Math.max(640, rows.length * 92), H = 300, pad = 30, base = H - 70;
    const max = Math.max(1, ...rows.map((r) => Math.max(r.ejemplares_juzgados, r.ejemplares_premiados, r.desviacion_total)));
    const bw = 20; const gw = (W - pad * 2) / rows.length;
    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gráfica por juez">`;
    for (let i = 0; i <= 4; i++) { const y = base - (base - 20) * i / 4; s += `<line x1="${pad}" x2="${W - pad}" y1="${y}" y2="${y}" stroke="#e1e6e3"/><text x="${pad - 4}" y="${y + 4}" font-size="10" text-anchor="end" fill="#56645d">${Math.round(max * i / 4)}</text>`; }
    rows.forEach((r, i) => {
      const x0 = pad + gw * i + gw / 2 - bw * 1.5;
      [[r.desviacion_total, '#2f6fb3'], [r.ejemplares_premiados, '#c8423a'], [r.ejemplares_juzgados, '#5aa83c']].forEach(([v, c], k) => {
        const h = (base - 20) * v / max; const x = x0 + k * bw;
        s += `<rect x="${x}" y="${base - h}" width="${bw - 3}" height="${h}" fill="${c}" rx="2"><title>${esc(v)}</title></rect><text x="${x + (bw - 3) / 2}" y="${base - h - 3}" font-size="9" text-anchor="middle" fill="#14201b">${v}</text>`;
      });
      const name = String(r.nombre).split(' ');
      s += `<text x="${pad + gw * i + gw / 2}" y="${base + 16}" font-size="10" text-anchor="middle" fill="#14201b">${esc(name.slice(0, -1).join(' ') || name[0])}</text><text x="${pad + gw * i + gw / 2}" y="${base + 29}" font-size="10" text-anchor="middle" fill="#14201b">${esc(name.length > 1 ? name[name.length - 1] : '')}</text>`;
    });
    s += '</svg>';
    return `<div class="tw">${s}</div><div class="legend"><span><i style="background:#5aa83c"></i>${t('Ejemplares juzgados')}</span><span><i style="background:#c8423a"></i>${t('Ejemplares premiados')}</span><span><i style="background:#2f6fb3"></i>${t('Desviación')}</span></div>`;
  }
  function rankTable(rows, link) {
    return `<div class="tw"><table><thead><tr><th>#</th><th>${t('Juez')}</th><th class="n">${t('DPE')}</th><th class="n">${t('Desviación')}</th><th class="n">${t('Ejemplares premiados')}</th><th class="n">${t('Ejemplares juzgados')}</th><th class="n">${t('% concordancia exacta')}</th><th class="n">${t('% coincidencia del ganador')}</th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr class="${link ? 'cl' : ''}" data-j="${r.judge_id}"><td>${i + 1}</td><td>${esc(r.nombre)}</td><td class="n"><b>${fmt(r.dpe, 3)}</b></td><td class="n">${fmt(r.desviacion_total)}</td><td class="n">${fmt(r.ejemplares_premiados)}</td><td class="n">${fmt(r.ejemplares_juzgados)}</td><td class="n">${fmt(r.concordancia_exacta, 1)}</td><td class="n">${fmt(r.coincidencia_ganador, 1)}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  function bindRows(el) { el.querySelectorAll('tr.cl[data-j]').forEach((tr) => tr.addEventListener('click', () => { location.hash = '#juez/' + tr.dataset.j; })); }

  /* ── 1. Panel de temporada ── */
  const PF = { seccion: '', temporada: '', exposicion: '', desde: '', hasta: '' };
  async function vPanel() {
    const q = new URLSearchParams(Object.entries(PF).filter(([, v]) => v)).toString();
    const [d, ex] = await Promise.all([GET('/panel?' + q), GET('/exposiciones')]);
    const k = d.kpis || {};
    main().innerHTML = `<h2>${t('Panel de temporada')}</h2><p class="subt">${t('Ranking por DPE (menor = más concordante)')}</p>
      <div class="note">${esc(t('NOTA'))}</div>
      <div class="card"><div class="row">
        <div class="f"><label>${t('Temporada')}</label><select id="fT"><option value="">${t('Todas')}</option>${d.temporadas.map((x) => `<option ${String(x) === PF.temporada ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
        <div class="f" style="flex:2"><label>${t('Exposición')}</label><select id="fE"><option value="">${t('Todas')}</option>${ex.map((x) => `<option value="${x.id}" ${String(x.id) === PF.exposicion ? 'selected' : ''}>${esc(x.nombre)}</option>`).join('')}</select></div>
        <div class="f"><label>${t('Desde')}</label><input type="date" id="fD" value="${esc(PF.desde)}"></div>
        <div class="f"><label>${t('Hasta')}</label><input type="date" id="fH" value="${esc(PF.hasta)}"></div>
      </div></div>
      <div class="grid k4">
        <div class="card kpi"><b>${fmt(k.exposiciones)}</b><span>${t('Exposiciones')}</span></div>
        <div class="card kpi"><b>${fmt(k.categorias)}</b><span>${t('Categorías')}</span></div>
        <div class="card kpi"><b>${fmt(k.ejemplares_juzgados)}</b><span>${t('Ejemplares juzgados')}</span></div>
        <div class="card kpi"><b>${fmt(k.jueces_activos)}</b><span>${t('Jueces activos')}</span></div>
      </div>
      <div class="tabs" id="tabs">${SECC.map(([c, n]) => `<button data-s="${c}" class="${PF.seccion === c ? 'on' : ''}">${esc(c ? n : t('General'))}</button>`).join('')}</div>
      <div class="card">${chart(d.jueces)}</div>
      <div class="card">${rankTable(d.jueces, true)}<p class="small muted">DPE = desviación total / ejemplares premiados. Categorías con discrepancia en el filtro: ${fmt(k.discrepancias)}.</p></div>`;
    const set = (k2, v) => { PF[k2] = v; vPanel(); };
    $('#fT').onchange = (e) => set('temporada', e.target.value); $('#fE').onchange = (e) => set('exposicion', e.target.value);
    $('#fD').onchange = (e) => set('desde', e.target.value); $('#fH').onchange = (e) => set('hasta', e.target.value);
    $('#tabs').querySelectorAll('button').forEach((b) => (b.onclick = () => set('seccion', b.dataset.s)));
    bindRows(main());
  }

  /* ── 2. Exposiciones ── */
  async function vExpos() {
    const ex = await GET('/exposiciones');
    main().innerHTML = `<div class="row"><div><h2>${t('Exposiciones')}</h2><p class="subt">${ex.length} exposiciones</p></div><div class="spacer"></div>${captures() ? `<button class="btn" id="nueva">${t('Nueva exposición')}</button>` : ''}</div>
      <div class="card tw"><table><thead><tr><th>Exposición</th><th>Asociación</th><th>Fechas</th><th class="n">Categorías</th><th>Estado</th></tr></thead><tbody>
      ${ex.map((x) => `<tr class="cl" data-e="${x.id}"><td><b>${esc(x.nombre)}</b><div class="small muted">${x.fuente === 'import' ? 'Importada del Excel' : 'Capturada'}</div></td><td>${esc(x.asociacion || '')}</td><td>${x.fecha_inicio ? fecha(x.fecha_inicio) + (x.fecha_fin && x.fecha_fin !== x.fecha_inicio ? ' a ' + fecha(x.fecha_fin) : '') : esc(x.texto_fechas_original || '')}</td><td class="n">${x.categorias}</td>
        <td>${x.discrepancias ? `<span class="pill e-DISCREPANCIA">${x.discrepancias} discrepancia${x.discrepancias > 1 ? 's' : ''}</span> ` : ''}${x.en_captura ? `<span class="pill e-CAPTURA">${x.en_captura} en captura</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No hay exposiciones. Importe el Excel o cree una.</td></tr>'}
      </tbody></table></div>`;
    main().querySelectorAll('tr[data-e]').forEach((tr) => (tr.onclick = () => { location.hash = '#expo/' + tr.dataset.e; }));
    if ($('#nueva')) $('#nueva').onclick = () => expoForm(null);
  }
  async function expoForm(p) {
    const jueces = await GET('/jueces');
    const e = p ? p.exposicion : {};
    const sel = (p ? p.jueces : []);
    const fila = (j) => `<div class="row jr" style="margin-bottom:6px"><div class="f" style="flex:3"><select class="jj"><option value="">Juez…</option>${jueces.filter((x) => x.activo).map((x) => `<option value="${x.id}" ${j && j.judge_id === x.id ? 'selected' : ''}>${esc(x.nombre_canonico)}</option>`).join('')}</select></div>
      <div class="f" style="min-width:70px"><select class="jl">${['A', 'B', 'C', 'D', 'E'].map((l) => `<option ${j && j.letra === l ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="f" style="min-width:90px"><select class="jp"><option value="1">Panel 1</option><option value="2" ${j && j.panel === 2 ? 'selected' : ''}>Panel 2</option></select></div></div>`;
    modal(`<h2>${p ? 'Editar exposición' : t('Nueva exposición')}</h2><div id="xe" class="err" hidden></div>
      <div class="field"><label>Nombre</label><input id="xn" value="${esc(e.nombre || '')}" placeholder="RIONEGRO FERIA DE LAS FLORES - ASDESILLA"></div>
      <div class="grid k2"><div class="field"><label>Asociación (sigla)</label><input id="xa" value="${esc(e.asociacion || '')}"></div><div class="field"><label>Ciudad</label><input id="xc" value="${esc(e.ciudad || '')}"></div>
      <div class="field"><label>Fecha de inicio</label><input id="xi" type="date" value="${esc((e.fecha_inicio || '').slice(0, 10))}"></div><div class="field"><label>Fecha de fin</label><input id="xf" type="date" value="${esc((e.fecha_fin || '').slice(0, 10))}"></div>
      <div class="field"><label>Grado</label><input id="xg" value="${esc(e.grado || '')}" placeholder="A, B…"></div></div>
      <h3>Jueces (letra y panel)</h3><div id="xj">${(sel.length ? sel : [null, null, null]).map(fila).join('')}</div>
      <button class="btn sec sm" id="xadd" type="button">Agregar juez</button>
      <div class="row" style="margin-top:16px"><button class="btn" id="xs">Guardar</button></div>`);
    $('#xadd').onclick = () => $('#xj').insertAdjacentHTML('beforeend', fila(null));
    $('#xs').onclick = async () => {
      const js = [...document.querySelectorAll('.jr')].map((r) => ({ judge_id: r.querySelector('.jj').value, letra: r.querySelector('.jl').value, panel: Number(r.querySelector('.jp').value) })).filter((x) => x.judge_id);
      const body = { nombre: $('#xn').value, asociacion: $('#xa').value, ciudad: $('#xc').value, fecha_inicio: $('#xi').value, fecha_fin: $('#xf').value, grado: $('#xg').value, jueces: js };
      try { const r = p ? await PATCH('/exposiciones/' + e.id, body) : await POST('/exposiciones', body); closeModal(); location.hash = '#expo/' + r.id; route(); }
      catch (er) { $('#xe').textContent = errMsg(er); $('#xe').hidden = false; }
    };
  }

  /* ── 3. Detalle de exposición: planilla de desviaciones ── */
  async function vExpo(id) {
    const p = await GET('/exposiciones/' + id);
    const e = p.exposicion; const J = p.jueces;
    const secs = [...new Set(p.categorias.map((c) => c.seccion || c.gait_code))];
    let html = `<p><a href="#exposiciones" class="btn link">← ${t('Exposiciones')}</a></p><div class="row"><div><h2>${esc(e.nombre)}</h2><p class="subt">${esc(e.asociacion || '')} · ${esc(e.texto_fechas_original || [fecha(e.fecha_inicio), fecha(e.fecha_fin)].filter(Boolean).join(' a '))}</p></div><div class="spacer"></div>
      ${captures() ? '<button class="btn sec" id="ed">Editar</button><button class="btn" id="nc">Nueva categoría</button>' : ''}<a class="btn sec" href="${API}/reportes/planilla/${e.id}.xlsx">Excel</a></div>
      <div class="note">${esc(t('NOTA'))}</div>
      <p class="small muted">Jueces: ${J.map((j) => esc(j.nombre_canonico) + (j.letra ? ' (' + esc(j.letra) + (j.panel > 1 ? ', panel ' + j.panel : '') + ')' : '')).join(' · ') || 'sin jueces registrados'}</p>`;
    for (const s of secs) {
      const cats = p.categorias.filter((c) => (c.seccion || c.gait_code) === s);
      const tot = {}; J.forEach((j) => (tot[j.judge_id] = 0));
      html += `<h3>${esc((SECC.find((x) => x[0] === s) || [s, s])[1])}</h3><div class="card tw"><table class="pl"><thead><tr><th>Andar</th><th>CAT</th><th>JUZ</th><th>Or EJ.</th><th>PTO.</th>${J.map((j) => `<th title="${esc(j.nombre_canonico)}">${esc(j.nombre_canonico.split(' ').slice(-1)[0])}${j.letra ? ' ' + esc(j.letra) : ''}</th><th>DES.</th>`).join('')}<th>SUMA</th><th></th></tr></thead><tbody>`;
      for (const c of cats) {
        if (!c.filas.length) html += `<tr class="first"><td class="l">${esc(c.texto_andar || c.gait_code)}</td><td>${c.numero_categoria}</td><td>${fmt(c.juzgados)}</td><td colspan="${3 + J.length * 2}" class="l muted">En captura</td><td><a href="#captura/${c.id}">Capturar</a></td></tr>`;
        c.filas.forEach((f, i) => {
          html += `<tr class="${i ? '' : 'first'}"><td class="l">${i ? '' : esc(c.texto_andar || c.gait_code) + (c.grado ? ' <span class="pill e-CAPTURA">Grado A</span>' : '')}</td><td>${i ? '' : c.numero_categoria}</td><td>${i ? '' : fmt(c.juzgados)}</td><td><b>${f.ejemplar}</b></td><td>${f.puesto_oficial}</td>`;
          for (const j of J) { const x = f.jueces[j.judge_id]; if (x) tot[j.judge_id] += x.des; html += `<td>${x ? x.puesto : ''}</td><td class="${x && x.des ? 'd' + Math.min(3, x.des) : ''}">${x ? x.des : ''}</td>`; }
          html += `<td>${fmt(f.total)}</td><td>${i ? '' : `<span class="pill e-${c.estado}">${esc(c.estado === 'CERRADA' ? 'cerrada' : c.estado.toLowerCase().replace('_', ' '))}</span> <a href="#captura/${c.id}">Ver</a>`}</td></tr>`;
        });
      }
      html += `<tr class="first"><td class="l" colspan="5"><b>TOTAL</b></td>${J.map((j) => `<td></td><td><b>${tot[j.judge_id]}</b></td>`).join('')}<td></td><td></td></tr></tbody></table></div>`;
    }
    if (!p.categorias.length) html += '<div class="card muted">Sin categorías todavía.</div>';
    main().innerHTML = html;
    if ($('#ed')) $('#ed').onclick = () => expoForm(p);
    if ($('#nc')) $('#nc').onclick = () => catForm(e.id, J);
  }
  async function catForm(expoId, J) {
    const jueces = J.length ? J : (await GET('/jueces')).map((x) => ({ judge_id: x.id, nombre_canonico: x.nombre_canonico }));
    modal(`<h2>Nueva categoría</h2><div id="ce" class="err" hidden></div><div class="grid k2">
      <div class="field"><label>Andar</label><select id="cg">${SECC.filter((x) => x[0]).map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('')}</select></div>
      <div class="field"><label>Número de categoría</label><input id="cn" type="number" min="1" inputmode="numeric"></div>
      <div class="field"><label>Ejemplares juzgados (JUZ)</label><input id="cj" type="number" min="0" inputmode="numeric"></div>
      <div class="field"><label>Descripción (sexo, edad)</label><input id="cd" placeholder="Hembras de 78 a 100 meses"></div></div>
      <h3>Jueces activos en la categoría (número impar)</h3>${jueces.map((j, i) => `<label style="display:flex;gap:8px;align-items:center;font-weight:500;color:var(--ink);min-height:40px"><input type="checkbox" class="cjj" value="${j.judge_id}" style="width:20px;min-height:20px" ${i < 3 ? 'checked' : ''}>${esc(j.nombre_canonico)}${j.letra ? ' (' + esc(j.letra) + ')' : ''}</label>`).join('')}
      <div class="row" style="margin-top:14px"><button class="btn" id="cs">Crear y capturar</button></div>`);
    $('#cs').onclick = async () => {
      try {
        const c = await POST('/exposiciones/' + expoId + '/categorias', { gait_code: $('#cg').value, numero_categoria: $('#cn').value, juzgados: $('#cj').value, descripcion: $('#cd').value, jueces: [...document.querySelectorAll('.cjj:checked')].map((x) => x.value) });
        closeModal(); location.hash = '#captura/' + c.id;
      } catch (er) { $('#ce').textContent = errMsg(er); $('#ce').hidden = false; }
    };
  }

  /* ── 4. Captura de categoría ── */
  async function vCaptura(id) {
    const s = await GET('/categorias/' + id);
    renderCaptura(s);
  }
  function renderCaptura(s) {
    const c = s.categoria; const cerrada = c.estado === 'CERRADA' || c.estado === 'DISCREPANCIA';
    const card = (tipo, jid) => s.tarjetas.find((k) => k.tipo === tipo && (jid === undefined ? k.judge_id == null : k.judge_id === jid));
    const ents = (k) => (k ? k.entradas.filter((x) => !x.fila_especial).map((x) => x.ejemplar) : []);
    const esp = (k, f) => { const x = k && k.entradas.find((e) => e.fila_especial === f); return x ? x.ejemplar : ''; };
    const hasA = s.formato_a.listas > 0, needF1 = s.formato_a.requiere_f1, hasF2 = s.computo != null;
    const step = (n, done, cur) => `<span class="${done ? 'done' : (cur ? 'cur' : '')}">${n}</span>`;
    const lista = (tipo, j, extra) => {
      const k = card(tipo, j ? j.judge_id : undefined);
      return `<div class="card"><div class="row"><div class="f"><b>${esc(j ? (j.letra ? 'Juez ' + j.letra + ' · ' : '') + j.nombre_canonico : 'Conjunto A-B-C')}</b>${k && k.tiene_imagen ? ` · <a href="${API}/tarjetas/${k.id}/imagen" target="_blank" rel="noopener">ver tablilla</a>` : ''}</div></div>
        ${cerrada ? `<div class="chips">${ents(k).map((x) => `<span class="chip">${x}</span>`).join('') || '<span class="muted">sin captura</span>'}</div>` : `
        <div class="field"><label>${tipo === 'F2' || tipo === 'DESEMPATE' ? 'Números de ejemplar en orden (1.º, 2.º, …)' : 'Números de ejemplar'}</label><input class="ein" data-tipo="${tipo}" data-j="${j ? j.judge_id : ''}" inputmode="numeric" value="${esc(ents(k).join(' '))}" placeholder="7 5 4 12 6"></div>
        ${extra ? `<div class="grid k3">${['GC', 'GCR', 'MJ'].map((f) => `<div class="field"><label>${f}${f === 'MJ' ? ' (' + esc(s.reglas.mj_significado) + ')' : ''}</label><input class="esp" data-f="${f.toLowerCase()}" inputmode="numeric" value="${esc(esp(k, f))}"></div>`).join('')}</div>` : ''}
        <div class="row"><div class="f"><label>Foto o escaneo de la tablilla (opcional)</label><input type="file" class="eimg" accept="image/jpeg,image/png,application/pdf"></div><button class="btn sm save" data-tipo="${tipo}" data-j="${j ? j.judge_id : ''}">Guardar</button></div>
        <div class="err" hidden></div>`}</div>`;
    };
    const val = (jid) => (s.validaciones.find((v) => v.judge_id === jid) || { errores: [] }).errores;
    let h = `<p><a href="#expo/${c.exposition_id}" class="btn link">← ${esc(c.exposicion)}</a></p>
      <h2>${esc(c.gait_code)} · Categoría ${c.numero_categoria}</h2><p class="subt">${esc(c.descripcion || '')} ${c.juzgados != null ? '· ' + c.juzgados + ' ejemplares juzgados' : ''} · <span class="pill e-${c.estado}">${esc(c.estado)}</span></p>
      <div class="steps">${step('Formato A', hasA)}${step('F1', !needF1 || s.f1.listas > 0, needF1 && !s.f1.listas)}${step('Comparación', !!s.comparacion)}${step('F-2', hasF2, hasA && !hasF2)}${step('Cómputo', hasF2)}${step('Desempate', hasF2 && !s.computo.empates.length, hasF2 && s.computo.empates.length)}${step('Resultado oficial', cerrada, hasF2 && !cerrada)}</div>`;
    const importada = cerrada && !s.tarjetas.length;
    if (importada) {
      const pj = (ej, jid) => s.puestos_jueces.find((x) => x.numero_ejemplar === ej && x.judge_id === jid);
      h = h.replace(/<div class="steps">[\s\S]*<\/div>$/, '');
      if (c.estado === 'DISCREPANCIA') h += `<div class="err">Discrepancia: el resultado oficial no sigue el orden por puntos. Motivo: <b>${esc(MOT[c.motivo_discrepancia] || c.motivo_discrepancia || 'sin registrar')}</b>. ${esc(c.nota_discrepancia || '')}</div>`;
      h += `<div class="note">Categoría importada del Excel: no hay tablillas capturadas, solo los puestos de cada juez y el resultado oficial.</div>
        <div class="card tw"><table><thead><tr><th>Ejemplar</th><th class="n">Puesto oficial</th>${s.jueces.map((j) => `<th class="n">${esc((j.letra ? j.letra + ' · ' : '') + j.nombre_canonico)}</th><th class="n">DES.</th>`).join('')}<th class="n">Total puntos</th></tr></thead><tbody>
        ${s.oficial.map((o) => `<tr><td><b>${o.numero_ejemplar}</b></td><td class="n">${o.puesto_oficial}</td>${s.jueces.map((j) => { const x = pj(o.numero_ejemplar, j.judge_id); return `<td class="n">${x ? x.puesto_juez : ''}</td><td class="n">${x ? x.desviacion : ''}</td>`; }).join('')}<td class="n">${fmt(o.total_puntos)}</td></tr>`).join('')}</tbody></table></div>`;
      h += `<h3>Video de la categoría</h3><div class="card row"><div class="f"><input id="vurl" placeholder="https://…" value="${esc(c.video_url || '')}"></div>${captures() ? '<button class="btn sec sm" id="vsave">Guardar enlace</button>' : ''}${c.video_url ? ` <a href="${esc(c.video_url)}" target="_blank" rel="noopener">Abrir video</a>` : ''}</div>`;
      main().innerHTML = h;
      if ($('#vsave')) $('#vsave').onclick = async () => { try { await PATCH('/categorias/' + c.id, { video_url: $('#vurl').value }); vCaptura(c.id); } catch (e) { alert(errMsg(e)); } };
      return;
    }
    if (c.estado === 'DISCREPANCIA') h += `<div class="err">Discrepancia: el resultado oficial no sigue el orden por puntos. Motivo: <b>${esc(MOT[c.motivo_discrepancia] || c.motivo_discrepancia || 'sin registrar')}</b>. ${esc(c.nota_discrepancia || '')}</div>`;
    h += `<h3>1. Formato A · prueba incluyente</h3><p class="small muted">Basta con que un juez incluya al ejemplar para que pase.</p>${s.jueces.map((j) => lista('A', j)).join('')}
      <div class="card"><b>Pasan a la prueba individual (${s.formato_a.clasificados.length}):</b> <div class="chips">${s.formato_a.clasificados.map((x) => `<span class="chip">${x}</span>`).join('') || '<span class="muted">—</span>'}</div>
      <p class="small">${s.formato_a.requiere_f1 ? '<b>Más de ' + s.reglas.f1_umbral + ' clasificados: se hace el F1.</b>' : 'No se requiere F1 (no hay más de ' + s.reglas.f1_umbral + ').'}</p></div>`;
    if (needF1 || s.f1.listas) h += `<h3>2. Formato F1</h3>${s.jueces.map((j) => lista('F1', j)).join('')}${s.f1.finalistas ? `<div class="card"><b>Pasan a la etapa final:</b> <div class="chips">${s.f1.finalistas.map((x) => `<span class="chip">${x}</span>`).join('')}</div></div>` : ''}`;
    h += `<h3>3. Formato Comparación (opcional)</h3><p class="small muted">Regla: ${esc(s.reglas.comparacion_min_jueces)} jueces deben coincidir en al menos ${esc(s.reglas.comparacion_min_ejemplares)} ejemplares.</p>${s.jueces.map((j) => lista('COMPARACION', j)).join('')}
      ${s.comparacion ? `<div class="card">${s.comparacion.valida ? '<b>Hay comparación</b> entre: ' : '<b>No hay comparación válida.</b> Coinciden: '}<span class="chips">${s.comparacion.coinciden.map((x) => `<span class="chip">${x}</span>`).join('') || '<span class="muted">ninguno</span>'}</span></div>` : ''}`;
    h += `<h3>4. Formato F-2 · del 1.º al ${s.reglas.puestos_f2}.º</h3>${s.jueces.map((j) => lista('F2', j, true) + (val(j.judge_id).length ? `<div class="err">${val(j.judge_id).map((e) => `Puesto ${e.puesto}: ${e.error === 'repetido' ? 'ejemplar ' + e.ejemplar + ' repetido' : e.error === 'no_clasificado' ? 'el ' + e.ejemplar + ' no pasó el Formato A/F1' : 'número inválido'}`).join('<br>')}</div>` : '')).join('')}`;
    if (s.computo) {
      const C = s.computo;
      h += `<h3>5. Hoja de Cómputo</h3><div class="card tw"><table><thead><tr><th>Ejemplar</th>${s.jueces.map((j) => `<th class="n">Juez ${esc(j.letra || '')}</th>`).join('')}<th class="n">Total puntos</th><th class="n">Puesto propuesto</th></tr></thead><tbody>
        ${C.filas.map((f) => { const p = C.premiados.find((x) => x.ejemplar === f.ejemplar); return `<tr><td><b>${f.ejemplar}</b></td>${s.jueces.map((j) => `<td class="n">${f.puestos[j.judge_id]}</td>`).join('')}<td class="n"><b>${f.total}</b></td><td class="n">${p ? (p.puesto || 'empate') : '—'}</td></tr>`; }).join('')}
        </tbody></table><p class="small muted">Menos puntos = mejor puesto. Un ejemplar que un juez no ubicó cuenta como puesto ${C.puesto_fuera} (regla ${esc(s.reglas.puesto_fuera)}).</p></div>`;
      if (C.empates.length) h += `<div class="note"><b>Requiere desempate:</b> ${C.empates.map((g) => 'ejemplares ' + g.ejemplares.join(' y ') + ' con ' + g.total + ' puntos').join('; ')}. Los tres jueces resuelven el orden en un F-2 conjunto A-B-C.</div>${lista('DESEMPATE', null)}`;
      else if (card('DESEMPATE')) h += `<div class="ok">Desempate A-B-C registrado: ${ents(card('DESEMPATE')).join(', ')}.</div>`;
      const prop = C.premiados.map((x) => x.ejemplar);
      const ofi = s.oficial.length ? s.oficial.map((x) => x.numero_ejemplar) : prop;
      h += `<h3>6. Hoja de Resultados oficial</h3>`;
      if (cerrada) h += `<div class="card"><div class="chips">${s.oficial.map((x) => `<span class="chip hl">${x.puesto_oficial}.º ${x.numero_ejemplar}</span>`).join('')}</div></div>`;
      else h += `<div class="card"><p class="small">Orden propuesto por puntos: <b>${prop.join(' · ') || '—'}</b>. Escriba el resultado oficial de la Hoja de Resultados (del 1.º en adelante). Es la fuente de verdad: si no sigue el orden por puntos, la categoría queda en DISCREPANCIA con su motivo.</p>
        <div class="field"><label>Resultado oficial</label><input id="ofi" inputmode="numeric" value="${esc(C.empates.length ? '' : ofi.join(' '))}"></div>
        <div class="grid k2"><div class="field"><label>Motivo si hay discrepancia</label><select id="mot"><option value="">—</option><option value="comparacion">Comparación</option><option value="desempate">Desempate</option><option value="correccion_secretaria">Corrección de secretaría</option><option value="otro">Otro</option></select></div>
        <div class="field"><label>Nota</label><input id="mnota"></div></div><div id="ce" class="err" hidden></div><button class="btn" id="cerrar">Cerrar categoría</button></div>`;
    }
    h += `<h3>Video de la categoría</h3><div class="card row"><div class="f"><input id="vurl" placeholder="https://…" value="${esc(c.video_url || '')}"></div>${captures() ? '<button class="btn sec sm" id="vsave">Guardar enlace</button>' : ''}${c.video_url ? ` <a href="${esc(c.video_url)}" target="_blank" rel="noopener">Abrir video</a>` : ''}</div>`;
    if (cerrada && isAdmin()) h += `<p><button class="btn sec sm" id="reab">Reabrir categoría</button></p>`;
    main().innerHTML = h;
    main().querySelectorAll('button.save').forEach((b) => (b.onclick = async () => {
      const box = b.closest('.card'); const err = box.querySelector('.err'); err.hidden = true;
      const fd = new FormData();
      const datos = { tipo: b.dataset.tipo, judge_id: b.dataset.j || null, ejemplares: box.querySelector('.ein').value };
      box.querySelectorAll('.esp').forEach((x) => (datos[x.dataset.f] = x.value));
      fd.append('datos', JSON.stringify(datos));
      const f = box.querySelector('.eimg'); if (f && f.files[0]) fd.append('imagen', f.files[0]);
      b.disabled = true;
      try { renderCaptura(await call('POST', '/categorias/' + c.id + '/tarjetas', fd, true)); }
      catch (e) { b.disabled = false; err.innerHTML = errMsg(e) + (e.errores ? '<br>' + e.errores.map((x) => 'Puesto ' + x.puesto + ': ' + esc(x.error) + ' ' + esc(x.ejemplar || '')).join('<br>') : ''); err.hidden = false; }
    }));
    if ($('#cerrar')) $('#cerrar').onclick = async () => {
      $('#ce').hidden = true;
      try { renderCaptura(await POST('/categorias/' + c.id + '/cerrar', { oficial: $('#ofi').value, motivo: $('#mot').value, nota: $('#mnota').value })); }
      catch (e) { $('#ce').innerHTML = errMsg(e) + (e.casos && e.casos.length ? '<br>' + e.casos.map((x) => `El ${x.arriba} (${x.total_arriba} puntos) quedó por encima del ${x.abajo} (${x.total_abajo} puntos).`).join('<br>') : ''); $('#ce').hidden = false; }
    };
    if ($('#vsave')) $('#vsave').onclick = async () => { try { await PATCH('/categorias/' + c.id, { video_url: $('#vurl').value }); vCaptura(c.id); } catch (e) { alert(errMsg(e)); } };
    if ($('#reab')) $('#reab').onclick = async () => { if (!confirm('¿Reabrir la categoría? Sus resultados se recalculan al cerrarla de nuevo.')) return; await POST('/categorias/' + c.id + '/reabrir'); vCaptura(c.id); };
  }

  /* ── 5. Jueces y ficha ── */
  async function vJueces() {
    const [js, d] = await Promise.all([GET('/jueces'), GET('/panel')]);
    const st = new Map(d.jueces.map((x) => [x.judge_id, x]));
    const pend = js.flatMap((j) => j.alias.filter((a) => !a.confirmado).map((a) => ({ ...a, juez: j.nombre_canonico })));
    main().innerHTML = `<div class="row"><div><h2>${t('Jueces')}</h2><p class="subt">${js.length} jueces</p></div><div class="spacer"></div>${isAdmin() ? '<button class="btn" id="nj">Nuevo juez</button>' : ''}</div>
      ${pend.length ? `<div class="note"><b>Grafías pendientes de confirmar (${pend.length}).</b> Hoy cuentan para el juez indicado. Confírmelas o fusione los jueces si no son la misma persona.<br>${pend.map((a) => `${esc(a.alias)} → ${esc(a.juez)} ${isAdmin() ? `<button class="btn link conf" data-a="${a.id}">Confirmar</button>` : ''}`).join('<br>')}</div>` : ''}
      <div class="card tw"><table><thead><tr><th>Juez</th><th>Grafías encontradas</th><th class="n">DPE</th><th class="n">Premiados</th><th>Estado</th></tr></thead><tbody>
      ${js.map((j) => { const s = st.get(j.id) || {}; return `<tr class="cl" data-j="${j.id}"><td><b>${esc(j.nombre_canonico)}</b>${j.notas ? `<div class="small muted">${esc(j.notas)}</div>` : ''}</td><td class="small">${j.alias.map((a) => esc(a.alias) + (a.confirmado ? '' : ' <span class="pill e-REQUIERE_DESEMPATE">por confirmar</span>')).join('<br>')}</td><td class="n">${fmt(s.dpe, 3)}</td><td class="n">${fmt(s.ejemplares_premiados)}</td><td>${j.activo ? 'activo' : 'inactivo'}</td></tr>`; }).join('')}
      </tbody></table></div>`;
    bindRows(main());
    main().querySelectorAll('.conf').forEach((b) => (b.onclick = async (ev) => { ev.stopPropagation(); await PATCH('/alias/' + b.dataset.a, { confirmado: true }); vJueces(); }));
    if ($('#nj')) $('#nj').onclick = () => { modal(`<h2>Nuevo juez</h2><div id="je" class="err" hidden></div><div class="field"><label>Nombre</label><input id="jn"></div><div class="field"><label>Código (Formato A)</label><input id="jc"></div><button class="btn" id="js">Guardar</button>`); $('#js').onclick = async () => { try { await POST('/jueces', { nombre: $('#jn').value, codigo: $('#jc').value }); closeModal(); vJueces(); } catch (e) { $('#je').textContent = errMsg(e); $('#je').hidden = false; } }; };
  }
  async function vFicha(id, propia) {
    const f = propia ? await GET('/mi-ficha') : await GET('/jueces/' + id + '/ficha');
    const g = f.general || {};
    const all = propia ? [] : await GET('/jueces');
    let h = `${propia ? '' : `<p><a href="#jueces" class="btn link">← ${t('Jueces')}</a></p>`}<div class="row"><div><h2>${esc(f.juez.nombre_canonico)}</h2><p class="subt">${propia ? 'Sus indicadores personales. No se muestran los de otros jueces.' : 'Ficha del juez'}</p></div><div class="spacer"></div>
      ${propia ? '' : `<a class="btn sec" href="${API}/reportes/juez/${f.juez.id}.pdf">Informe PDF</a>${isAdmin() ? '<button class="btn sec" id="fus">Fusionar con otro juez</button>' : ''}`}</div>
      <div class="note">${esc(t('NOTA'))}</div>
      <div class="grid k4"><div class="card kpi"><b>${fmt(g.dpe, 3)}</b><span>DPE (desviación por premiado)</span></div><div class="card kpi"><b>${fmt(g.desviacion_total)}</b><span>Desviación total</span></div>
      <div class="card kpi"><b>${fmt(g.concordancia_exacta, 1)}${g.concordancia_exacta != null ? ' %' : ''}</b><span>Concordancia exacta</span></div><div class="card kpi"><b>${fmt(g.coincidencia_ganador, 1)}${g.coincidencia_ganador != null ? ' %' : ''}</b><span>Coincidencia del ganador</span></div></div>
      <div class="grid k3"><div class="card kpi"><b>${fmt(g.categorias)}</b><span>Categorías</span></div><div class="card kpi"><b>${fmt(g.ejemplares_premiados)}</b><span>Ejemplares premiados</span></div><div class="card kpi"><b>${fmt(g.ejemplares_juzgados)}</b><span>Ejemplares juzgados</span></div></div>
      <h3>DPE por andar</h3><div class="card tw"><table><thead><tr><th>Andar</th><th class="n">DPE</th><th class="n">Desviación</th><th class="n">Premiados</th><th class="n">Juzgados</th></tr></thead><tbody>${f.por_andar.map((a) => `<tr><td>${esc(a.seccion + ' ' + a.nombre)}</td><td class="n">${fmt(a.dpe, 3)}</td><td class="n">${fmt(a.desviacion_total)}</td><td class="n">${fmt(a.ejemplares_premiados)}</td><td class="n">${fmt(a.ejemplares_juzgados)}</td></tr>`).join('')}</tbody></table></div>
      <h3>Tendencia por exposición</h3><div class="card tw"><table><thead><tr><th>Exposición</th><th>Fecha</th><th class="n">DPE</th><th class="n">Desviación</th><th class="n">Premiados</th></tr></thead><tbody>${f.tendencia.map((x) => `<tr><td>${esc(x.nombre)}</td><td>${fecha(x.fecha)}</td><td class="n">${fmt(x.dpe, 3)}</td><td class="n">${fmt(x.desviacion_total)}</td><td class="n">${fmt(x.ejemplares_premiados)}</td></tr>`).join('')}</tbody></table></div>`;
    if (f.concordancia_colegas) h += `<h3>Concordancia con cada colega</h3><p class="small muted">Porcentaje de filas compartidas en que ambos dieron el mismo puesto.</p><div class="card tw"><table><thead><tr><th>Colega</th><th class="n">Filas compartidas</th><th class="n">Concordancia</th><th class="n">Diferencia media de puesto</th></tr></thead><tbody>${f.concordancia_colegas.map((c) => `<tr><td>${esc(c.nombre)}</td><td class="n">${c.filas_compartidas}</td><td class="n">${fmt(c.concordancia, 1)} %</td><td class="n">${fmt(c.diferencia_media)}</td></tr>`).join('')}</tbody></table></div>`;
    h += `<h3>Categorías con mayor desviación</h3><div class="card tw"><table><thead><tr><th>Exposición</th><th>Andar</th><th class="n">Cat.</th><th class="n">Desviación</th><th>Video</th></tr></thead><tbody>${f.categorias_mayor_desviacion.map((c) => `<tr><td>${propia ? esc(c.exposicion) : `<a href="#captura/${c.category_id}">${esc(c.exposicion)}</a>`}</td><td>${esc(c.gait_code)}</td><td class="n">${c.numero_categoria}</td><td class="n">${c.desviacion}</td><td>${c.video_url ? `<a href="${esc(c.video_url)}" target="_blank" rel="noopener">Ver</a>` : '—'}</td></tr>`).join('')}</tbody></table></div>`;
    main().innerHTML = h;
    if ($('#fus')) $('#fus').onclick = () => {
      modal(`<h2>Fusionar jueces</h2><p>Todas las filas, grafías y exposiciones de <b>${esc(f.juez.nombre_canonico)}</b> pasan al juez elegido, y este registro se elimina. Úselo solo si son la misma persona.</p>
        <div class="field"><label>Juez destino</label><select id="fd">${all.filter((x) => x.id !== f.juez.id).map((x) => `<option value="${x.id}">${esc(x.nombre_canonico)}</option>`).join('')}</select></div><div id="fe" class="err" hidden></div><button class="btn warn" id="fgo">Fusionar</button>`);
      $('#fgo').onclick = async () => { try { await POST('/jueces/' + f.juez.id + '/fusionar', { destino: $('#fd').value }); closeModal(); location.hash = '#juez/' + $('#fd').value; } catch (e) { $('#fe').textContent = errMsg(e); $('#fe').hidden = false; } };
    };
  }

  /* ── 6. Discrepancias ── */
  async function vDisc() {
    const d = await GET('/discrepancias');
    main().innerHTML = `<h2>${t('Discrepancias')}</h2><p class="subt">Categorías donde el resultado oficial no sigue el orden por puntos (un ejemplar con más puntos quedó por encima de uno con menos). ${d.length} categorías.</p>
      <div class="note">Los empates resueltos por desempate no aparecen aquí: el Excel no registra los desempates ni las comparaciones, y desde ahora se capturan en el sistema.</div>
      ${d.map((c) => `<div class="card"><div class="row"><div class="f"><b>${esc(c.exposicion)}</b> · ${esc(c.gait_code)} categoría ${c.numero_categoria}</div><span class="pill e-DISCREPANCIA">${esc(MOT[c.motivo_discrepancia] || c.motivo_discrepancia || 'motivo sin registrar')}</span><a class="btn link" href="#captura/${c.id}">Abrir</a></div>
        <div class="small">${c.casos.map((x) => `El ejemplar <b>${x.arriba}</b> (${x.total_arriba} puntos) quedó ${x.puesto_arriba}.º, por encima del <b>${x.abajo}</b> (${x.total_abajo} puntos), ${x.puesto_abajo}.º.`).join('<br>')}</div>
        ${captures() ? `<div class="row" style="margin-top:8px"><div class="f"><select class="mo" data-c="${c.id}"><option value="">Registrar motivo…</option>${Object.keys(MOT).map((k) => `<option value="${k}"${c.motivo_discrepancia === k ? ' selected' : ''}>${MOT[k]}</option>`).join('')}</select></div><div class="f" style="flex:2"><input class="no" data-c="${c.id}" placeholder="Nota" value="${esc(c.nota_discrepancia || '')}"></div><button class="btn sec sm gm" data-c="${c.id}">Guardar</button></div>` : ''}</div>`).join('') || '<div class="card muted">No hay discrepancias.</div>'}`;
    main().querySelectorAll('.gm').forEach((b) => (b.onclick = async () => {
      const id = b.dataset.c;
      await PATCH('/categorias/' + id, { motivo_discrepancia: main().querySelector(`.mo[data-c="${id}"]`).value || null, nota_discrepancia: main().querySelector(`.no[data-c="${id}"]`).value });
      vDisc();
    }));
  }

  /* ── 7. Importar ── */
  async function vImportar() {
    main().innerHTML = `<h2>${t('Importar Excel')}</h2><p class="subt">Archivo de desviaciones con el formato actual (una hoja por exposición). Las columnas DES. y SUMA se recalculan; las hojas TABLA DE DATOS se ignoran; una exposición ya importada (mismo nombre y fechas) no se repite.</p>
      <div class="card"><div class="field"><label>Archivo .xlsx</label><input type="file" id="xf" accept=".xlsx"></div><button class="btn" id="xp">Vista previa</button> <span class="muted small" id="xm"></span></div><div id="xr"></div>`;
    let file = null;
    $('#xp').onclick = async () => {
      file = $('#xf').files[0]; if (!file) return;
      $('#xm').textContent = 'Leyendo…';
      const fd = new FormData(); fd.append('archivo', file);
      try {
        const p = await call('POST', '/importar/vista-previa', fd, true); $('#xm').textContent = '';
        const nuevas = p.exposiciones.filter((x) => !x.ya_importada);
        const sum = (k) => nuevas.reduce((s, x) => s + x[k], 0);
        $('#xr').innerHTML = `<div class="grid k4"><div class="card kpi"><b>${p.exposiciones.length}</b><span>Exposiciones en el archivo</span></div><div class="card kpi"><b>${nuevas.length}</b><span>Nuevas</span></div><div class="card kpi"><b>${sum('categorias')}</b><span>Categorías nuevas</span></div><div class="card kpi"><b>${sum('filas')}</b><span>Filas de premiados</span></div></div>
          ${p.jueces_desconocidos.length ? `<div class="note"><b>Nombres de juez no reconocidos:</b> ${p.jueces_desconocidos.map(esc).join(', ')}. Se crearán como jueces nuevos pendientes de confirmar.</div>` : '<div class="ok">Todos los nombres de juez se reconocen.</div>'}
          ${p.alias_pendientes.length ? `<div class="note"><b>Grafías pendientes de confirmar:</b><br>${p.alias_pendientes.map((a) => esc(a.alias) + ' → ' + esc(a.juez)).join('<br>')}</div>` : ''}
          ${p.duplicadas.length ? `<div class="note">Hojas repetidas en el archivo (no se importan dos veces): ${p.duplicadas.map(esc).join(', ')}</div>` : ''}
          <div class="card tw"><table><thead><tr><th>Hoja</th><th>Exposición</th><th>Fechas</th><th class="n">Cat.</th><th class="n">Filas</th><th class="n">JUZ</th><th class="n">Discrep.</th><th>Avisos</th><th></th></tr></thead><tbody>
          ${p.exposiciones.map((x) => `<tr><td>${esc(x.hoja)}</td><td>${esc(x.nombre)}</td><td class="small">${esc(x.texto_fechas || '')}${x.inicio ? '' : ' <span class="pill e-REQUIERE_DESEMPATE">fecha sin leer</span>'}</td><td class="n">${x.categorias}</td><td class="n">${x.filas}</td><td class="n">${x.juzgados}</td><td class="n">${x.discrepancias}</td><td class="small">${x.avisos.map((a) => esc(a.aviso.replace(/_/g, ' ')) + (a.valor ? ' (' + a.valor + ', fila ' + a.fila + ')' : a.fila ? ' (fila ' + a.fila + ')' : '')).join('<br>')}</td><td>${x.ya_importada ? '<span class="pill e-CERRADA">ya importada</span>' : ''}</td></tr>`).join('')}
          </tbody></table></div>${nuevas.length ? '<button class="btn" id="xc">Confirmar importación</button>' : ''} <span id="xcm" class="muted small"></span>`;
        if ($('#xc')) $('#xc').onclick = async () => {
          $('#xc').disabled = true; $('#xcm').textContent = 'Importando…';
          const fd2 = new FormData(); fd2.append('archivo', file);
          try { const r = await call('POST', '/importar/confirmar', fd2, true); $('#xcm').textContent = ''; $('#xr').insertAdjacentHTML('afterbegin', `<div class="ok">Importadas ${r.importadas.length} exposiciones, ${r.categorias} categorías, ${r.filas} filas.${r.saltadas.length ? ' Ya existían: ' + r.saltadas.map(esc).join(', ') : ''}</div>`); }
          catch (e) { $('#xcm').textContent = errMsg(e); $('#xc').disabled = false; }
        };
      } catch (e) { $('#xm').textContent = errMsg(e); }
    };
  }

  /* ── 8. Reportes ── */
  async function vReportes() {
    const ex = await GET('/exposiciones');
    main().innerHTML = `<h2>${t('Reportes')}</h2><p class="subt">Exportaciones en Excel y PDF. Las cifras son las mismas del panel.</p>
      <div class="card"><h3 style="margin-top:0">TABLA DE DATOS</h3><p class="small muted">GENERAL y una hoja por andar: juez, desviación, premiados, juzgados, DPE, concordancia y coincidencia del ganador.</p>
      <div class="row"><div class="f"><label>Exposición</label><select id="rE"><option value="">Toda la temporada</option>${ex.map((x) => `<option value="${x.id}">${esc(x.nombre)}</option>`).join('')}</select></div><button class="btn" id="rT">Descargar Excel</button></div></div>
      <div class="card"><h3 style="margin-top:0">Planilla de desviaciones por exposición</h3><div class="row"><div class="f"><select id="rP">${ex.map((x) => `<option value="${x.id}">${esc(x.nombre)}</option>`).join('')}</select></div><button class="btn" id="rPb">Descargar Excel</button></div></div>
      <div class="card"><h3 style="margin-top:0">Informe por juez (PDF)</h3><p class="small muted">Desde la ficha de cada juez: botón «Informe PDF».</p><a class="btn sec" href="#jueces">Ir a jueces</a></div>`;
    $('#rT').onclick = () => { const e = $('#rE').value; location.href = API + '/reportes/tabla-de-datos.xlsx' + (e ? '?exposicion=' + e : ''); };
    $('#rPb').onclick = () => { location.href = API + '/reportes/planilla/' + $('#rP').value + '.xlsx'; };
  }

  /* ── Usuarios y ajustes ── */
  async function vUsuarios() {
    const [us, js] = await Promise.all([GET('/usuarios'), GET('/jueces')]);
    main().innerHTML = `<div class="row"><div><h2>${t('Usuarios')}</h2><p class="subt">La evaluación de jueces es información sensible: un juez solo ve sus propios indicadores.</p></div><div class="spacer"></div><button class="btn" id="nu">Nuevo usuario</button></div>
      <div class="card tw"><table><thead><tr><th>Correo</th><th>Rol</th><th>Juez</th><th>Último ingreso</th><th></th></tr></thead><tbody>
      ${us.map((u) => `<tr><td>${esc(u.email)}${u.name ? `<div class="small muted">${esc(u.name)}</div>` : ''}</td><td>${esc(u.role)}${u.must_change ? ' <span class="pill e-CAPTURA">clave temporal</span>' : ''}${u.auth_pasofino ? ' <span class="pill e-CERRADA">clave de Paso Fino</span>' : ''}${u.active ? '' : ' <span class="pill e-DISCREPANCIA">inactivo</span>'}</td><td>${esc(u.juez || '')}</td><td>${u.last_login ? fecha(u.last_login) : '—'}</td>
        <td>${u.role !== 'superadmin' && u.id !== ME.user.id ? `${u.auth_pasofino ? '' : `<button class="btn link rs" data-u="${u.id}">Restablecer clave</button>`}<button class="btn link ac" data-u="${u.id}" data-a="${u.active ? 0 : 1}">${u.active ? 'Desactivar' : 'Activar'}</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
    main().querySelectorAll('.rs').forEach((b) => (b.onclick = async () => { const r = await PATCH('/usuarios/' + b.dataset.u, { reset_password: true }); modal(`<h2>Contraseña temporal</h2><p>Entréguela a la persona; se le pedirá cambiarla al entrar. No se vuelve a mostrar.</p><p class="chip" style="font-size:18px">${esc(r.temp_password)}</p>`); }));
    main().querySelectorAll('.ac').forEach((b) => (b.onclick = async () => { await PATCH('/usuarios/' + b.dataset.u, { active: b.dataset.a === '1' }); vUsuarios(); }));
    $('#nu').onclick = () => {
      modal(`<h2>Nuevo usuario</h2><div id="ue" class="err" hidden></div><div class="field"><label>Correo</label><input id="ue1" type="email"></div><div class="field"><label>Nombre</label><input id="un"></div>
        <div class="field"><label>Rol</label><select id="ur">${role() === 'superadmin' ? '<option value="admin">Admin Fedequinas</option>' : ''}<option value="digitador">Digitador (captura)</option><option value="auditor">Auditor (solo lectura)</option><option value="juez">Juez (solo sus indicadores)</option></select></div>
        <label style="display:flex;gap:8px;align-items:center;margin:0 0 12px;font-weight:600"><input type="checkbox" id="upf" style="width:auto;min-height:0"> Usa la misma contraseña de Paso Fino</label><p class="small muted" style="margin:-6px 0 12px">Entra con el correo y la contraseña de su cuenta en pasofino.app. Aquí no se guarda ninguna contraseña.</p><div class="field" id="ujw" hidden><label>Juez</label><select id="uj">${js.map((j) => `<option value="${j.id}">${esc(j.nombre_canonico)}</option>`).join('')}</select></div><button class="btn" id="us">Crear</button>`);
      $('#ur').onchange = () => { $('#ujw').hidden = $('#ur').value !== 'juez'; };
      $('#us').onclick = async () => { try { const r = await POST('/usuarios', { email: $('#ue1').value, name: $('#un').value, role: $('#ur').value, judge_id: $('#uj').value, pasofino: $('#upf').checked }); modal(r.auth_pasofino ? `<h2>Usuario creado</h2><p>${esc(r.email)} · ${esc(r.role)}</p><p>Entra con la misma contraseña que usa en Paso Fino.</p>` : `<h2>Usuario creado</h2><p>${esc(r.email)} · ${esc(r.role)}</p><p>Contraseña temporal (se muestra una sola vez):</p><p class="chip" style="font-size:18px">${esc(r.temp_password)}</p>`); vUsuarios(); } catch (e) { $('#ue').textContent = errMsg(e); $('#ue').hidden = false; } };
    };
  }
  async function vAjustes() {
    const a = await GET('/ajustes'); const r = a.reglas;
    const ro = !isAdmin();
    main().innerHTML = `<h2>${t('Ajustes')}</h2><p class="subt">Reglas configurables del cálculo. Cambiarlas aplica a lo que se capture desde ahora; lo importado conserva los puestos del Excel.</p><div class="card"><div id="ae" class="err" hidden></div><div id="ao" class="ok" hidden>Guardado.</div>
      <div class="grid k2"><div class="field"><label>Puesto de un premiado que el juez no ubicó (convención actual: n+1)</label><input id="a1" value="${esc(r.puesto_fuera)}" ${ro ? 'disabled' : ''}></div>
      <div class="field"><label>Puestos del F-2</label><input id="a2" type="number" value="${esc(r.puestos_f2)}" ${ro ? 'disabled' : ''}></div>
      <div class="field"><label>Comparación: jueces que deben coincidir</label><input id="a3" type="number" value="${esc(r.comparacion_min_jueces)}" ${ro ? 'disabled' : ''}></div>
      <div class="field"><label>Comparación: ejemplares que deben coincidir</label><input id="a4" type="number" value="${esc(r.comparacion_min_ejemplares)}" ${ro ? 'disabled' : ''}></div>
      <div class="field"><label>F1 obligatorio con más de</label><input id="a5" type="number" value="${esc(r.f1_umbral)}" ${ro ? 'disabled' : ''}></div>
      <div class="field"><label>Significado de MJ</label><input id="a6" value="${esc(r.mj_significado)}" ${ro ? 'disabled' : ''}></div></div>
      ${ro ? '' : '<button class="btn" id="as">Guardar</button>'}</div>`;
    if ($('#as')) $('#as').onclick = async () => {
      $('#ae').hidden = true; $('#ao').hidden = true;
      try { await PUT('/ajustes', { puesto_fuera: $('#a1').value, puestos_f2: $('#a2').value, comparacion_min_jueces: $('#a3').value, comparacion_min_ejemplares: $('#a4').value, f1_umbral: $('#a5').value, mj_significado: $('#a6').value }); $('#ao').hidden = false; }
      catch (e) { $('#ae').textContent = errMsg(e); $('#ae').hidden = false; }
    };
  }

  applyLang();
  boot();
})();
