CREATE TABLE "model_change" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"model_version" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"user" text,
	"entity" text NOT NULL,
	"entity_id" text,
	"action" text NOT NULL,
	"summary" jsonb NOT NULL,
	CONSTRAINT "model_change_action_check" CHECK ("model_change"."action" IN ('create', 'update', 'delete', 'copy', 'generate')),
	CONSTRAINT "model_change_summary_object" CHECK (jsonb_typeof("model_change"."summary") = 'object')
);
--> statement-breakpoint
CREATE INDEX "model_change_version_idx" ON "model_change" USING btree ("model_version");--> statement-breakpoint
CREATE INDEX "model_change_entity_idx" ON "model_change" USING btree ("entity","entity_id");