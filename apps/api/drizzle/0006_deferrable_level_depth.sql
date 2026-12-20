-- Reordering levels permutes the depths of several rows in one transaction. The unique
-- (dimension, depth) constraint must tolerate the intermediate states, so it is checked at
-- commit when a transaction asks (SET CONSTRAINTS ... DEFERRED) and immediately otherwise.
ALTER TABLE "dimension_level" DROP CONSTRAINT "dimension_level_depth_key";--> statement-breakpoint
ALTER TABLE "dimension_level" ADD CONSTRAINT "dimension_level_depth_key" UNIQUE ("dimension_id", "depth") DEFERRABLE INITIALLY IMMEDIATE;
