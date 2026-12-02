'use strict';
/**
 * Corre la migración canónica en cada arranque (idempotente, bajo candado) y
 * siembra, SOLO si faltan, los datos que NeoHaul ya nos dio en el mapa del
 * proceso (27-oct-2026): su flota por empresa, HTR como cliente, las obras que
 * aparecen en sus facturas y la tabla de tarifas. Los nombres de unidad son
 * provisionales (no tenemos números económicos ni placas) y lo dicen.
 * Nada se sobrescribe: lo que Andrés edite en Catálogos sobrevive a cada deploy.
 */
const fs = require('fs');
const path = require('path');

const FLOTA = [
  ['NeoHaul', 6, 'Torton', 14, true],
  ['TTS', 8, 'Torton', 14, false],
  ['TTS', 4, 'Tolva', 30, false],
  ['SEMAQSA', 2, 'Torton', 14, false]
];
const OBRAS = [
  ['Bacheo E18', 'E18'], ['SICT N18', 'N18'], ['SICT N16', 'N16'],
  ['Viajes internos de plantas', 'INT'], ['REA4', 'REA4']
];
// Confirmado por NeoHaul en «exel 12.xlsx» (10-nov-2026), con sus palabras.
const NOTA_4400 = 'Por viaje a bacheo Santiago: $2,400 carpeta + $2,000 escombro (NeoHaul, 10-nov-2026).';
const NOTA_RECUPERADO = 'Se cobra a $150/t y lo pagan por 20 t: $3,000 por viaje (NeoHaul, documento de la semana 48).';
const NOTA_ESCOMBRO = 'Se cobra a $225/t y lo pagan por 20 t: $4,500 por viaje (NeoHaul, 10-nov-2026).';
// [nombre, material, origen, destino, unidad, precio, por_confirmar, nota]
const TARIFAS = [
  ['Carpeta asfáltica · Planta Santiago → Monterrey', 'asfalto', 'Planta Santiago', 'Monterrey', 'tonelada', 170, false, null],
  ['Carpeta asfáltica · Planta Cadereyta → Monterrey', 'asfalto', 'Planta Cadereyta', 'Monterrey', 'tonelada', 185, false, null],
  ['Renta diaria · Planta Cadereyta → bacheo Santiago', 'asfalto', 'Planta Cadereyta', 'Bacheo Santiago', 'dia', 6500, false, null],
  ['Planta Santiago → bacheo Santiago', 'asfalto', 'Planta Santiago', 'Bacheo Santiago', 'viaje', 4400, false, NOTA_4400],
  ['Recuperado (20 t por viaje)', 'recuperado', null, null, 'viaje', 3000, false, NOTA_RECUPERADO],
  ['Escombro (20 t por viaje)', 'escombro', null, null, 'viaje', 4500, false, NOTA_ESCOMBRO],
  ['Viajes internos en planta', 'asfalto', 'Planta', 'Planta', 'tonelada', 22, false, null]
];

/** Ver el comentario de adentro. Exportada para que la SIT la pruebe contra una empresa con viajes. */
async function confirmarTarifas(q, tenantId) {
  // Las dos tarifas que sembramos "por confirmar" ya las confirmó NeoHaul. Solo se tocan si siguen
  // exactamente como las sembramos (si alguien ya las editó, su edición gana). Si ya hay viajes con
  // ellas, NO se cambian en su lugar: se retiran y se agrega la confirmada como fila nueva, para que
  // ningún viaje viejo cambie de unidad (20 t a $250 jamás debe volverse 20 viajes a $4,500).
  const corregir = async (where, nueva) => {
    const [rows] = await q(`SELECT id FROM nh_tarifas WHERE tenant_id=:t AND por_confirmar AND ${where}`, { t: tenantId });
    for (const r of rows) {
      const [[u]] = await q('SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t AND tarifa_id=:id', { t: tenantId, id: r.id });
      if (!u.n) {
        await q('UPDATE nh_tarifas SET nombre=:n, unidad=:u, precio=:p, por_confirmar=FALSE, nota=:nota WHERE id=:id AND tenant_id=:t', { ...nueva, id: r.id, t: tenantId });
      } else {
        await q("UPDATE nh_tarifas SET active=FALSE, nota='Reemplazada por la tarifa confirmada (10-nov-2026); sus viajes conservan su precio.' WHERE id=:id AND tenant_id=:t", { id: r.id, t: tenantId });
        await q(`INSERT INTO nh_tarifas (tenant_id,nombre,material,origen,destino,unidad,precio,por_confirmar,nota)
          SELECT tenant_id,:n,material,origen,destino,:u,:p,FALSE,:nota FROM nh_tarifas WHERE id=:id AND tenant_id=:t`, { ...nueva, id: r.id, t: tenantId });
      }
      await q("INSERT INTO nh_activity (tenant_id,action,detail) VALUES (:t,'tarifa_confirmada',:d)", { t: tenantId, d: `${r.id} -> ${nueva.n} ${nueva.p}/${nueva.u}${u.n ? ' (fila nueva; ' + u.n + ' viajes conservan la anterior)' : ''}` });
    }
  };
  await corregir("nombre='Planta Santiago → bacheo Santiago' AND precio=4400 AND unidad='dia'",
    { n: 'Planta Santiago → bacheo Santiago', u: 'viaje', p: 4400, nota: NOTA_4400 });
  await corregir("material='escombro' AND precio=250 AND unidad='tonelada'",
    { n: 'Escombro (20 t por viaje)', u: 'viaje', p: 4500, nota: NOTA_ESCOMBRO });
}

