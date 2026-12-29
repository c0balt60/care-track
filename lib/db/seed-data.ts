// FAKE DATA for local development and the public demo, read only by lib/db/seed.ts
// (`pnpm db:seed` locally, `pnpm db:demo` on every production deploy). Every row it
// writes has is_demo = true, which puts a "Demo data" badge next to practitioner names.
// Every name, date of birth and phone number here is made up (555 numbers).
// The app never reads this file at runtime: pages read the database.
//
// Dates are relative to the day you seed, so the dashboards always have something
// today, upcoming and past.
import { addDays, dayKey, daysBetween, toMinutes, zoned } from "../dates";
import { allowedMoves, DEMO_DEADLINE_DAYS, statusFields, type ReferralSide, type ReferralStatus, type ReferralUrgency } from "../referral-rules";
import { generateSlots } from "../slots";
import type { APPOINTMENT_STATUSES, REFERRAL_EVENT_TYPES, ROLES } from "./schema";

type Status = (typeof APPOINTMENT_STATUSES)[number];
type Role = (typeof ROLES)[number];
type Hours = [from: string, to: string][];

export type SeedClinic = { slug: string; name: string; address: string; city: string; phone: string; services: string[]; timeZone: string; lat: number; lng: number };

export type SeedPractitioner = {
  slug: string;
  name: string;
  credentials: string;
  specialty: string;
  services: string[];
  bio: string;
  clinic: string | null;
  city: string;
  bookingMode: "instant" | "approval";
  timeZone: string;
  slotMinutes: number;
  /** Solo practices only; practitioners at a clinic use the clinic's (see schema). */
  lat?: number;
  lng?: number;
  /** Weekly hours, 0 = Sunday */
  hours: Partial<Record<number, Hours>>;
  /** `day` is days from today. Empty `hours` means closed. */
  exceptions: { day: number; hours: Hours; note: string }[];
};

export type SeedPatient = { slug: string; name: string; dob: string; phone: string };

export type SeedAppointment = {
  practitioner: string;
  patient: string;
  start: Date;
  end: Date;
  status: Status;
  reason: string;
  bookedBy: "patient" | "staff";
  cancelledBy?: Role;
  cancelReason?: string;
  declineNote?: string;
  history: { label: string; at: Date }[];
};

/** Which fake person each seed login is. */
export const PATIENT_SLUG = "jordan";
export const PRACTITIONER_SLUG = "rivera";
export const STAFF_CLINIC_SLUG = "northside";
/** The second staff login's clinic, so the receiving side of a referral can be tried too. */
export const RECEIVING_CLINIC_SLUG = "glebe";

const TZ = "America/Toronto";

export const clinics: SeedClinic[] = [
  {
    slug: "northside",
    name: "Northside Clinic",
    address: "220 King St W",
    city: "Toronto, ON",
    lat: 43.6532,
    lng: -79.3832,
    phone: "(416) 555-0142",
    services: ["Dermatology", "Family medicine", "Physical therapy"],
    timeZone: TZ,
  },
  // Clinics in other cities, so search and the map have something to show beyond Toronto.
  {
    slug: "glebe",
    name: "Glebe Family Health",
    address: "780 Bank St",
    city: "Ottawa, ON",
    lat: 45.3990,
    lng: -75.6890,
    phone: "(613) 555-0118",
    services: ["Family medicine", "Physical therapy"],
    timeZone: TZ,
  },
  {
    slug: "kits",
    name: "Kitsilano Health Centre",
    address: "2150 W 4th Ave",
    city: "Vancouver, BC",
    lat: 49.2680,
    lng: -123.1570,
    phone: "(604) 555-0176",
    services: ["Family medicine", "Dermatology"],
    timeZone: "America/Vancouver",
  },
  {
    slug: "plateau",
    name: "Clinique Plateau Santé",
    address: "4200 Rue Saint-Denis",
    city: "Montréal, QC",
    lat: 45.5225,
    lng: -73.5788,
    phone: "(514) 555-0131",
    services: ["Family medicine", "Dentistry", "Psychology"],
    timeZone: TZ,
  },
  {
    slug: "beltline",
    name: "Beltline Medical Centre",
    address: "1201 1 St SW",
    city: "Calgary, AB",
    lat: 51.0420,
    lng: -114.0640,
    phone: "(403) 555-0152",
    services: ["Optometry", "Sports medicine", "Massage therapy"],
    timeZone: "America/Edmonton",
  },
  {
    slug: "whyte",
    name: "Whyte Avenue Wellness",
    address: "10350 82 Ave NW",
    city: "Edmonton, AB",
    lat: 53.5180,
    lng: -113.4960,
    phone: "(780) 555-0127",
    services: ["Chiropractic", "Family medicine"],
    timeZone: "America/Edmonton",
  },
  {
    slug: "exchange",
    name: "Exchange District Health",
    address: "165 McDermot Ave",
    city: "Winnipeg, MB",
    lat: 49.8990,
    lng: -97.1390,
    phone: "(204) 555-0145",
    services: ["Pediatrics", "Women's health"],
    timeZone: "America/Winnipeg",
  },
  {
    slug: "northend",
    name: "North End Community Health",
    address: "2165 Gottingen St",
    city: "Halifax, NS",
    lat: 44.6560,
    lng: -63.5900,
    phone: "(902) 555-0168",
    services: ["Family medicine", "Nutrition"],
    timeZone: "America/Halifax",
  },
];

