'use strict';
/**
 * NeoHaul SIT. Desde la raíz del repo:
 *   node -e "require('dotenv').config();require('./verticals/neohaul/sit.js')"
 * Sin llaves externas (ANTHROPIC_API_KEY se borra: la lectura del ticket corre
 * por el camino manual). Usa la base de .env con dos empresas desechables
 * sit-nh-*, borradas al final. Ataca las reglas: importes que el navegador no
 * puede fijar, aislamiento entre empresas, rol de solo lectura, viajes bloqueados
 * dentro de una estimación, IVA/retención exactos, reparto de diésel al centavo,
 * camión sin costos que no muestra ganancia.
 * NO cubre: el ingreso del dueño contra la tabla users del CRM, la lectura real
 * del ticket con el modelo, el navegador.
 */
delete process.env.ANTHROPIC_API_KEY;
process.env.NEOHAUL_JWT_SECRET = process.env.NEOHAUL_JWT_SECRET || 'sit-only-secret-' + Date.now();
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const bcrypt = require('bcryptjs');
const M = require('./src/money');
const router = require('./src/index');
const db = require('./src/db');

let pass = 0, fail = 0; const fails = [];
function ok(name, cond, extra) { if (cond) pass++; else { fail++; fails.push(name + (extra ? ' — ' + extra : '')); } console.log((cond ? '  ✓ ' : '  ✗ ') + name); }

const app = express(); app.use('/neohaul', router);
const server = http.createServer(app);
let base;
function req(method, p, { body, cookie, header = true, raw } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (header) headers['X-NeoHaul'] = '1';
    if (cookie) headers.Cookie = cookie;
    let data = null;
    if (raw) { data = raw.body; headers['Content-Type'] = raw.type; }
    else if (body !== undefined) { data = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(base + '/neohaul/api/v1' + p, { method, headers }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks); let json = null; try { json = JSON.parse(buf.toString()); } catch (_) {}
        const sc = res.headers['set-cookie']; const ck = sc ? sc[0].split(';')[0] : null;
        resolve({ status: res.statusCode, json, buf, headers: res.headers, cookie: ck });
      });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
