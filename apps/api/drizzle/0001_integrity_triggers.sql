-- Integrity rules that a table definition cannot express: member hierarchy consistency,
-- leaf-only intersections, the maintained is_leaf flag, worksheet references and the version
-- rows. They raise check_violation (SQLSTATE 23514) so callers can map them to 4xx errors.
-- Written by hand: `drizzle-kit generate` does not manage functions or triggers.

CREATE OR REPLACE FUNCTION demandpro_member_before_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  dimension_kind text;
  parent_depth integer;
  own_depth integer;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.dimension_id IS DISTINCT FROM OLD.dimension_id THEN
    RAISE EXCEPTION 'a member cannot move to another dimension (member %)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT d.kind INTO dimension_kind FROM dimension d WHERE d.id = NEW.dimension_id;

  -- The system root "All": one per dimension, above level 0, and the only member named ALL.
  IF NEW.parent_id IS NULL AND NEW.code <> 'ALL' THEN
    RAISE EXCEPTION 'member "%" has no parent: only the system root "ALL" may be a root', NEW.code
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.parent_id IS NOT NULL AND NEW.code = 'ALL' THEN
    RAISE EXCEPTION 'the code "ALL" is reserved for the system root'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Period fields belong to time members only.
  IF dimension_kind <> 'time' AND (NEW.start_date IS NOT NULL OR NEW.status IS NOT NULL) THEN
    RAISE EXCEPTION 'member "%": dates and status are only for time members', NEW.code
      USING ERRCODE = 'check_violation';
  END IF;
  IF dimension_kind = 'time' AND NEW.parent_id IS NOT NULL
     AND (NEW.start_date IS NULL OR NEW.status IS NULL) THEN
    RAISE EXCEPTION 'time member "%" needs start_date, end_date and status', NEW.code
      USING ERRCODE = 'check_violation';
  END IF;

  -- A child sits exactly one level below its parent; the root counts as depth -1. Depth grows
  -- along every parent link, so a cycle is impossible.
  IF NEW.parent_id IS NOT NULL THEN
    SELECT COALESCE(l.depth, -1) INTO parent_depth
      FROM member p LEFT JOIN dimension_level l ON l.id = p.level_id
     WHERE p.id = NEW.parent_id;
    SELECT l.depth INTO own_depth FROM dimension_level l WHERE l.id = NEW.level_id;
    IF own_depth IS DISTINCT FROM parent_depth + 1 THEN
      RAISE EXCEPTION 'member "%" is at level depth % but its parent is at depth %',
        NEW.code, own_depth, parent_depth
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.level_id IS DISTINCT FROM OLD.level_id
     AND EXISTS (SELECT 1 FROM member c WHERE c.parent_id = NEW.id) THEN
    RAISE EXCEPTION 'member "%" has children, so its level cannot change', NEW.code
      USING ERRCODE = 'check_violation';
  END IF;

  -- A member that is part of an intersection must stay a leaf.
  IF NEW.parent_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id)
     AND EXISTS (SELECT 1 FROM intersection i WHERE i.member_ids @> ARRAY[NEW.parent_id]) THEN
    RAISE EXCEPTION 'member % is used by intersections and cannot get children', NEW.parent_id
      USING ERRCODE = 'check_violation';
  END IF;

  -- is_leaf is computed, never trusted.
  NEW.is_leaf := NOT EXISTS (SELECT 1 FROM member c WHERE c.parent_id = NEW.id);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER member_before_write
  BEFORE INSERT OR UPDATE ON member
  FOR EACH ROW EXECUTE FUNCTION demandpro_member_before_write();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_member_after_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Recompute is_leaf of the parents whose children changed.
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.parent_id IS NOT NULL THEN
    UPDATE member SET is_leaf = NOT EXISTS (SELECT 1 FROM member c WHERE c.parent_id = member.id)
     WHERE id = NEW.parent_id;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') AND OLD.parent_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.parent_id IS DISTINCT FROM NEW.parent_id) THEN
    UPDATE member SET is_leaf = NOT EXISTS (SELECT 1 FROM member c WHERE c.parent_id = member.id)
     WHERE id = OLD.parent_id;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER member_after_write
  AFTER INSERT OR DELETE OR UPDATE OF parent_id ON member
  FOR EACH ROW EXECUTE FUNCTION demandpro_member_after_write();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_member_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM intersection i WHERE i.member_ids @> ARRAY[OLD.id]) THEN
    RAISE EXCEPTION 'member "%" is used by intersections and cannot be deleted', OLD.code
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER member_before_delete
  BEFORE DELETE ON member
  FOR EACH ROW EXECUTE FUNCTION demandpro_member_before_delete();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_dimension_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'the kind of dimension "%" cannot change', OLD.code
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER dimension_before_update
  BEFORE UPDATE OF kind ON dimension
  FOR EACH ROW EXECUTE FUNCTION demandpro_dimension_before_update();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_dimension_level_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.depth IS DISTINCT FROM OLD.depth OR NEW.dimension_id IS DISTINCT FROM OLD.dimension_id)
     AND EXISTS (SELECT 1 FROM member m WHERE m.level_id = OLD.id) THEN
    RAISE EXCEPTION 'level "%" has members, so its depth cannot change', OLD.name
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER dimension_level_before_update
  BEFORE UPDATE ON dimension_level
  FOR EACH ROW EXECUTE FUNCTION demandpro_dimension_level_before_update();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_cube_dimension_before_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  affected_cube bigint;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM dimension d WHERE d.id = NEW.dimension_id AND d.kind = 'standard') THEN
      RAISE EXCEPTION 'only standard dimensions can be part of a cube: time is implicit (dimension %)',
        NEW.dimension_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- Intersections store members in cube dimension order, so the dimension set is fixed
  -- once a cube has intersections.
  affected_cube := CASE WHEN TG_OP = 'INSERT' THEN NEW.cube_id ELSE OLD.cube_id END;
  IF EXISTS (SELECT 1 FROM intersection i WHERE i.cube_id = affected_cube) THEN
    RAISE EXCEPTION 'cube % has intersections, so its dimensions cannot change', affected_cube
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER cube_dimension_before_write
  BEFORE INSERT OR UPDATE OR DELETE ON cube_dimension
  FOR EACH ROW EXECUTE FUNCTION demandpro_cube_dimension_before_write();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_intersection_before_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  expected integer;
  offending bigint;
