-- Forzza — control de capital (efectivo vs cuentas por cobrar vs obligaciones).
-- Corre en cada arranque bajo candado: cada sentencia debe ser idempotente.
-- Todas las tablas llevan tenant_id NOT NULL con índice.

CREATE TABLE IF NOT EXISTS fz_tenants (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fz_users (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  email TEXT NOT NULL,
  name TEXT,
  phone TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner','director','capturista','contador')),
  password_hash TEXT,
  must_change BOOLEAN NOT NULL DEFAULT TRUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_users_email ON fz_users (LOWER(email));
CREATE INDEX IF NOT EXISTS ix_fz_users_tenant ON fz_users (tenant_id);

-- Una fila por empresa. reserva_minima NULL = la empresa aún no la define (nunca se inventa).
CREATE TABLE IF NOT EXISTS fz_config (
  tenant_id INTEGER PRIMARY KEY REFERENCES fz_tenants(id),
  reserva_minima NUMERIC(14,2),
  aprobador_user_id INTEGER,
  dias_credito_clientes INTEGER NOT NULL DEFAULT 30,
  dias_credito_proveedores INTEGER NOT NULL DEFAULT 30,
  horizonte_dias INTEGER NOT NULL DEFAULT 60,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Cuentas de dinero. saldo_inicial = saldo al CIERRE de fecha_saldo; el saldo de hoy suma
-- los movimientos con fecha posterior. incluir=FALSE (p. ej. una tarjeta) queda fuera del efectivo.
CREATE TABLE IF NOT EXISTS fz_cuentas (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  nombre TEXT NOT NULL,
  banco TEXT,
  terminacion TEXT,
  tipo TEXT NOT NULL DEFAULT 'cheques' CHECK (tipo IN ('cheques','tarjeta','efectivo','inversion')),
  uso TEXT NOT NULL DEFAULT 'operacion' CHECK (uso IN ('cobranza','operacion','personal','otro')),
  incluir BOOLEAN NOT NULL DEFAULT TRUE,
  saldo_inicial NUMERIC(14,2) NOT NULL DEFAULT 0,
  fecha_saldo DATE,
  notas TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_cuentas_tenant ON fz_cuentas (tenant_id);

CREATE TABLE IF NOT EXISTS fz_clientes (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  nombre TEXT NOT NULL,
  rfc TEXT,
  telefono TEXT,
  dias_credito INTEGER,
  limite_credito NUMERIC(14,2),
  notas TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_clientes_tenant ON fz_clientes (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_clientes_nombre ON fz_clientes (tenant_id, LOWER(nombre));

CREATE TABLE IF NOT EXISTS fz_proveedores (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  nombre TEXT NOT NULL,
  rfc TEXT,
  telefono TEXT,
  dias_credito INTEGER,
  notas TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_proveedores_tenant ON fz_proveedores (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_proveedores_nombre ON fz_proveedores (tenant_id, LOWER(nombre));

-- Cuentas por cobrar: una fila por venta a crédito (factura o remisión). El saldo se calcula
-- con los abonos; nunca se guarda.
CREATE TABLE IF NOT EXISTS fz_cxc (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  cliente_id INTEGER NOT NULL REFERENCES fz_clientes(id),
  folio TEXT,
  tipo_doc TEXT NOT NULL DEFAULT 'factura' CHECK (tipo_doc IN ('factura','remision')),
  fecha DATE NOT NULL,
  vencimiento DATE NOT NULL,
  total NUMERIC(14,2) NOT NULL CHECK (total > 0),
  estado TEXT NOT NULL DEFAULT 'abierta' CHECK (estado IN ('abierta','pagada','cancelada')),
  compromiso_fecha DATE,
  notas TEXT,
  origen TEXT NOT NULL DEFAULT 'manual',
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_cxc_tenant ON fz_cxc (tenant_id, estado, vencimiento);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_cxc_folio ON fz_cxc (tenant_id, cliente_id, folio) WHERE folio IS NOT NULL;

CREATE TABLE IF NOT EXISTS fz_movimientos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  cuenta_id INTEGER NOT NULL REFERENCES fz_cuentas(id),
  fecha DATE NOT NULL,
  concepto TEXT NOT NULL,
  referencia TEXT,
  contraparte TEXT,
  monto NUMERIC(14,2) NOT NULL CHECK (monto <> 0),
  categoria TEXT NOT NULL DEFAULT 'sin_categoria',
  origen TEXT NOT NULL DEFAULT 'manual' CHECK (origen IN ('manual','importado','cobro','pago','fijo')),
  conciliado BOOLEAN NOT NULL DEFAULT FALSE,
  hash TEXT,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_mov_tenant ON fz_movimientos (tenant_id, cuenta_id, fecha);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_mov_hash ON fz_movimientos (tenant_id, cuenta_id, hash) WHERE hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS fz_cxc_abonos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  cxc_id INTEGER NOT NULL REFERENCES fz_cxc(id) ON DELETE CASCADE,
  fecha DATE NOT NULL,
  monto NUMERIC(14,2) NOT NULL CHECK (monto > 0),
  movimiento_id INTEGER REFERENCES fz_movimientos(id) ON DELETE SET NULL,
  nota TEXT,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_cxc_abonos ON fz_cxc_abonos (tenant_id, cxc_id);

-- Cuentas por pagar. Estados: abierta -> programada (alguien propone fecha) -> aprobada
-- (la persona que aprueba) -> pagada. La proyección cuenta todo lo no pagado.
CREATE TABLE IF NOT EXISTS fz_cxp (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  proveedor_id INTEGER NOT NULL REFERENCES fz_proveedores(id),
  folio TEXT,
  fecha DATE NOT NULL,
  vencimiento DATE NOT NULL,
  total NUMERIC(14,2) NOT NULL CHECK (total > 0),
  estado TEXT NOT NULL DEFAULT 'abierta' CHECK (estado IN ('abierta','programada','aprobada','pagada','cancelada')),
  fecha_programada DATE,
  programado_por INTEGER,
  aprobado_por INTEGER,
  aprobado_at TIMESTAMPTZ,
  notas TEXT,
  origen TEXT NOT NULL DEFAULT 'manual',
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_cxp_tenant ON fz_cxp (tenant_id, estado, vencimiento);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_cxp_folio ON fz_cxp (tenant_id, proveedor_id, folio) WHERE folio IS NOT NULL;

CREATE TABLE IF NOT EXISTS fz_cxp_pagos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  cxp_id INTEGER NOT NULL REFERENCES fz_cxp(id) ON DELETE CASCADE,
  fecha DATE NOT NULL,
  monto NUMERIC(14,2) NOT NULL CHECK (monto > 0),
  movimiento_id INTEGER REFERENCES fz_movimientos(id) ON DELETE SET NULL,
  nota TEXT,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_cxp_pagos ON fz_cxp_pagos (tenant_id, cxp_id);

-- Gastos fijos que se repiten: nómina, IMSS, renta, financiamientos (camión), servicios.
-- pagado_hasta: la última fecha ya pagada; la proyección solo cuenta las que vienen después.
CREATE TABLE IF NOT EXISTS fz_fijos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  concepto TEXT NOT NULL,
  categoria TEXT NOT NULL DEFAULT 'otro',
  monto NUMERIC(14,2) NOT NULL CHECK (monto > 0),
  frecuencia TEXT NOT NULL CHECK (frecuencia IN ('semanal','quincenal','mensual')),
  dia INTEGER,
  desde DATE,
  hasta DATE,
  pagado_hasta DATE,
  notas TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_fijos_tenant ON fz_fijos (tenant_id);

CREATE TABLE IF NOT EXISTS fz_activity (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  user_id INTEGER,
  user_email TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_activity_tenant ON fz_activity (tenant_id, id);

-- ── Integración con SICAR (15-nov-2026) ──────────────────────────────
-- SICAR no tiene API: se importan sus reportes (PDF o Excel). Cada importación queda registrada
-- con la huella del archivo y si la suma leída cuadró con el total que imprime SICAR.
CREATE TABLE IF NOT EXISTS fz_sicar_imports (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  tipo TEXT NOT NULL,
  archivo TEXT,
  sha256 TEXT NOT NULL,
  origen TEXT NOT NULL DEFAULT 'manual' CHECK (origen IN ('manual','puente')),
  desde DATE,
  hasta DATE,
  filas INTEGER NOT NULL DEFAULT 0,
  cuadra BOOLEAN,
  total_impreso NUMERIC(16,2),
  total_leido NUMERIC(16,2),
  resumen JSONB,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_sicar_imports_tenant ON fz_sicar_imports (tenant_id, id);

-- Documentos de SICAR para análisis (compras, gastos, ventas, abonos). clave = huella del renglón:
-- importar un periodo que se traslapa no duplica nada.
CREATE TABLE IF NOT EXISTS fz_sicar_docs (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('compra','venta','abono_cliente','abono_proveedor')),
  doc TEXT,
  folio TEXT,
  fecha DATE NOT NULL,
  parte TEXT,
  caja TEXT,
  est TEXT,
  total NUMERIC(16,2) NOT NULL,
  clave TEXT NOT NULL,
  import_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_sicar_docs_clave ON fz_sicar_docs (tenant_id, clave);
CREATE INDEX IF NOT EXISTS ix_fz_sicar_docs_fecha ON fz_sicar_docs (tenant_id, tipo, fecha);

-- Saldos por cliente/proveedor según SICAR en una fecha de corte (reportes de créditos y por periodo).
CREATE TABLE IF NOT EXISTS fz_sicar_saldos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  import_id INTEGER NOT NULL REFERENCES fz_sicar_imports(id) ON DELETE CASCADE,
  lado TEXT NOT NULL CHECK (lado IN ('cxc','cxp')),
  parte TEXT NOT NULL,
  num TEXT,
  saldo NUMERIC(16,2) NOT NULL,
  d0 NUMERIC(16,2), d31 NUMERIC(16,2), d61 NUMERIC(16,2), d91 NUMERIC(16,2), d121 NUMERIC(16,2)
);
CREATE INDEX IF NOT EXISTS ix_fz_sicar_saldos ON fz_sicar_saldos (tenant_id, import_id);
-- vista = el filtro Estado del reporte (por_pagar, vencidos, todos...): un reporte de vencidos no es el saldo total.
ALTER TABLE fz_sicar_saldos ADD COLUMN IF NOT EXISTS vista TEXT;

-- Llaves del puente SICAR (la computadora de Forzza sube los reportes de una carpeta).
-- Solo se guarda el SHA-256; la llave se muestra una vez.
CREATE TABLE IF NOT EXISTS fz_api_keys (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  nombre TEXT NOT NULL,
  prefijo TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'sicar' CHECK (scope IN ('sicar')),
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_fz_api_keys_tenant ON fz_api_keys (tenant_id);

-- Un abono o pago que vino de SICAR lleva su referencia: reimportar el mismo reporte no lo repite.
ALTER TABLE fz_cxc_abonos ADD COLUMN IF NOT EXISTS ref_externa TEXT;
ALTER TABLE fz_cxp_pagos ADD COLUMN IF NOT EXISTS ref_externa TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_cxc_abonos_ref ON fz_cxc_abonos (tenant_id, ref_externa) WHERE ref_externa IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_cxp_pagos_ref ON fz_cxp_pagos (tenant_id, ref_externa) WHERE ref_externa IS NOT NULL;
ALTER TABLE fz_clientes ADD COLUMN IF NOT EXISTS sicar_num TEXT;
ALTER TABLE fz_proveedores ADD COLUMN IF NOT EXISTS sicar_num TEXT;

-- ── Más reportes de SICAR (23-nov-2026): utilidades e inventario ─────────
-- Utilidades por Ventas: cada documento con su venta, su costo y su utilidad (doc 'NC' = nota de crédito, resta).
ALTER TABLE fz_sicar_docs ADD COLUMN IF NOT EXISTS costo NUMERIC(16,2);
ALTER TABLE fz_sicar_docs ADD COLUMN IF NOT EXISTS utilidad NUMERIC(16,2);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fz_sicar_docs_tipo_check' AND pg_get_constraintdef(oid) LIKE '%utilidad%') THEN
    ALTER TABLE fz_sicar_docs DROP CONSTRAINT IF EXISTS fz_sicar_docs_tipo_check;
    ALTER TABLE fz_sicar_docs ADD CONSTRAINT fz_sicar_docs_tipo_check CHECK (tipo IN ('compra','venta','abono_cliente','abono_proveedor','utilidad'));
  END IF;
END $$;
-- Reportes por artículo (Utilidades por Artículos, Inventario, Inventario/Utilidad): una foto por importación.
CREATE TABLE IF NOT EXISTS fz_sicar_articulos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  import_id INTEGER NOT NULL REFERENCES fz_sicar_imports(id) ON DELETE CASCADE,
  tipo TEXT NOT NULL CHECK (tipo IN ('utilidades_articulos','inventario','inventario_utilidad')),
  clave TEXT,
  descripcion TEXT,
  departamento TEXT,
  categoria TEXT,
  cantidad NUMERIC(16,3),
  existencia NUMERIC(16,3),
  precio NUMERIC(16,2),
  precio_c NUMERIC(16,2),
  costo NUMERIC(16,2),
  venta NUMERIC(16,2),
  utilidad NUMERIC(16,2),
  total NUMERIC(16,2)
);
CREATE INDEX IF NOT EXISTS ix_fz_sicar_articulos ON fz_sicar_articulos (tenant_id, import_id);

-- ── Reportes (24-nov-2026): el Departamento de Inteligencia de Datos ─────
-- Archivos que el cliente sube para hacer reportes: se guarda la TABLA leída (no el archivo).
CREATE TABLE IF NOT EXISTS fz_rep_archivos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  nombre TEXT NOT NULL,
  formato TEXT NOT NULL,
  columnas JSONB NOT NULL,
  filas JSONB NOT NULL,
  notas JSONB NOT NULL DEFAULT '[]',
  renglones INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_fz_rep_archivos ON fz_rep_archivos (tenant_id, deleted_at);
-- Un reporte guarda su resultado ya calculado (spec), las fuentes que usó y su versión.
CREATE TABLE IF NOT EXISTS fz_reportes (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  raiz_id INTEGER,
  padre_id INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  titulo TEXT,
  peticion TEXT NOT NULL,
  estado TEXT NOT NULL DEFAULT 'generando' CHECK (estado IN ('generando','listo','error')),
  mensaje TEXT,
  spec JSONB,
  archivo_ids INTEGER[] NOT NULL DEFAULT '{}',
  incluir_bancos BOOLEAN NOT NULL DEFAULT FALSE,
  fuentes JSONB NOT NULL DEFAULT '[]',
  editado_a_mano BOOLEAN NOT NULL DEFAULT FALSE,
  herramientas JSONB,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_fz_reportes ON fz_reportes (tenant_id, deleted_at, created_at);
-- Archivar un reporte lo saca de la lista sin borrarlo (24-nov-2026).
ALTER TABLE fz_reportes ADD COLUMN IF NOT EXISTS archivado_at TIMESTAMPTZ;
-- Cupo de reportes (24-nov-2026): 100 incluidos al mes; arriba de eso, reportes extra comprados por Stripe a USD 1.
ALTER TABLE fz_reportes ADD COLUMN IF NOT EXISTS usa_credito BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS fz_rep_compras (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  cantidad INTEGER NOT NULL CHECK (cantidad > 0),
  monto_cents INTEGER NOT NULL CHECK (monto_cents > 0),
  stripe_session_id TEXT UNIQUE,
  estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','pagado','cancelado')),
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pagado_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_fz_rep_compras ON fz_rep_compras (tenant_id, estado);

-- ── Respaldo de SICAR (.sr) (2-dic-2026) ─────────────────────────────────
-- El respaldo diario trae la base completa de SICAR. Cada documento guarda su número de SICAR
-- (sicar_ref = 'ccl:<id>' o 'cpr:<id>') para ACTUALIZARSE al día siguiente en vez de duplicarse,
-- y cada cliente/proveedor su id de SICAR (sicar_id). Lo capturado a mano no lleva sicar_ref.
ALTER TABLE fz_cxc ADD COLUMN IF NOT EXISTS sicar_ref TEXT;
ALTER TABLE fz_cxp ADD COLUMN IF NOT EXISTS sicar_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_cxc_sicar ON fz_cxc (tenant_id, sicar_ref) WHERE sicar_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_cxp_sicar ON fz_cxp (tenant_id, sicar_ref) WHERE sicar_ref IS NOT NULL;
ALTER TABLE fz_clientes ADD COLUMN IF NOT EXISTS sicar_id TEXT;
ALTER TABLE fz_proveedores ADD COLUMN IF NOT EXISTS sicar_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_clientes_sicar ON fz_clientes (tenant_id, sicar_id) WHERE sicar_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_proveedores_sicar ON fz_proveedores (tenant_id, sicar_id) WHERE sicar_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_fz_sicar_docs_import ON fz_sicar_docs (tenant_id, import_id);

-- ── El Marcador (28-dic-2026): áreas, bolsas de dinero, clasificación del banco, candado de cobranza ──
-- Todo es aditivo: ninguna columna existente cambia de significado.
ALTER TABLE fz_users ADD COLUMN IF NOT EXISTS areas TEXT[] NOT NULL DEFAULT '{}';
-- Bolsa del dinero de cada cuenta: fiscal | no_fiscal | efectivo. NULL = sin definir (no se adivina).
ALTER TABLE fz_cuentas ADD COLUMN IF NOT EXISTS bolsa TEXT;
ALTER TABLE fz_proveedores ADD COLUMN IF NOT EXISTS limite_credito NUMERIC(14,2);
-- Cómo se le paga: fiscal (con factura) | efectivo (sin factura). NULL = sin definir.
ALTER TABLE fz_proveedores ADD COLUMN IF NOT EXISTS clase_pago TEXT;
-- Forma de pago del cliente capturada por cobranza (tarjeta|efectivo|debito|fiscal). NULL = se aprende de SICAR.
ALTER TABLE fz_clientes ADD COLUMN IF NOT EXISTS forma_pago TEXT;
-- Cobranza complicada marcada a mano (si|no). NULL = regla automática.
ALTER TABLE fz_clientes ADD COLUMN IF NOT EXISTS complicada TEXT;
ALTER TABLE fz_fijos ADD COLUMN IF NOT EXISTS bolsa TEXT;
-- Ajustes del marcador: meta de ventas, límites del semáforo, días para "complicada", bolsa de la terminal, comisión.
ALTER TABLE fz_config ADD COLUMN IF NOT EXISTS marcador JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Clasificación de un movimiento del banco: concepto de gasto (ver marcador.js CLASES) y quién lo clasificó.
ALTER TABLE fz_movimientos ADD COLUMN IF NOT EXISTS concepto_gasto TEXT;
ALTER TABLE fz_movimientos ADD COLUMN IF NOT EXISTS clasificado_por INTEGER;

-- Reglas aprendidas: "lo que diga esta contraparte es X". Se aplican solo a lo que sigue sin categoría.
CREATE TABLE IF NOT EXISTS fz_reglas (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  clave TEXT NOT NULL,
  clase TEXT NOT NULL,
  ejemplo TEXT,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_reglas_clave ON fz_reglas (tenant_id, clave);

-- Recibos de pago (candado de cobranza): folio consecutivo por empresa, nunca se borran (se cancelan con motivo).
CREATE TABLE IF NOT EXISTS fz_recibos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  folio INTEGER NOT NULL,
  cliente_id INTEGER NOT NULL REFERENCES fz_clientes(id),
  fecha DATE NOT NULL,
  monto NUMERIC(14,2) NOT NULL CHECK (monto > 0),
  forma TEXT NOT NULL DEFAULT 'efectivo' CHECK (forma IN ('efectivo','tarjeta','transferencia','cheque')),
  nota TEXT,
  recibio_user_id INTEGER,
  cancelado_at TIMESTAMPTZ,
  cancelado_por INTEGER,
  motivo_cancelacion TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_recibos_folio ON fz_recibos (tenant_id, folio);
CREATE INDEX IF NOT EXISTS ix_fz_recibos_fecha ON fz_recibos (tenant_id, fecha);

-- Estados de cuenta emitidos por Forzza (salen de SICAR, no se redactan a mano). El código permite verificarlos.
CREATE TABLE IF NOT EXISTS fz_estados_emitidos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  folio TEXT NOT NULL,
  cliente_id INTEGER NOT NULL REFERENCES fz_clientes(id),
  fecha DATE NOT NULL,
  saldo NUMERIC(14,2) NOT NULL,
  codigo TEXT NOT NULL,
  detalle JSONB NOT NULL,
  emitido_por INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fz_estados_folio ON fz_estados_emitidos (tenant_id, folio);
CREATE INDEX IF NOT EXISTS ix_fz_estados_cliente ON fz_estados_emitidos (tenant_id, cliente_id);

-- Foto de cada nota de SICAR al cargar un respaldo, para avisar si después cambia, se cancela o pierde un abono.
CREATE TABLE IF NOT EXISTS fz_candado_foto (
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  cxc_id INTEGER NOT NULL,
  total NUMERIC(14,2) NOT NULL,
  estado TEXT NOT NULL,
  abonos JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, cxc_id)
);
CREATE TABLE IF NOT EXISTS fz_candado_eventos (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES fz_tenants(id),
  tipo TEXT NOT NULL,
  cxc_id INTEGER,
  cliente TEXT,
  folio TEXT,
  antes TEXT,
  despues TEXT,
  monto NUMERIC(14,2),
  visto_at TIMESTAMPTZ,
  visto_por INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_fz_candado_eventos ON fz_candado_eventos (tenant_id, id);
