// Recreate the pre-scheduler shape before exercising older incremental migrations.
export function restoreV5Schema(db) {
  db.exec(`DROP TABLE IF EXISTS schedule_file_deliveries; DROP TABLE IF EXISTS schedule_observations; DROP TABLE IF EXISTS schedule_checks; DROP TABLE schedule_changes; DROP TABLE schedule_actions; DROP TABLE schedule_occurrences; DROP TABLE schedules;
    DROP TABLE task_checkpoint_requests; DROP TABLE task_reviews; DROP TABLE task_notifications; DROP TABLE task_progress; DROP TABLE task_state;
    DROP TABLE task_seals; DROP INDEX task_runs; DROP INDEX active_run;
    ALTER TABLE runs DROP COLUMN response_failure;
    ALTER TABLE runs DROP COLUMN task_id;
    CREATE UNIQUE INDEX active_run ON runs(bot_id) WHERE status IN ('claimed','running');
    DROP TABLE work_observations; DROP TABLE work_turns; DROP TABLE foreground_actions; DROP TABLE response_operations; DROP TABLE IF EXISTS immediate_responses; DROP TABLE scheduler_agent_source;
    ALTER TABLE harness_inputs RENAME TO v6_inputs;
    CREATE TABLE harness_inputs(event_id TEXT PRIMARY KEY REFERENCES events(id)) STRICT;
    INSERT INTO harness_inputs SELECT event_id FROM v6_inputs;
    DROP TABLE v6_inputs;
    ALTER TABLE run_events DROP COLUMN dispatch_mode;
    ALTER TABLE run_events DROP COLUMN dispatch_value;
    ALTER TABLE run_events DROP COLUMN eligible_at;
    ALTER TABLE run_events DROP COLUMN window_id;
    PRAGMA user_version=5;`)
}
