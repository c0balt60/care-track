import { sendDueReminders } from "@/lib/appointment-reminders";
import { isCronAuthorized } from "@/lib/cron-auth";
import { requestLogger } from "@/lib/logger";
import { pruneRateLimits } from "@/lib/rate-limit";
import { sendReferralReminders } from "@/lib/referral-reminders";
import { purgeExpiredData } from "@/lib/retention";

// Called by Vercel Cron (see vercel.json). Safe to call repeatedly: each reminder is
// claimed before it's sent, so a second call sends nothing new.
export async function GET(request: Request) {
  const log = requestLogger(request);

  if (!isCronAuthorized(request)) {
    if (!process.env.CRON_SECRET) log.error("CRON_SECRET is not set, so the reminder cron is refusing every call");
    else log.warn("reminder cron called without a valid secret");
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  // Each step runs even if an earlier one threw. A failed one is logged and makes the response a 500.
  let failedSteps = 0;
  async function step<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (err) {
      failedSteps++;
      log.error({ step: name, err }, "reminder cron step failed");
    }
  }

  // Housekeeping piggybacks on the daily cron (Vercel Hobby allows few): rate_limits doesn't
  // grow forever, and data past its retention period is deleted (#78, lib/retention.ts).
  await step("rate limits", () => pruneRateLimits());
  const purged = await step("retention", () => purgeExpiredData());
  // Emails last: a slow email provider can use up the function's time, and the steps above are quick.
  const reminders = await step("appointment reminders", () => sendDueReminders());
  const referrals = await step("referral reminders", () => sendReferralReminders());

  const result = { ...reminders, purged, referrals, failedSteps };
  log.info(result, "reminder cron finished");
  return Response.json(result, { status: failedSteps ? 500 : 200 }); // counts only: no names, no addresses
}
