// Who may move a referral, and where to (REF-2 #84).
//
// This file is pure: no database, no session. The pages use it to decide which buttons to
// show, and lib/referrals.ts uses it to decide what's allowed, so they can't disagree.
//
//   draft -> sent -> received -> accepted -> booked -> completed
//                    |  ^
//                    v  |
//                 needs_info
//
//   sent, received, needs_info -> declined
//   anything before completed  -> cancelled (declined too: that's how the sender closes it)
//
// "Overdue" isn't a status. It's worked out from due_at (isOverdue below).
import type { APPOINTMENT_STATUSES, REFERRAL_OWNERS, REFERRAL_SIDES, REFERRAL_STATUSES, REFERRAL_URGENCIES } from "./db/schema";

export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];
export type ReferralUrgency = (typeof REFERRAL_URGENCIES)[number];
export type ReferralOwner = (typeof REFERRAL_OWNERS)[number];
/** Which party someone is. Patients never move a referral; they can only say they haven't heard back. */
export type ReferralSide = (typeof REFERRAL_SIDES)[number];

export type ReferralMove = { to: ReferralStatus; side: ReferralOwner; noteRequired?: true };

const cancel: ReferralMove = { to: "cancelled", side: "sender" };
const decline: ReferralMove = { to: "declined", side: "receiver", noteRequired: true };

/** Every allowed move, by current status. Anything not listed is refused. */
const MOVES: Record<ReferralStatus, ReferralMove[]> = {
  draft: [{ to: "sent", side: "sender" }, cancel],
  sent: [{ to: "received", side: "receiver" }, decline, cancel],
  received: [{ to: "accepted", side: "receiver" }, { to: "needs_info", side: "receiver", noteRequired: true }, decline, cancel],
  needs_info: [{ to: "received", side: "sender", noteRequired: true }, decline, cancel],
  accepted: [{ to: "booked", side: "receiver" }, cancel],
  booked: [{ to: "completed", side: "receiver" }, cancel],
  declined: [cancel],
  completed: [],
  cancelled: [],
};

/** The parts of the linked appointment the rules read. */
export type LinkedAppointment = { status: (typeof APPOINTMENT_STATUSES)[number]; endsAt: Date };

/** The visit happened: it was agreed to, and its time has passed. */
const visitDone = (a: LinkedAppointment | null, now: Date) =>
  a !== null && (a.status === "confirmed" || a.status === "completed") && a.endsAt.getTime() <= now.getTime();

/** The moves this side may make right now. */
export function allowedMoves(
  side: ReferralSide,
  referral: { status: ReferralStatus; appointment: LinkedAppointment | null },
  now = new Date(),
): ReferralMove[] {
  return MOVES[referral.status].filter((m) => m.side === side && (m.to !== "completed" || visitDone(referral.appointment, now)));
}

/** An appointment a referral can be linked to: still on, and not over. */
export const isLive = (a: LinkedAppointment, now = new Date()) =>
  (a.status === "pending" || a.status === "confirmed") && a.endsAt.getTime() > now.getTime();

/**
 * A booked referral whose appointment fell through (cancelled, declined, deleted, or a request
 * nobody answered in time), so the receiving clinic has to link another one.
 */
export function needsNewAppointment(referral: { status: ReferralStatus; appointment: LinkedAppointment | null }, now = new Date()) {
  const a = referral.appointment;
  return referral.status === "booked" && (!a || !(isLive(a, now) || visitDone(a, now)));
}

/** Not finished yet. A declined referral is still open: the sender has to deal with it. */
export const isOpen = (status: ReferralStatus) => status !== "completed" && status !== "cancelled";

const OWNER: Record<ReferralStatus, ReferralOwner | null> = {
  draft: "sender",
  needs_info: "sender",
  declined: "sender",
  sent: "receiver",
  received: "receiver",
  accepted: "receiver",
  booked: "receiver",
  completed: null,
  cancelled: null,
};

/**
 * DEMO SETTINGS, NOT MEDICAL GUIDANCE. Made-up numbers of days the next owner has to act.
 * For "booked" they count from the end of the appointment, for the rest from the change.
 */
export const DEMO_DEADLINE_DAYS: Record<Exclude<ReferralStatus, "completed" | "cancelled">, Record<ReferralUrgency, number>> = {
  draft: { routine: 3, urgent: 1 },
  sent: { routine: 3, urgent: 1 },
  received: { routine: 5, urgent: 1 },
  needs_info: { routine: 5, urgent: 1 },
  accepted: { routine: 7, urgent: 2 },
  booked: { routine: 3, urgent: 1 },
  declined: { routine: 3, urgent: 1 },
};

const DAY = 24 * 60 * 60 * 1000;

/**
 * The columns that go with a status. Every write that sets due_at uses this, so a new due time
 * always clears the reminder claimed for the old one.
 */
export function statusFields(status: ReferralStatus, urgency: ReferralUrgency, now: Date, appointmentEndsAt?: Date) {
  const days = status === "completed" || status === "cancelled" ? null : DEMO_DEADLINE_DAYS[status][urgency];
  const from = status === "booked" && appointmentEndsAt ? appointmentEndsAt : now;
  return { status, nextOwner: OWNER[status], dueAt: days === null ? null : new Date(from.getTime() + days * DAY), reminderSentAt: null };
}

export const isOverdue = (dueAt: Date | null, now = new Date()) => dueAt !== null && dueAt.getTime() < now.getTime();

/** Why a referral is waiting on a clinic, in the order the reasons are shown. */
export type AttentionReason = "needs_appointment" | "declined" | "overdue";

/**
 * "Needs attention" (REF-5 #87): why this referral is waiting on whoever acts next. Empty means
 * it isn't. A booking that fell through counts right away, though its due time is still that of
 * the old appointment. This is the only definition: the list, the home count and the reminders use it.
 */
export function attentionReasons(
  r: { status: ReferralStatus; dueAt: Date | null; appointment: LinkedAppointment | null },
  now = new Date(),
): AttentionReason[] {
  const reasons: AttentionReason[] = [];
  if (needsNewAppointment(r, now)) reasons.push("needs_appointment");
  if (r.status === "declined") reasons.push("declined");
  if (isOverdue(r.dueAt, now)) reasons.push("overdue");
  return reasons;
}

/** How long a patient waits before they can say "I haven't heard back" again on the same referral. */
export const NOT_HEARD_BACK_DAYS = 7;
export const notHeardBackCutoff = (now: Date) => new Date(now.getTime() - NOT_HEARD_BACK_DAYS * DAY);
