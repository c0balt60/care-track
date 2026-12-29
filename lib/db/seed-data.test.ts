// @vitest-environment node
// The 200 seeded referrals (REF-7 #89), checked without a database.
import { describe, expect, it } from "vitest";
import { dayKey, minuteOfDay, toMinutes, weekday } from "../dates";
import { allowedMoves, attentionReasons, needsNewAppointment, statusFields } from "../referral-rules";
import { REFERRAL_STATUSES } from "./schema";
import { appointments, clinics, hoursOf, PATIENT_SLUG, patients, practitioners, RECEIVING_CLINIC_SLUG, referrals, STAFF_CLINIC_SLUG, type SeedReferral } from "./seed-data";

const NOW = new Date("2030-01-08T15:00:00Z");
const tally = (list: string[]) => list.reduce<Record<string, number>>((n, k) => ({ ...n, [k]: (n[k] ?? 0) + 1 }), {});
const linked = (r: SeedReferral) => r.visit && { status: r.visit.status, endsAt: r.visit.end };
/** Everything but the dates. */
const content = (list: SeedReferral[]) => JSON.parse(JSON.stringify(list, (_, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? "date" : v)));

describe("seeded referrals", { timeout: 30_000 }, () => {
  const list = referrals(NOW);

  it("are 200, in every status, both urgencies, with the cases worth showing", () => {
    expect(list).toHaveLength(200);
    expect(new Set(list.map((r) => r.slug)).size).toBe(200);
    expect(tally(list.map((r) => r.state.status))).toEqual({
      draft: 12, sent: 28, received: 24, needs_info: 18, accepted: 20, booked: 36, declined: 16, completed: 32, cancelled: 14,
    });
    const overdue = list.filter((r) => r.state.dueAt && r.state.dueAt < NOW);
    for (const urgency of ["routine", "urgent"]) {
      expect(list.filter((r) => r.urgency === urgency).length, urgency).toBeGreaterThanOrEqual(40);
      expect(overdue.filter((r) => r.urgency === urgency).length, urgency).toBeGreaterThanOrEqual(10);
    }
    const weeksAgo = NOW.getTime() - 14 * 86_400_000;
    expect(list.filter((r) => r.state.status === "sent" && r.sentAt!.getTime() < weeksAgo)).toHaveLength(12); // lost
    expect(list.filter((r) => needsNewAppointment({ status: r.state.status, appointment: linked(r) }, NOW))).toHaveLength(8);
    expect(list.filter((r) => r.state.status === "cancelled" && !r.sentAt)).toHaveLength(4);
  });

  it("are the same every run, whatever the day, apart from the dates", () => {
    expect(referrals(NOW)).toEqual(list);
    expect(content(referrals(new Date("2031-07-19T02:00:00Z")))).toEqual(content(list));
  });

  it("go between two clinics, for a specialty the receiving one offers", () => {
    for (const r of list) {
      expect(r.from).not.toBe(r.to);
      expect(clinics.some((c) => c.slug === r.from) && patients.some((p) => p.slug === r.patient)).toBe(true);
      expect(practitioners.some((p) => p.clinic === r.to && p.specialty === r.specialty)).toBe(true);
    }
  });

  it("give each seeded login a useful mix, and the patient only a few", () => {
    const statuses = (side: "from" | "to", slug: string) => new Set(list.filter((r) => r[side] === slug).map((r) => r.state.status));
    expect(statuses("from", STAFF_CLINIC_SLUG).size).toBe(REFERRAL_STATUSES.length);
    expect(statuses("to", STAFF_CLINIC_SLUG).size).toBeGreaterThanOrEqual(8);
    expect(statuses("to", RECEIVING_CLINIC_SLUG).size).toBeGreaterThanOrEqual(8);
    // Something is waiting on every clinic that has a login.
    for (const [slug, side, key] of [[STAFF_CLINIC_SLUG, "sender", "from"], [STAFF_CLINIC_SLUG, "receiver", "to"], [RECEIVING_CLINIC_SLUG, "receiver", "to"]] as const) {
      const waiting = list.filter((r) => r[key] === slug && r.state.nextOwner === side && attentionReasons({ ...r.state, appointment: linked(r) }, NOW).length);
      expect(waiting.length, `${slug} ${side}`).toBeGreaterThanOrEqual(3);
    }
    const mine = list.filter((r) => r.patient === PATIENT_SLUG);
    expect(mine.map((r) => r.state.status).sort()).toEqual(["booked", "completed", "draft", "received", "sent"]);
  });

  it("use made-up people: fictional 555-01xx numbers, unique names, no health card numbers", () => {
    for (const p of patients) expect(p.phone).toMatch(/^\(\d{3}\) 555-01\d\d$/);
    expect(new Set(patients.map((p) => p.name)).size).toBe(patients.length);
    expect(new Set(patients.map((p) => p.phone)).size).toBe(patients.length);
    expect(Object.keys(patients[10]).sort()).toEqual(["dob", "name", "phone", "slug"]);
  });
});

