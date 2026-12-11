import { Hono } from 'npm:hono@4';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import * as kv from './kv_store.tsx';
import * as db from './db.tsx';
import { sendEmail, emailTemplates } from './email-service.tsx';
import { logAuditEvent } from './activity-log.tsx';
import { buildIcsContent, createCalendarDownloadLink, buildWeeklyRRule } from './calendar-ics.tsx';
import { createDailyRoom } from './daily-video-routes.tsx';
import {
  type PlannedSession, type WeeklySlot,
  buildPlanSessions, slotsForPayment, validateSecondSlot, describeWeeklySlots,
  lessonJoinUrl, addDays,
} from './plan-schedule.tsx';
import { createGoogleCalendarEvent } from './google-calendar-routes.tsx';
import { createGoogleMeetSpace, isGoogleMeetConfigured, jitsiFallbackLink } from './google-meet.tsx';
import { createNotification, notifyAdmins } from './notification-broker.tsx';
import { isActionRestricted } from './sanctions-routes.tsx';

const app = new Hono();

const FLUTTERWAVE_SECRET_KEY = Deno.env.get('FLUTTERWAVE_SECRET_KEY') ?? '';
const FLUTTERWAVE_ENCRYPTION_KEY = Deno.env.get('FLUTTERWAVE_ENCRYPTION_KEY') ?? '';
const FLUTTERWAVE_WEBHOOK_SECRET = Deno.env.get('FLUTTERWAVE_WEBHOOK_SECRET') ?? '';
const PLATFORM_FEE_PERCENTAGE = 20;

// Fixed payment plan definitions (prices in NGN). Every plan is the same
// flat ₦15,000 per session (see src/constants/pricing.ts) — plans differ
// only in how many sessions are bought up front. Monthly plans (4 weeks)
// were added Nov 2026 from parent feedback: a full 13-week term is a big
// single outlay, and paying month by month is what families asked for.
// Keep the frontend twin (PLANS in BookSessionWithPayment.tsx) in step.
const PAYMENT_PLANS: Record<string, { price: number; sessions: number; sessionsPerWeek: number; weeks: number; name: string }> = {
  trial:                { price: 15_000,  sessions: 1,  sessionsPerWeek: 1, weeks: 1,  name: 'Trial Session' },
  once_weekly_monthly:  { price: 60_000,  sessions: 4,  sessionsPerWeek: 1, weeks: 4,  name: 'Once a Week (Monthly)' },
  twice_weekly_monthly: { price: 120_000, sessions: 8,  sessionsPerWeek: 2, weeks: 4,  name: 'Twice a Week (Monthly)' },
  once_weekly:          { price: 195_000, sessions: 13, sessionsPerWeek: 1, weeks: 13, name: 'Once a Week (1 Term)' },
  twice_weekly:         { price: 390_000, sessions: 26, sessionsPerWeek: 2, weeks: 13, name: 'Twice a Week (1 Term)' },
};

function addMinutesToTime(time: string, mins: number): string {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + mins;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// Returns the first session ("YYYY-MM-DD at HH:MM") that overlaps a
// booking `tutorId` already has, or null if every session is free. Used to
// stop a parent from paying for a slot the tutor can't actually deliver.
// Each session carries its own time — a twice-weekly plan's two weekly
// lessons can be at different times.
async function findBookingConflict(tutorId: string, sessions: PlannedSession[]): Promise<string | null> {
  for (const { date, startTime, endTime } of sessions) {
    const existing = await db.getBookingsByTutorAndDate(tutorId, date);
    const conflict = existing.find((b) =>
      b.status !== 'cancelled' && startTime < b.endTime && endTime > b.startTime
    );
    if (conflict) return `${date} at ${startTime}`;
  }
  return null;
}

// Verify JWT and return the authenticated user ID via Supabase auth
async function getUserIdFromToken(accessToken: string | undefined): Promise<string | null> {
  if (!accessToken) return null;
  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    );
    const { data: { user }, error } = await supabase.auth.getUser(accessToken);
    if (error || !user) return null;
    return user.id;
  } catch {
    return null;
  }
}

// Returns the full KV/DB profile for the authenticated user (needed where role checks are required)
async function getUserFromToken(accessToken: string | undefined): Promise<any | null> {
  const userId = await getUserIdFromToken(accessToken);
  if (!userId) return null;
  const kvUser = await kv.get(`user:${userId}`) as any;
  if (kvUser) return { ...kvUser, id: userId, userId };
  const dbUser = await db.getProfile(userId);
  if (dbUser) return { ...dbUser, id: userId, userId };
  return null;
}

// Plan-based bookings credit a tutor's ENTIRE plan earnings to pending_balance
// up front (see confirmPlanPayment), but nothing ever moved that money to
// available_balance — there's no cron here, and the one endpoint that did the
// pending→available move (/sessions/:id/end) is wired to a component nothing
// in the live app renders. Sessions were paid for and taught, but a tutor's
// earnings from them could never become withdrawable.
//
// Release is attendance-based, not just time-based: the real signal is the
// tutor's post-session report (POST /bookings/:bookingId/report in
// reports-notifications-routes.tsx, via processSessionAttendance below),
// which fires the moment it's submitted. This function is the fallback —
// called lazily (wherever a tutor's balance/payout eligibility is checked)
// instead of on a schedule, since there's no cron here — for sessions whose
// time has passed with no report filed. It waits out a grace period first so
// a tutor has a real window to confirm what happened before pay is released
// on an unconfirmed basis; a booking already resolved by a report (status
// flipped to 'completed' or 'no_show') is excluded by the status check below.
const ATTENDANCE_REPORT_GRACE_HOURS = 72;

/**
 * A parent/student can file a dispute against a specific session (e.g. "the
 * tutor didn't show up") via DisputeManager.tsx — POST /disputes, indexed at
 * dispute:session:<bookingId>:<disputeId> (see reviews-disputes-routes.tsx).
 * Before this existed, that dispute had no effect on the booking's payout at
 * all: a tutor's own report still released their earnings immediately, and
 * even a tutor who said nothing got paid automatically once the grace
 * period elapsed. Checked by both processSessionAttendance and the sweep
 * below — the moment a dispute is filed, this booking's earnings freeze
 * until an admin resolves it one way or the other (see PATCH
 * /disputes/:disputeId in reviews-disputes-routes.tsx, which calls
 * processSessionAttendance directly once resolved).
 */
async function hasOpenDisputeForBooking(bookingId: string): Promise<boolean> {
  try {
    const indexKeys = await kv.getByPrefix(`dispute:session:${bookingId}`);
    const disputeIds = indexKeys
      .map((k: any) => (typeof k === 'string' ? k : k.value ?? k.key?.split(':').pop()))
      .filter(Boolean);
    if (disputeIds.length === 0) return false;

    const disputes = (await Promise.all(disputeIds.map((id: string) => kv.get(`dispute:${id}`)))).filter(Boolean);
    return disputes.some((d: any) => d.status !== 'resolved' && d.status !== 'closed');
  } catch (e: any) {
    console.warn(`hasOpenDisputeForBooking(${bookingId}) failed — treating as disputed to be safe:`, e.message);
    return true; // fail closed: an error here should hold pay, not release it
  }
}

/**
 * Recomputes and caches a tutor's session-attendance reliability — real
 * no-show history from actual bookings, not a self-reported field — for the
 * Trust & Safety dimension of the Smart Match algorithm (see
 * calculateTrustScore in smart-matching-routes.tsx). Called every time a
 * booking's status is finalized to 'completed' or 'no_show' so the cache
 * never drifts far from reality; recomputing from scratch each time (rather
 * than incrementing counters) means an admin-resolved dispute that flips a
 * booking's outcome is reflected correctly too.
 */
async function updateTutorReliability(tutorId: string): Promise<void> {
  try {
    const bookings = await db.getBookingsByTutorId(tutorId);
    const completed = bookings.filter((b: any) => b.status === 'completed').length;
    const noShows = bookings.filter((b: any) => b.status === 'no_show').length;
    const total = completed + noShows;
    await kv.set(`tutor:reliability:${tutorId}`, {
      completedSessions: completed,
      noShowSessions: noShows,
      noShowRate: total > 0 ? noShows / total : 0,
      lastUpdated: new Date().toISOString(),
    });
  } catch (e: any) {
    console.warn(`updateTutorReliability(${tutorId}) failed (non-fatal):`, e.message);
  }
}

async function releaseMaturedEarnings(tutorId: string): Promise<void> {
  let bookings: any[];
  try {
    bookings = await db.getBookingsByTutorId(tutorId);
  } catch (e: any) {
    console.warn('releaseMaturedEarnings: failed to fetch bookings (non-fatal):', e.message);
    return;
  }

  const now = Date.now();
  for (const booking of bookings) {
    if (booking.status !== 'confirmed' || booking.paymentStatus !== 'paid') continue;
    if (!booking.planType || !booking.totalSessions) continue;

    const plan = PAYMENT_PLANS[booking.planType];
    if (!plan) continue;

    const endDateTime = new Date(`${booking.date}T${booking.endTime}:00+01:00`).getTime();
    if (Number.isNaN(endDateTime) || endDateTime > now) continue;

    const hoursSinceEnd = (now - endDateTime) / (1000 * 60 * 60);
    if (hoursSinceEnd < ATTENDANCE_REPORT_GRACE_HOURS) continue; // give the tutor a window to report first

    if (await hasOpenDisputeForBooking(booking.id)) continue; // frozen — see hasOpenDisputeForBooking above

    // Grace period elapsed with no report filed — release anyway so a
    // forgotten report doesn't hold pay hostage indefinitely, but log it as
    // unconfirmed (distinct from a report-confirmed release) so it's visible
    // in the audit trail, not silently identical to a verified one.
    const perSessionTutorAmount = (plan.price * 0.8) / booking.totalSessions;
    try {
      await db.releaseTutorBalance(tutorId, perSessionTutorAmount);
      await db.updateBookingStatus(booking.id, 'completed');
      await updateTutorReliability(tutorId);
      await logAuditEvent({
        userId: tutorId,
        action: 'earnings_released_unconfirmed',
        category: 'payments',
        description: `Earnings of ${formatNaira(perSessionTutorAmount)} released for session ${booking.id} after ${ATTENDANCE_REPORT_GRACE_HOURS}h with no session report filed.`,
        severity: 'warning',
        metadata: { bookingId: booking.id, amount: perSessionTutorAmount },
      });
    } catch (e: any) {
      console.warn(`releaseMaturedEarnings: failed for booking ${booking.id} (non-fatal):`, e.message);
    }
  }
}

// Releases one booking's earnings — or marks it a no-show and withholds them
// — the moment a tutor's post-session report confirms what actually
// happened. Exported so POST /bookings/:bookingId/report
// (reports-notifications-routes.tsx) can call this immediately on submit
// instead of waiting for the next releaseMaturedEarnings sweep.
async function processSessionAttendance(
  bookingId: string,
  tutorId: string,
  attended: boolean,
): Promise<{ released: boolean; amount?: number; reason?: string }> {
  const booking = await db.getBooking(bookingId).catch(() => null);
  if (!booking || booking.tutorId !== tutorId) return { released: false, reason: 'booking_not_found' };
  if (booking.status !== 'confirmed') return { released: false, reason: 'already_processed' };
  if (!booking.planType || !booking.totalSessions) return { released: false, reason: 'not_plan_based' };

  const plan = PAYMENT_PLANS[booking.planType];
  if (!plan) return { released: false, reason: 'unknown_plan' };

  // A parent/student disputing this exact session overrides the tutor's own
  // report — don't let a tutor's "attended: true" pay out over an open
  // "the tutor didn't show up" dispute. The one exception is the dispute
  // resolution flow itself calling back in here (see PATCH
  // /disputes/:disputeId) — by the time it does, it has already persisted
  // the dispute as resolved, so this check no longer sees it as open.
  if (await hasOpenDisputeForBooking(bookingId)) {
    return { released: false, reason: 'disputed' };
  }

  if (!attended) {
    await db.updateBookingStatus(bookingId, 'no_show');
    await updateTutorReliability(tutorId);
    await logAuditEvent({
      userId: tutorId,
      action: 'session_marked_no_show',
      category: 'bookings',
      description: `Session ${bookingId} reported as not attended by the tutor — earnings withheld pending review.`,
      severity: 'warning',
      metadata: { bookingId },
    });
    return { released: false, reason: 'no_show' };
  }

  const perSessionTutorAmount = (plan.price * 0.8) / booking.totalSessions;
  await db.releaseTutorBalance(tutorId, perSessionTutorAmount);
  await db.updateBookingStatus(bookingId, 'completed');
  await updateTutorReliability(tutorId);
  await logAuditEvent({
    userId: tutorId,
    action: 'earnings_released_report_confirmed',
    category: 'payments',
    description: `Earnings of ${formatNaira(perSessionTutorAmount)} released for session ${bookingId} — attendance confirmed via tutor session report.`,
    metadata: { bookingId, amount: perSessionTutorAmount },
  });
  return { released: true, amount: perSessionTutorAmount };
}

