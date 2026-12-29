// Reminder emails to the clinic that has to act next on a referral (REF-4 #86). The daily cron
// (app/api/cron/reminders/route.ts) calls sendReferralReminders().
//
// Same claim-before-sending pattern as ./appointment-reminders.ts: reminder_sent_at is set by a
// conditional UPDATE before any email goes out, so repeated or overlapping runs send once.
//
// One reminder per deadline. Every write that sets due_at clears the claim (statusFields in
// ./referral-rules.ts). A booked referral whose appointment fell through is reminded without
// waiting for its due time, and uses up the claim for it: when the old due time passes, nothing
// more is sent. Linking a new appointment sets a new due time, so the cycle starts over.
import { and, asc, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import { siteLink } from "./appointment-emails";
import type { ReminderRun } from "./appointment-reminders";
import { db } from "./db";
import { appointments, clinicStaff, practitioners, referrals, users } from "./db/schema";
import { sendEmail } from "./email";
import { referralReminderEmail } from "./email-templates";
import { logger } from "./logger";
import { attentionReasons } from "./referral-rules";

const log = logger.child({ module: "referral-reminders" });

/** Most referrals one run handles. Anything left over is picked up next run. */
export const REFERRAL_REMINDER_BATCH = 200;

/** Counts referrals, not emails: "sent" means at least one person at the clinic was emailed. */
export async function sendReferralReminders(now = new Date()): Promise<ReminderRun> {
  const candidates = await db
    .select({
      id: referrals.id,
      status: referrals.status,
      dueAt: referrals.dueAt,
      nextOwner: referrals.nextOwner,
      fromClinicId: referrals.fromClinicId,
      toClinicId: referrals.toClinicId,
      appointmentId: referrals.appointmentId,
      appointment: { status: appointments.status, endsAt: appointments.endsAt },
    })
    .from(referrals)
    .leftJoin(appointments, eq(appointments.id, referrals.appointmentId))
    .where(
      and(
        isNull(referrals.reminderSentAt),
        isNotNull(referrals.nextOwner),
        // Booked ones are loaded early, in case their appointment fell through.
        or(lt(referrals.dueAt, now), eq(referrals.status, "booked")),
      ),
    )
    .orderBy(asc(referrals.dueAt), asc(referrals.id));

  // "Declined" alone isn't a reason to email yet: its deadline is. The limit comes after this
  // filter, so bookings that are fine can't push out ones that need a reminder.
  const due = candidates
    .filter((r) => attentionReasons(r, now).some((reason) => reason !== "declined"))
    .slice(0, REFERRAL_REMINDER_BATCH);

  const run: ReminderRun = { due: due.length, sent: 0, skipped: 0, failed: 0 };

  for (const r of due) {
    // Exactly the referral we read. The appointment is part of it because a new one that ends
    // at the same time as the old one gives the same due time.
    const unchanged = and(
      eq(referrals.id, r.id),
      eq(referrals.status, r.status),
      r.dueAt ? eq(referrals.dueAt, r.dueAt) : isNull(referrals.dueAt),
      r.appointmentId ? eq(referrals.appointmentId, r.appointmentId) : isNull(referrals.appointmentId),
    );
    const [claimed] = await db
      .update(referrals)
      .set({ reminderSentAt: now })
      .where(and(unchanged, isNull(referrals.reminderSentAt)))
      .returning({ id: referrals.id });
    if (!claimed) continue; // another run has it, or someone just acted on it

    try {
      const outcome = await remindClinic(r.id, r.nextOwner === "sender" ? r.fromClinicId : r.toClinicId);
      run[outcome]++;
    } catch (err) {
      run.failed++;
      log.error({ referralId: r.id, err }, "referral reminder failed, will retry next run");
      try {
        // Only our own claim: if the referral moved on meanwhile, this matches nothing.
        await db.update(referrals).set({ reminderSentAt: null }).where(and(unchanged, eq(referrals.reminderSentAt, now)));
      } catch (err) {
        log.error({ referralId: r.id, err }, "could not release the referral reminder claim");
      }
    }
  }

  return run;
}

/** Throws only when nobody was emailed, so a retry can't send anyone a second copy. */
async function remindClinic(referralId: string, clinicId: string): Promise<"sent" | "skipped"> {
  const recipients = await clinicEmails(clinicId);
  if (!recipients.length) {
    // Nothing to retry: the claim stays, and the referral still shows under "Needs attention".
    log.info({ referralId }, "no active account at the clinic, skipping the referral reminder");
    return "skipped";
  }

  const email = referralReminderEmail(siteLink(`/referrals/${referralId}`));
  let sent = 0;
  let lastError: unknown;
  for (const to of recipients) {
    try {
      await sendEmail({ to, ...email });
      sent++;
    } catch (err) {
      lastError = err;
    }
  }
  if (!sent) throw lastError;
  if (sent < recipients.length) {
    log.error({ referralId, sent, failed: recipients.length - sent, err: lastError }, "some referral reminder emails failed");
  }
  return "sent";
}

/**
 * The clinic's active staff, or its practitioners with active accounts when it has none. The
 * role is checked too: after an admin changes it, the old link to the clinic can still be there.
 */
async function clinicEmails(clinicId: string): Promise<string[]> {
  const staff = await db
    .select({ email: users.email })
    .from(clinicStaff)
    .innerJoin(users, eq(users.id, clinicStaff.userId))
    .where(and(eq(clinicStaff.clinicId, clinicId), eq(users.role, "staff"), isNull(users.disabledAt)));
  const people = staff.length
    ? staff
    : await db
        .select({ email: users.email })
        .from(practitioners)
        .innerJoin(users, eq(users.id, practitioners.userId))
        .where(and(eq(practitioners.clinicId, clinicId), eq(users.role, "practitioner"), isNull(users.disabledAt)));
  return people.map((p) => p.email);
}
