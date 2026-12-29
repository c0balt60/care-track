// @vitest-environment node
// Runs the real migrations on an in-memory Postgres (PGlite), so it needs no Docker or DATABASE_URL.
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approve, cancel, decline } from "./appointments";
import type { ReadyViewer } from "./auth";
import { bookSlot, slotIdFor } from "./booking";
import { db } from "./db";
import * as schema from "./db/schema";
import { DEMO_DEADLINE_DAYS, NOT_HEARD_BACK_DAYS, type ReferralStatus } from "./referral-rules";
import {
  clinicIdOf, createReferral, listReferralsFor, loadReferralFor, moveReferral, needingAttention, referralDestinations, relinkReferral, reportNotHeardBack, type ClinicViewer,
} from "./referrals";

vi.mock("./db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { btree_gist } = await import("@electric-sql/pglite/contrib/btree_gist");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("./db/schema");
  return { db: drizzle(new PGlite({ extensions: { btree_gist } }), { schema }) };
});

const NOW = new Date("2030-01-07T12:00:00Z");
const DAY = 86_400_000;
const later = (days: number, from = NOW) => new Date(from.getTime() + days * DAY);

type Patient = ReadyViewer<"patient">;
// X sends to Y. Z has nothing to do with it.
let x: string, y: string;
let staffX: ClinicViewer, staffY: ClinicViewer, staffZ: ClinicViewer, pracX: ClinicViewer, pracY: ClinicViewer, solo: ClinicViewer;
let alice: Patient, bob: Patient;

const account = async (name: string, role: "patient" | "practitioner" | "staff") => {
  const [u] = await db.insert(schema.users).values({ email: `${name}@test`, name, role }).returning();
  return { userId: u.id, name, email: u.email };
};
async function clinicWithStaff(name: string) {
  const [c] = await db.insert(schema.clinics).values({ name, address: "1 Main St", city: "Troy, NY", phone: "555-0100", timeZone: "UTC" }).returning();
  const a = await account(`staff-${name}`, "staff");
  await db.insert(schema.clinicStaff).values({ clinicId: c.id, userId: a.userId });
  return { id: c.id, staff: { ...a, role: "staff", clinicId: c.id } as ClinicViewer };
}
async function practitioner(name: string, clinicId: string | null, bookingMode: "instant" | "approval" = "instant") {
  const a = await account(name, "practitioner");
  const [p] = await db
    .insert(schema.practitioners)
    .values({ userId: a.userId, clinicId, name, credentials: "MD", specialty: "Dermatology", city: "Troy, NY", timeZone: "UTC", slotMinutes: 30, bookingMode, verifiedAt: NOW })
    .returning();
  await db.insert(schema.availabilityRules).values([0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ practitionerId: p.id, weekday, startTime: "09:00", endTime: "17:00" })));
  return { ...a, role: "practitioner", practitionerId: p.id } as ClinicViewer & { practitionerId: string };
}
async function patient(name: string, phone: string): Promise<Patient> {
  const a = await account(name, "patient");
  const [p] = await db.insert(schema.patients).values({ userId: a.userId, name, dob: "1990-01-01", phone }).returning();
  return { ...a, role: "patient", patientId: p.id };
}
const practitionerIdOf = (v: ClinicViewer) => (v.role === "practitioner" ? v.practitionerId : "");

let hour = 0;
async function appointment(who: Patient, prac: ClinicViewer, status: "pending" | "confirmed" | "cancelled" | "declined" = "confirmed", startsAt = later(2)) {
  const start = new Date(startsAt.getTime() + hour++ * 3_600_000); // never overlapping
  const [a] = await db
    .insert(schema.appointments)
    .values({ practitionerId: practitionerIdOf(prac), patientId: who.patientId, startsAt: start, endsAt: new Date(start.getTime() + 1_800_000), status, bookedBy: "staff" })
    .returning();
  return a;
}

