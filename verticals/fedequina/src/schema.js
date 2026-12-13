'use strict';
/**
 * Corre la migración canónica en cada arranque, de forma idempotente y bajo un
 * candado, y siembra los jueces con sus grafías conocidas (sección 7.3 del encargo).
 * La siembra solo agrega lo que falta: nunca cambia un juez o alias que ya existe.
 */
const fs = require('fs');
const path = require('path');
const { fold } = require('./importer');

// [nombre canónico, [alias...], alias pendientes de confirmar]
const JUECES = [
  ['ALEJANDRO MENDOZA', []],
  ['ALEJANDRO MESA', ['RAÚL ALEJANDRO MESA']],
  ['ANDRÉS LÓPEZ', ['ANDÉS LÓPEZ']],
  ['ANGELA OCHOA', []],
  ['BAYARDO CASTELBLANCO', []],
  ['CARLOS BETANCUR', []],
  ['CARMENZA RIVAS', []],
  ['CONSUELO VILLAMIZAR', ['MARIA CONSUELO VILLAMIZAR']],
  ['DANIEL HIGUITA', []],
  ['FERNANDO VÁSQUEZ', ['FERNANDO VASQUEZ'], ['JUAN FERNANDO VÁSQUEZ', 'JUAN VÁSQUEZ', 'JUAN VASQUEZ']],
  ['HENRY BELTRÁN', ['HENRY BELTRAN']],
  ['HERMANN PATERNINA', []],
  ['JAIME BENAVIDES', []],
  ['JAIRO GONZÁLEZ', ['JAIRO GONZALEZ']],
  ['JAVIER SARMIENTO', []],
  ['JORGE DUQUE', ['JORGE EDUARDO DUQUE']],
  ['JOSÉ FERNANDO NIETO', ['JOSE FERNANDO NIETO']],
  ['JUAN CARLOS PALENCIA', []],
  ['MARLIO ARIAS', []],
  ['MAURICIO CAMACHO', []],
  ['SIMÓN CAMPUZANO', []]
];

async function seedJudges(db, tenant, t) {
  for (const [nombre, alias, pendientes] of JUECES) {
    await db.query('INSERT INTO fq_judges (tenant_id,nombre_canonico) VALUES (:t,:n) ON CONFLICT DO NOTHING', { replacements: { t: tenant, n: nombre }, transaction: t });
    const [[j]] = await db.query('SELECT id FROM fq_judges WHERE tenant_id=:t AND UPPER(nombre_canonico)=UPPER(:n)', { replacements: { t: tenant, n: nombre }, transaction: t });
    const todos = [[nombre, true], ...alias.map((a) => [a, true]), ...(pendientes || []).map((a) => [a, false])];
    for (const [a, ok] of todos) {
      await db.query(`INSERT INTO fq_judge_aliases (tenant_id,judge_id,alias,alias_key,confirmado) VALUES (:t,:j,:a,:k,:c)
        ON CONFLICT (tenant_id, alias_key) DO NOTHING`, { replacements: { t: tenant, j: j.id, a, k: fold(a), c: ok }, transaction: t });
    }
  }
}

// Cuentas que entran con su contraseña de Paso Fino (auth_pasofino): aquí no se guarda ninguna contraseña.
// Solo se crean si el correo no existe; nunca cambian una cuenta existente.
const CUENTAS_PASOFINO = [['mauricio@equimind.app', 'Mauricio', 'admin']];

async function init(db, tenant) {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261202_fedequina_tables.sql'), 'utf8');
  await db.transaction(async (t) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('fedequina_schema'))", { transaction: t });
    await db.query(sql, { transaction: t });
    await db.query('INSERT INTO fq_settings (tenant_id) VALUES (:t) ON CONFLICT DO NOTHING', { replacements: { t: tenant }, transaction: t });
    if (process.env.FEDEQUINA_SEED !== 'off') await seedJudges(db, tenant, t);
    if (process.env.FEDEQUINA_SEED !== 'off') for (const [e, n, r] of CUENTAS_PASOFINO) {
      await db.query(`INSERT INTO fq_users (tenant_id,email,name,role,auth_pasofino,must_change) SELECT :t,:e,:n,:r,TRUE,FALSE
        WHERE NOT EXISTS (SELECT 1 FROM fq_users WHERE LOWER(email)=:e)`, { replacements: { t: tenant, e, n, r }, transaction: t });
    }
  });
}
module.exports = { init, seedJudges, JUECES, CUENTAS_PASOFINO };
