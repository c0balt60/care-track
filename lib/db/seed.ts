// Resets the database and fills it with the fake data in ./seed-data.ts,
// plus one login per role and a second staff one. Run with `pnpm db:seed`.
//
// `pnpm db:demo` (= `pnpm db:seed --showcase`) is for the public demo (production). It runs on
// every production deploy (vercel.json) and only replaces demo data: rows with is_demo = true,
// every appointment with a demo practitioner or demo patient, every referral for a demo patient
// or to or from a demo clinic, and the demo patient login.
// Real users, practitioners and their appointments are left alone. It creates only the patient
// login, so no practitioner, staff or admin account with a known password exists there.
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { hashPassword } from "better-auth/crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as seed from "./seed-data";
import { PATIENT_SLUG, PRACTITIONER_SLUG, RECEIVING_CLINIC_SLUG, STAFF_CLINIC_SLUG } from "./seed-data";
import * as schema from "./schema";
 
try {
  process.loadEnvFile(".env");
} catch {
  // No .env file: fall back to whatever is already in the environment.
}
 
const showcase = process.argv.includes("--showcase");

// vercel.json runs `pnpm db:demo` on every build. Preview builds have their own database
// (docs/auth-setup.md#preview-deploys), so only Production gets its demo data refreshed.
if (showcase && process.env.VERCEL && process.env.VERCEL_ENV !== "production") {
  console.log(`Skipping the demo refresh: this is a ${process.env.VERCEL_ENV} build, not production.`);
  process.exit(0);
}

