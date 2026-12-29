import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NewReferral } from "./new-referral";

const typed = (form: FormData, field: string) => String(form.get(field) ?? "");
vi.mock("../actions", () => ({
  lookupReferralPatient: async (_: unknown, form: FormData) => {
    const [name, dob] = [typed(form, "name"), typed(form, "dob")];
    return { name, dob, matches: [1, 2].map((n) => ({ id: `${name}-${n}`, name, dob, hasAccount: true, phoneLast4: `000${n}` })) };
  },
  // Always fails, handing the fields back like the real action.
  createReferralDraft: async (_: unknown, form: FormData) => ({
    error: "Nope",
    values: { patientId: typed(form, "patientId"), to: typed(form, "to"), urgency: typed(form, "urgency"), reason: typed(form, "reason") },
  }),
}));
afterEach(cleanup);

const destinations = ["A", "B"].map((s) => ({ clinicId: "c", clinic: "Clinic", city: "Troy", specialty: s, value: `c:${s}` }));
const submit = (button: string) => act(async () => void fireEvent.submit(screen.getByRole("button", { name: button }).closest("form")!));
async function find(name: string) {
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: name } });
  fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "1990-01-01" } });
  await submit("Find patient");
}
const fields = () => Object.fromEntries(new FormData(screen.getByRole<HTMLFormElement>("form", { name: "Referral" })));

it("keeps every field after a failed save, and nothing after looking up someone else", async () => {
  render(<NewReferral destinations={destinations} />);
  await find("Ann");
  fireEvent.click(screen.getByLabelText(/ending 0002/));
  fireEvent.click(screen.getByLabelText("Urgent"));
  fireEvent.change(screen.getByLabelText("Refer to"), { target: { value: "c:B" } });
  fireEvent.change(screen.getByLabelText("Reason for referral"), { target: { value: "Ann's reason" } });
  await submit("Save draft");

  expect(screen.getByRole("alert").textContent).toBe("Nope");
  expect(fields()).toMatchObject({ patientId: "Ann-2", urgency: "urgent", to: "c:B", reason: "Ann's reason" });

  await find("Ben");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fields()).toMatchObject({ name: "Ben", patientId: "Ben-1", urgency: "routine", reason: "" });
});
