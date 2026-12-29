import Link from "next/link";
import { notFound } from "next/navigation";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ArrowLeftIcon } from "@/components/icons";
import { OverdueBadge, patientStatus, ReferralBadge, referralLabel } from "@/components/referral-status";
import { Notice, noticeText, param } from "@/components/ui";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth";
import { formatDay, formatWhen } from "@/lib/dates";
import { isOverdue, needsNewAppointment, type ReferralMove, type ReferralStatus } from "@/lib/referral-rules";
import { loadReferralFor, REFERRAL_TEXT_MAX, referralErrors, type LoadedReferral } from "@/lib/referrals";
import { changeReferralStatus, notHeardBack, relinkAppointment } from "../actions";

const notices: Record<string, string> = {
  created: "Draft saved. The other clinic can't see it until you send it.",
  sent: "Referral sent.",
  received: "Marked as received.",
  needs_info: "Request for information sent.",
  accepted: "Referral accepted. Next, book the patient and link the appointment.",
  booked: "Appointment linked.",
  relinked: "New appointment linked.",
  completed: "Referral completed.",
  declined: "Referral declined. It's back with the clinic that sent it.",
  cancelled: "Referral cancelled.",
  reported: "Thanks for telling us. Both clinics can see that you haven't heard back.",
};

export default async function ReferralDetail({ params, searchParams }: PageProps<"/referrals/[id]">) {
  const viewer = await requireRole("patient", "practitioner", "staff");
  const { id } = await params;
  const sp = await searchParams;

  const found = await loadReferralFor(viewer, id);
  if (!found) notFound();
  const { referral: r, patient, fromClinic, toClinic, appointment, practitioner, side, events, moves } = found;

  // Clinics see the patient's date of birth below, so record who looked.
  if (viewer.role !== "patient") await audit(viewer.userId, "patient.view", "patients", patient.id);

  const forPatient = side === "patient";
  const timeZone = (side === "sender" ? fromClinic : toClinic).timeZone;
  const fellThrough = needsNewAppointment({ status: r.status, appointment });
  const notice = noticeText(notices, param(sp.notice));
  const error = noticeText(referralErrors, param(sp.error));
  // Only for people the appointment page will open for: the sending clinic isn't one of them.
  const canOpenAppointment =
    forPatient || (side === "receiver" && (viewer.role === "staff" || (viewer.role === "practitioner" && viewer.practitionerId === practitioner?.id)));
  const row = "border-t border-line pt-4 sm:border-0 sm:pt-0";

  return (
    <>
      <Link href={side === "receiver" ? "/referrals?tab=received" : "/referrals"} className="link mb-4 inline-flex min-h-11 items-center gap-1 text-sm">
        <ArrowLeftIcon width={16} height={16} /> Referrals
      </Link>

      {notice && <Notice>{notice}</Notice>}
      {error && <p role="alert" className="mb-6 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">{error}</p>}

      <article className="card p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{forPatient ? `${r.specialty} referral` : patient.name}</h1>
            <p className="text-muted">{fromClinic.name} to {toClinic.name}</p>
          </div>
          <span className="flex flex-wrap gap-2">
            {!forPatient && isOverdue(r.dueAt) && <OverdueBadge />}
            <ReferralBadge status={r.status} />
          </span>
        </div>

        {forPatient ? (
          <p className="mt-3">{patientStatus(r.status, fromClinic.name, toClinic.name, fellThrough)}</p>
        ) : (
          r.nextOwner && (
            <p className="mt-3">
              {r.nextOwner === side ? <strong>Your clinic&apos;s turn.</strong> : `Waiting for ${r.nextOwner === "sender" ? fromClinic.name : toClinic.name}.`}
              {r.dueAt && (
                <span className="text-muted"> Due <time dateTime={r.dueAt.toISOString()}>{formatDay(r.dueAt, timeZone)}</time> (made-up demo deadline, not medical guidance).</span>
              )}
            </p>
          )
        )}
        {!forPatient && fellThrough && <p className="mt-3 text-red-800">The linked appointment is no longer on. The receiving clinic needs to link a new one.</p>}

        <dl className="mt-6 grid gap-4 sm:grid-cols-2">
          {!forPatient && (
            <div className={row}>
              <dt className="text-sm text-muted">Patient</dt>
              <dd>
                {patient.name}
                {(patient.dob || patient.phone) && (
                  <span className="block text-sm text-muted">
                    {[
                      patient.dob && `Born ${new Date(`${patient.dob}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", dateStyle: "medium" })}`,
                      patient.phone,
                    ].filter(Boolean).join(" · ")}
                  </span>
                )}
              </dd>
            </div>
          )}
          <div className={row}>
            <dt className="text-sm text-muted">Specialty</dt>
            <dd>{r.specialty}{!forPatient && ` · ${r.urgency === "urgent" ? "Urgent" : "Routine"}`}</dd>
          </div>
          <div className={row}>
            <dt className="text-sm text-muted">From</dt>
            <dd>{fromClinic.name}<span className="block text-sm text-muted">{fromClinic.phone}</span></dd>
          </div>
          <div className={row}>
            <dt className="text-sm text-muted">To</dt>
            <dd>{toClinic.name}<span className="block text-sm text-muted">{toClinic.phone}</span></dd>
          </div>
          {appointment && practitioner && (
            <div className={row}>
              <dt className="text-sm text-muted">Appointment{fellThrough && " (no longer on)"}</dt>
              <dd>
                {canOpenAppointment ? (
                  <Link href={`/appointments/${appointment.id}`} className="link">{formatWhen(appointment.startsAt, practitioner.timeZone)}</Link>
                ) : (
                  formatWhen(appointment.startsAt, practitioner.timeZone)
                )}
                <span className="block text-sm text-muted">{practitioner.name}</span>
              </dd>
            </div>
          )}
          {!forPatient && (
            <div className={`${row} sm:col-span-2`}>
              <dt className="text-sm text-muted">Reason for referral</dt>
              <dd className="whitespace-pre-wrap">{r.reason || "Not given"}</dd>
            </div>
          )}
        </dl>

        <h2 className="mt-6 text-sm font-semibold">Timeline</h2>
        <ol className="mt-2 space-y-3 border-l-2 border-line pl-4">
          {events.map((e) => (
            <li key={e.id}>
              <p>{eventLabel(e, found)}</p>
              <p className="text-sm text-muted">
                <time dateTime={e.at.toISOString()}>{formatWhen(e.at, timeZone)}</time>
                {e.side && ` · ${e.side === "patient" ? (forPatient ? "You" : "Patient") : e.side === "sender" ? fromClinic.name : toClinic.name}`}
              </p>
              {e.note && <p className="mt-1 whitespace-pre-wrap rounded-lg bg-bg p-3 text-sm">{e.note}</p>}
            </li>
          ))}
        </ol>

        {(moves.length > 0 || found.relink || found.canReport) && (
          <div className="mt-6 flex flex-wrap items-end justify-end gap-2 border-t border-line pt-4">
            {moves.map((m) => (m.to === "booked" ? null : <MoveButton key={m.to} id={r.id} status={r.status} move={m} />))}
            {(found.relink || moves.some((m) => m.to === "booked")) && (
              <LinkAppointment found={found} canBook={viewer.role === "staff"} />
            )}
            {found.canReport && (
              <form action={notHeardBack.bind(null, r.id)}>
                <button className="btn btn-secondary">I haven&apos;t heard back</button>
              </form>
            )}
          </div>
        )}
      </article>
    </>
  );
}

