// Reading referrals and changing them (REF-2 #84, REF-3 #85).
//
// Who may do what lives in ./referral-rules (pure, no DB). This file does the database side,
// the same way lib/appointments.ts does: load inside a transaction, ask the rules, update only
// if the status is still what we checked ("stale" otherwise), then write the history event and
// the audit row in the same transaction.
//
// Who is a party to a referral:
//   staff         -> their clinic sent it or received it
//   practitioner  -> the same, for the clinic on their practitioners row (none grants nothing)
//   patient       -> it's about them
//   admin         -> never (the audit log is their view)
// The receiving clinic and the patient can't see it until it has been sent (sent_at is set).
// Unknown ids and other people's referrals both come back as "not found", on purpose.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { audit, type AuditDiff, type Executor } from "./audit";
import type { ReadyViewer } from "./auth";
import type { Tx } from "./booking";
import { db } from "./db";
import { appointments, clinics, patients, practitioners, referralEvents, referrals, REFERRAL_URGENCIES, users } from "./db/schema";
import { dob } from "./patient-details";
import { patientMatching } from "./patient-lookup";
import {
  allowedMoves, attentionReasons, isLive, isOpen, needsNewAppointment, notHeardBackCutoff, NOT_HEARD_BACK_DAYS, statusFields,
  type ReferralSide, type ReferralStatus,
} from "./referral-rules";
import { id as idField, isId, optionalText, parse, requiredText } from "./validation";

/** Longest reason or note we keep. */
export const REFERRAL_TEXT_MAX = 1000;

export type ClinicViewer = ReadyViewer<"practitioner" | "staff">;
type ReferralViewer = ReadyViewer<"patient" | "practitioner" | "staff">;
type Referral = typeof referrals.$inferSelect;

/** Messages for ?error= and the create form. Only these keys are shown, so the URL can't inject text. */
export const referralErrors = {
  stale: "This referral changed while you had it open. Here's the latest.",
  forbidden: "You can't make that change to this referral right now.",
  note: `Write a short note (up to ${REFERRAL_TEXT_MAX.toLocaleString("en-US")} characters).`,
  appointment: "Choose an upcoming appointment this patient has with a practitioner at your clinic.",
  too_soon: `You already told us. You can let us know again ${NOT_HEARD_BACK_DAYS} days after the last time.`,
  no_clinic: "You need to belong to a clinic to make referrals.",
  mismatch: "That patient doesn't match the name and date of birth anymore. Look them up again.",
  to: "Choose which clinic and specialty to refer to.",
  urgency: "Choose how urgent this is.",
  reason: `Enter the reason for the referral (up to ${REFERRAL_TEXT_MAX.toLocaleString("en-US")} characters).`,
};
export type ReferralError = keyof typeof referralErrors;
type Result = { ok: true } | { ok: false; error: ReferralError | "not_found" };

const refused = (error: ReferralError | "not_found") => ({ ok: false, error }) as const;

/**
 * The clinic a staff member or practitioner acts for, or null. A practitioner's comes from their
 * row each time: their Viewer doesn't carry it, and it may be null (solo practice).
 */
export async function clinicIdOf(viewer: ClinicViewer, executor: Executor = db): Promise<string | null> {
  if (viewer.role === "staff") return viewer.clinicId;
  const [row] = await executor
    .select({ clinicId: practitioners.clinicId })
    .from(practitioners)
    .where(eq(practitioners.id, viewer.practitionerId))
    .limit(1);
  return row?.clinicId ?? null;
}

/** The viewer's side of this referral, or null when they may not know it exists. */
async function sideOf(viewer: ReferralViewer, r: Referral, executor: Executor): Promise<ReferralSide | null> {
  if (viewer.role === "patient") return r.patientId === viewer.patientId && r.sentAt ? "patient" : null;
  const clinicId = await clinicIdOf(viewer, executor);
  if (clinicId === null) return null;
  if (r.fromClinicId === clinicId) return "sender";
  return r.toClinicId === clinicId && r.sentAt ? "receiver" : null;
}

// ---------- Reading ----------

const fromClinics = alias(clinics, "from_clinics");
const toClinics = alias(clinics, "to_clinics");