const weekdays = (hours: Hours) => ({ 1: hours, 2: hours, 3: hours, 4: hours, 5: hours });

export const practitioners: SeedPractitioner[] = [
  {
    slug: "rivera",
    name: "Dr. Sam Rivera",
    credentials: "MD",
    specialty: "Dermatology",
    services: ["Skin checks", "Acne", "Rashes and eczema", "Mole removal"],
    bio: "Board-certified dermatologist with 12 years of practice. Sees adults and teens for everyday skin concerns and yearly skin checks.",
    clinic: "northside",
    city: "Toronto, ON",
    bookingMode: "approval",
    timeZone: TZ,
    slotMinutes: 30,
    hours: { 1: [["09:00", "12:00"], ["13:00", "17:00"]], 2: [["09:00", "17:00"]], 4: [["09:00", "17:00"]], 5: [["09:00", "13:00"]] },
    exceptions: [
      { day: 8, hours: [], note: "Conference" },
      { day: 12, hours: [["10:00", "14:00"]], note: "Short day" },
    ],
  },
  {
    slug: "kim",
    name: "Dr. Jo Kim",
    credentials: "DO",
    specialty: "Family medicine",
    services: ["Annual physicals", "Sick visits", "Vaccines", "Chronic care"],
    bio: "Family doctor for all ages. Same-week sick visits are usually available.",
    clinic: "northside",
    city: "Toronto, ON",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 20,
    hours: weekdays([["08:00", "12:00"], ["13:00", "16:00"]]),
    exceptions: [],
  },
  {
    slug: "patel",
    name: "Priya Patel",
    credentials: "DPT",
    specialty: "Physical therapy",
    services: ["Back and neck pain", "Sports injuries", "Post-surgery rehab"],
    bio: "Physical therapist focused on getting runners and weekend athletes back to what they love.",
    clinic: "northside",
    city: "Toronto, ON",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 45,
    hours: { 1: [["10:00", "18:00"]], 3: [["10:00", "18:00"]], 5: [["10:00", "18:00"]] },
    exceptions: [],
  },
  {
    slug: "okafor",
    name: "Dr. Ava Okafor",
    credentials: "MD",
    specialty: "Orthopedics",
    services: ["Knee and hip pain", "Fractures", "Joint injections"],
    bio: "Orthopedic surgeon in solo practice. Reviews each request to make sure a visit is the right next step.",
    clinic: null,
    city: "North York, ON",
    lat: 43.7615,
    lng: -79.4111,
    bookingMode: "approval",
    timeZone: TZ,
    slotMinutes: 30,
    hours: { 2: [["09:00", "15:00"]], 3: [["09:00", "15:00"]], 4: [["09:00", "15:00"]] },
    exceptions: [],
  },
  {
    slug: "nguyen",
    name: "Dr. Minh Nguyen",
    credentials: "MD",
    specialty: "Pediatrics",
    services: ["Well-child visits", "Sick visits", "Vaccines"],
    bio: "Pediatrician for newborns through age 18. Saturday mornings available.",
    clinic: null,
    city: "Mississauga, ON",
    lat: 43.5890,
    lng: -79.6441,
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 30,
    hours: { ...weekdays([["08:00", "12:00"]]), 6: [["08:00", "12:00"]] },
    exceptions: [],
  },
  {
    slug: "tremblay",
    name: "Dr. Claire Tremblay",
    credentials: "MD",
    specialty: "Family medicine",
    services: ["Annual physicals", "Sick visits", "Prescription renewals"],
    bio: "Family doctor taking new patients. Evening hours on Thursdays.",
    clinic: "glebe",
    city: "Ottawa, ON",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 20,
    hours: { ...weekdays([["09:00", "16:00"]]), 4: [["12:00", "20:00"]] },
    exceptions: [],
  },
  {
    slug: "mensah",
    name: "Kwame Mensah",
    credentials: "PT",
    specialty: "Physical therapy",
    services: ["Back and neck pain", "Sports injuries", "Posture and ergonomics"],
    bio: "Physical therapist who works with desk workers and recreational hockey players.",
    clinic: "glebe",
    city: "Ottawa, ON",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 45,
    hours: { 2: [["08:00", "16:00"]], 4: [["08:00", "16:00"]], 6: [["09:00", "13:00"]] },
    exceptions: [],
  },
  {
    slug: "wong",
    name: "Dr. Emily Wong",
    credentials: "MD",
    specialty: "Family medicine",
    services: ["Sick visits", "Vaccines", "Travel health"],
    bio: "Family doctor with a focus on travel health and preventive care.",
    clinic: "kits",
    city: "Vancouver, BC",
    bookingMode: "instant",
    timeZone: "America/Vancouver",
    slotMinutes: 20,
    hours: weekdays([["08:30", "12:30"], ["13:30", "16:30"]]),
    exceptions: [],
  },
  {
    slug: "singh",
    name: "Dr. Arjun Singh",
    credentials: "MD",
    specialty: "Dermatology",
    services: ["Skin checks", "Acne", "Psoriasis"],
    bio: "Dermatologist. Reviews each request so the visit is booked at the right length.",
    clinic: "kits",
    city: "Vancouver, BC",
    bookingMode: "approval",
    timeZone: "America/Vancouver",
    slotMinutes: 30,
    hours: { 1: [["09:00", "15:00"]], 3: [["09:00", "15:00"]], 5: [["09:00", "15:00"]] },
    exceptions: [],
  },
  // The practitioners below only have the few visits that come from seeded referrals: they're
  // here so the demo has more cities, specialties and open times to search and book.
  {
    slug: "gagnon",
    name: "Dr. Camille Gagnon",
    credentials: "MD",
    specialty: "Family medicine",
    services: ["Annual physicals", "Sick visits", "Prescription renewals"],
    bio: "Bilingual family doctor (English and French) taking new patients.",
    clinic: "plateau",
    city: "Montréal, QC",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 20,
    hours: weekdays([["08:00", "12:00"], ["13:00", "17:00"]]),
    exceptions: [],
  },
  {
    slug: "bouchard",
    name: "Dr. Luc Bouchard",
    credentials: "DDS",
    specialty: "Dentistry",
    services: ["Cleanings", "Fillings", "Emergency dental"],
    bio: "General dentist. Same-week appointments for toothaches and chipped teeth.",
    clinic: "plateau",
    city: "Montréal, QC",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 45,
    hours: { 1: [["09:00", "17:00"]], 2: [["09:00", "17:00"]], 3: [["11:00", "19:00"]], 4: [["09:00", "17:00"]] },
    exceptions: [],
  },
  {
    slug: "rossi",
    name: "Sofia Rossi",
    credentials: "PhD",
    specialty: "Psychology",
    services: ["Anxiety", "Depression", "Stress and burnout"],
    bio: "Clinical psychologist offering short-term talk therapy for adults.",
    clinic: "plateau",
    city: "Montréal, QC",
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 60,
    hours: { 2: [["12:00", "20:00"]], 3: [["12:00", "20:00"]], 5: [["09:00", "15:00"]] },
    exceptions: [],
  },
  {
    slug: "mueller",
    name: "Dr. Hannah Mueller",
    credentials: "OD",
    specialty: "Optometry",
    services: ["Eye exams", "Contact lens fittings", "Dry eye"],
    bio: "Optometrist for adults and kids. Eye exams with same-day results.",
    clinic: "beltline",
    city: "Calgary, AB",
    bookingMode: "instant",
    timeZone: "America/Edmonton",
    slotMinutes: 30,
    hours: { ...weekdays([["09:00", "17:00"]]), 6: [["10:00", "14:00"]] },
    exceptions: [],
  },
  {
    slug: "haddad",
    name: "Dr. Omar Haddad",
    credentials: "MD",
    specialty: "Sports medicine",
    services: ["Sprains and strains", "Concussion care", "Running injuries"],
    bio: "Sports medicine physician and former varsity soccer team doctor.",
    clinic: "beltline",
    city: "Calgary, AB",
    bookingMode: "instant",
    timeZone: "America/Edmonton",
    slotMinutes: 30,
    hours: { 1: [["08:00", "14:00"]], 3: [["08:00", "14:00"]], 5: [["08:00", "14:00"]] },
    exceptions: [],
  },
  {
    slug: "lin",
    name: "Grace Lin",
    credentials: "RMT",
    specialty: "Massage therapy",
    services: ["Relaxation massage", "Deep tissue", "Pregnancy massage"],
    bio: "Registered massage therapist. Direct billing to most insurance plans.",
    clinic: "beltline",
    city: "Calgary, AB",
    bookingMode: "instant",
    timeZone: "America/Edmonton",
    slotMinutes: 60,
    hours: { 2: [["10:00", "19:00"]], 4: [["10:00", "19:00"]], 6: [["09:00", "15:00"]] },
    exceptions: [],
  },
  {
    slug: "oconnor",
    name: "Dr. Liam O'Connor",
    credentials: "DC",
    specialty: "Chiropractic",
    services: ["Back pain", "Neck pain", "Headaches"],
    bio: "Chiropractor focused on desk-related back and neck pain.",
    clinic: "whyte",
    city: "Edmonton, AB",
    bookingMode: "instant",
    timeZone: "America/Edmonton",
    slotMinutes: 30,
    hours: weekdays([["07:30", "11:30"], ["14:00", "18:00"]]),
    exceptions: [],
  },
  {
    slug: "rahman",
    name: "Dr. Fatima Rahman",
    credentials: "MD",
    specialty: "Family medicine",
    services: ["Annual physicals", "Women's health", "Vaccines"],
    bio: "Family doctor with a special interest in women's health.",
    clinic: "whyte",
    city: "Edmonton, AB",
    bookingMode: "instant",
    timeZone: "America/Edmonton",
    slotMinutes: 20,
    hours: weekdays([["09:00", "16:00"]]),
    exceptions: [],
  },
  {
    slug: "bergeron",
    name: "Dr. Noah Bergeron",
    credentials: "MD",
    specialty: "Pediatrics",
    services: ["Well-child visits", "Vaccines", "Asthma"],
    bio: "Pediatrician who sees kids from birth to 17, including after-school slots.",
    clinic: "exchange",
    city: "Winnipeg, MB",
    bookingMode: "instant",
    timeZone: "America/Winnipeg",
    slotMinutes: 30,
    hours: weekdays([["10:00", "18:00"]]),
    exceptions: [],
  },
  {
    slug: "bello",
    name: "Dr. Aisha Bello",
    credentials: "MD",
    specialty: "Women's health",
    services: ["Prenatal care", "Pap tests", "Contraception"],
    bio: "Obstetrician-gynecologist offering prenatal and routine care.",
    clinic: "exchange",
    city: "Winnipeg, MB",
    bookingMode: "instant",
    timeZone: "America/Winnipeg",
    slotMinutes: 30,
    hours: { 1: [["09:00", "16:00"]], 2: [["09:00", "16:00"]], 4: [["09:00", "16:00"]] },
    exceptions: [],
  },
  {
    slug: "macleod",
    name: "Dr. Ethan MacLeod",
    credentials: "MD",
    specialty: "Family medicine",
    services: ["Sick visits", "Chronic care", "Prescription renewals"],
    bio: "Family doctor. Walk-in-style sick visits most mornings.",
    clinic: "northend",
    city: "Halifax, NS",
    bookingMode: "instant",
    timeZone: "America/Halifax",
    slotMinutes: 20,
    hours: weekdays([["08:00", "12:00"], ["13:00", "15:00"]]),
    exceptions: [],
  },
  {
    slug: "thompson",
    name: "Maya Thompson",
    credentials: "RD",
    specialty: "Nutrition",
    services: ["Meal planning", "Diabetes nutrition", "Sports nutrition"],
    bio: "Registered dietitian. Practical plans that fit real grocery budgets.",
    clinic: "northend",
    city: "Halifax, NS",
    bookingMode: "instant",
    timeZone: "America/Halifax",
    slotMinutes: 45,
    hours: { 2: [["09:00", "17:00"]], 3: [["09:00", "17:00"]], 5: [["09:00", "13:00"]] },
    exceptions: [],
  },
  {
    slug: "cohen",
    name: "Dr. Sarah Cohen",
    credentials: "PsyD",
    specialty: "Psychology",
    services: ["Anxiety", "Couples therapy", "ADHD assessments"],
    bio: "Psychologist in solo practice. Evening appointments available.",
    clinic: null,
    city: "Toronto, ON",
    lat: 43.6708,
    lng: -79.3933,
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 60,
    hours: { 1: [["13:00", "21:00"]], 2: [["13:00", "21:00"]], 4: [["13:00", "21:00"]] },
    exceptions: [],
  },
  {
    slug: "park",
    name: "Dr. Daniel Park",
    credentials: "DDS",
    specialty: "Dentistry",
    services: ["Cleanings", "Whitening", "Kids' dentistry"],
    bio: "Family dentist. Gentle with nervous patients and kids.",
    clinic: null,
    city: "Scarborough, ON",
    lat: 43.7731,
    lng: -79.2578,
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 45,
    hours: { ...weekdays([["09:00", "17:00"]]), 6: [["09:00", "13:00"]] },
    exceptions: [],
  },
  {
    slug: "adeyemi",
    name: "Dr. Marcus Adeyemi",
    credentials: "MD",
    specialty: "Cardiology",
    services: ["Heart checkups", "High blood pressure", "ECGs"],
    bio: "Cardiologist seeing patients for checkups and blood pressure care.",
    clinic: null,
    city: "Hamilton, ON",
    lat: 43.2557,
    lng: -79.8711,
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 30,
    hours: { 2: [["08:00", "15:00"]], 4: [["08:00", "15:00"]] },
    exceptions: [],
  },
  {
    slug: "roy",
    name: "Dr. Isabelle Roy",
    credentials: "MD",
    specialty: "Allergy and immunology",
    services: ["Allergy testing", "Hay fever", "Food allergies"],
    bio: "Allergist for adults and kids. Allergy testing done in the office.",
    clinic: null,
    city: "Laval, QC",
    lat: 45.5700,
    lng: -73.6920,
    bookingMode: "instant",
    timeZone: TZ,
    slotMinutes: 30,
    hours: { 1: [["09:00", "15:00"]], 3: [["09:00", "15:00"]], 5: [["09:00", "15:00"]] },
    exceptions: [],
  },
];