// Documento «Flujo operativo e integración NeoHaul – HTR» (dic-2026). Se agrega UNA vez (marca en nh_activity) y solo
// lo que falta: nada que Andrés ya haya capturado o editado se toca. Los ingenieros y sus WhatsApp se capturan en la app.
const PLANTAS_DIC = [['Planta Santiago', 'SANTIAGO'], ['Planta Cadereyta', 'CADEREYTA']];
const OBRAS_DIC = [['N22 Saltillo', 'N22'], ['Interserrana', 'INTERSERRANA'], ['Acueducto', 'ACUEDUCTO'], ['Structor', 'STRUCTOR'], ['Priv. Bodega Aurrera en Solidaridad', 'AURRERA']];
// Confirmado por Andrés (NeoHaul) el 2-dic-2026: $210 es por tonelada; escombro y fresado se cobran como 20 t.
const NOTA_AURRERA = '$210 por tonelada (Andrés, NeoHaul, 2-dic-2026).';
const NOTA_AURRERA_20 = 'Escombro o fresado: se cobra como 20 t a $210 = $4,200 por viaje (Andrés, NeoHaul, 2-dic-2026).';
// [nombre, material, origen, destino, unidad, precio, por_confirmar, nota, planta]
const TARIFAS_DIC = [
  ['De planta a planta', 'asfalto', 'Planta', 'Planta', 'tonelada', 150, false, null, null],
  ['Priv. Bodega Aurrera · por tonelada', 'carpeta', null, 'Priv. Bodega Aurrera', 'tonelada', 210, false, NOTA_AURRERA, null],
  ['Priv. Bodega Aurrera · escombro o fresado (20 t por viaje)', 'fresado', null, 'Priv. Bodega Aurrera', 'viaje', 4200, false, NOTA_AURRERA_20, null],
  ['Planta Cadereyta → bacheo Santiago', 'asfalto', 'Planta Cadereyta', 'Bacheo Santiago', 'viaje', 6500, false, 'Por viaje cargando en Cadereyta: $3,500 carpeta + $3,000 escombro (NeoHaul, dic-2026).', 'CADEREYTA']
];
async function ajusteDic2026(q, tenantId) {
  const [[ya]] = await q("SELECT COUNT(*)::int AS n FROM nh_activity WHERE tenant_id=:t AND action='seed_dic2026'", { t: tenantId });
  if (ya.n) return;
  for (const [nombre, clave] of PLANTAS_DIC) {
    await q('INSERT INTO nh_plantas (tenant_id,nombre,clave) SELECT :t,:n,:k WHERE NOT EXISTS (SELECT 1 FROM nh_plantas WHERE tenant_id=:t AND UPPER(clave)=:k)', { t: tenantId, n: nombre, k: clave });
  }
  const [[cli]] = await q('SELECT id FROM nh_clients WHERE tenant_id=:t ORDER BY id LIMIT 1', { t: tenantId });
  if (cli) for (const [nombre, clave] of OBRAS_DIC) {
    await q('INSERT INTO nh_obras (tenant_id,client_id,nombre,clave) SELECT :t,:c,:n,:k WHERE NOT EXISTS (SELECT 1 FROM nh_obras WHERE tenant_id=:t AND UPPER(COALESCE(clave,\'\'))=:k)',
      { t: tenantId, c: cli.id, n: nombre, k: clave });
  }
  for (const [nombre, material, origen, destino, unidad, precio, pc, nota, planta] of TARIFAS_DIC) {
    await q(`INSERT INTO nh_tarifas (tenant_id,nombre,material,origen,destino,unidad,precio,por_confirmar,nota,planta_id)
      SELECT :t,:n,:m,:o,:d,:u,:p,:pc,:nota,(SELECT id FROM nh_plantas WHERE tenant_id=:t AND UPPER(clave)=:pl LIMIT 1)
      WHERE NOT EXISTS (SELECT 1 FROM nh_tarifas WHERE tenant_id=:t AND nombre=:n)`,
      { t: tenantId, n: nombre, m: material, o: origen, d: destino, u: unidad, p: precio, pc, nota, pl: planta || '' });
  }
  // Las tarifas que ya decían su planta en el origen quedan ligadas a ella (solo si no tienen una).
  for (const [, clave] of PLANTAS_DIC) {
    await q(`UPDATE nh_tarifas SET planta_id=(SELECT id FROM nh_plantas WHERE tenant_id=:t AND UPPER(clave)=:k LIMIT 1)
      WHERE tenant_id=:t AND planta_id IS NULL AND origen ILIKE :o`, { t: tenantId, k: clave, o: '%' + clave.toLowerCase() + '%' });
  }
  await q("INSERT INTO nh_activity (tenant_id,action,detail) VALUES (:t,'seed_dic2026','plantas, obras y tarifas del documento de dic-2026')", { t: tenantId });
}