const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
  process.exit(1);
}
if (!showcase && (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production")) {
  console.error("Refusing to seed production with the full dev logins. Use `pnpm db:demo` for the public demo.");
  process.exit(1);
}
// The check above can't see a laptop whose .env points at a shared database. Seeding
// anything but a local one needs its host typed back, so it's never an accident (CMP-3 #41).
// The production build is the exception: it refreshes the demo there on purpose.
const host = new URL(url).hostname;
const isProductionBuild = showcase && process.env.VERCEL_ENV === "production";
if (!isProductionBuild && !["localhost", "127.0.0.1", "::1"].includes(host) && process.env.SEED_CONFIRM_HOST !== host) {
  console.error(
    `Refusing to seed ${host}: this deletes data there.\n` +
      `If it really is a throwaway database (like the Neon preview branch), run again with SEED_CONFIRM_HOST=${host}`,
  );
  process.exit(1);
}
 
/**
 * The same uuid for the same seed slug every run, so links to a demo clinic, practitioner or
 * referral (/practitioners/<id>) keep working after each deploy replaces the demo rows.
 */
function demoId(kind: string, slug: string) {
  const h = createHash("sha256").update(`caretrack-demo:${kind}:${slug}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
 
/** Seed history labels → appointment_events.type */
function eventType(label: string): (typeof schema.APPOINTMENT_EVENT_TYPES)[number] {
  if (label.startsWith("Booked")) return "booked";
  const type = label.toLowerCase();
  if ((schema.APPOINTMENT_EVENT_TYPES as readonly string[]).includes(type)) return type as never;
  throw new Error(`Unknown history label in seed data: "${label}"`);
}

/**
 * Who did each seeded event, by role. The history page reads a "confirmed" event
 * with no role as instant mode confirming on its own, and seed history only has
 * "Confirmed" for approval-mode practitioners, so those must carry a role.
 */
function seedActorRole(
  type: (typeof schema.APPOINTMENT_EVENT_TYPES)[number],
  a: seed.SeedAppointment,
): (typeof schema.ROLES)[number] | null {
  switch (type) {
    case "booked": return a.bookedBy === "staff" ? "staff" : "patient";
    case "confirmed":
    case "declined": return "practitioner";
    case "cancelled": return a.cancelledBy ?? null;
    default: return null;
  }
}
 
/** One login per role, plus staff at a second clinic to answer referrals. Who each one is in the seed data: PATIENT_SLUG etc. in ./seed-data.ts. */
const seedUsers = [
  { key: "patient", email: "patient@caretrack.test", name: "Jordan Lee", role: "patient" },
  { key: "practitioner", email: "practitioner@caretrack.test", name: "Dr. Sam Rivera", role: "practitioner" },
  { key: "staff", email: "staff@caretrack.test", name: "Morgan Ellis", role: "staff" },
  { key: "receivingStaff", email: "staff2@caretrack.test", name: "Robin Marsh", role: "staff" },
  { key: "admin", email: "admin@caretrack.test", name: "Admin", role: "admin" },
] as const;
/** Showcase seeds only the patient: it's the one login the public demo hands out. Never a staff one. */
const usersToSeed = showcase ? seedUsers.filter((u) => u.role === "patient") : seedUsers;
/** Every seed user's password. In showcase mode that is just the public demo patient. */
const SEED_PASSWORD = "password123";

async function main() {
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
 
  // Worked out before the transaction, so its locks aren't held any longer than they need to be.
  const now = new Date();
  const referrals = seed.referrals(now);
  const appts = [...seed.appointments(now), ...referrals.flatMap((r) => r.visit ?? [])];

  const refresh = () => db.transaction(async (tx) => {
    if (showcase) {
      // Remove the previous demo, and nothing else. Appointments go first (payments and
      // appointments block deleting their practitioner or patient); this includes bookings
      // visitors made with demo practitioners. Events, hours and clinic staff links cascade.
      const demoAppointments = sql`
        SELECT id FROM appointments
        WHERE practitioner_id IN (SELECT id FROM practitioners WHERE is_demo)
           OR patient_id IN (SELECT id FROM patients WHERE is_demo)`;
      await tx.execute(sql`DELETE FROM payments WHERE appointment_id IN (${demoAppointments})`);
      await tx.execute(sql`DELETE FROM appointments WHERE id IN (${demoAppointments})`);
      // Referrals block deleting their patient and both clinics, so they go before those. After
      // appointments, because the app locks them in that order: the other way round deadlocks
      // with a visitor who is booking a referral right now.
      await tx.execute(sql`
        DELETE FROM referrals
        WHERE patient_id IN (SELECT id FROM patients WHERE is_demo)
           OR from_clinic_id IN (SELECT id FROM clinics WHERE is_demo)
           OR to_clinic_id IN (SELECT id FROM clinics WHERE is_demo)`);
      await tx.execute(sql`DELETE FROM practitioners WHERE is_demo`);
      await tx.execute(sql`DELETE FROM clinics WHERE is_demo`);
      await tx.execute(sql`DELETE FROM patients WHERE is_demo`);
      // The shared demo login, so a visitor's changed password or deleted account is undone.
      // Its sessions and accounts rows cascade.
      for (const u of usersToSeed) await tx.execute(sql`DELETE FROM users WHERE lower(email) = ${u.email}`);
    } else {
      // Start clean so the seed can be re-run any time.
      await tx.execute(sql`
        TRUNCATE referral_events, referrals, payments, appointment_events, appointments, availability_exceptions,
          availability_rules, clinic_staff, practitioners, patients, clinics,
          sessions, accounts, verifications, users
        RESTART IDENTITY CASCADE
      `);
    }

    // ---- Users and their logins ----
    const users = await tx
      .insert(schema.users)
      .values(usersToSeed.map(({ email, name, role }) => ({ email, name, role })))
      .returning({ id: schema.users.id, email: schema.users.email });
    // By key, not role: two of them are staff. The ones showcase leaves out are undefined.
    const userId = Object.fromEntries(usersToSeed.map((u) => [u.key, users.find((x) => x.email === u.email)!.id])) as Partial<Record<(typeof seedUsers)[number]["key"], string>>;
    // Same shape Better Auth writes at sign-up: a "credential" account whose accountId is the user id.
    const passwordHash = await hashPassword(SEED_PASSWORD);
    await tx
      .insert(schema.accounts)
      .values(users.map((u) => ({ userId: u.id, accountId: u.id, providerId: "credential", password: passwordHash })));
 
    // ---- Clinics ----
    const clinicId = new Map<string, string>();
    for (const c of seed.clinics) {
      const [row] = await tx
        .insert(schema.clinics)
        .values({ id: demoId("clinic", c.slug), isDemo: true, name: c.name, address: c.address, city: c.city, phone: c.phone, services: c.services, timeZone: c.timeZone, lat: c.lat, lng: c.lng })
        .returning({ id: schema.clinics.id });
      clinicId.set(c.slug, row.id);
    }
    if (userId.staff) await tx.insert(schema.clinicStaff).values({ clinicId: clinicId.get(STAFF_CLINIC_SLUG)!, userId: userId.staff });
    if (userId.receivingStaff) await tx.insert(schema.clinicStaff).values({ clinicId: clinicId.get(RECEIVING_CLINIC_SLUG)!, userId: userId.receivingStaff });
 
    // ---- Practitioners and their hours ----
    const practitionerId = new Map<string, string>();
    for (const p of seed.practitioners) {
      const [row] = await tx
        .insert(schema.practitioners)
        .values({
          id: demoId("practitioner", p.slug),
          isDemo: true,
          userId: (p.slug === PRACTITIONER_SLUG && userId.practitioner) || null,
          clinicId: p.clinic ? clinicId.get(p.clinic)! : null,
          name: p.name,
          credentials: p.credentials,
          specialty: p.specialty,
          services: p.services,
          bio: p.bio,
          city: p.city,
          bookingMode: p.bookingMode,
          timeZone: p.timeZone,
          slotMinutes: p.slotMinutes,
          lat: p.lat ?? null,
          lng: p.lng ?? null,
          verifiedAt: new Date(), // unverified practitioners are hidden from search (ADM-2)
        })
        .returning({ id: schema.practitioners.id });
      practitionerId.set(p.slug, row.id);
 
      const { rules, exceptions } = seed.hoursOf(p, now);
      if (rules.length) await tx.insert(schema.availabilityRules).values(rules.map((r) => ({ ...r, practitionerId: row.id })));
      if (exceptions.length) await tx.insert(schema.availabilityExceptions).values(exceptions.map((e) => ({ ...e, practitionerId: row.id })));
    }
 
    // ---- Patients ----
    // From here on, ids are made up front so each table takes one INSERT: a production deploy
    // waits for every round trip.
    const patientId = new Map(seed.patients.map((p) => [p.slug, randomUUID() as string]));
    await tx.insert(schema.patients).values(
      seed.patients.map((p) => ({
        id: patientId.get(p.slug)!,
        isDemo: true,
        userId: p.slug === PATIENT_SLUG ? userId.patient : null,
        name: p.name,
        dob: p.dob || null,
        phone: p.phone || null,
      })),
    );

    // ---- Appointments and their history ----
    const appointmentId = new Map(appts.map((a) => [a, randomUUID() as string]));
    await tx.insert(schema.appointments).values(
      appts.map((a) => ({
        id: appointmentId.get(a)!,
        practitionerId: practitionerId.get(a.practitioner)!,
        patientId: patientId.get(a.patient)!,
        startsAt: a.start,
        endsAt: a.end,
        status: a.status,
        reason: a.reason,
        bookedBy: a.bookedBy,
        cancelledBy: a.cancelledBy ?? null,
        cancelReason: a.cancelReason ?? null,
        declineNote: a.declineNote ?? null,
        // Counts as sent: the demo patient login does exist in production, and the daily cron
        // must not email @caretrack.test, which can't receive mail.
        reminderSentAt: now,
      })),
    );
    await tx.insert(schema.appointmentEvents).values(
      appts.flatMap((a) =>
        a.history.map((h) => {
          const type = eventType(h.label);
          return { appointmentId: appointmentId.get(a)!, type, actorRole: seedActorRole(type, a), at: h.at };
        }),
      ),
    );

    // ---- Referrals and their history ----
    // No is_demo column: the demo refresh finds them through their patient and clinics, which have one.
    await tx.insert(schema.referrals).values(
      referrals.map((r) => ({
        id: demoId("referral", r.slug),
        patientId: patientId.get(r.patient)!,
        fromClinicId: clinicId.get(r.from)!,
        toClinicId: clinicId.get(r.to)!,
        specialty: r.specialty,
        urgency: r.urgency,
        reason: r.reason,
        ...r.state,
        appointmentId: r.visit && appointmentId.get(r.visit)!,
        sentAt: r.sentAt,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    );
    await tx.insert(schema.referralEvents).values(referrals.flatMap((r) => r.events.map((e) => ({ ...e, referralId: demoId("referral", r.slug) }))));

    console.log(
      `Seeded ${users.length} users, ${seed.clinics.length} clinics, ${seed.practitioners.length} practitioners, ` +
        `${seed.patients.length} patients, ${appts.length} appointments, ${referrals.length} referrals.`,
    );
    console.log("Log in as:", usersToSeed.map((u) => `${u.key} → ${u.email}`).join(", "), `(password: ${SEED_PASSWORD})`);
  });
 
  // The live site keeps taking bookings and referrals while a deploy refreshes the demo. One that
  // lands midway can block a delete (23503, or 23001 from Postgres 18 on) or deadlock with it
  // (40P01). Everything rolled back, so starting over is safe, and better than failing the deploy.
  for (let attempt = 1; ; attempt++) {
    try {
      await refresh();
      break;
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
      if (attempt === 5 || !["40P01", "23503", "23001"].includes(code ?? "")) throw err;
      console.warn(`Demo data was in use (${code}), trying again.`);
    }
  }

  await pool.end();
}
 
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
 