const FIRST = ["Avery", "Blair", "Casey", "Devon", "Emerson", "Finley", "Harper", "Indigo", "Kendall", "Marlow", "Quinn", "Skyler"];
const LAST = ["Testwell", "Sampleton", "Fakeley", "Demoson", "Mockford", "Placeholder", "Examplesby", "Fixturely", "Pretendson", "Madeupski"];
const pad = (n: number) => String(n).padStart(2, "0");

/** Patients to refer, with no login. 12 and 10 names pair up 60 ways before repeating. The last 12 are children. */
const ADULTS = 48;
const referredPatients: SeedPatient[] = Array.from({ length: 60 }, (_, i) => ({
  slug: `referred-${i}`,
  name: `${FIRST[i % 12]} ${LAST[i % 10]}`,
  dob: `${i < ADULTS ? 1948 + ((i * 7) % 56) : 2014 + (i % 8)}-${pad(1 + (i % 12))}-${pad(1 + ((i * 5) % 28))}`,
  phone: `(437) 555-01${pad(i)}`,
}));

export const patients: SeedPatient[] = [
  { slug: "jordan", name: "Jordan Lee", dob: "1990-04-12", phone: "(416) 555-0110" },
  { slug: "jamie", name: "Jamie Doe", dob: "1985-09-30", phone: "(416) 555-0123" },
  { slug: "alex", name: "Alex Smith", dob: "1978-01-17", phone: "(416) 555-0187" },
  { slug: "bo", name: "Bo Chen", dob: "2001-06-05", phone: "(416) 555-0164" },
  { slug: "carmen", name: "Carmen Diaz", dob: "1995-11-21", phone: "(416) 555-0139" },
  { slug: "riley", name: "Riley Brooks", dob: "1962-03-08", phone: "(416) 555-0171" },
  ...referredPatients,
];