/** Button text, and the dialog for the moves that take a note. */
function moveText(from: ReferralStatus, to: ReferralStatus): { button: string; title?: string; text?: string; note?: string } {
  switch (to) {
    case "sent": return { button: "Send referral" };
    case "received":
      return from === "needs_info"
        ? { button: "Send information", title: "Send the information", text: "The referral goes back to the receiving clinic.", note: "Information they asked for" }
        : { button: "Mark as received" };
    case "needs_info": return { button: "Ask for information", title: "Ask for more information", text: "The referral goes back to the sending clinic until they answer.", note: "What you need to know" };
    case "accepted": return { button: "Accept" };
    case "completed": return { button: "Mark as completed" };
    case "declined": return { button: "Decline", title: "Decline this referral?", text: "It goes back to the sending clinic, so they can find another option.", note: "Why you can't take it" };
    case "cancelled":
      return from === "declined"
        ? { button: "Close referral", title: "Close this referral?", text: "Do this once you've sorted out another option for the patient.", note: "Note (optional)" }
        : {
            button: "Cancel referral",
            title: "Cancel this referral?",
            text: from === "booked" ? "This doesn't cancel the appointment. The receiving clinic or the patient has to do that." : "This can't be undone.",
            note: "Reason (optional)",
          };
    default: return { button: referralLabel(to) };
  }
}

