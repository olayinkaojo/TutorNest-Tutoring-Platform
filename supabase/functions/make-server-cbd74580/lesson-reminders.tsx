/**
 * "Your lesson starts in about an hour" — email + in-app reminders.
 *
 * Booking emails promised a reminder an hour before every lesson, but
 * nothing ever sent one for real bookings: the old reminder loop in
 * notifications-routes.tsx reads a legacy KV `booking:` prefix that real
 * (Postgres) bookings never use, and nothing scheduled it anyway.
 *
 * POST /sessions/send-reminders is called on a schedule
 * (.github/workflows/lesson-reminders.yml, every 10 minutes) with the
 * shared CRON_SECRET. Each run reminds every confirmed lesson starting
 * between 5 and 75 minutes from now that hasn't been reminded yet, so a
 * late or skipped run still catches it, and a lesson is never reminded twice.
 */
import { Hono } from 'npm:hono@4';
import * as kv from './kv_store.tsx';
import * as db from './db.tsx';
import { sendEmail, emailTemplates } from './email-service.tsx';
import { addDays, formatTime12, lessonJoinUrl } from './plan-schedule.tsx';

const app = new Hono();

const EARLIEST_MIN = 5;   // closer than this, a reminder is just noise
const LATEST_MIN = 75;    // first run inside this window sends it

function todayWAT(): string {
  return new Date(Date.now() + 60 * 60_000).toISOString().slice(0, 10);
}

async function resolvePerson(id: string, child = false): Promise<{ name: string | null; email: string | null; prefs: any }> {
  const p: any = (await db.getProfile(id).catch(() => null))
    ?? (await kv.get(`user:${id}`))
    ?? (child ? await kv.get(`child:${id}`) : null);
  const name = p?.fullName || p?.full_name || p?.name
    || (p?.firstName ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null) || null;
  const prefs = await kv.get(`notification-preferences:${id}`).catch(() => null);
  return { name, email: p?.email ?? null, prefs };
}

app.post('/make-server-cbd74580/sessions/send-reminders', async (c) => {
  const expected = Deno.env.get('CRON_SECRET');
  if (!expected || c.req.header('x-cron-secret') !== expected) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  try {
    const now = Date.now();
    const today = todayWAT();
    const bookings = await db.getConfirmedBookingsOnDates([today, addDays(today, 1)]);
    const due = bookings.filter((b) => {
      const mins = (Date.parse(`${b.date}T${b.startTime}:00+01:00`) - now) / 60_000;
      return mins > EARLIEST_MIN && mins <= LATEST_MIN;
    });

    let lessonsReminded = 0, emailsSent = 0, emailsFailed = 0;

    for (const b of due) {
      // Claim it before sending, so two overlapping runs can't both send.
      const claimKey = `lesson_reminder_sent:${b.id}`;
      if (await kv.get(claimKey)) continue;
      await kv.set(claimKey, { at: new Date().toISOString() });
      lessonsReminded++;

      const [tutor, payer, student] = await Promise.all([
        resolvePerson(b.tutorId),
        resolvePerson(b.userId),
        b.studentId && b.studentId !== b.userId ? resolvePerson(b.studentId, true) : Promise.resolve(null),
      ]);
      const studentName = (b.studentId === b.userId ? payer.name : student?.name) || 'your student';
      const tutorName = tutor.name || 'your tutor';
      const dateLabel = new Date(b.date + 'T12:00:00Z').toLocaleDateString('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
      });
      const timeLabel = formatTime12(b.startTime);
      const link = lessonJoinUrl(b.id);
      const subject = b.subject || 'tutoring';

      // tutor; payer (parent, or a student who booked for themselves);
      // the student too when they have their own account and email.
      const recipients: Array<{ id: string; person: typeof tutor; other: string; isTutor: boolean }> = [
        { id: b.tutorId, person: tutor, other: studentName, isTutor: true },
        { id: b.userId, person: payer, other: tutorName, isTutor: false },
      ];
      if (student?.email && student.email !== payer.email) {
        recipients.push({ id: b.studentId, person: student, other: tutorName, isTutor: false });
      }

      for (const r of recipients) {
        if (r.person.prefs?.inApp?.sessionReminder1h !== false) {
          await db.createNotification({
            userId: r.id,
            type: 'session_reminder',
            title: 'Lesson starts in about an hour',
            message: `${subject[0].toUpperCase()}${subject.slice(1)} lesson with ${r.other} at ${timeLabel} today.`,
            actionUrl: `/lesson/${b.id}`,
            priority: 'high',
            metadata: { bookingId: b.id },
          }).catch((e) => console.warn('reminder in-app notification failed:', e?.message));
        }
        if (r.person.email && r.person.prefs?.email?.sessionReminder1h !== false) {
          const tpl = emailTemplates.sessionReminder(
            r.person.name?.split(' ')[0] || 'there',
            r.other,
            dateLabel,
            timeLabel,
            link,
            { subject, isTutor: r.isTutor },
          );
          const res = await sendEmail({ to: r.person.email, ...tpl });
          if (res.success) emailsSent++; else emailsFailed++;
        }
      }
    }

    return c.json({ success: true, checked: bookings.length, due: due.length, lessonsReminded, emailsSent, emailsFailed });
  } catch (error: any) {
    console.error('send-reminders failed:', error);
    return c.json({ error: error.message || 'Reminder run failed' }, 500);
  }
});

export default app;