/** A referral for Alice from X to Y, put straight into `status`. */
async function referral(status: ReferralStatus, appointmentId: string | null = null, extra: Partial<typeof schema.referrals.$inferInsert> = {}) {
  const [r] = await db
    .insert(schema.referrals)
    .values({
      patientId: alice.patientId, fromClinicId: x, toClinicId: y, specialty: "Dermatology", reason: "Secret reason", status, appointmentId,
      sentAt: status === "draft" ? null : NOW, dueAt: NOW, reminderSentAt: NOW, ...extra,
    })
    .returning();
  return r.id;
}
const get = async (id: string) => (await db.select().from(schema.referrals).where(eq(schema.referrals.id, id)))[0];
const eventsOf = (id: string) => db.select().from(schema.referralEvents).where(eq(schema.referralEvents.referralId, id)).orderBy(schema.referralEvents.seq);
const auditOf = (id: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.entityId, id));

beforeAll(async () => {
  await migrate(db as unknown as Parameters<typeof migrate>[0], { migrationsFolder: "./drizzle" });
  const [cx, cy, cz] = [await clinicWithStaff("X"), await clinicWithStaff("Y"), await clinicWithStaff("Z")];
  [x, y] = [cx.id, cy.id];
  [staffX, staffY, staffZ] = [cx.staff, cy.staff, cz.staff];
  pracX = await practitioner("Dr X", x);
  pracY = await practitioner("Dr Y", y);
  solo = await practitioner("Dr Solo", null);
  alice = await patient("Alice", "555-0101");
  bob = await patient("Bob", "555-0102");
});
beforeEach(async () => {
  hour = 0;
  await db.delete(schema.referrals);
  await db.delete(schema.appointments);
});
afterEach(() => void vi.restoreAllMocks());

describe("the whole way through", () => {
  it("goes from draft to completed, with an event, an audit row, an owner and a due time at each step", async () => {
    const created = await createReferral(
      staffX,
      { patientId: alice.patientId, name: " alice ", dob: "1990-01-01", to: `${y}:Dermatology`, urgency: "urgent", reason: "Odd mole on arm" },
      NOW,
    );
    if (!created.ok) throw new Error(created.error);
    const id = created.referralId;
    expect(await get(id)).toMatchObject({ status: "draft", nextOwner: "sender", fromClinicId: x, toClinicId: y, sentAt: null, dueAt: later(DEMO_DEADLINE_DAYS.draft.urgent) });

    const appt = await appointment(alice, pracY);
    const ok = { ok: true };
    expect(await moveReferral(staffX, id, "sent", {}, NOW)).toEqual(ok);
    expect(await get(id)).toMatchObject({ sentAt: NOW, nextOwner: "receiver" });
    expect(await moveReferral(staffY, id, "received", {}, NOW)).toEqual(ok);
    expect(await moveReferral(pracY, id, "needs_info", { note: "Which arm?" }, NOW)).toEqual(ok);
    expect(await get(id)).toMatchObject({ nextOwner: "sender" });
    expect(await moveReferral(pracX, id, "received", { note: "The left one" }, NOW)).toEqual(ok);
    expect(await moveReferral(staffY, id, "accepted", {}, NOW)).toEqual(ok);
    expect(await moveReferral(staffY, id, "booked", { appointmentId: appt.id }, NOW)).toEqual(ok);
    expect(await get(id)).toMatchObject({ appointmentId: appt.id, dueAt: later(DEMO_DEADLINE_DAYS.booked.urgent, appt.endsAt) });
    expect(await moveReferral(staffY, id, "completed", {}, NOW)).toEqual({ ok: false, error: "forbidden" }); // not yet
    expect(await moveReferral(staffY, id, "completed", {}, later(5))).toEqual(ok);
    expect(await get(id)).toMatchObject({ status: "completed", nextOwner: null, dueAt: null });

    const events = await eventsOf(id);
    expect(events.map((e) => [e.fromStatus, e.toStatus, e.side])).toEqual([
      [null, "draft", "sender"], ["draft", "sent", "sender"], ["sent", "received", "receiver"], ["received", "needs_info", "receiver"],
      ["needs_info", "received", "sender"], ["received", "accepted", "receiver"], ["accepted", "booked", "receiver"], ["booked", "completed", "receiver"],
    ]);
    const trail = await auditOf(id);
    expect(trail.map((r) => r.action)).toEqual([
      "referral.create", "referral.send", "referral.receive", "referral.request_info", "referral.receive", "referral.accept", "referral.book", "referral.complete",
    ]);
    // It says a reason and notes were given, not what they said.
    expect(JSON.stringify(trail)).toContain("[redacted]");
    expect(JSON.stringify(trail)).not.toMatch(/mole|arm\?|left one/);
  });

  it("a declined referral stays with the sender until they close it", async () => {
    const id = await referral("sent");
    expect(await moveReferral(staffY, id, "declined", { note: "Full" }, NOW)).toEqual({ ok: true });
    expect(await get(id)).toMatchObject({ status: "declined", nextOwner: "sender", reminderSentAt: null });
    expect(await moveReferral(staffX, id, "cancelled", {}, NOW)).toEqual({ ok: true });
    expect(await get(id)).toMatchObject({ status: "cancelled", nextOwner: null });
  });
});

