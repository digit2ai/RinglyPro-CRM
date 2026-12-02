'use strict';
/**
 * Lee un respaldo de SICAR (.sr) en un hilo aparte: el .sql descomprimido pasa de 100 MB y no debe
 * frenar al CRM ni quedarse en su memoria. Devuelve el plan ya armado (sicar-respaldo.js).
 */
const { parentPort, workerData } = require('worker_threads');
const R = require('./sicar-respaldo');
(async () => {
  try {
    const d = await R.leer(Buffer.from(workerData.buf));
    if (d.error) return parentPort.postMessage({ error: d.error, tabla: d.tabla || null, tablas: d.tablas || null });
    const p = R.plan(d, workerData.hoy);
    parentPort.postMessage({ empresa: d.empresa, fecha: d.fecha, version: d.version, cuadra: d.cuadra, plan: p });
  } catch (e) { parentPort.postMessage({ error: 'respaldo_danado' }); }
})();