/**
 * La tarifa de Bodega Aurrera se sembró «por confirmar» porque el documento no decía la unidad. Andrés lo confirmó:
 * $210 por tonelada, y escombro o fresado se cobran como 20 t ($4,200 por viaje). Solo corrige la fila mientras sigue
 * exactamente como se sembró (si alguien ya la editó, gana lo que escribió), y agrega la de 20 t donde falte.
 */
async function ajusteAurrera(q) {
  await q(`UPDATE nh_tarifas SET nombre='Priv. Bodega Aurrera · por tonelada', unidad='tonelada', por_confirmar=FALSE, nota=:n
    WHERE nombre='Priv. Bodega Aurrera · carpeta o fresado' AND por_confirmar AND precio=210 AND unidad='tonelada'`, { n: NOTA_AURRERA });
  await q(`INSERT INTO nh_tarifas (tenant_id,nombre,material,destino,unidad,precio,por_confirmar,nota,obra_id,planta_id)
    SELECT a.tenant_id, 'Priv. Bodega Aurrera · escombro o fresado (20 t por viaje)', 'fresado', 'Priv. Bodega Aurrera', 'viaje', 4200, FALSE, :n, a.obra_id, a.planta_id
    FROM nh_tarifas a WHERE a.nombre='Priv. Bodega Aurrera · por tonelada'
      AND NOT EXISTS (SELECT 1 FROM nh_tarifas b WHERE b.tenant_id=a.tenant_id AND b.nombre='Priv. Bodega Aurrera · escombro o fresado (20 t por viaje)')`, { n: NOTA_AURRERA_20 });
}

/**
 * Recuperado se sembró a $150 por tonelada; NeoHaul aclaró (documento de la semana 48) que se cobra igual que el
 * escombro: 20 t por viaje = $3,000. Toca solo la fila exactamente como se sembró, en cada empresa. Si ya hay viajes
 * con ella, se retira intacta (sus viajes conservan su precio) y la confirmada entra como fila nueva.
 */
async function ajusteRecuperado(q) {
  const [rows] = await q("SELECT id, tenant_id FROM nh_tarifas WHERE nombre='Recuperado (reciclado)' AND material='recuperado' AND unidad='tonelada' AND precio=150 AND active");
  for (const r of rows) {
    const [[u]] = await q('SELECT COUNT(*)::int AS n FROM nh_viajes WHERE tenant_id=:t AND tarifa_id=:id', { t: r.tenant_id, id: r.id });
    if (!u.n) {
      await q("UPDATE nh_tarifas SET nombre='Recuperado (20 t por viaje)', unidad='viaje', precio=3000, nota=:n WHERE id=:id AND tenant_id=:t", { n: NOTA_RECUPERADO, id: r.id, t: r.tenant_id });
    } else {
      await q("UPDATE nh_tarifas SET active=FALSE, nota='Reemplazada por la de 20 t por viaje; sus viajes conservan su precio.' WHERE id=:id AND tenant_id=:t", { id: r.id, t: r.tenant_id });
      await q(`INSERT INTO nh_tarifas (tenant_id,nombre,material,unidad,precio,por_confirmar,nota) VALUES (:t,'Recuperado (20 t por viaje)','recuperado','viaje',3000,FALSE,:n)`, { t: r.tenant_id, n: NOTA_RECUPERADO });
    }
    await q("INSERT INTO nh_activity (tenant_id,action,detail) VALUES (:t,'tarifa_confirmada',:d)", { t: r.tenant_id, d: `${r.id} -> Recuperado 3000/viaje${u.n ? ' (fila nueva; ' + u.n + ' viajes conservan la anterior)' : ''}` });
  }
}

