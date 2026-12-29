CREATE TABLE "referral_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"referral_id" uuid NOT NULL,
	"type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"actor_user_id" uuid,
	"actor_role" text,
	"side" text,
	"note" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "referral_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	CONSTRAINT "referral_events_type_check" CHECK (type IN ('created', 'status_changed', 'appointment_changed', 'not_heard_back')),
	CONSTRAINT "referral_events_from_status_check" CHECK (from_status IS NULL OR from_status IN ('draft', 'sent', 'received', 'needs_info', 'accepted', 'booked', 'declined', 'completed', 'cancelled')),
	CONSTRAINT "referral_events_to_status_check" CHECK (to_status IS NULL OR to_status IN ('draft', 'sent', 'received', 'needs_info', 'accepted', 'booked', 'declined', 'completed', 'cancelled')),
	CONSTRAINT "referral_events_actor_role_check" CHECK (actor_role IS NULL OR actor_role IN ('patient', 'practitioner', 'staff')),
	CONSTRAINT "referral_events_side_check" CHECK (side IS NULL OR side IN ('sender', 'receiver', 'patient'))
);
--> statement-breakpoint
CREATE TABLE "referrals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"from_clinic_id" uuid NOT NULL,
	"to_clinic_id" uuid NOT NULL,
	"specialty" text NOT NULL,
	"urgency" text DEFAULT 'routine' NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"next_owner" text DEFAULT 'sender',
	"due_at" timestamp with time zone,
	"appointment_id" uuid,
	"reminder_sent_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "referrals_clinics_differ_check" CHECK ("referrals"."from_clinic_id" <> "referrals"."to_clinic_id"),
	CONSTRAINT "referrals_urgency_check" CHECK (urgency IN ('routine', 'urgent')),
	CONSTRAINT "referrals_status_check" CHECK (status IN ('draft', 'sent', 'received', 'needs_info', 'accepted', 'booked', 'declined', 'completed', 'cancelled')),
	CONSTRAINT "referrals_next_owner_check" CHECK (next_owner IS NULL OR next_owner IN ('sender', 'receiver'))
);
--> statement-breakpoint
ALTER TABLE "referral_events" ADD CONSTRAINT "referral_events_referral_id_referrals_id_fk" FOREIGN KEY ("referral_id") REFERENCES "public"."referrals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referral_events" ADD CONSTRAINT "referral_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_from_clinic_id_clinics_id_fk" FOREIGN KEY ("from_clinic_id") REFERENCES "public"."clinics"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_to_clinic_id_clinics_id_fk" FOREIGN KEY ("to_clinic_id") REFERENCES "public"."clinics"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "referral_events_referral_idx" ON "referral_events" USING btree ("referral_id","at");--> statement-breakpoint
CREATE INDEX "referrals_patient_idx" ON "referrals" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "referrals_from_clinic_idx" ON "referrals" USING btree ("from_clinic_id");--> statement-breakpoint
CREATE INDEX "referrals_to_clinic_idx" ON "referrals" USING btree ("to_clinic_id");--> statement-breakpoint
CREATE INDEX "referrals_appointment_idx" ON "referrals" USING btree ("appointment_id");