/** A practitioner's weekly hours and date exceptions, shaped like their database rows. */
export function hoursOf(p: SeedPractitioner, now: Date) {
  const rules = Object.entries(p.hours).flatMap(([weekday, ranges]) =>
    (ranges ?? []).map(([startTime, endTime]) => ({ weekday: Number(weekday), startTime, endTime })),
  );
  const exceptions = p.exceptions.flatMap((e): { date: string; note: string; startTime: string | null; endTime: string | null }[] => {
    const base = { date: addDays(dayKey(now, p.timeZone), e.day), note: e.note };
    // No hours = closed all day, stored as one row with no times.
    return e.hours.length ? e.hours.map(([startTime, endTime]) => ({ ...base, startTime, endTime })) : [{ ...base, startTime: null, endTime: null }];
  });
  return { rules, exceptions };
}

type Extra = Pick<SeedAppointment, "bookedBy" | "cancelledBy" | "cancelReason" | "declineNote">;

// [practitioner, patient, days from today, time, status, reason, extra]
const fixtures: [string, string, number, string, Status, string, Partial<Extra>?][] = [
  ["rivera", "jordan", 2, "10:30", "confirmed", "Rash that keeps coming back"],
  ["okafor", "jordan", 9, "09:00", "pending", "Knee pain when running"],
  ["kim", "jordan", 15, "08:40", "confirmed", "Annual physical"],
  ["kim", "jordan", -20, "09:00", "completed", "Sore throat"],
  ["patel", "jordan", -5, "10:45", "cancelled", "Lower back pain", { cancelledBy: "staff", cancelReason: "Priya is out sick that day. Sorry!" }],
  ["okafor", "jordan", -12, "13:00", "declined", "Shoulder pain", { declineNote: "Please see your primary care doctor first for a referral." }],
  ["rivera", "jamie", 0, "09:00", "confirmed", "Follow-up"],
  ["rivera", "alex", 0, "10:00", "confirmed", "New patient visit"],
  ["rivera", "bo", 0, "14:00", "confirmed", "Mole check", { bookedBy: "staff" }],
  ["rivera", "jamie", 2, "09:30", "pending", "Rash on my arm"],
  ["rivera", "carmen", 3, "14:00", "pending", "Acne follow-up"],
  ["rivera", "riley", -3, "11:00", "completed", "Skin check", { bookedBy: "staff" }],
  ["rivera", "carmen", -1, "15:00", "cancelled", "Itchy scalp", { cancelledBy: "patient" }],
  ["kim", "bo", 0, "09:20", "confirmed", "Flu symptoms"],
  ["kim", "carmen", 0, "10:00", "confirmed", "Blood pressure check"],
  ["kim", "riley", 1, "08:00", "confirmed", "Flu shot", { bookedBy: "staff" }],
  ["patel", "alex", 0, "11:30", "confirmed", "Knee rehab"],
];

