-- Yepzhi Sell (Sellbird-compatible) D1 Schema v1.0
-- Human-in-the-loop outreach CRM & 15-minute autonomous cycle ledger

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  product TEXT NOT NULL, -- 'jovenesstem' | 'stemos' | 'both'
  name TEXT NOT NULL,
  target_icp TEXT NOT NULL,
  value_prop TEXT NOT NULL,
  cta TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'es',
  city_focus TEXT NOT NULL DEFAULT 'Hermosillo, Sonora, México',
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'paused'
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS prospects (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  org_name TEXT NOT NULL,
  org_type TEXT DEFAULT 'school', -- 'school' | 'university' | 'company' | 'government'
  city TEXT DEFAULT '',
  website TEXT DEFAULT '',
  contact_name TEXT DEFAULT '',
  contact_role TEXT DEFAULT '',
  contact_email TEXT DEFAULT '',
  email_status TEXT NOT NULL DEFAULT 'guess', -- 'verified' | 'risky' | 'guess' | 'invalid'
  signals_json TEXT DEFAULT '[]', -- JSON array of observed website/buying signals
  profile_summary TEXT DEFAULT '',
  why_selected TEXT DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'discovered', -- 'discovered' | 'profiled' | 'drafted' | 'sent' | 'replied' | 'meeting' | 'opted_out' | 'rejected'
  source TEXT DEFAULT 'osm', -- 'osm' | 'manual' | 'csv' | 'inbound'
  opted_out INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id)
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  prospect_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  sequence_step INTEGER NOT NULL DEFAULT 1,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  ai_rationale TEXT DEFAULT '',
  ai_provider TEXT DEFAULT 'yzai',
  status TEXT NOT NULL DEFAULT 'awaiting_approval', -- 'awaiting_approval' | 'approved' | 'sent' | 'rejected' | 'failed'
  approved_at TEXT,
  scheduled_for TEXT,
  sent_at TEXT,
  error_msg TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (prospect_id) REFERENCES prospects(id),
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id)
);

CREATE TABLE IF NOT EXISTS replies (
  id TEXT PRIMARY KEY,
  prospect_id TEXT,
  from_email TEXT NOT NULL,
  from_name TEXT DEFAULT '',
  subject TEXT NOT NULL,
  received_body TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT 'other', -- 'interested' | 'objection' | 'ooo' | 'opt_out' | 'other'
  draft_reply TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'needs_review', -- 'needs_review' | 'approved' | 'sent' | 'archived' | 'opt_out_honored'
  received_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (prospect_id) REFERENCES prospects(id)
);

CREATE TABLE IF NOT EXISTS inbound_leads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org_name TEXT DEFAULT '',
  email TEXT NOT NULL,
  product_interest TEXT DEFAULT 'jovenesstem',
  channel TEXT DEFAULT 'web_form', -- 'web_form' | 'whatsapp' | 'linkedin' | 'referral'
  message TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new', -- 'new' | 'contacted' | 'qualified' | 'converted'
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  prospect_id TEXT,
  title TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'meeting', -- 'meeting' | 'demo' | 'scheduled_send' | 'followup'
  scheduled_at TEXT NOT NULL,
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'scheduled', -- 'scheduled' | 'completed' | 'cancelled'
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (prospect_id) REFERENCES prospects(id)
);

CREATE TABLE IF NOT EXISTS cycle_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision TEXT NOT NULL, -- 'handle_replies' | 'send_approved' | 'write_campaigns' | 'prospect' | 'profile' | 'idle' | 'paused'
  summary TEXT NOT NULL,
  actions_count INTEGER NOT NULL DEFAULT 0,
  ai_provider TEXT DEFAULT 'none',
  ran_at TEXT DEFAULT (datetime('now'))
);

-- Default settings (safe human-in-the-loop defaults)
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('engine_enabled', 'true'),
  ('require_approval', 'true'),
  ('cycle_minutes', '15'),
  ('daily_send_cap', '20'),
  ('office_start_hour', '8'),
  ('office_end_hour', '19'),
  ('ai_provider', 'yzai'),
  ('yzai_base_url', 'https://api-yzai.yepzhi.com/v1'),
  ('sender_name', 'Alberto Yépiz'),
  ('sender_email', 'yepzhi@gmail.com'),
  ('last_heartbeat', '');

-- Pre-loaded campaigns for JóvenesSTEM & stemOS
INSERT OR IGNORE INTO campaigns (id, product, name, target_icp, value_prop, cta, language, city_focus, status) VALUES
  (
    'camp-jovenesstem-mx',
    'jovenesstem',
    'JóvenesSTEM — Preparatorias y Colegios (Piloto Gratuito)',
    'Directores académicos, coordinadores de ciencias/tecnología y rectores de preparatorias públicas y privadas (COBACH, CECyTE, CONALEP, colegios privados) en México y LATAM.',
    'Plataforma STEM bilingüe 100% gratuita para escuelas públicas y accesible para colegios privados: 234 módulos interactivos alineados a NGSS/CSTA/EC0049, tutor socrático con IA (StemBot), tablero docente en vivo y 7 constancias verificables sin costo de licencias por alumno.',
    '¿Podemos agendar 15 minutos esta semana para mostrarte un piloto gratuito con un grupo de tu plantel?',
    'es',
    'Hermosillo, Sonora, México',
    'active'
  ),
  (
    'camp-stemos-uni',
    'stemos',
    'stemOS — Universidades Tecnológicas e Industria (Inglés Técnico STEM)',
    'Coordinadores de lenguas extranjeras, directores de vinculación, vicerrectores académicos en Universidades Tecnológicas/TecNM y líderes de capacitación técnica en industria manufacturera/semiconductores.',
    'Plataforma de inglés técnico STEM y habilidades industriales (electrónica, semiconductores, manufactura, IA y datos) con Placement Test inicial y Post-Test de progreso real (A1→B1), MyClass IA para docentes y dashboard de KPIs en tiempo real.',
    '¿Te gustaría ver una demo de 15 minutos con el tablero de métricas en vivo y el reporte Pre/Post-Test para tu institución?',
    'es',
    'Sonora y Norte de México',
    'active'
  );
