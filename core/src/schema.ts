import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { INTERACTION_SCHEMA, approvalQuestion, publishInteraction } from './interaction-store.ts'
import { APPROVAL_SCHEMA } from './approval-store.ts'

/**
 * Clean v1 schema for the account-level Inbox / Run / Outbox / Task / Timer SQLite database.
 * Domain extensions (e.g. Calendar) can be initialized via the callback passed to openCoreDatabase.
 */
export const CORE_SCHEMA_VERSION = 1

export const CORE_SCHEMA = `
  -- Event sources & Event Inbox
  CREATE TABLE event_sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    display_name TEXT NOT NULL,
    external_ref TEXT
  ) STRICT;

  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    source_id TEXT NOT NULL REFERENCES event_sources(id),
    source_event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    subject TEXT,
    occurred_at TEXT,
    received_at TEXT NOT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version > 0),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (bot_id, sequence),
    UNIQUE (bot_id, source_id, source_event_id)
  ) STRICT;

  -- Reserved internal source identifiers
  CREATE TABLE scheduler_agent_source (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL UNIQUE
  ) STRICT;
  INSERT INTO scheduler_agent_source VALUES (1, 'ds-dot.agent');

  CREATE TABLE timer_source (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL UNIQUE
  ) STRICT;
  INSERT INTO timer_source VALUES (1, 'ds-dot.timers');

  -- Pending Harness dispatch queue
  CREATE TABLE harness_inputs (
    event_id TEXT PRIMARY KEY REFERENCES events(id),
    dispatch_mode TEXT NOT NULL CHECK (dispatch_mode IN ('immediate', 'batch', 'scheduled', 'delayed')),
    dispatch_value TEXT CHECK (dispatch_value IS NULL OR json_valid(dispatch_value)),
    eligible_at TEXT NOT NULL,
    window_id TEXT REFERENCES events(id)
  ) STRICT;
  CREATE INDEX harness_due ON harness_inputs(eligible_at);

  -- Runs & Run-to-Event membership
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('claimed', 'running', 'completed', 'failed', 'unconfirmed')),
    claimed_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error_code TEXT,
    result TEXT CHECK (result IS NULL OR json_valid(result)),
    worker_pid INTEGER,
    output_decision TEXT CHECK (output_decision IN ('published', 'silent')),
    task_id TEXT REFERENCES runs(id),
    response_failure TEXT CHECK (response_failure IS NULL OR json_valid(response_failure))
  ) STRICT;
  CREATE UNIQUE INDEX active_run ON runs(bot_id)
    WHERE task_id IS NULL AND status IN ('claimed', 'running') AND error_code IS NOT 'outbox_pending';
  CREATE INDEX task_runs ON runs(bot_id, task_id, status);

  CREATE TABLE run_events (
    event_id TEXT PRIMARY KEY REFERENCES events(id),
    run_id TEXT NOT NULL REFERENCES runs(id),
    dispatch_mode TEXT CHECK (dispatch_mode IN ('immediate', 'batch', 'scheduled', 'delayed')),
    dispatch_value TEXT CHECK (dispatch_value IS NULL OR json_valid(dispatch_value)),
    eligible_at TEXT,
    window_id TEXT
  ) STRICT;
  CREATE INDEX run_members ON run_events(run_id);
  CREATE TRIGGER match_run_bot BEFORE INSERT ON run_events
    WHEN (SELECT bot_id FROM runs WHERE id = NEW.run_id) <> (SELECT bot_id FROM events WHERE id = NEW.event_id)
    BEGIN SELECT RAISE(ABORT, 'Run owner mismatch'); END;

  -- One-shot Timers
  CREATE TABLE timers (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    instruction TEXT NOT NULL,
    due_at TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    creation_key TEXT NOT NULL,
    timing TEXT NOT NULL,
    origin_run_id TEXT REFERENCES runs(id),
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'fired', 'cancelled')),
    created_at TEXT NOT NULL,
    fired_at TEXT,
    cancelled_at TEXT,
    fired_event_id TEXT UNIQUE REFERENCES events(id),
    UNIQUE (bot_id, creation_key),
    CHECK ((status = 'fired') = (fired_at IS NOT NULL) AND (status = 'fired') = (fired_event_id IS NOT NULL)),
    CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
  ) STRICT;
  CREATE INDEX timers_due ON timers(bot_id, due_at) WHERE status = 'scheduled';
  CREATE INDEX timers_page ON timers(bot_id, sequence);

  -- Outbox
  CREATE TABLE outbox_groups (
    group_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    bot_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    output_key TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    published_at TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    UNIQUE (run_id, output_key),
    UNIQUE (bot_id, sequence)
  ) STRICT;

  CREATE TABLE outbox_items (
    item_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES outbox_groups(group_id),
    position INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    UNIQUE (group_id, position)
  ) STRICT;

  -- Foreground response loop state
  CREATE TABLE immediate_responses (
    run_id TEXT PRIMARY KEY REFERENCES runs(id),
    history_anchor INTEGER,
    published_after INTEGER,
    loop_rounds INTEGER NOT NULL DEFAULT 0,
    loop_deadline INTEGER,
    loop_limit INTEGER,
    evidence TEXT,
    composed TEXT,
    retry_at INTEGER
  ) STRICT;

  CREATE TABLE response_operations (
    run_id TEXT NOT NULL REFERENCES runs(id),
    op_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    task_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    PRIMARY KEY (run_id, op_key),
    UNIQUE (run_id, fingerprint)
  ) STRICT;

  CREATE TABLE foreground_actions (
    run_id TEXT NOT NULL REFERENCES runs(id),
    action_key TEXT NOT NULL,
    name TEXT NOT NULL,
    outcome TEXT,
    PRIMARY KEY (run_id, action_key)
  ) STRICT;

  -- Background task ledger, checkpoints, notifications & reviews
  CREATE TABLE task_seals (
    run_id TEXT PRIMARY KEY REFERENCES runs(id)
  ) STRICT;

  CREATE TABLE task_state (
    task_id TEXT PRIMARY KEY REFERENCES runs(id),
    bot_id TEXT NOT NULL,
    goal TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_user', 'completed', 'failed', 'unconfirmed')),
    version INTEGER NOT NULL,
    execution_run_id TEXT NOT NULL REFERENCES runs(id),
    text TEXT NOT NULL,
    next TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX tasks_by_bot ON task_state(bot_id, updated_at DESC);

  CREATE TABLE task_progress (
    task_id TEXT NOT NULL REFERENCES task_state(task_id),
    version INTEGER NOT NULL,
    execution_run_id TEXT NOT NULL REFERENCES runs(id),
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    next TEXT NOT NULL,
    attachments TEXT NOT NULL CHECK (json_valid(attachments)),
    call_id TEXT,
    event_ids TEXT NOT NULL CHECK (json_valid(event_ids)),
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, version),
    UNIQUE (execution_run_id, call_id)
  ) STRICT;

  CREATE TABLE task_notifications (
    event_id TEXT PRIMARY KEY REFERENCES events(id),
    task_id TEXT NOT NULL REFERENCES task_state(task_id),
    version INTEGER NOT NULL,
    kind TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'published', 'superseded', 'failed')),
    UNIQUE (task_id, version, kind, attempt)
  ) STRICT;

  CREATE TABLE task_reviews (
    event_id TEXT PRIMARY KEY REFERENCES events(id),
    execution_run_id TEXT NOT NULL REFERENCES runs(id),
    ordinal INTEGER NOT NULL CHECK (ordinal > 0),
    delay_seconds INTEGER NOT NULL,
    eligible_at TEXT NOT NULL,
    consumed_at TEXT,
    outcome TEXT,
    observed_version INTEGER,
    UNIQUE (execution_run_id, ordinal)
  ) STRICT;
  CREATE UNIQUE INDEX one_pending_task_review ON task_reviews(execution_run_id)
    WHERE consumed_at IS NULL;

  CREATE TABLE task_checkpoint_requests (
    execution_run_id TEXT NOT NULL REFERENCES runs(id),
    checkpoint_version INTEGER NOT NULL,
    review_event_id TEXT NOT NULL UNIQUE REFERENCES task_reviews(event_id),
    delivered_at TEXT,
    PRIMARY KEY (execution_run_id, checkpoint_version)
  ) STRICT;

  -- Foreground work continuity records
  CREATE TABLE work_turns (
    run_id TEXT PRIMARY KEY REFERENCES runs(id),
    work_id TEXT NOT NULL REFERENCES runs(id),
    preceding TEXT NOT NULL
  ) STRICT;
  CREATE INDEX work_turns_work ON work_turns(work_id);

  CREATE TABLE work_observations (
    run_id TEXT NOT NULL REFERENCES work_turns(run_id),
    call_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    reference TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    failed INTEGER NOT NULL,
    PRIMARY KEY (run_id, call_id)
  ) STRICT;
`

const REACTIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS message_reactions (
    bot_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    sender TEXT NOT NULL CHECK(sender IN ('user', 'bot')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, message_id, emoji, sender)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS message_reactions_bot_msg ON message_reactions(bot_id, message_id);
`

export function openCoreDatabase(
  accountDirectory: string,
  initExtensions?: (db: DatabaseSync) => void,
): DatabaseSync {
  const dir = join(accountDirectory, 'inbox')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'inbox.sqlite3')
  closeSync(openSync(file, 'a', 0o600))
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    // Concurrent first opens can fail a journal-mode lock upgrade immediately,
    // even with SQLite's busy timeout. Retry only SQLITE_BUSY, with a deadline.
    const deadline = Date.now() + 5000
    for (;;) {
      try {
        if (db.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'wal') {
          db.exec('PRAGMA journal_mode = WAL')
        }
        break
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
    if (version === CORE_SCHEMA_VERSION || version === 27) {
      ensureProductSchema(db)
      db.exec('COMMIT')
      return db
    }
    if (version !== 0) {
      throw new Error(`Unsupported inbox database version ${version}; supported: clean v${CORE_SCHEMA_VERSION} or legacy v27`)
    }
    db.exec(CORE_SCHEMA)
    ensureProductSchema(db)
    initExtensions?.(db)
    db.exec(`PRAGMA user_version = ${CORE_SCHEMA_VERSION};`)
    db.exec('COMMIT')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function ensureProductSchema(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='deferred_bash_calls'").get()) {
    db.exec('SAVEPOINT deferred_bash_schema')
    try {
      db.exec(APPROVAL_SCHEMA)
      db.exec(`CREATE TABLE IF NOT EXISTS deferred_bash_calls (
        run_id TEXT PRIMARY KEY REFERENCES runs(id), approval_id TEXT NOT NULL UNIQUE,
        snapshot TEXT NOT NULL CHECK(json_valid(snapshot)), parked_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      DROP INDEX IF EXISTS active_run;
      CREATE UNIQUE INDEX active_run ON runs(bot_id) WHERE task_id IS NULL
        AND status IN ('claimed','running') AND error_code IS NOT 'approval_pending' AND error_code IS NOT 'outbox_pending';
      CREATE TRIGGER IF NOT EXISTS retire_deferred_bash AFTER UPDATE OF status ON runs
        WHEN NEW.status IN ('completed','failed','unconfirmed') AND EXISTS(
          SELECT 1 FROM deferred_bash_calls WHERE run_id=NEW.id)
        BEGIN
          UPDATE approval_requests SET status='expired', resolved_at=NEW.finished_at,
            decision_note='原操作已结束' WHERE status='pending' AND id=(
              SELECT approval_id FROM deferred_bash_calls WHERE run_id=NEW.id);
          DELETE FROM deferred_bash_calls WHERE run_id=NEW.id;
        END;`)
      db.exec(`UPDATE approval_requests SET status='expired', resolved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
                 decision_note='请重新发起操作' WHERE status='pending'
                 AND NOT EXISTS(SELECT 1 FROM deferred_bash_calls d WHERE d.approval_id=approval_requests.id)`)
      db.exec('RELEASE deferred_bash_schema')
    } catch (error) {
      db.exec('ROLLBACK TO deferred_bash_schema; RELEASE deferred_bash_schema')
      throw error
    }
  }
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='interaction_messages'").get()) {
    db.exec('SAVEPOINT interaction_schema')
    try {
      db.exec(INTERACTION_SCHEMA)
      const legacy = db.prepare(`SELECT a.* FROM approval_requests a JOIN deferred_bash_calls d ON d.approval_id=a.id
        WHERE a.status='pending' AND d.consumed=0 AND NOT EXISTS(SELECT 1 FROM interaction_messages m WHERE m.id=a.id)`).all()
      for (const row of legacy) publishInteraction(db,String(row.account_id),String(row.bot_id),String(row.run_id),String(row.id),
        'approval',approvalQuestion(String(row.summary),String(row.detail)))
      db.exec('RELEASE interaction_schema')
    } catch (error) { db.exec('ROLLBACK TO interaction_schema; RELEASE interaction_schema'); throw error }
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_schema_v1'").get()) return
  db.exec(APPROVAL_SCHEMA)
  db.exec(REACTIONS_SCHEMA)
  db.exec('CREATE TABLE IF NOT EXISTS product_schema_v1 (version INTEGER PRIMARY KEY); INSERT OR IGNORE INTO product_schema_v1 VALUES (1)')
}