const DAY = 24 * 60 * 60 * 1000;

/** The timeline the appointment detail page shows: booked, then confirmed/declined/cancelled. */
function history(a: SeedAppointment, p: SeedPractitioner, now: Date): SeedAppointment["history"] {
  const booked = new Date(Math.min(a.start.getTime() - 6 * DAY, now.getTime() - DAY));
  const h = [{ label: a.bookedBy === "staff" ? "Booked by front desk" : "Booked", at: booked }];
  if (p.bookingMode === "approval" && (a.status === "confirmed" || a.status === "completed")) h.push({ label: "Confirmed", at: booked });
  if (a.status === "declined") h.push({ label: "Declined", at: new Date(booked.getTime() + DAY) });
  if (a.status === "cancelled") h.push({ label: "Cancelled", at: new Date(booked.getTime() + DAY) });
  return h;
}

/** The fixture appointments, placed relative to `now`. */
export function appointments(now = new Date()): SeedAppointment[] {
  return fixtures.map(([practitioner, patient, days, time, status, reason, extra]) => {
    const p = practitioners.find((x) => x.slug === practitioner)!;
    const start = zoned(addDays(dayKey(now, p.timeZone), days), toMinutes(time), p.timeZone);
    const a: SeedAppointment = {
      practitioner, patient, status, reason, bookedBy: "patient", history: [], ...extra,
      start,
      end: new Date(start.getTime() + p.slotMinutes * 60_000),
    };
    a.history = history(a, p, now);
    return a;
  });
}

