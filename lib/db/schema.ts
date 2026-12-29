import { sql } from "drizzle-orm";
import {
    type AnyPgColumn,
    bigint,
    boolean,
    check,
    date, 
    doublePrecision,
    index, 
    integer,
    jsonb,
    pgTable,
    primaryKey,
    smallint,
    text, 
    time, 
    timestamp,
    uniqueIndex,
    uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const  createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
    timestamp("updated_at", { withTimezone: true})
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// The allowed values for text columns. Check constraints below enforce them in the database too.
export const ROLES = ["patient", "practitioner", "staff"] as const;
export const USER_ROLES = [...ROLES, "admin"] as const;
export const APPOINTMENT_STATUSES = ["pending", "confirmed", "declined", "cancelled", "completed"] as const;
export const BOOKING_MODES = ["instant", "approval"] as const;
export const BOOKED_BY = ["patient", "staff"] as const;
export const APPOINTMENT_EVENT_TYPES = ["booked", "confirmed", "declined", "cancelled", "completed", "rescheduled"] as const;
export const REFERRAL_STATUSES = ["draft", "sent", "received", "needs_info", "accepted", "booked", "declined", "completed", "cancelled"] as const;
export const REFERRAL_URGENCIES = ["routine", "urgent"] as const;
/** The clinic whose move it is. A finished referral has no owner (null). */
export const REFERRAL_OWNERS = ["sender", "receiver"] as const;
export const REFERRAL_SIDES = [...REFERRAL_OWNERS, "patient"] as const;
export const REFERRAL_EVENT_TYPES = ["created", "status_changed", "appointment_changed", "not_heard_back"] as const;
export const PAYMENT_STATUSES = ["pending", "succeeded", "failed", "refunded"] as const;

/** Builds `col IN ('a', 'b')` for a check constraint. */
const oneOf = (column: string, values: readonly string[]) =>
  sql.raw(`${column} IN (${values.map((v) => `'${v}'`).join(", ")})`);
 
// ---------- Accounts ----------

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    role: text("role", { enum: USER_ROLES }).notNull(),
    // Better Auth fields. Property names must stay camelCase: Better Auth looks them up by key.
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
        /** Set when an admin disables the account (ADM-1 #32). Null means active. */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_email_unique").on(sql`lower(${t.email})`),
    check("users_role_check", oneOf("role", USER_ROLES)),
  ],
);

// The three tables below belong to Better Auth (lib/better-auth.ts). Column
// names follow its core schema; don't rename properties without checking its docs.

/** One row per signed-in browser. The cookie holds `token`; everything else stays here. */
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("sessions_token_unique").on(t.token), index("sessions_user_idx").on(t.userId)],
);

/**
 * How a user signs in. Email + password is providerId "credential", with the
 * scrypt hash in `password`. OAuth providers would add their own rows.
 */
export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    password: text("password"),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("accounts_user_idx").on(t.userId)],
);

/** Short-lived tokens for email verification and password resets. */
export const verifications = pgTable(
  "verifications",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);
 
// ---------- Clinics ----------
 
