// @vitest-environment node
// Referral access-control break-it pass (REF-6 #88), in the style of ./access-control.test.ts.
// Each test signs in as someone and calls the REAL server actions, loader and lists with a
// referral, patient, clinic or appointment that isn't theirs. The attack must change nothing.
//
// Unlike that file, only the session cookie is faked: lib/auth is the real one, so the role and
// the clinic are read from the database each time, and moving someone to another clinic is tested
// for real. Results: docs/access-control-review.md.
//
// X refers P1 to Y. Z is an unrelated clinic, W has only an unverified practitioner.
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReferralStatus } from "./referral-rules";

const session = vi.hoisted(() => ({ user: null as null | { id: string; name: string; email: string; role: string } }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { btree_gist } = await import("@electric-sql/pglite/contrib/btree_gist");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("@/lib/db/schema");
  return { db: drizzle(new PGlite({ extensions: { btree_gist } }), { schema }) };
});
vi.mock("@/lib/better-auth", () => ({ auth: { api: { getSession: async () => (session.user ? { user: session.user } : null) } } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect to ${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Redirect("404");
  },
}));

const { db } = await import("@/lib/db");
const schema = await import("@/lib/db/schema");
const { getViewerAs } = await import("@/lib/auth");
const { listReferralsFor, loadReferralFor, needingAttention } = await import("@/lib/referrals");
const { changeReferralStatus, createReferralDraft, lookupReferralPatient, notHeardBack, relinkAppointment } = await import("@/app/(app)/referrals/actions");

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
// Not hex, so no random id can contain them.
const REASON = "SECRET-REASON";
const NOTE = "SECRET-NOTE";

type Who = "staffX" | "staffY" | "staffZ" | "pracX" | "pracY" | "pracZ" | "solo" | "patient1" | "patient2" | "admin";
const OUTSIDERS: Who[] = ["staffZ", "pracZ", "solo"];
let user: Record<Who, NonNullable<typeof session.user>>;
let clinic: Record<"x" | "y" | "z" | "w", string>;
let prac: Record<"x" | "y" | "z" | "w" | "solo", string>;
let p1: string, p2: string;
/** One referral in every status, plus one cancelled before sending and a booking that fell through. */
type Case = ReferralStatus | "dropped" | "broken";
let ref: Record<Case, string>;
/** Appointments Y might try to link. Only `good` is right. */
let appt: Record<"good" | "otherPatient" | "senderClinic" | "otherClinic" | "cancelled" | "past", string>;