// Weekdays, both clock changes, a leap day, and runs just before and after midnight in Toronto.
const DAYS = [
  ...[5, 6, 7, 8, 9, 10, 11].map((d) => `2030-08-${String(d).padStart(2, "0")}T14:00:00Z`),
  "2030-03-10T05:30:00Z", "2030-03-14T12:00:00Z", "2030-11-03T04:30:00Z", "2030-11-05T04:59:00Z", "2032-02-29T23:59:00Z",
];
// About a second each here, so more than the 5s default allows on a slow CI machine.
it.each(DAYS)("histories and visits hold up when seeded at %s", { timeout: 30_000 }, (day) => {
  const now = new Date(day);
  const list = referrals(now);
  for (const r of list) {
    const why = `referral ${r.slug}`;
    // The history: only moves the rules allow, by the right side, in order, none in the future.
    expect(r.events[0], why).toMatchObject({ type: "created", toStatus: "draft", side: "sender", at: r.createdAt });
    let status = r.events[0].toStatus!;
    let changedAt = r.createdAt;
    r.events.forEach((e, k) => {
      expect(e.at.getTime(), why).toBeLessThan(now.getTime());
      if (k) expect(e.at.getTime(), why).toBeGreaterThan(r.events[k - 1].at.getTime());
      if (e.type !== "status_changed") return;
      const move = allowedMoves(e.side, { status, appointment: linked(r) }, e.at).find((m) => m.to === e.toStatus);
      expect(move, `${why}: ${status} -> ${e.toStatus} by ${e.side}`).toBeDefined();
      expect(e.fromStatus, why).toBe(status);
      if (move!.noteRequired) expect(e.note, why).toBeTruthy();
      [status, changedAt] = [e.toStatus!, e.at];
    });
    expect(r.events.filter((e) => e.type === "not_heard_back" && r.patient !== PATIENT_SLUG), why).toEqual([]);

    // The current row agrees with it.
    expect(r.state.status, why).toBe(status);
    expect(r.sentAt, why).toEqual(r.events.find((e) => e.toStatus === "sent")?.at ?? null);
    const off = r.visit?.history.find((h) => h.label === "Cancelled" || h.label === "Declined");
    const expected = off ? statusFields(status, r.urgency, off.at) : statusFields(status, r.urgency, changedAt, r.visit?.end);
    // Every due time already counts as reminded, so the cron never emails about seeded rows.
    expect(r.state, why).toEqual({ ...expected, reminderSentAt: expected.dueAt && now });

    // The visit: this patient, at the receiving clinic, for the right specialty, inside their hours.
    const bookedAt = r.events.find((e) => e.toStatus === "booked")?.at;
    expect(Boolean(r.visit), why).toBe(Boolean(bookedAt));
    if (!r.visit || !bookedAt) continue;
    const { start, end } = r.visit;
    const p = practitioners.find((x) => x.slug === r.visit!.practitioner)!;
    expect([r.visit.patient, p.clinic, p.specialty], why).toEqual([r.patient, r.to, r.specialty]);
    expect(start.getTime(), why).toBeGreaterThan(bookedAt.getTime());
    if (r.visit.status === "completed") expect(end.getTime(), why).toBeLessThan(now.getTime());
    else expect(start.getTime(), why).toBeGreaterThan(now.getTime());
    const { rules, exceptions } = hoursOf(p, now);
    const date = dayKey(start, p.timeZone);
    const special = exceptions.filter((e) => e.date === date);
    const hours = special.length ? special : rules.filter((h) => h.weekday === weekday(date));
    const minute = minuteOfDay(start, p.timeZone);
    expect(hours.some((h) => h.startTime && toMinutes(h.startTime) <= minute && minute + p.slotMinutes <= toMinutes(h.endTime!)), why).toBe(true);
  }

  // Nobody is in two places at once, fixture appointments included.
  const all = [...appointments(now), ...list.flatMap((r) => r.visit ?? [])];
  for (const v of list.flatMap((r) => r.visit ?? [])) {
    const clash = all.filter((a) => a !== v && (a.practitioner === v.practitioner || a.patient === v.patient) && a.start < v.end && a.end > v.start);
    expect(clash, `${v.practitioner} ${v.start.toISOString()}`).toEqual([]);
  }
  // Visitors still find open times: few visits ahead per practitioner, and none in the next two days.
  const ahead = list.flatMap((r) => (r.visit?.status === "confirmed" ? [r.visit] : []));
  expect(Math.max(...Object.values(tally(ahead.map((v) => v.practitioner))))).toBeLessThanOrEqual(4);
  expect(Math.min(...ahead.map((v) => v.start.getTime())) - now.getTime()).toBeGreaterThan(2 * 86_400_000);
});
