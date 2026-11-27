-- The history import can insert missing UUIDs, but never update an existing UUID.
-- A mixed group still uses the existing transactional protocol for regular changes.
CREATE FUNCTION public.apply_sync_bootstrap_group(p_user_id uuid, p_bootstrap jsonb, p_changes jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  owner_id uuid := auth.uid();
  mutation jsonb;
  payload jsonb;
  relation text;
  entity_id uuid;
  refs jsonb;
  ref jsonb;
  ref_table text;
  ref_id uuid;
  parent_row jsonb;
  remote_row jsonb;
  proof jsonb;
  excluded jsonb := '{}'::jsonb;
  receipts jsonb := '[]'::jsonb;
  regular_receipts jsonb := '[]'::jsonb;
  contains_tombstone boolean := false;
BEGIN
  IF owner_id IS NULL OR p_user_id IS DISTINCT FROM owner_id THEN
    RAISE EXCEPTION 'Bootstrap identity mismatch' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_bootstrap) IS DISTINCT FROM 'array' OR jsonb_array_length(p_bootstrap) = 0
    OR jsonb_typeof(p_changes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid bootstrap group' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_bootstrap || p_changes) AS m(value)
    GROUP BY value->>'table', (value->>'id')::uuid HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate bootstrap entity' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(owner_id::text, 0));

  FOR mutation IN SELECT value FROM jsonb_array_elements(p_bootstrap) LOOP
    relation := mutation->>'table';
    entity_id := (mutation->>'id')::uuid;
    payload := mutation->'row';
    IF relation IS NULL OR relation NOT IN ('exercises', 'workouts', 'workout_exercises',
      'workout_sessions', 'session_exercises', 'session_sets') OR entity_id IS NULL
      OR jsonb_typeof(payload) IS DISTINCT FROM 'object' OR (payload->>'id')::uuid IS DISTINCT FROM entity_id
      OR NOT payload ? 'deleted_at' OR payload->>'deleted_at' IS NOT NULL
      OR (relation = 'exercises' AND (payload->>'is_custom')::boolean IS DISTINCT FROM true) THEN
      RAISE EXCEPTION 'Invalid bootstrap row' USING ERRCODE = '22023';
    END IF;
    IF (payload->>'user_id')::uuid IS DISTINCT FROM owner_id THEN
      RAISE EXCEPTION 'Invalid bootstrap owner' USING ERRCODE = '42501';
    END IF;

    EXECUTE format('SELECT to_jsonb(t) FROM public.%I AS t WHERE id = $1 AND user_id = $2 FOR SHARE', relation)
      INTO remote_row USING entity_id, owner_id;
    IF remote_row IS NOT NULL THEN
      contains_tombstone := contains_tombstone OR remote_row->>'deleted_at' IS NOT NULL;
      receipts := receipts || jsonb_build_array(jsonb_build_object('table', relation, 'row', remote_row));
      CONTINUE;
    END IF;
    refs := CASE relation
      WHEN 'workout_exercises' THEN jsonb_build_array(
        jsonb_build_object('table', 'workouts', 'id', payload->>'workout_id'),
        jsonb_build_object('table', 'exercises', 'id', payload->>'exercise_id'))
      WHEN 'workout_sessions' THEN jsonb_build_array(
        jsonb_build_object('table', 'workouts', 'id', payload->>'workout_id', 'optional', 'workout_id'))
      WHEN 'session_exercises' THEN jsonb_build_array(
        jsonb_build_object('table', 'workout_sessions', 'id', payload->>'session_id'),
        jsonb_build_object('table', 'exercises', 'id', payload->>'exercise_id', 'optional', 'exercise_id'))
      WHEN 'session_sets' THEN jsonb_build_array(
        jsonb_build_object('table', 'session_exercises', 'id', payload->>'session_exercise_id'),
        jsonb_build_object('table', 'workout_sessions', 'id', (
          SELECT se.session_id FROM public.session_exercises AS se
          WHERE se.id = (payload->>'session_exercise_id')::uuid AND se.user_id = owner_id
        )))
      ELSE '[]'::jsonb
    END;
    proof := NULL;
    FOR ref IN SELECT value FROM jsonb_array_elements(refs) LOOP
      ref_table := ref->>'table';
      ref_id := (ref->>'id')::uuid;
      IF ref_id IS NULL AND ref ? 'optional' THEN CONTINUE; END IF;
      EXECUTE format('SELECT to_jsonb(t) FROM public.%I AS t WHERE id = $1 AND user_id = $2 FOR SHARE', ref_table)
        INTO parent_row USING ref_id, owner_id;
      IF parent_row IS NULL AND ref_table = 'exercises' THEN
        SELECT to_jsonb(e) INTO parent_row FROM public.exercises AS e
          WHERE e.id = ref_id AND e.user_id IS NULL AND NOT e.is_custom;
      END IF;
      IF parent_row IS NULL THEN
        proof := excluded->(ref_table || ':' || ref_id::text);
        IF proof IS NULL THEN
          RAISE EXCEPTION 'Bootstrap reference is unavailable' USING ERRCODE = '23503';
        END IF;
        EXIT;
      END IF;
      IF parent_row->>'deleted_at' IS NOT NULL THEN
        IF ref ? 'optional' THEN
          payload := jsonb_set(payload, ARRAY[ref->>'optional'], 'null');
        ELSE
          proof := jsonb_build_object('table', ref_table, 'row', parent_row);
          EXIT;
        END IF;
      END IF;
    END LOOP;

    IF proof IS NOT NULL THEN
      contains_tombstone := true;
      excluded := excluded || jsonb_build_object(relation || ':' || entity_id::text, proof);
      receipts := receipts || jsonb_build_array(proof);
      CONTINUE;
    END IF;

    IF coalesce((mutation->>'known_deleted')::boolean, false) THEN
      RAISE EXCEPTION 'Known tombstone is no longer available for verification' USING ERRCODE = '23514';
    END IF;
    EXECUTE format('INSERT INTO public.%1$I SELECT (jsonb_populate_record(NULL::public.%1$I, $1)).*
      ON CONFLICT (id) DO NOTHING', relation) USING payload;
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I AS t WHERE id = $1 AND user_id = $2 FOR SHARE', relation)
      INTO remote_row USING entity_id, owner_id;
    IF remote_row IS NULL THEN
      RAISE EXCEPTION 'Bootstrap UUID is unavailable for this owner' USING ERRCODE = '23505';
    END IF;
    contains_tombstone := contains_tombstone OR remote_row->>'deleted_at' IS NOT NULL;
    receipts := receipts || jsonb_build_array(jsonb_build_object('table', relation, 'row', remote_row));
  END LOOP;

  IF jsonb_array_length(p_changes) > 0 THEN
    -- Do not replay regular writes into a group whose bootstrap found a deletion.
    IF contains_tombstone THEN
      RAISE EXCEPTION 'Bootstrap tombstone conflicts with regular changes' USING ERRCODE = '23514';
    END IF;
    regular_receipts := public.apply_sync_group(owner_id, p_changes);
  END IF;
  RETURN jsonb_build_object('bootstrap', receipts, 'changes', regular_receipts);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sync_bootstrap_group(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sync_bootstrap_group(uuid, jsonb, jsonb) TO authenticated;