/** The viewer's referrals, the ones due soonest first and finished ones last. The WHERE matches sideOf(). */
export async function listReferralsFor(viewer: ReferralViewer) {
  let party: SQL | undefined;
  let clinicId: string | null = null;
  if (viewer.role === "patient") {
    party = and(eq(referrals.patientId, viewer.patientId), isNotNull(referrals.sentAt));
  } else {
    clinicId = await clinicIdOf(viewer);
    if (clinicId === null) return [];
    party = or(eq(referrals.fromClinicId, clinicId), and(eq(referrals.toClinicId, clinicId), isNotNull(referrals.sentAt)));
  }

  // The reason stays out: it's only on the detail page, which audits who looked.
  const rows = await db
    .select({
      id: referrals.id,
      status: referrals.status,
      urgency: referrals.urgency,
      specialty: referrals.specialty,
      nextOwner: referrals.nextOwner,
      dueAt: referrals.dueAt,
      createdAt: referrals.createdAt,
      fromClinicId: referrals.fromClinicId,
      patient: { name: patients.name },
      fromClinic: { name: fromClinics.name, timeZone: fromClinics.timeZone },
      toClinic: { name: toClinics.name, timeZone: toClinics.timeZone },
      appointment: { status: appointments.status, endsAt: appointments.endsAt },
    })
    .from(referrals)
    .innerJoin(patients, eq(patients.id, referrals.patientId))
    .innerJoin(fromClinics, eq(fromClinics.id, referrals.fromClinicId))
    .innerJoin(toClinics, eq(toClinics.id, referrals.toClinicId))
    .leftJoin(appointments, eq(appointments.id, referrals.appointmentId))
    .where(party)
    // Finished referrals have no due time, and Postgres sorts nulls last.
    .orderBy(asc(referrals.dueAt), desc(referrals.createdAt), asc(referrals.id));
  return rows.map((r) => ({
    ...r,
    side: viewer.role === "patient" ? ("patient" as const) : r.fromClinicId === clinicId ? ("sender" as const) : ("receiver" as const),
  }));
}

export type ListedReferral = Awaited<ReturnType<typeof listReferralsFor>>[number];

/**
 * The ones waiting on the viewer's own clinic, with the reasons why: urgent first, then the
 * oldest due. Takes the result of listReferralsFor(), which has already left out everything the
 * viewer may not see and sorted by due time (sort() keeps that order within each urgency).
 */
export const needingAttention = (list: ListedReferral[], now = new Date()) =>
  list
    .filter((r) => r.nextOwner === r.side)
    .map((r) => ({ ...r, reasons: attentionReasons(r, now) }))
    .filter((r) => r.reasons.length > 0)
    .sort((a, b) => Number(b.urgency === "urgent") - Number(a.urgency === "urgent"));

/** Upcoming appointments that could be this referral's visit: same patient, practitioner at the receiving clinic. */
const linkable = (r: Referral, now: Date) =>
  and(
    eq(appointments.patientId, r.patientId),
    eq(practitioners.clinicId, r.toClinicId),
    inArray(appointments.status, ["pending", "confirmed"]),
    gt(appointments.endsAt, now),
  );

/**
 * One referral with everything its page shows, or null when it doesn't exist or the viewer
 * isn't a party to it. What each side may not see is taken out here, not in the page:
 * - patients get no reason and no notes (clinics write those for each other);
 * - only the sending clinic gets the events from before it was sent;
 * - only the receiving clinic gets the patient's phone. The sender found them by name and date
 *   of birth, and that lookup shows the last 4 digits only.
 */
