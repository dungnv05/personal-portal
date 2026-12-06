-- Unified D1 (SQLite) schema for the YunDev.space ecosystem (19 tables)
-- Apply via: cf d1 migrations apply 9979dac0-442e-45b6-805d-4cc90416ce16 --dir d1/migrations

-- ============================================================================
-- 1. Cloudflare-Native Auth & Sessions (4 tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT,
  password_reset_required INTEGER NOT NULL DEFAULT 0 CHECK (password_reset_required IN (0, 1)),
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  display_name TEXT,
  avatar_url TEXT,
  custom_avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS oauth_identities (
  provider TEXT NOT NULL,
  provider_sub TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (provider, provider_sub)
);

CREATE INDEX IF NOT EXISTS idx_oauth_identities_user_id
  ON oauth_identities(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  auth_method TEXT NOT NULL CHECK (auth_method IN ('password', 'google')),
  auth_time INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  rotated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions(user_id);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id
  ON password_reset_tokens(user_id);

-- ============================================================================
-- 2. Personal Portal / Game Cloud Save (1 table)
-- ============================================================================

CREATE TABLE IF NOT EXISTS game_saves (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game TEXT NOT NULL CHECK (game IN ('vang-vong')),
  slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 2),
  data TEXT NOT NULL CHECK (length(CAST(data AS BLOB)) <= 131072),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  previous_data TEXT CHECK (previous_data IS NULL OR length(CAST(previous_data AS BLOB)) <= 131072),
  previous_version INTEGER,
  previous_updated_at TEXT,
  PRIMARY KEY (user_id, game, slot)
);

-- ============================================================================
-- 3. IVF Journey (1 table)
-- ============================================================================

CREATE TABLE IF NOT EXISTS pregnancy_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  due_date TEXT CHECK (due_date IS NULL OR (due_date >= '2020-01-01' AND due_date <= '2100-12-31')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================================
-- 4. Baby Journey (7 tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS child_profiles (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nickname TEXT NOT NULL CHECK (length(trim(nickname)) BETWEEN 1 AND 40),
  status TEXT NOT NULL CHECK (status IN ('expecting', 'born')),
  due_date TEXT CHECK (due_date IS NULL OR (due_date >= '2020-01-01' AND due_date <= '2100-12-31')),
  birth_date TEXT CHECK (birth_date IS NULL OR (birth_date >= '2020-01-01' AND birth_date <= '2100-12-31')),
  gender TEXT NOT NULL DEFAULT 'unspecified' CHECK (gender IN ('male', 'female', 'unspecified')),
  birth_weight_g INTEGER CHECK (birth_weight_g IS NULL OR (birth_weight_g BETWEEN 300 AND 8000)),
  birth_height_cm REAL CHECK (birth_height_cm IS NULL OR (birth_height_cm BETWEEN 20 AND 80)),
  consent_nd13_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT,
  CHECK (
    (status != 'born' OR birth_date IS NOT NULL)
    AND (status != 'expecting' OR due_date IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS child_members (
  child_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'co_parent')),
  member_label TEXT NOT NULL DEFAULT 'Phụ huynh' CHECK (length(trim(member_label)) BETWEEN 1 AND 40),
  joined_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (child_id, user_id)
);

CREATE TABLE IF NOT EXISTS child_invites (
  id TEXT PRIMARY KEY,
  child_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS child_growth_logs (
  id TEXT PRIMARY KEY,
  child_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  measured_at TEXT NOT NULL,
  weight_kg REAL CHECK (weight_kg IS NULL OR (weight_kg BETWEEN 0.30 AND 30.00)),
  height_cm REAL CHECK (height_cm IS NULL OR (height_cm BETWEEN 20.0 AND 120.0)),
  head_circumference_cm REAL CHECK (head_circumference_cm IS NULL OR (head_circumference_cm BETWEEN 20.0 AND 65.0)),
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT,
  CHECK (weight_kg IS NOT NULL OR height_cm IS NOT NULL OR head_circumference_cm IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS child_vaccines (
  id TEXT PRIMARY KEY,
  child_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  vaccine_code TEXT NOT NULL CHECK (length(trim(vaccine_code)) BETWEEN 1 AND 64),
  custom_name TEXT CHECK (custom_name IS NULL OR (length(trim(custom_name)) BETWEEN 1 AND 80)),
  category TEXT NOT NULL CHECK (category IN ('tcmr', 'service', 'custom')),
  dose_no INTEGER NOT NULL DEFAULT 1 CHECK (dose_no BETWEEN 1 AND 10),
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'done', 'skipped')),
  scheduled_date TEXT,
  done_at TEXT,
  location TEXT CHECK (location IS NULL OR length(location) <= 120),
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS child_milestones (
  id TEXT PRIMARY KEY,
  child_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  age_band TEXT NOT NULL DEFAULT '0-12m' CHECK (age_band IN ('0-12m', '1-3y', '3-6y', '6-12y', '12-18y')),
  milestone_key TEXT NOT NULL CHECK (length(trim(milestone_key)) BETWEEN 1 AND 80),
  status TEXT NOT NULL CHECK (status IN ('pending', 'achieved', 'concern')),
  achieved_at TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT,
  UNIQUE (child_id, milestone_key)
);

CREATE TABLE IF NOT EXISTS child_food_logs (
  id TEXT PRIMARY KEY,
  child_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  food_key TEXT CHECK (food_key IS NULL OR (length(trim(food_key)) BETWEEN 1 AND 64)),
  food_name TEXT NOT NULL CHECK (length(trim(food_name)) BETWEEN 1 AND 80),
  first_tried_at TEXT NOT NULL,
  reaction TEXT NOT NULL CHECK (reaction IN ('ok', 'mild', 'allergy')),
  preference TEXT NOT NULL DEFAULT 'neutral' CHECK (preference IN ('love', 'neutral', 'reject')),
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_child_members_user_id ON child_members(user_id);
CREATE INDEX IF NOT EXISTS idx_child_invites_child_id ON child_invites(child_id);
CREATE INDEX IF NOT EXISTS idx_child_growth_logs_child_date ON child_growth_logs(child_id, measured_at DESC);
CREATE INDEX IF NOT EXISTS idx_child_vaccines_child_id ON child_vaccines(child_id);
CREATE INDEX IF NOT EXISTS idx_child_milestones_child_id ON child_milestones(child_id);
CREATE INDEX IF NOT EXISTS idx_child_food_logs_child_date ON child_food_logs(child_id, first_tried_at DESC);

-- ============================================================================
-- 5. PM / BrSE Track (2 tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS brse_exam_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  total_questions INTEGER NOT NULL CHECK (total_questions > 0 AND total_questions <= 100),
  correct_count INTEGER NOT NULL CHECK (correct_count >= 0 AND correct_count <= total_questions),
  score_pct REAL GENERATED ALWAYS AS (ROUND((CAST(correct_count AS REAL) / total_questions) * 100.0, 2)) STORED,
  duration_sec INTEGER NOT NULL DEFAULT 0 CHECK (duration_sec >= 0 AND duration_sec <= 86400),
  breakdown TEXT NOT NULL DEFAULT '{}',
  answers TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_brse_exam_attempts_user_created
  ON brse_exam_attempts(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS brse_wrong_questions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  course_code TEXT NOT NULL DEFAULT '',
  wrong_count INTEGER NOT NULL DEFAULT 1 CHECK (wrong_count >= 1),
  correct_streak INTEGER NOT NULL DEFAULT 0 CHECK (correct_streak >= 0),
  last_selected INTEGER,
  mastered INTEGER NOT NULL DEFAULT 0 CHECK (mastered IN (0, 1)),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  last_wrong_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_brse_wrong_questions_user_rank
  ON brse_wrong_questions(user_id, mastered, wrong_count DESC, last_wrong_at DESC);

-- ============================================================================
-- 6. Tính Lương (1 table)
-- ============================================================================

CREATE TABLE IF NOT EXISTS salary_history (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  mode TEXT NOT NULL CHECK (mode IN ('gross-to-net', 'net-to-gross', 'unknown')),
  input_salary REAL NOT NULL CHECK (input_salary >= 0),
  gross_salary REAL NOT NULL CHECK (gross_salary >= 0),
  net_salary REAL NOT NULL CHECK (net_salary >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_salary_history_created
  ON salary_history(created_at DESC);

-- ============================================================================
-- 7. Vang Vọng Sử Việt Legacy / Leaderboard (3 tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS player_profiles (
  id TEXT PRIMARY KEY,
  player_name TEXT NOT NULL DEFAULT 'Anh Hùng Sử Việt',
  gold INTEGER NOT NULL DEFAULT 5000,
  current_stage INTEGER NOT NULL DEFAULT 0,
  max_unlocked_stage INTEGER NOT NULL DEFAULT 0,
  tower_floor INTEGER NOT NULL DEFAULT 1,
  max_tower_floor INTEGER NOT NULL DEFAULT 1,
  pvp_score INTEGER NOT NULL DEFAULT 1250,
  world_boss_total_damage INTEGER NOT NULL DEFAULT 0,
  active_beast_id TEXT NOT NULL DEFAULT 'beast_kim_quy',
  full_state_json TEXT DEFAULT '{}',
  last_synced_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS player_heroes (
  id TEXT PRIMARY KEY,
  player_id TEXT REFERENCES player_profiles(id) ON DELETE CASCADE,
  hero_name TEXT NOT NULL,
  rarity TEXT NOT NULL DEFAULT 'SR',
  level INTEGER NOT NULL DEFAULT 1,
  stars INTEGER NOT NULL DEFAULT 1,
  slot_index INTEGER NOT NULL DEFAULT -1,
  equipped_item_ids TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS player_shards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT REFERENCES player_profiles(id) ON DELETE CASCADE,
  hero_name TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (player_id, hero_name)
);
