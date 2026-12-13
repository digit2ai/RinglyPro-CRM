-- Fedequinas · Sistema de Evaluación de Jueces. Prefijo fq_. Idempotente: corre en cada arranque.
CREATE TABLE IF NOT EXISTS fq_users (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  role TEXT NOT NULL CHECK (role IN ('superadmin','admin','digitador','auditor','juez')),
  judge_id INTEGER,
  password_hash TEXT,
  must_change BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_users_email_uq ON fq_users (LOWER(email));
CREATE INDEX IF NOT EXISTS fq_users_tenant_idx ON fq_users (tenant_id);
-- Cuentas que entran con la contraseña de Paso Fino (se valida contra pasofino.app; aquí no se guarda ninguna).
ALTER TABLE fq_users ADD COLUMN IF NOT EXISTS auth_pasofino BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS fq_settings (
  tenant_id INTEGER PRIMARY KEY,
  reglas JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fq_judges (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  nombre_canonico TEXT NOT NULL,
  codigo TEXT,
  activo BOOLEAN NOT NULL DEFAULT TRUE,
  notas TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_judges_nombre_uq ON fq_judges (tenant_id, UPPER(nombre_canonico));

CREATE TABLE IF NOT EXISTS fq_judge_aliases (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  judge_id INTEGER NOT NULL REFERENCES fq_judges(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  confirmado BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_aliases_key_uq ON fq_judge_aliases (tenant_id, alias_key);

CREATE TABLE IF NOT EXISTS fq_associations (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  sigla TEXT NOT NULL,
  nombre TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_assoc_sigla_uq ON fq_associations (tenant_id, UPPER(sigla));

CREATE TABLE IF NOT EXISTS fq_gaits (
  code TEXT PRIMARY KEY,
  nombre TEXT NOT NULL
);
INSERT INTO fq_gaits (code,nombre) VALUES
  ('P1','Trote y Galope'),('P2','Trocha y Galope'),('P3','Trocha Colombiana'),
  ('P4','Paso Fino Colombiano'),('P5','Lotes, castrados, asnales y mulares')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS fq_expositions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  nombre TEXT NOT NULL,
  association_id INTEGER REFERENCES fq_associations(id),
  ciudad TEXT,
  fecha_inicio DATE,
  fecha_fin DATE,
  texto_fechas_original TEXT,
  grado TEXT,
  temporada INTEGER,
  fuente TEXT NOT NULL DEFAULT 'captura' CHECK (fuente IN ('import','captura')),
  hoja_origen TEXT,
  clave TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fq_expo_tenant_idx ON fq_expositions (tenant_id, temporada);
CREATE UNIQUE INDEX IF NOT EXISTS fq_expo_clave_uq ON fq_expositions (tenant_id, clave) WHERE clave IS NOT NULL;

CREATE TABLE IF NOT EXISTS fq_exposition_judges (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  exposition_id INTEGER NOT NULL REFERENCES fq_expositions(id) ON DELETE CASCADE,
  judge_id INTEGER NOT NULL REFERENCES fq_judges(id),
  letra TEXT,
  panel INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_expo_judges_uq ON fq_exposition_judges (exposition_id, judge_id);
CREATE INDEX IF NOT EXISTS fq_expo_judges_tenant_idx ON fq_exposition_judges (tenant_id);

CREATE TABLE IF NOT EXISTS fq_categories (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  exposition_id INTEGER NOT NULL REFERENCES fq_expositions(id) ON DELETE CASCADE,
  gait_code TEXT REFERENCES fq_gaits(code),
  subtipo TEXT,
  seccion TEXT,
  bloque INTEGER,
  grado BOOLEAN NOT NULL DEFAULT FALSE,
  numero_categoria INTEGER NOT NULL,
  descripcion TEXT,
  texto_andar TEXT,
  juzgados INTEGER,
  dia TEXT,
  estado TEXT NOT NULL DEFAULT 'CAPTURA' CHECK (estado IN ('CAPTURA','REQUIERE_DESEMPATE','CERRADA','DISCREPANCIA')),
  video_url TEXT,
  motivo_discrepancia TEXT,
  nota_discrepancia TEXT,
  orden INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fq_cat_tenant_idx ON fq_categories (tenant_id, exposition_id);
CREATE INDEX IF NOT EXISTS fq_cat_estado_idx ON fq_categories (tenant_id, estado);

CREATE TABLE IF NOT EXISTS fq_category_judges (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES fq_categories(id) ON DELETE CASCADE,
  judge_id INTEGER NOT NULL REFERENCES fq_judges(id),
  letra TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_cat_judges_uq ON fq_category_judges (category_id, judge_id);
CREATE INDEX IF NOT EXISTS fq_cat_judges_tenant_idx ON fq_category_judges (tenant_id, judge_id);

CREATE TABLE IF NOT EXISTS fq_cards (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES fq_categories(id) ON DELETE CASCADE,
  judge_id INTEGER REFERENCES fq_judges(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('A','F1','COMPARACION','F2','DESEMPATE','RESULTADOS')),
  total_ejemplares_declarado INTEGER,
  imagen BYTEA,
  imagen_mime TEXT,
  capturado_por INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fq_cards_tenant_idx ON fq_cards (tenant_id, category_id);
CREATE UNIQUE INDEX IF NOT EXISTS fq_cards_tipo_uq ON fq_cards (category_id, tipo, COALESCE(judge_id,0));

CREATE TABLE IF NOT EXISTS fq_card_entries (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  card_id INTEGER NOT NULL REFERENCES fq_cards(id) ON DELETE CASCADE,
  posicion INTEGER,
  fila_especial TEXT CHECK (fila_especial IN ('GC','GCR','MJ')),
  numero_ejemplar INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fq_card_entries_card_idx ON fq_card_entries (card_id);

CREATE TABLE IF NOT EXISTS fq_placements (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES fq_categories(id) ON DELETE CASCADE,
  numero_ejemplar INTEGER NOT NULL,
  puesto_oficial INTEGER NOT NULL,
  total_puntos INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_placements_uq ON fq_placements (category_id, numero_ejemplar);
CREATE INDEX IF NOT EXISTS fq_placements_tenant_idx ON fq_placements (tenant_id);

CREATE TABLE IF NOT EXISTS fq_judge_placements (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES fq_categories(id) ON DELETE CASCADE,
  judge_id INTEGER NOT NULL REFERENCES fq_judges(id),
  numero_ejemplar INTEGER NOT NULL,
  puesto_juez INTEGER NOT NULL,
  desviacion INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS fq_jp_uq ON fq_judge_placements (category_id, judge_id, numero_ejemplar);
CREATE INDEX IF NOT EXISTS fq_jp_tenant_judge_idx ON fq_judge_placements (tenant_id, judge_id);

CREATE TABLE IF NOT EXISTS fq_activity (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  user_id INTEGER,
  user_email TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fq_activity_tenant_idx ON fq_activity (tenant_id, created_at);
