/**
 * Plan schedules: which weekly slots a plan repeats, and the concrete
 * sessions that produces.
 *
 * A plan is one or two WEEKLY SLOTS (the first occurrence's date + start
 * time, WAT). Each slot repeats every 7 days for the plan's number of weeks.
 * Twice-weekly plans used to derive the second slot automatically as "3 days
 * after the first, same time" — the family never chose it and the tutor's
 * availability on that day was never checked. The family now picks it.
 *
 * Everything here works on plain YYYY-MM-DD / HH:MM strings in Nigeria time
 * (no DST), so no Date→UTC round trip can shift a session onto another day.
 */

export interface WeeklySlot {
  date: string; // YYYY-MM-DD — first occurrence
  time: string; // HH:MM — start, WAT
}

export interface PlannedSession {
  date: string;
  startTime: string;
  endTime: string;
}

export const SESSION_MINUTES = 60;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function addDays(date: string, days: number): string {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);
}

export function weekdayOf(date: string): number {
  return new Date(date + 'T12:00:00Z').getUTCDay();
}

export function addMinutes(time: string, mins: number): string {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + mins;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Validates the family's chosen second weekly slot against the first.
 * It must fall within the 6 days after the first session (so "week 1"
 * contains both), on a different weekday, at a valid time that ends the
 * same day. Returns an error message, or null if it's fine.
 */
export function validateSecondSlot(first: WeeklySlot, second: Partial<WeeklySlot> | undefined): string | null {
  if (!second?.date || !second?.time) return 'Please choose the day and time for your second weekly lesson.';
  if (!DATE_RE.test(second.date) || !TIME_RE.test(second.time)) return 'The second lesson time is not valid.';
  const gap = daysBetween(first.date, second.date);
  if (gap < 1 || gap > 6) return 'The second weekly lesson must be on a different day in the same week as the first.';
  if (addMinutes(second.time, SESSION_MINUTES) > '24:00') return 'The second lesson must finish before midnight.';
  return null;
}

/**
 * Concrete sessions for a plan, sorted by date then time. `weeks` slots ×
 * N repeats, capped at the plan's paid session count so a rounding mistake
 * can never create more sessions than were paid for.
 */
export function buildPlanSessions(
  plan: { sessions: number; sessionsPerWeek: number },
  slots: WeeklySlot[],
): PlannedSession[] {
  const weeks = Math.ceil(plan.sessions / slots.length);
  const out: PlannedSession[] = [];
  for (const slot of slots) {
    for (let w = 0; w < weeks; w++) {
      out.push({ date: addDays(slot.date, w * 7), startTime: slot.time, endTime: addMinutes(slot.time, SESSION_MINUTES) });
    }
  }
  out.sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  return out.slice(0, plan.sessions);
}

/**
 * Weekly slots for a payment. Twice-weekly payments created before families
 * could choose their second slot have nothing stored — they keep the old
 * "+3 days, same time" rule so a payment started before this deploy and
 * confirmed after it still gets exactly what its checkout showed.
 */
export function slotsForPayment(
  plan: { sessionsPerWeek: number },
  startDate: string,
  startTime: string,
  stored: { slots?: WeeklySlot[] } | null | undefined,
): WeeklySlot[] {
  if (stored?.slots?.length) return stored.slots;
  const first = { date: startDate, time: startTime };
  if (plan.sessionsPerWeek === 1) return [first];
  return [first, { date: addDays(startDate, 3), time: startTime }];
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function formatTime12(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** "Tuesdays at 4:00 PM and Thursdays at 6:00 PM" — or, for one session, just the time. */
export function describeWeeklySlots(slots: WeeklySlot[], totalSessions: number): string {
  if (totalSessions === 1) return formatTime12(slots[0].time);
  const parts = slots
    .slice()
    .sort((a, b) => ((weekdayOf(a.date) + 6) % 7) - ((weekdayOf(b.date) + 6) % 7))
    .map((s) => `${DAY_NAMES[weekdayOf(s.date)]}s at ${formatTime12(s.time)}`);
  return parts.join(' and ');
}

/** Where every email / calendar invite sends people to join a lesson. */
export const APP_URL = 'https://app.knowledgefonsacademy.com';
export function lessonJoinUrl(bookingId: string): string {
  return `${APP_URL}/lesson/${bookingId}`;
}
