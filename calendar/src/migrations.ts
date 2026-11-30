import type { DatabaseSync } from 'node:sqlite'

/**
 * Clean v1 schema for the Calendar / Schedule / Recurring Reminder tables.
 * Replaces the legacy incremental v14 -> v27 migration chain.
 */
export const CALENDAR_SCHEMA = `
  CREATE TABLE schedules (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    account TEXT NOT NULL,
    bot TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'ended', 'cancelled')),
    version INTEGER NOT NULL,
    origin_run TEXT NOT NULL REFERENCES runs(id)
  ) STRICT;
  CREATE INDEX schedules_owner ON schedules(account, bot, seq);

  CREATE TABLE schedule_occurrences (
    id TEXT PRIMARY KEY,
    schedule TEXT NOT NULL REFERENCES schedules(id),
    original TEXT NOT NULL CHECK (json_valid(original)),
    effective TEXT NOT NULL CHECK (json_valid(effective)),
    state TEXT NOT NULL CHECK (state IN ('open', 'done', 'skipped'))
  ) STRICT;
  CREATE INDEX occurrences_schedule ON schedule_occurrences(schedule);

  CREATE TABLE schedule_actions (
    id TEXT PRIMARY KEY,
    schedule TEXT NOT NULL REFERENCES schedules(id),
    instruction TEXT NOT NULL,
    timing TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('recorded', 'cancelled'))
  ) STRICT;
  CREATE INDEX actions_schedule ON schedule_actions(schedule);

  CREATE TABLE schedule_changes (
    run TEXT NOT NULL REFERENCES runs(id),
    operation TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    schedule TEXT NOT NULL REFERENCES schedules(id),
    result TEXT NOT NULL CHECK (json_valid(result)),
    PRIMARY KEY (run, operation)
  ) STRICT;

  CREATE TABLE schedule_checks (
    action TEXT PRIMARY KEY REFERENCES schedule_actions(id),
    timer TEXT UNIQUE REFERENCES timers(id),
    path TEXT,
    baseline TEXT,
    task TEXT REFERENCES task_state(task_id),
    settled INTEGER NOT NULL DEFAULT 0,
    recheck_seconds INTEGER CHECK (recheck_seconds > 0),
    CHECK (timer IS NOT NULL OR task IS NOT NULL)
  ) STRICT;
  CREATE INDEX schedule_check_task ON schedule_checks(task) WHERE task IS NOT NULL;

  CREATE TABLE schedule_observations (
    action TEXT NOT NULL REFERENCES schedule_checks(action),
    source TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    outcome TEXT NOT NULL,
    digest TEXT,
    reason TEXT,
    event TEXT REFERENCES events(id),
    UNIQUE (action, event)
  ) STRICT;

  CREATE TABLE schedule_file_deliveries (
    action TEXT PRIMARY KEY REFERENCES schedule_checks(action),
    digest TEXT,
    snapshot BLOB,
    attachment TEXT CHECK (attachment IS NULL OR json_valid(attachment))
  ) STRICT;

  CREATE TABLE schedule_rules (
    schedule TEXT PRIMARY KEY REFERENCES schedules(id),
    action TEXT NOT NULL UNIQUE REFERENCES schedule_actions(id),
    expression TEXT NOT NULL,
    zone TEXT NOT NULL
  ) STRICT;

  CREATE TABLE schedule_periods (
    schedule TEXT NOT NULL REFERENCES schedule_rules(schedule),
    due TEXT NOT NULL,
    timer TEXT UNIQUE REFERENCES timers(id),
    state TEXT NOT NULL CHECK (state IN ('scheduled', 'paused', 'skipped', 'queued', 'cancelled')),
    notice TEXT UNIQUE REFERENCES events(id),
    PRIMARY KEY (schedule, due)
  ) STRICT;

  CREATE TABLE schedule_period_exceptions (
    schedule TEXT NOT NULL,
    due TEXT NOT NULL,
    effective TEXT,
    PRIMARY KEY (schedule, due),
    FOREIGN KEY (schedule, due) REFERENCES schedule_periods(schedule, due)
  ) STRICT;

  CREATE TABLE schedule_rule_versions (
    schedule TEXT NOT NULL REFERENCES schedule_rules(schedule),
    version INTEGER NOT NULL,
    starts TEXT NOT NULL,
    ends TEXT,
    expression TEXT NOT NULL,
    zone TEXT NOT NULL,
    PRIMARY KEY (schedule, version),
    CHECK (ends IS NULL OR ends >= starts)
  ) STRICT;

  CREATE TABLE schedule_period_versions (
    schedule TEXT NOT NULL,
    due TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (schedule, due),
    FOREIGN KEY (schedule, due) REFERENCES schedule_periods(schedule, due) ON DELETE CASCADE,
    FOREIGN KEY (schedule, version) REFERENCES schedule_rule_versions(schedule, version)
  ) STRICT;

  CREATE TRIGGER assign_period_version AFTER INSERT ON schedule_periods BEGIN
    INSERT INTO schedule_period_versions VALUES (
      NEW.schedule,
      NEW.due,
      (
        SELECT version FROM schedule_rule_versions
        WHERE schedule = NEW.schedule AND starts <= NEW.due
          AND (ends IS NULL OR ends > NEW.due)
        ORDER BY version DESC LIMIT 1
      )
    );
  END;

  CREATE TABLE schedule_replaced_periods (
    schedule TEXT NOT NULL,
    due TEXT NOT NULL,
    version INTEGER NOT NULL,
    timer TEXT REFERENCES timers(id),
    prior_state TEXT NOT NULL,
    exception TEXT,
    effective TEXT,
    replaced_by INTEGER NOT NULL,
    PRIMARY KEY (schedule, due, version),
    FOREIGN KEY (schedule, version) REFERENCES schedule_rule_versions(schedule, version),
    FOREIGN KEY (schedule, replaced_by) REFERENCES schedule_rule_versions(schedule, version)
  ) STRICT;

  CREATE TABLE schedule_catch_up (
    schedule TEXT PRIMARY KEY REFERENCES schedule_rules(schedule),
    policy TEXT NOT NULL CHECK (policy IN ('latest', 'each', 'same_day'))
  ) STRICT;

  CREATE TABLE schedule_missed_periods (
    schedule TEXT NOT NULL,
    due TEXT NOT NULL,
    reason TEXT NOT NULL,
    recognized_at TEXT NOT NULL,
    PRIMARY KEY (schedule, due),
    FOREIGN KEY (schedule, due) REFERENCES schedule_periods(schedule, due) ON DELETE CASCADE
  ) STRICT;

  CREATE TABLE schedule_reminder_conditions (
    action TEXT PRIMARY KEY REFERENCES schedule_checks(action),
    condition TEXT NOT NULL CHECK (condition IN ('always', 'if_incomplete'))
  ) STRICT;

  CREATE TABLE schedule_work (
    action TEXT PRIMARY KEY REFERENCES schedule_actions(id),
    material TEXT,
    baseline BLOB
  ) STRICT;

  CREATE TABLE schedule_work_periods (
    action TEXT NOT NULL REFERENCES schedule_work(action),
    period TEXT NOT NULL,
    event TEXT NOT NULL UNIQUE REFERENCES events(id),
    observation TEXT,
    snapshot BLOB,
    PRIMARY KEY (action, period)
  ) STRICT;

  CREATE TABLE schedule_start_offsets (
    action TEXT PRIMARY KEY REFERENCES schedule_checks(action),
    minutes_before INTEGER NOT NULL CHECK (minutes_before >= 0)
  ) STRICT;

  CREATE TABLE schedule_reminder_expiry (
    action TEXT PRIMARY KEY REFERENCES schedule_checks(action),
    at_start INTEGER NOT NULL CHECK (at_start IN (0, 1)),
    expires_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE schedule_period_items (
    schedule TEXT NOT NULL,
    due TEXT NOT NULL,
    completion TEXT NOT NULL CHECK (completion IN ('open', 'done', 'skipped')),
    PRIMARY KEY (schedule, due),
    FOREIGN KEY (schedule, due) REFERENCES schedule_periods ON DELETE CASCADE
  ) STRICT;

  CREATE TRIGGER register_period_item AFTER INSERT ON schedule_periods BEGIN
    INSERT INTO schedule_period_items VALUES (NEW.schedule, NEW.due, 'open');
  END;

  CREATE TABLE schedule_action_rules (
    action TEXT PRIMARY KEY REFERENCES schedule_actions,
    schedule TEXT NOT NULL REFERENCES schedule_rules,
    local_time TEXT,
    condition TEXT NOT NULL CHECK (condition IN ('always', 'if_incomplete')),
    file TEXT
  ) STRICT;

  CREATE TABLE schedule_action_runs (
    schedule TEXT NOT NULL,
    due TEXT NOT NULL,
    action TEXT NOT NULL REFERENCES schedule_action_rules,
    at TEXT NOT NULL,
    timer TEXT UNIQUE REFERENCES timers(id),
    notice TEXT UNIQUE REFERENCES events(id),
    state TEXT NOT NULL CHECK (state IN ('scheduled', 'paused', 'queued', 'silent', 'cancelled', 'skipped')),
    reason TEXT,
    PRIMARY KEY (schedule, due, action),
    FOREIGN KEY (schedule, due) REFERENCES schedule_periods ON DELETE CASCADE
  ) STRICT;

  CREATE TABLE schedule_manual_ends (
    schedule TEXT PRIMARY KEY REFERENCES schedules(id)
  ) STRICT;
`

export function initCalendarSchema(db: DatabaseSync) {
  db.exec(CALENDAR_SCHEMA)
  ensureScheduleModes(db)
}

/** Additive compatibility table for existing v1 databases; history stays intact. */
export function ensureScheduleModes(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS schedule_modes (
  schedule TEXT PRIMARY KEY REFERENCES schedules(id),
  mode TEXT NOT NULL CHECK (mode IN ('once','recurring'))
) STRICT`)
}
