/**
 * Daily.co video rooms + cloud recording — replaces the Google Meet/Jitsi
 * link. One room per plan (all weekly sessions reuse it, same as before);
 * each session a participant joins produces its own separate recording.
 *
 * Recording is triggered by the TUTOR's join token (start_cloud_recording),
 * not by anyone clicking a button — matching how MyTutor/Tutorful record by
 * default rather than opt-in per session (see the safeguarding research this
 * was built from). Parents/students get a plain, non-recording-triggering
 * token to the same room.
 */
import { Hono } from 'npm:hono@4';
import * as kv from './kv_store.tsx';
import * as db from './db.tsx';
import { logAuditEvent } from './activity-log.tsx';
import { createGoogleMeetSpace, isGoogleMeetConfigured, jitsiFallbackLink } from './google-meet.tsx';

const app = new Hono();

const DAILY_API_BASE = 'https://api.daily.co/v1';

// Cloud recording requires Daily's paid "Scale" plan. The account is
// currently on a lower tier, so every request that included
// enable_recording/start_cloud_recording was being rejected outright
// (400 invalid-request-error) — and because createDailyRoom treated that
// as room-creation failing, every single session silently fell back to an
// unrecorded Jitsi link instead of real Daily.co video. Flip this back to
// `true` once the Daily plan is upgraded — that's the entire restore step,
// nothing else in this file needs to change.
//
// Nov 2026: a card is now on file with Daily (their API requires one even on
// the free plan). Cloud recording is the only Daily feature on this account
// that costs money beyond the free participant-minutes, so this MUST stay
// false until the owner explicitly decides to pay for recording. It is the
// only switch — nothing else in the codebase asks Daily to record.
const CLOUD_RECORDING_ENABLED = false;

// Admin-controlled switch (KV), set from Admin → Recordings → Video provider.
// 'meet' sends every join to the Google Meet backup instead of Daily — for
// an outage like Nov 18 2026, when Daily issued join tokens fine but blocked
// the call itself ("Missing payment method"), which the API can't detect.
const VIDEO_OVERRIDE_KEY = 'video:provider_override';
type VideoProvider = 'daily' | 'meet';

async function getVideoOverride(): Promise<VideoProvider> {
  const v = await kv.get(VIDEO_OVERRIDE_KEY).catch(() => null) as any;
  return v?.provider === 'meet' ? 'meet' : 'daily';
}

/**
 * The backup room for a booking — one per plan (keyed by paymentId, same
 * "one room for every session of the plan" rule as Daily), created on first
 * use and reused after. Meet when configured, otherwise Jitsi.
 */
async function getOrCreateBackupLink(booking: any): Promise<{ url: string; provider: 'google_meet' | 'jitsi' }> {
  const planKey = booking.paymentId || booking.id;
  const kvKey = `video_backup_room:${planKey}`;
  const existing = await kv.get(kvKey).catch(() => null) as any;
  if (existing?.url) return { url: existing.url, provider: existing.provider };

  let url: string | null = null;
  let provider: 'google_meet' | 'jitsi' = 'google_meet';
  if (isGoogleMeetConfigured()) url = await createGoogleMeetSpace();
  if (!url) {
    provider = 'jitsi';
    url = jitsiFallbackLink(planKey);
  }
  await kv.set(kvKey, { url, provider, createdAt: new Date().toISOString() });
  await logAuditEvent({
    userId: booking.tutorId,
    action: 'session_room_backup_used',
    category: 'bookings',
    description: `Backup video room (${provider === 'google_meet' ? 'Google Meet' : 'Jitsi'}) created for plan ${planKey}.`,
    severity: 'warning',
    metadata: { bookingId: booking.id, paymentId: booking.paymentId, provider },
  }).catch(() => {});
  return { url, provider };
}

// How long a finished recording stays available before an admin has to act.
// Not indefinite by design — NDPA/GDPR both treat indefinite retention of a
// minor's data as a red flag. Enforced lazily (no cron here) whenever the
// admin recordings list is fetched, same pattern as releaseMaturedEarnings
// in payment-routes.tsx.
const RECORDING_RETENTION_DAYS = 365;