export const clinics = pgTable("clinics", {
  id: id(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  city: text("city").notNull(),
  phone: text("phone").notNull(),
  services: text("services").array().notNull().default(sql`'{}'::text[]`),
  timeZone: text("time_zone").notNull(),
  /** WGS84 degrees. Null until geocoded (MAP-1 #51). */
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  /** Fake showcase data from lib/db/seed-data.ts: shown with a "Demo data" badge, and replaced on each production deploy. */
  isDemo: boolean("is_demo").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
 
export const clinicStaff = pgTable(
  "clinic_staff",
  {
    clinicId: uuid("clinic_id")
      .notNull()
      .references(() => clinics.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.clinicId, t.userId] }), index("clinic_staff_user_idx").on(t.userId)],
);
 
// ---------- People ----------
 
export const practitioners = pgTable(
  "practitioners",
  {
    id: id(),
    /** Null until the practitioner has an account. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    /** Null for solo practice. */
    clinicId: uuid("clinic_id").references(() => clinics.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    credentials: text("credentials").notNull(),
    specialty: text("specialty").notNull(),
    services: text("services").array().notNull().default(sql`'{}'::text[]`),
    bio: text("bio").notNull().default(""),
    city: text("city").notNull(),
    bookingMode: text("booking_mode", { enum: BOOKING_MODES }).notNull().default("instant"),
    timeZone: text("time_zone").notNull(),
    slotMinutes: integer("slot_minutes").notNull(),
    /**
     * Set when an admin verifies the practitioner (ADM-2 #33). Null means unverified:
     * left out of /search, the home page and clinic pages. Who verified is in audit_log.
     */
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    /** Solo practices only: a practitioner at a clinic uses the clinic's lat/lng (MAP-1 #51). */
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    /** Fake showcase data from lib/db/seed-data.ts: shown with a "Demo data" badge, and replaced on each production deploy. */
    isDemo: boolean("is_demo").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("practitioners_user_unique").on(t.userId),
    index("practitioners_clinic_idx").on(t.clinicId),
    check("practitioners_booking_mode_check", oneOf("booking_mode", BOOKING_MODES)),
    check("practitioners_slot_minutes_check", sql`${t.slotMinutes} > 0 AND ${t.slotMinutes} <= 480`),
  ],
);
 
export const patients = pgTable(
  "patients",
  {
    id: id(),
    /** Null when the front desk created the patient and they have no account (hasAccount = false). */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    dob: date("dob"),
    phone: text("phone"),
    /**
     * Set when the patient's account was deleted (#78). The row stays so their appointment
     * history does, but it's anonymized: name "Deleted patient", no DOB, no phone, no account.
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** Fake showcase data from lib/db/seed-data.ts: shown with a "Demo data" badge, and replaced on each production deploy. */
    isDemo: boolean("is_demo").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("patients_user_unique").on(t.userId)],
);
 
// ---------- Availability ----------
 
/** Weekly hours. One row per range, so a split day (9–12, 1–5) is two rows. */
export const availabilityRules = pgTable(
  "availability_rules",
  {
    id: id(),
    practitionerId: uuid("practitioner_id")
      .notNull()
      .references(() => practitioners.id, { onDelete: "cascade" }),
    /** 0 = Sunday, matching JS getDay(). */
    weekday: smallint("weekday").notNull(),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("availability_rules_practitioner_idx").on(t.practitionerId, t.weekday),
    check("availability_rules_weekday_check", sql`${t.weekday} BETWEEN 0 AND 6`),
    check("availability_rules_range_check", sql`${t.endTime} > ${t.startTime}`),
  ],
);
 
/**
 * Overrides the weekly hours for one date. A row with no times means closed
 * that day; otherwise each row is one open range, like availability_rules.
 */
export const availabilityExceptions = pgTable(
  "availability_exceptions",
  {
    id: id(),
    practitionerId: uuid("practitioner_id")
      .notNull()
      .references(() => practitioners.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    startTime: time("start_time"),
    endTime: time("end_time"),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    index("availability_exceptions_practitioner_idx").on(t.practitionerId, t.date),
    check(
      "availability_exceptions_range_check",
      sql`(${t.startTime} IS NULL AND ${t.endTime} IS NULL) OR (${t.startTime} IS NOT NULL AND ${t.endTime} IS NOT NULL AND ${t.endTime} > ${t.startTime})`,
    ),
  ],
);
 
// ---------- Appointments ----------
 
export const appointments = pgTable(
  "appointments",
  {
    id: id(),
    practitionerId: uuid("practitioner_id")
      .notNull()
      .references(() => practitioners.id, { onDelete: "restrict" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "restrict" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: APPOINTMENT_STATUSES }).notNull().default("pending"),
    reason: text("reason").notNull().default(""),
    bookedBy: text("booked_by", { enum: BOOKED_BY }).notNull(),
    cancelledBy: text("cancelled_by", { enum: ROLES }),
    cancelReason: text("cancel_reason"),
    declineNote: text("decline_note"),
    /**
     * Set when the patient moved an appointment (SCH-5 #23): the appointment this
     * one replaces. In approval mode the old one stays live until this one is approved.
     */
    rescheduledFromId: uuid("rescheduled_from_id").references((): AnyPgColumn => appointments.id, {
      onDelete: "set null",
    }),
        /**
     * When the reminder email was claimed (EML-3 #28). Null means no reminder yet. The cron
     * route sets this before sending, so a second call can't send the same reminder again.
     */
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("appointments_practitioner_start_idx").on(t.practitionerId, t.startsAt),
    index("appointments_patient_start_idx").on(t.patientId, t.startsAt),
    // One waiting move request per appointment. A check in code can't promise this:
    // two requests at once can both see "none" and both insert. This index makes
    // the second insert fail, and lib/booking.ts reports it as "reschedule_pending".
    uniqueIndex("appointments_one_pending_move").on(t.rescheduledFromId).where(sql`status = 'pending'`),
    check("appointments_status_check", oneOf("status", APPOINTMENT_STATUSES)),
    check("appointments_booked_by_check", oneOf("booked_by", BOOKED_BY)),
    check("appointments_cancelled_by_check", sql`cancelled_by IS NULL OR ${oneOf("cancelled_by", ROLES)}`),
    check("appointments_time_check", sql`${t.endsAt} > ${t.startsAt}`),
    check(
      "appointments_cancel_fields_check",
      sql`status = 'cancelled' OR (cancelled_by IS NULL AND cancel_reason IS NULL)`,
    ),
    check("appointments_decline_fields_check", sql`status = 'declined' OR decline_note IS NULL`),
  ],
);
 
/** The appointment's history timeline. Append-only. */
export const appointmentEvents = pgTable(
  "appointment_events",
  {
    id: id(),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    type: text("type", { enum: APPOINTMENT_EVENT_TYPES }).notNull(),
    /** Null for system events. */
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorRole: text("actor_role", { enum: ROLES }),
    note: text("note"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * Insertion order. now() is the same for every row in a transaction, so two
     * events written together (instant mode's "booked" and "confirmed") tie on
     * `at`. Sort by at, then seq.
     */
    seq: bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("appointment_events_appointment_idx").on(t.appointmentId, t.at),
    check("appointment_events_type_check", oneOf("type", APPOINTMENT_EVENT_TYPES)),
    check("appointment_events_actor_role_check", sql`actor_role IS NULL OR ${oneOf("actor_role", ROLES)}`),
  ],
);
 
// ---------- Referrals ----------

/**
 * One clinic asking another to see a patient (REF-1 #83). Who may do what is in
 * lib/referral-rules.ts; every status change goes through lib/referrals.ts.
 */
export const referrals = pgTable(
  "referrals",
  {
    id: id(),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "restrict" }),
    fromClinicId: uuid("from_clinic_id")
      .notNull()
      .references(() => clinics.id, { onDelete: "restrict" }),
    toClinicId: uuid("to_clinic_id")
      .notNull()
      .references(() => clinics.id, { onDelete: "restrict" }),
    specialty: text("specialty").notNull(),
    urgency: text("urgency", { enum: REFERRAL_URGENCIES }).notNull().default("routine"),
    /** Written by the sending clinic for the receiving one. Blanked when the patient's account is deleted. */
    reason: text("reason").notNull(),
    status: text("status", { enum: REFERRAL_STATUSES }).notNull().default("draft"),
    nextOwner: text("next_owner", { enum: REFERRAL_OWNERS }).default("sender"),
    /** When the next owner should have acted. "Overdue" is worked out from this, never stored. */
    dueAt: timestamp("due_at", { withTimezone: true }),
    /**
     * The booked visit. Retention and the demo refresh delete appointments, so this can go
     * back to null on a booked referral. That's why no CHECK ties it to the status.
     */
    appointmentId: uuid("appointment_id").references(() => appointments.id, { onDelete: "set null" }),
    /** Claims the overdue reminder for the current due_at. Cleared whenever due_at is set. */
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    /** Null until sent. Only the sending clinic may see a referral that was never sent. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("referrals_patient_idx").on(t.patientId),
    index("referrals_from_clinic_idx").on(t.fromClinicId),
    index("referrals_to_clinic_idx").on(t.toClinicId),
    index("referrals_appointment_idx").on(t.appointmentId),
    check("referrals_clinics_differ_check", sql`${t.fromClinicId} <> ${t.toClinicId}`),
    check("referrals_urgency_check", oneOf("urgency", REFERRAL_URGENCIES)),
    check("referrals_status_check", oneOf("status", REFERRAL_STATUSES)),
    check("referrals_next_owner_check", sql`next_owner IS NULL OR ${oneOf("next_owner", REFERRAL_OWNERS)}`),
  ],
);

/**
 * The referral's timeline. Append-only by convention, like appointment_events: no trigger,
 * because deleting a user must be able to null actor_user_id. The one edit the app makes is
 * blanking notes when the patient's account is deleted (lib/account-deletion.ts).
 */
export const referralEvents = pgTable(
  "referral_events",
  {
    id: id(),
    referralId: uuid("referral_id")
      .notNull()
      .references(() => referrals.id, { onDelete: "cascade" }),
    type: text("type", { enum: REFERRAL_EVENT_TYPES }).notNull(),
    /** Set when the event changed the status. */
    fromStatus: text("from_status", { enum: REFERRAL_STATUSES }),
    toStatus: text("to_status", { enum: REFERRAL_STATUSES }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorRole: text("actor_role", { enum: ROLES }),
    /** Which party acted. */
    side: text("side", { enum: REFERRAL_SIDES }),
    note: text("note"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** Insertion order, for events sharing the same `at` (see appointment_events). */
    seq: bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("referral_events_referral_idx").on(t.referralId, t.at),
    check("referral_events_type_check", oneOf("type", REFERRAL_EVENT_TYPES)),
    check("referral_events_from_status_check", sql`from_status IS NULL OR ${oneOf("from_status", REFERRAL_STATUSES)}`),
    check("referral_events_to_status_check", sql`to_status IS NULL OR ${oneOf("to_status", REFERRAL_STATUSES)}`),
    check("referral_events_actor_role_check", sql`actor_role IS NULL OR ${oneOf("actor_role", ROLES)}`),
    check("referral_events_side_check", sql`side IS NULL OR ${oneOf("side", REFERRAL_SIDES)}`),
  ],
);

// ---------- Payments ----------
 
export const payments = pgTable(
  "payments",
  {
    id: id(),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "restrict" }),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    status: text("status", { enum: PAYMENT_STATUSES }).notNull().default("pending"),
    provider: text("provider"),
    providerRef: text("provider_ref"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("payments_appointment_idx").on(t.appointmentId),
    uniqueIndex("payments_provider_ref_unique").on(t.provider, t.providerRef),
    check("payments_status_check", oneOf("status", PAYMENT_STATUSES)),
    check("payments_amount_check", sql`${t.amountCents} >= 0`),
    check("payments_currency_check", sql`${t.currency} ~ '^[A-Z]{3}$'`),
  ],
);

// ---------- Audit ----------

/**
 * Who did what to which record. Append-only: a trigger in the migration rejects
 * UPDATE and DELETE. Write rows with audit() from lib/audit.ts.
 *
 * actor_id has no foreign key on purpose. An FK would need ON DELETE SET NULL,
 * which is an UPDATE the trigger blocks, so deleting a user would fail. It also
 * keeps the history intact after the user is gone.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    /** The user who acted. Null for system actions (jobs, the seed script). */
    actorId: uuid("actor_id"),
    /** What happened, as "entity.verb": "appointment.cancel", "practitioner.update". */
    action: text("action").notNull(),
    /** The table name of the thing acted on: "appointments", "users". */
    entity: text("entity").notNull(),
    /** Text so it fits any id type. */
    entityId: text("entity_id").notNull(),
    /** What changed, e.g. { status: { from: "pending", to: "confirmed" } }. */
    diff: jsonb("diff"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_log_entity_idx").on(t.entity, t.entityId, t.at),
    index("audit_log_actor_idx").on(t.actorId, t.at),
  ],
);

/**
 * Fixed-window counters for lib/rate-limit.ts (HRD-2 #36). One row per key, such as
 * "login:ip:203.0.113.7". Lives in Postgres so every server instance shares the counts.
 */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull(),
});