const CUENTAS_INICIALES = [
  ['osbaldo.neohaul@digit2ai.com', 'Osbaldo García', 'director', '$2a$12$7I/wg4d4LAuZ.4RKk1ANle0Eirn3gqGK662Mm3R3Ei9vJ8K9LYD7G'],
  ['andres.neohaul@digit2ai.com', 'Andrés Cavazos', 'capturista', '$2a$12$Q3zdnSXIjIkOh9SkFZ6bOuWn3aSxRHJnw30MTbEjrTQyccrJlxRqC'],
];

async function init(db) {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261109_neohaul_tables.sql'), 'utf8');
  let tenantId = null;
  await db.transaction(async (t) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('neohaul_schema'))", { transaction: t });
    await db.query(sql, { transaction: t });
    if (process.env.NEOHAUL_SEED === 'off') return;
    const q = (s, r) => db.query(s, { replacements: r || {}, transaction: t });
    await q("INSERT INTO nh_tenants (name,slug) VALUES ('Grupo NeoHaul','neohaul') ON CONFLICT (slug) DO NOTHING");
    const [[ten]] = await q("SELECT id FROM nh_tenants WHERE slug='neohaul'");
    tenantId = ten.id;
    const count = async (table) => (await q(`SELECT COUNT(*)::int AS n FROM ${table} WHERE tenant_id=:t`, { t: tenantId }))[0][0].n;
    if (!(await count('nh_trucks'))) {
      for (const [empresa, n, tipo, cap, propio] of FLOTA) {
        const pref = tipo === 'Tolva' ? 'TV' : 'T';
        for (let i = 1; i <= n; i++) {
          await q(`INSERT INTO nh_trucks (tenant_id,empresa,unidad,tipo,capacidad_m3,propio,notas)
            VALUES (:t,:e,:u,:tipo,:cap,:p,'Nombre provisional: cambiar por número económico y placas.')`,
            { t: tenantId, e: empresa, u: `${empresa} ${pref}-${String(i).padStart(2, '0')}`, tipo, cap, p: propio });
        }
      }
    }
    if (!(await count('nh_clients'))) await q("INSERT INTO nh_clients (tenant_id,nombre) VALUES (:t,'HTR Infraestructura')", { t: tenantId });
    if (!(await count('nh_obras'))) {
      const [[c]] = await q('SELECT id FROM nh_clients WHERE tenant_id=:t ORDER BY id LIMIT 1', { t: tenantId });
      for (const [nombre, clave] of OBRAS) await q('INSERT INTO nh_obras (tenant_id,client_id,nombre,clave) VALUES (:t,:c,:n,:k)', { t: tenantId, c: c.id, n: nombre, k: clave });
    }
    if (!(await count('nh_tarifas'))) {
      for (const [nombre, material, origen, destino, unidad, precio, pc, nota] of TARIFAS) {
        await q(`INSERT INTO nh_tarifas (tenant_id,nombre,material,origen,destino,unidad,precio,por_confirmar,nota)
          VALUES (:t,:n,:m,:o,:d,:u,:p,:pc,:nota)`, { t: tenantId, n: nombre, m: material, o: origen, d: destino, u: unidad, p: precio, pc, nota });
      }
    }
    await confirmarTarifas(q, tenantId);
    await ajusteDic2026(q, tenantId);
    await ajusteAurrera(q);
    await ajusteRecuperado(q);
    // Cuentas iniciales pedidas por el dueño (2026-11-16). Solo se crean si el correo no existe:
    // nunca se reescribe una contraseña ya cambiada. La temporal (aleatoria, 14 caracteres) se
    // entregó en persona; aquí solo vive su hash bcrypt, y must_change obliga a cambiarla al entrar.
    for (const [email, name, role, hash] of CUENTAS_INICIALES) {
      await q(`INSERT INTO nh_users (tenant_id,email,name,role,password_hash,must_change)
        SELECT :t,:e,:n,:r,:h,TRUE WHERE NOT EXISTS (SELECT 1 FROM nh_users WHERE LOWER(email)=LOWER(:e))`,
        { t: tenantId, e: email, n: name, r: role, h: hash });
    }
  });
  return tenantId;
}
module.exports = { init, confirmarTarifas, ajusteDic2026, ajusteAurrera, ajusteRecuperado, FLOTA, OBRAS, TARIFAS, CUENTAS_INICIALES };
