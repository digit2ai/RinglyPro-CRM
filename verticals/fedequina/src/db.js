'use strict';
/**
 * Fedequinas — conexión. CRM_DATABASE_URL || DATABASE_URL (la convención de la casa;
 * es también la base que guarda la tabla `users` del CRM con la que entra el dueño).
 */
const { Sequelize } = require('sequelize');
const url = process.env.FEDEQUINA_DATABASE_URL || process.env.CRM_DATABASE_URL || process.env.DATABASE_URL;
const sequelize = new Sequelize(url, {
  dialect: 'postgres',
  dialectOptions: { ssl: { require: true, rejectUnauthorized: false } },
  logging: false,
  pool: { max: 5, min: 0, acquire: 30000, idle: 10000 }
});
module.exports = sequelize;
