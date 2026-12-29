# Access-control review (CMP-1, #39)

We tried to read or change other users' appointments and patients across roles and clinics. Every attack is a test in [`lib/access-control.test.ts`](../lib/access-control.test.ts) or [`lib/better-auth.test.ts`](../lib/better-auth.test.ts), so a later change can't quietly reopen a hole. Referrals have their own pass (REF-6, #88) in [`lib/referral-access.test.ts`](../lib/referral-access.test.ts). Run them all with `pnpm exec vitest run lib/access-control.test.ts lib/referral-access.test.ts lib/better-auth.test.ts`.

**Result:** no attack read or changed another user's data. We found two problems, and both are fixed (see [Findings](#findings)).

## How the tests attack

The fixture has:
- two clinics, X and Y;
- one practitioner at each: A at X, B at Y;
- staff at each clinic;
- two patients: P1 sees A, P2 sees B;
- an admin.

Each test signs in as one of them and calls a **real server action** with someone else's ids. The test passes only if the database is exactly as it was afterwards: appointments, events, audit log, users, practitioners, clinics, patients and availability.

Only the session (`lib/auth`) and Next's `redirect`/`revalidatePath` are faked. The database is PGlite with the real migrations.

The referral pass goes one step further: only the session cookie is faked. `lib/auth` is real, so each call reads the person's role and clinic from the database, as in the app. It compares every row of every table an attack could touch. Clinic X refers P1 to clinic Y, with one referral in each status, one cancelled before it was sent and one whose appointment fell through. Clinic Z has nothing to do with them, and clinic W has only an unverified practitioner.

The last group of tests is **positive controls**: the right person *can* do each thing. Without them, a broken fixture could make every "nothing changed" test pass for the wrong reason.

## Who may do what

| | Patient | Practitioner | Staff | Admin |
|---|---|---|---|---|
| See an appointment | their own | their own | their clinic's practitioners' | none |
| Approve or decline a request | no | their own | their clinic's | no |
| Cancel | their own | their own | their clinic's | no |
| Book | for themselves | no | for a patient, with their clinic's practitioners (SCH-6 #24) | no |
| Reschedule | their own | no | no | no |
| Look up a patient | no | only to refer them (REF-3 #85), same exact match | exact full name + date of birth only (SCH-6 #24) | no |
| See a referral | their own, once sent; no reason or notes | their clinic's: sent, and received once sent | the same as practitioners | none |
| See the "Needs attention" list and count (REF-5 #87) | no | referrals waiting on their clinic | the same as practitioners | no |
| Create, send, answer, cancel a referral | no | from their clinic | from their clinic | no |
| Receive, accept, decline, book, complete a referral | no | sent to their clinic; to link the visit they see that patient's upcoming times with any practitioner there | sent to their clinic | no |
| Say "I haven't heard back" | their own, once a week each | no | no | no |
| Edit availability | no | their own | no | no |
| Edit the clinic, remove a practitioner from it | no | no | their own clinic | no |
| Edit patient details | their own | no | no | no |
| Change roles, disable accounts, verify practitioners | no | no | no | yes |
| Delete an account (#78) | their own, with their password | no | no | any, except their own or the last active admin |

The appointment rules live in one pure function, `involves()` and `can()` in [`lib/appointment-rules.ts`](../lib/appointment-rules.ts). Pages and actions both use it, so a hidden button and a refused action can't disagree. Referrals work the same way: [`lib/referral-rules.ts`](../lib/referral-rules.ts) says who may make which move, and `sideOf()` in [`lib/referrals.ts`](../lib/referrals.ts) says who is a party.

## What we tried

| Attack | Result | Why it holds |
|---|---|---|
| P2 cancels P1's appointment | Refused, shown as "not found" | `changeStatus` reloads the appointment inside the transaction and checks `involves()` |
| Practitioner B approves, declines or cancels A's appointments | Refused | Same check |
| Staff at Y act on X's appointments | Refused | `involves()` compares the practitioner's clinic with the staff member's |
| P1 approves their own request | Refused (`forbidden`) | `can()`: only the clinic side approves |
| Admin cancels an appointment | Sent to login | The actions only accept patient, practitioner or staff |
| A malformed id (`1 OR 1=1`) | "Not found" | `isId()` before any query; ids are never put into SQL as text |
| B, Y-staff or admin open A's appointment page | `null`, so the page 404s | `loadAppointmentFor` checks `involves()` |
| Y-staff list X's practitioner's appointments with `?practitioner=` | Empty | `listAppointmentsFor` puts the party check in the SQL `WHERE`, so a filter can only narrow it |
| P2 books a slot and passes P1's appointment as `rescheduleFromId` | Refused (`reschedule`) | `checkReschedule` requires the old appointment to be the patient's own |
| Staff, practitioner or admin use the patient booking action | Refused | It books only for the signed-in patient |
| Y-staff book for X's practitioner | Refused (`clinic`) | `bookSlot` checks the practitioner is at the staff member's clinic, from the session |
| Staff send another patient's id with the looked-up name and date of birth | Refused | `patientMatching` requires the id, name and date of birth to all match the same patient |
| Y-staff add a new patient and book X's practitioner | Refused, and no patient is created | Creating and booking share one transaction |
| Patient, practitioner or admin look up or book for a patient | Refused | Both staff actions call `getViewerAs("staff")` first |
| P1 deletes their account with P2's `userId` in the form | Only ever their own; with a wrong password, nothing | `deleteMyAccount` takes the user from the session and checks the password against their hash |
| Staff, practitioner or admin use the patient's "delete my account" | Refused | It only accepts a signed-in patient |
| A patient, practitioner or staff member calls the admin delete | Sent to login, nothing changed | `deleteAccount` calls `getViewerAs("admin")` first |
| Y opens or changes a referral X hasn't sent yet | "Not found", the same as an unknown id | `sideOf()` gives the receiving clinic nothing until `sent_at` is set |
| Y or an outsider looks for X's drafts or X's turn under "Needs attention" | Not listed or counted | `needingAttention()` only narrows `listReferralsFor()`, and keeps the viewer's own turn |
| X or Y makes the other clinic's move on a referral | Refused (`forbidden`) | `allowedMoves()` lists each move with the side that may make it |
| An unrelated clinic, or a practitioner without one, opens, moves or relinks a referral in any status | "Not found", and nothing on their lists | `sideOf()`, and the same rule in the `WHERE` of `listReferralsFor()` |
| A practitioner or staff member who moved to another clinic uses the old clinic's referrals | "Not found" | The clinic is read from the database on every request, never remembered |
| Y or the patient looks for a draft that was cancelled before it was sent | "Not found" | `sent_at` decides, not the status |
| P2 opens P1's referral; P1 looks for the reason or the notes on their own | "Not found"; both are blank | `sideOf()`; `loadReferralFor()` takes them out before the page gets them |
| A status that doesn't exist (`overdue`, `__proto__`), or one the current status doesn't lead to | Refused (`forbidden`) | Only the moves listed for that status are looked up |
| Y links another patient's appointment, one at another clinic, a cancelled one or a past one | Refused (`appointment`), and never offered | `linkable()`, checked again with the appointment locked |
| X adds a clinic, status, owner or sent date to the create form | Ignored: a draft from X | The clinic comes from the session, the rest from the rules |
| X refers to its own clinic, one with nobody verified, or a specialty not offered | Refused | `referralDestinations()` lists what's allowed |
| Patient, admin, someone signed out or staff without a clinic looks a patient up through the referral form | The same refusal whether or not the patient exists, and no audit row | Role and clinic are checked before the lookup |
| Patient or admin changes a referral; a clinic says "haven't heard back" for the patient | Sent to login | Each action accepts only its own roles |
| Staff create a referral with another patient's id | Refused | `patientMatching`, run again inside the transaction |
| A practitioner without a clinic looks a patient up to refer them | Refused before the lookup | `clinicIdOf()` reads their row; no clinic grants nothing |
| B removes A's availability exception | Nothing removed | The `DELETE` is scoped to the session's practitioner id |
| Y-staff remove X's practitioner | Refused (`not-on-team`) | The `UPDATE` requires the practitioner to be on the staff member's clinic |
| Y-staff edit their clinic with `clinicId` set to X in the form | Only Y changes | The clinic comes from the session; form ids are ignored |
| P2 edits details with P1's `patientId` in the form | Only P2 changes | The patient comes from the session |
| B edits a profile with A's `practitionerId` in the form | Only B changes | The practitioner comes from the session |
| A patient, practitioner or staff member calls the admin actions (role, disable, enable, verify, unverify) | Sent to login, nothing changed | Each admin action calls `getViewerAs("admin")` first |
| Signed-in user calls `/api/auth/update-user` with `role: "admin"` | Refused | `role` has `input: false` in [`lib/better-auth.ts`](../lib/better-auth.ts) |
| Signed-in user calls `/api/auth/delete-user` or `/change-email` | Refused | Not enabled |
| Signed-in user revokes another user's session token | Their session survives | Better Auth only revokes your own sessions |

**Checked by reading, not by test:**
- `saveAvailability` and `addException` take the practitioner from the session, never the form.
- Every page under `app/(app)` starts with `requireRole()`.
- The cron route compares `CRON_SECRET` in constant time and refuses every call when it's unset ([`lib/cron-auth.ts`](../lib/cron-auth.ts), which has its own tests).

**Do the referral tests bite?** We broke 13 checks one at a time (who counts as sender, receiver or patient; hiding unsent referrals on the page and in the lists; the side filter in `allowedMoves()`; each condition of `linkable()`; blanking the reason and notes for patients) and ran `lib/referral-access.test.ts`. Every one made it fail.

## Findings

The referral pass (#88) found no hole. The findings below are from the first pass.

### 1. Three changes weren't audited (fixed)

These changed data without writing an audit row, so nobody could tell who changed them:
- editing a clinic's profile;
- removing a practitioner from a clinic;
- editing a practitioner's public profile.

Now each writes its row in the same transaction as the change: `clinic.update`, `practitioner.leave_clinic` and `practitioner.update`. A new `diffOf()` in [`lib/audit.ts`](../lib/audit.ts) records the before and after values. This is public business data, not PHI; patient details still use `redactedDiff()`.

Tested by the positive controls in `lib/access-control.test.ts`.

### 2. Better Auth endpoints the app doesn't use were open (fixed)

Any signed-in user could call these over HTTP:
- **`/api/auth/update-user`** accepted a 5,000-character name and a `javascript:` image URL. That skips the app's validation (200 characters) and the audit log, and it changes `users.name` without `patients.name`.
- **`/api/auth/verify-password` and `/change-password`** let someone holding a session guess the account's password **outside the login rate limit**.

All three are now in `disabledPaths` and return 404. If settings later offers "change password", build it as a rate-limited server action, as we did for log-in.

Tested in `lib/better-auth.test.ts`: "blocks the account endpoints the app doesn't use".

## By design, not findings

- **Staff can look up any patient, but only by exact full name and date of birth** (SCH-6 #24). Patients aren't tied to one clinic, so this is how a returning patient is found without a duplicate record. Nothing partial comes back, so the list can't be browsed. A match shows only the last 4 phone digits, every patient shown is audited (`patient.lookup`), and lookups are capped at 30 per 15 minutes per staff member, so dates of birth can't be guessed one by one. See [`lib/patient-lookup.ts`](../lib/patient-lookup.ts).

- **Practitioners can look patients up too, but only to refer them** (REF-3 #85). Same exact match, same audit row, and the same counter as the booking lookup, so two forms don't give anyone more guesses. The booking lookup still refuses practitioners. The sending clinic never sees more of the phone number than the lookup shows; the receiving clinic, which has to call the patient, sees it in full.
- **Unverified practitioners can be opened and booked by direct link.** ADM-2 hides them from listings only; that was a deliberate choice.
- **Anyone can sign up as a practitioner or staff member, but it grants nothing.** Those accounts have no practitioner or clinic row until one is linked, and `getViewerAs` treats a role without its row as signed out.
- **Admins can't see appointments or patient details.** Their tools are users, practitioners and the audit log, which holds ids, not health information.