describe("refused moves", () => {
  it("needs a note where the rules say so, and refuses one that's too long", async () => {
    const id = await referral("received");
    for (const to of ["declined", "needs_info"]) expect(await moveReferral(staffY, id, to, { note: "  " }, NOW)).toEqual({ ok: false, error: "note" });
    expect(await moveReferral(staffY, id, "declined", { note: "x".repeat(1001) }, NOW)).toEqual({ ok: false, error: "note" });
    expect(await eventsOf(id)).toEqual([]);
  });

  it("refuses the wrong side, a made-up status and going back to draft", async () => {
    const id = await referral("sent");
    expect(await moveReferral(staffX, id, "received", {}, NOW)).toEqual({ ok: false, error: "forbidden" });
    expect(await moveReferral(staffY, id, "cancelled", {}, NOW)).toEqual({ ok: false, error: "forbidden" });
    expect(await moveReferral(staffX, id, "draft", {}, NOW)).toEqual({ ok: false, error: "forbidden" });
    expect(await moveReferral(staffX, id, "constructor", {}, NOW)).toEqual({ ok: false, error: "forbidden" });
    expect((await get(id)).status).toBe("sent");
  });

  it("reports stale, and writes nothing, when the status changes between the read and the write", async () => {
    const id = await referral("sent");
    const real = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(((fn: (tx: unknown) => unknown) =>
      real(async (tx) => {
        const update = tx.update.bind(tx);
        // Someone else's change lands just before our UPDATE. Queries run in the order they're sent.
        tx.update = ((table: never) => {
          void tx.execute(sql`update referrals set status = 'cancelled'`).then(() => {});
          return update(table);
        }) as typeof tx.update;
        return fn(tx);
      })) as never);
    expect(await moveReferral(staffY, id, "received", {}, NOW)).toEqual({ ok: false, error: "stale" });
    expect(await eventsOf(id)).toEqual([]);
    expect(await auditOf(id)).toEqual([]);
  });

  it("lets only one of two moves made at once win", async () => {
    const id = await referral("received");
    const results = await Promise.all([moveReferral(staffY, id, "accepted", {}, NOW), moveReferral(staffX, id, "cancelled", {}, NOW), moveReferral(staffX, id, "cancelled", {}, NOW)]);
    expect(await eventsOf(id)).toHaveLength(results.filter((r) => r.ok).length);
    expect(results.some((r) => !r.ok)).toBe(true);
  });
});

