// How referral statuses read on screen, for clinics and for patients (REF-3 #85).
import type { ReferralStatus } from "@/lib/referral-rules";

const badges: Record<ReferralStatus, [label: string, className: string]> = {
  draft: ["Draft", "bg-stone-100 text-stone-700"],
  sent: ["Sent", "bg-amber-50 text-amber-800"],
  received: ["Received", "bg-amber-50 text-amber-800"],
  needs_info: ["Needs information", "bg-amber-50 text-amber-800"],
  accepted: ["Accepted", "bg-green-50 text-green-800"],
  booked: ["Booked", "bg-green-50 text-green-800"],
  declined: ["Declined", "bg-red-50 text-red-700"],
  completed: ["Completed", "bg-blue-50 text-blue-800"],
  cancelled: ["Cancelled", "bg-stone-100 text-stone-700"],
};

export function ReferralBadge({ status }: { status: ReferralStatus }) {
  const [label, className] = badges[status];
  return <span className={`inline-flex shrink-0 rounded-full px-2.5 py-0.5 text-sm font-medium ${className}`}>{label}</span>;
}

export function OverdueBadge() {
  return <span className="inline-flex shrink-0 rounded-full bg-red-50 px-2.5 py-0.5 text-sm font-medium text-red-700">Overdue</span>;
}

export const referralLabel = (status: ReferralStatus) => badges[status][0];

/** What a status means for the patient, in plain words. `needsNewTime`: booked, but the visit fell through. */
export function patientStatus(status: ReferralStatus, from: string, to: string, needsNewTime = false): string {
  switch (status) {
    case "draft": return ""; // patients never see drafts
    case "sent": return `${from} sent your referral to ${to}. They haven't confirmed getting it yet.`;
    case "received": return `${to} has your referral and is looking at it.`;
    case "needs_info": return `${to} asked ${from} for more information.`;
    case "accepted": return `${to} accepted your referral. Next, they book your visit.`;
    case "booked": return needsNewTime ? `Your visit with ${to} needs a new time.` : `Your visit with ${to} is booked.`;
    case "declined": return `${to} can't take this referral. ${from} decides what happens next.`;
    case "completed": return "Your visit is done, and this referral is finished.";
    case "cancelled": return `This referral was cancelled. Contact ${from} if you have questions.`;
  }
}