function multipart(fields, fileField, file) {
  const b = '----sit' + Date.now(); const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${b}--\r\n`));
  return { body: Buffer.concat(parts), type: 'multipart/form-data; boundary=' + b };
}
const sel = (sql, r) => db.query(sql, { replacements: r, type: db.QueryTypes.SELECT });
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

(async () => {
  const STAMP = Date.now();
  const tenants = [];
  try {
    await router.ready;
    await new Promise((r) => server.listen(0, r));
    base = 'http://127.0.0.1:' + server.address().port;

    console.log('\nDinero (money.js)');
    ok('218.46 t x $22 = $4,806.12 (Excel PLANTA SANT)', M.importe(218.46, 22) === 4806.12);
    const ft = M.facturaTotals(6500, true);
    ok('$6,500 + IVA 16% - ret 4% = $7,280 (FOR-FYC-01)', ft.total === 7280 && ft.iva === 1040 && ft.retencion === 260);
    ok('sin retención: solo IVA', M.facturaTotals(100, false).total === 116);
    const rp = M.reparto(1000, [{ truck_id: 1, km: 1 }, { truck_id: 2, km: 1 }, { truck_id: 3, km: 1 }]);
    ok('reparto por km suma exacto al centavo', M.toCents(M.sum(rp.map((x) => x.monto))) === 100000);
    ok('reparto sin km no inventa nada', M.reparto(1000, []) === null && M.reparto(1000, [{ truck_id: 1, km: 0 }]) === null);
    ok('comisión 8% de $3,000 = $240', M.comision(3000, 8) === 240);
    ok('comisión fuera de rango se rechaza', M.comision(3000, 20) === null);
    ok('lunes de la semana', M.lunes('2026-11-15') === '2026-11-09' && M.lunes('2026-02-30') === null);

    console.log('\nEstructura');
    const srcDir = path.join(__dirname, 'src');
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'));
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const code = Object.fromEntries(files.map((f) => [f, strip(fs.readFileSync(path.join(srcDir, f), 'utf8'))]));
    ok('docs.js (lectores) no toca base de datos ni red', !/require\('\.\/db'\)|sequelize|https?\.request|fetch\(/.test(code['docs.js']));
    const deck = fs.readFileSync(path.join(__dirname, 'public', 'presentacion.html'), 'utf8');
    const narr = eval('(' + deck.slice(deck.indexOf('var NARR = ') + 11, deck.indexOf('];', deck.indexOf('var NARR = ')) + 1) + ')');
    const imgs = [...deck.matchAll(/src="\/neohaul\/(presentacion\/[^"]+)"/g)].map((m) => m[1]);
    ok('guía narrada: una narración por lámina, bajo el tope de la voz, cada captura existe', (deck.match(/class="slide/g) || []).length === narr.length && narr.every((n) => n.length < 2000) && imgs.length > 15 && imgs.every((s) => fs.existsSync(path.join(__dirname, 'public', s))));
    ok('solo llm.js (tickets) y dalia.js llegan a un modelo', files.filter((f) => /@anthropic-ai\/sdk/.test(code[f])).sort().join() === 'dalia.js,llm.js');
    ok('ningún transporte de mensajes en el vertical', !files.some((f) => /twilio|sendgrid|nodemailer|graph\.facebook|messages\.create\(\s*\{\s*to/i.test(code[f])));
    ok('el servidor no lee importe/subtotal/total del cuerpo', !/body\.(importe|subtotal|total|iva|retencion|precio_unitario)\b/.test(code['index.js'].replace(/b\.precio_unitario/g, 'PU_SUELTA')) && !/b\.(importe|subtotal|iva|retencion)\b/.test(code['index.js']));
    ok('el tenant nunca sale del cuerpo', !/body\.tenant_id|b\.tenant_id/.test(code['index.js']));
    ok('el lector no calcula importes', !/importe/.test(code['llm.js']));

    console.log('\nDocumentos reales (lectores puros, 10-nov-2026)');
    const D = require('./src/docs');
    // Mismos campos y formas que el vale HTR No. 41971; valores inventados (el repo es público).
    const vale = { vale_no: '90001', folio: '70001', pedido: '70001', fecha: '28/09/2026', hora: '10:43', fecha_escrita: '28-07-26', placas: 'XX0224B', placas_escritas: 'XXO224B',
      cliente: 'S I C T', producto: 'MARSHALL 3-4', destino: 'N-16', operador: 'Juan Prueba', temperatura: '175 Gr', transportista: 'GRUPO NEOHAUL',
      peso_bruto: '30570 kg', peso_tara: '9500 kg TARA MANUAL', peso_neto: '21070 kg', legible: 'si' };
    const cv = D.cleanOcr(vale);
    ok('neto 21,070 kg = 21.07 t, dicho como conversión', cv.toneladas === 21.07 && cv.origen_toneladas === 'kg_a_t');
    ok('fecha: la impresa por la báscula, y avisa que la escrita a mano difiere', cv.fecha === '2026-09-28' && cv.avisos.includes('fecha_escrita_distinta'));
    ok('avisa tara manual', cv.avisos.includes('tara_manual'));
    ok('O/0 en placas no cuenta como placas distintas', !cv.avisos.includes('placas_distintas'));
    ok('vale No. y folio de báscula por separado', cv.vale_no === '90001' && cv.ticket_no === '70001');
    ok('limpiar su propia salida da lo mismo (se guarda en ocr)', JSON.stringify(D.cleanOcr(cv)) === JSON.stringify(cv));
    ok('bruto - tara distinto del neto = aviso', D.cleanOcr({ ...vale, peso_neto: '20000 kg' }).avisos.includes('neto_no_cuadra'));
    ok('un número sin unidad no se interpreta como peso', D.cleanOcr({ peso_neto: '21070' }).toneladas === null);
    ok('peso absurdo no pasa', D.cleanOcr({ peso_neto: '210700 kg' }).toneladas === null);
    ok('otro transportista = aviso', D.cleanOcr({ transportista: 'OTRA SA' }).avisos.includes('otro_transportista'));
    const sg = D.sugerir(cv, { trucks: [{ id: 7, placas: 'XX-0224-B' }, { id: 8, placas: 'ZZ1' }], obras: [{ id: 3, nombre: 'SICT N16', clave: 'N16' }, { id: 4, nombre: 'SICT N18', clave: 'N18' }],
      drivers: [{ id: 5, nombre: 'Juan Prueba López' }, { id: 6, nombre: 'Pedro Otro' }] });
    ok('sugiere camión por placas, obra por destino N-16 y chofer por nombre', sg.truck_id === 7 && sg.obra_id === 3 && sg.driver_id === 5, JSON.stringify(sg));
    ok('dos camiones con las mismas placas = no sugiere ninguno', D.sugerir(cv, { trucks: [{ id: 1, placas: 'XX0224B' }, { id: 2, placas: 'XXO224B' }] }).truck_id === null);
    const casos = ['8136414177', '+1 813 641 4177', '+52 1 81 1234 5678', '5218112345678', '528112345678', '123', '', '+44 20 7946 0958'];
    ok('WhatsApp: 10 dígitos = México; +1 = EE. UU.', D.waNumero('8136414177') === '528136414177' && D.waNumero('+1 813 641 4177') === '18136414177' && D.waNumero('+52 1 81 1234 5678') === '528112345678' && D.waNumero('123') === null);
    const appSrc = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const fnSrc = (appSrc.match(/function waNumero\(tel\) \{[\s\S]*?\n  \}/) || [])[0];
    const waCliente = fnSrc && new Function(fnSrc + '; return waNumero;')();
    ok('la pantalla y el servidor arman el mismo número de WhatsApp', !!waCliente && casos.every((c) => waCliente(c) === D.waNumero(c)), String(casos.map((c) => waCliente && waCliente(c))));
    const sch = require('./src/schema');
    const esc4500 = sch.TARIFAS.find((t) => t[1] === 'escombro'), b4400 = sch.TARIFAS.find((t) => t[5] === 4400);
    ok('tarifas confirmadas por NeoHaul: escombro $4,500/viaje, bacheo $4,400/viaje', esc4500[4] === 'viaje' && esc4500[5] === 4500 && !esc4500[6] && b4400[4] === 'viaje' && !b4400[6]);

    console.log('\nPreparación');
    const mkTenant = async (slug) => { const [[t]] = await db.query("INSERT INTO nh_tenants (name,slug) VALUES (:n,:s) RETURNING id", { replacements: { n: 'SIT ' + slug, s: slug } }); tenants.push(t.id); return t.id; };
    const A = await mkTenant('sit-nh-a-' + STAMP), B = await mkTenant('sit-nh-b-' + STAMP);
    const hash = await bcrypt.hash('sit-password-123', 4);
    const mkUser = async (t, role) => {
      const email = `sit-nh-${role}-${t}-${STAMP}@example.test`;
      await db.query('INSERT INTO nh_users (tenant_id,email,name,role,password_hash,must_change) VALUES (:t,:e,:n,:r,:h,FALSE)', { replacements: { t, e: email, n: role, r: role, h: hash } });
      return (await req('POST', '/auth/login', { body: { email, password: 'sit-password-123' } })).cookie;
    };
    const dirA = await mkUser(A, 'director'), capA = await mkUser(A, 'capturista'), conA = await mkUser(A, 'contador'), dirB = await mkUser(B, 'director');
    ok('sesiones iniciadas', !!(dirA && capA && conA && dirB));
    const tempUser = `sit-nh-temp-${STAMP}@example.test`;
    await db.query('INSERT INTO nh_users (tenant_id,email,role,password_hash,must_change) VALUES (:t,:e,\'capturista\',:h,TRUE)', { replacements: { t: A, e: tempUser, h: hash } });
    const tmp = (await req('POST', '/auth/login', { body: { email: tempUser, password: 'sit-password-123' } })).cookie;
    ok('contraseña temporal bloquea todo lo demás', (await req('GET', '/viajes', { cookie: tmp })).status === 403);

    const cl = (await req('POST', '/clients', { cookie: dirA, body: { nombre: 'HTR SIT' } })).json;
    const obra = (await req('POST', '/obras', { cookie: dirA, body: { client_id: cl.id, nombre: 'Obra SIT', ingeniero: 'Ing. SIT', ingeniero_tel: '8112345678' } })).json;
    const tar22 = (await req('POST', '/tarifas', { cookie: dirA, body: { nombre: 'Internos SIT', unidad: 'tonelada', precio: 22 } })).json;
    const drv = (await req('POST', '/drivers', { cookie: dirA, body: { nombre: 'Chofer SIT', empresa: 'NeoHaul', puesto: 'chofer', salario_semanal: 2000 } })).json;
    const t1 = (await req('POST', '/trucks', { cookie: dirA, body: { empresa: 'NeoHaul', unidad: 'SIT T-01', chofer_id: drv.id } })).json;
    const t2 = (await req('POST', '/trucks', { cookie: dirA, body: { empresa: 'NeoHaul', unidad: 'SIT T-02' } })).json;
    const t3 = (await req('POST', '/trucks', { cookie: dirA, body: { empresa: 'TTS', unidad: 'SIT TTS-01' } })).json;
    ok('catálogos creados', !!(obra.id && tar22.id && drv.id && t1.id && t2.id && t3.id));
    ok('NeoHaul = propio, TTS no', t1.propio === true && t3.propio === false);
    const clB = (await req('POST', '/clients', { cookie: dirB, body: { nombre: 'Cliente B' } })).json;
    const obraB = (await req('POST', '/obras', { cookie: dirB, body: { client_id: clB.id, nombre: 'Obra B' } })).json;

    console.log('\nPermisos y aislamiento');
    ok('sin el encabezado X-NeoHaul = 403', (await req('POST', '/viajes', { cookie: capA, header: false, body: {} })).status === 403);
    ok('contador no escribe', (await req('POST', '/gastos', { cookie: conA, body: { fecha: '2026-11-09', proveedor: 'X', total: 10 } })).status === 403);
    ok('contador sí lee', (await req('GET', '/viajes', { cookie: conA })).status === 200);
    ok('capturista no ve usuarios (404)', (await req('GET', '/usuarios', { cookie: capA })).status === 404);
    ok('obra de otra empresa no existe para B', (await req('PATCH', '/obras/' + obra.id, { cookie: dirB, body: { nombre: 'robada' } })).status === 404);
    ok('obra de A no se puede usar desde B', (await req('POST', '/viajes', { cookie: dirB, body: { fecha: '2026-11-09', obra_id: obra.id, tarifa_id: tar22.id, cantidad: 1 } })).status === 404);
    ok('cliente de B no se liga a obra de A', (await req('POST', '/obras', { cookie: dirA, body: { client_id: clB.id, nombre: 'mezcla' } })).status === 404);

    console.log('\nViajes');
    const fecha = '2026-11-03';
    const v1 = await req('POST', '/viajes', { cookie: capA, body: { fecha, obra_id: obra.id, tarifa_id: tar22.id, truck_id: t1.id, driver_id: drv.id, ticket_no: 'T-100', cantidad: 218.46, importe: 1, precio_unitario: 999, subtotal: 5 } });
    ok('importe calculado por el servidor = $4,806.12', v1.status === 201 && near(v1.json.importe, 4806.12) && near(v1.json.precio_unitario, 22), JSON.stringify(v1.json));
    ok('nace capturado, no confirmado', v1.json.estado === 'capturado');
    ok('ticket duplicado con la misma tarifa = 409', (await req('POST', '/viajes', { cookie: capA, body: { fecha, obra_id: obra.id, tarifa_id: tar22.id, ticket_no: 'T-100', cantidad: 5 } })).status === 409);
    ok('cantidad inválida = 400', (await req('POST', '/viajes', { cookie: capA, body: { fecha, obra_id: obra.id, tarifa_id: tar22.id, cantidad: -3 } })).status === 400);
    ok('B no ve los viajes de A', ((await req('GET', `/viajes?desde=2026-11-02&hasta=2026-11-08`, { cookie: dirB })).json || []).length === 0);
    ok('B no edita un viaje de A', (await req('PATCH', '/viajes/' + v1.json.id, { cookie: dirB, body: { cantidad: 1 } })).status === 404);
    const v2 = (await req('POST', '/viajes', { cookie: capA, body: { fecha: '2026-11-04', obra_id: obra.id, tarifa_id: tar22.id, truck_id: t1.id, driver_id: drv.id, ticket_no: 'T-101', cantidad: 20, confirmar: true } })).json;
    ok('guardar y confirmar', v2.estado === 'confirmado' && near(v2.importe, 440));
    ok('cambiar la tarifa no mueve viajes ya capturados', (await req('PATCH', '/tarifas/' + tar22.id, { cookie: dirA, body: { precio: 30 } })).status === 200
      && near((await sel('SELECT importe FROM nh_viajes WHERE id=:id', { id: v1.json.id }))[0].importe, 4806.12));
    await req('PATCH', '/tarifas/' + tar22.id, { cookie: dirA, body: { precio: 22 } });
    ok('la capturista no cambia el precio de una tarifa', (await req('PATCH', '/tarifas/' + tar22.id, { cookie: capA, body: { precio: 999999 } })).status === 403);
    ok('el cambio de precio queda en la bitácora con antes y después', (await sel("SELECT detail FROM nh_activity WHERE tenant_id=:t AND action='tarifas_updated' ORDER BY id DESC LIMIT 1", { t: A }))[0].detail.includes('$30.00 -> $22.00'));

    const est0 = await req('POST', '/estimaciones', { cookie: capA, body: { obra_id: obra.id, desde: '2026-11-03', hasta: '2026-11-03' } });
    ok('un viaje capturado sin confirmar no entra a la estimación (409)', est0.status === 409 && est0.json.capturados_sin_confirmar === 1, JSON.stringify(est0.json));
    ok('confirmar seleccionados', (await req('POST', '/viajes/confirmar', { cookie: capA, body: { ids: [v1.json.id] } })).json.confirmados === 1);

    console.log('\nLectura de ticket (sin llave = captura manual)');
    const jpg = await require('sharp')({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
    const n0 = (await sel('SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t', { t: A }))[0].n;
    const lt = await req('POST', '/viajes/leer-ticket', { cookie: capA, raw: multipart({}, 'foto', { name: 't.jpg', type: 'image/jpeg', data: jpg }) });
    ok('la foto se guarda y vuelve una propuesta vacía', lt.status === 200 && lt.json.leido_por === 'captura_manual' && lt.json.propuesta === null && lt.json.file_id);
    ok('leer un ticket no crea ningún viaje', (await sel('SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t', { t: A }))[0].n === n0);
    ok('B no abre la foto de A', (await req('GET', '/files/' + lt.json.file_id, { cookie: dirB })).status === 404);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)]);
    ok('HEIC se rechaza con el arreglo', (await req('POST', '/viajes/leer-ticket', { cookie: capA, raw: multipart({}, 'foto', { name: 'a.heic', type: 'image/heic', data: heic }) })).json.error === 'heic');
    ok('un archivo que dice ser foto y no lo es se rechaza', (await req('POST', '/viajes/leer-ticket', { cookie: capA, raw: multipart({}, 'foto', { name: 'x.jpg', type: 'image/jpeg', data: Buffer.from('<html>hola</html> no soy foto') }) })).status === 415);

    console.log('\nImportar Excel de planta');
    const csv = 'Fecha,Ticket,Toneladas\n05/11/2026,T-200,10.5\n06/11/2026,T-201,abc\n2026-11-06,T-100,4\n';
    const im = await req('POST', '/viajes/importar', { cookie: capA, raw: multipart({ obra_id: obra.id, tarifa_id: tar22.id }, 'archivo', { name: 'p.csv', type: 'text/csv', data: Buffer.from(csv) }) });
    ok('cada renglón recibe resultado (1 creado, 2 rechazados)', im.status === 200 && im.json.creados === 1 && im.json.rechazados === 2, JSON.stringify(im.json));
    ok('el duplicado se nombra como tal', im.json.resultados.some((r) => r.motivo === 'ticket_duplicado'));
    ok('fecha 05/11/2026 se lee como 5 de noviembre (día/mes)', (await sel("SELECT to_char(fecha,'YYYY-MM-DD') AS f FROM nh_viajes WHERE tenant_id=:t AND ticket_no='T-200'", { t: A }))[0].f === '2026-11-05');

    await db.query("UPDATE nh_trucks SET placas='SX-01-00-A' WHERE id=:id AND tenant_id=:t", { replacements: { id: t1.id, t: A } });
    const csvP = 'Fecha,Ticket,Placas,Toneladas\n07/11/2026,T-300,sx 01 00 a,9\n07/11/2026,T-301,ZZ-99-99-Z,8\nTotal,,,17\n';
    const imP = await req('POST', '/viajes/importar', { cookie: capA, raw: multipart({ obra_id: obra.id, tarifa_id: tar22.id }, 'archivo', { name: 'pl.csv', type: 'text/csv', data: Buffer.from(csvP) }) });
    const vP = await sel("SELECT ticket_no, truck_id, driver_id FROM nh_viajes WHERE tenant_id=:t AND ticket_no IN ('T-300','T-301') ORDER BY ticket_no", { t: A });
    ok('con columna Placas cada viaje va a su camión y su chofer; el renglón Total se ignora', imP.json.creados === 2 && imP.json.rechazados === 0 && vP[0].truck_id === t1.id && vP[0].driver_id === drv.id, JSON.stringify(imP.json));
    ok('una placa que no es de la empresa no se adivina: sin camión y con aviso', vP[1].truck_id === null && imP.json.resultados.some((r) => r.aviso === 'placa_desconocida'));
    const imB = await req('POST', '/viajes/importar', { cookie: dirB, raw: multipart({ obra_id: obra.id, tarifa_id: tar22.id }, 'archivo', { name: 'pl.csv', type: 'text/csv', data: Buffer.from(csvP) }) });
    ok('otra empresa no puede importar a la obra de A', imB.status === 404);
    const xls = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]);
    ok('un .xls binario se rechaza (solo .xlsx o CSV)', (await req('POST', '/viajes/importar', { cookie: capA, raw: multipart({ obra_id: obra.id, tarifa_id: tar22.id }, 'archivo', { name: 'a.xls', type: 'application/vnd.ms-excel', data: xls }) })).json.error === 'usa_excel_o_csv');
    ok('el parser corre en un hilo aparte', /new Worker\(/.test(fs.readFileSync(path.join(__dirname, 'src', 'index.js'), 'utf8')) && !/require\('xlsx'\)\.read|XLSX\.read/.test(fs.readFileSync(path.join(__dirname, 'src', 'index.js'), 'utf8').split('/estimaciones/:id/excel')[0]));

    console.log('\nEstimación');
    const est = await req('POST', '/estimaciones', { cookie: capA, body: { obra_id: obra.id, desde: '2026-11-02', hasta: '2026-11-08' } });
    ok('arma solo los confirmados: 2 viajes, $5,246.12', est.status === 201 && est.json.viajes === 2 && near(est.json.subtotal, 5246.12), JSON.stringify(est.json));
    ok('un viaje en estimación no se edita', (await req('PATCH', '/viajes/' + v1.json.id, { cookie: capA, body: { cantidad: 1 } })).status === 409);
    ok('ni se borra', (await req('DELETE', '/viajes/' + v1.json.id, { cookie: capA })).status === 409);
    ok('ni entra a una segunda estimación', (await req('POST', '/estimaciones', { cookie: capA, body: { obra_id: obra.id, desde: '2026-11-02', hasta: '2026-11-08' } })).status === 409);
    ok('Excel de la estimación', (await req('GET', `/estimaciones/${est.json.id}/excel`, { cookie: conA })).buf.slice(0, 2).toString() === 'PK');
    ok('B no ve la estimación de A', (await req('GET', '/estimaciones/' + est.json.id, { cookie: dirB })).status === 404);
    ok('requisición antes de aprobación = 409', (await req('POST', `/estimaciones/${est.json.id}/requisicion`, { cookie: capA, body: {} })).status === 409);
    ok('borrador -> aprobada directo = 409', (await req('PATCH', '/estimaciones/' + est.json.id, { cookie: capA, body: { estado: 'aprobada' } })).status === 409);
    await req('PATCH', '/estimaciones/' + est.json.id, { cookie: capA, body: { estado: 'enviada' } });
    ok('enviada -> aprobada', (await req('PATCH', '/estimaciones/' + est.json.id, { cookie: capA, body: { estado: 'aprobada' } })).json.estado === 'aprobada');
    ok('ya no se borra fuera de borrador', (await req('DELETE', '/estimaciones/' + est.json.id, { cookie: capA })).status === 409);

    console.log('\nFacturas');
    const rq = await req('POST', `/estimaciones/${est.json.id}/requisicion`, { cookie: capA, body: { total: 1, subtotal: 1 } });
    ok('requisición: IVA y retención exactos', rq.status === 201 && near(rq.json.subtotal, 5246.12) && near(rq.json.iva, 839.38) && near(rq.json.retencion, 209.84) && near(rq.json.total, 5875.66), JSON.stringify(rq.json));
    ok('con requisición viva la estimación no regresa (no se factura dos veces)', (await req('PATCH', '/estimaciones/' + est.json.id, { cookie: capA, body: { estado: 'enviada' } })).status === 409);
    ok('una sola requisición por estimación', (await req('POST', `/estimaciones/${est.json.id}/requisicion`, { cookie: capA, body: {} })).status === 409);
    ok('emitir sin folio = 400', (await req('PATCH', '/facturas/' + rq.json.id, { cookie: capA, body: { estado: 'emitida' } })).status === 400);
    ok('cobrar antes de emitir = 409', (await req('PATCH', '/facturas/' + rq.json.id, { cookie: capA, body: { estado: 'cobrada' } })).status === 409);
    await req('PATCH', '/facturas/' + rq.json.id, { cookie: capA, body: { estado: 'emitida', folio: 'A-1234', fecha_emision: '2026-11-10' } });
    ok('al emitir, la estimación queda facturada', (await sel('SELECT estado FROM nh_estimaciones WHERE id=:id', { id: est.json.id }))[0].estado === 'facturada');
    const suelta = await req('POST', '/facturas', { cookie: capA, body: { client_id: cl.id, concepto: 'Renta diaria', cantidad: 1, precio_unitario: 6500, total: 1 } });
    ok('requisición suelta 1 x $6,500 = $7,280', suelta.status === 201 && near(suelta.json.total, 7280));
    ok('B no toca facturas de A', (await req('PATCH', '/facturas/' + rq.json.id, { cookie: dirB, body: { estado: 'cobrada' } })).status === 404);

    console.log('\nGastos y diésel');
    const g1 = (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-11-11', proveedor: 'Refacciones SIT', categoria: 'refacciones', total: 300, truck_id: t1.id } })).json;
    const dz = (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-11-12', proveedor: 'Gasolinera SIT', categoria: 'diesel', total: 1000 } })).json;
    ok('saldo mayor que total = 400', (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-11-11', proveedor: 'X', total: 10, saldo: 20 } })).status === 400);
    const rep = await req('PUT', `/gastos/${dz.id}/reparto`, { cookie: capA, body: { filas: [{ truck_id: t1.id, km: 300 }, { truck_id: t2.id, km: 600 }] } });
    ok('diésel repartido por km: $333.33 / $666.67', rep.status === 200 && near(rep.json.reparto[0].monto, 333.33) && near(rep.json.reparto[1].monto, 666.67) && near(rep.json.total, 1000));
    ok('reparto con camión de otra empresa = 404', (await req('PUT', `/gastos/${dz.id}/reparto`, { cookie: dirB, body: { filas: [{ truck_id: t1.id, km: 1 }] } })).status === 404);
    ok('no se reparte un gasto ya asignado a un camión', (await req('PUT', `/gastos/${g1.id}/reparto`, { cookie: capA, body: { filas: [{ truck_id: t2.id, km: 1 }] } })).status === 409);
    ok('programar más que el saldo = 400', (await req('PATCH', '/gastos/' + g1.id, { cookie: dirA, body: { estado: 'programado', monto_propuesto: 999 } })).status === 400);
    await req('PATCH', '/gastos/' + g1.id, { cookie: dirA, body: { estado: 'programado', monto_propuesto: 100, semana_pago: '2026-11-12' } });
    const pg = (await req('PATCH', '/gastos/' + g1.id, { cookie: dirA, body: { estado: 'pagado' } })).json;
    ok('un gasto ya repartido no se asigna además a un camión', (await req('PATCH', '/gastos/' + dz.id, { cookie: capA, body: { truck_id: t1.id } })).status === 409);
    const dup = await req('PUT', `/gastos/${dz.id}/reparto`, { cookie: capA, body: { filas: [{ truck_id: t1.id, km: 300 }, { truck_id: t1.id, km: 300 }, { truck_id: t2.id, km: 600 }] } });
    ok('camión repetido en el reparto cuenta una sola vez', dup.json.reparto.length === 2 && near(dup.json.total, 1000));
    ok('pago parcial deja saldo $200 pendiente', near(pg.saldo, 200) && pg.estado === 'pendiente');

    console.log('\nDiésel por carga (CFDI de la gasolinera) y PPS');
    const mkPdf = (lineas) => new Promise((resolve) => {
      const PDF = require('pdfkit'); const d = new PDF({ size: 'LETTER', margin: 20, compress: false, pdfVersion: '1.4' }); const ch = [];
      d.on('data', (c) => ch.push(c)); d.on('end', () => resolve(Buffer.concat(ch)));
      d.fontSize(6); lineas.forEach((l, i) => d.text(l, 20, 20 + i * 9, { lineBreak: false })); d.end();
    });
    // Mismo formato que el PDF de Gas Manager de la estación J6; datos inventados.
    const cfdi = (uuid, folio, totales) => ['I - INGRESO', uuid, folio, 'LU 01/JUN/26 12:07:16', 'E09999 - GASOLINERA SIT', 'RFC: XAX-010101-000', 'RFC: XEX-010101-000',
      '1510150580.000LTR - LITROS$23.343561$1,828.22$292.52$1,867.48DIESELPL/9999/EXP/ES/2015-1000001', 'JU 28/MAY/26 07:56:191000001', 'FolioDespacho',
      '15101505100.000LTR - LITROS$23.343561$2,285.27$365.64$2,334.36DIESELPL/9999/EXP/ES/2015-1000002', 'VI 29/MAY/26 16:10:041000002', 'FolioDespacho',
      '1510151562.616LTR - LITROS$25.858152$1,573.95$251.83$1,619.14PREMIUMPL/9999/EXP/ES/2015-1000003', 'SA 30/MAY/26 11:36:351000003', 'Mang',
      ...totales, '0.16', 'Tasa', 'SubTotal:', 'Tarjeta: 111, Titular: SIT, Placas:'];
    const XLSX = require('xlsx');
    const ppsBuf = (rows) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'NEOHAUL'); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }); };
    const H = ['ORDEN', 'EMPRESA', 'NUM FACT', 'FECHA', 'TIPO', 'SALDO', 'PROVEEDOR', 'TOTAL FACT', 'CONCEPTO', 'CC', 'DESC CC', 'EXPLICACION', 'PRIORIDAD', 'SI NO PARCIAL', 'PAGO PARCIAL', 'PROPUESTA'];
    const filaPps = (o, folio, serial, saldo, prov, total, cc) => [o, 'NEOHAUL', folio, serial, '            ', saldo, prov + '          ', total, 'Factura        ', cc || 'GENERAL     ', 'NEOHAUL', '', '', '', '', '0'];
    const pps1 = ppsBuf([[3, '', '', '', '', 9731.97, '', 9731.97], H, filaPps(1, 'CC-500        ', 46175, 6730.97, 'GASOLINERA SIT', 6730.97),
      filaPps(2, 4002, 46174, 3000, 'REFACCIONES SIT', 3000, 'N16'), filaPps(3, 'X-9', 46174, 900, 'PROVEEDOR MAL', 800)]);
    const ip = await req('POST', '/gastos/importar-pps', { cookie: capA, raw: multipart({}, 'archivo', { name: 'PPS.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: ppsBuf([]) }) });
    ok('un Excel que no es PPS se rechaza con el motivo', ip.status === 400 && ip.json.error === 'no_es_pps');
    const p1 = await req('POST', '/gastos/importar-pps', { cookie: capA, raw: multipart({}, 'archivo', { name: 'PPS.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: pps1 }) });
    ok('PPS: 2 nuevas, la de saldo > total se rechaza y se nombra', p1.status === 200 && p1.json.creadas === 2 && p1.json.rechazadas.length === 1 && p1.json.rechazadas[0].motivo === 'saldo', JSON.stringify(p1.json));
    ok('PPS: compara con su renglón de totales (aquí no cuadra: trae 3 facturas)', p1.json.control && p1.json.control.cuadra === false);
    const gPps = await sel("SELECT * FROM nh_gastos WHERE tenant_id=:t AND origen='pps' ORDER BY id", { t: A });
    ok('PPS: fecha serial de Excel 46175 = 2026-06-02, espacios recortados, categoría sugerida', gPps.length === 2 && String(gPps[0].fecha).slice(0, 10) === '2026-06-02' && gPps[0].folio === 'CC-500' && gPps[0].proveedor === 'GASOLINERA SIT' && gPps[0].categoria === 'diesel', JSON.stringify(gPps[0]));
    const pps2 = ppsBuf([[1, '', '', '', '', 1000, '', 6730.97], H, filaPps(1, 'CC-500', 46175, 1000, 'GASOLINERA SIT', 6730.97)]);
    const p2 = (await req('POST', '/gastos/importar-pps', { cookie: capA, raw: multipart({}, 'archivo', { name: 'PPS2.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: pps2 }) })).json;
    ok('PPS de la semana siguiente actualiza el saldo, no duplica', p2.creadas === 0 && p2.actualizadas === 1 && near((await sel('SELECT saldo FROM nh_gastos WHERE id=:id', { id: gPps[0].id }))[0].saldo, 1000));
    ok('PPS: lo que ya no viene se avisa y NO se marca pagado solo', p2.no_vienen.some((x) => x.folio === '4002') && (await sel('SELECT estado FROM nh_gastos WHERE id=:id', { id: gPps[1].id }))[0].estado === 'pendiente');
    ok('PPS: B no ve ni actualiza las facturas de A', ((await req('GET', '/gastos', { cookie: dirB })).json || []).length === 0);

    const malo = await mkPdf(cfdi('AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEE0001', 'CC-501', ['$5,821.98', '$909.99', '$6,731.97']));
    const dm = await req('POST', '/diesel/importar', { cookie: capA, raw: multipart({}, 'archivo', { name: 'f.pdf', type: 'application/pdf', data: malo }) });
    ok('factura cuyas cargas no suman su total = 422 y no crea nada', dm.status === 422 && dm.json.error === 'no_cuadra' && (await sel("SELECT COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND folio='CC-501'", { t: A }))[0].n === 0);
    const bueno = await mkPdf(cfdi('AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEE0002', 'CC-500', ['$5,820.98', '$909.99', '$6,730.97']));
    const di = await req('POST', '/diesel/importar', { cookie: capA, raw: multipart({}, 'archivo', { name: 'f.pdf', type: 'application/pdf', data: bueno }) });
    ok('PDF de la gasolinera: 3 cargas, 242.616 L, cuadra al centavo', di.status === 201 && di.json.cargas === 3 && di.json.litros === 242.616 && near(di.json.total, 6730.97), JSON.stringify(di.json));
    ok('se agrega a la factura que ya venía en el PPS (no la duplica)', di.json.adjuntado_a_existente === true && di.json.gasto_id === gPps[0].id
      && (await sel("SELECT COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND upper(folio)='CC-500'", { t: A }))[0].n === 1);
    ok('la misma factura dos veces = 409', (await req('POST', '/diesel/importar', { cookie: capA, raw: multipart({}, 'archivo', { name: 'f.pdf', type: 'application/pdf', data: bueno }) })).status === 409);
    const foto = await req('POST', '/diesel/importar', { cookie: capA, raw: multipart({}, 'archivo', { name: 'f.jpg', type: 'image/jpeg', data: jpg }) });
    ok('una foto no es un CFDI: 415 con el arreglo', foto.status === 415 && foto.json.error === 'usa_pdf_o_xml_del_cfdi');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" Serie="CC" Folio="502" Fecha="2026-06-08T10:00:00" SubTotal="3734.96" Total="4320.00">
      <cfdi:Emisor Rfc="XAX010101000" Nombre="GASOLINERA SIT"/><cfdi:Receptor Rfc="XEX010101000"/><cfdi:Conceptos>
      <cfdi:Concepto Cantidad="80.000" ValorUnitario="23.343561" Importe="1867.48" NoIdentificacion="PL/9999-2000001" Descripcion="DIESEL"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Impuesto="002" Importe="292.52"/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>
      <cfdi:Concepto Cantidad="80.000" ValorUnitario="23.343561" Importe="1867.48" NoIdentificacion="PL/9999-2000002" Descripcion="DIESEL"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Impuesto="002" Importe="292.52"/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>
      </cfdi:Conceptos><cfdi:Impuestos TotalImpuestosTrasladados="585.04"/><cfdi:Complemento><tfd:TimbreFiscalDigital xmlns:tfd="x" UUID="AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEE0003"/></cfdi:Complemento></cfdi:Comprobante>`;
    const dx = await req('POST', '/diesel/importar', { cookie: capA, raw: multipart({}, 'archivo', { name: 'f.xml', type: 'text/xml', data: Buffer.from(xml) }) });
    ok('XML CFDI 4.0: 2 cargas, nueva cuenta por pagar', dx.status === 201 && dx.json.cargas === 2 && dx.json.adjuntado_a_existente === false && near(dx.json.total, 4320), JSON.stringify(dx.json));
    const gd = di.json.gasto_id;
    const det = (await req('GET', '/diesel/' + gd, { cookie: capA })).json;
    ok('las cargas nacen sin camión', det.cargas.length === 3 && det.sin_asignar.cargas === 3 && near(det.sin_asignar.total, 6730.97));
    ok('B no ve las cargas de A', (await req('GET', '/diesel/' + gd, { cookie: dirB })).status === 404);
    const [c1d, c2d, c3d] = det.cargas;
    const truckB = (await req('POST', '/trucks', { cookie: dirB, body: { empresa: 'TTS', unidad: 'B T-01' } })).json;
    ok('asignar una carga a un camión de otra empresa = 404', (await req('PUT', `/diesel/${gd}/cargas`, { cookie: capA, body: { asignaciones: [{ id: c1d.id, truck_id: truckB.id }] } })).status === 404);
    ok('B no asigna cargas de A', (await req('PUT', `/diesel/${gd}/cargas`, { cookie: dirB, body: { asignaciones: [{ id: c1d.id, truck_id: truckB.id }] } })).status === 404);
    ok('contador no asigna', (await req('PUT', `/diesel/${gd}/cargas`, { cookie: conA, body: { asignaciones: [{ id: c1d.id, truck_id: t1.id }] } })).status === 403);
    const as = await req('PUT', `/diesel/${gd}/cargas`, { cookie: capA, body: { asignaciones: [{ id: c1d.id, truck_id: t1.id }, { id: c2d.id, truck_id: t1.id }, { id: c3d.id, truck_id: null }] } });
    ok('asignadas: T-01 lleva 2 cargas ($2,160 + $2,700 = $4,860), la premium queda general', as.status === 200 && near(as.json.por_camion['SIT T-01'].total, 4860) && as.json.sin_asignar.cargas === 1, JSON.stringify(as.json.por_camion));
    ok('con cargas ya no se reparte por km', (await req('PUT', `/gastos/${gd}/reparto`, { cookie: capA, body: { filas: [{ truck_id: t1.id, km: 1 }] } })).json.error === 'tiene_cargas');
    ok('con cargas no se asigna además entera a un camión', (await req('PATCH', '/gastos/' + gd, { cookie: capA, body: { truck_id: t2.id } })).status === 409);
    const tbd = (await req('GET', '/tablero?desde=2026-05-25', { cookie: conA })).json;
    const cd1 = tbd.camiones.find((c) => c.id === t1.id);
    ok('el diésel cuenta en la semana de la CARGA (25-may), no de la factura (2-jun)', cd1 && near(cd1.diesel, 4860) && Number(cd1.litros) === 180 && near(cd1.costos, 4860), JSON.stringify(cd1));
    ok('el tablero avisa las cargas sin camión de la semana', tbd.diesel_sin_asignar.n === 1 && near(tbd.diesel_sin_asignar.total, 1870.97), JSON.stringify(tbd.diesel_sin_asignar));
    const tbJun = (await req('GET', '/tablero?desde=2026-06-01', { cookie: conA })).json;
    ok('la semana de la factura no la cuenta dos veces', near((tbJun.camiones.find((c) => c.id === t1.id) || {}).diesel || 0, 0));

    const ex = await req('GET', '/gastos/pps.xlsx?semana=2026-11-09', { cookie: conA });
    const exRows = XLSX.utils.sheet_to_json(XLSX.read(ex.buf, { type: 'buffer' }).Sheets.NEOHAUL, { header: 1, raw: true, defval: '' });
    ok('PPS de salida: sus mismas 16 columnas', ex.status === 200 && JSON.stringify(exRows[1]) === JSON.stringify(H), JSON.stringify(exRows[1]));
    const exSaldo = exRows.slice(2).reduce((a, r) => a + Math.round(Number(r[5]) * 100), 0) / 100;
    ok('PPS de salida: el renglón 1 suma el saldo de sus filas', exRows.length > 2 && near(exRows[0][5], exSaldo) && exRows[0][0] === exRows.length - 2);
    ok('PPS de salida: fecha como fecha de Excel', exRows.slice(2).some((r) => r[2] === 'CC-500' && r[3] === 46175), JSON.stringify(exRows.slice(2).map((r) => r.slice(0, 4))));
    const exB = await req('GET', '/gastos/pps.xlsx', { cookie: dirB });
    ok('PPS de B no trae nada de A', XLSX.utils.sheet_to_json(XLSX.read(exB.buf, { type: 'buffer' }).Sheets.NEOHAUL, { header: 1 }).length === 2);

    ok('teléfono inválido = 400 con el motivo', (await req('POST', '/drivers', { cookie: dirA, body: { nombre: 'X', telefono: '123' } })).json.error === 'telefono_invalido');
    const dus = (await req('POST', '/drivers', { cookie: dirA, body: { nombre: 'Prueba WhatsApp EE. UU.', telefono: '+1 813 641 4177', puesto: 'chofer' } })).json;
    ok('teléfono de EE. UU. con +1 se guarda +18136414177', dus.telefono === '+18136414177');
    const dmx = (await req('POST', '/drivers', { cookie: dirA, body: { nombre: 'Prueba MX', telefono: '81 3641 4177', puesto: 'chofer' } })).json;
    ok('el mismo número sin lada se guarda como México (+52): por eso la pantalla lo advierte', dmx.telefono === '+528136414177');
    ok('editar con teléfono inválido = 400, no 500', (await req('PATCH', '/drivers/' + dus.id, { cookie: dirA, body: { telefono: 'abc' } })).status === 400);
    const vv = await req('POST', '/viajes', { cookie: capA, body: { fecha: '2026-11-05', obra_id: obra.id, tarifa_id: tar22.id, vale_no: 'V-41971', ticket_no: 'F-1', cantidad: 21.07 } });
    ok('el mismo vale en otro viaje = 409 (sería cobrar dos veces)', vv.status === 201 && (await req('POST', '/viajes', { cookie: capA, body: { fecha: '2026-11-05', obra_id: obra.id, tarifa_id: tar22.id, vale_no: 'V-41971', ticket_no: 'F-2', cantidad: 21.07 } })).json.error === 'vale_duplicado');
    await req('DELETE', '/viajes/' + vv.json.id, { cookie: capA });

    console.log('\nArreglos de la revisión de seguridad');
    // Foto del precio: cambiar la tarifa y luego editar solo las notas no re-cotiza el viaje.
    const tarF = (await req('POST', '/tarifas', { cookie: dirA, body: { nombre: 'Foto SIT', unidad: 'tonelada', precio: 100 } })).json;
    const vF = (await req('POST', '/viajes', { cookie: capA, body: { fecha: '2026-10-20', obra_id: obra.id, tarifa_id: tarF.id, cantidad: 2 } })).json;
    await req('PATCH', '/tarifas/' + tarF.id, { cookie: dirA, body: { precio: 150, unidad: 'viaje' } });
    const eF = await req('PATCH', '/viajes/' + vF.id, { cookie: capA, body: { notas: 'solo una nota' } });
    ok('editar notas de un viaje viejo NO lo re-cotiza con la tarifa nueva ($200 sigue $200, en t)', eF.status === 200 && near(eF.json.importe, 200) && eF.json.unidad === 'tonelada', JSON.stringify(eF.json));
    const eF2 = await req('PATCH', '/viajes/' + vF.id, { cookie: capA, body: { tarifa_id: tarF.id, cantidad: 3 } });
    ok('cambiar la cantidad con la misma tarifa usa el precio de la foto ($300)', near(eF2.json.importe, 300));
    await req('DELETE', '/viajes/' + vF.id, { cookie: capA });
    // Corrección de tarifas sembradas: con viajes, se retira y se agrega fila nueva; sin viajes, se corrige en su lugar.
    const qA = (sql, r) => db.query(sql, { replacements: r || {} });
    const [[escV]] = await qA("INSERT INTO nh_tarifas (tenant_id,nombre,material,unidad,precio,por_confirmar) VALUES (:t,'Escombro','escombro','tonelada',250,TRUE) RETURNING id", { t: A });
    await qA("INSERT INTO nh_viajes (tenant_id,fecha,obra_id,tarifa_id,cantidad,unidad,precio_unitario,importe) VALUES (:t,'2026-10-01',:o,:ta,20,'tonelada',250,5000)", { t: A, o: obra.id, ta: escV.id });
    const [[b44]] = await qA("INSERT INTO nh_tarifas (tenant_id,nombre,unidad,precio,por_confirmar) VALUES (:t,'Planta Santiago → bacheo Santiago','dia',4400,TRUE) RETURNING id", { t: A });
    await require('./src/schema').confirmarTarifas(qA, A);
    const escAhora = (await sel('SELECT * FROM nh_tarifas WHERE id=:id', { id: escV.id }))[0];
    const escNueva = (await sel("SELECT * FROM nh_tarifas WHERE tenant_id=:t AND nombre='Escombro (20 t por viaje)'", { t: A }))[0];
    ok('escombro con viajes: la vieja se retira intacta ($250/t) y la confirmada es fila nueva ($4,500/viaje)', escAhora.active === false && Number(escAhora.precio) === 250 && escAhora.unidad === 'tonelada' && escNueva && Number(escNueva.precio) === 4500 && escNueva.unidad === 'viaje');
    ok('el viaje viejo de escombro conserva $5,000', near((await sel('SELECT importe FROM nh_viajes WHERE tenant_id=:t AND tarifa_id=:ta', { t: A, ta: escV.id }))[0].importe, 5000));
    const b44n = (await sel('SELECT * FROM nh_tarifas WHERE id=:id', { id: b44.id }))[0];
    ok('$4,400 sin viajes: se corrige en su lugar a viaje, confirmada', b44n.unidad === 'viaje' && b44n.por_confirmar === false && b44n.active === true);
    ok('la corrección queda en la bitácora', (await sel("SELECT COUNT(*)::int AS n FROM nh_activity WHERE tenant_id=:t AND action='tarifa_confirmada'", { t: A }))[0].n === 2);
    // PPS: lo que la app sabe gana.
    await req('PATCH', '/gastos/' + gPps[1].id, { cookie: dirA, body: { estado: 'pagado' } });
    const pps3 = ppsBuf([[2, '', '', '', '', 0, '', 0], H, filaPps(1, 'CC 500', 46175, 6730.97, 'ESTACION OTRO NOMBRE', 7000), filaPps(2, 4002, 46174, 3000, 'REFACCIONES SIT', 3000, 'N16')]);
    const p3 = (await req('POST', '/gastos/importar-pps', { cookie: capA, raw: multipart({}, 'archivo', { name: 'PPS3.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: pps3 }) })).json;
    const g4002 = (await sel('SELECT * FROM nh_gastos WHERE id=:id', { id: gPps[1].id }))[0];
    ok('una factura pagada en la app no se reabre con un PPS viejo (y se avisa)', g4002.estado === 'pagado' && p3.avisos.some((x) => x.aviso === 'ya_pagada_en_la_app'), JSON.stringify(p3.avisos));
    ok('otro proveedor con folio parecido y OTRO total no se confunde: es factura nueva', p3.creadas === 1);
    const pps4 = ppsBuf([[1, '', '', '', '', 0, '', 0], H, filaPps(1, 'CC 500', 46175, 5000, 'ESTACION J6 OTRO NOMBRE', 6730.97)]);
    const p4 = (await req('POST', '/gastos/importar-pps', { cookie: capA, raw: multipart({}, 'archivo', { name: 'PPS4.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: pps4 }) })).json;
    ok('folio escrito distinto ("CC 500") + mismo total = la misma factura, no duplicado', p4.creadas === 0 && p4.actualizadas === 1, JSON.stringify(p4));
    ok('un saldo mayor que el de la app no sube (PPS viejo) y se avisa', near((await sel('SELECT saldo FROM nh_gastos WHERE id=:id', { id: gPps[0].id }))[0].saldo, 1000) && p4.avisos.some((x) => x.aviso === 'saldo_mayor_que_en_la_app'));
    const pps5 = ppsBuf([[1, '', '', '', '', 0, '', 0], H, filaPps(1, 'CC-500', 46175, 900, 'GASOLINERA SIT', 9999)]);
    const p5 = (await req('POST', '/gastos/importar-pps', { cookie: capA, raw: multipart({}, 'archivo', { name: 'PPS5.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: pps5 }) })).json;
    ok('con cargas, el PPS no cambia el total (las cargas dejarían de cuadrar) y se avisa', near((await sel('SELECT total FROM nh_gastos WHERE id=:id', { id: gPps[0].id }))[0].total, 6730.97) && p5.avisos.some((x) => x.aviso === 'total_distinto_con_cargas'), JSON.stringify(p5));
    // Entradas hostiles o rotas.
    const xmlDt = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><cfdi:Comprobante Total="1"></cfdi:Comprobante>';
    ok('XML con DOCTYPE/ENTITY se rechaza antes de leerlo', (await req('POST', '/diesel/importar', { cookie: capA, raw: multipart({}, 'archivo', { name: 'x.xml', type: 'text/xml', data: Buffer.from(xmlDt) }) })).json.error === 'xml_con_doctype');
    ok('carga sin litros = factura rechazada, no corregida', D.cerrarDiesel({ total: 0, cargas: [{ folio_despacho: '1', litros: 0, importe: 0, iva: 0, total: 0 }] }).error === 'carga_invalida');
    ok('UUID que no tiene la forma del SAT se descarta', D.cerrarDiesel({ uuid: 'x'.repeat(80), total: 1, cargas: [{ folio_despacho: '1', litros: 1, importe: 1, iva: 0, total: 1 }] }).uuid === null);
    ok('más de 2,000 asignaciones = 400, no se recortan en silencio', (await req('PUT', `/diesel/${gd}/cargas`, { cookie: capA, body: { asignaciones: Array.from({ length: 2001 }, () => ({ id: c1d.id, truck_id: t1.id })) } })).json.error === 'demasiadas_cargas');
    ok('ORDEN no entero del PPS no rompe la importación', D.parsePps([H, [3.5, 'NEOHAUL', 'A1', 46175, '', 10, 'P', 10]]).filas[0].orden === null);
    const big = 'Fecha,Ticket,Toneladas\n' + Array.from({ length: 2100 }, (_, i) => `05/11/2026,BIG-${i},1`).join('\n');
    ok('hoja de más de 2,000 renglones se rechaza entera (no a medias)', (await req('POST', '/viajes/importar', { cookie: capA, raw: multipart({ obra_id: obra.id, tarifa_id: tar22.id }, 'archivo', { name: 'b.csv', type: 'text/csv', data: Buffer.from(big) }) })).json.error === 'demasiados_renglones');
    const [[viejo]] = await qA("INSERT INTO nh_drivers (tenant_id,nombre,telefono) VALUES (:t,'Chofer viejo','81-1234') RETURNING id", { t: A });
    ok('un teléfono viejo sin tocar no impide editar lo demás', (await req('PATCH', '/drivers/' + viejo.id, { cookie: dirA, body: { nombre: 'Chofer viejo 2', telefono: '81-1234' } })).status === 200);
    const pdfChild = fs.readFileSync(path.join(__dirname, 'src', 'pdf-child.js'), 'utf8'), idxSrc = fs.readFileSync(path.join(__dirname, 'src', 'index.js'), 'utf8');
    ok('el PDF se lee en un PROCESO aparte, sin eval y sin variables de entorno', /fork\(path\.join\(__dirname, 'pdf-child\.js'\), \[\], \{ env: \{\}, execArgv: \['--disallow-code-generation-from-strings'/.test(idxSrc) && !/pdf-parse/.test(fs.readFileSync(path.join(__dirname, 'src', 'xlsx-worker.js'), 'utf8')) && /pdf-parse/.test(pdfChild));

    const disp = await req('GET', '/disponibles?fecha=2026-11-11', { cookie: capA });
    ok('camiones libres para asignar responde (choferes y camiones tienen columna empresa)', disp.status === 200 && Array.isArray(disp.json) && disp.json.length > 0, disp.status + ' ' + JSON.stringify(disp.json).slice(0, 120));
    console.log('\nNómina');
    const nom = (await req('GET', '/nomina?semana=2026-11-03', { cookie: capA })).json;
    const fila = nom.filas.find((r) => r.driver_id === drv.id);
    ok('base de comisión = sus viajes confirmados ($5,246.12)', fila && near(fila.base_actual, 5246.12));
    const sv = await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-05', salario: 2000, bonos: 150, comision_pct: 10, comision: 99999, total: 1 } });
    ok('comisión 10% = $524.61 y total calculado', sv.status === 200 && near(sv.json.comision, 524.61) && near(sv.json.total, 2674.61), JSON.stringify(sv.json));
    ok('comisión fuera de 8-10% = 400', (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-02', comision_pct: 5 } })).status === 400);
    ok('bono absurdo = 400', (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-02', bonos: 900000 } })).status === 400);
    ok('comisión de 20% = 400', (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-02', comision_pct: 20 } })).status === 400);
    await req('POST', '/nomina/cerrar', { cookie: capA, body: { semana: '2026-11-02' } });
    ok('semana cerrada no se edita', (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-02', bonos: 1 } })).status === 409);

    console.log('\nParámetros de nómina y altas/bajas');
    ok('solo director/dueño cambian los parámetros', (await req('PUT', '/nomina/config', { cookie: capA, body: { comision_pct: 9, comision_min: 8, comision_max: 10, bono_puntualidad: 0, dias_base: 7 } })).status === 403);
    ok('rango imposible = 400', (await req('PUT', '/nomina/config', { cookie: dirA, body: { comision_pct: 12, comision_min: 8, comision_max: 10, bono_puntualidad: 0, dias_base: 7 } })).status === 400);
    const cfgP = await req('PUT', '/nomina/config', { cookie: dirA, body: { comision_pct: 9, comision_min: 7, comision_max: 11, bono_puntualidad: 300, descontar_faltas: true, dias_base: 6 } });
    ok('el director guarda los parámetros', cfgP.status === 200 && cfgP.json.config.comision_pct === 9 && cfgP.json.config.dias_base === 6);
    ok('los parámetros de A no tocan a B', (await req('GET', '/nomina/config', { cookie: dirB })).json.config.comision_pct === 8);
    const sv2 = (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-16', salario: 3000, bonos: 0, dias: { lun: 'asistio', mar: 'falto' } } })).json;
    ok('una falta descuenta salario/6 y quita la puntualidad; comisión normal 9%', near(sv2.descuento, 500) && near(sv2.bono_puntualidad, 0) && Number(sv2.comision_pct) === 9 && near(sv2.total, 3000 - 500 + Number(sv2.comision)), JSON.stringify(sv2));
    const sv3 = (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-11-23', salario: 3000, bonos: 0, comision_pct: 11, dias: { lun: 'asistio' } } })).json;
    ok('sin faltas: bono de puntualidad y comisión dentro del nuevo rango (11%)', near(sv3.bono_puntualidad, 300) && near(sv3.descuento, 0) && Number(sv3.comision_pct) === 11);
    ok('premio en % fuera de rango = 400', (await req('PUT', '/nomina/config', { cookie: dirA, body: { comision_pct: 9, comision_min: 7, comision_max: 11, bono_puntualidad: 300, premio_pct: 50, descontar_faltas: true, dias_base: 6 } })).status === 400);
    await req('PUT', '/nomina/config', { cookie: dirA, body: { comision_pct: 9, comision_min: 7, comision_max: 11, bono_puntualidad: 300, premio_pct: 10, descontar_faltas: true, dias_base: 6 } });
    const sv4 = (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-12-07', salario: 2310.28, bonos: 0, dias: { lun: 'asistio' } } })).json;
    const sv5 = (await req('PUT', '/nomina', { cookie: capA, body: { driver_id: drv.id, semana: '2026-12-14', salario: 2310.28, bonos: 0, dias: { lun: 'retardo' } } })).json;
    ok('premios al 10% del salario como la nómina de NeoHaul ($2,310.28 -> $231.03 cada uno); un retardo quita solo la puntualidad',
      near(sv4.bono_puntualidad, 231.03) && near(sv4.bono_asistencia, 231.03) && near(sv5.bono_puntualidad, 0) && near(sv5.bono_asistencia, 231.03), JSON.stringify({ a: [sv4.bono_puntualidad, sv4.bono_asistencia], b: [sv5.bono_puntualidad, sv5.bono_asistencia] }));
    await req('PUT', '/nomina/config', { cookie: dirA, body: { comision_pct: 9, comision_min: 7, comision_max: 11, bono_puntualidad: 300, descontar_faltas: true, dias_base: 6 } });
    const nd = (await req('POST', '/drivers', { cookie: dirA, body: { nombre: 'Chofer SIT Nuevo', puesto: 'chofer', empresa: 'NeoHaul', salario_semanal: 3500, comision_pct: 10, fecha_ingreso: '2026-12-01' } })).json;
    ok('alta con su propio porcentaje y fecha de ingreso', nd.id && Number(nd.comision_pct) === 10);
    ok('antes de su ingreso no aparece en la nómina', !(await req('GET', '/nomina?semana=2026-11-23', { cookie: capA })).json.filas.some((f) => f.driver_id === nd.id));
    ok('desde su ingreso aparece, con su porcentaje', ((await req('GET', '/nomina?semana=2026-11-30', { cookie: capA })).json.filas.find((f) => f.driver_id === nd.id) || {}).comision_pct === 10);
    await req('PATCH', '/drivers/' + nd.id, { cookie: dirA, body: { active: false, fecha_baja: '2026-12-09' } });
    ok('dado de baja: sigue en la semana en que salió', (await req('GET', '/nomina?semana=2026-12-07', { cookie: capA })).json.filas.some((f) => f.driver_id === nd.id));
    ok('y ya no aparece la semana siguiente', !(await req('GET', '/nomina?semana=2026-12-14', { cookie: capA })).json.filas.some((f) => f.driver_id === nd.id));
    ok('otra empresa no edita a ese chofer', (await req('PATCH', '/drivers/' + nd.id, { cookie: dirB, body: { nombre: 'X' } })).status === 404);


    console.log('\nTaller y tablero');
    const ts = (await req('POST', '/taller', { cookie: capA, body: { fecha: '2026-11-10', cliente: 'Inova Vial', unidad_externa: 'Pipa HPA 03', trabajos: 'Engrasado', refacciones: 120, mano_obra: 380, total: 1 } })).json;
    ok('servicio a empresa hermana queda por cobrar con total calculado', ts.estado === 'por_cobrar' && near(ts.total, 500));
    const tb = (await req('GET', '/tablero?desde=2026-11-10', { cookie: conA })).json;
    const c1 = tb.camiones.find((c) => c.id === t1.id), c2 = tb.camiones.find((c) => c.id === t2.id);
    ok('costos por camión = gasto + diésel repartido', c1 && near(c1.costos, 633.33), JSON.stringify(c1));
    ok('camión propio con costo y sin viajes = resultado negativo', c2 && near(c2.margen, -666.67));
    ok('por cobrar incluye la factura emitida', near(tb.por_cobrar_total, 5875.66));
    ok('TTS no aparece como camión propio', !tb.camiones.some((c) => c.id === t3.id));
    ok('taller por cobrar', near(tb.taller_por_cobrar.total, 500));
    const tbv = (await req('GET', '/tablero?desde=2026-11-03', { cookie: conA })).json;
    const c1v = tbv.camiones.find((c) => c.id === t1.id);
    ok('semana con viajes y sin costos dice "sin costos", no ganancia', c1v && c1v.sin_costos === true && c1v.margen === null && Number(c1v.ingresos) > 0);
    const tbB = (await req('GET', '/tablero?desde=2026-11-10', { cookie: dirB })).json;
    ok('el tablero de B no ve nada de A', tbB.por_cobrar_total === 0 && tbB.camiones.length === 0);

    console.log('\nUsuarios');
    const nu = await req('POST', '/usuarios', { cookie: dirA, body: { email: `sit-nh-new-${STAMP}@example.test`, role: 'capturista' } });
    ok('alta con contraseña temporal mostrada una vez', nu.status === 201 && nu.json.password_temporal && nu.json.password_temporal.length === 14);
    ok('no se puede crear un dueño', (await req('POST', '/usuarios', { cookie: dirA, body: { email: `x-${STAMP}@example.test`, role: 'owner' } })).status === 400);
    const lst = (await req('GET', '/usuarios', { cookie: dirA })).json;
    ok('la lista no expone el hash', lst.every((u) => !('password_hash' in u)));
    ok('un director no crea otro director', (await req('POST', '/usuarios', { cookie: dirA, body: { email: `d2-${STAMP}@example.test`, role: 'director' } })).status === 403);

    console.log('\nRoles: administrador (sin borrar) y soporte técnico (todo)');
    const admA = await mkUser(A, 'administrador'), supA = await mkUser(A, 'soporte');
    ok('el administrador agrega (gasto nuevo)', (await req('POST', '/gastos', { cookie: admA, body: { fecha: '2026-11-11', proveedor: 'Admin SIT', categoria: 'otros', total: 50 } })).status === 201);
    ok('el administrador modifica tarifas', (await req('PATCH', '/tarifas/' + tar22.id, { cookie: admA, body: { nota: 'cambio admin' } })).status === 200);
    ok('el administrador NO borra un viaje', (await req('DELETE', '/viajes/1', { cookie: admA })).json.error === 'sin_permiso_borrar');
    ok('el administrador NO cancela una factura', (await req('PATCH', '/facturas/1', { cookie: admA, body: { estado: 'cancelada' } })).json.error === 'sin_permiso_borrar');
    ok('el administrador no administra cuentas', (await req('GET', '/usuarios', { cookie: admA })).status === 404);
    ok('el director crea un administrador', (await req('POST', '/usuarios', { cookie: dirA, body: { email: `adm-${STAMP}@example.test`, role: 'administrador' } })).status === 201);
    ok('el director puede dar acceso de super administrador', (await req('POST', '/usuarios', { cookie: dirA, body: { email: `sup-${STAMP}@example.test`, role: 'soporte' } })).status === 201);
    ok('soporte crea un director', (await req('POST', '/usuarios', { cookie: supA, body: { email: `dir2-${STAMP}@example.test`, role: 'director' } })).status === 201);
    ok('soporte puede borrar (pasa el filtro; el viaje no existe = 404)', (await req('DELETE', '/viajes/999999999', { cookie: supA })).status === 404);
    const supRow = (await req('GET', '/usuarios', { cookie: supA })).json.find((u) => u.role === 'soporte' && u.email.startsWith('sup-'));
    ok('el director puede quitar a un super administrador (resetear/desactivar)', (await req('PATCH', '/usuarios/' + supRow.id, { cookie: dirA, body: { reset: true } })).status === 200);
    const dir2 = (await req('GET', '/usuarios', { cookie: supA })).json.find((u) => u.role === 'director' && u.email.startsWith('dir2-'));
    ok('pero no toca la cuenta de otro director', (await req('PATCH', '/usuarios/' + dir2.id, { cookie: dirA, body: { reset: true } })).status === 404);
    ok('soporte de A no ve los usuarios de B', !(await req('GET', '/usuarios', { cookie: supA })).json.some((u) => u.email.includes(`-${B}-`)));

    const [[dirA2]] = await db.query("INSERT INTO nh_users (tenant_id,email,role,password_hash,must_change) VALUES (:t,:e,'director',:h,FALSE) RETURNING id", { replacements: { t: A, e: `sit-nh-dir2-${STAMP}@example.test`, h: hash } });
    ok('un director no resetea a otro director', (await req('PATCH', '/usuarios/' + dirA2.id, { cookie: dirA, body: { reset: true } })).status === 404);
    ok('B no administra usuarios de A', (await req('PATCH', '/usuarios/' + nu.json.id, { cookie: dirB, body: { active: false } })).status === 404);
    await req('PATCH', '/usuarios/' + nu.json.id, { cookie: dirA, body: { reset: true } });

    console.log('\nSalud de la operación (modelos de Forzza)');
    const AN = require('./src/analytics');
    const wk = (s, i, c) => ({ semana: s, ingresos: i, costos: c, neto: i - c });
    ok('Monte Carlo no corre con 3 semanas', AN.monteCarlo([wk('2026-10-05', 100, 50), wk('2026-10-12', 100, 50), wk('2026-10-19', 100, 50)]) === null);
    const h6 = [wk('2026-09-07', 500000, 300000), wk('2026-09-14', 400000, 450000), wk('2026-09-21', 600000, 350000), wk('2026-09-28', 300000, 320000), wk('2026-10-05', 550000, 400000), wk('2026-10-12', 0, 120000)];
    const mc1 = AN.monteCarlo(h6), mc2 = AN.monteCarlo(h6);
    ok('Monte Carlo es repetible (misma semilla)', JSON.stringify(mc1) === JSON.stringify(mc2));
    ok('Monte Carlo: 13 semanas, bandas ordenadas', mc1.bandas.length === 13 && mc1.bandas.every((b) => b.p5 <= b.p25 && b.p25 <= b.p50 && b.p50 <= b.p75 && b.p75 <= b.p95));
    ok('Monte Carlo: probabilidades entre 0 y 1', [4, 8, 13].every((k) => mc1.prob_perdida_en[k] >= 0 && mc1.prob_perdida_en[k] <= 1));
    const todoGana = AN.monteCarlo([1, 2, 3, 4].map((i) => wk('2026-10-0' + i, 1000, 100)));
    ok('si todas las semanas ganan, la probabilidad de pérdida es 0', todoGana.prob_perdida_en[13] === 0);
    ok('solo costos (sin viajes): el Monte Carlo no corre', AN.monteCarlo([1, 2, 3, 4, 5, 6].map((i) => wk('2026-10-0' + i, 0, 50000))) === null);
    ok('cuenta desde la primera semana con viajes', AN.monteCarlo([wk('2026-08-03', 0, 900000), wk('2026-08-10', 0, 900000)].concat([1, 2, 3, 4].map((i) => wk('2026-09-0' + i, 1000, 100)))).prob_perdida_en[13] === 0);
    const sem = AN.semanas([{ fecha: '2026-11-16', monto: 999 }, { fecha: '2026-11-03', monto: 10 }], [], '2026-11-18');
    ok('la semana en curso no entra al historial', sem.length === 2 && sem[0].semana === '2026-11-02' && sem[0].ingresos === 1000 && sem[1].semana === '2026-11-09' && sem[1].ingresos === 0);
    const cal0 = AN.calificacion({});
    ok('sin datos no hay calificación inventada', cal0.puntos === null && cal0.nivel === 'sin_datos');
    const cal1 = AN.calificacion({ margen: 0.25 });
    ok('una sola parte con dato se reescala a 100', cal1.puntos === 100 && cal1.peso_calificado === 25);
    ok('calificación con todo mal = 0', AN.calificacion({ margen: -0.5, prob_perdida_8: 0.9, vencido_pct: 0.9, semanas_sin_cobrar: 8, mayor_obra: 1, confirmados_pct: 0.2 }).puntos === 0);
    const cn1 = AN.concentracion([{ nombre: 'Bacheo', monto: 500 }]);
    ok('una sola obra: pesa 100% y sin Gini', cn1.mayor === 1 && cn1.gini === null);
    const ag = AN.antiguedad([{ total: 100, fecha_emision: '2026-10-01' }, { total: 50, fecha_emision: '2026-11-10' }], '2026-11-16', 30);
    ok('antigüedad: vencido después del plazo', ag.vencido === 10000 && ag.d1_30.monto === 10000 && ag.por_vencer.monto === 5000);

    const sA = await req('GET', '/salud', { cookie: dirA });
    ok('salud responde con 6 partes y embudo', sA.status === 200 && sA.json.calificacion.partes.length === 6 && sA.json.embudo.length === 6);
    ok('salud de A ve sus viajes por obra', sA.json.concentracion && sA.json.concentracion.n >= 1);
    const sB = (await req('GET', '/salud', { cookie: dirB })).json;
    ok('salud de B no ve nada de A', sB.concentracion === null && sB.cartera.total === 0 && sB.embudo.every((e) => e.monto === 0) && sB.camiones.every((c) => c.viajes === 0 && c.unidad.startsWith('B ')));
    ok('el contador ve la salud', (await req('GET', '/salud', { cookie: conA })).status === 200);

    console.log('\nDalia');
    const DL = require('./src/dalia');
    const src = fs.readFileSync(path.join(__dirname, 'src', 'dalia.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    ok('Dalia no escribe (sin INSERT/UPDATE/DELETE)', !/\b(INSERT|UPDATE|DELETE)\b/i.test(src));
    ok('ninguna herramienta recibe empresa ni usuario', DL.TOOLS.every((t) => !Object.keys(t.input_schema.properties || {}).some((k) => /tenant|empresa|usuario|user/i.test(k))));
    const chatCon = await req('POST', '/dalia/chat', { cookie: conA, body: { messages: [{ role: 'user', content: '¿Cómo vamos?' }] } });
    ok('el contador puede preguntarle a Dalia (sin modelo: resumen marcado)', chatCon.status === 200 && chatCon.json.composed_by === 'heuristic');
    ok('sin el encabezado no se pregunta', (await req('POST', '/dalia/chat', { cookie: conA, header: false, body: { messages: [{ role: 'user', content: 'hola' }] } })).status === 403);
    const ctxA = { tenant: A, rol: 'contador', D: router._daliaDeps() };
    ok('la bitácora no es para el contador', !!(await DL._ejecutar('actividad', {}, ctxA)).error);
    const vjA = await DL._ejecutar('buscar_viajes', { desde: '2000-01-01', tenant_id: B }, ctxA);
    const vjB = await DL._ejecutar('buscar_viajes', { desde: '2000-01-01' }, { tenant: B, rol: 'director', D: router._daliaDeps() });
    ok('un tenant_id en los argumentos no cambia la empresa', vjA.viajes > 0 && vjB.viajes === 0);
    for (const t of DL.TOOLS) {
      let r; try { r = await DL._ejecutar(t.name, t.name === 'resumen_viajes' ? { agrupar: 'obra' } : t.name === 'catalogo' ? { tipo: 'camiones' } : t.name === 'calcular' ? { expresion: '2+2' } : {}, { tenant: A, rol: 'director', D: router._daliaDeps() }); } catch (e) { r = { error: 'EXC ' + e.message }; }
      ok('herramienta ' + t.name + ' responde', r && !String(r.error || '').startsWith('EXC'), r && r.error);
    }
    // Modelo falso: una cifra que no salió de ninguna herramienta se descarta.
    const fake = (turnos) => { let i = 0; return { messages: { create: async () => turnos[Math.min(i++, turnos.length - 1)] } }; };
    const usa = { content: [{ type: 'tool_use', id: 't1', name: 'estado_semana', input: {} }] };
    DL._setClient(fake([usa, { content: [{ type: 'text', text: 'Esta semana ganaron $987,654.32.' }] }]));
    const inv = await DL.responder([{ role: 'user', content: '¿cuánto ganamos?' }], { tenant: A, rol: 'director', D: router._daliaDeps() });
    ok('cifra inventada: se descarta', inv.composed_by === 'discarded');
    const real = await DL._ejecutar('estado_semana', {}, { tenant: A, rol: 'director', D: router._daliaDeps() });
    DL._setClient(fake([usa, { content: [{ type: 'text', text: `Por cobrar hay ${real.por_cobrar_total}.` }] }]));
    const ver = await DL.responder([{ role: 'user', content: '¿cuánto nos deben?' }], { tenant: A, rol: 'director', D: router._daliaDeps() });
    ok('cifra que sí salió de la herramienta: pasa', ver.composed_by === 'model');
    DL._setClient(null);

    console.log('\nLista de choferes pegada');
    const lista = 'Ana Pérez Ruiz  \n8112345678\nBeto Gómez 8119876543\nsolo un nombre';
    const prev = await req('POST', '/drivers/importar', { cookie: dirA, body: { texto: lista } });
    ok('revisar no da de alta a nadie', prev.status === 200 && prev.json.filas.length === 2 && prev.json.filas.every((f) => f.estado === 'nuevo') && !prev.json.creados);
    ok('teléfono de 10 dígitos = México', prev.json.filas[0].telefono === '+528112345678');
    ok('un nombre sin teléfono se reporta, no se inventa', prev.json.sin_pareja.join(' ').includes('solo un nombre'));
    const ap = await req('POST', '/drivers/importar', { cookie: dirA, body: { texto: lista, aplicar: true } });
    ok('aplicar da de alta a los nuevos', ap.json.creados === 2);
    const ap2 = await req('POST', '/drivers/importar', { cookie: dirA, body: { texto: lista, aplicar: true } });
    ok('pegarla otra vez no duplica', ap2.json.creados === 0 && ap2.json.filas.every((f) => f.estado === 'ya_existe'));
    ok('el contador no importa choferes', (await req('POST', '/drivers/importar', { cookie: conA, body: { texto: lista, aplicar: true } })).status === 403);
    const apB = await req('POST', '/drivers/importar', { cookie: dirB, body: { texto: lista } });
    ok('en otra empresa son nuevos (no ve los de A)', apB.json.filas.every((f) => f.estado === 'nuevo'));

    console.log('\nAlta de camión');
    const nt = await req('POST', '/trucks', { cookie: dirA, body: { empresa: 'NeoHaul', unidad: '07', placas: 'rx 01 99 b' } });
    ok('camión nuevo: nombre con placa y número, y es propio', nt.status === 201 && nt.json.unidad === 'RX-01-99-B (07)' && nt.json.propio === true);
    ok('la misma placa escrita distinto no se duplica', (await req('POST', '/trucks', { cookie: dirA, body: { empresa: 'NeoHaul', unidad: '08', placas: 'RX0199B' } })).status === 409);
    ok('otra empresa sí puede tener esa placa', (await req('POST', '/trucks', { cookie: dirB, body: { empresa: 'NeoHaul', unidad: '07', placas: 'RX-01-99-B' } })).status === 201);
    ok('el contador no da de alta camiones', (await req('POST', '/trucks', { cookie: conA, body: { empresa: 'NeoHaul', unidad: '09' } })).status === 403);

    console.log('\nCuentas iniciales');
    const schSrc = fs.readFileSync(path.join(__dirname, 'src', 'schema.js'), 'utf8');
    ok('las cuentas iniciales entran con must_change y solo si el correo no existe', /SELECT :t,:e,:n,:r,:h,TRUE WHERE NOT EXISTS/.test(schSrc));
    ok('en el repo solo vive el hash, nunca la contraseña', require('./src/schema').CUENTAS_INICIALES.every((c) => /^\$2[ab]\$12\$/.test(c[3])));

    console.log('\nDalia como guía de la app');
    const MAN = require('./src/manual'), appSrcM = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const botones = [].concat(...Object.values(MAN.MANUAL).map((t) => t.pasos.join(' ').match(/"([^"]+)"/g) || [])).map((x) => x.slice(1, -1)).filter((x) => x.length >= 3);
    const faltan = [...new Set(botones)].filter((b) => !appSrcM.includes(b));
    ok('cada botón que nombra el manual existe en la app (no se desfasa)', !faltan.length, faltan.join(' | '));
    ok('el manual encuentra "subir foto del ticket"', Object.keys(MAN.buscar('quiero subir una foto del ticket')).includes('viaje_foto'));
    ok('el manual encuentra PPS, choferes y estimación', ['pps', 'choferes', 'estimaciones'].every((k, i) => Object.keys(MAN.buscar(['cómo cargo el PPS', 'dar de alta un chofer nuevo', 'cómo armo la estimación'][i])).includes(k)));
    const sinModelo = await require('./src/dalia').responder([{ role: 'user', content: '¿Cómo subo la foto del ticket?' }], { tenant: A, empresa: 'X', rol: 'capturista', D: router._daliaDeps() });
    ok('sin modelo, "cómo hago" se responde con el manual (botón exacto)', /Subir foto del ticket/.test(sinModelo.reply) && sinModelo.composed_by === 'manual', sinModelo.reply.slice(0, 120));
    ok('manual.js no llega a ningún modelo', !/anthropic|require\(['"]\.\/llm/.test(fs.readFileSync(path.join(__dirname, 'src', 'manual.js'), 'utf8')));
    ok('la herramienta manual_de_uso no recibe tenant', !JSON.stringify(require('./src/dalia').TOOLS.find((t) => t.name === 'manual_de_uso').input_schema).includes('tenant'));

    console.log('\nNeural Findings');
    const HZ = require('./src/hallazgos');
    const hz0 = HZ.hallazgos({ semanas: [], alertas: [] }, {});
    ok('sin viajes: pide el dato y no inventa riesgos', hz0.length === 1 && hz0[0].codigo === 'NH-SIN-VIAJES');
    const semR = [1, 2, 3, 4, 5].map((i) => ({ semana: '2026-10-0' + i, ingresos: 100000, costos: i === 3 ? 300000 : 80000, neto: i === 3 ? -200000 : 20000 }));
    const hz1 = HZ.hallazgos({ semanas: semR, ultimas_8: { ingresos: 500000, costos: 620000, neto: -120000 }, cartera: { total: 100000, vencido: 40000, plazo: 30 },
      montecarlo: { caminos: 2000, semanas_historia: 5, prob_perdida_en: { 4: 0.5, 8: 0.4, 13: 0.3 }, final: { p5: -90000 } }, alertas: [], camiones: [], embudo: [] }, { clientes_n: 1, nominas_4s: 0 });
    const cod = hz1.map((h) => h.codigo);
    ok('margen negativo, riesgo alto y cartera vencida salen como críticos', ['NH-MARGEN', 'NH-PERDIDA', 'NH-VENCIDO'].every((c) => hz1.find((h) => h.codigo === c && h.severidad === 'critico')));
    ok('la peor semana se nombra con su cifra real', (hz1.find((h) => h.codigo === 'NH-SEMANAS-ROJAS') || {}).impacto === 200000);
    ok('falta de nómina y un solo cliente se piden como oportunidad', cod.includes('NH-SIN-NOMINA') && cod.includes('NH-UN-CLIENTE'));
    ok('ordenados: críticos primero', hz1.findIndex((h) => h.severidad !== 'critico') > 0 && hz1.slice(hz1.findIndex((h) => h.severidad !== 'critico')).every((h) => h.severidad !== 'critico'));
    const hz2 = HZ.hallazgos({ semanas: semR.map((w) => ({ ...w, costos: 50000, neto: 50000 })), ultimas_8: { ingresos: 500000, costos: 250000, neto: 250000 }, cartera: { total: 0, vencido: 0 },
      montecarlo: { caminos: 2000, prob_perdida_en: { 4: 0, 8: 0, 13: 0 }, final: { p5: 100000 } }, alertas: [], camiones: [], embudo: [] }, { clientes_n: 3, nominas_4s: 4 });
    ok('operación sana: no hay hallazgos inventados', hz2.length === 0, JSON.stringify(hz2.map((h) => h.codigo)));
    ok('el archivo de hallazgos no llega a un modelo ni a la base', !/require\(['"](\.\/(llm|db)|@anthropic)/.test(fs.readFileSync(path.join(__dirname, 'src', 'hallazgos.js'), 'utf8')));
    ok('el tablero devuelve hallazgos', Array.isArray((await req('GET', '/salud', { cookie: dirA })).json.hallazgos));

    console.log('\nPlan de mejoras dic-2026 (documento NeoHaul – HTR)');
    {
    ok('semana de jueves a miércoles: S48 = 19 al 25 nov 2026', M.inicioSemana('2026-11-25', 3) === '2026-11-19' && M.inicioSemana('2026-11-19', 3) === '2026-11-19' && M.inicioSemana('2026-11-18', 3) === '2026-11-12' && M.numeroSemana('2026-11-19') === 48);
    ok('semana de lunes sigue igual', M.inicioSemana('2026-11-15', 0) === '2026-11-09');
    const obrasP = [{ id: 1, nombre: 'N22 Saltillo', clave: 'N22' }, { id: 2, nombre: 'N18 Santiago Carretera Nacional', clave: 'N18' }, { id: 3, nombre: 'Structor', clave: 'STRUCTOR' }];
    const pp = D.parsePedido('Para Santiago, cuatro camiones cortos para mañana', { obras: obrasP, hoy: '2026-12-01' });
    ok('pedido de WhatsApp: obra, 4 camiones cortos, mañana', pp.obra_id === 2 && pp.camiones === 4 && pp.tipo === 'Torton' && pp.fecha === '2026-12-02', JSON.stringify(pp));
    const pq = D.parsePedido('mándame unos camiones', { obras: obrasP, hoy: '2026-12-01' });
    ok('pedido sin obra ni cantidad: no adivina, lo dice', pq.obra_id === null && pq.camiones === null && pq.dudas.length >= 2);
    ok('"el jueves" dicho el jueves es el de la semana que viene', D.parsePedido('3 camiones el jueves a la N22', { obras: obrasP, hoy: '2026-12-03' }).fecha === '2026-12-10');
    const tfs = [{ id: 1, material: 'asfalto', planta_id: 10 }, { id: 2, material: 'asfalto', planta_id: 11 }, { id: 3, material: 'asfalto', planta_id: 10, obra_id: 5 }];
    ok('tarifa: la de la planta y la obra gana', D.elegirTarifa(tfs, { planta_id: 10, obra_id: 5 }).tarifa_id === 3);
    ok('tarifa de otra planta queda fuera', D.elegirTarifa(tfs, { planta_id: 11, obra_id: 9 }).tarifa_id === 2);
    ok('tarifa empatada: no elige, devuelve candidatas', D.elegirTarifa([{ id: 1, planta_id: 10 }, { id: 2, planta_id: 10 }], { planta_id: 10 }).tarifa_id === null);
    const alD = D.compararDocs({ boleta: { toneladas: 21.04, fecha: '2026-11-23', cliente: 'Structor' }, remision: { unidad: '006', toneladas: 20, fecha: '2026-11-24', firmada: 'no' }, camion: 'RG-06-35-B (01)', cantidad: 21.04, unidad: 'tonelada' });
    ok('boleta contra remisión: unidad, toneladas, fecha y firma', ['remision_unidad_distinta', 'toneladas_distintas', 'fecha_distinta', 'remision_sin_firma'].every((c) => alD.some((a) => a.codigo === c)));
    ok('boleta y remisión iguales: ninguna alerta', D.compararDocs({ boleta: { toneladas: 20, fecha: '2026-11-23' }, remision: { unidad: '01', toneladas: 20, fecha: '2026-11-23', firmada: 'si' }, camion: 'RG-06-35-B (01)', cantidad: 20, unidad: 'tonelada' }).length === 0);
    // Plantillas reales (fotos 2026-12-29): vale HTR No. 42223 y remisión HTR Folio 1370.
    const v42223 = D.cleanOcr({ vale_no: '42223', folio: '33257', pedido: '33257', fecha: '05/11/2026', hora: '20:01', fecha_escrita: '05-11-26', placas: 'RM1910B', placas_escritas: 'RM1910B',
      cliente: 'Inovacrest 2026', producto: 'Marshall 1/2', destino: 'San Nicolás', operador: 'Hector', temperatura: '177 C', transportista: 'HTR',
      peso_bruto: '8480 kg', peso_tara: '3700 kg TARA MANUAL', peso_neto: '4780 kg', entrego: 'Sauls', firmado: 'no', legible: 'si' });
    ok('vale 42223: 4780 kg -> 4.78 t, tara manual y otro transportista avisados, sin firma guardado', v42223.toneladas === 4.78 && v42223.origen_toneladas === 'kg_a_t'
      && v42223.avisos.includes('tara_manual') && v42223.avisos.includes('otro_transportista') && !v42223.avisos.includes('neto_no_cuadra') && v42223.fecha === '2026-11-05' && v42223.firmado === 'no' && v42223.entrego === 'Sauls');
    ok('vale 42223: limpiar su propia salida da lo mismo', JSON.stringify(D.cleanOcr(v42223)) === JSON.stringify(v42223));
    const r1370 = D.cleanRemision({ folio: '1370', fecha: '10 11 26', cliente: 'UROS', obra: 'De Acueducto Para Valle Alto', placas: 'RG0636B', unidad: 'GNH003', material: 'BASE', toneladas: '14 Mts', firmada: 'si', legible: 'si' });
    ok('remisión 1370: fecha en casillas leída, "14 Mts" en columna de toneladas pasa a m3', r1370.fecha === '2026-11-10' && r1370.m3 === 14 && r1370.toneladas === null && r1370.placas === 'RG0636B');
    ok('remisión 1370: limpiar su propia salida da lo mismo', JSON.stringify(D.cleanRemision(r1370)) === JSON.stringify(r1370));
    const sgR = D.sugerirRemision(r1370, { trucks: [{ id: 1, placas: 'RG-06-35-B', unidad: 'RG-06-35-B (01)' }, { id: 3, placas: 'RG-06-36-B', unidad: 'RG-06-36-B (03)' }],
      obras: [{ id: 7, nombre: 'Acueducto Valle Alto', clave: 'ACUEDUCTO' }, { id: 8, nombre: 'Bacheo Santiago', clave: 'E18' }] });
    ok('remisión 1370: camión por placas y obra por palabras', sgR.truck_id === 3 && sgR.obra_id === 7);
    ok('remisión 1370: sin placas, el No. Eco GNH003 encuentra la unidad 03', D.sugerirRemision({ unidad: 'GNH003' }, { trucks: [{ id: 3, unidad: 'RG-06-36-B (03)' }, { id: 1, unidad: 'RG-06-35-B (01)' }] }).truck_id === 3);
    ok('placas de la remisión distintas al camión: alerta', D.compararDocs({ remision: { placas: 'RG0636B' }, placas: 'RG-06-35-B' }).some((a) => a.codigo === 'remision_placas_distintas')
      && !D.compararDocs({ remision: { placas: 'RG0636B' }, placas: 'RG-06-36-B' }).length);
    ok('remisión: un número absurdo no pasa', D.cleanRemision({ m3: '500', toneladas: '20 t', viajes: '7' }).m3 === null && D.cleanRemision({ toneladas: '20 t' }).toneladas === 20);
    const cz = D.cruzarViajes([{ ticket: 'A1', fecha: '2026-11-03', toneladas: 20 }, { ticket: 'A2', fecha: '2026-11-03', toneladas: 25 }, { ticket: 'A9', fecha: '2026-11-03', toneladas: 5 }],
      [{ id: 1, ticket_no: 'A1', fecha: '2026-11-03', cantidad: 20, unidad: 'tonelada' }, { id: 2, ticket_no: 'A2', fecha: '2026-11-03', cantidad: 20, unidad: 'tonelada' }, { id: 3, ticket_no: 'A7', fecha: '2026-11-03', cantidad: 9, unidad: 'tonelada' }]);
    ok('cruce: coincide, difiere, solo planta y solo NeoHaul', cz.coinciden.length === 1 && cz.diferencias.length === 1 && cz.diferencias[0].diferencias.includes('toneladas') && cz.solo_planta.length === 1 && cz.solo_neohaul.length === 1);

    ok('el capturista no cambia el día de la semana', (await req('PUT', '/ajustes/semana', { cookie: capA, body: { semana_inicio: 3 } })).status === 404);
    ok('el director pone la semana de jueves', (await req('PUT', '/ajustes/semana', { cookie: dirA, body: { semana_inicio: 3 } })).json.semana_inicio === 3);
    const nS = (await req('GET', '/nomina?semana=2026-11-25', { cookie: dirA })).json;
    ok('la nómina usa la semana de jueves y su número', nS.semana === '2026-11-19' && nS.numero === 48);
    const nTrip = (await req('GET', '/nomina?semana=2026-11-03', { cookie: dirA })).json;
    const fDrv = nTrip.filas.find((x) => x.driver_id === drv.id);
    ok('los días con viaje vienen como asistencia', fDrv && fDrv.nuevo && fDrv.dias.mar === 'asistio', JSON.stringify(fDrv && fDrv.dias));
    await req('PUT', '/nomina/config', { cookie: dirA, body: { comision_pct: 8, comision_min: 8, comision_max: 10, bono_puntualidad: 100, bono_asistencia: 200, descontar_faltas: false, dias_base: 7 } });
    const nr = (await req('PUT', '/nomina', { cookie: dirA, body: { driver_id: drv.id, semana: '2026-12-10', dias: { jue: 'asistio', vie: 'retardo' }, salario: 1000, bonos: 0 } })).json;
    ok('retardo quita el premio de puntualidad pero no el de asistencia', near(nr.bono_puntualidad, 0) && near(nr.bono_asistencia, 200) && near(nr.total, 1200), JSON.stringify(nr));
    const comp = await req('POST', '/nomina/componentes', { cookie: capA, body: { semana: '2026-11-25', empresa: 'Servicios SIT', concepto: 'Nómina registrada', periodicidad: 'semanal', monto: 46757.95 } });
    await req('POST', '/nomina/componentes', { cookie: capA, body: { semana: '2026-11-20', empresa: 'Gerencia SIT', periodicidad: 'catorcenal', monto: 11835.43 } });
    const cg = (await req('GET', '/nomina/componentes?semana=2026-11-19', { cookie: dirA })).json;
    ok('componentes de la nómina suman al centavo en su semana', comp.status === 201 && cg.filas.length === 2 && near(cg.total, 58593.38), JSON.stringify(cg.total));
    ok('B no borra un componente de A', (await req('DELETE', '/nomina/componentes/' + comp.json.id, { cookie: dirB })).status === 404);

    const plA = (await req('POST', '/plantas', { cookie: dirA, body: { nombre: 'Planta SIT', clave: 'PSIT' } })).json;
    const plB = (await req('POST', '/plantas', { cookie: dirB, body: { nombre: 'Planta B' } })).json;
    ok('una tarifa no se liga a la planta de otra empresa', (await req('POST', '/tarifas', { cookie: dirA, body: { nombre: 'X', unidad: 'viaje', precio: 1, planta_id: plB.id } })).status === 404);
    const tPl = (await req('POST', '/tarifas', { cookie: dirA, body: { nombre: 'Planta SIT a Obra SIT', unidad: 'tonelada', precio: 150, planta_id: plA.id, obra_id: obra.id } })).json;
    ok('sugiere la tarifa de esa planta y esa obra', (await req('GET', `/tarifas/sugerir?planta_id=${plA.id}&obra_id=${obra.id}`, { cookie: capA })).json.tarifa_id === tPl.id);
    const vr = await req('POST', '/viajes', { cookie: capA, body: { fecha: '2026-12-11', obra_id: obra.id, tarifa_id: tPl.id, planta_id: plA.id, truck_id: t1.id, cantidad: 21.04, ticket_no: 'R-1',
      ocr: { folio: 'R-1', fecha: '11/12/2026', peso_neto: '21040 kg', cliente: 'Structor' }, remision_ocr: { folio: '5200', unidad: '006', toneladas: '20', fecha: '11/12/2026', firmada: 'no', m3: '14' } } });
    const vrc = vr.json || {};
    ok('viaje con boleta y remisión: alertas, cliente final y m³', vr.status === 201 && vrc.remision_no === '5200' && vrc.cliente_final === 'Structor' && Number(vrc.m3) === 14 && (vrc.alertas || []).some((a) => a.codigo === 'remision_unidad_distinta') && (vrc.alertas || []).some((a) => a.codigo === 'remision_sin_firma'), JSON.stringify(vrc.alertas));
    ok('el importe sigue saliendo de la tarifa', near(vrc.importe, 3156));
    ok('la planta de otra empresa no entra a un viaje', (await req('POST', '/viajes', { cookie: capA, body: { fecha: '2026-12-11', obra_id: obra.id, tarifa_id: tPl.id, planta_id: plB.id, cantidad: 1 } })).status === 404);

    const lp = (await req('POST', '/pedidos/leer', { cookie: capA, body: { texto: 'Para la Obra SIT, tres camiones para mañana' } })).json;
    ok('el pedido pegado propone la obra y los camiones, sin guardar', lp.obra_id === obra.id && lp.camiones === 3 && !(await sel('SELECT id FROM nh_pedidos WHERE tenant_id=:t AND camiones=3', { t: A })).length);

    const csvP = 'Fecha,Boleta,Toneladas\n2026-11-04,T-101,25\n2026-11-04,X-999,10\n';
    const cr = await req('POST', '/viajes/cruce', { cookie: capA, raw: multipart({}, 'archivo', { name: 'planta.csv', type: 'text/csv', data: Buffer.from(csvP) }) });
    ok('cruce con el Excel de la planta: diferencia y faltante, sin escribir', cr.status === 200 && cr.json.diferencias.some((x) => x.ticket === 'T-101') && cr.json.solo_planta.some((x) => x.ticket === 'X-999'), JSON.stringify(cr.json && { d: cr.json.diferencias.length, p: cr.json.solo_planta.length, e: cr.json.error }));
    ok('el cruce de B no ve los viajes de A', ((await req('POST', '/viajes/cruce', { cookie: dirB, raw: multipart({}, 'archivo', { name: 'planta.csv', type: 'text/csv', data: Buffer.from(csvP) }) })).json.diferencias || []).length === 0);

    ok('caja chica sin camión ni obra = 400', (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-12-10', proveedor: 'Caseta SIT', categoria: 'casetas', total: 450, pago: 'caja_chica' } })).status === 400);
    const ccj = (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-12-10', proveedor: 'Caseta SIT', categoria: 'casetas', total: 450, pago: 'caja_chica', truck_id: t1.id, saldo: 450 } })).json;
    ok('gasto de caja chica nace pagado y sin saldo', ccj.pago === 'caja_chica' && ccj.estado === 'pagado' && near(ccj.saldo, 0));
    await req('POST', '/caja-chica', { cookie: capA, body: { fecha: '2026-12-09', monto: 1000 } });
    const cj = (await req('GET', '/caja-chica?desde=2026-12-01&hasta=2026-12-31', { cookie: conA })).json;
    ok('saldo del fondo = repuesto menos gastado', near(cj.saldo, 550) && cj.movimientos.length === 2, JSON.stringify(cj.saldo));
    ok('un gasto de caja chica no se programa en el PPS', (await req('PATCH', '/gastos/' + ccj.id, { cookie: dirA, body: { estado: 'programado' } })).status === 409);

    const [[dz]] = await db.query("INSERT INTO nh_gastos (tenant_id,fecha,proveedor,folio,categoria,total,saldo,origen) VALUES (:t,'2026-12-07','Gasolinera SIT','D-1','diesel',2000,2000,'cfdi') RETURNING id", { replacements: { t: A } });
    const [[pv]] = await db.query("INSERT INTO nh_gastos (tenant_id,fecha,proveedor,folio,categoria,total,saldo) VALUES (:t,'2025-09-01','HTR Infraestructura','H-1','otros',1000,1000) RETURNING id", { replacements: { t: A } });
    ok('diésel de la gasolinera sin autorizar no se programa', (await req('PATCH', '/gastos/' + dz.id, { cookie: dirA, body: { estado: 'programado' } })).json.error === 'diesel_sin_autorizar');
    ok('el capturista no autoriza diésel', (await req('POST', `/gastos/${dz.id}/autorizar`, { cookie: capA, body: {} })).status === 404);
    ok('el capturista no programa pagos (es la decisión del jueves)', (await req('PATCH', '/gastos/' + pv.id, { cookie: capA, body: { estado: 'programado' } })).status === 403);
    ok('el director autoriza', !!(await req('POST', `/gastos/${dz.id}/autorizar`, { cookie: dirA, body: {} })).json.autorizado_at);
    const ds = (await req('PUT', '/pps/disponible', { cookie: dirA, body: { semana: '2026-12-11', disponible: 2500 } })).json;
    ok('el saldo del jueves se guarda en su semana', ds.semana === '2026-12-10' && near(ds.disponible, 2500));
    ok('abono mayor que el saldo = 400', (await req('POST', '/pps/decision', { cookie: dirA, body: { semana: '2026-12-10', gasto_id: dz.id, decision: 'parcial', monto: 2500 } })).status === 400);
    let dd = (await req('POST', '/pps/decision', { cookie: dirA, body: { semana: '2026-12-10', gasto_id: dz.id, decision: 'si' } })).json;
    dd = (await req('POST', '/pps/decision', { cookie: dirA, body: { semana: '2026-12-10', gasto_id: pv.id, decision: 'parcial', monto: 300 } })).json;
    ok('propuesta y remanente al centavo', near(dd.propuesta, 2300) && near(dd.remanente, 200), JSON.stringify({ p: dd.propuesta, r: dd.remanente }));
    ok('la factura de más de 90 días se cuenta aparte', dd.antiguas.n >= 1 && dd.filas.find((g) => g.id === pv.id).dias > 90);
    ok('la caja chica no aparece en la decisión', !dd.filas.some((g) => g.id === ccj.id));
    ok('el contador no decide pagos', (await req('POST', '/pps/decision', { cookie: conA, body: { gasto_id: pv.id, decision: 'no' } })).status === 403);
    ok('B no decide sobre una factura de A', (await req('POST', '/pps/decision', { cookie: dirB, body: { gasto_id: pv.id, decision: 'no' } })).status === 404);
    const dNo = (await req('POST', '/pps/decision', { cookie: dirA, body: { semana: '2026-12-10', gasto_id: pv.id, decision: 'no' } })).json;
    ok('"No" la quita de la propuesta', near(dNo.propuesta, 2000) && dNo.filas.find((g) => g.id === pv.id).decision === 'no');

    const tbP = (await req('GET', '/tablero?desde=2026-12-11', { cookie: dirA })).json;
    ok('el tablero trae la agenda de la semana y la posición con HTR', tbP.desde === '2026-12-10' && tbP.agenda.length === 6 && tbP.htr && near(tbP.htr.le_debemos.saldo, 1000), JSON.stringify({ d: tbP.desde, h: tbP.htr && tbP.htr.le_debemos }));
    ok('agenda: el jueves pide el saldo en banco y ya lo tiene', tbP.agenda.find((a) => a.dia === 'jueves').listo === true);
    ok('Dalia lee la decisión del jueves y la caja chica', (await require('./src/dalia').TOOLS.map((t) => t.name)).includes('decision_pps') && require('./src/dalia').TOOLS.some((t) => t.name === 'caja_chica'));
    ok('el lector de remisiones no calcula importes', !/importe|M\.|money/.test(fs.readFileSync(path.join(__dirname, 'src', 'llm.js'), 'utf8').split('SYSTEM_REMISION')[1].split('function leerImagen')[0]));

    console.log('\nFase 2 dic-2026: gasto del viaje, resultado por obra y antigüedad de lo que se debe');
    const AN = require('./src/analytics');
    const ap = AN.antiguedadPagar([{ id: 1, fecha: '2026-11-02', proveedor: 'P', saldo: '0.10' }, { id: 2, fecha: '2026-11-01', proveedor: 'P', saldo: '0.20' },
      { id: 3, fecha: '2026-09-03', proveedor: 'Q', saldo: 5 }, { id: 4, fecha: '2026-09-02', proveedor: 'Q', saldo: 7, revisado_at: '2026-12-01' }], '2026-12-02');
    ok('antigüedad: 30 días va en 0-30, 31 en 31-60, 90 en 61-90 y 91 en más de 90; suma al centavo',
      ap.tramos.d0_30.monto === 10 && ap.tramos.d31_60.monto === 20 && ap.tramos.d61_90.monto === 500 && ap.tramos.d90_mas.monto === 700 && ap.total === 1230, JSON.stringify(ap.tramos));
    ok('antigüedad: la factura confirmada con el proveedor no cuenta como sin revisar', ap.mas_de_90.length === 1 && ap.sin_revisar === 0);
    const ro0 = AN.resultadoObras([{ obra_id: 1, obra: 'O', n: 2, importe: '0.10' }], [{ obra_id: 1, obra: 'O', categoria: 'renta_equipo', total: '0.20' }, { obra_id: 2, obra: 'Solo gasto', categoria: 'otros', total: 3 }]);
    ok('resultado por obra en centavos; una obra con gasto y sin viajes también sale', ro0.filas.find((f) => f.obra_id === 1).resultado === -10 && ro0.filas.find((f) => f.obra_id === 2).resultado === -300 && ro0.total.resultado === -310);
    const HH = require('./src/hallazgos');
    const h1 = HH.hallazgos({ semanas: [{ semana: 'x', ingresos: 1, costos: 0, neto: 1 }] }, { pagar_90: { n: 3, saldo: 100000, sin_revisar: 2 }, obras_pierden: [{ obra: 'Obra X', ingresos: 100, directos: 300, resultado: -200 }] });
    ok('hallazgos: facturas viejas sin confirmar y obra donde los gastos superan lo cobrado', h1.some((h) => h.codigo === 'NH-PAGAR-VIEJO') && h1.some((h) => h.codigo === 'NH-OBRA-PIERDE'));
    ok('hallazgos: todo confirmado con el proveedor = no se pide', !HH.hallazgos({ semanas: [] }, { pagar_90: { n: 3, saldo: 100, sin_revisar: 0 } }).some((h) => h.codigo === 'NH-PAGAR-VIEJO'));

    {
      const q = (x, r) => db.query(x, { replacements: r || {} });
      await q("INSERT INTO nh_tarifas (tenant_id,nombre,material,unidad,precio,por_confirmar) VALUES (:t,'Priv. Bodega Aurrera · carpeta o fresado','carpeta','tonelada',210,TRUE)", { t: A });
      await q("INSERT INTO nh_tarifas (tenant_id,nombre,material,unidad,precio,por_confirmar) VALUES (:t,'Priv. Bodega Aurrera · carpeta o fresado','carpeta','tonelada',230,TRUE)", { t: B });
      await require('./src/schema').ajusteAurrera(q); await require('./src/schema').ajusteAurrera(q);
      const [ta] = await q("SELECT nombre, unidad, precio, por_confirmar FROM nh_tarifas WHERE tenant_id=:t AND nombre ILIKE 'Priv. Bodega Aurrera%' ORDER BY nombre", { t: A });
      ok('Bodega Aurrera confirmada: $210 por tonelada y escombro/fresado a 20 t = $4,200 por viaje, una sola vez', ta.length === 2 && ta.every((x) => !x.por_confirmar)
        && ta.some((x) => x.unidad === 'tonelada' && near(x.precio, 210)) && ta.some((x) => x.unidad === 'viaje' && near(x.precio, 4200)), JSON.stringify(ta));
      const [tb] = await q("SELECT por_confirmar FROM nh_tarifas WHERE tenant_id=:t AND nombre ILIKE 'Priv. Bodega Aurrera%'", { t: B });
      ok('una tarifa de Aurrera ya editada a mano no se toca', tb.length === 1 && tb[0].por_confirmar === true);
      const [[rA]] = await q("INSERT INTO nh_tarifas (tenant_id,nombre,material,unidad,precio) VALUES (:t,'Recuperado (reciclado)','recuperado','tonelada',150) RETURNING id", { t: A });
      const [[rB]] = await q("INSERT INTO nh_tarifas (tenant_id,nombre,material,unidad,precio) VALUES (:t,'Recuperado (reciclado)','recuperado','tonelada',150) RETURNING id", { t: B });
      await q("INSERT INTO nh_viajes (tenant_id,fecha,obra_id,tarifa_id,cantidad,unidad,precio_unitario,importe) VALUES (:t,'2026-11-20',:o,:r,20,'tonelada',150,3000)", { t: B, o: obraB.id, r: rB.id });
      await require('./src/schema').ajusteRecuperado(q); await require('./src/schema').ajusteRecuperado(q);
      const [[ra]] = await q('SELECT unidad, precio, nombre FROM nh_tarifas WHERE id=:id', { id: rA.id });
      const [rb] = await q("SELECT id, unidad, precio, active FROM nh_tarifas WHERE tenant_id=:t AND material='recuperado' ORDER BY id", { t: B });
      const [[vb]] = await q('SELECT importe, unidad FROM nh_viajes WHERE tenant_id=:t AND tarifa_id=:r', { t: B, r: rB.id });
      ok('recuperado: sin viajes se corrige a 20 t por viaje ($3,000); con viajes la vieja se retira intacta y la nueva entra una sola vez',
        ra.unidad === 'viaje' && near(ra.precio, 3000) && rb.length === 2 && !rb[0].active && rb[0].unidad === 'tonelada' && rb[1].unidad === 'viaje' && near(rb[1].precio, 3000) && near(vb.importe, 3000) && vb.unidad === 'tonelada', JSON.stringify({ ra, rb }));
    }
    const obra2 = (await req('POST', '/obras', { cookie: dirA, body: { client_id: cl.id, nombre: 'Obra SIT 2' } })).json;
    const gvj = await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-12-11', proveedor: 'Rentas SIT', categoria: 'renta_equipo', total: 2000, concepto: 'Plataforma', viaje_id: vrc.id } });
    ok('gasto del viaje: toma la obra del viaje y queda ligado', gvj.status === 201 && gvj.json.obra_id === obra.id && gvj.json.viaje_id === vrc.id && gvj.json.categoria === 'renta_equipo', JSON.stringify(gvj.json));
    ok('gasto del viaje con otra obra = 400', (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-12-11', proveedor: 'R', total: 1, viaje_id: vrc.id, obra_id: obra2.id } })).json.error === 'obra_distinta_del_viaje');
    ok('B no carga un gasto al viaje de A', (await req('POST', '/gastos', { cookie: dirB, body: { fecha: '2026-12-11', proveedor: 'R', total: 1, viaje_id: vrc.id } })).status === 404);
    const gcj = (await req('POST', '/gastos', { cookie: capA, body: { fecha: '2026-12-11', proveedor: 'Maniobra SIT', categoria: 'maniobras', total: 300.5, viaje_id: vrc.id, pago: 'caja_chica' } })).json;
    ok('gasto del viaje pagado con caja chica: va a la obra y nace pagado', gcj.obra_id === obra.id && gcj.estado === 'pagado');
    const [[ing]] = await db.query("SELECT COALESCE(SUM(importe),0) AS s, COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t AND obra_id=:o AND fecha='2026-12-11'", { replacements: { t: A, o: obra.id } });
    const ro = (await req('GET', '/obras/resultado?desde=2026-12-11&hasta=2026-12-11', { cookie: conA })).json;
    const fo = (ro.filas || []).find((f) => f.obra_id === obra.id) || {};
    ok('resultado por obra: cobrado menos renta y maniobra, al centavo', near(fo.ingresos, Number(ing.s)) && fo.viajes === ing.n && near(fo.directos, 2300.5) && near(fo.por_categoria.renta_equipo, 2000) && near(fo.resultado, Number(ing.s) - 2300.5), JSON.stringify(fo));
    ok('resultado por obra de B no ve las obras de A', !((await req('GET', '/obras/resultado?desde=2026-12-01&hasta=2026-12-31', { cookie: dirB })).json.filas || []).some((f) => f.obra_id === obra.id));
    ok('resultado por obra: fechas al revés = 400', (await req('GET', '/obras/resultado?desde=2026-12-31&hasta=2026-12-01', { cookie: dirA })).status === 400);

    const an = (await req('GET', '/gastos/antiguedad', { cookie: conA })).json;
    const vieja = an.mas_de_90.find((x) => x.id === pv.id);
    ok('antigüedad: la factura de sep-2025 sale en más de 90 días, sin confirmar', !!vieja && !vieja.revisado && an.tramos.d90_mas.n >= 1 && !an.mas_de_90.some((x) => x.id === ccj.id));
    ok('confirmar con el proveedor sin nota = 400', (await req('POST', `/gastos/${pv.id}/revisar`, { cookie: capA, body: {} })).status === 400);
    ok('el contador no confirma', (await req('POST', `/gastos/${pv.id}/revisar`, { cookie: conA, body: { nota: 'x' } })).status >= 400);
    ok('B no confirma una factura de A', (await req('POST', `/gastos/${pv.id}/revisar`, { cookie: dirB, body: { nota: 'x' } })).status === 404);
    const rv = (await req('POST', `/gastos/${pv.id}/revisar`, { cookie: capA, body: { nota: 'El saldo sigue vigente' } })).json;
    const [[pvAfter]] = await db.query('SELECT saldo, total FROM nh_gastos WHERE id=:id', { replacements: { id: pv.id } });
    ok('confirmado con el proveedor: queda la nota y no cambia ningún monto', !!rv.revisado_at && rv.revisado_nota === 'El saldo sigue vigente' && near(pvAfter.saldo, 1000) && near(pvAfter.total, 1000));
    ok('ya no cuenta como sin confirmar', (await req('GET', '/gastos/antiguedad', { cookie: dirA })).json.mas_de_90.find((x) => x.id === pv.id).revisado === true);
    const salA = (await req('GET', '/salud', { cookie: dirA })).json;
    ok('la salud trae los hallazgos con las cifras nuevas sin romperse', Array.isArray(salA.hallazgos));
    ok('Dalia lee la antigüedad y el resultado por obra', ['antiguedad_por_pagar', 'resultado_por_obra'].every((n) => require('./src/dalia').TOOLS.some((t) => t.name === n)));
    const dRo = await require('./src/dalia')._ejecutar('resultado_por_obra', { desde: '2026-12-11', hasta: '2026-12-11', tenant_id: B }, { tenant: A, rol: 'director', D: router._daliaDeps() });
    ok('Dalia: el resultado por obra es el mismo de la pantalla y un tenant_id no cambia la empresa', near(((dRo.filas || []).find((f) => f.obra_id === obra.id) || {}).resultado, fo.resultado));
    }

    console.log('\nEl cerebro de Dalia: órdenes con confirmación, foto, reportes y resumen del día');
    {
      const DL = require('./src/dalia'), ORD = require('./src/ordenes'), deps = router._daliaDeps();
      const osrc = fs.readFileSync(path.join(__dirname, 'src', 'ordenes.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      ok('ordenes.js no escribe ni llega a un modelo', !/\b(INSERT|UPDATE|DELETE\s+FROM)\b/.test(osrc) && !/anthropic/i.test(osrc));
      ok('ninguna orden puede llamar un DELETE', ORD.PASOS_PERMITIDOS.every(([m]) => m !== 'DELETE') && !ORD.pasoPermitido({ method: 'DELETE', path: '/viajes/1' }));
      ok('una orden no cancela una factura', !ORD.pasoPermitido({ method: 'PATCH', path: '/facturas/1', body: { estado: 'cancelada' } }) && ORD.pasoPermitido({ method: 'PATCH', path: '/facturas/1', body: { estado: 'emitida', folio: 'A1' } }));
      ok('una orden no llama rutas fuera de la lista (usuarios, borrar tarifas, ajustes)', !ORD.pasoPermitido({ method: 'POST', path: '/usuarios' }) && !ORD.pasoPermitido({ method: 'PATCH', path: '/usuarios/1' }) && !ORD.pasoPermitido({ method: 'DELETE', path: '/tarifas/1' }) && !ORD.pasoPermitido({ method: 'PUT', path: '/ajustes/semana' }));
      ok('ninguna orden recibe empresa ni usuario', ORD.TOOLS.every((t) => !/tenant|user_id|usuario_id/.test(JSON.stringify(t.input_schema))));
      ok('el contador no recibe órdenes; la capturista no recibe las del director', ORD.toolsPara('contador').length === 0 && !ORD.toolsPara('capturista').some((t) => t.name === 'proponer_saldo_banco') && ORD.toolsPara('director').some((t) => t.name === 'proponer_saldo_banco'));
      const lista = [{ id: 1, unidad: 'RG-06-36-B (03)', placas: 'RG-06-36-B', propio: true, empresa: 'NeoHaul' }, { id: 2, unidad: 'TTS 03', placas: 'XX1', propio: false, empresa: 'TTS' }, { id: 3, unidad: 'RM-02-22-B (04)', placas: 'RM-02-22-B', propio: true, empresa: 'NeoHaul' }];
      ok('«el 03» es el propio cuando hay uno ajeno con el mismo número', ORD.buscarCamion(lista, 'el 03').map((k) => k.id).join() === '1');
      ok('por placas sin guiones', ORD.buscarCamion(lista, 'RG0636B').map((k) => k.id).join() === '1' && ORD.buscarCamion(lista, 'GNH003').map((k) => k.id).join() === '1');
      ok('una obra ambigua devuelve las dos (se pregunta)', ORD.buscarObra([{ id: 1, nombre: 'Bacheo Santiago Norte' }, { id: 2, nombre: 'Bacheo Santiago Sur' }], 'Santiago').length === 2);
      const meCap = (await req('GET', '/auth/me', { cookie: capA })).json.user, meDir = (await req('GET', '/auth/me', { cookie: dirA })).json.user, meCon = (await req('GET', '/auth/me', { cookie: conA })).json.user;
      const fz = '2031-03-05';
      const vz = (await req('POST', '/viajes', { cookie: capA, body: { fecha: fz, obra_id: obra.id, tarifa_id: tar22.id, truck_id: t1.id, cantidad: 10 } })).json;
      ok('viaje de prueba capturado', vz && vz.estado === 'capturado');
      const cx = (rol, userId) => ({ tenant: A, rol, userId, D: deps, propuestas: [] });
      const cCap = cx('capturista', meCap.id);
      const pr = await DL._ejecutar('proponer_confirmar_viajes', { desde: fz, hasta: fz, tenant_id: B }, cCap);
      ok('la orden solo prepara: el viaje sigue sin confirmar', pr.propuesta_lista === true && (await db.query('SELECT estado FROM nh_viajes WHERE id=:id', { replacements: { id: vz.id }, type: db.QueryTypes.SELECT }))[0].estado === 'capturado');
      const pid = cCap.propuestas[0] && cCap.propuestas[0].id;
      ok('la tarjeta trae el importe calculado y no se inventa (sale de la tarifa)', !!pid && cCap.propuestas[0].lineas.some((l) => l.includes('$220.00')));
      ok('otra empresa no confirma la tarjeta', (await req('POST', `/dalia/propuestas/${pid}/confirmar`, { cookie: dirB, body: {} })).status === 404);
      ok('otra persona de la misma empresa no confirma la tarjeta', (await req('POST', `/dalia/propuestas/${pid}/confirmar`, { cookie: dirA, body: {} })).status === 404);
      const conf = await req('POST', `/dalia/propuestas/${pid}/confirmar`, { cookie: capA, body: {} });
      ok('quien la pidió confirma y se ejecuta con la ruta de la pantalla', conf.status === 200 && conf.json.ok && (await db.query('SELECT estado FROM nh_viajes WHERE id=:id', { replacements: { id: vz.id }, type: db.QueryTypes.SELECT }))[0].estado === 'confirmado');
      ok('una tarjeta se usa una sola vez', (await req('POST', `/dalia/propuestas/${pid}/confirmar`, { cookie: capA, body: {} })).status === 404);
      const act = await db.query("SELECT detail FROM nh_activity WHERE tenant_id=:t AND action IN ('viajes_confirmados','dalia_orden') ORDER BY id DESC LIMIT 3", { replacements: { t: A }, type: db.QueryTypes.SELECT });
      ok('la bitácora dice «vía Dalia»', act.some((x) => /vía Dalia/.test(x.detail || '')));
      ok('la contadora no da órdenes (herramienta)', !!(await DL._ejecutar('proponer_gasto', { concepto: 'x', total: 10, proveedor: 'X' }, cx('contador', meCon.id))).error);
      const gCon = await deps.guardarPropuesta(A, meCon.id, { tipo: 'gasto', titulo: 't', pasos: [{ method: 'POST', path: '/gastos', body: { fecha: fz, proveedor: 'X', total: 10 } }] });
      ok('la contadora tampoco confirma una tarjeta suya (solo lectura)', (await req('POST', `/dalia/propuestas/${gCon.id}/confirmar`, { cookie: conA, body: {} })).status === 403);
      ok('una propuesta con un paso prohibido no se guarda', (await deps.guardarPropuesta(A, meCap.id, { tipo: 'x', pasos: [{ method: 'DELETE', path: '/viajes/1' }] })).error === 'propuesta_invalida');
      const gExp = await deps.guardarPropuesta(A, meCap.id, { tipo: 'gasto', titulo: 't', pasos: [{ method: 'POST', path: '/gastos', body: { fecha: fz, proveedor: 'X', total: 10 } }] });
      await db.query("UPDATE nh_dalia_propuestas SET expires_at=NOW() - INTERVAL '1 minute' WHERE id=:id", { replacements: { id: gExp.id } });
      ok('una tarjeta caducada no se confirma', (await req('POST', `/dalia/propuestas/${gExp.id}/confirmar`, { cookie: capA, body: {} })).status === 404);
      const cGas = cx('capturista', meCap.id);
      const pg = await DL._ejecutar('proponer_gasto', { concepto: 'Caseta SIT', total: 350, camion: '01', caja_chica: true, fecha: fz }, cGas);
      ok('gasto de caja chica: se resuelve «01» al camión propio', pg.propuesta_lista && cGas.propuestas[0].lineas.some((l) => l.includes(t1.unidad)));
      const cg = await req('POST', `/dalia/propuestas/${cGas.propuestas[0].id}/confirmar`, { cookie: capA, body: {} });
      const gz = (await db.query("SELECT total, pago, truck_id, estado FROM nh_gastos WHERE tenant_id=:t AND concepto='Caseta SIT'", { replacements: { t: A }, type: db.QueryTypes.SELECT }))[0];
      ok('confirmado: el gasto existe con caja chica, en su camión y pagado', cg.status === 200 && gz && near(gz.total, 350) && gz.pago === 'caja_chica' && gz.truck_id === t1.id && gz.estado === 'pagado');
      ok('caja chica sin destino: pregunta, no propone', !!(await DL._ejecutar('proponer_gasto', { concepto: 'x', total: 10, caja_chica: true }, cx('capturista', meCap.id))).necesito_saber);
      const cEst = cx('capturista', meCap.id);
      const pe = await DL._ejecutar('proponer_estimacion', { obra: 'Obra SIT', fecha: fz }, cEst);
      ok('estimación: la propuesta no trae importe dictado (lo calcula la ruta)', pe.propuesta_lista && !('subtotal' in cEst.propuestas[0]) && JSON.stringify((await db.query('SELECT pasos FROM nh_dalia_propuestas WHERE id=:id', { replacements: { id: cEst.propuestas[0].id }, type: db.QueryTypes.SELECT }))[0].pasos).indexOf('subtotal') < 0);
      // Foto: el armado del viaje es puro (sin modelo). Boleta de otro transportista con tara manual, como el vale 42223.
      const bol = require('./src/docs').cleanOcr({ vale_no: '42223', folio: '33257', fecha: '05/11/2026', placas: 'RM1910B', transportista: 'HTR', peso_neto: '4780 kg', peso_tara: '3700 kg TARA MANUAL', destino: 'San Nicolas' });
      const vp = ORD.viajeDesdeLectura({ boleta: bol, remision: null, sug: { truck_id: null, obra_id: null }, sugRem: null, hoy: fz, files: { boleta: 1 },
        cat: { trucks: [{ id: t1.id, unidad: t1.unidad, placas: 'AAA111', empresa: 'NeoHaul', active: true }], obras: [{ id: obra.id, nombre: 'Obra SIT', active: true }], tarifas: [{ id: tar22.id, nombre: 'Internos SIT', unidad: 'tonelada', precio: 22, active: true }] } });
      ok('foto de otro transportista: la tarjeta lo avisa antes de confirmar', vp.alertas.some((a) => /otro transportista/.test(a)) && vp.alertas.some((a) => /MANUAL/.test(a)) && vp.alertas.some((a) => /RM1910B/.test(a)));
      ok('foto: lo que falta va en opciones y el importe no viene en el cuerpo', vp.opciones && vp.opciones.obra_id && vp.faltan.includes('obra') && !('importe' in vp.pasos[0].body) && !('precio_unitario' in vp.pasos[0].body));
      vp.pasos[0].body.ticket_file_id = null; vp.pasos[0].body.fecha = fz;
      const gv = await deps.guardarPropuesta(A, meCap.id, vp);
      ok('elegir una obra que no estaba en las opciones = 400', (await req('POST', `/dalia/propuestas/${gv.id}/confirmar`, { cookie: capA, body: { elecciones: { obra_id: obraB.id } } })).json.error === 'eleccion_invalida');
      ok('sin escoger la tarifa que faltó = 400 (y la tarjeta sigue viva)', (await req('POST', `/dalia/propuestas/${gv.id}/confirmar`, { cookie: capA, body: { elecciones: { obra_id: obra.id } } })).json.error === 'falta_eleccion');
      const vok = await req('POST', `/dalia/propuestas/${gv.id}/confirmar`, { cookie: capA, body: { elecciones: { obra_id: obra.id, tarifa_id: tar22.id } } });
      const vnew = (await db.query("SELECT cantidad, importe, estado FROM nh_viajes WHERE tenant_id=:t AND vale_no='42223'", { replacements: { t: A }, type: db.QueryTypes.SELECT }))[0];
      ok('viaje desde la foto: 4.78 t por la tarifa, capturado sin confirmar', vok.status === 200 && vnew && near(vnew.cantidad, 4.78) && near(vnew.importe, 105.16) && vnew.estado === 'capturado', JSON.stringify(vok.json) + ' ' + JSON.stringify(vnew));
      ok('foto sin archivo = 400', (await req('POST', '/dalia/foto', { cookie: capA, raw: multipart({}, 'otro', { name: 'a.txt', type: 'text/plain', data: Buffer.from('x') }) })).status === 400);
      const rd = await req('GET', '/dalia/resumen', { cookie: conA });
      ok('resumen del día: lo lee el contador y trae renglones', rd.status === 200 && Array.isArray(rd.json.lineas) && typeof rd.json.texto === 'string');
      ok('resumen del día: B no ve lo de A', !((await req('GET', '/dalia/resumen', { cookie: dirB })).json.lineas || []).some((l) => /Obra SIT/.test(l.texto)));
      const rep = await req('POST', '/reportes', { cookie: conA, body: { plantilla: 'relacion_viajes', desde: fz, hasta: fz } });
      const [vsum] = await db.query('SELECT COUNT(*)::int AS n, SUM(importe) AS s FROM nh_viajes WHERE tenant_id=:t AND fecha=:f', { replacements: { t: A, f: fz }, type: db.QueryTypes.SELECT });
      ok('reporte: el contador lo arma y las cifras salen de los viajes', rep.status === 201 && rep.json.totales.viajes === vsum.n && vsum.n === 2 && near(rep.json.totales.importe, vsum.s) && near(vsum.s, 325.16));
      ok('reporte: B no lo abre', (await req('GET', '/reportes/' + rep.json.id, { cookie: dirB })).status === 404);
      ok('reporte: plantilla desconocida = 400', (await req('POST', '/reportes', { cookie: capA, body: { plantilla: 'hackeo' } })).status === 400);
      ok('reporte: obra de otra empresa = 404', (await req('POST', '/reportes', { cookie: capA, body: { plantilla: 'relacion_viajes', obra_id: obraB.id } })).status === 404);
      const cRep = cx('director', meDir.id); cRep.reportes = [];
      const dr = await DL._ejecutar('armar_reporte', { plantilla: 'relacion_viajes', desde: fz, hasta: '2031-03-11' }, cRep);
      ok('Dalia arma un reporte y queda en Mis reportes', dr.reporte_guardado && cRep.reportes.length === 1 && ((await req('GET', '/reportes', { cookie: dirA })).json || []).some((x) => x.id === dr.reporte_guardado && x.via === 'dalia'));
      // Con el modelo (falso): una orden devuelve la tarjeta en "actions", no la ejecuta.
      const fk = (turnos) => { let i = 0; return { messages: { create: async () => turnos[Math.min(i++, turnos.length - 1)] } }; };
      DL._setClient(fk([{ content: [{ type: 'tool_use', id: 'o1', name: 'proponer_gasto', input: { concepto: 'Talacha SIT', total: 180, proveedor: 'Llantera SIT', fecha: fz } }] }, { content: [{ type: 'text', text: 'Te preparé el gasto de la talacha. Toca Confirmar.' }] }]));
      const rr = await DL.responder([{ role: 'user', content: 'anota 180 de talacha con Llantera SIT' }], { tenant: A, rol: 'capturista', userId: meCap.id, D: deps });
      DL._setClient(null);
      const nG = (await db.query("SELECT COUNT(*)::int AS n FROM nh_gastos WHERE tenant_id=:t AND concepto='Talacha SIT'", { replacements: { t: A }, type: db.QueryTypes.SELECT }))[0].n;
      ok('con modelo: la orden regresa una tarjeta y NO crea el gasto', rr.composed_by === 'model' && rr.propuestas.length === 1 && nG === 0);
      const chatA = await req('POST', '/dalia/chat', { cookie: capA, body: { messages: [{ role: 'user', content: 'buenos días' }] } });
      ok('el chat responde con actions (sin modelo: vacío) y el resumen fijo del día', chatA.status === 200 && Array.isArray(chatA.json.actions) && chatA.json.composed_by === 'heuristic');
      ok('el manual explica la foto a Dalia y los reportes', Object.keys(require('./src/manual').buscar('foto a dalia')).includes('dalia_foto') && Object.keys(require('./src/manual').buscar('reportes')).includes('reportes'));
    }

    console.log('\nDalia gerente: catálogos, nómina, archivos en el chat, reporte de cualquier pregunta, aviso proactivo');
    {
      const DL = require('./src/dalia'), ORD = require('./src/ordenes'), deps = router._daliaDeps();
      const meCap = (await req('GET', '/auth/me', { cookie: capA })).json.user, meDir = (await req('GET', '/auth/me', { cookie: dirA })).json.user;
      const cx = (rol, userId) => ({ tenant: A, rol, userId, D: deps, propuestas: [], reportes: [] });
      ok('una ruta con archivo exige el archivo, y solo esas dos lo llevan', ORD.pasoPermitido({ method: 'POST', path: '/gastos/importar-pps', archivo: { file_id: 5 } }) && !ORD.pasoPermitido({ method: 'POST', path: '/gastos/importar-pps' }) && !ORD.pasoPermitido({ method: 'POST', path: '/gastos', archivo: { file_id: 5 } }));
      const c1 = cx('capturista', meCap.id);
      const pc = await DL._ejecutar('proponer_camion', { accion: 'alta', empresa: 'NeoHaul', numero: '09', placas: 'SIT-99-01-Z', chofer: 'Chofer SIT' }, c1);
      ok('alta de camión: tarjeta con el chofer encontrado y nada creado todavía', pc.propuesta_lista && c1.propuestas[0].lineas.some((l) => /Chofer SIT/.test(l)) && !(await db.query("SELECT id FROM nh_trucks WHERE tenant_id=:t AND placas='SIT-99-01-Z'", { replacements: { t: A }, type: db.QueryTypes.SELECT })).length);
      const cc1 = await req('POST', `/dalia/propuestas/${c1.propuestas[0].id}/confirmar`, { cookie: capA, body: {} });
      const nt = (await db.query("SELECT unidad, propio, chofer_id FROM nh_trucks WHERE tenant_id=:t AND placas='SIT-99-01-Z'", { replacements: { t: A }, type: db.QueryTypes.SELECT }))[0];
      ok('confirmado: el camión queda como los demás, propio y con su chofer', cc1.status === 200 && nt && nt.unidad === 'SIT-99-01-Z (09)' && nt.propio === true && nt.chofer_id === drv.id);
      ok('la capturista no recibe la orden de tarifas', !!(await DL._ejecutar('proponer_tarifa', { accion: 'cambio', tarifa: 'Internos SIT', precio: 99 }, cx('capturista', meCap.id))).error);
      const [vPrev] = await db.query("SELECT id, precio_unitario FROM nh_viajes WHERE tenant_id=:t AND tarifa_id=:ta ORDER BY id LIMIT 1", { replacements: { t: A, ta: tar22.id }, type: db.QueryTypes.SELECT });
      const [taPrev] = await db.query('SELECT precio FROM nh_tarifas WHERE id=:id', { replacements: { id: tar22.id }, type: db.QueryTypes.SELECT });
      const c2 = cx('director', meDir.id);
      await DL._ejecutar('proponer_tarifa', { accion: 'cambio', tarifa: 'Internos SIT', precio: Number(taPrev.precio) + 1 }, c2);
      const ct = await req('POST', `/dalia/propuestas/${c2.propuestas[0].id}/confirmar`, { cookie: dirA, body: {} });
      const [taNew] = await db.query('SELECT precio FROM nh_tarifas WHERE id=:id', { replacements: { id: tar22.id }, type: db.QueryTypes.SELECT });
      const [vAfter] = await db.query('SELECT precio_unitario FROM nh_viajes WHERE id=:id', { replacements: { id: vPrev.id }, type: db.QueryTypes.SELECT });
      ok('el director cambia la tarifa por Dalia y los viajes viejos conservan su precio', ct.status === 200 && near(taNew.precio, Number(taPrev.precio) + 1) && near(vAfter.precio_unitario, vPrev.precio_unitario));
      const c3 = cx('capturista', meCap.id);
      ok('cerrar una nómina sin renglones: pregunta, no propone', !!(await DL._ejecutar('proponer_cerrar_nomina', { semana: '2031-06-05' }, c3)).necesito_saber);
      const c4 = cx('capturista', meCap.id);
      await DL._ejecutar('proponer_chofer', { accion: 'alta', nombre: 'Dalia SIT Chofer', telefono: '8112345678', salario_semanal: 2500 }, c4);
      ok('alta de chofer por Dalia', (await req('POST', `/dalia/propuestas/${c4.propuestas[0].id}/confirmar`, { cookie: capA, body: {} })).status === 200 && (await db.query("SELECT telefono FROM nh_drivers WHERE tenant_id=:t AND nombre='Dalia SIT Chofer'", { replacements: { t: A }, type: db.QueryTypes.SELECT }))[0].telefono === '+528112345678');
      // Un archivo de OTRA empresa en una propuesta: la ruta no lo encuentra y no se importa nada.
      const [[fB]] = await db.query("INSERT INTO nh_files (tenant_id,kind,filename,mime,size,data) VALUES (:t,'otro','x.csv','text/csv',3,:d) RETURNING id", { replacements: { t: B, d: Buffer.from('a,b') } });
      const gB = await deps.guardarPropuesta(A, meCap.id, { tipo: 'pps', titulo: 't', pasos: [{ method: 'POST', path: '/gastos/importar-pps', archivo: { file_id: fB.id }, body: {} }] });
      const cB = await req('POST', `/dalia/propuestas/${gB.id}/confirmar`, { cookie: capA, body: {} });
      ok('el archivo de otra empresa no se usa', cB.status === 409 && cB.json.error === 'file_not_found');
      // El clip del chat: la PPS se reconoce por su contenido y se vuelve tarjeta; no se importa hasta confirmar.
      const ppsD = ppsBuf([[1, '', '', '', '', 1234.5, '', 1234.5], H, filaPps(1, 'DS-1', 46380, 1234.5, 'DALIA SIT PROVEEDOR', 1234.5)]);
      const ar = await req('POST', '/dalia/archivo', { cookie: capA, raw: multipart({ mensaje: '' }, 'archivo', { name: 'cualquier-nombre.xlsx', type: 'application/octet-stream', data: ppsD }) });
      const card = ar.json && ar.json.actions && ar.json.actions[0];
      ok('PPS en el chat: tarjeta, sin importar todavía', ar.status === 200 && card && card.input.tipo === 'pps' && !(await db.query("SELECT id FROM nh_gastos WHERE tenant_id=:t AND proveedor='DALIA SIT PROVEEDOR'", { replacements: { t: A }, type: db.QueryTypes.SELECT })).length);
      const ca = await req('POST', `/dalia/propuestas/${card.input.id}/confirmar`, { cookie: capA, body: {} });
      ok('al confirmar, la PPS se importa por su propia ruta', ca.status === 200 && (await db.query("SELECT saldo FROM nh_gastos WHERE tenant_id=:t AND proveedor='DALIA SIT PROVEEDOR'", { replacements: { t: A }, type: db.QueryTypes.SELECT })).length === 1);
      const pla = Buffer.from('Fecha,Boleta,Toneladas\n05/03/2031,PL-77,10\n');
      const cr = await req('POST', '/dalia/archivo', { cookie: capA, raw: multipart({}, 'archivo', { name: 'planta.csv', type: 'text/csv', data: pla }) });
      ok('Excel de la planta en el chat: cruce en el momento, sin tarjeta y sin cambiar nada', cr.status === 200 && cr.json.cruce && cr.json.cruce.solo_planta === 1 && (cr.json.actions || []).length === 0);
      const raro = await req('POST', '/dalia/archivo', { cookie: capA, raw: multipart({}, 'archivo', { name: 'x.bin', type: 'application/octet-stream', data: Buffer.from([0, 1, 2, 3, 0, 9, 9, 9, 9, 9, 9, 9, 9]) }) });
      ok('un archivo que no reconoce: lo dice, no inventa', raro.status === 200 && /No reconozco/.test(raro.json.reply));
      ok('la contadora no sube archivos a Dalia (solo lectura)', (await req('POST', '/dalia/archivo', { cookie: conA, raw: multipart({}, 'archivo', { name: 'planta.csv', type: 'text/csv', data: pla }) })).status === 403);
      // Reporte de cualquier pregunta (motor de Forzza sobre las tablas de NeoHaul): las cifras salen de los datos.
      const rl = await req('POST', '/reportes', { cookie: conA, body: { plantilla: 'libre', peticion: 'importe de viajes por obra de marzo 2031' } });
      const [sumM] = await db.query("SELECT COALESCE(SUM(importe),0) AS s FROM nh_viajes WHERE tenant_id=:t AND fecha BETWEEN '2031-03-01' AND '2031-03-31'", { replacements: { t: A }, type: db.QueryTypes.SELECT });
      const totLibre = rl.json && rl.json.consultas ? Math.max(...Object.values(rl.json.consultas).flatMap((c) => Object.values(c.totales || {}).filter((v) => typeof v === 'number'))) : null;
      ok('reporte libre: entiende la pregunta y el total sale de los viajes', rl.status === 201 && rl.json.libre === true && near(totLibre, sumM.s), JSON.stringify(rl.json && (rl.json.error || rl.json.entendido)) + ' ' + totLibre + ' vs ' + sumM.s);
      ok('reporte libre: B no lo abre', (await req('GET', '/reportes/' + (rl.json && rl.json.id), { cookie: dirB })).status === 404);
      const rx = await req('POST', '/reportes', { cookie: capA, body: { plantilla: 'libre', peticion: 'zzzz qqqq wwww' } });
      ok('reporte libre: si no entiende, dice qué faltó (no inventa)', rx.status === 400 && rx.json.error === 'no_entendi' && !!rx.json.mensaje);
      const cR = cx('director', meDir.id);
      const dr2 = await DL._ejecutar('reporte_libre', { peticion: 'gastos por categoría de 2031' }, cR);
      ok('Dalia arma un reporte de cualquier pregunta y queda en Mis reportes', !!dr2.reporte_guardado && cR.reportes.length === 1 && /categor/i.test(dr2.titulo + dr2.como_lo_entendi), JSON.stringify(dr2).slice(0, 300));
      const orb = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'embed', 'voice-orb.js'), 'utf8');
      ok('el clip del orbe es opcional (sin data-attach no aparece) y solo a una ruta del mismo sitio', /ATTACH \? '<button class="d2orb-clip"/.test(orb) && /var ATTACH = \/\^\\\/\(\?!\\\/\)/.test(orb));
      ok('el orbe tiene say() para que Dalia hable primero', /say: function \(text\)/.test(orb));
      const appJ = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
      ok('el aviso de Dalia sale una vez por sesión y solo con pendientes de atención', /nh_aviso_dalia/.test(appJ) && /nivel === 'atencion'/.test(appJ));
    }
  } catch (e) {
    ok('sin excepciones', false, e && (e.stack || e.message));
  } finally {
    for (const t of tenants) {
      for (const tb of ['nh_dalia_propuestas', 'nh_reportes', 'nh_caja_chica', 'nh_pps_semana', 'nh_nomina_comp', 'nh_plantas', 'nh_diesel_cargas', 'nh_activity', 'nh_taller', 'nh_nomina', 'nh_gasto_reparto', 'nh_gastos', 'nh_facturas', 'nh_estimaciones', 'nh_viajes', 'nh_files', 'nh_asignaciones', 'nh_pedidos', 'nh_tarifas', 'nh_obras', 'nh_clients', 'nh_drivers', 'nh_trucks', 'nh_users']) {
        await db.query(`DELETE FROM ${tb} WHERE tenant_id=:t`, { replacements: { t } }).catch(() => {});
      }
      await db.query('DELETE FROM nh_tenants WHERE id=:t', { replacements: { t } }).catch(() => {});
    }
    server.close();
    console.log(`\nNeoHaul SIT: ${pass}/${pass + fail}`);
    if (fails.length) console.log('Fallas:\n - ' + fails.join('\n - '));
    console.log('NO cubierto: ingreso del dueño con la contraseña del CRM, lectura real del ticket con el modelo, el navegador.');
    await db.close();
    process.exit(fail ? 1 : 0);
  }
})();