describe("who can see a referral", () => {
  it("both clinics' staff and practitioners and the patient, and nobody else", async () => {
    const id = await referral("sent");
    for (const v of [staffX, pracX, staffY, pracY, alice]) expect(await loadReferralFor(v, id, NOW), v.name).not.toBeNull();
    for (const v of [staffZ, solo, bob]) {
      expect(await loadReferralFor(v, id, NOW), v.name).toBeNull();
      expect(await listReferralsFor(v), v.name).toEqual([]);
    }
    for (const v of [staffZ, solo]) expect(await moveReferral(v, id, "received", {}, NOW), v.name).toEqual({ ok: false, error: "not_found" });
    expect(await moveReferral(staffY, "1 OR 1=1", "received", {}, NOW)).toEqual({ ok: false, error: "not_found" });
    expect(await moveReferral(staffY, "00000000-0000-4000-8000-000000000000", "received", {}, NOW)).toEqual({ ok: false, error: "not_found" });
  });

  it("a practitioner without a clinic has none, and grants nothing", async () => {
    expect(await clinicIdOf(solo)).toBeNull();
    const input = { patientId: alice.patientId, name: "Alice", dob: "1990-01-01", to: `${y}:Dermatology`, urgency: "routine", reason: "x" };
    expect(await createReferral(solo, input, NOW)).toEqual({ ok: false, error: "no_clinic" });
  });

  it("hides drafts, and drafts cancelled before sending, from the receiving clinic and the patient", async () => {
    const draft = await referral("draft");
    const dropped = await referral("draft");
    expect(await moveReferral(staffX, dropped, "cancelled", {}, NOW)).toEqual({ ok: true });
    for (const id of [draft, dropped]) {
      for (const v of [staffY, pracY, alice]) expect(await loadReferralFor(v, id, NOW), v.name).toBeNull();
      expect(await moveReferral(staffY, id, "received", {}, NOW)).toEqual({ ok: false, error: "not_found" });
      expect(await reportNotHeardBack(alice, id, NOW)).toEqual({ ok: false, error: "not_found" });
      expect(await loadReferralFor(pracX, id, NOW)).not.toBeNull();
    }
    for (const v of [staffY, pracY, alice]) expect(await listReferralsFor(v), v.name).toEqual([]);
    expect(await listReferralsFor(staffX)).toHaveLength(2);
  });

  it("gives patients no notes, no reason, and nothing from before it was sent", async () => {
    const created = await createReferral(staffX, { patientId: alice.patientId, name: "Alice", dob: "1990-01-01", to: `${y}:Dermatology`, urgency: "routine", reason: "Secret reason" }, NOW);
    if (!created.ok) throw new Error(created.error);
    const id = created.referralId;
    await moveReferral(staffX, id, "sent", {}, NOW);
    await moveReferral(staffY, id, "declined", { note: "Secret note" }, NOW);

    const mine = await loadReferralFor(alice, id, NOW);
    expect(mine!.events.map((e) => e.toStatus)).toEqual(["sent", "declined"]);
    expect(JSON.stringify([mine, await listReferralsFor(alice)])).not.toMatch(/Secret/);
    const theirs = await loadReferralFor(staffY, id, NOW);
    expect(theirs!.events.map((e) => [e.toStatus, e.note])).toEqual([["sent", null], ["declined", "Secret note"]]);
    expect(theirs!.referral.reason).toBe("Secret reason");
  });

  it("shows the patient's full phone to the receiving clinic only", async () => {
    const id = await referral("sent");
    expect((await loadReferralFor(staffY, id, NOW))!.patient.phone).toBe("555-0101");
    expect((await loadReferralFor(staffX, id, NOW))!.patient.phone).toBeNull();
  });

  it("lists each referral with the viewer's side", async () => {
    const id = await referral("sent");
    expect((await listReferralsFor(pracX)).map((r) => [r.id, r.side])).toEqual([[id, "sender"]]);
    expect((await listReferralsFor(pracY)).map((r) => [r.id, r.side])).toEqual([[id, "receiver"]]);
    expect((await listReferralsFor(alice)).map((r) => [r.id, r.side])).toEqual([[id, "patient"]]);
  });
});

describe("needs attention", () => {
  const listed = async (viewer: Parameters<typeof listReferralsFor>[0]) =>
    needingAttention(await listReferralsFor(viewer), NOW).map((r) => [r.id, r.reasons]);

  it("is on the list of the clinic that must act, and nobody else's", async () => {
    const [soon, past] = [{ dueAt: later(1) }, { dueAt: later(-1) }];
    const sender = { nextOwner: "sender" } as const;
    const receiver = { nextOwner: "receiver" } as const;
    const draft = await referral("draft", null, { ...past, ...sender });
    const declined = await referral("declined", null, { ...soon, ...sender });
    const sent = await referral("sent", null, { ...past, ...receiver, dueAt: later(-2) });
    const broken = await referral("booked", (await appointment(alice, pracY, "cancelled")).id, { ...soon, ...receiver });
    // Not these: nothing is late or wrong.
    await referral("draft", null, { ...soon, ...sender });
    await referral("accepted", null, { ...soon, ...receiver });
    await referral("booked", (await appointment(alice, pracY)).id, { ...soon, ...receiver });
    await referral("completed", null, { dueAt: null, nextOwner: null });

    for (const v of [staffX, pracX]) expect(await listed(v), v.name).toEqual([[draft, ["overdue"]], [declined, ["declined"]]]);
    for (const v of [staffY, pracY]) expect(await listed(v), v.name).toEqual([[sent, ["overdue"]], [broken, ["needs_appointment"]]]);
    for (const v of [staffZ, solo, alice, bob]) expect(await listed(v), v.name).toEqual([]);
  });

  it("puts urgent ones first, then the oldest due", async () => {
    const add = (urgency: "routine" | "urgent", days: number) => referral("sent", null, { urgency, nextOwner: "receiver", dueAt: later(days) });
    const [r1, u1, r3, u2] = [await add("routine", -1), await add("urgent", -1), await add("routine", -3), await add("urgent", -2)];
    expect((await listed(staffY)).map(([id]) => id)).toEqual([u2, u1, r3, r1]);
  });
});

