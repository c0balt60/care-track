// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { sendDueReminders } from "@/lib/appointment-reminders";
import { pruneRateLimits } from "@/lib/rate-limit";
import { sendReferralReminders } from "@/lib/referral-reminders";
import { purgeExpiredData } from "@/lib/retention";
import { GET } from "./route";

const error = vi.hoisted(() => vi.fn());
vi.mock("@/lib/appointment-reminders", () => ({ sendDueReminders: vi.fn() }));
vi.mock("@/lib/referral-reminders", () => ({ sendReferralReminders: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ pruneRateLimits: vi.fn() }));
vi.mock("@/lib/retention", () => ({ purgeExpiredData: vi.fn() }));
vi.mock("@/lib/logger", () => ({ requestLogger: () => ({ info: vi.fn(), warn: vi.fn(), error }) }));

const steps = { sendDueReminders, pruneRateLimits, purgeExpiredData, sendReferralReminders };
const counts = { due: 1, sent: 1, skipped: 0, failed: 0 };
const purged = { sessions: 0, verifications: 0, appointments: 0, referrals: 0, auditRows: 0 };
const call = (secret = "test-secret") => GET(new Request("http://localhost/api/cron/reminders", { headers: { authorization: `Bearer ${secret}` } }));

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", "test-secret");
  error.mockClear();
  vi.mocked(sendDueReminders).mockReset().mockResolvedValue(counts);
  vi.mocked(sendReferralReminders).mockReset().mockResolvedValue(counts);
  vi.mocked(pruneRateLimits).mockReset();
  vi.mocked(purgeExpiredData).mockReset().mockResolvedValue(purged);
});

it("runs every step and returns counts", async () => {
  const res = await call();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ...counts, purged, referrals: counts, failedSteps: 0 });
});

it.each(Object.keys(steps) as (keyof typeof steps)[])("when %s fails, the other steps still run and the failure is reported", async (name) => {
  vi.mocked(steps[name]).mockRejectedValue(new Error("boom for jo@test"));
  const res = await call();
  for (const step of Object.values(steps)) expect(step).toHaveBeenCalledTimes(1);
  expect(res.status).toBe(500);
  const body = await res.text();
  expect(JSON.parse(body)).toMatchObject({ failedSteps: 1 });
  expect(body).not.toContain("boom");
  expect(error).toHaveBeenCalledTimes(1);
});

it("does nothing without the secret", async () => {
  expect((await call("wrong")).status).toBe(401);
  for (const step of Object.values(steps)) expect(step).not.toHaveBeenCalled();
});