// Validate payment initialization body
function validatePaymentInit(body: Record<string, unknown>): string | null {
  const { bookingId, tutorId, amount, email } = body;
  if (!bookingId || typeof bookingId !== 'string') return 'bookingId is required';
  if (!tutorId || typeof tutorId !== 'string') return 'tutorId is required';
  if (!email || typeof email !== 'string' || !email.includes('@')) return 'valid email is required';
  if (amount === undefined || amount === null) return 'amount is required';
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) return 'amount must be a positive number';
  if (numAmount > 10_000_000) return 'amount exceeds maximum allowed value';
  return null;
}

// Initialize payment for a session booking
//
// RETIRED before going live. This older flow takes the charge `amount`
// straight from the request body — so any signed-in user could ask for a ₦1
// hosted-payment link and have it accepted as full payment. Nothing in the
// app calls it any more (only the unmounted PaymentProcessor.tsx did); every
// real booking goes through /payments/initiate-plan, where the price comes
// from PAYMENT_PLANS on the server and is re-checked against what Flutterwave
// actually charged in confirmPlanPayment.
app.post('/payments/initialize', async (c) => {
  return c.json({ error: 'This payment route has been retired. Please book through the app.' }, 410);
  // eslint-disable-next-line no-unreachable
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const userId = await getUserIdFromToken(accessToken);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);

    const body = await c.req.json() as Record<string, unknown>;
    const validationError = validatePaymentInit(body);
    if (validationError) return c.json({ error: validationError }, 400);

    const { bookingId, tutorId, studentId, subject, amount, email, metadata } = body as {
      bookingId: string; tutorId: string; studentId?: string;
      subject?: string; amount: number; email: string; metadata?: Record<string, unknown>;
    };

    // Use a cryptographically random reference — not predictable
    const reference = `TN_${crypto.randomUUID().replace(/-/g, '')}`;

    const response = await fetch('https://api.flutterwave.com/v3/payments', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tx_ref: reference,
        amount: Number(amount),
        currency: 'NGN',
        customer: {
          email,
          name: metadata?.studentName ?? 'Student',
        },
        payment_options: 'card,banktransfer',
        customizations: {
          title: 'Knowledge Fons Academy Session Booking',
          description: `Booking for ${subject ?? 'Tutoring Session'}`,
          logo: 'https://app.knowledgefonsacademy.com/Logo.png',
        },
        meta: {
          bookingId,
          tutorId,
          studentId,
          subject,
          userId,
          ...metadata,
        },
        redirect_url: `${c.req.header('origin') ?? 'https://app.knowledgefonsacademy.com'}/payment/callback`,
      }),
    });

    const data = await response.json() as { status: string; message?: string; data?: { link: string; payment_link: string } };

    if (data.status !== 'success' || !data.data) {
      console.error('Flutterwave initialization failed:', data.message);
      return c.json({ error: 'Payment initialization failed' }, 500);
    }

    const paymentId = crypto.randomUUID();
    const payment = {
      id: paymentId, bookingId, tutorId, studentId, userId,
      amount: Number(amount), subject, status: 'pending',
      reference: reference,
      flutterwaveLink: data.data.link || data.data.payment_link,
      createdAt: new Date().toISOString(),
      metadata,
    };

    await kv.set(`payment:${paymentId}`, payment);
    await kv.set(`payment_ref:${reference}`, paymentId);

    return c.json({
      success: true,
      payment: {
        id: paymentId,
        reference: reference,
        authorizationUrl: data.data.link || data.data.payment_link,
      },
    });
  } catch (error: unknown) {
    console.error('Error initializing payment:', error);
    return c.json({ error: 'Failed to initialize payment' }, 500);
  }
});

// Verify payment (called after payment completion)
app.post('/payments/verify/:reference', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const userId = await getUserIdFromToken(accessToken);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);

    const reference = c.req.param('reference');
    if (!reference || !/^TN_[0-9a-f]{32}$/.test(reference)) {
      return c.json({ error: 'Invalid payment reference' }, 400);
    }

    // Verify with Flutterwave
    const response = await fetch(`https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${reference}`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}`,
      },
    });

    const data = await response.json() as { status: string; message?: string; data?: { status: string; amount: number; customer: any } };

    if (data.status !== 'success' || data.data?.status !== 'successful') {
      return c.json({ 
        success: false, 
        error: 'Payment verification failed',
        status: data.data?.status 
      }, 400);
    }

    // Get payment record
    const paymentId = await kv.get(`payment_ref:${reference}`) as string;
    if (!paymentId) {
      return c.json({ error: 'Payment record not found' }, 404);
    }

    const payment = await kv.get(`payment:${paymentId}`) as any;
    if (!payment) {
      return c.json({ error: 'Payment not found' }, 404);
    }

    // Idempotency guard — without this, a second call for the same reference
    // (page refresh after redirect, a retried request on a flaky connection, a
    // double-tapped "confirm" button) re-runs everything below: it re-credits
    // the tutor's balance a second time, writes a duplicate earnings record,
    // and re-sends the "payment received" emails. Every other verify path in
    // this file (confirmPlanPayment, used by the webhook + confirm-plan route)
    // already guards this; this older route didn't.
    if (payment.status === 'successful') {
      const tutorAmountAlready = payment.amount * 0.8;
      const platformAmountAlready = payment.amount * 0.2;
      return c.json({
        success: true,
        payment: {
          id: payment.id,
          status: 'successful',
          amount: payment.amount,
          tutorEarnings: tutorAmountAlready,
          platformFee: platformAmountAlready,
        },
      });
    }

    // Update payment status
    payment.status = 'successful';
    payment.verifiedAt = new Date().toISOString();
    payment.flutterwaveResponse = data.data;
    await kv.set(`payment:${paymentId}`, payment);

    // Process revenue split (80% tutor, 20% platform)
    const tutorAmount = payment.amount * 0.8;
    const platformAmount = payment.amount * 0.2;

    // Update tutor's pending balance
    const tutorBalanceKey = `tutor_balance:${payment.tutorId}`;
    let tutorBalance = await kv.get(tutorBalanceKey) as any;
    
    if (!tutorBalance) {
      tutorBalance = {
        tutorId: payment.tutorId,
        pendingBalance: 0,
        availableBalance: 0,
        totalEarnings: 0,
        totalPayouts: 0,
        lastUpdated: new Date().toISOString(),
      };
    }

    tutorBalance.pendingBalance = (tutorBalance.pendingBalance || 0) + tutorAmount;
    tutorBalance.totalEarnings = (tutorBalance.totalEarnings || 0) + tutorAmount;
    tutorBalance.lastUpdated = new Date().toISOString();
    await kv.set(tutorBalanceKey, tutorBalance);

    // Record earnings transaction
    const earningId = `earning_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    await kv.set(`earning:${earningId}`, {
      id: earningId,
      tutorId: payment.tutorId,
      paymentId: payment.id,
      bookingId: payment.bookingId,
      amount: tutorAmount,
      platformFee: platformAmount,
      status: 'pending', // Will be 'paid' when payout is processed
      createdAt: new Date().toISOString(),
    });

    // Update booking status to paid
    const booking = await kv.get(`booking:${payment.bookingId}`) as any;
    if (booking) {
      booking.paymentStatus = 'paid';
      booking.paymentId = payment.id;
      booking.paidAt = new Date().toISOString();
      await kv.set(`booking:${payment.bookingId}`, booking);
    }

    // Create notification for tutor
    await createNotification(kv, {
      userId: payment.tutorId,
      type: 'payment_received',
      title: 'Payment Received',
      message: `You've earned ₦${tutorAmount.toLocaleString()} from a session booking. Funds are pending in your balance.`,
      metadata: {
        paymentId: payment.id,
        bookingId: payment.bookingId,
        amount: tutorAmount,
      },
    });

    const dashboardBase =
      Deno.env.get('FRONTEND_URL') || Deno.env.get('VITE_APP_URL') || 'https://app.knowledgefonsacademy.com';
    const dashboardLink = `${dashboardBase}/dashboard`;
    const tutorDash = `${dashboardBase}/dashboard?tutor=1`;

    try {
      let bookingForEmail: any = null;
      if (payment.bookingId) {
        bookingForEmail = (await kv.get(`booking:${payment.bookingId}`)) as any;
        if (!bookingForEmail && String(payment.bookingId).startsWith('booking:')) {
          bookingForEmail = (await kv.get(payment.bookingId)) as any;
        }
        if (!bookingForEmail) {
          try {
            bookingForEmail = await db.getBooking(String(payment.bookingId));
          } catch {
            /* non-fatal */
          }
        }
      }

      const resolveName = (p: any, fb: string): string =>
        p?.fullName || p?.full_name || p?.name ||
        (p?.firstName ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null) ||
        fb;

      const payer = await getUserFromToken(accessToken);
      const payerKv = (await kv.get(`user:${userId}`)) as any;
      const payerName = resolveName(payerKv || payer, 'there');
      const payerEmail = payerKv?.email || payer?.email;

      const tutorProfile = (await kv.get(`user:${payment.tutorId}`)) as any;
      const tutorName = resolveName(tutorProfile, 'Tutor');

      const amountDisplay = `₦${Number(payment.amount).toLocaleString('en-NG')}`;
      const subj = payment.subject || bookingForEmail?.subject || bookingForEmail?.notes || 'Tutoring session';
      const studentHint = bookingForEmail?.studentName ? ` for ${bookingForEmail.studentName}` : '';

      if (payerEmail) {
        const receipt = emailTemplates.paymentSuccessReceipt(
          payerName,
          amountDisplay,
          reference,
          `Your payment is confirmed${studentHint}. ${subj}.`,
          dashboardLink,
        );
        await sendEmail({ to: payerEmail, ...receipt }).catch((e) =>
          console.warn('paymentSuccessReceipt email:', e)
        );
      }

      if (tutorProfile?.email) {
        const tutorMail = emailTemplates.tutorPaymentReceived(
          tutorName,
          amountDisplay,
          reference,
          `Session booking payment cleared. Ref: ${payment.bookingId}. ${subj}.`,
          tutorDash,
        );
        await sendEmail({ to: tutorProfile.email, ...tutorMail }).catch((e) =>
          console.warn('tutorPaymentReceived email:', e)
        );
      }
    } catch (e) {
      console.warn('Post-verify payment emails (non-fatal):', e);
    }

    return c.json({
      success: true,
      payment: {
        id: payment.id,
        status: 'successful',
        amount: payment.amount,
        tutorEarnings: tutorAmount,
        platformFee: platformAmount,
      },
    });
  } catch (error: any) {
    console.error('Error verifying payment:', error);
    return c.json({ error: error.message || 'Failed to verify payment' }, 500);
  }
});

