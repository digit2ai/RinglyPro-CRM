'use strict';
/**
 * Carga un Excel de desviaciones desde ESTA máquina a la base (inquilino FEDEQUINA_TENANT_ID, por
 * defecto 1). Existe porque los Excel de jueces NO van al repositorio (es público y la evaluación
 * de jueces es sensible). Uso:
 *   node verticals/fedequina/scripts/import-local.js "/ruta/DESVIACIONES 2026 CEJ.xlsx" [--aplicar]
 * Sin --aplicar solo muestra la vista previa. Una exposición ya importada no se repite.
 */
require('dotenv').config();
const XLSX = require('xlsx');
const I = require('../src/importer');
const db = require('../src/db');
const schema = require('../src/schema');
const store = require('../src/store')(db);
(async () => {
  const f = process.argv[2]; const aplicar = process.argv.includes('--aplicar');
  const tenant = Number(process.env.FEDEQUINA_TENANT_ID || 1);
  if (!f) { console.log('Falta la ruta del .xlsx'); process.exit(1); }
  await schema.init(db, tenant);
  const wb = XLSX.readFile(f);
  const parsed = I.parseWorkbook(wb.SheetNames.map((n) => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' }) })));
  const pv = await store.preview(tenant, parsed);
  for (const e of pv.exposiciones) console.log(`${e.ya_importada ? 'YA' : 'NUEVA'}  ${e.hoja.padEnd(14)} cat ${e.categorias} filas ${e.filas} juz ${e.juzgados} discrep ${e.discrepancias}  ${e.nombre}`);
  console.log('Desconocidos:', pv.jueces_desconocidos.join(', ') || 'ninguno');
  console.log('Alias pendientes:', pv.alias_pendientes.map((a) => a.alias + ' -> ' + a.juez).join('; ') || 'ninguno');
  if (aplicar) console.log(await store.importParsed(tenant, parsed));
  else console.log('Vista previa: agregue --aplicar para guardar.');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