async function build() {
  const names: [Who, (typeof schema.USER_ROLES)[number]][] = [
    ["staffX", "staff"], ["staffY", "staff"], ["staffZ", "staff"], ["pracX", "practitioner"], ["pracY", "practitioner"], ["pracZ", "practitioner"],
    ["solo", "practitioner"], ["patient1", "patient"], ["patient2", "patient"], ["admin", "admin"],
  ];
  const users = await db.insert(schema.users).values(names.map(([name, role]) => ({ name, role, email: `${name}@test` }))).returning();
  user = Object.fromEntries(users.map((u) => [u.name, u])) as unknown as typeof user;

  const clinics = await db
    .insert(schema.clinics)
    .values(["x", "y", "z", "w"].map((name) => ({ name, address: "1 Main St", city: "Troy, NY", phone: "555-0100", timeZone: "UTC" })))
    .returning();
  clinic = Object.fromEntries(clinics.map((c) => [c.name, c.id])) as typeof clinic;
  await db.insert(schema.clinicStaff).values([
    { clinicId: clinic.x, userId: user.staffX.id }, { clinicId: clinic.y, userId: user.staffY.id }, { clinicId: clinic.z, userId: user.staffZ.id },
  ]);
  const practitioner = (name: string, clinicId: string | null, userId: string | null, verifiedAt: Date | null = new Date()) => ({
    name, clinicId, userId, verifiedAt, credentials: "MD", specialty: "Dermatology", city: "Troy, NY", timeZone: "UTC", slotMinutes: 30, bookingMode: "instant" as const,
  });
  const pracs = await db
    .insert(schema.practitioners)
    .values([
      practitioner("x", clinic.x, user.pracX.id), practitioner("y", clinic.y, user.pracY.id), practitioner("z", clinic.z, user.pracZ.id),
      practitioner("w", clinic.w, null, null), practitioner("solo", null, user.solo.id),
    ])
    .returning();
  prac = Object.fromEntries(pracs.map((p) => [p.name, p.id])) as typeof prac;

  const patients = await db
    .insert(schema.patients)
    .values([
      { userId: user.patient1.id, name: "P One", dob: "1990-01-01", phone: "555-0101" },
      { userId: user.patient2.id, name: "P Two", dob: "1991-02-02", phone: "555-0102" },
    ])
    .returning();
  [p1, p2] = patients.map((p) => p.id);

  let hour = 0;
  const visit = async (patientId: string, practitionerId: string, status: "confirmed" | "cancelled" = "confirmed", days = 3) => {
    const startsAt = new Date(inDays(days).getTime() + hour++ * 3_600_000); // never overlapping
    const [a] = await db
      .insert(schema.appointments)
      .values({ patientId, practitionerId, status, startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), bookedBy: "staff" })
      .returning();
    return a.id;
  };
  // Each wrong one is wrong in one way only.
  appt = {
    good: await visit(p1, prac.y),
    otherPatient: await visit(p2, prac.y),
    senderClinic: await visit(p1, prac.x),
    otherClinic: await visit(p1, prac.z),
    cancelled: await visit(p1, prac.y, "cancelled"),
    past: await visit(p1, prac.y, "confirmed", -9),
  };

  const done = await visit(p1, prac.y, "confirmed", -5);
  const senders: Case[] = ["draft", "needs_info", "declined"];
  const make = async (name: Case, status: ReferralStatus, appointmentId: string | null = null) => {
    const unsent = name === "draft" || name === "dropped";
    const closed = status === "completed" || status === "cancelled";
    const [r] = await db
      .insert(schema.referrals)
      .values({
        patientId: p1, fromClinicId: clinic.x, toClinicId: clinic.y, specialty: "Dermatology", reason: REASON, status, appointmentId,
        sentAt: unsent ? null : inDays(-20),
        nextOwner: closed ? null : senders.includes(name) ? "sender" : "receiver",
        dueAt: closed ? null : inDays(-1), // overdue, so it's on the attention list of whoever may see it
      })
      .returning();
    await db.insert(schema.referralEvents).values([
      { referralId: r.id, type: "created", toStatus: "draft", side: "sender", at: inDays(-21) },
      ...(unsent ? [] : [{ referralId: r.id, type: "status_changed" as const, fromStatus: "draft" as const, toStatus: "sent" as const, side: "sender" as const, note: NOTE, at: inDays(-20) }]),
    ]);
    return r.id;
  };
  ref = {
    draft: await make("draft", "draft"),
    dropped: await make("dropped", "cancelled"),
    sent: await make("sent", "sent"),
    received: await make("received", "received"),
    needs_info: await make("needs_info", "needs_info"),
    accepted: await make("accepted", "accepted"),
    booked: await make("booked", "booked", done), // the visit took place, so it can be completed
    broken: await make("broken", "booked", appt.cancelled),
    declined: await make("declined", "declined"),
    completed: await make("completed", "completed", done),
    cancelled: await make("cancelled", "cancelled"),
  };
}

/** Every row of every table an attack could touch, in full. */
async function snapshot() {
  const tables = ["referrals", "referral_events", "audit_log", "appointments", "appointment_events", "patients", "practitioners", "clinics", "clinic_staff", "users"];
  const out: Record<string, unknown> = {};
  for (const t of tables) out[t] = (await db.execute(sql.raw(`select * from ${t} x order by x::text`))).rows;
  return out;
}

const form = (fields: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const signIn = (who: Who | null) => void (session.user = who && user[who]);
/** Runs an action as `who` and returns where it redirected to. */
async function attempt(who: Who | null, action: () => Promise<unknown>): Promise<string> {
  signIn(who);
  try {
    await action();
    return "no redirect";
  } catch (err) {
    if (err instanceof Redirect) return err.url;
    throw err;
  }
}
const viewerFor = async (who: Who) => {
  signIn(who);
  return getViewerAs("patient", "practitioner", "staff");
};
const load = async (who: Who, id: string) => loadReferralFor((await viewerFor(who))!, id);
const list = async (who: Who) => listReferralsFor((await viewerFor(who))!);
const names = (ids: string[]) => ids.map((id) => Object.entries(ref).find(([, v]) => v === id)![0]).sort();
const listed = async (who: Who) => names((await list(who)).map((r) => r.id));
const attention = async (who: Who) => names(needingAttention(await list(who)).map((r) => r.id));
/** A note and a linkable appointment, so nothing but the access rules can refuse the move. */
const move = (id: string, to: string) => () => changeReferralStatus(id, to, form({ note: "Hm", appointmentId: appt.good }));
const relink = (id: string, appointmentId = appt.good) => () => relinkAppointment(id, form({ appointmentId }));

const CASES = ["draft", "dropped", "sent", "received", "needs_info", "accepted", "booked", "broken", "declined", "completed", "cancelled"] as const satisfies Case[];
const SENT_CASES = CASES.filter((c) => c !== "draft" && c !== "dropped");

// Some tests make hundreds of calls; the 5s default could run out on a slow CI machine.
vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
});
beforeEach(async () => {
  // audit_log is append-only; the trigger is switched off only to reset this in-memory test DB.
  await db.execute(sql`alter table audit_log disable trigger user`);
  await db.execute(sql`truncate audit_log, rate_limits, referral_events, referrals, appointment_events, appointments, clinic_staff, practitioners, patients, clinics, users cascade`);
  await db.execute(sql`alter table audit_log enable trigger user`);
  await build();
});