describe("createReferral", () => {
  const input = () => ({ patientId: alice.patientId, name: "Alice", dob: "1990-01-01", to: `${y}:Dermatology`, urgency: "routine", reason: "Check" });

  it("refuses a mismatched patient, a bad destination, and missing fields, and saves nothing", async () => {
    const cases: [object, string][] = [
      [{ patientId: bob.patientId }, "mismatch"],
      [{ dob: "1991-01-01" }, "mismatch"],
      [{ to: `${x}:Dermatology` }, "to"], // their own clinic
      [{ to: `${y}:Alice Smith, 555-0101` }, "to"], // free text in place of a specialty
      [{ to: undefined }, "to"],
      [{ urgency: "stat" }, "urgency"],
      [{ reason: " " }, "reason"],
    ];
    for (const [change, error] of cases) expect(await createReferral(staffX, { ...input(), ...change }, NOW)).toEqual({ ok: false, error });
    expect(await db.select().from(schema.referrals)).toEqual([]);
  });

  it("offers other clinics' verified specialties only", async () => {
    expect((await referralDestinations(x)).map((d) => d.value)).toEqual([`${y}:Dermatology`]);
  });

  it("the database also refuses a referral from a clinic to itself", async () => {
    await expect(referral("draft", null, { toClinicId: x })).rejects.toMatchObject({ cause: expect.objectContaining({ constraint: "referrals_clinics_differ_check" }) });
  });
});

describe("booking", () => {
  it("links only a live appointment for this patient with a practitioner at the receiving clinic", async () => {
    const id = await referral("accepted");
    const bad = {
      "someone else's": (await appointment(bob, pracY)).id,
      "at the sending clinic": (await appointment(alice, pracX)).id,
      "with a solo practitioner": (await appointment(alice, solo)).id,
      cancelled: (await appointment(alice, pracY, "cancelled")).id,
      declined: (await appointment(alice, pracY, "declined")).id,
      past: (await appointment(alice, pracY, "confirmed", later(-3))).id,
      missing: undefined,
      malformed: "x",
    };
    for (const [why, appointmentId] of Object.entries(bad)) {
      expect(await moveReferral(staffY, id, "booked", { appointmentId }, NOW), why).toEqual({ ok: false, error: "appointment" });
    }
    const good = await appointment(alice, pracY, "pending");
    expect((await loadReferralFor(staffY, id, NOW))!.choices.map((c) => c.id)).toEqual([good.id]);
    expect((await loadReferralFor(staffX, id, NOW))!.choices).toEqual([]);
    expect(await moveReferral(staffY, id, "booked", { appointmentId: good.id }, NOW)).toEqual({ ok: true });
  });

  it("can be relinked once the appointment is cancelled, declined or deleted, but not before", async () => {
    const first = await appointment(alice, pracY);
    const id = await referral("booked", first.id);
    const second = await appointment(alice, pracY, "pending");
    const third = await appointment(alice, pracY);
    const fourth = await appointment(alice, pracY);
    expect(await relinkReferral(staffY, id, second.id, NOW)).toEqual({ ok: false, error: "forbidden" });

    await cancel(staffY, first.id, "Away", NOW);
    expect(await relinkReferral(staffX, id, second.id, NOW)).toEqual({ ok: false, error: "forbidden" }); // the sender can't
    expect(await relinkReferral(staffZ, id, second.id, NOW)).toEqual({ ok: false, error: "not_found" });
    expect(await relinkReferral(staffY, id, first.id, NOW)).toEqual({ ok: false, error: "appointment" });
    expect(await relinkReferral(staffY, id, second.id, NOW)).toEqual({ ok: true });
    expect(await get(id)).toMatchObject({ status: "booked", appointmentId: second.id, dueAt: later(DEMO_DEADLINE_DAYS.booked.routine, second.endsAt), reminderSentAt: null });

    await decline(staffY, second.id, null, NOW);
    expect(await relinkReferral(staffY, id, third.id, NOW)).toEqual({ ok: true });

    await db.delete(schema.appointments).where(eq(schema.appointments.id, third.id)); // retention, demo refresh
    expect(await get(id)).toMatchObject({ status: "booked", appointmentId: null });
    expect(await relinkReferral(staffY, id, fourth.id, NOW)).toEqual({ ok: true });

    expect((await eventsOf(id)).map((e) => e.type)).toEqual(Array(3).fill("appointment_changed"));
    expect((await auditOf(id)).map((r) => r.action)).toEqual(Array(3).fill("referral.relink"));
  });
});

