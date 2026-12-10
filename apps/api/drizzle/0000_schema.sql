CREATE TABLE "cube" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"code" text NOT NULL,
	CONSTRAINT "cube_name_key" UNIQUE("name"),
	CONSTRAINT "cube_code_key" UNIQUE("code"),
	CONSTRAINT "cube_name_not_empty" CHECK (length(trim("cube"."name")) > 0),
	CONSTRAINT "cube_code_not_empty" CHECK (length(trim("cube"."code")) > 0)
);
--> statement-breakpoint
CREATE TABLE "cube_dimension" (
	"cube_id" bigint NOT NULL,
	"dimension_id" bigint NOT NULL,
	"position" smallint NOT NULL,
	CONSTRAINT "cube_dimension_pkey" PRIMARY KEY("cube_id","dimension_id"),
	CONSTRAINT "cube_dimension_position_key" UNIQUE("cube_id","position"),
	CONSTRAINT "cube_dimension_position_check" CHECK ("cube_dimension"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "intersection" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"cube_id" bigint NOT NULL,
	"member_ids" bigint[] NOT NULL,
	CONSTRAINT "intersection_cube_members_key" UNIQUE("cube_id","member_ids"),
	CONSTRAINT "intersection_member_ids_check" CHECK (cardinality("intersection"."member_ids") >= 1 AND array_position("intersection"."member_ids", NULL) IS NULL)
);
--> statement-breakpoint
CREATE TABLE "measure" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"cube_id" bigint NOT NULL,
	"display_order" integer DEFAULT 0 NOT NULL,
	"aggregation" jsonb NOT NULL,
	"editable" boolean DEFAULT false NOT NULL,
	"editable_levels" jsonb,
	"spread_fallback" text DEFAULT 'equal' NOT NULL,
	"validation" jsonb,
	"number_format" jsonb NOT NULL,
	CONSTRAINT "measure_code_key" UNIQUE("code"),
	CONSTRAINT "measure_code_not_empty" CHECK (length(trim("measure"."code")) > 0),
	CONSTRAINT "measure_name_not_empty" CHECK (length(trim("measure"."name")) > 0),
	CONSTRAINT "measure_aggregation_object" CHECK (jsonb_typeof("measure"."aggregation") = 'object' AND "measure"."aggregation" ? 'default'),
	CONSTRAINT "measure_number_format_object" CHECK (jsonb_typeof("measure"."number_format") = 'object'),
	CONSTRAINT "measure_editable_levels_object" CHECK ("measure"."editable_levels" IS NULL OR jsonb_typeof("measure"."editable_levels") = 'object'),
	CONSTRAINT "measure_validation_object" CHECK ("measure"."validation" IS NULL OR jsonb_typeof("measure"."validation") = 'object'),
	CONSTRAINT "measure_spread_fallback_check" CHECK ("measure"."spread_fallback" IN ('equal', 'reject'))
);
--> statement-breakpoint
CREATE TABLE "dimension" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'standard' NOT NULL,
	CONSTRAINT "dimension_code_key" UNIQUE("code"),
	CONSTRAINT "dimension_code_not_empty" CHECK (length(trim("dimension"."code")) > 0),
	CONSTRAINT "dimension_name_not_empty" CHECK (length(trim("dimension"."name")) > 0),
	CONSTRAINT "dimension_kind_check" CHECK ("dimension"."kind" IN ('standard', 'time'))
);
--> statement-breakpoint
CREATE TABLE "dimension_level" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dimension_id" bigint NOT NULL,
	"name" text NOT NULL,
	"depth" integer NOT NULL,
	CONSTRAINT "dimension_level_depth_key" UNIQUE("dimension_id","depth"),
	CONSTRAINT "dimension_level_name_key" UNIQUE("dimension_id","name"),
	CONSTRAINT "dimension_level_id_dimension_key" UNIQUE("id","dimension_id"),
	CONSTRAINT "dimension_level_name_not_empty" CHECK (length(trim("dimension_level"."name")) > 0),
	CONSTRAINT "dimension_level_depth_check" CHECK ("dimension_level"."depth" BETWEEN 0 AND 9)
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dimension_id" bigint NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"parent_id" bigint,
	"level_id" bigint,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_leaf" boolean DEFAULT true NOT NULL,
	"attributes" jsonb,
	"start_date" date,
	"end_date" date,
	"status" text,
	CONSTRAINT "member_dimension_code_key" UNIQUE("dimension_id","code"),
	CONSTRAINT "member_id_dimension_key" UNIQUE("id","dimension_id"),
	CONSTRAINT "member_code_not_empty" CHECK (length(trim("member"."code")) > 0),
	CONSTRAINT "member_name_not_empty" CHECK (length(trim("member"."name")) > 0),
	CONSTRAINT "member_root_level_check" CHECK (("member"."parent_id" IS NULL) = ("member"."level_id" IS NULL)),
	CONSTRAINT "member_attributes_object" CHECK ("member"."attributes" IS NULL OR jsonb_typeof("member"."attributes") = 'object'),
	CONSTRAINT "member_period_dates_check" CHECK (("member"."start_date" IS NULL) = ("member"."end_date" IS NULL) AND ("member"."start_date" IS NULL OR "member"."start_date" <= "member"."end_date")),
	CONSTRAINT "member_status_check" CHECK ("member"."status" IS NULL OR "member"."status" IN ('open', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "time_configuration" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"type" text NOT NULL,
	"fiscal_year_start_month" smallint,
	"fiscal_year_start_weekday" smallint,
	"week_start_day" smallint NOT NULL,
	"horizon_start_year" integer NOT NULL,
	"horizon_end_year" integer NOT NULL,
	"closed_through" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_configuration_single_row" CHECK ("time_configuration"."id" = 1),
	CONSTRAINT "time_configuration_type_check" CHECK ("time_configuration"."type" IN ('gregorian_iso', 'fiscal_445', 'fiscal_454', 'fiscal_544')),
	CONSTRAINT "time_configuration_week_start_check" CHECK ("time_configuration"."week_start_day" IN (1, 7)),
	CONSTRAINT "time_configuration_horizon_check" CHECK ("time_configuration"."horizon_start_year" BETWEEN 1900 AND 2200 AND "time_configuration"."horizon_end_year" BETWEEN 1900 AND 2200 AND "time_configuration"."horizon_end_year" >= "time_configuration"."horizon_start_year"),
	CONSTRAINT "time_configuration_fiscal_check" CHECK (("time_configuration"."type" = 'gregorian_iso' AND "time_configuration"."fiscal_year_start_month" IS NULL AND "time_configuration"."fiscal_year_start_weekday" IS NULL)
        OR ("time_configuration"."type" <> 'gregorian_iso' AND "time_configuration"."fiscal_year_start_month" IS NOT NULL AND "time_configuration"."fiscal_year_start_weekday" IS NOT NULL
            AND "time_configuration"."fiscal_year_start_month" BETWEEN 1 AND 12 AND "time_configuration"."fiscal_year_start_weekday" BETWEEN 1 AND 7))
);
--> statement-breakpoint
CREATE TABLE "edit_operation" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"scenario_id" bigint NOT NULL,
	"measure_id" bigint NOT NULL,
	"scope" jsonb NOT NULL,
	"old_aggregate" numeric(18, 6),
	"new_aggregate" numeric(18, 6),
	"method" text NOT NULL,
	"factor" numeric,
	"leaf_count" integer NOT NULL,
	"source" text NOT NULL,
	"user" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edit_operation_scope_object" CHECK (jsonb_typeof("edit_operation"."scope") = 'object'),
	CONSTRAINT "edit_operation_method_check" CHECK ("edit_operation"."method" IN ('set', 'proportional', 'equal')),
	CONSTRAINT "edit_operation_source_check" CHECK ("edit_operation"."source" IN ('ui', 'paste', 'import')),
	CONSTRAINT "edit_operation_leaf_count_check" CHECK ("edit_operation"."leaf_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "import_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"s3_key" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"report" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "import_job_type_check" CHECK ("import_job"."type" IN ('members', 'intersections', 'values')),
	CONSTRAINT "import_job_status_check" CHECK ("import_job"."status" IN ('pending', 'running', 'succeeded', 'failed')),
	CONSTRAINT "import_job_report_object" CHECK ("import_job"."report" IS NULL OR jsonb_typeof("import_job"."report") = 'object')
);
--> statement-breakpoint
CREATE TABLE "model_version" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "model_version_single_row" CHECK ("model_version"."id" = 1),
	CONSTRAINT "model_version_check" CHECK ("model_version"."version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "planning_value" (
	"scenario_id" bigint NOT NULL,
	"measure_id" bigint NOT NULL,
	"intersection_id" bigint NOT NULL,
	"period_id" bigint NOT NULL,
	"value" numeric(18, 6),
	"version" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "planning_value_pkey" PRIMARY KEY("scenario_id","measure_id","intersection_id","period_id"),
	CONSTRAINT "planning_value_version_check" CHECK ("planning_value"."version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "scenario" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	CONSTRAINT "scenario_code_key" UNIQUE("code"),
	CONSTRAINT "scenario_name_key" UNIQUE("name"),
	CONSTRAINT "scenario_status_check" CHECK ("scenario"."status" IN ('active', 'archived')),
	CONSTRAINT "scenario_default_active_check" CHECK (NOT "scenario"."is_default" OR "scenario"."status" = 'active')
);
--> statement-breakpoint
CREATE TABLE "scenario_version" (
	"scenario_id" bigint PRIMARY KEY NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "scenario_version_check" CHECK ("scenario_version"."version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "worksheet" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"row_dimension_ids" bigint[] NOT NULL,
	"slicer_dimension_ids" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"measure_ids" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"horizon_start_period_id" bigint NOT NULL,
	"horizon_end_period_id" bigint NOT NULL,
	"default_view" jsonb NOT NULL,
	"hide_non_dimensioned_measures" boolean DEFAULT false NOT NULL,
	CONSTRAINT "worksheet_name_key" UNIQUE("name"),
	CONSTRAINT "worksheet_name_not_empty" CHECK (length(trim("worksheet"."name")) > 0),
	CONSTRAINT "worksheet_row_dimensions_check" CHECK (cardinality("worksheet"."row_dimension_ids") >= 1),
	CONSTRAINT "worksheet_slicers_disjoint_check" CHECK (NOT ("worksheet"."row_dimension_ids" && "worksheet"."slicer_dimension_ids")),
	CONSTRAINT "worksheet_default_view_object" CHECK (jsonb_typeof("worksheet"."default_view") = 'object')
);
--> statement-breakpoint
ALTER TABLE "cube_dimension" ADD CONSTRAINT "cube_dimension_cube_id_cube_id_fk" FOREIGN KEY ("cube_id") REFERENCES "public"."cube"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cube_dimension" ADD CONSTRAINT "cube_dimension_dimension_id_dimension_id_fk" FOREIGN KEY ("dimension_id") REFERENCES "public"."dimension"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intersection" ADD CONSTRAINT "intersection_cube_id_cube_id_fk" FOREIGN KEY ("cube_id") REFERENCES "public"."cube"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measure" ADD CONSTRAINT "measure_cube_id_cube_id_fk" FOREIGN KEY ("cube_id") REFERENCES "public"."cube"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dimension_level" ADD CONSTRAINT "dimension_level_dimension_id_dimension_id_fk" FOREIGN KEY ("dimension_id") REFERENCES "public"."dimension"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_dimension_id_dimension_id_fk" FOREIGN KEY ("dimension_id") REFERENCES "public"."dimension"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_parent_fkey" FOREIGN KEY ("parent_id","dimension_id") REFERENCES "public"."member"("id","dimension_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_level_fkey" FOREIGN KEY ("level_id","dimension_id") REFERENCES "public"."dimension_level"("id","dimension_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "edit_operation" ADD CONSTRAINT "edit_operation_scenario_id_scenario_id_fk" FOREIGN KEY ("scenario_id") REFERENCES "public"."scenario"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "edit_operation" ADD CONSTRAINT "edit_operation_measure_id_measure_id_fk" FOREIGN KEY ("measure_id") REFERENCES "public"."measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_value" ADD CONSTRAINT "planning_value_scenario_id_scenario_id_fk" FOREIGN KEY ("scenario_id") REFERENCES "public"."scenario"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_value" ADD CONSTRAINT "planning_value_measure_id_measure_id_fk" FOREIGN KEY ("measure_id") REFERENCES "public"."measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_value" ADD CONSTRAINT "planning_value_intersection_id_intersection_id_fk" FOREIGN KEY ("intersection_id") REFERENCES "public"."intersection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_value" ADD CONSTRAINT "planning_value_period_id_member_id_fk" FOREIGN KEY ("period_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scenario_version" ADD CONSTRAINT "scenario_version_scenario_id_scenario_id_fk" FOREIGN KEY ("scenario_id") REFERENCES "public"."scenario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worksheet" ADD CONSTRAINT "worksheet_horizon_start_period_id_member_id_fk" FOREIGN KEY ("horizon_start_period_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worksheet" ADD CONSTRAINT "worksheet_horizon_end_period_id_member_id_fk" FOREIGN KEY ("horizon_end_period_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cube_dimension_dimension_idx" ON "cube_dimension" USING btree ("dimension_id");--> statement-breakpoint
CREATE INDEX "intersection_member_ids_idx" ON "intersection" USING gin ("member_ids");--> statement-breakpoint
CREATE INDEX "measure_cube_idx" ON "measure" USING btree ("cube_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dimension_single_time_idx" ON "dimension" USING btree ("kind") WHERE "dimension"."kind" = 'time';--> statement-breakpoint
CREATE INDEX "member_parent_idx" ON "member" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "member_level_idx" ON "member" USING btree ("level_id");--> statement-breakpoint
CREATE UNIQUE INDEX "member_single_root_idx" ON "member" USING btree ("dimension_id") WHERE "member"."parent_id" IS NULL;--> statement-breakpoint
CREATE INDEX "edit_operation_scenario_at_idx" ON "edit_operation" USING btree ("scenario_id","at");--> statement-breakpoint
CREATE INDEX "edit_operation_measure_idx" ON "edit_operation" USING btree ("measure_id");--> statement-breakpoint
CREATE INDEX "import_job_status_idx" ON "import_job" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "planning_value_scenario_version_idx" ON "planning_value" USING btree ("scenario_id","version");--> statement-breakpoint
CREATE INDEX "planning_value_intersection_idx" ON "planning_value" USING btree ("intersection_id");--> statement-breakpoint
CREATE INDEX "planning_value_period_idx" ON "planning_value" USING btree ("period_id");--> statement-breakpoint
CREATE UNIQUE INDEX "scenario_single_default_idx" ON "scenario" USING btree ("is_default") WHERE "scenario"."is_default";