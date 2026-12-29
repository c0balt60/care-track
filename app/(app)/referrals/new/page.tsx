import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeftIcon } from "@/components/icons";
import { PageHeader } from "@/components/ui";
import { requireRole } from "@/lib/auth";
import { clinicIdOf, referralDestinations } from "@/lib/referrals";
import { NewReferral } from "./new-referral";

export default async function NewReferralPage() {
  const viewer = await requireRole("practitioner", "staff");
  const clinicId = await clinicIdOf(viewer);
  if (!clinicId) notFound();

  return (
    <>
      <Link href="/referrals" className="link mb-4 inline-flex min-h-11 items-center gap-1 text-sm">
        <ArrowLeftIcon width={16} height={16} /> Referrals
      </Link>
      <PageHeader title="New referral" description="Find the patient, then choose where to refer them. It's saved as a draft until you send it." />
      <NewReferral destinations={await referralDestinations(clinicId)} />
    </>
  );
}