describe("when the linked appointment is called off", () => {
  it("gives the receiving clinic a new deadline from now, and a new reminder", async () => {
    const cancelled = await appointment(alice, pracY, "confirmed", later(20));
    const requested = await appointment(alice, pracY, "pending", later(20));
    const other = await appointment(alice, pracY, "confirmed", later(20));
    const [a, b, untouched, closed] = [
      await referral("booked", cancelled.id, { urgency: "urgent", dueAt: later(21) }),
      await referral("booked", requested.id, { dueAt: later(23) }),
      await referral("booked", other.id, { dueAt: later(23) }),
      await referral("completed", cancelled.id, { dueAt: null }),
    ];
    await cancel(staffY, cancelled.id, "Away", NOW);
    await decline(staffY, requested.id, null, NOW);
    expect(await get(a)).toMatchObject({ status: "booked", nextOwner: "receiver", dueAt: later(DEMO_DEADLINE_DAYS.booked.urgent), reminderSentAt: null });
    expect(await get(b)).toMatchObject({ dueAt: later(DEMO_DEADLINE_DAYS.booked.routine), reminderSentAt: null });
    expect(await get(untouched)).toMatchObject({ dueAt: later(23), reminderSentAt: NOW });
    expect(await get(closed)).toMatchObject({ status: "completed", dueAt: null });
  });

  it("reports stale when the link changes while another one is being picked", async () => {
    const id = await referral("booked", null);
    const [mine, theirs] = [await appointment(alice, pracY), await appointment(alice, pracY)];
    const real = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(((fn: (tx: unknown) => unknown) =>
      real(async (tx) => {
        const update = tx.update.bind(tx);
        tx.update = ((table: never) => {
          void tx.execute(sql`update referrals set appointment_id = ${theirs.id}`).then(() => {});
          return update(table);
        }) as typeof tx.update;
        return fn(tx);
      })) as never);
    expect(await relinkReferral(staffY, id, mine.id, NOW)).toEqual({ ok: false, error: "stale" });
    expect((await get(id)).appointmentId).toBe(theirs.id);
    expect(await eventsOf(id)).toEqual([]);
  });

  it("loads only the time and status of the appointment, not what was written on it", async () => {
    const appt = await appointment(alice, pracY);
    const id = await referral("booked", appt.id);
    expect(Object.keys((await loadReferralFor(staffX, id, NOW))!.appointment!).sort()).toEqual(["endsAt", "id", "startsAt", "status"]);
  });
});

