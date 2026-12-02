'use strict';
/**
 * Respaldo de SICAR (.sr) INVENTADO para las pruebas: la misma forma que el real (ZIP con
 * respaldo_AAMMDD.html/.xml/_.sql, volcado de MySQL 5.6 de la base «sicar»), con datos de mentira.
 * El respaldo real del cliente nunca entra al repositorio.
 *
 * armar({ fecha, empresa, cambios }) -> Buffer del .sr
 */
const zlib = require('zlib');

const COLS = {
  cliente: ['cli_id', 'nombre', 'representante', 'rfc', 'telefono', 'celular', 'status', 'limite', 'diasCredito'],
  proveedor: ['pro_id', 'nombre', 'rfc', 'telefono', 'celular', 'status', 'diasCredito'],
  venta: ['ven_id', 'fecha', 'subtotal', 'total', 'totalCompra', 'totalUtilidad', 'status', 'tic_id', 'not_id', 'rem_id', 'caj_id'],
  nota: ['not_id', 'cli_id'],
  ticket: ['tic_id', 'cli_id'],
  remision: ['rem_id', 'cli_id'],
  facturacfdiven: ['fcf_id', 'ven_id', 'status'],
  creditocliente: ['ccl_id', 'fechaLimite', 'total', 'comentario', 'status', 'cli_id', 'ven_id'],
  abonocliente: ['acl_id', 'fecha', 'total', 'comentario', 'status', 'ccl_id', 'tpa_id', 'acp_id'],
  creditoclientenotcre: ['ccl_id', 'ncr_id', 'total', 'status'],
  notacredito: ['ncr_id', 'folio', 'serieFolio', 'fecha', 'total', 'totalCompra', 'totalUtilidad', 'status', 'cli_id', 'caj_id'],
  compra: ['com_id', 'folio', 'serieFolio', 'fecha', 'total', 'gasto', 'status', 'pro_id', 'caj_id'],
  creditoproveedor: ['cpr_id', 'fechaLimite', 'total', 'comentario', 'status', 'pro_id', 'com_id'],
  abonoproveedor: ['apr_id', 'fecha', 'total', 'comentario', 'status', 'tpa_id', 'cpr_id', 'app_id'],
  creditoproveedornotcre: ['cpr_id', 'ncp_id', 'total', 'status'],
  notacreditopro: ['ncp_id', 'folio', 'serieFolio', 'fecha', 'total', 'status', 'pro_id'],
  articulo: ['art_id', 'clave', 'descripcion', 'servicio', 'existencia', 'precioCompra', 'preCompraProm', 'precio1', 'status', 'cat_id'],
  categoria: ['cat_id', 'nombre', 'dep_id'],
  departamento: ['dep_id', 'nombre'],
  tipopago: ['tpa_id', 'nombre', 'abr'],
  caja: ['caj_id', 'nombre'],
  usuario: ['usu_id', 'usuario', 'pwd'] // existe en el real: el lector NO debe leerla
};

function datos(cambios) {
  const D = {
    cliente: [[1, 'Público en General', '', '', '', '', 1, '0.00', 0], [2, 'Constructora Demo', '', 'XAXX010101000', '8110000000', '', 1, '50000.00', 30],
      [3, 'Constructora Demo', '', '', '', '', 1, '0.00', 15], [4, 'Cliente Borrado', '', '', '', '', -1, '0.00', 0], [5, "Obra D'Ángel", '', '', '', '', 1, '0.00', 7]],
    proveedor: [[1, 'Cementos Demo', 'CDE010101AAA', '', '', 1, 30], [2, 'Acero Demo', '', '', '', 1, 15]],
    venta: [[1, '2026-10-05 10:00:00', '1000.00', '1160.00', '900.00', '260.00', 1, null, 1, null, 1],
      [2, '2026-10-20 11:00:00', '2000.00', '2320.00', '1800.00', '520.00', 1, null, 2, null, 1],
      [3, '2026-11-03 12:00:00', '500.00', '580.00', '450.00', '130.00', -1, null, 3, null, 1],
      [4, '2026-11-10 09:30:00', '3000.00', '3480.00', '2700.00', '780.00', 1, null, 4, null, 1],
      [5, '2026-11-12 09:30:00', '100.00', '116.00', '80.00', '36.00', 1, 1, null, null, 1]],
    nota: [[1, 2], [2, 3], [3, 2], [4, 5]],
    ticket: [[1, 1]],
    remision: [],
    facturacfdiven: [[1, 2, 1]],
    // crédito 1 pagado (abono + nota de crédito), 2 abierto con abono, 3 cancelado, 4 abierto sin abonos
    creditocliente: [[1, '2026-11-04', '1160.00', '', 2, 2, 1], [2, '2026-11-19', '2320.00', '', 1, 3, 2], [3, '2026-11-18', '580.00', '', -1, 2, 3], [4, '2026-12-10', '3480.00', '', 1, 5, 4]],
    abonocliente: [[1, '2026-10-30 10:00:00', '1060.00', "Pago O'Brien", 1, 1, 4, null], [2, '2026-11-15 10:00:00', '320.00', '', 1, 2, 1, null], [3, '2026-11-16 10:00:00', '999.00', '', -1, 2, 1, null]],
    creditoclientenotcre: [[1, 1, '100.00', 1]],
    notacredito: [[1, '7', 'NC', '2026-10-31 10:00:00', '100.00', '80.00', '20.00', 1, 2, 1], [2, '8', 'NC', '2026-11-01 10:00:00', '50.00', '40.00', '10.00', -1, 2, 1]],
    compra: [[1, 'A-100', '', '2026-10-02 08:00:00', '5000.00', 0, 1, 1, 1], [2, 'A-101', '', '2026-10-25 08:00:00', '7000.00', 0, 1, 1, 1],
      [3, 'G-1', '', '2026-11-01 08:00:00', '800.00', 1, 1, 2, 1], [4, 'A-102', '', '2026-11-02 08:00:00', '300.00', 0, -1, 2, 1]],
    creditoproveedor: [[1, '2026-11-01', '5000.00', '', 2, 1, 1], [2, '2026-11-24', '7000.00', '', 1, 1, 2]],
    abonoproveedor: [[1, '2026-10-30 10:00:00', '5000.00', '', 1, 4, 1, null], [2, '2026-11-20 10:00:00', '1000.00', '', 1, 4, 2, null]],
    creditoproveedornotcre: [],
    notacreditopro: [[1, 'D-1', '', '2026-11-05 10:00:00', '200.00', 1, 1]],
    articulo: [[1, 'CEM50', 'Cemento 50 kg', 0, '10.000', '200.00', '210.00', '260.00', 1, 1], [2, 'FLETE', 'Flete', 1, '0.000', '0.00', '0.00', '500.00', 1, 1],
      [3, 'VAR38', 'Varilla 3/8', 0, '0.000', '100.00', '0.00', '150.00', 1, 1]],
    categoria: [[1, 'Cementos', 1]],
    departamento: [[1, 'Materiales']],
    tipopago: [[1, 'Efectivo', 'EF'], [4, 'Transferencia', 'TR']],
    caja: [[1, 'Caja 1']],
    usuario: [[1, 'ADMIN', 'secreto-que-no-se-lee']]
  };
  if (cambios) cambios(D);
  return D;
}