// ---------- Referrals (REF-7 #89) ----------
//
// 200 of them, built from their position in the list, so every run gives the same referrals
// with the dates moved to today. Each one is a list of statuses it went through; the times,
// the linked visit and the current due time are all worked out from that.

export type SeedReferral = {
  slug: string;
  patient: string;
  from: string;
  to: string;
  specialty: string;
  urgency: ReferralUrgency;
  reason: string;
  /** status, nextOwner, dueAt and reminderSentAt. */
  state: Omit<ReturnType<typeof statusFields>, "reminderSentAt"> & { reminderSentAt: Date | null };
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** The booked visit, for the statuses that have one. */
  visit: SeedAppointment | null;
  events: {
    type: (typeof REFERRAL_EVENT_TYPES)[number];
    fromStatus: ReferralStatus | null;
    toStatus: ReferralStatus | null;
    side: ReferralSide;
    actorRole: Role;
    note: string | null;
    at: Date;
  }[];
};

type Scenario = {
  count: number;
  /** The statuses after "draft", for the nth referral of this kind. */
  path: (n: number) => ReferralStatus[];
  /** Days since the last step. Left out: within the deadline, with every third one overdue. */
  age?: (n: number) => number;
  /** What became of the visit, once booked. */
  visit?: "upcoming" | "done" | "off";
  /** The demo patient login gets one of these. */
  jordan?: true;
};

const TO_BOOKED: ReferralStatus[] = ["sent", "received", "accepted", "booked"];
const SCENARIOS: Scenario[] = [
  { count: 12, path: () => [], jordan: true }, // drafts
  { count: 4, path: () => ["cancelled"], age: (n) => 2 + n * 4 }, // dropped before sending
  { count: 16, path: () => ["sent"] },
  { count: 12, path: () => ["sent"], age: (n) => 21 + n * 3, jordan: true }, // lost: sent weeks ago, never received
  { count: 24, path: () => ["sent", "received"], jordan: true },
  { count: 18, path: () => ["sent", "received", "needs_info"] },
  { count: 20, path: () => ["sent", "received", "accepted"] },
  { count: 20, path: () => TO_BOOKED, visit: "upcoming", age: (n) => 1 + (n % 6), jordan: true },
  { count: 8, path: () => TO_BOOKED, visit: "done" }, // seen, but nobody has closed it
  { count: 8, path: () => TO_BOOKED, visit: "off" }, // the appointment fell through
  { count: 16, path: (n) => (n % 2 ? ["sent", "declined"] : ["sent", "received", "declined"]) },
  { count: 32, path: () => [...TO_BOOKED, "completed"], visit: "done", age: (n) => 2 + n * 4, jordan: true },
  { count: 10, path: (n) => (n % 2 ? ["sent", "declined", "cancelled"] : ["sent", "received", "cancelled"]), age: (n) => 2 + n * 6 },
];