export async function loadReferralFor(viewer: ReferralViewer, id: string, now = new Date()) {
  if (!isId(id)) return null;

  const [row] = await db
    .select({
      referral: referrals,
      patient: { id: patients.id, name: patients.name, dob: patients.dob, phone: patients.phone },
      fromClinic: { name: fromClinics.name, phone: fromClinics.phone, timeZone: fromClinics.timeZone },
      toClinic: { name: toClinics.name, phone: toClinics.phone, timeZone: toClinics.timeZone },
      // Not the whole row: its reason and notes are between the patient and that practitioner.
      appointment: { id: appointments.id, startsAt: appointments.startsAt, endsAt: appointments.endsAt, status: appointments.status },
      practitioner: { id: practitioners.id, name: practitioners.name, timeZone: practitioners.timeZone },
    })
    .from(referrals)
    .innerJoin(patients, eq(patients.id, referrals.patientId))
    .innerJoin(fromClinics, eq(fromClinics.id, referrals.fromClinicId))
    .innerJoin(toClinics, eq(toClinics.id, referrals.toClinicId))
    .leftJoin(appointments, eq(appointments.id, referrals.appointmentId))
    .leftJoin(practitioners, eq(practitioners.id, appointments.practitionerId))
    .where(eq(referrals.id, id))
    .limit(1);
  if (!row) return null;
  const { referral, patient } = row;
  const side = await sideOf(viewer, referral, db);
  if (!side) return null;

  const allEvents = await db
    .select()
    .from(referralEvents)
    .where(eq(referralEvents.referralId, id))
    .orderBy(asc(referralEvents.at), asc(referralEvents.seq));
  const rulesView = { status: referral.status, appointment: row.appointment };
  const moves = allowedMoves(side, rulesView, now);
  const relink = side === "receiver" && needsNewAppointment(rulesView, now);
  const choices =
    relink || moves.some((m) => m.to === "booked")
      ? await db
          .select({ id: appointments.id, startsAt: appointments.startsAt, status: appointments.status, practitioner: practitioners.name, timeZone: practitioners.timeZone })
          .from(appointments)
          .innerJoin(practitioners, eq(practitioners.id, appointments.practitionerId))
          .where(linkable(referral, now))
          .orderBy(asc(appointments.startsAt))
      : [];

  return {
    ...row,
    side,
    referral: { ...referral, reason: side === "patient" ? null : referral.reason },
    patient: { ...patient, phone: side === "receiver" ? patient.phone : null },
    events: allEvents
      .filter((e) => side === "sender" || e.type !== "created")
      .map((e) => (side === "patient" ? { ...e, note: null } : e)),
    moves,
    /** The linked appointment fell through and the viewer can link another. */
    relink,
    /** Appointments the viewer can link, when they can link one. */
    choices,
    canReport:
      side === "patient" && isOpen(referral.status) && !allEvents.some((e) => e.type === "not_heard_back" && e.at > notHeardBackCutoff(now)),
  };
}

export type LoadedReferral = NonNullable<Awaited<ReturnType<typeof loadReferralFor>>>;

/**
 * Where a clinic can refer to: every other clinic, with the specialties its verified
 * practitioners offer. A fixed list, so the specialty can't hold free text about a patient.
 */
export async function referralDestinations(fromClinicId: string, executor: Executor = db) {
  const rows = await executor
    .selectDistinct({ clinicId: clinics.id, clinic: clinics.name, city: clinics.city, specialty: practitioners.specialty })
    .from(practitioners)
    .innerJoin(clinics, eq(clinics.id, practitioners.clinicId))
    .where(and(isNotNull(practitioners.verifiedAt), ne(clinics.id, fromClinicId)))
    .orderBy(asc(clinics.name), asc(clinics.id), asc(practitioners.specialty));
  return rows.map((r) => ({ ...r, value: `${r.clinicId}:${r.specialty}` }));
}

// ---------- Changing ----------

const createInput = () => {
  const today = new Date().toISOString().slice(0, 10);
  return z.object({
    // Name, date of birth and id come back from the lookup step together; any of them wrong is a mismatch.
    patientId: idField("mismatch"),
    name: requiredText(200, "mismatch"),
    dob: dob(today, "mismatch"),
    to: z.string({ error: "to" }).min(1),
    urgency: z.enum(REFERRAL_URGENCIES, { error: "urgency" }),
    reason: requiredText(REFERRAL_TEXT_MAX, "reason"),
  });
};

/** Creates a draft from the viewer's clinic. The clinic comes from the session, never the form. */
export async function createReferral(
  viewer: ClinicViewer,
  form: unknown,
  now = new Date(),
): Promise<{ ok: true; referralId: string } | { ok: false; error: ReferralError }> {
  const input = parse<z.infer<ReturnType<typeof createInput>>, ReferralError>(createInput(), form);
  if (!input.ok) return input;
  const { patientId, name, dob: born, to, urgency, reason } = input.data;

  return db.transaction(async (tx) => {
    const fromClinicId = await clinicIdOf(viewer, tx);
    if (!fromClinicId) return { ok: false, error: "no_clinic" } as const;

    // Locked before the check, so an account deletion can't anonymize the patient in between
    // and leave a new referral about them behind.
    await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, patientId)).for("update");
    if (!(await patientMatching(patientId, name, born, tx))) return { ok: false, error: "mismatch" } as const;

    const destination = (await referralDestinations(fromClinicId, tx)).find((d) => d.value === to);
    if (!destination) return { ok: false, error: "to" } as const;

    const [created] = await tx
      .insert(referrals)
      .values({
        patientId, fromClinicId, toClinicId: destination.clinicId, specialty: destination.specialty, urgency, reason,
        ...statusFields("draft", urgency, now),
      })
      .returning({ id: referrals.id });
    await tx.insert(referralEvents).values({
      referralId: created.id, type: "created", toStatus: "draft", actorUserId: viewer.userId, actorRole: viewer.role, side: "sender", at: now,
    });
    await audit(
      viewer.userId,
      "referral.create",
      "referrals",
      created.id,
      { status: { from: null, to: "draft" }, toClinicId: { from: null, to: destination.clinicId }, reason: { from: null, to: "[redacted]" } },
      tx,
    );
    return { ok: true, referralId: created.id } as const;
  });
}