const val = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "\\'") + "'");
function sql(D, opts) {
  const L = ['-- MySQL dump 10.13  Distrib 5.6.47, for Win32 (AMD64)', '--', '-- Host: 127.0.0.1    Database: ' + (opts.base || 'sicar'), '-- ------------------------------------------------------', '',
    "CREATE DATABASE /*!32312 IF NOT EXISTS*/ `sicar` /*!40100 DEFAULT CHARACTER SET latin1 */;", '', 'USE `sicar`;', ''];
  for (const [t, cols] of Object.entries(COLS)) {
    L.push('DROP TABLE IF EXISTS `' + t + '`;', 'CREATE TABLE `' + t + '` (');
    cols.forEach((c) => L.push('  `' + c + '` varchar(255) DEFAULT NULL,'));
    L.push('  PRIMARY KEY (`' + cols[0] + '`)', ') ENGINE=InnoDB DEFAULT CHARSET=latin1;', '', 'LOCK TABLES `' + t + '` WRITE;');
    const filas = D[t] || [];
    // Dos INSERT por tabla cuando hay más de un renglón (mysqldump parte las tablas grandes así).
    const mitad = Math.ceil(filas.length / 2);
    for (const parte of filas.length > 1 ? [filas.slice(0, mitad), filas.slice(mitad)] : [filas]) {
      if (parte.length) L.push('INSERT INTO `' + t + '` VALUES ' + parte.map((r) => '(' + r.map(val).join(',') + ')').join(',') + ';');
    }
    L.push('UNLOCK TABLES;', '');
  }
  L.push('-- Dump completed');
  return L.join('\n');
}
function xml(D, opts) {
  const conteos = Object.assign(Object.fromEntries(Object.keys(COLS).map((t) => [t, (D[t] || []).length])), opts.manifiesto || {});
  return '<?xml version="1.0" encoding="UTF-8" standalone="no"?><basededatos name="sicar"><fecha>' + opts.fecha + '</fecha><soporte>sicar</soporte><version>4.0</version><empresa>'
    + opts.empresa + '</empresa><tablas>' + Object.entries(conteos).map(([t, n]) => '<tabla nombre="' + t + '">' + n + '</tabla>').join('') + '</tablas></basededatos>';
}
function zip(archivos) {
  const locales = [], central = []; let off = 0;
  for (const [nombre, contenido, metodo] of archivos) {
    const datos = Buffer.from(contenido), comp = metodo === 0 ? datos : zlib.deflateRawSync(datos), n = Buffer.from(nombre);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(metodo === 0 ? 0 : 8, 8);
    h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(datos.length, 22); h.writeUInt16LE(n.length, 26);
    locales.push(h, n, comp);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(metodo === 0 ? 0 : 8, 10);
    c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(datos.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, n);
    off += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(archivos.length, 8); e.writeUInt16LE(archivos.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locales, cd, e]);
}
/** opts: fecha, empresa, cambios(D), manifiesto {tabla:n}, base, sinSql, sqlTexto */
function armar(opts = {}) {
  const o = { fecha: '2026-12-01', empresa: 'EMPRESA DEMO', ...opts };
  const D = datos(o.cambios);
  const tag = o.fecha.slice(2).replace(/-/g, '');
  const archivos = [['respaldo_' + tag + '.html', '<html><body>Respaldo</body></html>'], ['respaldo_' + tag + '.xml', xml(D, o)]];
  if (!o.sinSql) archivos.push(['respaldo_' + tag + '_.sql', o.sqlTexto != null ? o.sqlTexto : sql(D, o)]);
  return zip(archivos);
}
module.exports = { armar, datos, zip };
