ALTER TABLE occ.observer_invocations
DROP CONSTRAINT observer_invocation_status_phase_valid,
ADD CONSTRAINT observer_invocation_status_phase_valid CHECK (
  (completed_phase = 'admitted' AND status IN ('queued', 'failed'))
  OR (completed_phase IN ('target_resolved', 'observer_created', 'ready', 'terminal')
  AND status IN ('queued', 'running'))
  OR (completed_phase = 'cleanup' AND status IN ('succeeded', 'failed', 'cancelled'))
  OR (completed_phase = 'cleanup' AND status = 'running'
  AND progress #>> '{retryResume,resumeFrom}' IN ('target_resolution', 'cleanup'))
);
--> statement-breakpoint
