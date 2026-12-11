/**
 * Calendar invites without OAuth.
 *
 * The old approach asked every tutor to grant the platform full read/write
 * access to their entire Google Calendar (auth/calendar + auth/calendar.events)
 * just so ONE event with a Meet link could be created — a "sensitive scope"
 * that puts the app through Google's app-verification review. In practice
 * nothing here ever needed to read, edit, or delete anything on a tutor's
 * calendar; it only ever created a single recurring event.
 *
 * A standard .ics file does the same job with no OAuth at all: the
 * recipient's own calendar app (Google, Outlook, Apple — any of them, not
 * just Google) imports it locally when they click the link. No consent
 * screen, no scopes, no review process, and it works for tutors who aren't
 * on Google in the first place.
 */
import { Hono } from 'npm:hono@4';
import * as kv from './kv_store.tsx';

const app = new Hono();

/** Escapes TEXT-type values per RFC 5545 (commas, semicolons, newlines, backslashes). */
function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/** YYYYMMDDTHHMMSS for a local (already WAT) date/time — used with a TZID param. */
function toIcsLocal(dateStr: string, timeStr: string): string {
  return `${dateStr.replace(/-/g, '')}T${timeStr.replace(':', '')}00`;
}

/** YYYYMMDDTHHMMSSZ in UTC — used for DTSTAMP/UID timestamps. */
function toIcsUtcNow(): string {
  return new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

export interface IcsWeeklySeries {
  startDate: string; // YYYY-MM-DD, first session of this weekly slot
  startTime: string; // HH:MM, WAT
  endTime: string;   // HH:MM, WAT
  count: number;     // sessions in this series
}

export interface IcsSeriesOptions {
  uid: string;
  summary: string;
  description: string;
  location: string; // the app's lesson link — never a raw private room URL
  /** One entry per weekly slot: once-weekly plans have one, twice-weekly two
   *  (each with its own day and time, so they can't share one RRULE). */
  series: IcsWeeklySeries[];
}

/**
 * RFC 5545 RRULE value (no "RRULE:" prefix) for "this slot, every week, N
 * times". The weekday comes from DTSTART, so no BYDAY is needed. Shared with
 * the optional Google Calendar sync so both describe the same series.
 */
export function buildWeeklyRRule(count: number): string {
  return `FREQ=WEEKLY;COUNT=${count}`;
}

/**
 * Builds the invite: one recurring VEVENT per weekly slot (how a calendar
 * app should represent "the same lesson, every week" — not one invite per
 * session), all in a single .ics so one click adds the whole plan.
 */
export function buildIcsContent(opts: IcsSeriesOptions): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Knowledge Fons Academy//Tutoring Sessions//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE',
    'TZID:Africa/Lagos',
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0100',
    'TZNAME:WAT',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];
  opts.series.forEach((s, i) => {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${opts.uid}${i ? `-${i + 1}` : ''}@knowledgefonsacademy.com`,
      `DTSTAMP:${toIcsUtcNow()}`,
      `DTSTART;TZID=Africa/Lagos:${toIcsLocal(s.startDate, s.startTime)}`,
      `DTEND;TZID=Africa/Lagos:${toIcsLocal(s.startDate, s.endTime)}`,
      ...(s.count > 1 ? [`RRULE:${buildWeeklyRRule(s.count)}`] : []),
      `SUMMARY:${escapeIcsText(opts.summary)}`,
      `DESCRIPTION:${escapeIcsText(opts.description)}`,
      `LOCATION:${escapeIcsText(opts.location)}`,
      `URL:${opts.location}`,
      'BEGIN:VALARM',
      'TRIGGER:-PT30M',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText(opts.summary)} starts in 30 minutes`,
      'END:VALARM',
      'END:VEVENT',
    );
  });
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

/**
 * Stores a pre-rendered .ics under a random, unguessable token and returns
 * the public download URL. Deliberately not auth-gated — this link goes
 * straight into an email, and a mail client's plain GET carries no login
 * session. The token itself is the access control (a random UUID, not
 * enumerable), same pattern used by any calendar-invite link.
 */
export async function createCalendarDownloadLink(icsContent: string): Promise<string> {
  const token = crypto.randomUUID();
  await kv.set(`calendar_ics:${token}`, { content: icsContent, createdAt: new Date().toISOString() });
  const base = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '');
  return `${base}/functions/v1/make-server-cbd74580/calendar/${token}.ics`;
}

app.get('/make-server-cbd74580/calendar/:tokenFile', async (c) => {
  const tokenFile = c.req.param('tokenFile');
  const token = tokenFile.replace(/\.ics$/i, '');
  const record = (await kv.get(`calendar_ics:${token}`)) as { content: string } | null;
  if (!record) {
    return c.json({ error: 'Calendar file not found or expired' }, 404);
  }
  return new Response(record.content, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tutoring-sessions.ics"',
    },
  });
});

export default app;
