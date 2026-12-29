import { describe, expect, it } from "vitest";
import { APPOINTMENT_STATUSES, REFERRAL_SIDES, REFERRAL_STATUSES } from "./db/schema";
import {
  allowedMoves, attentionReasons, DEMO_DEADLINE_DAYS, isLive, isOpen, isOverdue, needsNewAppointment, statusFields, type LinkedAppointment, type ReferralStatus,
} from "./referral-rules";

const NOW = new Date("2030-01-07T12:00:00Z");
const DAY = 86_400_000;
const inDays = (n: number) => new Date(NOW.getTime() + n * DAY);
const past: LinkedAppointment = { status: "confirmed", endsAt: inDays(-1) };
const future: LinkedAppointment = { status: "confirmed", endsAt: inDays(1) };

// Written out by hand, not read from the rules file, so a changed rule fails here.
// "from>to side", with * when a note is required.
const ALLOWED = [
  "draft>sent sender", "draft>cancelled sender",
  "sent>received receiver", "sent>declined receiver *", "sent>cancelled sender",
  "received>accepted receiver", "received>needs_info receiver *", "received>declined receiver *", "received>cancelled sender",
  "needs_info>received sender *", "needs_info>declined receiver *", "needs_info>cancelled sender",
  "accepted>booked receiver", "accepted>cancelled sender",
  "booked>completed receiver", "booked>cancelled sender",
  "declined>cancelled sender",
];
const allowed = new Map(ALLOWED.map((s) => [s.replace(" *", ""), s.endsWith("*")]));
const combos = REFERRAL_STATUSES.flatMap((from) => REFERRAL_STATUSES.flatMap((to) => REFERRAL_SIDES.map((side) => ({ from, to, side }))));

describe("allowedMoves", () => {
  it("covers every from/to/side combination", () => {
    expect(combos).toHaveLength(9 * 9 * 3);
    expect(allowed.size).toBe(17);
  });

  it.each(combos)("$from -> $to by $side", ({ from, to, side }) => {
    const move = allowedMoves(side, { status: from, appointment: past }, NOW).find((m) => m.to === to);
    const key = `${from}>${to} ${side}`;
    expect(Boolean(move)).toBe(allowed.has(key));
    if (move) expect(Boolean(move.noteRequired)).toBe(allowed.get(key));
  });

  it("completes only once an agreed visit is over", () => {
    const can = (appointment: LinkedAppointment | null) =>
      allowedMoves("receiver", { status: "booked", appointment }, NOW).some((m) => m.to === "completed");
    expect(can(past)).toBe(true);
    expect(can({ ...past, status: "completed" })).toBe(true);
    expect(can({ ...past, endsAt: NOW })).toBe(true);
    expect(can(future)).toBe(false);
    expect(can(null)).toBe(false);
    for (const status of ["pending", "cancelled", "declined"] as const) expect(can({ ...past, status }), status).toBe(false);
  });
});

describe("appointments", () => {
  it("is live while pending or confirmed and not over", () => {
    for (const status of APPOINTMENT_STATUSES) {
      expect(isLive({ status, endsAt: inDays(1) }, NOW), status).toBe(status === "pending" || status === "confirmed");
      expect(isLive({ status, endsAt: inDays(-1) }, NOW), status).toBe(false);
    }
  });

  it("asks for a new appointment only when a booked one fell through", () => {
    const needs = (status: ReferralStatus, appointment: LinkedAppointment | null) => needsNewAppointment({ status, appointment }, NOW);
    expect(needs("booked", null)).toBe(true);
    expect(needs("booked", { ...future, status: "cancelled" })).toBe(true);
    expect(needs("booked", { ...future, status: "declined" })).toBe(true);
    expect(needs("booked", { ...past, status: "pending" })).toBe(true); // nobody answered in time
    expect(needs("booked", future)).toBe(false);
    expect(needs("booked", past)).toBe(false);
    expect(needs("accepted", null)).toBe(false);
    expect(needs("completed", null)).toBe(false);
  });
});

it("needs attention when overdue, declined or without its appointment, and says why", () => {
  const why = (status: ReferralStatus, dueIn: number | null, appointment: LinkedAppointment | null = null) =>
    attentionReasons({ status, dueAt: dueIn === null ? null : inDays(dueIn), appointment }, NOW);
  for (const status of ["draft", "sent", "received", "needs_info", "accepted"] as const) {
    expect(why(status, 1), status).toEqual([]);
    expect(why(status, -1), status).toEqual(["overdue"]);
  }
  expect(why("declined", 1)).toEqual(["declined"]);
  expect(why("declined", -1)).toEqual(["declined", "overdue"]);
  expect(why("booked", 1, future)).toEqual([]);
  expect(why("booked", 1, { ...future, status: "cancelled" })).toEqual(["needs_appointment"]);
  expect(why("booked", -1)).toEqual(["needs_appointment", "overdue"]);
  expect(why("completed", null)).toEqual([]);
  expect(why("cancelled", null)).toEqual([]);
});

describe("statusFields", () => {
  it("names who acts next", () => {
    const owners = Object.fromEntries(REFERRAL_STATUSES.map((s) => [s, statusFields(s, "routine", NOW).nextOwner]));
    expect(owners).toEqual({
      draft: "sender", needs_info: "sender", declined: "sender",
      sent: "receiver", received: "receiver", accepted: "receiver", booked: "receiver",
      completed: null, cancelled: null,
    });
  });

  it("sets a due time by status and urgency, clears the reminder, and leaves closed ones without", () => {
    for (const status of REFERRAL_STATUSES) {
      for (const urgency of ["routine", "urgent"] as const) {
        const f = statusFields(status, urgency, NOW);
        expect(f.reminderSentAt).toBeNull();
        if (isOpen(status)) expect(f.dueAt).toEqual(inDays(DEMO_DEADLINE_DAYS[status as "sent"][urgency]));
        else expect(f.dueAt).toBeNull();
      }
    }
    expect(REFERRAL_STATUSES.filter((s) => !isOpen(s))).toEqual(["completed", "cancelled"]);
  });

  it("counts a booked referral from the end of its appointment", () => {
    expect(statusFields("booked", "urgent", NOW, inDays(10)).dueAt).toEqual(inDays(10 + DEMO_DEADLINE_DAYS.booked.urgent));
  });
});

it("is overdue only after the due time", () => {
  expect(isOverdue(inDays(-1), NOW)).toBe(true);
  expect(isOverdue(NOW, NOW)).toBe(false);
  expect(isOverdue(inDays(1), NOW)).toBe(false);
  expect(isOverdue(null, NOW)).toBe(false);
});
