// @vitest-environment node
// Runs the real migrations on an in-memory Postgres (PGlite), so it needs no Docker or DATABASE_URL.
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cancel, decline } from "./appointments";
import { db } from "./db";
import * as schema from "./db/schema";
import { sendEmail } from "./email";
import { REFERRAL_REMINDER_BATCH, sendReferralReminders } from "./referral-reminders";
import { DEMO_DEADLINE_DAYS, type ReferralStatus } from "./referral-rules";
import { moveReferral, relinkReferral, type ClinicViewer } from "./referrals";

vi.mock("./db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { btree_gist } = await import("@electric-sql/pglite/contrib/btree_gist");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("./db/schema");
  return { db: drizzle(new PGlite({ extensions: { btree_gist } }), { schema }) };
});
vi.mock("./email", () => ({ sendEmail: vi.fn() }));
vi.mock("./logger", () => ({ logger: { child: () => ({ info: vi.fn(), error: vi.fn() }) } }));

const sendEmailMock = vi.mocked(sendEmail);
const recipients = () => sendEmailMock.mock.calls.map(([m]) => m.to).sort();

const NOW = new Date("2030-01-07T12:00:00Z");
const DAY = 86_400_000;
const later = (days: number, from = NOW) => new Date(from.getTime() + days * DAY);
const none = { due: 0, sent: 0, skipped: 0, failed: 0 };

// X (two staff) sends to Y (one staff, one practitioner).
let x: string, y: string, patientId: string, practitionerId: string;
let staffX: ClinicViewer, staffY: ClinicViewer;

async function user(name: string, role: "staff" | "practitioner") {
  const [u] = await db.insert(schema.users).values({ email: `${name}@test`, name, role }).returning();
  return u.id;
}
async function clinic(name: string, staff: string[]) {
  const [c] = await db.insert(schema.clinics).values({ name, address: "1 Main St", city: "Troy, NY", phone: "555-0100", timeZone: "UTC" }).returning();
  const viewers: ClinicViewer[] = [];
  for (const s of staff) {
    const userId = await user(s, "staff");
    await db.insert(schema.clinicStaff).values({ clinicId: c.id, userId });
    viewers.push({ userId, name: s, email: `${s}@test`, role: "staff", clinicId: c.id });
  }
  return { id: c.id, viewer: viewers[0] };
}

async function referral(status: ReferralStatus, extra: Partial<typeof schema.referrals.$inferInsert> = {}) {
  const nextOwner = ["draft", "needs_info", "declined"].includes(status) ? "sender" : ["completed", "cancelled"].includes(status) ? null : "receiver";
  const [r] = await db
    .insert(schema.referrals)
    .values({
      patientId, fromClinicId: x, toClinicId: y, specialty: "SECRET-SPECIALTY", reason: "SECRET-REASON", status,
      nextOwner: nextOwner as "sender" | "receiver" | null, sentAt: status === "draft" ? null : NOW, dueAt: later(-1), ...extra,
    })
    .returning();
  return r.id;
}
let slot = 0;
async function appointment(status: "pending" | "confirmed" | "cancelled" | "declined" = "confirmed", startsAt = new Date(later(2).getTime() + slot++ * 3_600_000)) {
  const [a] = await db
    .insert(schema.appointments)
    .values({ practitionerId, patientId, startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), status, bookedBy: "staff" })
    .returning();
  return a;
}
const get = async (id: string) => (await db.select().from(schema.referrals).where(eq(schema.referrals.id, id)))[0];
const disable = (email: string) => db.update(schema.users).set({ disabledAt: NOW }).where(eq(schema.users.email, email));

