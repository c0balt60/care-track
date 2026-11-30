ALTER TABLE "clinics" ADD COLUMN "is_demo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "is_demo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "practitioners" ADD COLUMN "is_demo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- One-off backfill: rows the old `pnpm db:seed --showcase` inserted predate is_demo. Mark them by
-- their exact seed values so the first demo refresh (lib/db/seed.ts --showcase) replaces them
-- instead of listing every practitioner twice. Real rows never match these 555 numbers and names.
UPDATE "clinics" SET "is_demo" = true WHERE ("name", "phone") IN (
	('Northside Clinic', '(416) 555-0142'), ('Glebe Family Health', '(613) 555-0118'), ('Kitsilano Health Centre', '(604) 555-0176')
);--> statement-breakpoint
UPDATE "patients" SET "is_demo" = true WHERE ("name", "phone") IN (
	('Jordan Lee', '(416) 555-0110'), ('Jamie Doe', '(416) 555-0123'), ('Alex Smith', '(416) 555-0187'),
	('Bo Chen', '(416) 555-0164'), ('Carmen Diaz', '(416) 555-0139'), ('Riley Brooks', '(416) 555-0171')
);--> statement-breakpoint
UPDATE "practitioners" SET "is_demo" = true WHERE "user_id" IS NULL AND ("name", "credentials") IN (
	('Dr. Sam Rivera', 'MD'), ('Dr. Jo Kim', 'DO'), ('Priya Patel', 'DPT'), ('Dr. Ava Okafor', 'MD'), ('Dr. Minh Nguyen', 'MD'),
	('Dr. Claire Tremblay', 'MD'), ('Kwame Mensah', 'PT'), ('Dr. Emily Wong', 'MD'), ('Dr. Arjun Singh', 'MD')
);
