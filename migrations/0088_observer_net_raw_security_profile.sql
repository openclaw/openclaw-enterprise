CREATE OR REPLACE FUNCTION occ.observer_invocation_plan_is_valid(plan jsonb, qualification jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    occ.observer_invocation_qualification_is_valid(qualification)
    AND jsonb_typeof(plan) = 'object'
    AND plan ?& ARRAY[
      'qualificationId', 'backendVersion', 'image', 'observationScope',
      'limits', 'cancellation', 'evidenceDestination', 'cleanupPolicy',
      'securityProfile'
    ]
    AND plan - ARRAY[
      'qualificationId', 'backendVersion', 'image', 'observationScope',
      'limits', 'cancellation', 'evidenceDestination', 'cleanupPolicy',
      'securityProfile'
    ] = '{}'::jsonb
    AND jsonb_typeof(plan->'qualificationId') = 'string'
    AND plan->>'qualificationId' = qualification->>'qualificationId'
    AND jsonb_typeof(plan->'backendVersion') = 'string'
    AND char_length(plan->>'backendVersion') BETWEEN 1 AND 512
    AND plan->>'backendVersion' ~ '^[A-Za-z0-9._~:@/-]+$'
    AND plan->>'backendVersion' = qualification->>'backendVersion'
    AND jsonb_typeof(plan->'image') = 'object'
    AND (plan->'image') ?& ARRAY['reference', 'digest', 'qualificationId']
    AND (plan->'image') - ARRAY['reference', 'digest', 'qualificationId'] = '{}'::jsonb
    AND jsonb_typeof(plan #> '{image,reference}') = 'string'
    AND char_length(plan #>> '{image,reference}') BETWEEN 1 AND 512
    AND (plan #>> '{image,reference}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND jsonb_typeof(plan #> '{image,digest}') = 'string'
    AND (plan #>> '{image,digest}') ~ '^sha256:[a-f0-9]{64}$'
    AND right(plan #>> '{image,reference}', char_length(plan #>> '{image,digest}') + 1)
      = '@' || (plan #>> '{image,digest}')
    AND jsonb_typeof(plan #> '{image,qualificationId}') = 'string'
    AND char_length(plan #>> '{image,qualificationId}') BETWEEN 1 AND 512
    AND (plan #>> '{image,qualificationId}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND plan #>> '{image,qualificationId}' = qualification->>'imageQualificationId'
    AND jsonb_typeof(plan->'observationScope') = 'object'
    AND (plan->'observationScope') ?& ARRAY['kind', 'interfaceName', 'filterIdentity']
    AND (plan->'observationScope') - ARRAY['kind', 'interfaceName', 'filterIdentity'] = '{}'::jsonb
    AND plan #>> '{observationScope,kind}' = 'dns'
    AND jsonb_typeof(plan #> '{observationScope,interfaceName}') = 'string'
    AND char_length(plan #>> '{observationScope,interfaceName}') BETWEEN 1 AND 64
    AND (plan #>> '{observationScope,interfaceName}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND jsonb_typeof(plan #> '{observationScope,filterIdentity}') = 'string'
    AND char_length(plan #>> '{observationScope,filterIdentity}') BETWEEN 1 AND 512
    AND (plan #>> '{observationScope,filterIdentity}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND jsonb_typeof(plan->'limits') = 'object'
    AND (plan->'limits') ?& ARRAY[
      'maximumDurationMs', 'maximumCapturedRecords', 'maximumEncodedOutputBytes'
    ]
    AND (plan->'limits') - ARRAY[
      'maximumDurationMs', 'maximumCapturedRecords', 'maximumEncodedOutputBytes'
    ] = '{}'::jsonb
    AND jsonb_typeof(plan #> '{limits,maximumDurationMs}') = 'number'
    AND (plan #>> '{limits,maximumDurationMs}') ~ '^[1-9][0-9]{0,15}$'
    AND (plan #>> '{limits,maximumDurationMs}')::numeric
      <= (qualification->>'maximumDurationMs')::numeric
    AND jsonb_typeof(plan #> '{limits,maximumCapturedRecords}') = 'number'
    AND (plan #>> '{limits,maximumCapturedRecords}') ~ '^[1-9][0-9]{0,15}$'
    AND (plan #>> '{limits,maximumCapturedRecords}')::numeric
      <= (qualification->>'maximumCapturedRecords')::numeric
    AND jsonb_typeof(plan #> '{limits,maximumEncodedOutputBytes}') = 'number'
    AND (plan #>> '{limits,maximumEncodedOutputBytes}') ~ '^[1-9][0-9]{0,15}$'
    AND (plan #>> '{limits,maximumEncodedOutputBytes}')::numeric
      <= (qualification->>'maximumEncodedOutputBytes')::numeric
    AND jsonb_typeof(plan->'cancellation') = 'object'
    AND (plan->'cancellation') ?& ARRAY['kind', 'gracePeriodMs']
    AND (plan->'cancellation') - ARRAY['kind', 'gracePeriodMs'] = '{}'::jsonb
    AND plan #>> '{cancellation,kind}' = 'claim_abort'
    AND jsonb_typeof(plan #> '{cancellation,gracePeriodMs}') = 'number'
    AND (plan #>> '{cancellation,gracePeriodMs}') ~ '^[1-9][0-9]{0,15}$'
    AND (plan #>> '{cancellation,gracePeriodMs}')::numeric
      <= (qualification->>'maximumCancellationGraceMs')::numeric
    AND jsonb_typeof(plan->'evidenceDestination') = 'object'
    AND (plan->'evidenceDestination') ?& ARRAY['contractId', 'destinationId']
    AND (plan->'evidenceDestination') - ARRAY['contractId', 'destinationId'] = '{}'::jsonb
    AND jsonb_typeof(plan #> '{evidenceDestination,contractId}') = 'string'
    AND char_length(plan #>> '{evidenceDestination,contractId}') BETWEEN 1 AND 512
    AND (plan #>> '{evidenceDestination,contractId}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND plan #>> '{evidenceDestination,contractId}' = qualification->>'evidenceContractId'
    AND jsonb_typeof(plan #> '{evidenceDestination,destinationId}') = 'string'
    AND char_length(plan #>> '{evidenceDestination,destinationId}') BETWEEN 1 AND 512
    AND (plan #>> '{evidenceDestination,destinationId}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND plan->>'cleanupPolicy' = 'observer_first'
    AND jsonb_typeof(plan->'securityProfile') = 'object'
    AND (plan->'securityProfile') ?& ARRAY['profileId', 'capabilities', 'privileged']
    AND (plan->'securityProfile') - ARRAY['profileId', 'capabilities', 'privileged'] = '{}'::jsonb
    AND jsonb_typeof(plan #> '{securityProfile,profileId}') = 'string'
    AND char_length(plan #>> '{securityProfile,profileId}') BETWEEN 1 AND 512
    AND (plan #>> '{securityProfile,profileId}') ~ '^[A-Za-z0-9._~:@/-]+$'
    AND plan #>> '{securityProfile,profileId}' = qualification->>'securityProfileId'
    AND plan #> '{securityProfile,capabilities}' = '["NET_RAW"]'::jsonb
    AND plan #> '{securityProfile,privileged}' = 'false'::jsonb,
    false
  );
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.observer_invocation_plan_is_valid(jsonb, jsonb) TO occ_app;