// Get payment history for a user
app.get('/payments/history', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const user = await getUserFromToken(accessToken);
    if (!user) return c.json({ error: 'User not found' }, 404);

    const userId = user.userId || user.id;

    // ── 1. KV payments (single-session Flutterwave bookings) ──────────────────
    const allKv = await kv.getByPrefix('payment:');
    const kvPayments = allKv
      .filter((p: any) => p.userId === userId || p.tutorId === userId)
      .map((p: any) => ({ ...p, source: 'kv' }));

    // ── 2. DB payments (plan bookings via initiate-plan) ──────────────────────
    let dbPayments: any[] = [];
    try {
      dbPayments = await db.getPaymentsByUserId(userId);
    } catch (dbErr: any) {
      console.warn('DB payment history fetch failed (non-fatal):', dbErr.message);
    }

    // ── 3. Merge, deduplicate by id ───────────────────────────────────────────
    const seen = new Set<string>();
    const merged: any[] = [];
    for (const p of [...kvPayments, ...dbPayments]) {
      if (!seen.has(p.id)) { seen.add(p.id); merged.push(p); }
    }

    // ── 4. Enrich each payment with tutor + student display names ─────────────
    const resolveName = (profile: any, fallback: string): string =>
      profile?.fullName || profile?.full_name || profile?.name ||
      (profile?.firstName ? `${profile.firstName} ${profile.lastName ?? ''}`.trim() : null) ||
      fallback;

    const enriched = await Promise.all(merged.map(async (p: any) => {
      // Only look up if we don't already have a name
      if (!p.metadata?.tutorName && p.tutorId) {
        try {
          const tutorDb = await db.getProfile(p.tutorId).catch(() => null);
          const tutorKv = tutorDb ? null : await kv.get(`user:${p.tutorId}`) as any;
          const tutorProfile = tutorDb ?? tutorKv;
          const tutorName = resolveName(tutorProfile, 'Tutor');

          let studentName = '';
          if (p.studentId) {
            const stuDb = await db.getProfile(p.studentId).catch(() => null);
            const stuKvUser = stuDb ? null : await kv.get(`user:${p.studentId}`) as any;
            const stuKvChild = (stuDb || stuKvUser) ? null : await kv.get(`child:${p.studentId}`) as any;
            studentName = resolveName(stuDb ?? stuKvUser ?? stuKvChild, '');
          }

          return {
            ...p,
            metadata: { ...(p.metadata || {}), tutorName, studentName },
          };
        } catch (_) { /* non-fatal */ }
      }
      return p;
    }));

    // ── 5. Sort newest-first ──────────────────────────────────────────────────
    enriched.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return c.json({ payments: enriched });
  } catch (error: any) {
    console.error('Error fetching payment history:', error);
    return c.json({ error: error.message || 'Failed to fetch payment history' }, 500);
  }
});

// Get tutor balance and earnings — single source of truth is the Postgres
// tutor_balance table (see releaseMaturedEarnings above for why this can't
// just read a KV mirror anymore).
app.get('/tutors/balance', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const user = await getUserFromToken(accessToken);
    if (!user || user.role !== 'tutor') {
      return c.json({ error: 'Unauthorized - Tutors only' }, 403);
    }

    const tutorId = user.userId || user.id;

    await releaseMaturedEarnings(tutorId);

    const dbBalance = await db.getTutorBalance(tutorId);
    const balance = {
      tutorId,
      pendingBalance: dbBalance.pending_balance,
      availableBalance: dbBalance.available_balance,
      totalEarnings: dbBalance.total_earnings,
      totalPayouts: dbBalance.total_payouts,
    };

    const tutorPayouts = await db.listPayoutsByTutor(tutorId);

    return c.json({
      balance,
      earnings: [], // per-booking ledger not tracked separately — totals live on `balance`
      payouts: tutorPayouts,
    });
  } catch (error: any) {
    console.error('Error fetching tutor balance:', error);
    return c.json({ error: error.message || 'Failed to fetch balance' }, 500);
  }
});

// Request payout (tutor initiates withdrawal)
app.post('/tutors/payouts/request', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const user = await getUserFromToken(accessToken);
    if (!user || user.role !== 'tutor') {
      return c.json({ error: 'Unauthorized - Tutors only' }, 403);
    }

    const body = await c.req.json();
    const { amount, bankDetails } = body;

    if (!amount || amount <= 0) {
      return c.json({ error: 'Invalid amount' }, 400);
    }

    if (!bankDetails?.accountNumber || !bankDetails?.bankCode) {
      return c.json({ error: 'Bank details required' }, 400);
    }

    const tutorId = user.userId || user.id;

    await releaseMaturedEarnings(tutorId);

    // Reserves the amount out of available_balance atomically-enough for this
    // scale, and throws if there isn't enough — no separate balance check
    // needed before this.
    try {
      await db.reserveTutorBalanceForPayout(tutorId, amount);
    } catch (e: any) {
      return c.json({ error: e.message || 'Insufficient available balance' }, 400);
    }

    const payout = await db.createPayout({ tutorId, amount, bankDetails });

    // Audit log — a tutor moving money out of the platform is worth a record
    // even before an admin acts on it.
    await logAuditEvent({
      userId: tutorId,
      action: 'payout_requested',
      category: 'payments',
      description: `Payout requested: ${formatNaira(amount)} to account ending ${String(bankDetails.accountNumber).slice(-4)}`,
      metadata: { payoutId: payout.id, amount, bankCode: bankDetails.bankCode },
    });

    return c.json({
      success: true,
      payout: {
        id: payout.id,
        amount,
        status: 'pending',
      },
    });
  } catch (error: any) {
    console.error('Error requesting payout:', error);
    return c.json({ error: error.message || 'Failed to request payout' }, 500);
  }
});

// Process payout (Admin only - initiates transfer via Flutterwave)
app.post('/admin/payouts/:payoutId/process', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const user = await getUserFromToken(accessToken);
    if (!user || user.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }

    const payoutId = c.req.param('payoutId');
    const payout = await db.getPayout(payoutId);

    if (!payout) {
      return c.json({ error: 'Payout not found' }, 404);
    }

    if (payout.status !== 'pending') {
      return c.json({ error: 'Payout already processed' }, 400);
    }

    const bankDetails = payout.bankDetails as any;

    // Defense in depth: /tutors/payouts/request already refuses to create
    // a payout against an unverified bank account, but a tutor could
    // change their bank details to something unverified in the window
    // between requesting and an admin processing it. This endpoint never
    // checked verification at all — a typo'd account number or bank code
    // went straight to a real transfer with zero destination check.
    const currentBankAccount = await kv.get(`bank_account:${payout.tutorId}`) as any;
    if (!currentBankAccount?.verified) {
      return c.json({ error: 'This tutor’s bank account is not verified — resolve that before processing this payout.' }, 400);
    }

    // Create transfer recipient on Flutterwave
    const recipientResponse = await fetch('https://api.flutterwave.com/v3/beneficiaries', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        account_number: bankDetails.accountNumber,
        account_bank: bankDetails.bankCode,
        beneficiary_name: bankDetails.accountName || 'Tutor',
      }),
    });

    const recipientData = await recipientResponse.json();

    if (recipientData.status !== 'success') {
      console.error('Failed to create recipient:', recipientData);
      return c.json({ error: 'Failed to create recipient', details: recipientData.message }, 500);
    }

    // Initiate transfer
    const transferResponse = await fetch('https://api.flutterwave.com/v3/transfers', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        account_bank: bankDetails.bankCode,
        account_number: bankDetails.accountNumber,
        amount: payout.amount,
        narration: `Knowledge Fons Academy payout - ${payoutId}`,
        currency: 'NGN',
        reference: `PAYOUT_${payoutId}_${Date.now()}`,
        beneficiary_name: bankDetails.accountName || 'Tutor',
      }),
    });

    const transferData = await transferResponse.json();

    if (transferData.status !== 'success') {
      console.error('Failed to initiate transfer:', transferData);
      // Give the reserved funds back — the attempt failed before any money moved.
      await db.refundTutorReservedBalance(payout.tutorId, payout.amount).catch(() => {});
      await db.updatePayout(payoutId, { status: 'failed' });
      return c.json({ error: 'Failed to initiate transfer', details: transferData.message }, 500);
    }

    const adminId = user.userId || user.id;
    await db.updatePayout(payoutId, {
      status: 'processing',
      reference: transferData.data.reference,
      transferId: String(transferData.data.id),
      processedBy: adminId,
      processedAt: new Date().toISOString(),
    });

    // Audit log — real money leaving the platform via an admin action is the
    // single highest-value thing to have a record of.
    await logAuditEvent({
      userId: payout.tutorId,
      adminId,
      action: 'payout_processed',
      category: 'payments',
      description: `Payout of ${formatNaira(payout.amount)} processed to tutor ${payout.tutorId} via Flutterwave (ref: ${transferData.data.reference})`,
      metadata: { payoutId, amount: payout.amount, reference: transferData.data.reference, transferId: transferData.data.id },
    });
    db.createAdminAuditLog({
      actorId: adminId,
      action: 'payout_processed',
      targetType: 'payout',
      targetId: payoutId,
      details: { tutorId: payout.tutorId, amount: payout.amount, reference: transferData.data.reference },
    }).catch(() => {});

    // Finalize: the reserved amount is now actually out the door.
    await db.finalizeTutorPayout(payout.tutorId, payout.amount);

    // A tutor previously had no way to learn their payout was sent except
    // by reopening their dashboard and noticing — reject already emailed
    // + notified (below), success never did either.
    try {
      const tutorProfile = (await kv.get(`user:${payout.tutorId}`) as any) || await db.getProfile(payout.tutorId).catch(() => null);
      await createNotification(kv, {
        userId: payout.tutorId,
        type: 'payout_processed',
        title: 'Payout sent',
        message: `Your payout of ${formatNaira(payout.amount)} is on its way to your bank account.`,
        actionUrl: '/dashboard/tutor/payouts',
      });
      if (tutorProfile?.email) {
        const dashboardBase = Deno.env.get('FRONTEND_URL') || Deno.env.get('VITE_APP_URL') || 'https://app.knowledgefonsacademy.com';
        await sendEmail({
          to: tutorProfile.email,
          subject: 'Your payout is on its way',
          html: `<p>Hi ${tutorProfile.fullName || tutorProfile.name || 'there'},</p><p>A payout of <strong>${formatNaira(payout.amount)}</strong> has been sent to your bank account on file. It may take a little while to reflect, depending on your bank.</p><p><a href="${dashboardBase}/dashboard">View your dashboard</a></p>`,
        }).catch((e) => console.warn('payout processed email (non-fatal):', e));
      }
    } catch (e: any) {
      console.warn('Payout processed notification (non-fatal):', e.message);
    }

    return c.json({
      success: true,
      payout: {
        id: payoutId,
        status: 'processing',
        reference: transferData.data.reference,
      },
    });
  } catch (error: any) {
    console.error('Error processing payout:', error);
    return c.json({ error: error.message || 'Failed to process payout' }, 500);
  }
});

