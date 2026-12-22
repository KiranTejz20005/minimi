PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS conversations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL DEFAULT 'local',
  title       TEXT,
  created_at  TEXT NOT NULL,            -- UTC ISO-8601
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content         TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

-- One user question + the assistant's final answer. The unit of recall.
CREATE TABLE IF NOT EXISTS turns (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL DEFAULT 'local',
  conversation_id      TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_message_id      TEXT NOT NULL REFERENCES messages(id),
  assistant_message_id TEXT REFERENCES messages(id),
  created_at           TEXT NOT NULL,   -- UTC
  tz                   TEXT NOT NULL,   -- IANA zone of the user at the time
  local_date           TEXT NOT NULL,   -- YYYY-MM-DD in tz; computed once at write time
  local_time           TEXT NOT NULL,   -- HH:MM in tz
  topic                TEXT,            -- from digest
  entities             TEXT,            -- JSON array, from digest
  digest_status        TEXT NOT NULL DEFAULT 'pending'
                       CHECK (digest_status IN ('pending','done','failed','skipped')),
  status               TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','error','aborted')),
  is_demo              INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_turns_date ON turns(user_id, local_date);

-- Time-sensitive, checkable facts stated in an answer.
CREATE TABLE IF NOT EXISTS claims (
  id          TEXT PRIMARY KEY,
  turn_id     TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  subject     TEXT NOT NULL,
  attribute   TEXT NOT NULL,
  value       TEXT NOT NULL,
  as_of       TEXT NOT NULL,            -- local date of the turn
  source_url  TEXT,
  volatility  TEXT NOT NULL DEFAULT 'high'
);
CREATE INDEX IF NOT EXISTS idx_claims_turn ON claims(turn_id);

-- Search results actually cited or returned in a turn.
CREATE TABLE IF NOT EXISTS sources (
  id           TEXT PRIMARY KEY,
  turn_id      TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  n            INTEGER NOT NULL,        -- citation number within the turn
  url          TEXT NOT NULL,
  title        TEXT,
  published_at TEXT,
  retrieved_at TEXT NOT NULL,
  cited        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sources_turn ON sources(turn_id);

CREATE TABLE IF NOT EXISTS search_cache (
  key         TEXT PRIMARY KEY,         -- hash(query, start_date, domains, topic)
  response    TEXT NOT NULL,            -- JSON
  created_at  TEXT NOT NULL
);

-- One row per pipeline stage per turn.
CREATE TABLE IF NOT EXISTS traces (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id  TEXT NOT NULL,
  stage    TEXT NOT NULL,               -- temporal | retrieve | llm_step | search | citations | digest
  started_ms INTEGER NOT NULL,          -- ms since turn start
  duration_ms INTEGER NOT NULL,
  detail   TEXT                         -- JSON
);
CREATE INDEX IF NOT EXISTS idx_traces_turn ON traces(turn_id);

-- ── UI features: projects, pinning, attachments, settings ──────────────────
CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_meta (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  pinned          INTEGER NOT NULL DEFAULT 0,
  project_id      TEXT REFERENCES projects(id) ON DELETE SET NULL
);

-- Text files attached by the user. conversation_id is NULL until the first turn is sent.
CREATE TABLE IF NOT EXISTS attachments (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  mime            TEXT,
  size            INTEGER NOT NULL,
  content         TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_conv ON attachments(conversation_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Older answers kept when the user regenerates a response (newest lives in messages.content).
CREATE TABLE IF NOT EXISTS message_versions (
  id         TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  idx        INTEGER NOT NULL,
  content    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_msg ON message_versions(message_id, idx);

-- Thumbs up/down (+ reason) per turn.
CREATE TABLE IF NOT EXISTS feedback (
  turn_id    TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('up','down')),
  reason     TEXT,
  created_at TEXT NOT NULL
);

-- ── Tool ecosystem (additive; safe to re-run) ───────────────────────────────
-- Tool results kept per turn so later turns can reuse them instead of re-searching.
CREATE TABLE IF NOT EXISTS tool_results (
  id         TEXT PRIMARY KEY,
  turn_id    TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  call_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  label      TEXT,
  input      TEXT,                      -- JSON
  content    TEXT NOT NULL,             -- capped by the writer
  error      TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_results_turn ON tool_results(turn_id);

-- Facts the user explicitly asked the agent to keep (save_memory). Separate lifecycle from `claims`
-- (derived from answers, deleted with the chat): these survive chat deletion until the user forgets them.
CREATE TABLE IF NOT EXISTS saved_memories (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL DEFAULT 'local',
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  turn_id    TEXT,                      -- turn that saved it (no FK: survives chat deletion)
  deleted_at TEXT                       -- soft delete; the audit trail below stays
);
CREATE INDEX IF NOT EXISTS idx_saved_memories_user ON saved_memories(user_id, deleted_at);

-- Audit trail for every change to saved_memories.
CREATE TABLE IF NOT EXISTS memory_events (
  id         TEXT PRIMARY KEY,
  memory_id  TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('save','update','forget')),
  before     TEXT,
  after      TEXT,
  turn_id    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_events_mem ON memory_events(memory_id);

-- ── Discover tab: news + startup funding (additive; safe to re-run) ─────────
CREATE TABLE IF NOT EXISTS news_items (
  id           TEXT PRIMARY KEY,          -- hash of url
  title        TEXT NOT NULL,
  url          TEXT NOT NULL UNIQUE,
  source       TEXT NOT NULL,
  domain       TEXT NOT NULL,
  summary      TEXT NOT NULL DEFAULT '',
  image_url    TEXT,
  published_at TEXT NOT NULL,             -- UTC ISO-8601
  fetched_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_published ON news_items(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_domain ON news_items(domain, published_at DESC);

CREATE TABLE IF NOT EXISTS startup_fundings (
  id           TEXT PRIMARY KEY,          -- hash of normalized company + month (round is merged, not keyed)
  company      TEXT NOT NULL,
  amount_usd   REAL,
  amount_text  TEXT,
  currency     TEXT,
  round        TEXT,
  sector       TEXT NOT NULL DEFAULT 'other',
  summary      TEXT NOT NULL DEFAULT '',
  investors    TEXT NOT NULL DEFAULT '[]', -- JSON array
  location     TEXT,
  published_at TEXT NOT NULL,
  source       TEXT NOT NULL,
  url          TEXT NOT NULL,
  fetched_at   TEXT NOT NULL,
  context_json TEXT,
  context_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_funding_published ON startup_fundings(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_funding_sector ON startup_fundings(sector, published_at DESC);

CREATE TABLE IF NOT EXISTS discover_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_status (
  name  TEXT PRIMARY KEY,
  kind  TEXT NOT NULL,
  ok    INTEGER NOT NULL,
  items INTEGER NOT NULL DEFAULT 0,
  ms    INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  at    TEXT NOT NULL
);

-- ── Recall index (additive; safe to re-run) ─────────────────────────────────
-- Full-text index of finished turns. src/memory/turn-index.ts fills it lazily from rows marked dirty by the triggers
-- below, so every existing and future writer of turns/messages keeps it correct without calling anything.
CREATE TABLE IF NOT EXISTS turn_index (
  rid     INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  dirty   INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_turn_index_dirty ON turn_index(dirty) WHERE dirty = 1;
CREATE INDEX IF NOT EXISTS idx_turns_user_msg ON turns(user_message_id);
CREATE INDEX IF NOT EXISTS idx_turns_asst_msg ON turns(assistant_message_id);
CREATE INDEX IF NOT EXISTS idx_turns_conv ON turns(conversation_id, created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  question, answer, topic, tokenize = "unicode61 remove_diacritics 0 categories 'L* N* M* Co'"
);
CREATE TRIGGER IF NOT EXISTS trg_turn_index_insert AFTER INSERT ON turns BEGIN
  INSERT OR IGNORE INTO turn_index (turn_id, dirty) VALUES (new.id, 1);
END;
CREATE TRIGGER IF NOT EXISTS trg_turn_index_update AFTER UPDATE OF user_message_id, assistant_message_id, status, topic, entities ON turns BEGIN
  UPDATE turn_index SET dirty = 1 WHERE turn_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_turn_index_message AFTER UPDATE OF content ON messages BEGIN
  UPDATE turn_index SET dirty = 1 WHERE turn_id IN (SELECT id FROM turns WHERE user_message_id = new.id OR assistant_message_id = new.id);
END;
CREATE TRIGGER IF NOT EXISTS trg_turn_index_delete AFTER DELETE ON turns BEGIN
  DELETE FROM turns_fts WHERE rowid = (SELECT rid FROM turn_index WHERE turn_id = old.id);
  DELETE FROM turn_index WHERE turn_id = old.id;
END;

-- Rolling summary of the part of a long chat that no longer fits the history budget (written off the request path).
CREATE TABLE IF NOT EXISTS conversation_summaries (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  summary         TEXT NOT NULL,
  through_message TEXT NOT NULL,          -- id of the last message covered
  message_count   INTEGER NOT NULL,
  updated_at      TEXT NOT NULL
);

-- To-do items the user asked the agent to keep (manage_tasks). Survive chat deletion, like saved_memories. Additive; safe to re-run.
CREATE TABLE IF NOT EXISTS tasks (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL DEFAULT 'local',
  title        TEXT NOT NULL,
  notes        TEXT,
  due          TEXT,                       -- YYYY-MM-DD, a calendar date in the user's zone
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  created_at   TEXT NOT NULL,
  completed_at TEXT,
  turn_id      TEXT                        -- turn that added it (no FK: survives chat deletion)
);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id, status, due);

-- What the model said about a headline (Discover clean-up), so it is asked once and not on every refresh. Additive; safe to re-run.
CREATE TABLE IF NOT EXISTS funding_verdicts (
  url        TEXT PRIMARY KEY,
  extraction TEXT,                         -- JSON; NULL = not a funding round
  at         TEXT NOT NULL
);