beforeAll(async () => {
  await migrate(db as unknown as Parameters<typeof migrate>[0], { migrationsFolder: "./drizzle" });
  const [cx, cy] = [await clinic("SECRET-CLINIC-X", ["x1", "x2"]), await clinic("SECRET-CLINIC-Y", ["y1"])];
  [x, y, staffX, staffY] = [cx.id, cy.id, cx.viewer, cy.viewer];
  const [p] = await db
    .insert(schema.practitioners)
    .values({ userId: await user("dr-y", "practitioner"), clinicId: y, name: "Dr Y", credentials: "MD", specialty: "Dermatology", city: "Troy, NY", timeZone: "UTC", slotMinutes: 30 })
    .returning();
  practitionerId = p.id;
  const [patient] = await db.insert(schema.patients).values({ name: "SECRET-NAME", dob: "1990-01-01" }).returning();
  patientId = patient.id;
});
beforeEach(async () => {
  slot = 0;
  await db.delete(schema.referrals);
  await db.delete(schema.appointments);
  await db.update(schema.users).set({ disabledAt: null });
  await db.update(schema.users).set({ role: "staff" }).where(eq(schema.users.email, "y1@test"));
  await db.update(schema.users).set({ role: "practitioner" }).where(eq(schema.users.email, "dr-y@test"));
  sendEmailMock.mockReset();
});

