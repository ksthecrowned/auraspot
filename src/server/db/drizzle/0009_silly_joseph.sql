CREATE TABLE "support_goal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"personality_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"target_amount" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"ends_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"reached_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "link" ADD COLUMN "founder_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "link_view" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "personality_report" ADD COLUMN "support_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD COLUMN "commission_bps" integer;--> statement-breakpoint
ALTER TABLE "support" ADD COLUMN "message" text;--> statement-breakpoint
ALTER TABLE "support" ADD COLUMN "message_hidden_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support" ADD COLUMN "thanked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support" ADD COLUMN "thank_you_reply" text;--> statement-breakpoint
ALTER TABLE "support" ADD COLUMN "message_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support" ADD COLUMN "goal_id" uuid;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD COLUMN "payout_operator" text;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD COLUMN "payout_phone" text;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD COLUMN "payout_reference" text;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD COLUMN "review_note" text;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD COLUMN "reviewed_by_user_id" text;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_goal" ADD CONSTRAINT "support_goal_personality_id_link_id_fk" FOREIGN KEY ("personality_id") REFERENCES "public"."link"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "support_goal_one_active_idx" ON "support_goal" USING btree ("personality_id") WHERE "support_goal"."status" = 'active';--> statement-breakpoint
ALTER TABLE "personality_report" ADD CONSTRAINT "personality_report_support_id_support_id_fk" FOREIGN KEY ("support_id") REFERENCES "public"."support"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support" ADD CONSTRAINT "support_goal_id_support_goal_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."support_goal"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal" ADD CONSTRAINT "withdrawal_reviewed_by_user_id_user_id_fk" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_personality_message_idx" ON "support" USING btree ("personality_id","created_at") WHERE "support"."message" is not null;--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "plan";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "subscription_id";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "subscription_ends_at";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "trial_ends_at";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "ai_credits";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "ai_credits_reset_at";