/** The referral, its linked appointment and the viewer's side, or null if it's not theirs to see. */
async function loadForChange(tx: Tx, viewer: ReferralViewer, id: string) {
  const [row] = await tx
    .select({ referral: referrals, appointment: appointments })
    .from(referrals)
    .leftJoin(appointments, eq(appointments.id, referrals.appointmentId))
    .where(eq(referrals.id, id))
    .limit(1);
  const side = row && (await sideOf(viewer, row.referral, tx));
  return side ? { ...row, side } : null;
}

/**
 * The appointment, if this referral may be linked to it. Locked until the transaction ends, so
 * it can't be cancelled or rescheduled between this check and the link being saved.
 */
async function lockLinkable(tx: Tx, referral: Referral, appointmentId: unknown, now: Date) {
  if (!isId(appointmentId)) return null;
  // Lock first and check after: the wait may end with the appointment changed.
  const [locked] = await tx.select().from(appointments).where(eq(appointments.id, appointmentId)).for("update");
  if (!locked || !isLive(locked, now)) return null;
  const [ok] = await tx
    .select({ id: appointments.id })
    .from(appointments)
    .innerJoin(practitioners, eq(practitioners.id, appointments.practitionerId))
    .where(and(eq(appointments.id, appointmentId), linkable(referral, now)))
    .limit(1);
  return ok ? locked : null;
}

/** The verb in the audit row for each move, e.g. "referral.accept". */
const AUDIT_VERB: Record<Exclude<ReferralStatus, "draft">, string> = {
  sent: "send",
  received: "receive",
  needs_info: "request_info",
  accepted: "accept",
  booked: "book",
  completed: "complete",
  declined: "decline",
  cancelled: "cancel",
};

const noteField = optionalText(REFERRAL_TEXT_MAX, "note").transform((v) => v || null);

/**
 * Moves a referral to another status. `to`, the note and the appointment id come from the
 * browser: the rules decide whether this viewer may make that move from the current status.
 */
export async function moveReferral(
  viewer: ClinicViewer,
  id: string,
  to: string,
  { note: noteInput, appointmentId }: { note?: unknown; appointmentId?: unknown } = {},
  now = new Date(),
): Promise<Result> {
  if (!isId(id)) return refused("not_found");
  const note = parse<string | null, "note">(noteField, noteInput);
  if (!note.ok) return note;

  return db.transaction(async (tx) => {
    const found = await loadForChange(tx, viewer, id);
    if (!found) return refused("not_found");
    const { referral, side } = found;

    const move = allowedMoves(side, { status: referral.status, appointment: found.appointment }, now).find((m) => m.to === to);
    if (!move || move.to === "draft") return refused("forbidden");
    if (move.noteRequired && !note.data) return refused("note");

    const booking = move.to === "booked" ? await lockLinkable(tx, referral, appointmentId, now) : null;
    if (move.to === "booked" && !booking) return refused("appointment");

    const updated = await tx
      .update(referrals)
      .set({
        ...statusFields(move.to, referral.urgency, now, booking?.endsAt),
        ...(move.to === "sent" && { sentAt: now }),
        ...(booking && { appointmentId: booking.id }),
      })
      .where(and(eq(referrals.id, id), eq(referrals.status, referral.status)))
      .returning({ id: referrals.id });
    // Someone else changed it between our read and our write.
    if (!updated.length) return refused("stale");

    await tx.insert(referralEvents).values({
      referralId: id, type: "status_changed", fromStatus: referral.status, toStatus: move.to,
      actorUserId: viewer.userId, actorRole: viewer.role, side, note: note.data, at: now,
    });
    // Free text can hold health details, so the audit log says a note was given, not what it said.
    const diff: AuditDiff = {
      status: { from: referral.status, to: move.to },
      ...(booking && { appointmentId: { from: referral.appointmentId, to: booking.id } }),
      ...(note.data && { note: { from: null, to: "[redacted]" } }),
    };
    await audit(viewer.userId, `referral.${AUDIT_VERB[move.to]}`, "referrals", id, diff, tx);
    return { ok: true } as const;
  });
}