// Cron-only: re-verify every payout still stuck at 'processing' against
// Flutterwave's real transfer status. Nothing previously ever moved a
// payout from 'processing' to 'completed' — no webhook, no polling — so
// every successful payout stayed 'processing' forever, and anything
// reading status === 'completed' (AdminPayoutsManager's "Completed" stat,
// a tutor's 360-view totalPaidOut) was permanently wrong even after real
// money had gone out. See .github/workflows/system-alert-checks.yml.
app.post('/admin/check-pending-payouts', async (c) => {
  try {
    const expected = Deno.env.get('CRON_SECRET');
    const provided = c.req.header('x-cron-secret');
    if (!expected || provided !== expected) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (!FLUTTERWAVE_SECRET_KEY) return c.json({ error: 'Payment not configured yet' }, 503);

    const processingPayouts = await db.listAllPayouts('processing');
    let completed = 0;
    let failed = 0;
    let stillPending = 0;

    for (const payout of processingPayouts) {
      if (!payout.transferId) { stillPending++; continue; }
      try {
        const res = await fetch(`https://api.flutterwave.com/v3/transfers/${payout.transferId}`, {
          headers: { 'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}` },
        });
        const data = await res.json() as { status: string; data?: { status?: string } };
        const transferStatus = data.data?.status;

        if (transferStatus === 'SUCCESSFUL') {
          await db.updatePayout(payout.id, { status: 'completed' });
          completed++;
        } else if (transferStatus === 'FAILED') {
          await db.updatePayout(payout.id, { status: 'failed' });
          await db.reverseFailedPayout(payout.tutorId, payout.amount).catch((e: any) =>
            console.warn(`Failed to reverse balance for failed payout ${payout.id} (non-fatal):`, e.message)
          );
          await logAuditEvent({
            userId: payout.tutorId,
            action: 'payout_failed_after_initiation',
            category: 'payments',
            description: `Payout ${payout.id} of ${formatNaira(payout.amount)} was reported successful by Flutterwave at initiation but later failed — balance restored, needs review.`,
            severity: 'critical',
            metadata: { payoutId: payout.id, tutorId: payout.tutorId, amount: payout.amount, transferId: payout.transferId },
          });
          await notifyAdmins({
            type: 'payout_failed',
            title: 'Payout failed after initiation',
            message: `Payout ${payout.id} (${formatNaira(payout.amount)}) failed at the bank after initially succeeding — tutor's balance has been restored.`,
            actionUrl: '/dashboard/admin/payouts',
          }).catch(() => {});
          failed++;
        } else {
          stillPending++;
        }
      } catch (e: any) {
        console.warn(`Error checking payout ${payout.id} status (non-fatal):`, e.message);
        stillPending++;
      }
    }

    return c.json({ success: true, checked: processingPayouts.length, completed, failed, stillPending });
  } catch (error: any) {
    console.error('Error checking pending payouts:', error);
    return c.json({ error: error.message || 'Failed to check pending payouts' }, 500);
  }
});

// Reject payout (Admin only) — e.g. invalid bank details. Returns the
// reserved amount to the tutor's available balance rather than leaving it stuck.
app.post('/admin/payouts/:payoutId/reject', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const user = await getUserFromToken(accessToken);
    if (!user || user.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }

    const payoutId = c.req.param('payoutId');
    const body = await c.req.json().catch(() => ({}));
    const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'No reason provided';

    const payout = await db.getPayout(payoutId);
    if (!payout) {
      return c.json({ error: 'Payout not found' }, 404);
    }
    if (payout.status !== 'pending') {
      return c.json({ error: 'Payout already processed' }, 400);
    }

    const adminId = user.userId || user.id;
    await db.updatePayout(payoutId, {
      status: 'rejected',
      processedBy: adminId,
      processedAt: new Date().toISOString(),
    });

    await db.refundTutorReservedBalance(payout.tutorId, payout.amount);

    await logAuditEvent({
      userId: payout.tutorId,
      adminId,
      action: 'payout_rejected',
      category: 'payments',
      description: `Payout request of ${formatNaira(payout.amount)} rejected: ${reason}`,
      metadata: { payoutId, amount: payout.amount, reason },
    });
    db.createAdminAuditLog({
      actorId: adminId,
      action: 'payout_rejected',
      targetType: 'payout',
      targetId: payoutId,
      details: { tutorId: payout.tutorId, amount: payout.amount, reason },
    }).catch(() => {});

    await db.createNotification({
      userId: payout.tutorId,
      type: 'payout_rejected',
      title: 'Payout Rejected',
      message: `Your payout request of ${formatNaira(payout.amount)} was rejected: ${reason}`,
    }).catch(() => {});

    return c.json({ success: true, payout: { id: payoutId, status: 'rejected' } });
  } catch (error: any) {
    console.error('Error rejecting payout:', error);
    return c.json({ error: error.message || 'Failed to reject payout' }, 500);
  }
});

// Get all payout requests (Admin only)
app.get('/admin/payouts', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const user = await getUserFromToken(accessToken);
    if (!user || user.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }

    const status = c.req.query('status') || undefined;
    const payouts = await db.listAllPayouts(status);

    return c.json({ payouts });
  } catch (error: any) {
    console.error('Error fetching payouts:', error);
    return c.json({ error: error.message || 'Failed to fetch payouts' }, 500);
  }
});

// Generate invoice for a payment
app.get('/payments/:paymentId/invoice', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const paymentId = c.req.param('paymentId');

    // 1. Check for pre-generated invoice (created by confirmPlanPayment)
    const preGenInvoiceId = await kv.get(`payment_invoice:${paymentId}`) as string | null;
    if (preGenInvoiceId) {
      const preGenInvoice = await kv.get(`invoice:${preGenInvoiceId}`) as any;
      if (preGenInvoice) return c.json({ invoice: preGenInvoice });
    }

    // 2. Try KV (single-session Flutterwave payments)
    let payment: any = await kv.get(`payment:${paymentId}`);

    // 3. Fallback to DB (plan payments stored via initiate-plan)
    if (!payment) {
      payment = await db.getPaymentById(paymentId).catch(() => null);
    }

    if (!payment) return c.json({ error: 'Payment not found' }, 404);

    // Resolve names
    const resolveName = (p: any, fallback: string): string =>
      p?.fullName || p?.full_name || p?.name ||
      (p?.firstName ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null) || fallback;

    const [tutorProfile, payerProfile] = await Promise.all([
      payment.tutorId ? db.getProfile(payment.tutorId).catch(() => null) : null,
      payment.userId  ? db.getProfile(payment.userId).catch(() => null)  : null,
    ]);

    const tutorKv = tutorProfile ? null : payment.tutorId ? await kv.get(`user:${payment.tutorId}`) as any : null;
    const payerKv = payerProfile ? null : payment.userId  ? await kv.get(`user:${payment.userId}`) as any  : null;

    const tutorName = resolveName(tutorProfile ?? tutorKv, 'Your Tutor');
    const payerName = resolveName(payerProfile ?? payerKv, 'Customer');
    const payerEmail = (payerProfile ?? payerKv)?.email || '';

    // For single-session: get the KV booking; for plan: use startDate/startTime
    const booking = payment.bookingId ? await kv.get(`booking:${payment.bookingId}`) as any : null;
    const sessionDate = booking?.date || payment.startDate || '';
    const sessionTime = booking?.startTime || payment.startTime || '';

    // Determine line items (plan payments have sessions count)
    const planSessions = payment.metadata?.sessions || payment.sessions || null;
    const itemDescription = planSessions
      ? `${payment.metadata?.planType || payment.planType || 'Plan'} — ${payment.subject || 'Tutoring'} with ${tutorName} (${planSessions} sessions)`
      : `Tutoring Session — ${payment.subject || 'General'}`;

    const invoice = {
      id: `INV-${payment.id}`,
      paymentId: payment.id,
      reference: payment.reference,
      date: payment.createdAt || new Date().toISOString(),
      dueDate: payment.createdAt || new Date().toISOString(),
      paidDate: payment.verifiedAt || payment.confirmedAt || null,
      status: payment.status,
      from: { name: 'Knowledge Fons Academy', address: 'Lagos, Nigeria', email: 'billing@knowledgefonsacademy.com' },
      to: { name: payerName, email: payerEmail },
      items: [
        {
          description: itemDescription,
          tutor: tutorName,
          date: sessionDate,
          time: sessionTime,
          duration: planSessions ? `${planSessions} sessions` : '1 hour',
          quantity: planSessions || 1,
          rate: planSessions ? Math.round(payment.amount / planSessions) : payment.amount,
          amount: payment.amount,
        },
      ],
      subtotal: payment.amount,
      tax: 0,
      total: payment.amount,
      notes: 'Thank you for investing in quality education with Knowledge Fons Academy!',
    };

    return c.json({ invoice });
  } catch (error: any) {
    console.error('Error generating invoice:', error);
    return c.json({ error: error.message || 'Failed to generate invoice' }, 500);
  }
});

// Move earnings from pending to available (after session completion)
app.post('/payments/:paymentId/release', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const paymentId = c.req.param('paymentId');
    const payment = await kv.get(`payment:${paymentId}`) as any;

    if (!payment) {
      return c.json({ error: 'Payment not found' }, 404);
    }

    const tutorAmount = payment.amount * 0.8;

    // Update tutor balance (move from pending to available)
    const balanceKey = `tutor_balance:${payment.tutorId}`;
    const balance = await kv.get(balanceKey) as any;

    if (balance) {
      balance.pendingBalance = Math.max(0, (balance.pendingBalance || 0) - tutorAmount);
      balance.availableBalance = (balance.availableBalance || 0) + tutorAmount;
      balance.lastUpdated = new Date().toISOString();
      await kv.set(balanceKey, balance);

      return c.json({
        success: true,
        message: 'Earnings released to available balance',
        balance,
      });
    }

    return c.json({ error: 'Balance not found' }, 404);
  } catch (error: any) {
    console.error('Error releasing payment:', error);
    return c.json({ error: error.message || 'Failed to release payment' }, 500);
  }
});

// ─── Plan-based payment: initialize ──────────────────────────────────────────
// POST /payments/initiate-plan
// Creates a payment record and returns a Flutterwave reference
// for the inline popup. Does NOT require a pre-existing booking.
app.post('/payments/initiate-plan', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const userId = await getUserIdFromToken(accessToken);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);

    const body = await c.req.json() as Record<string, any>;
    const { planType, tutorId, studentId, startDate, startTime, subject, email, secondDate, secondTime } = body;

    const plan = PAYMENT_PLANS[planType as string];
    if (!plan) return c.json({ error: `Invalid plan type. Must be one of: ${Object.keys(PAYMENT_PLANS).join(', ')}.` }, 400);
    if (!tutorId || !startDate || !startTime || !email) {
      return c.json({ error: 'tutorId, startDate, startTime and email are required' }, 400);
    }

    // Nothing on this path previously checked sanctions at all — a
    // suspended/banned parent or tutor could keep booking exactly as if
    // nothing had happened (confirmed by audit: the dedicated enforcement
    // endpoint had zero callers anywhere in the app). Check both sides —
    // either one being restricted means this booking can't go ahead.
    const [payerRestriction, tutorRestriction] = await Promise.all([
      isActionRestricted(userId, 'booking'),
      isActionRestricted(tutorId, 'booking'),
    ]);
    if (payerRestriction.restricted) {
      return c.json({ error: `You're unable to book sessions right now (${payerRestriction.sanction.sanctionType.replace(/_/g, ' ')}).`, code: 'ACCOUNT_SANCTIONED' }, 403);
    }
    if (tutorRestriction.restricted) {
      return c.json({ error: 'This tutor is currently unavailable for new bookings.', code: 'TUTOR_SANCTIONED' }, 403);
    }

    if (!FLUTTERWAVE_SECRET_KEY) return c.json({ error: 'Payment not configured yet' }, 503);

    // Twice-weekly plans need BOTH weekly lessons chosen by the family —
    // the second is no longer invented as "3 days later, same time".
    const slots: WeeklySlot[] = [{ date: startDate, time: startTime }];
    if (plan.sessionsPerWeek === 2) {
      const second = { date: secondDate, time: secondTime };
      const invalid = validateSecondSlot(slots[0], second);
      if (invalid) return c.json({ error: invalid, code: 'SECOND_SLOT_REQUIRED' }, 400);
      slots.push(second as WeeklySlot);
    }

    // Reject before any money moves if the tutor is already booked for any
    // session this plan would create — every weekly date of every slot is
    // checked up front, not just the first one.
    const conflict = await findBookingConflict(tutorId, buildPlanSessions(plan, slots));
    if (conflict) {
      return c.json({ error: `This tutor already has a session booked on ${conflict}. Please pick a different time or day.` }, 409);
    }

    // Generate a unique reference — this is passed directly to the Flutterwave
    // inline checkout JS popup on the frontend. No API call to Flutterwave is
    // needed at this stage; the popup handles payment collection itself.
    const reference = `TNP_${crypto.randomUUID().replace(/-/g, '')}`;

    const paymentId = crypto.randomUUID();

    // Persist a pending payment record so confirm-plan can find it later
    await db.createPayment({
      id: paymentId,
      userId,
      tutorId,
      studentId: studentId ?? userId,
      planType,
      amount: plan.price,
      reference,
      startDate,
      startTime,
      subject: subject ?? null,
      status: 'pending',
    });
    // The payments table has one start date/time column pair; the full
    // weekly pattern lives alongside it so confirmPlanPayment can rebuild
    // exactly the schedule the family chose.
    await kv.set(`payment_schedule:${paymentId}`, { slots });

    return c.json({
      success: true,
      reference,
      amount: plan.price,
      planName: plan.name,
      sessions: plan.sessions,
    });
  } catch (err: any) {
    console.error('Error in initiate-plan:', err);
    return c.json({ error: err.message || 'Failed to initiate plan payment' }, 500);
  }
});

