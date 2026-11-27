-- Authenticated clients delete through tombstones. Administrative account
-- lifecycle and migrations keep their own privileges.
REVOKE DELETE, TRUNCATE ON public.exercises, public.workouts, public.workout_exercises,
  public.workout_sessions, public.session_exercises, public.session_sets FROM PUBLIC, anon, authenticated;
DROP POLICY delete_own ON public.exercises;
DROP POLICY delete_own ON public.workouts;
DROP POLICY delete_own ON public.workout_exercises;
DROP POLICY delete_own ON public.workout_sessions;
DROP POLICY delete_own ON public.session_exercises;
DROP POLICY delete_own ON public.session_sets;

CREATE FUNCTION public.apply_sync_group(p_user_id uuid, p_mutations jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  owner_id uuid := auth.uid();
  mutation jsonb;
  payload jsonb;
  entity_id uuid;
  relation text;
  parent_id uuid;
  fields text[];
  field_list text;
  assignments text;
  changed_fields text;
  stored_fields text;
  receipt jsonb;
  affected integer;
  results jsonb := '[]'::jsonb;
BEGIN
  IF owner_id IS NULL OR p_user_id IS DISTINCT FROM owner_id THEN
    RAISE EXCEPTION 'Sync identity mismatch' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_mutations) IS DISTINCT FROM 'array' OR jsonb_array_length(p_mutations) = 0 THEN
    RAISE EXCEPTION 'Invalid sync group' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_mutations) AS e(value)
    GROUP BY value->>'table', (value->>'id')::uuid HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate sync entity' USING ERRCODE = '22023';
  END IF;

  -- Serialize groups from different devices for the same account.
  PERFORM pg_advisory_xact_lock(hashtextextended(owner_id::text, 0));

  FOR mutation IN SELECT value FROM jsonb_array_elements(p_mutations) LOOP
    relation := mutation->>'table';
    entity_id := (mutation->>'id')::uuid;
    payload := mutation->'row';
    IF relation IS NULL OR relation NOT IN ('exercises', 'workouts', 'workout_exercises',
      'workout_sessions', 'session_exercises', 'session_sets') OR entity_id IS NULL
      OR payload IS NULL OR jsonb_typeof(payload) NOT IN ('object', 'null') THEN
      RAISE EXCEPTION 'Invalid sync mutation' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(payload) = 'object' THEN
      IF (payload->>'user_id')::uuid IS DISTINCT FROM owner_id THEN
        RAISE EXCEPTION 'Invalid sync owner' USING ERRCODE = '42501';
      END IF;
      IF (payload->>'id')::uuid IS DISTINCT FROM entity_id
        OR NOT payload ? 'deleted_at' OR payload->>'deleted_at' IS NOT NULL
        OR (relation = 'exercises' AND (payload->>'is_custom')::boolean IS DISTINCT FROM true) THEN
        RAISE EXCEPTION 'Invalid live row' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  -- Only association rows move. They have no dependent tombstone triggers.
  -- Temporary tombstones free both partial unique indexes inside this call.
  UPDATE public.workout_exercises AS w SET deleted_at = clock_timestamp()
    FROM jsonb_array_elements(p_mutations) AS m(value)
    WHERE m.value->>'table' = 'workout_exercises' AND w.user_id = owner_id
      AND w.id = (m.value->>'id')::uuid AND w.deleted_at IS NULL
      AND jsonb_typeof(m.value->'row') = 'object'
      AND w.position IS DISTINCT FROM (m.value->'row'->>'position')::integer;

  -- The client orders deletes child-first and live rows parent-first.
  FOR mutation IN SELECT value FROM jsonb_array_elements(p_mutations) LOOP
    relation := mutation->>'table';
    entity_id := (mutation->>'id')::uuid;
    payload := mutation->'row';
    IF jsonb_typeof(payload) = 'null' THEN
      IF relation = 'exercises' AND EXISTS (
        SELECT 1 FROM public.workout_exercises
         WHERE user_id = owner_id AND exercise_id = entity_id AND deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Exercise is in use by a live workout' USING ERRCODE = '23503';
      END IF;
      EXECUTE format('UPDATE public.%I SET deleted_at = clock_timestamp()
        WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', relation) USING entity_id, owner_id;
      CONTINUE;
    END IF;

    CASE relation
      WHEN 'exercises' THEN
        fields := ARRAY['name','normalized_name','muscle_group','equipment','image_uri','is_custom'];
      WHEN 'workouts' THEN
        fields := ARRAY['name','description'];
      WHEN 'workout_exercises' THEN
        fields := ARRAY['workout_id','exercise_id','position','sets','reps_min','reps_max','rest_seconds'];
        parent_id := (payload->>'workout_id')::uuid;
        IF NOT EXISTS (SELECT 1 FROM public.workouts WHERE id = parent_id AND user_id = owner_id AND deleted_at IS NULL)
          OR NOT EXISTS (SELECT 1 FROM public.exercises WHERE id = (payload->>'exercise_id')::uuid AND deleted_at IS NULL) THEN
          RAISE EXCEPTION 'Workout association requires live references' USING ERRCODE = '23503';
        END IF;
        IF EXISTS (SELECT 1 FROM public.workout_exercises
          WHERE id = entity_id AND user_id = owner_id AND (
            workout_id IS DISTINCT FROM parent_id OR exercise_id IS DISTINCT FROM (payload->>'exercise_id')::uuid
          )) THEN
          RAISE EXCEPTION 'Workout association references are immutable' USING ERRCODE = '23514';
        END IF;
      WHEN 'workout_sessions' THEN
        fields := ARRAY['workout_id','workout_name','started_at','finished_at','status'];
      WHEN 'session_exercises' THEN
        fields := ARRAY['session_id','exercise_id','exercise_name','position','planned_sets',
          'planned_reps_min','planned_reps_max','planned_rest_seconds'];
        parent_id := (payload->>'session_id')::uuid;
        IF NOT EXISTS (SELECT 1 FROM public.workout_sessions WHERE id = parent_id AND user_id = owner_id AND deleted_at IS NULL) THEN
          RAISE EXCEPTION 'Session exercise requires a live session' USING ERRCODE = '23503';
        END IF;
        IF EXISTS (SELECT 1 FROM public.session_exercises
          WHERE id = entity_id AND user_id = owner_id AND session_id IS DISTINCT FROM parent_id) THEN
          RAISE EXCEPTION 'Session exercise parent is immutable' USING ERRCODE = '23514';
        END IF;
      WHEN 'session_sets' THEN
        fields := ARRAY['session_exercise_id','set_number','weight','reps','completed'];
        parent_id := (payload->>'session_exercise_id')::uuid;
        IF NOT EXISTS (
          SELECT 1 FROM public.session_exercises AS se
          JOIN public.workout_sessions AS ws ON ws.id = se.session_id AND ws.user_id = se.user_id
          WHERE se.id = parent_id AND se.user_id = owner_id AND se.deleted_at IS NULL AND ws.deleted_at IS NULL
        ) THEN
          RAISE EXCEPTION 'Session set requires a live session exercise' USING ERRCODE = '23503';
        END IF;
        IF EXISTS (SELECT 1 FROM public.session_sets
          WHERE id = entity_id AND user_id = owner_id AND session_exercise_id IS DISTINCT FROM parent_id) THEN
          RAISE EXCEPTION 'Session set parent is immutable' USING ERRCODE = '23514';
        END IF;
    END CASE;

    fields := array_append(fields, 'deleted_at');
    IF NOT payload ?& fields OR NOT payload ? 'created_at' THEN
      RAISE EXCEPTION 'Sync payload is missing fields' USING ERRCODE = '22023';
    END IF;
    SELECT string_agg(format('%I', field), ', '),
           string_agg(format('%1$I = EXCLUDED.%1$I', field), ', '),
           string_agg(format('EXCLUDED.%I', field), ', '),
           string_agg(format('stored.%I', field), ', ')
      INTO field_list, assignments, changed_fields, stored_fields FROM unnest(fields) AS field;
    EXECUTE format('INSERT INTO public.%1$I AS stored (id, user_id, created_at, %2$s)
      SELECT id, user_id, created_at, %2$s FROM jsonb_populate_record(NULL::public.%1$I, $1)
      ON CONFLICT (id) DO UPDATE SET %3$s
      WHERE stored.user_id = EXCLUDED.user_id AND ROW(%4$s) IS DISTINCT FROM ROW(%5$s)',
      relation, field_list, assignments, changed_fields, stored_fields) USING payload;
  END LOOP;

  -- Read all acknowledgements after the full group, including cascades.
  FOR mutation IN SELECT value FROM jsonb_array_elements(p_mutations) LOOP
    relation := mutation->>'table';
    entity_id := (mutation->>'id')::uuid;
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I AS t WHERE id = $1 AND user_id = $2',
      relation) INTO receipt USING entity_id, owner_id;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF jsonb_typeof(mutation->'row') = 'object' AND (affected <> 1 OR receipt->>'deleted_at' IS NOT NULL) THEN
      RAISE EXCEPTION 'Sync upsert was not applied to a live owned row' USING ERRCODE = '23505';
    END IF;
    results := results || jsonb_build_array(receipt);
  END LOOP;
  RETURN results;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sync_group(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sync_group(uuid, jsonb) TO authenticated;
