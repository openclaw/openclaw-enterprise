CREATE OR REPLACE FUNCTION occ.observer_invocation_progress_is_valid(progress jsonb, plan jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
BEGIN
  IF jsonb_typeof(progress) IS DISTINCT FROM 'object'
    OR progress - ARRAY['observerAbsence', 'targetResolution', 'observerCreateDispatch', 'observer', 'readiness', 'observationExhaustion', 'terminal', 'cleanup', 'retryResume']
      <> '{}'::jsonb
  THEN
    RETURN false;
  END IF;

  IF progress ? 'retryResume' THEN
 IF jsonb_typeof(progress->'retryResume') IS DISTINCT FROM 'object'
 OR NOT (progress->'retryResume') ?& ARRAY['failedPhase', 'resumeFrom']
 OR (progress->'retryResume') - ARRAY['failedPhase', 'resumeFrom'] <> '{}'::jsonb
 OR progress #>> '{retryResume,failedPhase}' NOT IN ('admitted', 'target_resolved', 'observer_created', 'ready', 'terminal', 'cleanup')
 OR progress #>> '{retryResume,resumeFrom}' NOT IN ('target_resolution', 'observer_creation_reconciliation', 'cleanup')
 OR (progress #>> '{retryResume,resumeFrom}' = 'target_resolution' AND NOT (progress ? 'cleanup' OR progress ? 'observerAbsence'))
 OR (progress #>> '{retryResume,resumeFrom}' = 'observer_creation_reconciliation' AND (progress #>> '{retryResume,failedPhase}' <> 'observer_created' OR NOT progress ? 'observerCreateDispatch' OR progress ? 'observer'))
 OR (progress #>> '{retryResume,resumeFrom}' = 'cleanup' AND progress #>> '{retryResume,failedPhase}' <> 'cleanup')
 THEN
 RETURN false;
 END IF;
 END IF;

 IF progress ? 'observerAbsence' THEN
    IF (occ.observer_absence_evidence_is_valid(progress->'observerAbsence')) IS DISTINCT FROM true
      OR progress ?| ARRAY['observer', 'readiness', 'terminal', 'cleanup']
    THEN
      RETURN false;
    END IF;
  END IF;

  IF progress ? 'targetResolution'
    AND (occ.observer_target_resolution_is_valid(progress->'targetResolution')) IS DISTINCT FROM true
  THEN
    RETURN false;
  END IF;

  IF progress ? 'observerCreateDispatch' THEN
  IF NOT progress ? 'targetResolution'
  OR progress ? 'observerAbsence'
  OR (occ.observer_create_dispatch_evidence_is_valid(progress->'observerCreateDispatch')) IS DISTINCT FROM true
  THEN
   RETURN false;
  END IF;
 END IF;

 IF progress ? 'observer' THEN
    IF NOT progress ? 'targetResolution'
      OR (occ.observer_container_evidence_is_valid(progress->'observer')) IS DISTINCT FROM true
    THEN
      RETURN false;
    END IF;
  END IF;

  IF progress ? 'readiness' THEN
    IF NOT progress ? 'targetResolution'
      OR NOT progress ? 'observer'
      OR (occ.observer_readiness_evidence_is_valid(progress->'readiness', plan, progress)) IS DISTINCT FROM true
    THEN
      RETURN false;
    END IF;
  END IF;

 IF progress ? 'observationExhaustion' THEN
 IF jsonb_typeof(progress->'observationExhaustion') IS DISTINCT FROM 'object'
 OR NOT (progress->'observationExhaustion') ?& ARRAY['reason', 'exhaustedAt']
 OR (progress->'observationExhaustion') - ARRAY['reason', 'exhaustedAt'] <> '{}'::jsonb
 OR progress #>> '{observationExhaustion,reason}' <> 'attempts_exhausted'
 OR jsonb_typeof(progress #> '{observationExhaustion,exhaustedAt}') IS DISTINCT FROM 'string'
 OR (occ.observer_invocation_timestamp_is_valid(progress #>> '{observationExhaustion,exhaustedAt}')) IS DISTINCT FROM true
 OR NOT progress ? 'targetResolution'
 OR NOT progress ? 'observer'
 OR NOT progress ? 'readiness'
 OR progress ? 'observerAbsence'
 OR progress ? 'terminal'
 THEN
 RETURN false;
 END IF;
 END IF;

  IF progress ? 'terminal' THEN
    IF NOT progress ? 'observer'
      OR (occ.observer_terminal_evidence_is_valid(progress->'terminal', plan)) IS DISTINCT FROM true
    THEN
      RETURN false;
    END IF;
  END IF;

  IF progress ? 'cleanup' THEN
 IF NOT (progress ? 'terminal' OR progress ? 'observationExhaustion')
      OR (occ.observer_cleanup_evidence_is_valid(progress->'cleanup', plan)) IS DISTINCT FROM true
    THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END;
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.observer_invocation_progress_is_valid(jsonb, jsonb) TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.observer_invocations
DROP CONSTRAINT observer_invocation_phase_progress_valid,
ADD CONSTRAINT observer_invocation_phase_progress_valid CHECK (
 CASE completed_phase
 WHEN 'admitted' THEN progress = '{}'::jsonb
 WHEN 'target_resolved' THEN progress ? 'targetResolution'
 AND NOT progress ?| ARRAY['observer', 'readiness', 'terminal', 'cleanup']
 WHEN 'observer_created' THEN progress ?& ARRAY['targetResolution', 'observer']
 AND NOT progress ?| ARRAY['readiness', 'terminal', 'cleanup']
 WHEN 'ready' THEN progress ?& ARRAY['targetResolution', 'observer', 'readiness']
 AND NOT progress ?| ARRAY['terminal', 'cleanup']
 WHEN 'terminal' THEN progress ? 'terminal' AND NOT progress ? 'cleanup'
 WHEN 'cleanup' THEN progress ? 'observerAbsence'
 OR progress ?& ARRAY['terminal', 'cleanup']
 OR progress ?& ARRAY['observationExhaustion', 'cleanup']
 ELSE false
 END
);
--> statement-breakpoint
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
ALTER TABLE occ.observer_invocations
DROP CONSTRAINT observer_invocation_terminal_outcome_valid,
ADD CONSTRAINT observer_invocation_terminal_outcome_valid CHECK (
 completed_phase <> 'cleanup'
 OR (status = 'running' AND progress ? 'retryResume'
 AND (progress ? 'observerAbsence' OR progress ? 'cleanup'))
 OR (progress ? 'observationExhaustion' AND progress ? 'cleanup'
 AND NOT progress ? 'terminal' AND status = 'failed')
 OR (progress ? 'observerAbsence' AND status IN ('failed', 'cancelled'))
 OR (NOT progress ? 'observerAbsence'
 AND status = 'succeeded'
 AND progress #>> '{terminal,stopOutcome}' = 'succeeded')
 OR (NOT progress ? 'observerAbsence'
 AND status = 'cancelled'
 AND progress #>> '{terminal,stopOutcome}' = 'cancelled')
 OR (NOT progress ? 'observerAbsence'
 AND status = 'failed'
 AND progress #>> '{terminal,stopOutcome}' IN ('failed', 'timed_out'))
);