BEGIN
  SELECT count(*) INTO expected FROM cube_dimension cd WHERE cd.cube_id = NEW.cube_id;
  IF expected = 0 THEN
    RAISE EXCEPTION 'cube % has no dimensions', NEW.cube_id USING ERRCODE = 'check_violation';
  END IF;
  IF cardinality(NEW.member_ids) <> expected THEN
    RAISE EXCEPTION 'an intersection of cube % needs % members (one per dimension), got %',
      NEW.cube_id, expected, cardinality(NEW.member_ids)
      USING ERRCODE = 'check_violation';
  END IF;

  -- Every member must exist, belong to the cube dimension at its position, and be a leaf.
  SELECT u.member_id INTO offending
    FROM unnest(NEW.member_ids) WITH ORDINALITY AS u(member_id, position)
    LEFT JOIN cube_dimension cd ON cd.cube_id = NEW.cube_id AND cd.position = u.position - 1
    LEFT JOIN member m ON m.id = u.member_id
   WHERE m.id IS NULL
      OR m.dimension_id <> cd.dimension_id
      OR EXISTS (SELECT 1 FROM member c WHERE c.parent_id = m.id)
   ORDER BY u.position
   LIMIT 1;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'intersection member % is not a leaf member of the cube dimension at its position', offending
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER intersection_before_write
  BEFORE INSERT OR UPDATE OF cube_id, member_ids ON intersection
  FOR EACH ROW EXECUTE FUNCTION demandpro_intersection_before_write();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_worksheet_before_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  wanted integer;
  found integer;
BEGIN
  -- Arrays cannot carry foreign keys, so check that every referenced id exists.
  SELECT count(DISTINCT id) INTO wanted
    FROM unnest(NEW.row_dimension_ids || NEW.slicer_dimension_ids) AS id;
  SELECT count(*) INTO found FROM dimension d
   WHERE d.id = ANY (NEW.row_dimension_ids || NEW.slicer_dimension_ids);
  IF wanted <> found THEN
    RAISE EXCEPTION 'worksheet "%" refers to a dimension that does not exist', NEW.name
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF cardinality(NEW.row_dimension_ids) <> (SELECT count(DISTINCT id) FROM unnest(NEW.row_dimension_ids) AS id)
     OR cardinality(NEW.slicer_dimension_ids) <> (SELECT count(DISTINCT id) FROM unnest(NEW.slicer_dimension_ids) AS id) THEN
    RAISE EXCEPTION 'worksheet "%" lists a dimension more than once', NEW.name
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(DISTINCT id) INTO wanted FROM unnest(NEW.measure_ids) AS id;
  SELECT count(*) INTO found FROM measure m WHERE m.id = ANY (NEW.measure_ids);
  IF wanted <> found OR cardinality(NEW.measure_ids) <> wanted THEN
    RAISE EXCEPTION 'worksheet "%" refers to a measure that does not exist or lists one twice', NEW.name
      USING ERRCODE = 'check_violation';
  END IF;

  IF (SELECT count(*) FROM member p JOIN dimension d ON d.id = p.dimension_id AND d.kind = 'time'
       WHERE p.id IN (NEW.horizon_start_period_id, NEW.horizon_end_period_id))
     <> (SELECT count(DISTINCT id) FROM unnest(ARRAY[NEW.horizon_start_period_id, NEW.horizon_end_period_id]) AS id) THEN
    RAISE EXCEPTION 'the horizon of worksheet "%" must use periods of the time dimension', NEW.name
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER worksheet_before_write
  BEFORE INSERT OR UPDATE ON worksheet
  FOR EACH ROW EXECUTE FUNCTION demandpro_worksheet_before_write();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION demandpro_scenario_after_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO scenario_version (scenario_id, version) VALUES (NEW.id, 0);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER scenario_after_insert
  AFTER INSERT ON scenario
  FOR EACH ROW EXECUTE FUNCTION demandpro_scenario_after_insert();
--> statement-breakpoint
-- The single model_version row. The model service increments it in every model change.
INSERT INTO model_version (id, version) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