describe("who is reminded, and when", () => {
  it.each([
    ["draft", ["x1@test", "x2@test"]],
    ["needs_info", ["x1@test", "x2@test"]],
    ["declined", ["x1@test", "x2@test"]],
    ["sent", ["y1@test"]],
    ["received", ["y1@test"]],
    ["accepted", ["y1@test"]],
  ] as [ReferralStatus, string[]][])("%s: the next owner's staff, once it's past due and not before", async (status, to) => {
    await referral(status, { dueAt: later(1) });
    expect(await sendReferralReminders(NOW)).toEqual(none);
    expect(await sendReferralReminders(later(1))).toEqual(none); // due now isn't overdue yet
    expect(await sendReferralReminders(later(2))).toEqual({ due: 1, sent: 1, skipped: 0, failed: 0 });
    for (const day of [2, 3, 30]) expect(await sendReferralReminders(later(day))).toEqual(none);
    expect(recipients()).toEqual(to);
  });

  it("booked with a finished visit: the receiver, once the due time after it passes", async () => {
    const a = await appointment("confirmed", later(-5));
    await referral("booked", { appointmentId: a.id, dueAt: later(1) });
    expect(await sendReferralReminders(NOW)).toEqual(none);
    expect(await sendReferralReminders(later(2))).toMatchObject({ sent: 1 });
    expect(await sendReferralReminders(later(3))).toEqual(none);
    expect(recipients()).toEqual(["y1@test"]);
  });

  it("finished referrals: nobody", async () => {
    await referral("completed", { dueAt: null });
    await referral("cancelled", { dueAt: null });
    expect(await sendReferralReminders(later(100))).toEqual(none);
  });

  it("says nothing about the patient or the referral, only where to look", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://care.example.com/");
    const id = await referral("sent");
    await sendReferralReminders(NOW);
    vi.unstubAllEnvs();
    const message = sendEmailMock.mock.calls[0][0];
    expect(message.text).toContain(`https://care.example.com/referrals/${id}`);
    expect(message.text).toContain("demo settings, not medical guidance");
    expect(JSON.stringify(message)).not.toContain("SECRET");
  });

  it("leaves out disabled staff, and people who aren't staff anymore", async () => {
    await disable("x2@test");
    await referral("declined");
    await sendReferralReminders(NOW);
    expect(recipients()).toEqual(["x1@test"]);

    await db.update(schema.users).set({ role: "patient" }).where(eq(schema.users.email, "y1@test"));
    sendEmailMock.mockClear();
    await referral("sent");
    await sendReferralReminders(NOW);
    expect(recipients()).toEqual(["dr-y@test"]); // no staff left, so the practitioner
  });

  it("leaves out someone who isn't a practitioner anymore", async () => {
    await disable("y1@test");
    await db.update(schema.users).set({ role: "patient" }).where(eq(schema.users.email, "dr-y@test"));
    await referral("sent");
    expect(await sendReferralReminders(NOW)).toEqual({ due: 1, sent: 0, skipped: 1, failed: 0 });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("with nobody to email, skips it for good without failing", async () => {
    await disable("y1@test");
    await disable("dr-y@test");
    const id = await referral("sent");
    expect(await sendReferralReminders(NOW)).toEqual({ due: 1, sent: 0, skipped: 1, failed: 0 });
    expect((await get(id)).reminderSentAt).toEqual(NOW);
    expect(await sendReferralReminders(later(1))).toEqual(none);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe("once per deadline", () => {
  it("sends once when two runs overlap", async () => {
    for (let i = 0; i < 3; i++) await referral("sent");
    const runs = await Promise.all([sendReferralReminders(NOW), sendReferralReminders(NOW)]);
    expect(runs.reduce((n, r) => n + r.sent, 0)).toBe(3);
    expect(sendEmailMock).toHaveBeenCalledTimes(3);
  });

  it("reminds again for each new deadline, through real status changes", async () => {
    const id = await referral("draft");
    // Each move happens while the previous reminder is claimed. The next deadline must clear it.
    const steps: [() => Promise<unknown>, ReferralStatus, string][] = [
      [async () => ({ ok: true }), "draft", "x1@test"],
      [() => moveReferral(staffX, id, "sent", {}, clock), "sent", "y1@test"],
      [() => moveReferral(staffY, id, "received", {}, clock), "received", "y1@test"],
      [() => moveReferral(staffY, id, "needs_info", { note: "?" }, clock), "needs_info", "x1@test"],
      [() => moveReferral(staffX, id, "received", { note: "!" }, clock), "received", "y1@test"],
      [() => moveReferral(staffY, id, "accepted", {}, clock), "accepted", "y1@test"],
    ];
    let clock = NOW;
    for (const [move, status, to] of steps) {
      expect(await move(), status).toEqual({ ok: true });
      if (status !== "draft") {
        expect((await get(id)).reminderSentAt, status).toBeNull();
        expect(await sendReferralReminders(clock), status).toEqual(none); // the new deadline isn't here yet
      }
      sendEmailMock.mockClear();
      clock = later(DEMO_DEADLINE_DAYS[status as "sent"].routine + 1, clock);
      expect(await sendReferralReminders(clock), status).toMatchObject({ sent: 1 });
      expect(await sendReferralReminders(clock), status).toEqual(none);
      expect(recipients()[0], status).toBe(to);
    }
  });
});

describe("when sending fails", () => {
  it("keeps the claim if anyone got it, so nobody gets it twice", async () => {
    sendEmailMock.mockRejectedValueOnce(new Error("bounced"));
    await referral("declined");
    expect(await sendReferralReminders(NOW)).toEqual({ due: 1, sent: 1, skipped: 0, failed: 0 });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(await sendReferralReminders(NOW)).toEqual(none);
  });

  it("releases the claim if nobody did, and carries on with the others", async () => {
    sendEmailMock.mockRejectedValueOnce(new Error("mail is down")).mockRejectedValueOnce(new Error("mail is down"));
    const failed = await referral("declined", { dueAt: later(-2) }); // the oldest, so it goes first
    const other = await referral("sent");
    expect(await sendReferralReminders(NOW)).toEqual({ due: 2, sent: 1, skipped: 0, failed: 1 });
    expect((await get(failed)).reminderSentAt).toBeNull();
    expect((await get(other)).reminderSentAt).toEqual(NOW);

    sendEmailMock.mockClear();
    expect(await sendReferralReminders(NOW)).toEqual({ due: 1, sent: 1, skipped: 0, failed: 0 });
    expect(recipients()).toEqual(["x1@test", "x2@test"]);
  });

  it("doesn't release a claim made since for a newer deadline", async () => {
    const id = await referral("sent");
    // While the email is on its way out, the deadline changes and another run claims the new one.
    sendEmailMock.mockImplementationOnce(async () => {
      await db.update(schema.referrals).set({ dueAt: later(-0.5), reminderSentAt: NOW }).where(eq(schema.referrals.id, id));
      throw new Error("mail is down");
    });
    expect(await sendReferralReminders(NOW)).toMatchObject({ failed: 1 });
    expect((await get(id)).reminderSentAt).toEqual(NOW);
  });
});

it.each([
  ["cancelled", "confirmed", (id: string) => cancel(staffY, id, "Out sick", NOW)],
  ["declined", "pending", (id: string) => decline(staffY, id, "", NOW)],
] as const)("a visit that's %s: reminds at the new deadline, not the old one, and again after a relink", async (_, status, callOff) => {
  const a = await appointment(status, later(4));
  // Already claimed, to show that calling the visit off clears it.
  const id = await referral("booked", { appointmentId: a.id, dueAt: later(20), reminderSentAt: NOW });
  expect(await callOff(a.id)).toMatchObject({ ok: true });
  expect(await get(id)).toMatchObject({ dueAt: later(DEMO_DEADLINE_DAYS.booked.routine), reminderSentAt: null });

  const first = later(DEMO_DEADLINE_DAYS.booked.routine + 1);
  expect(await sendReferralReminders(NOW)).toEqual(none);
  expect(await sendReferralReminders(first)).toMatchObject({ sent: 1 });
  expect(await sendReferralReminders(later(30))).toEqual(none); // the old due time has passed too

  const next = await appointment("confirmed", later(6));
  expect(await relinkReferral(staffY, id, next.id, first)).toEqual({ ok: true });
  expect(await sendReferralReminders(first)).toEqual(none);
  expect(await sendReferralReminders(later(30))).toMatchObject({ sent: 1 });
  expect(recipients()).toEqual(["y1@test", "y1@test"]);
});

it("isn't sent if the referral moved on after the run had read it", async () => {
  await referral("sent", { dueAt: later(-2) });
  const id = await referral("sent");
  // The first referral's email is when someone acts on the second one.
  sendEmailMock.mockImplementationOnce(async () => {
    expect(await moveReferral(staffY, id, "received", {}, NOW)).toEqual({ ok: true });
  });
  expect(await sendReferralReminders(NOW)).toEqual({ due: 2, sent: 1, skipped: 0, failed: 0 });
  expect((await get(id)).reminderSentAt).toBeNull();
});

describe("the batch limit", () => {
  const many = (n: number) =>
    db.insert(schema.referrals).values(
      Array.from({ length: n }, () => ({
        patientId, fromClinicId: x, toClinicId: y, specialty: "Dermatology", reason: "", status: "sent" as const, nextOwner: "receiver" as const, sentAt: NOW, dueAt: later(-1),
      })),
    );

  it("leaves the rest for the next run", async () => {
    await many(REFERRAL_REMINDER_BATCH + 1);
    expect(await sendReferralReminders(NOW)).toMatchObject({ due: REFERRAL_REMINDER_BATCH, sent: REFERRAL_REMINDER_BATCH });
    expect(await sendReferralReminders(NOW)).toMatchObject({ due: 1, sent: 1 });
  });

  it("doesn't let referrals whose emails always fail keep the others out", async () => {
    await many(REFERRAL_REMINDER_BATCH); // to Y, whose address is rejected
    await referral("declined", { dueAt: later(-0.5) }); // X's turn, and due later than all of them
    sendEmailMock.mockImplementation(async ({ to }) => {
      if (to === "y1@test") throw new Error("rejected");
    });
    expect(await sendReferralReminders(NOW)).toMatchObject({ sent: 0, failed: REFERRAL_REMINDER_BATCH });
    expect(await sendReferralReminders(later(1))).toMatchObject({ sent: 1 });
  });
});