describe("people with nothing to do with a referral", () => {
  it("an unrelated clinic, and a practitioner without one, can't see or change any", async () => {
    const before = await snapshot();
    for (const who of OUTSIDERS) {
      expect(await listed(who), who).toEqual([]);
      expect(await attention(who), who).toEqual([]);
      for (const c of CASES) {
        const id = ref[c];
        expect(await load(who, id), `${who} ${c}`).toBeNull();
        for (const to of schema.REFERRAL_STATUSES) expect(await attempt(who, move(id, to)), `${who} ${c} -> ${to}`).toBe(`/referrals/${id}`);
        expect(await attempt(who, relink(id)), `${who} ${c}`).toBe(`/referrals/${id}`);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("neither can an admin, a patient or someone signed out", async () => {
    const before = await snapshot();
    expect(await viewerFor("admin")).toBeNull(); // so the pages 404
    for (const who of ["admin", "patient1", "patient2", null] as const) {
      for (const c of CASES) {
        const login = `/login?next=${encodeURIComponent(`/referrals/${ref[c]}`)}`;
        for (const to of ["sent", "received", "accepted", "booked", "cancelled"]) expect(await attempt(who, move(ref[c], to)), `${who} ${c}`).toBe(login);
        expect(await attempt(who, relink(ref[c])), `${who} ${c}`).toBe(login);
        if (!who || who === "admin") expect(await attempt(who, () => notHeardBack(ref[c]))).toBe(login);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("a practitioner or staff member who moved to another clinic loses the old one's referrals", async () => {
    // Before, so the check below means something.
    for (const who of ["staffX", "pracX", "staffY", "pracY"] as const) expect(await load(who, ref.sent), who).not.toBeNull();
    await db.update(schema.clinicStaff).set({ clinicId: clinic.z });
    await db.update(schema.practitioners).set({ clinicId: clinic.z });
    const before = await snapshot();
    for (const who of ["staffX", "pracX", "staffY", "pracY"] as const) {
      expect(await listed(who), who).toEqual([]);
      expect(await load(who, ref.sent), who).toBeNull();
      for (const to of ["received", "cancelled"]) expect(await attempt(who, move(ref.sent, to)), who).toBe(`/referrals/${ref.sent}`);
      expect(await attempt(who, relink(ref.broken)), who).toBe(`/referrals/${ref.broken}`);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("before it's sent", () => {
  it("the receiving clinic and the patient can't tell a draft exists, even once it's cancelled", async () => {
    const before = await snapshot();
    for (const c of ["draft", "dropped"] as const) {
      for (const who of ["staffY", "pracY", "patient1"] as const) expect(await load(who, ref[c]), `${who} ${c}`).toBeNull();
      for (const who of ["staffY", "pracY"] as const) {
        for (const to of schema.REFERRAL_STATUSES) expect(await attempt(who, move(ref[c], to)), `${who} ${c} -> ${to}`).toBe(`/referrals/${ref[c]}`);
        expect(await attempt(who, relink(ref[c]))).toBe(`/referrals/${ref[c]}`);
      }
      expect(await attempt("patient1", () => notHeardBack(ref[c]))).toBe(`/referrals/${ref[c]}`);
    }
    for (const who of ["staffY", "pracY", "patient1"] as const) expect(await listed(who), who).toEqual([...SENT_CASES].sort());
    expect(await snapshot()).toEqual(before);
    // The sending clinic does see both.
    for (const who of ["staffX", "pracX"] as const) expect(await listed(who), who).toEqual([...CASES].sort());
  });
});

describe("the two clinics", () => {
  // Written out here, not read from lib/referral-rules.ts, so a change there has to be made twice.
  const MAY: Record<Case, { x: string[]; y: string[] }> = {
    draft: { x: ["sent", "cancelled"], y: [] },
    dropped: { x: [], y: [] },
    sent: { x: ["cancelled"], y: ["received", "declined"] },
    received: { x: ["cancelled"], y: ["accepted", "needs_info", "declined"] },
    needs_info: { x: ["received", "cancelled"], y: ["declined"] },
    accepted: { x: ["cancelled"], y: ["booked"] },
    booked: { x: ["cancelled"], y: ["completed"] },
    broken: { x: ["cancelled"], y: [] },
    declined: { x: ["cancelled"], y: [] },
    completed: { x: [], y: [] },
    cancelled: { x: [], y: [] },
  };

  it("can't make each other's moves, or any the status doesn't allow", async () => {
    const before = await snapshot();
    for (const c of SENT_CASES) {
      for (const [who, side] of [["staffX", "x"], ["pracX", "x"], ["staffY", "y"], ["pracY", "y"]] as const) {
        for (const to of schema.REFERRAL_STATUSES.filter((s) => !MAY[c][side].includes(s))) {
          expect(await attempt(who, move(ref[c], to)), `${who} ${c} -> ${to}`).toBe(`/referrals/${ref[c]}?error=forbidden`);
        }
        // Only the receiving clinic relinks, and only a booking that fell through.
        if (side === "x" || c !== "broken") expect(await attempt(who, relink(ref[c])), `${who} ${c}`).toBe(`/referrals/${ref[c]}?error=forbidden`);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  // Positive control for everything above: the same call works for the right side.
  it.each(CASES.flatMap((c) => (["x", "y"] as const).flatMap((side) => MAY[c][side].map((to) => [c, to, side] as const))))(
    "%s -> %s works for clinic %s",
    async (c, to, side) => {
      expect(await attempt(side === "x" ? "staffX" : "staffY", move(ref[c], to))).toBe(`/referrals/${ref[c]}?notice=${to}`);
      const [r] = await db.select().from(schema.referrals).where(eq(schema.referrals.id, ref[c]));
      expect(r.status).toBe(to);
    },
  );

  it("each see only their own turn under Needs attention", async () => {
    for (const who of ["staffX", "pracX"] as const) expect(await attention(who), who).toEqual(["declined", "draft", "needs_info"]);
    for (const who of ["staffY", "pracY"] as const) expect(await attention(who), who).toEqual(["accepted", "booked", "broken", "received", "sent"]);
  });
});

describe("patients", () => {
  it("can't see or report on someone else's referral", async () => {
    const before = await snapshot();
    expect(await listed("patient2")).toEqual([]);
    for (const c of CASES) {
      expect(await load("patient2", ref[c]), c).toBeNull();
      expect(await attempt("patient2", () => notHeardBack(ref[c])), c).toBe(`/referrals/${ref[c]}`);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("never get the reason, the notes or the events before sending on their own", async () => {
    for (const c of SENT_CASES) {
      const mine = await load("patient1", ref[c]);
      expect(mine, c).toMatchObject({ side: "patient", moves: [], relink: false, choices: [], referral: { reason: null } });
      expect(mine!.events.map((e) => [e.type, e.note]), c).toEqual([["status_changed", null]]);
      expect(JSON.stringify(mine), c).not.toMatch(/SECRET/);
      // Positive control: there was something to hide.
      const theirs = JSON.stringify(await load("staffY", ref[c]));
      expect(theirs).toContain(REASON);
      expect(theirs).toContain(NOTE);
    }
    expect(JSON.stringify(await list("patient1"))).not.toMatch(/SECRET/);
    expect(await attention("patient1")).toEqual([]);
  });

  it("can say they haven't heard back on their own", async () => {
    expect(await attempt("patient1", () => notHeardBack(ref.sent))).toBe(`/referrals/${ref.sent}?notice=reported`);
  });
});

describe("made-up input", () => {
  it("treats a malformed or unknown id as not found", async () => {
    const before = await snapshot();
    for (const id of ["1 OR 1=1", "", "../admin", `${ref.sent}'`, "constructor", UNKNOWN]) {
      const page = `/referrals/${encodeURIComponent(id)}`;
      for (const who of ["staffX", "staffY"] as const) {
        expect(await load(who, id), id).toBeNull();
        expect(await attempt(who, move(id, "received")), id).toBe(page);
        expect(await attempt(who, relink(id)), id).toBe(page);
      }
      expect(await attempt("patient1", () => notHeardBack(id)), id).toBe(page);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("refuses a status that doesn't exist", async () => {
    const before = await snapshot();
    for (const to of ["overdue", "SENT", "", "__proto__", "constructor", "sent'; drop table referrals"]) {
      for (const who of ["staffX", "staffY"] as const) expect(await attempt(who, move(ref.sent, to)), to).toBe(`/referrals/${ref.sent}?error=forbidden`);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("links only this patient's live appointment at the receiving clinic", async () => {
    const before = await snapshot();
    const wrong = { ...appt, unknown: UNKNOWN, malformed: "1 OR 1=1", missing: "" } as Record<string, string>;
    delete wrong.good;
    for (const [why, id] of Object.entries(wrong)) {
      const book = () => changeReferralStatus(ref.accepted, "booked", form({ appointmentId: id }));
      expect(await attempt("staffY", book), why).toBe(`/referrals/${ref.accepted}?error=appointment`);
      expect(await attempt("staffY", relink(ref.broken, id)), why).toBe(`/referrals/${ref.broken}?error=appointment`);
    }
    // They aren't offered either, and the sending clinic is offered nothing.
    for (const c of ["accepted", "broken"] as const) {
      expect((await load("staffY", ref[c]))!.choices.map((a) => a.id), c).toEqual([appt.good]);
      expect((await load("staffX", ref[c]))!.choices, c).toEqual([]);
    }
    expect(await snapshot()).toEqual(before);
    // Positive control. "accepted -> booked" is with the moves above.
    expect(await attempt("pracY", relink(ref.broken))).toBe(`/referrals/${ref.broken}?notice=relinked`);
  });
});

describe("creating", () => {
  const draft = (change: Record<string, string> = {}) =>
    form({ patientId: p1, name: "P One", dob: "1990-01-01", to: `${clinic.y}:Dermatology`, urgency: "routine", reason: "Hi", ...change });

  it("refuses a patient or destination the form shouldn't have", async () => {
    const before = await snapshot();
    const cases: [string, Record<string, string>, RegExp][] = [
      ["another patient's id", { patientId: p2 }, /doesn't match/],
      ["an unknown patient", { patientId: UNKNOWN }, /doesn't match/],
      ["a malformed patient", { patientId: "1 OR 1=1" }, /doesn't match/],
      ["their own clinic", { to: `${clinic.x}:Dermatology` }, /which clinic/],
      ["a clinic with nobody verified", { to: `${clinic.w}:Dermatology` }, /which clinic/],
      ["a specialty it doesn't offer", { to: `${clinic.y}:Cardiology` }, /which clinic/],
      ["an unknown clinic", { to: `${UNKNOWN}:Dermatology` }, /which clinic/],
    ];
    for (const [why, change, message] of cases) {
      signIn("staffX");
      expect((await createReferralDraft({}, draft(change))).error, why).toMatch(message);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("takes the clinic, status and owner from the session and the rules, not from added fields", async () => {
    const forged = draft({ fromClinicId: clinic.z, clinicId: clinic.z, toClinicId: clinic.z, status: "accepted", sentAt: new Date().toISOString(), nextOwner: "receiver" });
    const url = await attempt("staffX", () => createReferralDraft({}, forged));
    const id = url.match(/^\/referrals\/([0-9a-f-]+)\?notice=created$/)![1];
    const [r] = await db.select().from(schema.referrals).where(eq(schema.referrals.id, id));
    expect(r).toMatchObject({ patientId: p1, fromClinicId: clinic.x, toClinicId: clinic.y, status: "draft", sentAt: null, nextOwner: "sender", appointmentId: null });
  });

  it("only someone at a clinic can look a patient up or create, and nobody else learns whether a patient exists", async () => {
    await db.delete(schema.clinicStaff).where(eq(schema.clinicStaff.userId, user.staffZ.id)); // staff without a clinic
    const before = await snapshot();
    for (const who of ["patient1", "patient2", "admin", "solo", "staffZ", null] as const) {
      signIn(who);
      const error = "You need to belong to a clinic to make referrals.";
      expect(await lookupReferralPatient({}, form({ name: "P One", dob: "1990-01-01" })), String(who)).toStrictEqual({ error });
      expect((await createReferralDraft({}, draft())).error, String(who)).toBe(error);
    }
    expect(await snapshot()).toEqual(before); // no "patient.lookup" audit rows either
    // Positive control.
    signIn("staffX");
    expect((await lookupReferralPatient({}, form({ name: "P One", dob: "1990-01-01" }))).matches?.map((m) => m.id)).toEqual([p1]);
  });
});
