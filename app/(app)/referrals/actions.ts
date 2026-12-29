"use server";

// Server actions for referrals (REF-3 #85). The viewer always comes from the session. Ids, the
// target status and form fields come from the browser and aren't trusted: lib/referrals.ts
// checks them against the rules before changing anything.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getViewerAs } from "@/lib/auth";
import { dob } from "@/lib/patient-details";
import { lookupPatients, type FoundPatient } from "@/lib/patient-lookup";
import { LIMITS, rateLimit } from "@/lib/rate-limit";
import { clinicIdOf, createReferral, moveReferral, referralErrors, relinkReferral, reportNotHeardBack } from "@/lib/referrals";
import { parse, requiredText } from "@/lib/validation";

type Outcome = Awaited<ReturnType<typeof moveReferral>>;

/** Refreshes the pages that show the referral, then shows the result on its page. */
function finish(id: string, result: Outcome, notice: string): never {
  const here = `/referrals/${encodeURIComponent(id)}`;
  revalidatePath(here);
  revalidatePath("/referrals");
  if (result.ok) redirect(`${here}?notice=${notice}`);
  // not_found: send them back and let the page itself 404, without saying why.
  redirect(result.error === "not_found" ? here : `${here}?error=${result.error}`);
}

const toLogin = (id: string) => redirect(`/login?next=${encodeURIComponent(`/referrals/${id}`)}`);

/** Moves the referral to `to`. Both are bound by the page, and both are checked again. */
export async function changeReferralStatus(id: string, to: string, form: FormData) {
  const viewer = (await getViewerAs("practitioner", "staff")) ?? toLogin(id);
  // Only shown when the move worked, so `to` is a real status by then.
  finish(id, await moveReferral(viewer, id, to, { note: form.get("note"), appointmentId: form.get("appointmentId") }), to);
}

export async function relinkAppointment(id: string, form: FormData) {
  const viewer = (await getViewerAs("practitioner", "staff")) ?? toLogin(id);
  finish(id, await relinkReferral(viewer, id, form.get("appointmentId")), "relinked");
}

export async function notHeardBack(id: string) {
  const viewer = (await getViewerAs("patient")) ?? toLogin(id);
  finish(id, await reportNotHeardBack(viewer, id), "reported");
}

// ---------- Creating ----------
//
// Both run through useActionState (new/new-referral.tsx), like the front desk's booking, so the
// patient's name and date of birth travel in the POST body and never reach a URL.

export type ReferralLookupState = { error?: string; name?: string; dob?: string; matches?: FoundPatient[] };

/**
 * Finds the patient to refer, by exact name + date of birth. Separate from the booking page's
 * lookupPatient, which is for staff only: practitioners refer too. Same match and audit rows,
 * and the same rate-limit key, so having two forms doesn't give anyone more guesses.
 */
export async function lookupReferralPatient(_prev: ReferralLookupState, form: FormData): Promise<ReferralLookupState> {
  const viewer = await getViewerAs("practitioner", "staff");
  if (!viewer || !(await clinicIdOf(viewer))) return { error: referralErrors.no_clinic };

  const today = new Date().toISOString().slice(0, 10);
  const input = parse(z.object({ name: requiredText(200, "name"), dob: dob(today, "dob") }), form);
  if (!input.ok) {
    return { error: input.error === "name" ? "Enter the patient's full name." : "Enter the patient's date of birth (a real date, not in the future)." };
  }
  if (await rateLimit(`patient-lookup:user:${viewer.userId}`, LIMITS.patientLookupPerUser)) {
    return { error: "Too many patient lookups. Try again in a few minutes." };
  }
  return { ...input.data, matches: await lookupPatients(viewer.userId, input.data.name, input.data.dob) };
}

/** What was picked and typed comes back with an error: React resets a form after its action runs. */
export type CreateReferralState = { error?: string; values?: Record<"patientId" | "to" | "urgency" | "reason", string> };

/** Saves a draft for the looked-up patient, then opens it. */
export async function createReferralDraft(_prev: CreateReferralState, form: FormData): Promise<CreateReferralState> {
  const typed = (field: string) => String(form.get(field) ?? "");
  const failed = (error: string) => ({
    error,
    values: { patientId: typed("patientId"), to: typed("to"), urgency: typed("urgency"), reason: typed("reason") },
  });

  const viewer = await getViewerAs("practitioner", "staff");
  if (!viewer) return failed(referralErrors.no_clinic);
  if (await rateLimit(`referral:user:${viewer.userId}`, LIMITS.referralPerUser)) return failed("Too many new referrals. Try again later.");

  const result = await createReferral(viewer, form);
  if (!result.ok) return failed(referralErrors[result.error]);
  revalidatePath("/referrals");
  redirect(`/referrals/${result.referralId}?notice=created`);
}
