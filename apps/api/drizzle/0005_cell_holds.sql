CREATE TABLE "cell_hold" (
	"scenario_id" bigint NOT NULL,
	"measure_id" bigint NOT NULL,
	"intersection_id" bigint NOT NULL,
	"period_id" bigint NOT NULL,
	"held_by" text,
	"held_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cell_hold_pkey" PRIMARY KEY("scenario_id","measure_id","intersection_id","period_id")
);
--> statement-breakpoint
ALTER TABLE "scenario_version" ADD COLUMN "holds_version" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "cell_hold" ADD CONSTRAINT "cell_hold_scenario_id_scenario_id_fk" FOREIGN KEY ("scenario_id") REFERENCES "public"."scenario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cell_hold" ADD CONSTRAINT "cell_hold_measure_id_measure_id_fk" FOREIGN KEY ("measure_id") REFERENCES "public"."measure"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cell_hold" ADD CONSTRAINT "cell_hold_intersection_id_intersection_id_fk" FOREIGN KEY ("intersection_id") REFERENCES "public"."intersection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cell_hold" ADD CONSTRAINT "cell_hold_period_id_member_id_fk" FOREIGN KEY ("period_id") REFERENCES "public"."member"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cell_hold_intersection_idx" ON "cell_hold" USING btree ("intersection_id");--> statement-breakpoint
CREATE INDEX "cell_hold_period_idx" ON "cell_hold" USING btree ("period_id");--> statement-breakpoint
CREATE INDEX "cell_hold_measure_idx" ON "cell_hold" USING btree ("measure_id");--> statement-breakpoint
ALTER TABLE "scenario_version" ADD CONSTRAINT "scenario_holds_version_check" CHECK ("scenario_version"."holds_version" >= 0);