const REASONS: Record<string, string[]> = {
  "Chiropractic": ["Lower back pain after long days at a desk.", "Stiff neck and headaches for a month."],
  "Dentistry": ["Tooth pain when chewing on the left side.", "Chipped molar, no swelling."],
  "Dermatology": ["Mole on the shoulder that has changed colour.", "Eczema that isn't settling with the usual cream.", "Acne that hasn't improved in three months."],
  "Family medicine": ["Needs a family doctor for ongoing blood pressure checks.", "Moved recently, please take over regular care.", "Tired for several weeks, needs a general check-up."],
  "Massage therapy": ["Tight shoulders after an old sprain.", "Muscle tension, asked for hands-on treatment."],
  "Nutrition": ["Would like a meal plan for newly raised blood sugar.", "Wants help eating well while training for a race."],
  "Optometry": ["Blurry distance vision, last eye exam years ago.", "Dry eyes at the end of the work day."],
  "Pediatrics": ["Asthma follow-up before the school year.", "Behind on routine vaccines after a move."],
  "Physical therapy": ["Knee pain on stairs after a fall.", "Rehab after ankle surgery, cleared to start."],
  "Psychology": ["Trouble sleeping and feeling anxious at work.", "Asked to talk to someone about burnout."],
  "Sports medicine": ["Shin pain that returns with every run.", "Sprained wrist, still weak after six weeks."],
  "Women's health": ["Due for routine screening.", "Would like to talk through contraception options."],
};
const NOTES: Partial<Record<ReferralStatus, string[]>> = {
  needs_info: ["Which medicines are they taking now?", "Please send the latest test results.", "How long has this been going on?"],
  received: ["Added what you asked for. Nothing else has changed.", "Results are in: all normal.", "It started about two months ago."],
  declined: ["We aren't taking new patients for this until next month.", "This needs a specialist we don't have here.", "Our waiting list is over three months, please try another clinic."],
};
const pickFrom = <T,>(list: T[], n: number) => list[n % list.length];

const clinicPractitioners = practitioners.flatMap((p) => (p.clinic ? [{ ...p, clinic: p.clinic }] : []));
const atClinic = (...slugs: string[]) => clinicPractitioners.filter((p) => slugs.includes(p.clinic));
const awayFrom = (...slugs: string[]) => clinicPractitioners.filter((p) => !slugs.includes(p.clinic));

/** Who the ith referral is from, and the practitioner it's for. A quarter are sent by the staff login's clinic, a quarter go to it. */
function route(i: number) {
  const n = Math.floor(i / 4);
  if (i % 4 === 0) {
    // Every other one goes to the second staff login's clinic.
    const to = n % 2 ? awayFrom(STAFF_CLINIC_SLUG, RECEIVING_CLINIC_SLUG) : atClinic(RECEIVING_CLINIC_SLUG);
    return { from: STAFF_CLINIC_SLUG, to: pickFrom(to, Math.floor(n / 2)) };
  }
  const to = i % 4 === 1 ? pickFrom(atClinic(STAFF_CLINIC_SLUG), n) : pickFrom(awayFrom(STAFF_CLINIC_SLUG), n * 2 + (i % 4));
  const senders = clinics.filter((c) => c.slug !== STAFF_CLINIC_SLUG && c.slug !== to.clinic);
  return { from: pickFrom(senders, n + i).slug, to };
}