describe("rescheduling the linked appointment", () => {
  const ELEVEN = new Date("2030-01-10T11:00:00Z");
  const move = (prac: ClinicViewer, oldId: string) => bookSlot(alice, slotIdFor(practitionerIdOf(prac), ELEVEN), "Check", NOW, { rescheduleFromId: oldId });
  const due = later(DEMO_DEADLINE_DAYS.booked.routine, new Date("2030-01-10T11:30:00Z"));

  it("moves the link and the due time right away in instant mode", async () => {
    const old = await appointment(alice, pracY);
    const id = await referral("booked", old.id);
    const closed = await referral("cancelled", old.id);
    const res = await move(pracY, old.id);
    if (!res.ok) throw new Error(res.error);
    expect(await get(id)).toMatchObject({ status: "booked", appointmentId: res.appointmentId, dueAt: due, reminderSentAt: null });
    expect(await eventsOf(id)).toMatchObject([{ type: "appointment_changed", side: "patient", actorUserId: alice.userId }]);
    expect((await auditOf(id)).map((r) => r.action)).toEqual(["referral.relink"]);
    expect((await get(closed)).appointmentId).toBe(old.id); // a closed referral isn't touched
  });

  it("moves them on approval in approval mode, not on request", async () => {
    await db.update(schema.practitioners).set({ bookingMode: "approval" }).where(eq(schema.practitioners.id, practitionerIdOf(pracY)));
    try {
      const old = await appointment(alice, pracY);
      const id = await referral("booked", old.id);
      const res = await move(pracY, old.id);
      if (!res.ok) throw new Error(res.error);
      expect((await get(id)).appointmentId).toBe(old.id);
      expect(await approve(pracY, res.appointmentId, NOW)).toMatchObject({ ok: true });
      expect(await get(id)).toMatchObject({ appointmentId: res.appointmentId, dueAt: due });
      expect(await eventsOf(id)).toMatchObject([{ side: "receiver", actorRole: "practitioner" }]);
    } finally {
      await db.update(schema.practitioners).set({ bookingMode: "instant" }).where(eq(schema.practitioners.id, practitionerIdOf(pracY)));
    }
  });

  it("moves the link when the old visit was cancelled before the move was approved, but not when it took place", async () => {
    await db.update(schema.practitioners).set({ bookingMode: "approval" }).where(eq(schema.practitioners.id, practitionerIdOf(pracY)));
    try {
      const old = await appointment(alice, pracY);
      const id = await referral("booked", old.id);
      const res = await move(pracY, old.id);
      if (!res.ok) throw new Error(res.error);
      await cancel(staffY, old.id, "Away", NOW);
      expect(await approve(pracY, res.appointmentId, NOW)).toMatchObject({ ok: true });
      expect(await get(id)).toMatchObject({ appointmentId: res.appointmentId, dueAt: due });

      await db.delete(schema.appointments);
      const visited = await appointment(alice, pracY, "confirmed", later(1));
      const second = await referral("booked", visited.id);
      const again = await move(pracY, visited.id);
      if (!again.ok) throw new Error(again.error);
      expect(await approve(pracY, again.appointmentId, later(2))).toMatchObject({ ok: true });
      expect((await get(second)).appointmentId).toBe(visited.id);
    } finally {
      await db.update(schema.practitioners).set({ bookingMode: "instant" }).where(eq(schema.practitioners.id, practitionerIdOf(pracY)));
    }
  });
});

describe("a patient who hasn't heard back", () => {
  it("records it without changing the status, once per period", async () => {
    const id = await referral("sent");
    const before = await get(id);
    expect((await loadReferralFor(alice, id, NOW))!.canReport).toBe(true);
    const both = await Promise.all([reportNotHeardBack(alice, id, NOW), reportNotHeardBack(alice, id, NOW)]);
    expect(both).toEqual([{ ok: true }, { ok: false, error: "too_soon" }]);
    expect(await get(id)).toEqual(before);
    expect((await loadReferralFor(alice, id, NOW))!.canReport).toBe(false);
    expect(await reportNotHeardBack(alice, id, later(NOT_HEARD_BACK_DAYS))).toEqual({ ok: true });
    expect((await eventsOf(id)).map((e) => e.type)).toEqual(["not_heard_back", "not_heard_back"]);
    expect((await auditOf(id)).map((r) => r.action)).toEqual(["referral.not_heard_back", "referral.not_heard_back"]);
  });

  it("only on their own open referral", async () => {
    expect(await reportNotHeardBack(bob, await referral("sent"), NOW)).toEqual({ ok: false, error: "not_found" });
    expect(await reportNotHeardBack(alice, await referral("completed"), NOW)).toEqual({ ok: false, error: "forbidden" });
  });
});
