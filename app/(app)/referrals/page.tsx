import Link from "next/link";
import { InfoIcon, PlusIcon } from "@/components/icons";
import { OverdueBadge, patientStatus, ReferralBadge } from "@/components/referral-status";
import { EmptyState, PageHeader, param } from "@/components/ui";
import { requireRole } from "@/lib/auth";
import { formatDay } from "@/lib/dates";
import { isOverdue, needsNewAppointment } from "@/lib/referral-rules";
import { clinicIdOf, listReferralsFor, type ListedReferral } from "@/lib/referrals";

const tabs = {
  sent: { label: "Sent", side: "sender", empty: "No referrals from your clinic", text: "Refer a patient to another clinic and follow it here." },
  received: { label: "Received", side: "receiver", empty: "No referrals to your clinic", text: "Referrals from other clinics show up here once they're sent." },
} as const;

export default async function Referrals({ searchParams }: PageProps<"/referrals">) {
  const viewer = await requireRole("patient", "practitioner", "staff");
  const now = new Date();

  if (viewer.role === "patient") {
    const mine = await listReferralsFor(viewer);
    return (
      <>
        <PageHeader title="Referrals" description="Where each referral to another clinic stands." />
        {mine.length ? (
          <ReferralList>{mine.map((r) => <Row key={r.id} r={r} now={now} />)}</ReferralList>
        ) : (
          <EmptyState icon={<InfoIcon />} title="No referrals" text="When a clinic refers you to another one, you can follow it here." />
        )}
      </>
    );
  }

  if (!(await clinicIdOf(viewer))) {
    return (
      <>
        <PageHeader title="Referrals" />
        <EmptyState icon={<InfoIcon />} title="You're not linked to a clinic" text="Referrals go from one clinic to another, so you need to belong to one." />
      </>
    );
  }

  const tab = param((await searchParams).tab) === "received" ? "received" : "sent";
  // ponytail: no paging, like /appointments; finished referrals add up over the years.
  const all = await listReferralsFor(viewer);
  const list = all.filter((r) => r.side === tabs[tab].side);
  const create = <Link href="/referrals/new" className="btn btn-primary"><PlusIcon /> New referral</Link>;

  return (
    <>
      <PageHeader title="Referrals" actions={create} />
      <nav aria-label="Sent or received" className="mb-6">
        <ul className="flex gap-1 border-b border-line">
          {Object.entries(tabs).map(([key, t]) => (
            <li key={key}>
              <Link
                href={`/referrals?tab=${key}`}
                aria-current={key === tab ? "page" : undefined}
                className="-mb-px flex min-h-11 items-center gap-1.5 border-b-2 border-transparent px-3 text-sm font-medium whitespace-nowrap text-muted hover:text-ink aria-[current=page]:border-accent aria-[current=page]:text-ink"
              >
                {t.label}
                <span className="rounded-full bg-sand px-1.5 text-xs text-ink">{all.filter((r) => r.side === t.side).length}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {list.length ? (
        <ReferralList>{list.map((r) => <Row key={r.id} r={r} now={now} />)}</ReferralList>
      ) : (
        <EmptyState icon={<InfoIcon />} title={tabs[tab].empty} text={tabs[tab].text} />
      )}
    </>
  );
}

const ReferralList = ({ children }: { children: React.ReactNode }) => <ul className="space-y-3">{children}</ul>;

function Row({ r, now }: { r: ListedReferral; now: Date }) {
  const fellThrough = needsNewAppointment(r, now);
  const forPatient = r.side === "patient";
  const other = r.side === "sender" ? `To ${r.toClinic.name}` : `From ${r.fromClinic.name}`;
  const timeZone = (r.side === "sender" ? r.fromClinic : r.toClinic).timeZone;
  return (
    <li className="card card-link p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="font-semibold">
          {/* The ::after makes the whole card the link, while its name stays short. */}
          <Link href={`/referrals/${r.id}`} className="after:absolute after:inset-0 after:rounded-xl">
            {forPatient ? `${r.specialty} at ${r.toClinic.name}` : r.patient.name}
          </Link>
        </h2>
        <span className="flex flex-wrap gap-2">
          {!forPatient && isOverdue(r.dueAt, now) && <OverdueBadge />}
          <ReferralBadge status={r.status} />
        </span>
      </div>
      {forPatient ? (
        <p className="mt-1 text-muted">{patientStatus(r.status, r.fromClinic.name, r.toClinic.name, fellThrough)}</p>
      ) : (
        <>
          <p className="mt-1 text-muted">{other} · {r.specialty}{r.urgency === "urgent" && " · Urgent"}</p>
          {r.nextOwner && (
            <p className="mt-1 text-sm">
              {r.nextOwner === r.side ? <strong>Your clinic&apos;s turn</strong> : "Waiting for the other clinic"}
              {r.dueAt && <> · due {formatDay(r.dueAt, timeZone)}</>}
              {fellThrough && " · needs a new appointment"}
            </p>
          )}
        </>
      )}
    </li>
  );
}