/** Links another appointment to a booked referral whose appointment fell through. */
export async function relinkReferral(viewer: ClinicViewer, id: string, appointmentId: unknown, now = new Date()): Promise<Result> {
  if (!isId(id)) return refused("not_found");
  return db.transaction(async (tx) => {
    const found = await loadForChange(tx, viewer, id);
    if (!found) return refused("not_found");
    const { referral, side } = found;
    if (side !== "receiver" || !needsNewAppointment({ status: referral.status, appointment: found.appointment }, now)) return refused("forbidden");

    const booking = await lockLinkable(tx, referral, appointmentId, now);
    if (!booking) return refused("appointment");

    const old = referral.appointmentId;
    const updated = await tx
      .update(referrals)
      .set({ ...statusFields("booked", referral.urgency, now, booking.endsAt), appointmentId: booking.id })
      // The status doesn't change here, so the old link is what shows nobody got there first.
      .where(and(eq(referrals.id, id), eq(referrals.status, "booked"), old ? eq(referrals.appointmentId, old) : isNull(referrals.appointmentId)))
      .returning({ id: referrals.id });
    if (!updated.length) return refused("stale");

    await tx.insert(referralEvents).values({
      referralId: id, type: "appointment_changed", actorUserId: viewer.userId, actorRole: viewer.role, side, at: now,
    });
    await audit(viewer.userId, "referral.relink", "referrals", id, { appointmentId: { from: old, to: booking.id } }, tx);
    return { ok: true } as const;
  });
}

/**
 * Points booked referrals at the appointment that replaced theirs, with a new due time. Runs in
 * the reschedule's transaction, once the new appointment exists (bookSlot, approve).
 */
export async function moveReferralLinks(
  tx: Tx,
  oldAppointmentId: string,
  replacement: { id: string; endsAt: Date },
  actorUserId: string,
  actorRole: "patient" | "practitioner" | "staff",
  now = new Date(),
) {
  const linked = await tx
    .select({ id: referrals.id, urgency: referrals.urgency })
    .from(referrals)
    .where(and(eq(referrals.appointmentId, oldAppointmentId), eq(referrals.status, "booked")))
    .orderBy(asc(referrals.id))
    .for("update");
  for (const r of linked) {
    await tx
      .update(referrals)
      .set({ ...statusFields("booked", r.urgency, now, replacement.endsAt), appointmentId: replacement.id })
      .where(eq(referrals.id, r.id));
    await tx.insert(referralEvents).values({
      referralId: r.id, type: "appointment_changed", actorUserId, actorRole, side: actorRole === "patient" ? "patient" : "receiver", at: now,
    });
    await audit(actorUserId, "referral.relink", "referrals", r.id, { appointmentId: { from: oldAppointmentId, to: replacement.id } }, tx);
  }
}

/**
 * The visit a booked referral was waiting for is off. The receiving clinic has to link another
 * appointment, so their time to act starts now, not after a visit that won't happen. Runs in
 * the transaction that cancels or declines the appointment.
 */
export async function restartBookedDeadline(tx: Tx, appointmentId: string, now = new Date()) {
  const linked = await tx
    .select({ id: referrals.id, urgency: referrals.urgency })
    .from(referrals)
    .where(and(eq(referrals.appointmentId, appointmentId), eq(referrals.status, "booked")))
    .orderBy(asc(referrals.id))
    .for("update");
  for (const r of linked) await tx.update(referrals).set(statusFields("booked", r.urgency, now)).where(eq(referrals.id, r.id));
}

/** A patient says nobody has contacted them. Recorded for both clinics; the status stays as it is. */
export async function reportNotHeardBack(viewer: ReadyViewer<"patient">, id: string, now = new Date()): Promise<Result> {
  if (!isId(id)) return refused("not_found");
  return db.transaction(async (tx) => {
    // The user first: account deletion locks them in that order too, so the two can't deadlock.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, viewer.userId)).for("key share");
    // Locked, so two clicks at once take turns and the second sees the first one's event.
    await tx.select({ id: referrals.id }).from(referrals).where(eq(referrals.id, id)).for("update");
    const found = await loadForChange(tx, viewer, id);
    if (!found) return refused("not_found");
    if (!isOpen(found.referral.status)) return refused("forbidden");

    const [recent] = await tx
      .select({ id: referralEvents.id })
      .from(referralEvents)
      .where(and(eq(referralEvents.referralId, id), eq(referralEvents.type, "not_heard_back"), gt(referralEvents.at, notHeardBackCutoff(now))))
      .limit(1);
    if (recent) return refused("too_soon");

    await tx.insert(referralEvents).values({ referralId: id, type: "not_heard_back", actorUserId: viewer.userId, actorRole: "patient", side: "patient", at: now });
    await audit(viewer.userId, "referral.not_heard_back", "referrals", id, null, tx);
    return { ok: true } as const;
  });
}
