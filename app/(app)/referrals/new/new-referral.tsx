"use client";
import { useActionState } from "react";
import type { FoundPatient } from "@/lib/patient-lookup";
import { createReferralDraft, lookupReferralPatient, type CreateReferralState, type ReferralLookupState } from "../actions";

type Destination = { clinicId: string; clinic: string; city: string; specialty: string; value: string };

/** "1990-04-12" → "Apr 12, 1990". Dates of birth are calendar days, so format in UTC. */
const born = (dob: string) => new Date(`${dob}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", dateStyle: "medium" });

function Alert({ children }: { children: string }) {
  return <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{children}</div>;
}

const option =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-line p-3 has-checked:border-accent has-checked:bg-accent-soft";

/**
 * The same two steps as the front desk's booking (book/[slotId]/staff-booking.tsx): find the
 * patient by exact name + date of birth, then fill in the referral. The name and date of birth
 * travel along in hidden fields, and the server checks them again against the chosen patient.
 */
export function NewReferral({ destinations }: { destinations: Destination[] }) {
  const [found, lookup, searching] = useActionState(lookupReferralPatient, {} as ReferralLookupState);
  const matches = found.matches;

  return (
    <div className="max-w-2xl space-y-6">
      <form action={lookup} aria-labelledby="find" className="card space-y-4 p-4 sm:p-5">
        <div>
          <h2 id="find" className="text-lg font-semibold">Find the patient</h2>
          <p className="text-sm text-muted">Full name and date of birth. Only an exact match comes up.</p>
        </div>
        {found.error && <Alert>{found.error}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="find-name" className="label">Full name</label>
            <input id="find-name" name="name" required autoComplete="off" defaultValue={found.name} className="input" />
          </div>
          <div>
            <label htmlFor="find-dob" className="label">Date of birth</label>
            <input id="find-dob" name="dob" type="date" required defaultValue={found.dob} className="input" />
          </div>
        </div>
        <button disabled={searching} className="btn btn-secondary disabled:opacity-60">{searching ? "Searching…" : "Find patient"}</button>
      </form>

      {matches?.length === 0 && (
        <p role="status" className="card p-4 sm:p-5">
          No patient named {found.name}, born {born(found.dob!)}. Check the spelling. The front desk adds new patients when booking them.
        </p>
      )}

      {matches && matches.length > 0 && (
        // Keyed on the lookup, so a new search starts fresh: one patient's reason never carries over to another's form.
        <DraftForm key={`${found.name}|${found.dob}`} name={found.name!} dob={found.dob!} matches={matches} destinations={destinations} />
      )}
    </div>
  );
}

function DraftForm({ name, dob, matches, destinations }: { name: string; dob: string; matches: FoundPatient[]; destinations: Destination[] }) {
  const [{ error, values }, create, saving] = useActionState(createReferralDraft, {} as CreateReferralState);
  const byClinic = Map.groupBy(destinations, (d) => d.clinicId);
  const urgency = values?.urgency === "urgent" ? "urgent" : "routine";

  return (
    <form action={create} aria-label="Referral" className="card space-y-4 p-4 sm:p-5">
      <input type="hidden" name="name" value={name} />
      <input type="hidden" name="dob" value={dob} />
      <fieldset className="space-y-2">
        <legend className="mb-2 text-lg font-semibold">Refer</legend>
        {matches.map((m, i) => (
          <label key={m.id} className={option}>
            <input type="radio" name="patientId" value={m.id} defaultChecked={values ? m.id === values.patientId : i === 0} required />
            <span>
              <span className="font-medium">{m.name}</span>
              <span className="block text-sm text-muted">Born {born(m.dob)}{m.phoneLast4 && ` · Phone ending ${m.phoneLast4}`}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div>
        <label htmlFor="to" className="label">Refer to</label>
        {/* Keyed, because React only applies a select's defaultValue when it mounts. */}
        <select key={values?.to} id="to" name="to" required defaultValue={values?.to ?? ""} className="input">
          <option value="" disabled>Choose a clinic and specialty</option>
          {[...byClinic].map(([id, rows]) => (
            <optgroup key={id} label={`${rows[0].clinic}, ${rows[0].city}`}>
              {rows.map((d) => <option key={d.value} value={d.value}>{d.specialty} at {d.clinic}</option>)}
            </optgroup>
          ))}
        </select>
      </div>
      <fieldset>
        <legend className="label">Urgency</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={option}><input type="radio" name="urgency" value="routine" defaultChecked={urgency === "routine"} /> Routine</label>
          <label className={option}><input type="radio" name="urgency" value="urgent" defaultChecked={urgency === "urgent"} /> Urgent</label>
        </div>
      </fieldset>
      <div>
        <label htmlFor="reason" className="label">Reason for referral</label>
        <textarea id="reason" name="reason" rows={4} required maxLength={1000} defaultValue={values?.reason} aria-describedby="reason-hint" className="input" />
        <p id="reason-hint" className="mt-1 text-sm text-muted">The receiving clinic sees this. The patient doesn&apos;t.</p>
      </div>
      {error && <Alert>{error}</Alert>}
      <button disabled={saving} className="btn btn-primary w-full disabled:opacity-60">{saving ? "Saving…" : "Save draft"}</button>
    </form>
  );
}