// ─── Shared: confirm a plan payment and create all bookings ──────────────────
// Called by both the client-side confirm-plan route AND the Flutterwave webhook.
// Returns the number of sessions created, or throws on failure.
// Fully idempotent — safe to call multiple times for the same reference.
async function confirmPlanPayment(reference: string): Promise<{ sessionsCreated: number; bookingIds: string[]; paymentId: string }> {
  if (!FLUTTERWAVE_SECRET_KEY) throw new Error('Payment not configured yet');

  // Verify the transaction with Flutterwave
  const verifyRes = await fetch(
    `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${reference}`,
    { headers: { 'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}` } },
  );
  const verifyData = await verifyRes.json() as any;

  if (verifyData.status !== 'success' || verifyData.data?.status !== 'successful') {
    throw new Error(`Payment not confirmed by Flutterwave (status: ${verifyData.data?.status ?? 'unknown'})`);
  }

  // Get our payment record
  const payment = await db.getPaymentByReference(reference);
  if (!payment) throw new Error('Payment record not found for reference: ' + reference);

  // Idempotency — already processed
  if (payment.status === 'successful') {
    return { sessionsCreated: (payment.bookingIds ?? []).length, bookingIds: payment.bookingIds ?? [], paymentId: payment.id };
  }

  const plan = PAYMENT_PLANS[payment.planType];
  if (!plan) throw new Error('Invalid plan type on payment record: ' + payment.planType);

  // "successful" alone only proves SOME payment went through under this
  // reference — not that it was for the right amount. The inline checkout
  // popup takes its `amount` from the browser (BookSessionWithPayment.tsx),
  // so anyone comfortable with devtools could open it for ₦100 against a
  // ₦15,000 plan's reference, pay ₦100, and get every session marked paid.
  // Harmless with test cards; a real revenue hole with live keys. Compare
  // what Flutterwave says was actually charged against what OUR server
  // recorded as owed (payment.amount was set from PAYMENT_PLANS, never from
  // the client) before creating anything.
  const paidAmount = Number(verifyData.data?.amount);
  const paidCurrency = verifyData.data?.currency;
  const paidRef = verifyData.data?.tx_ref;
  if (paidRef !== reference || paidCurrency !== 'NGN' || !(paidAmount >= Number(payment.amount))) {
    console.error(
      `confirmPlanPayment: payment mismatch for ${reference} — expected ₦${payment.amount} NGN, ` +
      `Flutterwave reports ${paidAmount} ${paidCurrency} (tx_ref ${paidRef})`,
    );
    await logAuditEvent({
      userId: payment.userId,
      action: 'payment_amount_mismatch',
      category: 'payments',
      description: `Payment ${reference} succeeded on Flutterwave but for ${paidAmount} ${paidCurrency}, expected ₦${payment.amount} — no sessions were created.`,
      severity: 'critical',
      metadata: { paymentId: payment.id, reference, expectedAmount: payment.amount, paidAmount, paidCurrency },
    }).catch(() => {});
    throw new Error('Payment amount did not match the expected price — no sessions were created. Please contact support.');
  }

  // Rebuild the exact weekly pattern the family chose at checkout.
  const storedSchedule = await kv.get(`payment_schedule:${payment.id}`) as { slots?: WeeklySlot[] } | null;
  const slots = slotsForPayment(plan, payment.startDate, payment.startTime, storedSchedule);
  const sessions = buildPlanSessions(plan, slots);
  const lastSessionDate = sessions[sessions.length - 1].date;

  // initiate-plan already rejected this slot once if it was taken, but two
  // parents can race between then and here (both pay for the same open
  // slot within the same few minutes). Payment has already been captured
  // by Flutterwave at this point, so we still create the sessions — pulling
  // them back would mean a refund, not just a 409 — but we flag it loudly
  // so admin can manually resolve the double-booking with the tutor.
  const raceConflictDate = await findBookingConflict(payment.tutorId, sessions);
  if (raceConflictDate) {
    console.error(`confirmPlanPayment: tutor ${payment.tutorId} already booked on ${raceConflictDate} — creating sessions anyway (paid), flagging for manual resolution.`);
    await logAuditEvent({
      userId: payment.userId,
      action: 'booking_conflict_after_payment',
      category: 'bookings',
      description: `Payment ${reference} was confirmed but tutor ${payment.tutorId} already has another booking on ${raceConflictDate}. Sessions were created anyway since payment succeeded — needs manual rescheduling with the tutor/family.`,
      severity: 'critical',
      metadata: { paymentId: payment.id, reference, tutorId: payment.tutorId, conflictDate: raceConflictDate, startTime: payment.startTime },
    }).catch(() => {});
    await notifyAdmins({
      type: 'system_alert',
      title: 'Double-booking after payment — needs manual resolution',
      message: `A paid plan (ref ${reference}) collided with an existing booking for tutor ${payment.tutorId} on ${raceConflictDate}. Sessions were still created since the parent already paid — please contact the tutor and family to reschedule one of them.`,
      actionUrl: '/dashboard/admin/sessions',
    }).catch(() => {});
  }

  const bookingIds: string[] = [];
  for (let i = 0; i < sessions.length; i++) {
    const bookingId = crypto.randomUUID();
    await db.createBooking({
      id: bookingId,
      paymentId: payment.id,
      planType: payment.planType,
      sessionNumber: i + 1,
      totalSessions: plan.sessions,
      tutorId: payment.tutorId,
      studentId: payment.studentId,
      userId: payment.userId,
      date: sessions[i].date,
      startTime: sessions[i].startTime,
      endTime: sessions[i].endTime,
      duration: 60,
      subject: payment.subject,
      status: 'confirmed',
      paymentStatus: 'paid',
    });
    bookingIds.push(bookingId);
  }

  // Payment (and chat access) runs for the plan's weeks — or to the last
  // session, if the second weekly slot pushes that a few days later.
  const expiryDate = [addDays(payment.startDate, plan.weeks * 7), lastSessionDate].sort().pop()!;
  const paymentExpiresAt = new Date(expiryDate + 'T23:59:59+01:00');

  // Mark payment confirmed
  await db.updatePayment(payment.id, {
    status: 'successful',
    bookingIds,
    confirmedAt: new Date().toISOString(),
    paymentExpiresAt: paymentExpiresAt.toISOString(),
  });

  // Credit tutor (80%)
  const tutorAmount = payment.amount * 0.8;
  await db.incrementTutorBalance(payment.tutorId, tutorAmount);

  // Notify tutor (in-app)
  await db.createNotification({
    userId: payment.tutorId,
    type: 'payment_received',
    title: 'New Plan Booking',
    message: `You have a new ${plan.name} booking — ${plan.sessions} sessions starting ${payment.startDate}. Expected earnings: ₦${tutorAmount.toLocaleString()}.`,
  });

  // ── Session room ───────────────────────────────────────────────────────────
  // One Daily.co room for the whole plan (all weekly sessions reuse it, same
  // as the old shared-link behaviour) — private, cloud recording enabled.
  // Recording itself is triggered per-join via a meeting token (see
  // daily-video-routes.tsx's join-token endpoint), not here. Falls back to
  // Jitsi (no account needed, but not recorded) only if Daily's API is
  // unreachable, so a booking is never left with no room at all.
  const roomExpiresAt = new Date(addDays(expiryDate, 3) + 'T23:59:59+01:00');
  let meetLink = await createDailyRoom(payment.id, roomExpiresAt).catch((e: any) => {
    console.warn('Daily room creation failed (non-fatal, falling back to Jitsi):', e.message);
    return null;
  });
  let recordedSessions = true;
  if (!meetLink) {
    recordedSessions = false;
    // Backup order: Google Meet on the platform's own Workspace account
    // (see google-meet.tsx), then Jitsi as the account-free last resort.
    // The old Jitsi URL had literal spaces in it ("Knowledge Fons Academy-…"),
    // which isn't a valid link.
    const meetBackup = isGoogleMeetConfigured() ? await createGoogleMeetSpace() : null;
    const provider = meetBackup ? 'Google Meet' : 'Jitsi';
    meetLink = meetBackup ?? jitsiFallbackLink(payment.reference.replace('TNP_', ''));
    console.warn(`Daily unavailable — using ${provider} backup room for payment ${payment.id}`);
    await logAuditEvent({
      userId: payment.tutorId,
      action: 'session_room_fallback_unrecorded',
      category: 'bookings',
      description: `Daily.co room creation failed for payment ${payment.id} — sessions use a ${provider} backup room instead (not recorded).`,
      severity: 'warning',
      metadata: { paymentId: payment.id, provider },
    });
  }

  // Stamp meet link on all booking rows
  await db.updateBookingsMeetLink(bookingIds, meetLink);
  console.log(`Meet link set for payment ${payment.id} (recorded: ${recordedSessions}):`, meetLink);

  // Every email and calendar invite links to the app's lesson page, not the
  // raw room URL: Daily rooms are private and need a per-person token, so a
  // bare room link from an email or calendar lands on "not allowed to join".
  // The lesson page resolves whichever lesson in this plan is on now/next,
  // so one link works for every session in the series.
  const lessonLink = lessonJoinUrl(bookingIds[0]);
  const scheduleLabel = describeWeeklySlots(slots, plan.sessions);
  const eventSummary = `${payment.subject || 'Tutoring'} lesson — Knowledge Fons Academy`;
  const eventDescription =
    `${plan.name} (${plan.sessions} session${plan.sessions > 1 ? 's' : ''}).\n\n` +
    `Join your lesson: ${lessonLink}\n` +
    `Sign in with your Knowledge Fons Academy account and the classroom opens. It opens 30 minutes before each lesson.`;
  // One series per weekly slot, each with its own day/time.
  const series = slots.map((slot) => {
    const mine = sessions.filter((s) => s.startTime === slot.time && ((Date.parse(s.date) - Date.parse(slot.date)) / 86_400_000) % 7 === 0);
    return { startDate: slot.date, startTime: slot.time, endTime: mine[0]?.endTime ?? sessions[0].endTime, count: mine.length };
  }).filter((s) => s.count > 0);

  // ── Calendar invite (.ics) — no OAuth, works with any calendar app ────────
  let calendarLink: string | null = null;
  try {
    const icsContent = buildIcsContent({
      uid: `plan-${payment.id}`,
      summary: eventSummary,
      description: eventDescription,
      location: lessonLink,
      series,
    });
    calendarLink = await createCalendarDownloadLink(icsContent);
  } catch (icsErr: any) {
    console.warn('Calendar invite (.ics) creation skipped (non-fatal):', icsErr.message);
  }

  // ── Google Calendar sync (optional) ────────────────────────────────────────
  // Only for tutors who've explicitly connected their own Google Calendar —
  // everyone else already got the .ics invite above, which needs no account
  // at all. One recurring event per weekly slot, matching the .ics.
  try {
    const hasGoogleCalendar = await kv.get(`google_calendar_tokens:${payment.tutorId}`);
    if (hasGoogleCalendar) {
      for (const s of series) {
        const result = await createGoogleCalendarEvent(payment.tutorId, {
          summary: eventSummary,
          description: eventDescription,
          startDateTime: `${s.startDate}T${s.startTime}:00`,
          endDateTime: `${s.startDate}T${s.endTime}:00`,
          location: lessonLink,
          recurrenceRule: s.count > 1 ? buildWeeklyRRule(s.count) : undefined,
          // createGoogleCalendarEvent adds a Google Meet link by default. The
          // event already carries the real join link, so a second, unrelated
          // Meet link on the tutor's calendar would just compete with it.
          addMeet: false,
        });
        if (!result.success) {
          console.warn(`Google Calendar sync skipped for tutor ${payment.tutorId} (non-fatal):`, result.error);
        }
      }
    }
  } catch (gcalErr: any) {
    console.warn('Google Calendar sync skipped (non-fatal):', gcalErr.message);
  }

  // ── Send professional emails (non-fatal) ───────────────────────────────────
  try {
    // Name resolution: DB → KV user: → KV child: (children are never in the DB)
    const resolveProfile = async (id: string, isStudent = false): Promise<any> => {
      const dbProfile = await db.getProfile(id).catch(() => null);
      if (dbProfile) return dbProfile;
      const kvUser = await kv.get(`user:${id}`) as any;
      if (kvUser) return kvUser;
      if (isStudent) {
        const kvChild = await kv.get(`child:${id}`) as any;
        if (kvChild) return kvChild;
      }
      return null;
    };

    const resolveName = (p: any, fallback: string): string =>
      p?.fullName || p?.full_name || p?.name ||
      (p?.firstName ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null) ||
      fallback;

    const [parentProfile, tutorProfile, studentProfile] = await Promise.all([
      resolveProfile(payment.userId),
      resolveProfile(payment.tutorId),
      resolveProfile(payment.studentId, true),
    ]);

    const parentName  = resolveName(parentProfile,  'Parent');
    const tutorName   = resolveName(tutorProfile,   'Your Tutor');
    const studentName = resolveName(studentProfile, 'Your Student');
    const parentEmail = parentProfile?.email;
    const tutorEmail  = tutorProfile?.email;

    const subjectLabel = payment.subject || 'General Tutoring';
    const formattedAmount = `₦${payment.amount.toLocaleString()}`;
    const tutorEarnings   = `₦${tutorAmount.toLocaleString()}`;
    const dashboardLink   = 'https://app.knowledgefonsacademy.com/dashboard';

    // Format start date nicely — e.g. "Monday, 21 April 2026"
    const startDateObj = new Date(sessions[0].date + 'T12:00:00');
    const formattedStartDate = startDateObj.toLocaleDateString('en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    });

    // "4:00 PM" for a single session; "Tuesdays at 4:00 PM and Thursdays
    // at 6:00 PM" for a weekly plan — the full pattern the family chose.
    const formattedTime = scheduleLabel;

    // Email parent — sendEmail never throws on a provider-side failure (it
    // returns {success:false, error}), so the result is checked explicitly
    // rather than assumed from "no exception was thrown".
    let parentEmailSent: boolean | null = null;
    if (parentEmail) {
      const parentTemplate = emailTemplates.planBookingConfirmationParent(
        parentName,
        studentName,
        tutorName,
        plan.name,
        plan.sessions,
        subjectLabel,
        formattedStartDate,
        formattedTime,
        lessonLink,
        dashboardLink,
        payment.reference,
        formattedAmount,
        calendarLink,
      );
      const result = await sendEmail({ to: parentEmail, ...parentTemplate });
      parentEmailSent = result.success;
      if (!result.success) {
        await logAuditEvent({
          userId: payment.userId,
          action: 'booking_confirmation_email_failed',
          category: 'bookings',
          description: `Paid booking confirmed (${payment.reference}), but the confirmation email to the parent (${parentEmail}) failed to send: ${result.error || 'unknown error'}`,
          severity: 'warning',
          metadata: { paymentId: payment.id, reference: payment.reference, recipient: parentEmail, error: result.error },
        });
      }
    }

    // Email tutor
    let tutorEmailSent: boolean | null = null;
    if (tutorEmail) {
      const tutorTemplate = emailTemplates.planBookingNotificationTutor(
        tutorName,
        parentName,
        studentName,
        plan.name,
        plan.sessions,
        subjectLabel,
        formattedStartDate,
        formattedTime,
        lessonLink,
        dashboardLink,
        tutorEarnings,
        calendarLink,
      );
      const result = await sendEmail({ to: tutorEmail, ...tutorTemplate });
      tutorEmailSent = result.success;
      if (!result.success) {
        await logAuditEvent({
          userId: payment.tutorId,
          action: 'booking_confirmation_email_failed',
          category: 'bookings',
          description: `Paid booking confirmed (${payment.reference}), but the notification email to the tutor (${tutorEmail}) failed to send: ${result.error || 'unknown error'}`,
          severity: 'warning',
          metadata: { paymentId: payment.id, reference: payment.reference, recipient: tutorEmail, error: result.error },
        });
      }
    }

    // A successful paid booking previously left no trace an admin could
    // ever see — not in the Audit Log, not as a notification, nothing. This
    // is the one record of every real paid booking, and reports whether the
    // parent/tutor actually got told, since that's exactly what silently
    // fails otherwise.
    await logAuditEvent({
      userId: payment.userId,
      action: 'plan_payment_confirmed',
      category: 'bookings',
      description: `${parentName} paid ${formattedAmount} for ${plan.sessions} session(s) with ${tutorName} (${plan.name}, ref ${payment.reference}).`,
      severity: 'info',
      metadata: {
        paymentId: payment.id,
        reference: payment.reference,
        tutorId: payment.tutorId,
        studentId: payment.studentId,
        amount: payment.amount,
        sessionsCreated: bookingIds.length,
        parentEmailSent,
        tutorEmailSent,
      },
    });

    await notifyAdmins({
      type: 'payment_received',
      title: 'New paid booking',
      message: `${parentName} paid ${formattedAmount} for ${plan.sessions} session(s) with ${tutorName}.`,
      description: `${plan.name} — ${subjectLabel}, starting ${formattedStartDate} at ${formattedTime}. Ref ${payment.reference}.`,
      actionUrl: '/dashboard/admin/sessions',
      metadata: { paymentId: payment.id, reference: payment.reference, tutorId: payment.tutorId, studentId: payment.studentId },
    }).catch((e) => console.error('notifyAdmins (plan payment) failed:', e));

    const adminEmail = Deno.env.get('ADMIN_EMAIL') || 'contact@knowledgefonsacademy.com';
    const adminTpl = emailTemplates.adminPlanBookingAlert(
      parentName,
      studentName,
      tutorName,
      plan.name,
      plan.sessions,
      subjectLabel,
      formattedStartDate,
      formattedTime,
      formattedAmount,
      payment.reference,
      parentEmailSent,
      tutorEmailSent,
      `${dashboardLink.replace(/\/dashboard$/, '')}/dashboard/admin/sessions`,
    );
    await sendEmail({ to: adminEmail, subject: adminTpl.subject, html: adminTpl.html }).catch((err) =>
      console.error('Error sending admin plan-booking alert email:', err),
    );
  } catch (emailErr: any) {
    // Non-fatal — bookings are confirmed; email failure must not roll anything back
    console.error('Post-booking email error (non-fatal):', emailErr.message);
    await logAuditEvent({
      userId: payment.userId,
      action: 'booking_notification_error',
      category: 'bookings',
      description: `Paid booking confirmed (${payment.reference}), but something went wrong while sending confirmation emails: ${emailErr.message}`,
      severity: 'warning',
      metadata: { paymentId: payment.id, reference: payment.reference, error: emailErr.message },
    }).catch(() => {});
  }

  // ── Auto-generate invoice (non-fatal) ─────────────────────────────────────
  try {
    const [parentProfile, tutorProfile] = await Promise.all([
      db.getProfile(payment.userId),
      db.getProfile(payment.tutorId),
    ]);
    const resolvedTutorName =
      tutorProfile?.fullName || tutorProfile?.full_name || tutorProfile?.name || 'Tutor';
    const resolvedParentName =
      parentProfile?.fullName || parentProfile?.full_name || parentProfile?.name || 'Parent';
    const parentEmail = parentProfile?.email || '';

    const now = new Date().toISOString();
    const invoiceTimestamp = Date.now().toString().slice(-8);
    const invoiceRandom = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    const invoiceNumber = `INV-${invoiceTimestamp}-${invoiceRandom}`;
    const invoiceId = crypto.randomUUID();

    const invoice = {
      id: invoiceId,
      invoiceNumber,
      paymentId: payment.id,
      paymentReference: payment.reference,
      // Parties
      parentId: payment.userId,
      studentId: payment.studentId,
      tutorId: payment.tutorId,
      tutorName: resolvedTutorName,
      studentName: payment.studentName || '',
      userName: resolvedParentName,
      userEmail: parentEmail,
      subject: payment.subject || 'General Tutoring',
      // Line items
      items: [{
        description: `${plan.name} — ${payment.subject || 'Tutoring'} with ${resolvedTutorName} (${plan.sessions} session${plan.sessions > 1 ? 's' : ''})`,
        quantity: plan.sessions,
        unitPrice: Math.round(payment.amount / plan.sessions),
        total: payment.amount,
      }],
      // Amounts
      subtotal: payment.amount,
      vatRate: 0,
      vatAmount: 0,
      discounts: [],
      totalDiscounts: 0,
      total: payment.amount,
      currency: 'NGN',
      currencySymbol: '₦',
      // Payment
      paymentMethod: 'Card (Flutterwave)',
      // Status & dates
      status: 'paid',
      issueDate: now,
      dueDate: now,
      paidDate: now,
      createdAt: now,
      issuedBy: 'Knowledge Fons Academy Platform',
    };

    await kv.set(`invoice:${invoiceId}`, invoice);
    // Map each booking to this invoice
    for (const bId of bookingIds) {
      await kv.set(`booking_invoice:${bId}`, invoiceId);
    }
    // Map payment to invoice
    await kv.set(`payment_invoice:${payment.id}`, invoiceId);
    // Append to parent's invoice list (idempotent)
    const userInvoices: string[] = (await kv.get(`user_invoices:${payment.userId}`)) || [];
    if (!userInvoices.includes(invoiceId)) {
      userInvoices.push(invoiceId);
      await kv.set(`user_invoices:${payment.userId}`, userInvoices);
    }
    console.log(`Invoice auto-created: ${invoiceNumber} for payment ${payment.id}`);
  } catch (invoiceErr: any) {
    console.error('Invoice auto-creation error (non-fatal):', invoiceErr.message);
  }

  // ── Auto-create parent ↔ tutor conversation (non-fatal) ───────────────────
  try {
    const [parentProfile, tutorProfile] = await Promise.all([
      db.getProfile(payment.userId),
      db.getProfile(payment.tutorId),
    ]);
    const resolvedTutorName =
      tutorProfile?.fullName || tutorProfile?.full_name || tutorProfile?.name || 'Tutor';
    const resolvedParentName =
      parentProfile?.fullName || parentProfile?.full_name || parentProfile?.name || 'Parent';

    const sortedIds = [payment.userId, payment.tutorId].sort();
    const conversationId = `conversation:${sortedIds[0]}:${sortedIds[1]}`;
    const existing = await kv.get(conversationId);
    if (!existing) {
      await kv.set(conversationId, {
        id: conversationId,
        participants: sortedIds,
        participantRoles: {
          [payment.userId]: 'parent',
          [payment.tutorId]: 'tutor',
        },
        participantNames: {
          [payment.userId]: resolvedParentName,
          [payment.tutorId]: resolvedTutorName,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      console.log(`Conversation auto-created between parent ${payment.userId} and tutor ${payment.tutorId}`);
    }
  } catch (convErr: any) {
    console.error('Conversation auto-creation error (non-fatal):', convErr.message);
  }

  return { sessionsCreated: bookingIds.length, bookingIds, paymentId: payment.id };
}

// ─── Plan-based payment: confirm (client-side call) ───────────────────────────
// POST /payments/confirm-plan/:reference
app.post('/payments/confirm-plan/:reference', async (c: any) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const userId = await getUserIdFromToken(accessToken);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);

    const reference = c.req.param('reference');
    if (!reference || !reference.startsWith('TNP_')) {
      return c.json({ error: 'Invalid plan payment reference' }, 400);
    }

    const result = await confirmPlanPayment(reference);

    return c.json({
      success: true,
      sessionsCreated: result.sessionsCreated,
      bookingIds: result.bookingIds,
      paymentId: result.paymentId,
      message: `Payment confirmed. ${result.sessionsCreated} sessions scheduled successfully.`,
    });
  } catch (err: any) {
    console.error('Error in confirm-plan:', err);
    return c.json({ error: err.message || 'Failed to confirm plan payment' }, 500);
  }
});

// ─── Flutterwave webhook ──────────────────────────────────────────────────────
// POST /payments/webhook
//
// Flutterwave calls this URL server-to-server after every successful payment.
// This is the safety net: if the user's browser closes before confirm-plan runs,
// this ensures bookings are still created.
//
// Setup in Flutterwave dashboard:
//   Webhook URL: https://<project>.supabase.co/functions/v1/make-server-cbd74580/payments/webhook
//   Secret hash: set FLUTTERWAVE_WEBHOOK_SECRET in Supabase edge function secrets
app.post('/payments/webhook', async (c: any) => {
  try {
    // 1. Verify the request is genuinely from Flutterwave
    const secretHash = FLUTTERWAVE_WEBHOOK_SECRET;
    if (secretHash) {
      const signature = c.req.header('verif-hash');
      if (!signature || signature !== secretHash) {
        console.warn('Webhook rejected: invalid verif-hash');
        return c.json({ error: 'Unauthorized' }, 401);
      }
    } else {
      console.warn('FLUTTERWAVE_WEBHOOK_SECRET not set — webhook signature not verified');
    }

    const payload = await c.req.json() as any;
    console.log('Flutterwave webhook received:', JSON.stringify(payload));

    // 2. Only process successful plan payments (our TNP_ references)
    const status = payload?.data?.status ?? payload?.event?.data?.status;
    const txRef = payload?.data?.tx_ref ?? payload?.event?.data?.tx_ref;

    if (!txRef || !txRef.startsWith('TNP_')) {
      // Not a plan payment — ignore silently (Flutterwave sends all events)
      return c.json({ received: true });
    }

    if (status !== 'successful') {
      console.log(`Webhook: payment ${txRef} status is "${status}", skipping`);
      return c.json({ received: true });
    }

    // 3. Confirm the payment (idempotent — safe if browser already confirmed it)
    try {
      const result = await confirmPlanPayment(txRef);
      console.log(`Webhook: confirmed ${txRef} — ${result.sessionsCreated} sessions created`);
    } catch (err: any) {
      // Log but still return 200 so Flutterwave doesn't retry endlessly
      console.error(`Webhook: confirmPlanPayment failed for ${txRef}:`, err.message);
    }

    // Always return 200 — Flutterwave retries on any non-2xx response
    return c.json({ received: true });
  } catch (err: any) {
    console.error('Webhook error:', err);
    // Still return 200 to stop retries on malformed payloads
    return c.json({ received: true });
  }
});

// Get user's saved payment methods
app.get('/payments/methods', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const userId = await getUserIdFromToken(accessToken);
    if (!userId) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const paymentData = await kv.get(`payment_methods:${userId}`) as any;
    const methods = paymentData?.methods || [];

    return c.json({ methods });
  } catch (error: any) {
    console.error('Error fetching payment methods:', error);
    return c.json({ error: error.message || 'Failed to fetch payment methods' }, 500);
  }
});

// Request refund for a payment
app.post('/payments/:paymentId/refund', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const userId = await getUserIdFromToken(accessToken);
    if (!userId) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const paymentId = c.req.param('paymentId');
    const { reason } = await c.req.json() as { reason?: string };

    // Get the payment — single-session bookings live in KV, plan bookings (the
    // flow BookSessionWithPayment.tsx actually uses today) live in the DB via
    // db.createPayment(). This only ever checked KV, so every plan-based
    // payment 404'd here even though it genuinely existed — refund requests
    // have been broken for the live booking flow.
    let payment: any = await kv.get(`payment:${paymentId}`);
    let isDbPayment = false;
    if (!payment) {
      payment = await db.getPaymentById(paymentId);
      if (payment) isDbPayment = true;
    }
    if (!payment) {
      return c.json({ error: 'Payment not found' }, 404);
    }

    // Only the payer can request a refund
    if (payment.userId !== userId) {
      return c.json({ error: 'Unauthorized to refund this payment' }, 403);
    }

    // Can only refund successful or pending payments
    if (!['successful', 'pending'].includes(payment.status)) {
      return c.json({ error: `Cannot refund ${payment.status} payments` }, 400);
    }

    // A plan payment (payment.bookingIds) covers every session up front —
    // e.g. ₦195,000 for 13 sessions — but by the time someone asks for a
    // refund, some of those sessions may already have happened. Refunding
    // based on `payment.amount` (the full original charge) would refund
    // sessions that were already delivered. And `bookingIds[0]` is always
    // session #1 in date order — for an ongoing plan that's in the past,
    // so gating the refund policy on "hours until session #1" made the
    // policy see a negative number and treat every refund as "session
    // already started" (0%) even when most of the plan was still ahead.
    // Base the refund on what's actually left: sessions still `confirmed`
    // and not yet in the past, priced at the flat ₦15,000/session rate
    // (every plan is priced at exactly that per session — see
    // PAYMENT_PLANS above), gated by the soonest of THOSE sessions.
    let remainingBookings: any[] = [];
    let soonestBooking: any = null;
    if (isDbPayment) {
      const allBookings = await Promise.all((payment.bookingIds ?? []).map((id: string) => db.getBooking(id)));
      const now = Date.now();
      remainingBookings = allBookings.filter((b) =>
        b && b.status === 'confirmed' && new Date(`${b.date}T${b.endTime}+01:00`).getTime() > now
      );
      remainingBookings.sort((a, b) => `${a.date}T${a.startTime}`.localeCompare(`${b.date}T${b.startTime}`));
      soonestBooking = remainingBookings[0] ?? null;
    } else {
      soonestBooking = payment.bookingId ? await kv.get(`booking:${payment.bookingId}`) : null;
      if (soonestBooking) remainingBookings = [soonestBooking];
    }

    if (remainingBookings.length === 0) {
      return c.json({ error: 'No remaining sessions on this plan to refund — they have all already happened or been cancelled.' }, 400);
    }

    let refundPercentage = 0;
    const sessionDateTime = new Date(`${soonestBooking.date}T${soonestBooking.startTime}+01:00`);
    const hoursUntilSession = (sessionDateTime.getTime() - Date.now()) / (1000 * 60 * 60);

    if (hoursUntilSession > 24) {
      refundPercentage = 100; // Full refund if >24 hours
    } else if (hoursUntilSession > 0) {
      refundPercentage = 50; // 50% refund if <24 hours but not started
    } else {
      refundPercentage = 0; // No refund if session already started
    }

    const refundBasis = isDbPayment ? remainingBookings.length * 15000 : Number(payment.amount);
    const refundAmount = (refundBasis * refundPercentage) / 100;

    if (refundAmount === 0) {
      return c.json({ error: 'Session has already started - no refund available' }, 400);
    }

    // Create refund request
    const refundId = `${Date.now()}_${paymentId}`;
    const refund = {
      id: refundId,
      paymentId,
      userId,
      tutorId: payment.tutorId,
      isDbPayment,
      amount: refundAmount,
      refundPercentage,
      reason: reason || 'Customer requested refund',
      status: 'pending', // Can be: pending, approved, processed, rejected
      reference: payment.reference,
      // The specific still-confirmed, not-yet-happened sessions this refund
      // covers — recorded now so approval cancels exactly these later
      // rather than re-deriving "what's remaining" at a different point in
      // time (some may have since been attended).
      coveredBookingIds: isDbPayment ? remainingBookings.map((b: any) => b.id) : [],
      createdAt: new Date().toISOString(),
      requestedAt: new Date().toISOString(),
    };

    await kv.set(`refund:${refundId}`, refund);

    // Audit log. Note: this only records the *request* — there is currently
    // no admin action anywhere that approves/processes a refund via
    // Flutterwave, so a request stays status: 'pending' indefinitely. That's
    // a real functional gap, not just a logging one.
    await logAuditEvent({
      userId,
      action: 'refund_requested',
      category: 'payments',
      description: `Refund requested: ${formatNaira(refundAmount)} (${refundPercentage}%) for payment ${paymentId}. Reason: ${reason || 'Customer requested refund'}`,
      metadata: { paymentId, refundId, amount: refundAmount, refundPercentage, reason },
    });

    // Mirror refund status onto the payment record — KV only. The `payments`
    // DB table has no refund columns (no migration for it), so for DB-based
    // payments the refund:<id> record above is the source of truth for
    // status instead; writing here would just create a spurious new KV row
    // sharing the DB payment's id rather than updating anything real.
    if (!isDbPayment) {
      const updatedPayment = {
        ...payment,
        refundId,
        refundStatus: 'requested',
        refundAmount,
        refundPercentage,
        refundRequestedAt: new Date().toISOString(),
      };
      await kv.set(`payment:${paymentId}`, updatedPayment);
    }

    // Send refund confirmation email (non-fatal)
    try {
      const userProfile = (await kv.get(`user:${userId}`) as any) || await db.getProfile(userId).catch(() => null);
      const userName = userProfile?.fullName || userProfile?.name || 'Customer';
      const userEmail = userProfile?.email;

      if (userEmail) {
        const dashboardBase = Deno.env.get('FRONTEND_URL') || Deno.env.get('VITE_APP_URL') || 'https://app.knowledgefonsacademy.com';
        const sessionDate = soonestBooking?.date
          ? new Date(`${soonestBooking.date}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
          : '';
        const tpl = emailTemplates.refundRequested(
          userName,
          formatNaira(refundAmount),
          refundPercentage,
          payment.reference || refundId,
          sessionDate,
          `${dashboardBase}/dashboard`,
        );
        await sendEmail({ to: userEmail, ...tpl }).catch((e) => console.warn('refund email:', e));
      }
    } catch (e) {
      console.warn('Refund notification email (non-fatal):', e);
    }

    return c.json({
      success: true,
      refund,
      message: `Refund request submitted. You will receive ${refundPercentage}% of your payment (${formatNaira(refundAmount)}).`,
    });
  } catch (error: any) {
    console.error('Error processing refund request:', error);
    return c.json({ error: error.message || 'Failed to process refund request' }, 500);
  }
});

// List refund requests (admin only) — optionally filter by ?status=pending
app.get('/admin/refunds', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const user = await getUserFromToken(accessToken);
    if (!user || user.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }

    const statusFilter = c.req.query('status');
    const allRefunds = await kv.getByPrefix('refund:');
    const filtered = statusFilter ? allRefunds.filter((r: any) => r.status === statusFilter) : allRefunds;

    const enriched = await Promise.all(filtered.map(async (r: any) => {
      const requester = (await kv.get(`user:${r.userId}`) as any) || await db.getProfile(r.userId).catch(() => null);
      const userName = requester?.fullName || requester?.name ||
        (requester?.firstName ? `${requester.firstName} ${requester.lastName || ''}`.trim() : null) ||
        requester?.email || 'Unknown';
      return { ...r, userName, userEmail: requester?.email || null };
    }));

    enriched.sort((a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime());

    return c.json({ refunds: enriched });
  } catch (error: any) {
    console.error('Error listing refunds:', error);
    return c.json({ error: error.message || 'Internal server error' }, 500);
  }
});

// Approve or reject a refund request (admin only). Approval re-verifies the
// original transaction with Flutterwave to get its current numeric id (not
// reliably stored at request time, especially for DB-based/plan payments)
// and issues the refund through their API — this is the step that was
// entirely missing: requests could be created but never actually completed.
app.post('/admin/refunds/:refundId/process', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const admin = await getUserFromToken(accessToken);
    if (!admin || admin.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }
    const adminId = admin.userId || admin.id;

    const refundId = c.req.param('refundId');
    const { action, note } = await c.req.json() as { action?: string; note?: string };
    if (action !== 'approve' && action !== 'reject') {
      return c.json({ error: 'action must be "approve" or "reject"' }, 400);
    }

    const refund = await kv.get(`refund:${refundId}`) as any;
    if (!refund) return c.json({ error: 'Refund request not found' }, 404);
    if (refund.status !== 'pending') {
      return c.json({ error: `Refund is already ${refund.status}` }, 400);
    }

    const requester = (await kv.get(`user:${refund.userId}`) as any) || await db.getProfile(refund.userId).catch(() => null);
    const userName = requester?.fullName || requester?.name || 'Customer';
    const userEmail = requester?.email;
    const dashboardBase = Deno.env.get('FRONTEND_URL') || Deno.env.get('VITE_APP_URL') || 'https://app.knowledgefonsacademy.com';

    if (action === 'reject') {
      refund.status = 'rejected';
      refund.rejectedAt = new Date().toISOString();
      refund.rejectedBy = adminId;
      refund.adminNote = note || '';
      await kv.set(`refund:${refundId}`, refund);

      await logAuditEvent({
        userId: refund.userId,
        adminId,
        action: 'refund_rejected',
        category: 'payments',
        description: `Refund request rejected for payment ${refund.paymentId} (${formatNaira(refund.amount)}).${note ? ` Note: ${note}` : ''}`,
        metadata: { refundId, paymentId: refund.paymentId, amount: refund.amount, note },
      });

      if (userEmail) {
        const tpl = emailTemplates.refundRejected(
          userName,
          formatNaira(refund.amount),
          refund.reference || refundId,
          note || '',
          `${dashboardBase}/dashboard`,
        );
        await sendEmail({ to: userEmail, ...tpl }).catch((e) => console.warn('refund rejection email:', e));
      }

      return c.json({ success: true, refund });
    }

    // action === 'approve'
    if (!FLUTTERWAVE_SECRET_KEY) return c.json({ error: 'Payment not configured yet' }, 503);
    if (!refund.reference) {
      return c.json({ error: 'Refund has no payment reference on file — cannot verify with Flutterwave' }, 400);
    }

    const verifyRes = await fetch(
      `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${refund.reference}`,
      { headers: { 'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}` } },
    );
    const verifyData = await verifyRes.json() as { status: string; message?: string; data?: { id: number } };
    if (verifyData.status !== 'success' || !verifyData.data?.id) {
      return c.json({ error: 'Could not verify the original transaction with Flutterwave', details: verifyData.message }, 502);
    }
    const flutterwaveTransactionId = verifyData.data.id;

    const refundRes = await fetch(
      `https://api.flutterwave.com/v3/transactions/${flutterwaveTransactionId}/refund`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${FLUTTERWAVE_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: refund.amount,
          comments: note || refund.reason || 'Refund approved by admin',
        }),
      },
    );
    const refundData = await refundRes.json() as { status: string; message?: string; data?: unknown };

    if (refundData.status !== 'success') {
      refund.status = 'failed';
      refund.failedAt = new Date().toISOString();
      refund.failureReason = refundData.message || 'Flutterwave refund failed';
      await kv.set(`refund:${refundId}`, refund);

      await logAuditEvent({
        userId: refund.userId,
        adminId,
        action: 'refund_failed',
        category: 'payments',
        description: `Refund attempt failed for payment ${refund.paymentId}: ${refund.failureReason}`,
        severity: 'critical',
        metadata: { refundId, paymentId: refund.paymentId, amount: refund.amount, flutterwaveTransactionId, error: refundData.message },
      });

      return c.json({ success: false, error: 'Flutterwave refund failed', details: refundData.message }, 502);
    }

    refund.status = 'processed';
    refund.processedAt = new Date().toISOString();
    refund.processedBy = adminId;
    refund.flutterwaveRefundResponse = refundData.data;
    await kv.set(`refund:${refundId}`, refund);

    // Cancel whatever sessions this refund actually covers. A refund being
    // *processed* never did this before — a refunded session stayed
    // 'confirmed', so it could still occupy the tutor's calendar and still
    // be marked attended and paid out even though the parent already got
    // their money back. Already-cancelled bookings (e.g. the single-session
    // cancel flow, which cancels immediately rather than waiting on this
    // approval step) are skipped — this is just a safety net for coverage
    // this refund record claims but that hasn't been reflected yet.
    for (const coveredId of (refund.coveredBookingIds ?? [])) {
      const coveredBooking = await db.getBooking(coveredId).catch(() => null);
      if (coveredBooking && coveredBooking.status === 'confirmed') {
        await db.updateBookingStatus(coveredId, 'cancelled').catch((e: any) =>
          console.warn(`Failed to cancel booking ${coveredId} after refund ${refundId} (non-fatal):`, e.message)
        );
      }
    }

    // Mirror onto the KV payment record when that's where it lives (see the
    // request handler above for why DB-based payments skip this).
    const kvPayment = await kv.get(`payment:${refund.paymentId}`) as any;
    if (kvPayment) {
      kvPayment.refundStatus = 'processed';
      kvPayment.status = 'refunded';
      await kv.set(`payment:${refund.paymentId}`, kvPayment);
    }

    // DB-based (plan) payments never had their status flipped on refund —
    // they kept counting as revenue in dashboard-stats forever. The `payments`
    // table already has a status column; no migration needed.
    if (refund.isDbPayment) {
      await db.updatePayment(refund.paymentId, { status: 'refunded' }).catch((e: any) =>
        console.warn('Failed to flip DB payment status to refunded (non-fatal):', e.message)
      );
    }

    // Claw back the tutor's share of the refunded amount from their balance —
    // pending first, then available. Whatever can't be recovered that way
    // (already reserved for/paid out in a completed payout) is flagged for
    // manual admin review rather than silently written off or left untouched.
    let clawback: { deductedFromPending: number; deductedFromAvailable: number; shortfall: number } | null = null;
    if (refund.tutorId) {
      const tutorShare = refund.amount * 0.8;
      try {
        clawback = await db.deductTutorBalanceForRefund(refund.tutorId, tutorShare);
      } catch (e: any) {
        console.warn('Tutor balance clawback failed (non-fatal, flagging for review):', e.message);
        clawback = { deductedFromPending: 0, deductedFromAvailable: 0, shortfall: tutorShare };
      }

      if (clawback.shortfall > 0) {
        const reviewId = `${refund.tutorId}:${Date.now()}`;
        await kv.set(`balance_review:${reviewId}`, {
          id: reviewId,
          tutorId: refund.tutorId,
          refundId,
          paymentId: refund.paymentId,
          shortfallAmount: clawback.shortfall,
          reason: `Refund of ${formatNaira(refund.amount)} processed, but only ${formatNaira(clawback.deductedFromPending + clawback.deductedFromAvailable)} of the tutor's ${formatNaira(tutorShare)} share could be recovered from pending/available balance. The remaining ${formatNaira(clawback.shortfall)} may already have been paid out to the tutor's bank account.`,
          status: 'open',
          createdAt: new Date().toISOString(),
        });

        await logAuditEvent({
          userId: refund.tutorId,
          adminId,
          action: 'tutor_balance_clawback_shortfall',
          category: 'payments',
          description: `Refund clawback shortfall of ${formatNaira(clawback.shortfall)} for tutor ${refund.tutorId} (payment ${refund.paymentId}) — flagged for manual review, funds may already be paid out.`,
          severity: 'critical',
          metadata: { refundId, paymentId: refund.paymentId, tutorId: refund.tutorId, shortfall: clawback.shortfall, reviewId },
        });
      }
    }

    await logAuditEvent({
      userId: refund.userId,
      adminId,
      action: 'refund_processed',
      category: 'payments',
      description: `Refund of ${formatNaira(refund.amount)} processed via Flutterwave for payment ${refund.paymentId}`,
      metadata: { refundId, paymentId: refund.paymentId, amount: refund.amount, flutterwaveTransactionId, tutorClawback: clawback },
    });

    if (userEmail) {
      const tpl = emailTemplates.refundProcessed(
        userName,
        formatNaira(refund.amount),
        refund.reference || refundId,
        `${dashboardBase}/dashboard`,
      );
      await sendEmail({ to: userEmail, ...tpl }).catch((e) => console.warn('refund processed email:', e));
    }

    return c.json({ success: true, refund });
  } catch (error: any) {
    console.error('Error processing refund action:', error);
    return c.json({ error: error.message || 'Failed to process refund' }, 500);
  }
});