function dailyHeaders(): Record<string, string> {
  const key = Deno.env.get('DAILY_API_KEY') ?? '';
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

/**
 * Creates one Daily room for an entire plan (mirrors the old "one Jitsi link
 * shared across all sessions" behaviour). Private — every participant needs
 * a meeting token to join, not just anyone who guesses the URL. Returns the
 * room's join URL, stored on bookings exactly like the old meetLink was.
 */
export async function createDailyRoom(paymentId: string, expiresAt: Date): Promise<string | null> {
  const apiKey = Deno.env.get('DAILY_API_KEY');
  if (!apiKey) {
    console.warn('DAILY_API_KEY not set — cannot create Daily room');
    return null;
  }

  // paymentId (a crypto.randomUUID()) is already globally unique on its own —
  // no need to also append a timestamp for uniqueness.
  const name = `kfa-${paymentId}`.toLowerCase();

  const res = await fetch(`${DAILY_API_BASE}/rooms`, {
    method: 'POST',
    headers: dailyHeaders(),
    body: JSON.stringify({
      name,
      privacy: 'private',
      properties: {
        ...(CLOUD_RECORDING_ENABLED ? { enable_recording: 'cloud' } : {}),
        exp: Math.floor(expiresAt.getTime() / 1000),
        eject_at_room_exp: true,
      },
    }),
  });

  if (!res.ok) {
    console.error('Daily room creation failed:', await res.text());
    return null;
  }
  const data = await res.json() as any;
  if (!data.url) return null;

  // Explicit mapping, not something the webhook has to parse back out of the
  // room name string later — see the webhook handler below.
  await kv.set(`daily_room:${name}`, { paymentId, createdAt: new Date().toISOString() });

  return data.url;
}

function extractRoomName(meetLink: string): string | null {
  // https://<domain>.daily.co/<room-name>[?...]
  const match = meetLink.match(/daily\.co\/([^/?]+)/);
  return match ? match[1] : null;
}

/**
 * A short-lived, per-join credential — not a long-lived password. The tutor's
 * token is the one that actually starts recording; everyone else just joins.
 */
async function createMeetingToken(
  roomName: string,
  opts: { userName: string; isOwner: boolean; startRecording: boolean },
): Promise<string | null> {
  const shouldRecord = opts.startRecording && CLOUD_RECORDING_ENABLED;
  const res = await fetch(`${DAILY_API_BASE}/meeting-tokens`, {
    method: 'POST',
    headers: dailyHeaders(),
    body: JSON.stringify({
      properties: {
        room_name: roomName,
        user_name: opts.userName,
        is_owner: opts.isOwner,
        ...(shouldRecord ? { enable_recording: 'cloud', start_cloud_recording: true } : {}),
        exp: Math.floor(Date.now() / 1000) + 2 * 60 * 60, // 2 hours — one session's worth
      },
    }),
  });
  if (!res.ok) {
    console.error('Daily meeting token creation failed:', await res.text());
    return null;
  }
  const data = await res.json() as any;
  return data.token ?? null;
}

export default function dailyVideoRoutes(mainApp: Hono, getUserId: (token: string | null) => Promise<string | null>) {
  // ── Lesson page: which lesson a join link should open right now ──────────
  // Emails and calendar invites carry one link per plan (/lesson/<bookingId>,
  // any booking in the plan). This resolves it to the lesson that's live or
  // next, and says whether its classroom is open yet: from 30 minutes before
  // the start until the scheduled end.
  app.get('/make-server-cbd74580/sessions/:bookingId/lesson', async (c) => {
    try {
      const accessToken = c.req.header('Authorization')?.split(' ')[1];
      const userId = await getUserId(accessToken ?? null);
      if (!userId) return c.json({ error: 'Unauthorized' }, 401);

      const booking = await db.getBooking(c.req.param('bookingId'));
      if (!booking) return c.json({ error: 'We couldn’t find this lesson. It may have been cancelled.' }, 404);

      const role = booking.tutorId === userId ? 'tutor'
        : booking.studentId === userId ? 'student'
        : booking.userId === userId ? 'parent'
        : null;
      if (!role) return c.json({ error: 'This lesson link belongs to a different account. Sign out and sign in with the account the lesson was booked on.' }, 403);

      const siblings = (booking.paymentId ? await db.getBookingsByPaymentId(booking.paymentId) : [booking])
        .filter((b) => b.status !== 'cancelled');
      const at = (date: string, time: string) => Date.parse(`${date}T${time}:00+01:00`);
      const now = Date.now();
      const OPEN_EARLY_MS = 30 * 60_000;

      const current = siblings.find((b) => at(b.date, b.endTime) > now) ?? null;
      const resolveName = async (id: string, child = false): Promise<string | null> => {
        const p: any = (await db.getProfile(id).catch(() => null))
          ?? (await kv.get(`user:${id}`))
          ?? (child ? await kv.get(`child:${id}`) : null);
        return p?.fullName || p?.full_name || p?.name
          || (p?.firstName ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null) || null;
      };
      const [tutorName, studentName] = await Promise.all([
        resolveName(booking.tutorId),
        resolveName(booking.studentId, true),
      ]);

      const describe = (b: typeof booking) => ({
        bookingId: b.id,
        date: b.date,
        startTime: b.startTime,
        endTime: b.endTime,
        sessionNumber: b.sessionNumber,
      });

      let status: 'open' | 'upcoming' | 'finished' = 'finished';
      let opensAt: string | null = null;
      if (current) {
        const opens = at(current.date, current.startTime) - OPEN_EARLY_MS;
        status = now >= opens ? 'open' : 'upcoming';
        opensAt = new Date(opens).toISOString();
      }
      const upcoming = siblings.filter((b) => at(b.date, b.endTime) > now).slice(current ? 1 : 0, (current ? 1 : 0) + 3);

      return c.json({
        role,
        status,
        opensAt,
        serverNow: new Date(now).toISOString(),
        subject: booking.subject,
        tutorName,
        studentName,
        totalSessions: booking.totalSessions || siblings.length,
        lesson: current ? describe(current) : null,
        nextLessons: upcoming.map(describe),
      });
    } catch (error: any) {
      console.error('Error resolving lesson:', error);
      return c.json({ error: 'Couldn’t load this lesson. Please try again.' }, 500);
    }
  });

  // ── Join a session: returns a fresh, short-lived room URL for this user ───
  app.post('/make-server-cbd74580/sessions/:bookingId/join-token', async (c) => {
    try {
      const accessToken = c.req.header('Authorization')?.split(' ')[1];
      const userId = await getUserId(accessToken ?? null);
      if (!userId) return c.json({ error: 'Unauthorized' }, 401);

      const bookingId = c.req.param('bookingId');
      const booking = await db.getBooking(bookingId);
      if (!booking) return c.json({ error: 'Booking not found' }, 404);

      const isTutor = booking.tutorId === userId;
      const isStudent = booking.studentId === userId;
      const isParent = booking.userId === userId;
      if (!isTutor && !isStudent && !isParent) {
        return c.json({ error: 'You are not part of this session' }, 403);
      }

      // Backup path: admin switched to Meet, or this booking never got a
      // Daily room (created while Daily was unreachable). These open in a
      // new tab — external: true — rather than the in-app iframe: Meet
      // refuses to be embedded, and embedded meet.jit.si calls are cut off
      // after 5 minutes.
      const isDailyLink = !!booking.meetLink && /daily\.co\//.test(booking.meetLink);
      const override = await getVideoOverride();
      if (override === 'meet' || !isDailyLink) {
        const backup = isDailyLink || !booking.meetLink
          ? await getOrCreateBackupLink(booking)
          : { url: booking.meetLink as string, provider: (/meet\.google\.com/.test(booking.meetLink) ? 'google_meet' : 'jitsi') as 'google_meet' | 'jitsi' };
        return c.json({ roomUrl: backup.url, recorded: false, external: true, provider: backup.provider });
      }

      const roomName = extractRoomName(booking.meetLink);
      if (!roomName) return c.json({ error: 'Invalid room link on this booking' }, 500);

      const profile = (await kv.get(`user:${userId}`) as any) ?? (await db.getProfile(userId));
      const userName =
        profile?.fullName || profile?.full_name || profile?.name ||
        (profile?.firstName ? `${profile.firstName} ${profile.lastName ?? ''}`.trim() : null) ||
        'Participant';

      const token = await createMeetingToken(roomName, {
        userName,
        isOwner: isTutor,
        // Recording is tied to the tutor's join, not a button anyone has to
        // remember to press — see the module comment above.
        startRecording: isTutor,
      });
      if (!token) {
        // Daily refused the token (outage, account problem) — don't strand a
        // live lesson; fall through to the backup room instead.
        console.warn(`join-token: Daily token failed for booking ${bookingId}, using backup room`);
        const backup = await getOrCreateBackupLink(booking);
        return c.json({ roomUrl: backup.url, recorded: false, external: true, provider: backup.provider });
      }

      // Tell the truth here — SessionCallModal shows a different message to
      // users depending on this flag, and it was previously hardcoded `true`
      // even while recording was silently disabled account-wide.
      return c.json({ roomUrl: `${booking.meetLink}?t=${token}`, recorded: CLOUD_RECORDING_ENABLED, external: false, provider: 'daily' });
    } catch (error: any) {
      console.error('Error creating session join token:', error);
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  // ── Admin: video provider status + switch ─────────────────────────────────
  // Under /admin/*, so the global admin middleware in index.ts guards these.
  app.get('/make-server-cbd74580/admin/video-provider', async (c) => {
    try {
      const provider = await getVideoOverride();
      // Read Daily's own domain config so the admin can see, from inside our
      // app, that nothing on the Daily account is set to record by default.
      let dailyDomainRecording: string | null = null;
      let dailyReachable = false;
      try {
        const res = await fetch(`${DAILY_API_BASE}/`, { headers: dailyHeaders() });
        if (res.ok) {
          const data = await res.json() as any;
          dailyReachable = true;
          dailyDomainRecording = data?.config?.enable_recording ?? null;
        }
      } catch { /* reported as unreachable */ }
      return c.json({
        provider,
        googleMeetConfigured: isGoogleMeetConfigured(),
        cloudRecordingEnabledInApp: CLOUD_RECORDING_ENABLED,
        dailyReachable,
        dailyDomainRecording,
      });
    } catch (error: any) {
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  app.post('/make-server-cbd74580/admin/video-provider', async (c) => {
    try {
      const adminId = await getUserId(c.req.header('Authorization')?.split(' ')[1] ?? null);
      const { provider } = await c.req.json() as { provider?: string };
      if (provider !== 'daily' && provider !== 'meet') {
        return c.json({ error: "provider must be 'daily' or 'meet'" }, 400);
      }
      await kv.set(VIDEO_OVERRIDE_KEY, { provider, updatedAt: new Date().toISOString(), updatedBy: adminId });
      await logAuditEvent({
        userId: adminId ?? 'unknown',
        action: 'video_provider_switched',
        category: 'bookings',
        description: `Video provider switched to ${provider === 'meet' ? 'Google Meet backup' : 'Daily.co'}.`,
        severity: provider === 'meet' ? 'warning' : 'info',
        metadata: { provider, googleMeetConfigured: isGoogleMeetConfigured() },
      }).catch(() => {});
      return c.json({ success: true, provider, googleMeetConfigured: isGoogleMeetConfigured() });
    } catch (error: any) {
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  // Creates one throwaway Meet space to prove the Workspace setup works,
  // without touching any booking.
  app.post('/make-server-cbd74580/admin/video-provider/test-meet', async (c) => {
    if (!isGoogleMeetConfigured()) {
      return c.json({ success: false, error: 'Google Meet is not configured yet (secrets missing).' }, 400);
    }
    const url = await createGoogleMeetSpace();
    return url
      ? c.json({ success: true, meetingUri: url })
      : c.json({ success: false, error: 'Google rejected the request — check the service account, delegation scope, and that the Meet API is enabled. Details are in the edge function logs.' }, 502);
  });

  // ── Webhook: Daily tells us when a recording has finished processing ──────
  app.post('/make-server-cbd74580/daily/webhook', async (c) => {
    try {
      const rawBody = await c.req.text();
      const timestamp = c.req.header('X-Webhook-Timestamp');
      const signature = c.req.header('X-Webhook-Signature');
      const hmacSecret = (await kv.get('daily_webhook_hmac')) as string | null;

      if (hmacSecret && timestamp && signature) {
        const keyBytes = Uint8Array.from(atob(hmacSecret), (ch) => ch.charCodeAt(0));
        const key = await crypto.subtle.importKey(
          'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
        );
        const signed = await crypto.subtle.sign(
          'HMAC', key, new TextEncoder().encode(`${timestamp}.${rawBody}`),
        );
        const computed = btoa(String.fromCharCode(...new Uint8Array(signed)));
        if (computed !== signature) {
          console.warn('Daily webhook: signature mismatch, rejecting');
          return c.json({ error: 'Invalid signature' }, 401);
        }
      } else {
        // No secret on file yet (webhook not fully set up) — accept but log,
        // rather than silently losing recordings while that's sorted out.
        console.warn('Daily webhook: no HMAC secret on file, accepting unverified');
      }

      const event = JSON.parse(rawBody) as any;
      if (event.type !== 'recording.ready-to-download') {
        return c.json({ received: true });
      }

      // Daily's own GET /recordings/:id response doesn't reliably include
      // room_name (confirmed against their docs) — but the webhook payload
      // for this exact event always does, so use that directly rather than
      // a follow-up fetch that would silently come back incomplete.
      const recordingId: string | undefined = event.payload?.recording_id;
      const roomName: string | undefined = event.payload?.room_name;
      const startTs: number | undefined = event.payload?.start_ts;
      const duration: number | undefined = event.payload?.duration;

      if (!recordingId || !roomName || !startTs) {
        console.warn('Daily webhook: recording.ready-to-download missing expected fields', rawBody.slice(0, 300));
        return c.json({ received: true });
      }

      // Which booking is this? One room is reused for a whole plan (many
      // weekly bookings), so look up the payment this room belongs to via
      // the explicit mapping saved at room-creation time, then pick whichever
      // of that payment's bookings is scheduled closest to when this
      // recording actually started.
      let matchedBookingId: string | null = null;
      let matchedTutorId: string | null = null;
      let matchedStudentId: string | null = null;
      try {
        const roomMapping = (await kv.get(`daily_room:${roomName}`)) as { paymentId: string } | null;
        if (roomMapping?.paymentId) {
          const payment = await db.getPaymentById(roomMapping.paymentId).catch(() => null);
          if (payment?.bookingIds?.length) {
            let best: any = null;
            let bestDiff = Infinity;
            for (const bId of payment.bookingIds) {
              const b = await db.getBooking(bId).catch(() => null);
              if (!b) continue;
              const bDate = new Date(`${b.date}T${b.startTime}:00+01:00`).getTime() / 1000;
              const diff = Math.abs(bDate - startTs);
              if (diff < bestDiff) { bestDiff = diff; best = { ...b, id: bId }; }
            }
            if (best) {
              matchedBookingId = best.id;
              matchedTutorId = best.tutorId;
              matchedStudentId = best.studentId;
            }
          }
        }
      } catch (matchErr: any) {
        console.warn('Daily webhook: booking match failed (non-fatal):', matchErr.message);
      }

      await kv.set(`recording:${recordingId}`, {
        id: recordingId,
        roomName,
        bookingId: matchedBookingId,
        tutorId: matchedTutorId,
        studentId: matchedStudentId,
        startTs,
        duration: duration ?? null,
        status: 'available',
        createdAt: new Date().toISOString(),
      });

      return c.json({ received: true });
    } catch (error: any) {
      console.error('Error handling Daily webhook:', error);
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  // ── One-time setup: register the webhook with Daily (idempotent) ─────────
  async function ensureWebhookRegistered(): Promise<void> {
    const already = await kv.get('daily_webhook_registered');
    if (already) return;

    const apiKey = Deno.env.get('DAILY_API_KEY');
    if (!apiKey) return;

    const base = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '');
    const webhookUrl = `${base}/functions/v1/make-server-cbd74580/daily/webhook`;

    try {
      const res = await fetch(`${DAILY_API_BASE}/webhooks`, {
        method: 'POST',
        headers: dailyHeaders(),
        body: JSON.stringify({ url: webhookUrl, eventTypes: ['recording.ready-to-download'] }),
      });
      if (!res.ok) {
        console.error('Daily webhook registration failed:', await res.text());
        return;
      }
      const data = await res.json() as any;
      if (data.hmac) await kv.set('daily_webhook_hmac', data.hmac);
      await kv.set('daily_webhook_registered', true);
    } catch (err: any) {
      console.warn('Daily webhook registration error (non-fatal):', err.message);
    }
  }

  // ── Admin: retained recordings ────────────────────────────────────────────
  async function requireAdmin(userId: string): Promise<any | null> {
    const profile = ((await kv.get(`user:${userId}`)) as any) ?? (await db.getProfile(userId));
    if (!profile || profile.role !== 'admin') return null;
    return profile;
  }

  app.get('/make-server-cbd74580/admin/recordings', async (c) => {
    try {
      const accessToken = c.req.header('Authorization')?.split(' ')[1];
      const userId = await getUserId(accessToken ?? null);
      if (!userId) return c.json({ error: 'Unauthorized' }, 401);
      const admin = await requireAdmin(userId);
      if (!admin) return c.json({ error: 'Admin access required' }, 403);

      await ensureWebhookRegistered();

      const all = (await kv.getByPrefix('recording:')) as any[];
      const now = Date.now();
      const retentionMs = RECORDING_RETENTION_DAYS * 24 * 60 * 60 * 1000;

      const nameCache = new Map<string, string>();
      const resolveName = async (id: string | null): Promise<string> => {
        if (!id) return 'Unknown';
        if (nameCache.has(id)) return nameCache.get(id)!;
        const p = ((await kv.get(`user:${id}`)) as any) ?? (await db.getProfile(id).catch(() => null));
        const name = p?.fullName || p?.full_name || p?.name ||
          (p?.firstName ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null) || 'Unknown';
        nameCache.set(id, name);
        return name;
      };

      const rows = await Promise.all(all.map(async (rec: any) => {
        const ageMs = now - new Date(rec.createdAt).getTime();
        if (rec.status === 'available' && ageMs > retentionMs) {
          // Past the retention window — delete for real, not just hide.
          try {
            await fetch(`${DAILY_API_BASE}/recordings/${rec.id}`, { method: 'DELETE', headers: dailyHeaders() });
          } catch (delErr: any) {
            console.warn(`Failed to delete expired recording ${rec.id} from Daily (non-fatal):`, delErr.message);
          }
          rec.status = 'expired';
          rec.deletedAt = new Date().toISOString();
          rec.deletedReason = `Retention period (${RECORDING_RETENTION_DAYS} days) elapsed`;
          await kv.set(`recording:${rec.id}`, rec);
        }
        return {
          id: rec.id,
          bookingId: rec.bookingId,
          tutorName: await resolveName(rec.tutorId),
          studentName: await resolveName(rec.studentId),
          startTs: rec.startTs,
          duration: rec.duration,
          status: rec.status,
          createdAt: rec.createdAt,
          deletedAt: rec.deletedAt ?? null,
        };
      }));

      rows.sort((a, b) => (b.startTs ?? 0) - (a.startTs ?? 0));
      return c.json({ recordings: rows, retentionDays: RECORDING_RETENTION_DAYS });
    } catch (error: any) {
      console.error('Error listing recordings:', error);
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  // Fresh, time-limited playback/download link — fetched on demand, never
  // stored, since Daily's own access links expire. Every fetch is logged
  // against the tutor/student on the recording (same pattern as the chat
  // safeguarding viewer): proof of when the platform looked, not just that
  // it could.
  app.get('/make-server-cbd74580/admin/recordings/:id/access-link', async (c) => {
    try {
      const accessToken = c.req.header('Authorization')?.split(' ')[1];
      const userId = await getUserId(accessToken ?? null);
      if (!userId) return c.json({ error: 'Unauthorized' }, 401);
      const admin = await requireAdmin(userId);
      if (!admin) return c.json({ error: 'Admin access required' }, 403);

      const recordingId = c.req.param('id');
      const rec = (await kv.get(`recording:${recordingId}`)) as any;
      if (!rec || rec.status !== 'available') {
        return c.json({ error: 'Recording not found or no longer available' }, 404);
      }

      const linkRes = await fetch(`${DAILY_API_BASE}/recordings/${recordingId}/access-link`, { headers: dailyHeaders() });
      if (!linkRes.ok) {
        return c.json({ error: 'Failed to get access link from Daily' }, 502);
      }
      const linkData = await linkRes.json() as any;

      const subjects = [rec.tutorId, rec.studentId].filter(Boolean);
      await Promise.all(subjects.map((subjectId: string) =>
        logAuditEvent({
          userId: subjectId,
          adminId: userId,
          action: 'admin_viewed_session_recording',
          category: 'moderation',
          description: `Admin accessed the session recording for a booking this user is part of — safeguarding/investigation access.`,
          severity: 'warning',
          metadata: { recordingId, bookingId: rec.bookingId },
        })
      ));

      return c.json({ accessLink: linkData.download_link ?? linkData.link ?? null });
    } catch (error: any) {
      console.error('Error getting recording access link:', error);
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  // Deliberate admin deletion — the other way a recording's life can end
  // besides the retention sweep.
  app.delete('/make-server-cbd74580/admin/recordings/:id', async (c) => {
    try {
      const accessToken = c.req.header('Authorization')?.split(' ')[1];
      const userId = await getUserId(accessToken ?? null);
      if (!userId) return c.json({ error: 'Unauthorized' }, 401);
      const admin = await requireAdmin(userId);
      if (!admin) return c.json({ error: 'Admin access required' }, 403);

      const recordingId = c.req.param('id');
      const rec = (await kv.get(`recording:${recordingId}`)) as any;
      if (!rec) return c.json({ error: 'Recording not found' }, 404);

      await fetch(`${DAILY_API_BASE}/recordings/${recordingId}`, { method: 'DELETE', headers: dailyHeaders() }).catch(() => {});

      rec.status = 'deleted';
      rec.deletedAt = new Date().toISOString();
      rec.deletedBy = userId;
      rec.deletedReason = 'Deleted by admin';
      await kv.set(`recording:${recordingId}`, rec);

      await logAuditEvent({
        userId: rec.tutorId ?? userId,
        adminId: userId,
        action: 'admin_deleted_session_recording',
        category: 'moderation',
        description: `Admin permanently deleted a session recording.`,
        severity: 'warning',
        metadata: { recordingId, bookingId: rec.bookingId },
      });

      db.createAdminAuditLog({
        actorId: userId,
        action: 'recording_deleted',
        targetType: 'recording',
        targetId: recordingId,
        details: { bookingId: rec.bookingId },
      }).catch(() => {});

      return c.json({ success: true });
    } catch (error: any) {
      console.error('Error deleting recording:', error);
      return c.json({ error: error.message || 'Internal server error' }, 500);
    }
  });

  mainApp.route('/', app);
}
