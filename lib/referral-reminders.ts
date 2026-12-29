// Reminder emails to the clinic that has to act next on a referral (REF-4 #86). The daily cron
// (app/api/cron/reminders/route.ts) calls sendReferralReminders().
//
// Same claim-before-sending pattern as ./appointment-reminders.ts: reminder_sent_at is set by a
// conditional UPDATE before any email goes out, so repeated or overlapping runs send once.
//
// One reminder per deadline: every write that sets due_at clears the claim (statusFields in
// ./referral-rules.ts). That covers a booking that fell through too, since cancelling or
// declining the linked appointment gives the referral a new due time.
import { and, asc, eq, isNotNull, isNull, lt } from "drizzle-orm";
import { siteLink } from "./appointment-emails";
import type { ReminderRun } from "./appointment-reminders";
import { db } from "./db";
import { clinicStaff, practitioners, referrals, users } from "./db/schema";
import { sendEmail } from "./email";
import { referralReminderEmail } from "./email-templates";
import { logger } from "./logger";

const log = logger.child({ module: "referral-reminders" });

/** Most referrals one run handles. Anything left over is picked up next run. */
export const REFERRAL_REMINDER_BATCH = 200;

/** Counts referrals, not emails: "sent" means at least one person at the clinic was emailed. */
export async function sendReferralReminders(now = new Date()): Promise<ReminderRun> {
  const due = await db
    .select({
      id: referrals.id,
      status: referrals.status,
      dueAt: referrals.dueAt,
      nextOwner: referrals.nextOwner,
      fromClinicId: referrals.fromClinicId,
      toClinicId: referrals.toClinicId,
    })
    .from(referrals)
    // due_at < now is isOverdue() in SQL.
    .where(and(isNull(referrals.reminderSentAt), isNotNull(referrals.nextOwner), lt(referrals.dueAt, now)))
    // Least recently touched first, not oldest due: a failed attempt updates the row, so referrals
    // whose emails always fail go to the back instead of filling every batch.
    .orderBy(asc(referrals.updatedAt), asc(referrals.id))
    .limit(REFERRAL_REMINDER_BATCH);

  const run: ReminderRun = { due: due.length, sent: 0, skipped: 0, failed: 0 };

  for (const r of due) {
    // Still the deadline we read. (The query only returns rows with a due time.)
    const unchanged = and(eq(referrals.id, r.id), eq(referrals.status, r.status), eq(referrals.dueAt, r.dueAt!));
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
// ponytail: every clinic link counts, but lib/auth.ts signs staff in to their first clinic only.
// Nothing creates a second link yet; the clinic switcher that adds them settles both.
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