function MoveButton({ id, status, move }: { id: string; status: ReferralStatus; move: ReferralMove }) {
  const text = moveText(status, move.to);
  const action = changeReferralStatus.bind(null, id, move.to);
  if (!text.title) {
    return <form action={action}><button className="btn btn-primary">{text.button}</button></form>;
  }
  const field = `note-${move.to}`;
  return (
    <ConfirmDialog
      id={`move-${move.to}`}
      trigger={text.button}
      title={text.title}
      text={text.text}
      confirm={text.button}
      danger={move.to === "declined" || move.to === "cancelled"}
      action={action}
    >
      <div>
        <label htmlFor={field} className="label">{text.note}</label>
        <textarea id={field} name="note" rows={3} maxLength={REFERRAL_TEXT_MAX} required={move.noteRequired} className="input" />
        <p className="mt-1 text-sm text-muted">Both clinics see this. The patient doesn&apos;t.</p>
      </div>
    </ConfirmDialog>
  );
}

/** Pick which of the patient's upcoming appointments here is the referred visit. */
function LinkAppointment({ found: { referral, choices, relink }, canBook }: { found: LoadedReferral; canBook: boolean }) {
  if (!choices.length) {
    return (
      <p className="w-full text-sm text-muted">
        This patient has no upcoming appointment at your clinic to link.{" "}
        {canBook ? <><Link href="/clinic/book" className="link">Book one</Link>, then come back here.</> : "Ask your front desk to book one, then come back here."}
      </p>
    );
  }
  return (
    <form
      action={relink ? relinkAppointment.bind(null, referral.id) : changeReferralStatus.bind(null, referral.id, "booked")}
      className="flex w-full flex-wrap items-end gap-2"
    >
      <div className="min-w-0 flex-1 basis-60">
        <label htmlFor="appointmentId" className="label">Appointment for this referral</label>
        <select id="appointmentId" name="appointmentId" required className="input">
          {choices.map((c) => (
            <option key={c.id} value={c.id}>{formatWhen(c.startsAt, c.timeZone)} with {c.practitioner}{c.status === "pending" && " (not confirmed yet)"}</option>
          ))}
        </select>
      </div>
      <button className="btn btn-primary">Link appointment</button>
    </form>
  );
}

function eventLabel(e: LoadedReferral["events"][number], { side, fromClinic, toClinic }: LoadedReferral): string {
  if (e.type === "not_heard_back") return side === "patient" ? "You said you haven't heard back" : "The patient says they haven't heard back";
  if (e.type === "appointment_changed") return "Moved to a different appointment";
  if (e.type === "created") return "Draft created";
  if (e.fromStatus === "needs_info" && e.toStatus === "received") return side === "patient" ? `${fromClinic.name} sent the information` : "Information sent";
  if (side !== "patient") return referralLabel(e.toStatus!);
  switch (e.toStatus) {
    case "sent": return `Sent to ${toClinic.name}`;
    case "received": return `${toClinic.name} got your referral`;
    case "needs_info": return `${toClinic.name} asked for more information`;
    case "accepted": return `${toClinic.name} accepted your referral`;
    case "booked": return "Your visit was booked";
    case "declined": return `${toClinic.name} couldn't take the referral`;
    case "completed": return "Finished";
    default: return "Cancelled";
  }
}
