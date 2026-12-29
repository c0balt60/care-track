import Link from "next/link";
import { listReferralsFor, needingAttention, type ClinicViewer } from "@/lib/referrals";

/** Links to the "Needs attention" list with its count (REF-5 #87). Shows nothing when it's empty. */
export default async function ReferralAttention({ viewer }: { viewer: ClinicViewer }) {
    // ponytail: loads the clinic's whole list to count it, so the count can't disagree with the page.
    const count = needingAttention(await listReferralsFor(viewer)).length;
    if (!count) return null;
    return (
        <p className="mb-6">
            <Link href="/referrals?tab=attention" className="card flex min-h-11 items-center px-4 py-3 font-medium text-red-800 hover:underline">
                {count === 1 ? "1 referral needs" : `${count} referrals need`} your clinic&apos;s attention
            </Link>
        </p>
    );
}