/** The referrals and their visits, placed relative to `now`. */
export function referrals(now = new Date()): SeedReferral[] {
  const today = dayKey(now, TZ);
  const nineAm = new Map<number, number>(); // looked up about 1,000 times for some 150 days, and time zones are slow
  // Office hours on that day, and never in the future. Later days always give later times.
  const at = (daysAgo: number, i: number) => {
    if (!nineAm.has(daysAgo)) nineAm.set(daysAgo, zoned(addDays(today, -daysAgo), 9 * 60, TZ).getTime());
    return new Date(Math.min(nineAm.get(daysAgo)! + ((i * 37) % 420) * 60_000, now.getTime() - 3_600_000));
  };
  const daysAgo = (date: Date) => daysBetween(dayKey(date, TZ), today);

  // Taken times, so no practitioner or patient is in two places at once.
  const taken = appointments(now);
  /** A free slot inside the practitioner's hours, on the first day that has one from `day` days from today. Everyone works some day each week. */
  function freeSlot(p: SeedPractitioner, patient: string, day: number, i: number) {
    for (let d = day; d < day + 7; d++) {
      const slots = generateSlots({ timeZone: p.timeZone, slotMinutes: p.slotMinutes, ...hoursOf(p, now), from: addDays(dayKey(now, p.timeZone), d), days: 1 });
      const free = slots.filter((s) => !taken.some((a) => (a.practitioner === p.slug || a.patient === patient) && a.start < s.end && a.end > s.start));
      if (free.length) return pickFrom(free, i * 5);
    }
    throw new Error(`Seed referral ${i}: no free time with ${p.slug}`);
  }

  const kinds = SCENARIOS.flatMap((s) => Array.from({ length: s.count }, (_, n) => ({ ...s, n })));
  return kinds.map(({ path, age, visit: outcome, jordan, n }, i) => {
    const { from, to } = route(i);
    // 3, 4 and 5 share no factor, so clinics, lateness and urgency mix in every combination.
    const urgency: ReferralUrgency = i % 5 === 3 ? "urgent" : "routine";
    const child = to.specialty === "Pediatrics";
    const patient = jordan && n < 4 && from === STAFF_CLINIC_SLUG ? PATIENT_SLUG : `referred-${child ? ADULTS + (i % (60 - ADULTS)) : i % ADULTS}`;

    const steps: ReferralStatus[] = ["draft", ...path(n)];
    // Some were sent back with a question first.
    if (steps.includes("accepted") && i % 7 < 2) steps.splice(steps.indexOf("accepted"), 0, "needs_info", "received");
    const status = steps[steps.length - 1];
    const limit = status === "completed" || status === "cancelled" ? 0 : DEMO_DEADLINE_DAYS[status][urgency];
    let lastAge = age ? age(n) : n % 3 === 2 ? limit + 1 + (n % 10) : n % limit;

    // The visit. When it took place (or fell through) decides when it was booked.
    let slot: { start: Date; end: Date } | undefined;
    let bookedAge = lastAge;
    let offAt: Date | undefined;
    if (outcome === "done") {
      // Two days or more before it was closed, or long enough ago for closing it to be overdue.
      slot = freeSlot(to, patient, -(status === "completed" ? lastAge : limit + n) - 8, i);
      bookedAge = daysAgo(slot.start) + 4;
    } else if (outcome) {
      slot = freeSlot(to, patient, 3 + (n % 7), i);
      if (outcome === "off") {
        offAt = at(lastAge, i);
        bookedAge = lastAge + 2;
      }
    }
    if (status === "booked") lastAge = bookedAge;

    // Dates, from the last step back to the first, each on an earlier day.
    const ages = [lastAge];
    for (let k = steps.length - 2; k >= 0; k--) ages.unshift(steps[k] === "booked" ? bookedAge : ages[0] + 1 + ((i + k) % 3));
    const times = ages.map((a) => at(a, i));

    let visit: SeedAppointment | null = null;
    if (slot) {
      const linkedAt = times[steps.indexOf("booked")];
      const byApproval = to.bookingMode === "approval";
      const declined = outcome === "off" && byApproval; // a request the practitioner turned down
      visit = {
        practitioner: to.slug,
        patient,
        ...slot,
        status: outcome === "upcoming" ? "confirmed" : outcome === "done" ? "completed" : declined ? "declined" : "cancelled",
        reason: `${to.specialty} referral`,
        bookedBy: declined ? "patient" : "staff",
        ...(declined && { declineNote: "Please pick a longer visit for this." }),
        ...(outcome === "off" && !declined && { cancelledBy: n % 2 ? "patient" : "staff", cancelReason: "That time doesn't work anymore." }),
        history: [
          { label: declined ? "Booked" : "Booked by front desk", at: linkedAt },
          ...(byApproval && !declined ? [{ label: "Confirmed", at: linkedAt }] : []),
          ...(offAt ? [{ label: declined ? "Declined" : "Cancelled", at: offAt }] : []),
        ],
      };
      taken.push(visit);
    }

    const events = steps.map((to, k): SeedReferral["events"][number] => {
      const actorRole = (i + k) % 3 ? "staff" : "practitioner";
      if (k === 0) return { type: "created", fromStatus: null, toStatus: to, side: "sender", actorRole, note: null, at: times[k] };
      // Asking the rules who makes this move also means a history they don't allow can't be built.
      const linked = visit && { status: visit.status, endsAt: visit.end };
      const move = (["sender", "receiver"] as const)
        .flatMap((side) => allowedMoves(side, { status: steps[k - 1], appointment: linked }, times[k]))
        .find((m) => m.to === to);
      if (!move) throw new Error(`Seed referral ${i}: ${steps[k - 1]} can't become ${to}`);
      const note = move.noteRequired ? pickFrom(NOTES[to]!, i) : null;
      return { type: "status_changed", fromStatus: steps[k - 1], toStatus: to, side: move.side, actorRole, note, at: times[k] };
    });
    // Only the demo patient has an account to say this from. On the lost one, over a week ago.
    if (patient === PATIENT_SLUG && status === "sent") {
      events.push({ type: "not_heard_back", fromStatus: null, toStatus: null, side: "patient", actorRole: "patient", note: null, at: at(9, i) });
    }

    const last = times[times.length - 1];
    // The same due time the app would have set. A visit that fell through restarts it (restartBookedDeadline).
    const state = offAt ? statusFields(status, urgency, offAt) : statusFields(status, urgency, last, visit?.end);
    return {
      slug: String(i),
      patient,
      from,
      to: to.clinic,
      specialty: to.specialty,
      urgency,
      reason: pickFrom(REASONS[to.specialty], i),
      // Reminders count as sent for every seeded due time, including ones still to come. In
      // production the demo clinics have no accounts to email, but unclaimed rows would still
      // take up the daily cron's batch and log a line each, and real mail must never go to
      // @caretrack.test. Acting on a referral sets a new due time, which gets its own reminder.
      state: { ...state, reminderSentAt: state.dueAt && now },
      sentAt: times[steps.indexOf("sent")] ?? null,
      createdAt: times[0],
      updatedAt: offAt ?? events[events.length - 1].at,
      visit,
      events,
    };
  });
}