// List tutor balance clawback shortfalls flagged for manual review — created
// when a refund is approved but a tutor's balance couldn't fully absorb the
// clawback (the remainder may already be sitting in their bank account).
app.get('/admin/balance-reviews', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const admin = await getUserFromToken(accessToken);
    if (!admin || admin.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }

    const statusFilter = c.req.query('status'); // 'open' | 'resolved' | undefined (all)
    const all = await kv.getByPrefix('balance_review:');
    const filtered = statusFilter ? all.filter((r: any) => r.status === statusFilter) : all;
    filtered.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    // Enrich with tutor display name/email
    const enriched = await Promise.all(filtered.map(async (r: any) => {
      const tutor = (await kv.get(`user:${r.tutorId}`) as any) || await db.getProfile(r.tutorId).catch(() => null);
      return { ...r, tutorName: tutor?.fullName || tutor?.name || 'Unknown', tutorEmail: tutor?.email };
    }));

    return c.json({ reviews: enriched });
  } catch (error: any) {
    console.error('Error fetching balance reviews:', error);
    return c.json({ error: error.message || 'Failed to fetch balance reviews' }, 500);
  }
});

// Mark a balance-review flag resolved — e.g. after manually deducting the
// shortfall from the tutor's next payout, or after confirming it should be
// written off.
app.post('/admin/balance-reviews/:reviewId/resolve', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const admin = await getUserFromToken(accessToken);
    if (!admin || admin.role !== 'admin') {
      return c.json({ error: 'Unauthorized - Admins only' }, 403);
    }
    const adminId = admin.userId || admin.id;

    const reviewId = c.req.param('reviewId');
    const { note } = await c.req.json().catch(() => ({ note: undefined })) as { note?: string };

    const review = await kv.get(`balance_review:${reviewId}`) as any;
    if (!review) return c.json({ error: 'Review not found' }, 404);
    if (review.status === 'resolved') return c.json({ error: 'Already resolved' }, 400);

    review.status = 'resolved';
    review.resolvedAt = new Date().toISOString();
    review.resolvedBy = adminId;
    review.resolutionNote = note || '';
    await kv.set(`balance_review:${reviewId}`, review);

    await logAuditEvent({
      userId: review.tutorId,
      adminId,
      action: 'balance_review_resolved',
      category: 'payments',
      description: `Balance clawback shortfall of ${formatNaira(review.shortfallAmount)} for tutor ${review.tutorId} marked resolved.${note ? ` Note: ${note}` : ''}`,
      metadata: { reviewId, tutorId: review.tutorId, shortfallAmount: review.shortfallAmount, note },
    });

    return c.json({ success: true, review });
  } catch (error: any) {
    console.error('Error resolving balance review:', error);
    return c.json({ error: error.message || 'Failed to resolve balance review' }, 500);
  }
});

// Helper to format amount in Naira. Amounts throughout this codebase are
// stored in major units (Naira), not kobo — see src/utils/currency.ts:
// "Flutterwave uses direct Naira amounts". This used to divide by 100,
// silently under-displaying every amount it formatted by 100x (the
// refund-requested email, and this file's payout audit-log entries).
function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export { releaseMaturedEarnings, processSessionAttendance };
export default app;
