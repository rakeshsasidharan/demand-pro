CREATE TABLE "override_reason" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "override_reason_code_key" UNIQUE("code"),
	CONSTRAINT "override_reason_code_not_empty" CHECK (length(trim("override_reason"."code")) > 0),
	CONSTRAINT "override_reason_name_not_empty" CHECK (length(trim("override_reason"."name")) > 0)
);
--> statement-breakpoint
ALTER TABLE "edit_operation" DROP CONSTRAINT "edit_operation_method_check";--> statement-breakpoint
ALTER TABLE "measure" ADD COLUMN "override" jsonb;--> statement-breakpoint
ALTER TABLE "edit_operation" ADD COLUMN "held_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "edit_operation" ADD COLUMN "reason_code" text;--> statement-breakpoint
ALTER TABLE "edit_operation" ADD COLUMN "note" text;--> statement-breakpoint
CREATE INDEX "edit_operation_scenario_measure_at_idx" ON "edit_operation" USING btree ("scenario_id","measure_id","at");--> statement-breakpoint
ALTER TABLE "measure" ADD CONSTRAINT "measure_override_object" CHECK ("measure"."override" IS NULL OR (jsonb_typeof("measure"."override") = 'object' AND "measure"."override" ? 'baselineMeasureId'));--> statement-breakpoint
ALTER TABLE "edit_operation" ADD CONSTRAINT "edit_operation_held_count_check" CHECK ("edit_operation"."held_count" >= 0);--> statement-breakpoint
ALTER TABLE "edit_operation" ADD CONSTRAINT "edit_operation_note_length_check" CHECK ("edit_operation"."note" IS NULL OR char_length("edit_operation"."note") <= 500);--> statement-breakpoint
ALTER TABLE "edit_operation" ADD CONSTRAINT "edit_operation_method_check" CHECK ("edit_operation"."method" IN ('set', 'proportional', 'equal', 'clear', 'hold', 'release'));