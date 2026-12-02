'use strict';
/**
 * Lee el Excel subido en un hilo aparte. xlsx@0.18.5 tiene CVE-2023-30533 (contaminación
 * de prototipo con un archivo armado) y CVE-2024-22363 (ReDoS): en un Worker la
 * contaminación queda en otro aislado de V8 y el bloqueo se corta por tiempo.
 * Devuelve solo valores (las fórmulas ya resueltas que guardó Excel).
 */
const { parentPort, workerData } = require('worker_threads');
try {
  const XLSX = require('xlsx');
  const wb = XLSX.read(Buffer.from(workerData.buf), { type: 'buffer', cellDates: false, cellFormula: false, sheetRows: 3000 });
  if (wb.SheetNames.length > 60) { parentPort.postMessage({ error: 'demasiadas_hojas' }); return; }
  const sheets = wb.SheetNames.map((name) => {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' })
      .map((r) => r.slice(0, 40).map((c) => (typeof c === 'number' ? c : String(c))));
    return { name: String(name), rows };
  });
  parentPort.postMessage({ sheets: JSON.parse(JSON.stringify(sheets)) });
} catch (e) { parentPort.postMessage({ error: 'archivo_ilegible' }); }
