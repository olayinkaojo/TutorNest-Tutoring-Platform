import { useEffect, useState } from 'react';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from './ui/card';

import { Badge } from './ui/badge';
import { Alert, AlertDescription } from './ui/alert';
import { Check, Calendar, Clock, TrendingUp, Loader2, AlertCircle, CheckCircle, ArrowLeft } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { formatRawTimeWAT, WAT_TIMEZONE } from '../utils/timezone';
import { trackPurchase } from '../utils/analytics';

// ─── Fixed plan definitions ────────────────────────────────────────────────
// Mirror of PAYMENT_PLANS in payment-routes.tsx (the server is the source of
// truth for price — this list only drives the cards). Every plan is the same
// ₦15,000 per session; monthly plans were added from parent feedback so a
// family can pay month by month instead of a whole term up front.
type Billing = 'once' | 'monthly' | 'term';
const PLANS = [
  {
    id: 'trial',
    planType: 'trial' as const,
    name: 'Trial Session',
    description: 'Try one session before committing to a plan.',
    price: 15_000,
    sessions: 1,
    sessionsPerWeek: 1,
    weeks: 1,
    billing: 'once' as Billing,
  },
  {
    id: 'once_weekly_monthly',
    planType: 'once_weekly_monthly' as const,
    name: 'Once a Week · Monthly',
    description: '1 session per week, paid one month (4 weeks) at a time.',
    price: 60_000,
    sessions: 4,
    sessionsPerWeek: 1,
    weeks: 4,
    billing: 'monthly' as Billing,
  },
  {
    id: 'twice_weekly_monthly',
    planType: 'twice_weekly_monthly' as const,
    name: 'Twice a Week · Monthly',
    description: '2 sessions per week, paid one month (4 weeks) at a time.',
    price: 120_000,
    sessions: 8,
    sessionsPerWeek: 2,
    weeks: 4,
    billing: 'monthly' as Billing,
  },
  {
    id: 'once_weekly',
    planType: 'once_weekly' as const,
    name: 'Once a Week · Term',
    description: '1 session per week for a full 13-week term.',
    price: 195_000,
    sessions: 13,
    sessionsPerWeek: 1,
    weeks: 13,
    billing: 'term' as Billing,
  },
  {
    id: 'twice_weekly',
    planType: 'twice_weekly' as const,
    name: 'Twice a Week · Term',
    description: '2 sessions per week for a full 13-week term.',
    price: 390_000,
    sessions: 26,
    sessionsPerWeek: 2,
    weeks: 13,
    billing: 'term' as Billing,
  },
];

interface BookSessionWithPaymentProps {
  session: any;
  tutorId: string;
  tutorName: string;
  studentId: string;
  studentName: string;
  subject?: string;
  startDate: string;   // YYYY-MM-DD
  startTime: string;   // HH:MM
  onSuccess?: (sessionsCreated: number) => void;
  onCancel?: () => void;
}

function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG')}`;
}

type Plan = typeof PLANS[number];
interface SecondSlot { date: string; time: string }

// Plain YYYY-MM-DD arithmetic at noon UTC — never shifts a day in WAT.
function addDays(date: string, days: number): string {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function weekdayName(date: string, style: 'long' | 'short' = 'long'): string {
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: style, timeZone: 'UTC' });
}
function fmt12(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}
function shortDate(date: string): string {
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export function BookSessionWithPayment({
  session,
  tutorId,
  tutorName,
  studentId,
  studentName,
  subject,
  startDate,
  startTime,
  onSuccess,
  onCancel,
}: BookSessionWithPaymentProps) {
  const [processing, setProcessing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<{ sessions: number; planName: string } | null>(null);
  const [showPlans, setShowPlans] = useState(false);

  // Twice-weekly plans: the family picks the second weekly lesson (day +
  // time) from the tutor's real availability before paying. It used to be
  // set automatically to "3 days after the first, same time".
  const [pendingPlan, setPendingPlan] = useState<Plan | null>(null);
  const [secondDate, setSecondDate] = useState<string>('');
  const [secondTime, setSecondTime] = useState<string>('');
  const [secondSlots, setSecondSlots] = useState<string[]>([]);
  const [loadingSecond, setLoadingSecond] = useState(false);
  const [secondError, setSecondError] = useState('');
  const [bookedSchedule, setBookedSchedule] = useState<string>('');

  const firstWeekday = weekdayName(startDate);
  const dayOptions = [1, 2, 3, 4, 5, 6].map((offset) => addDays(startDate, offset));

  useEffect(() => {
    if (!pendingPlan || !secondDate) return;
    let cancelled = false;
    setLoadingSecond(true);
    setSecondError('');
    setSecondSlots([]);
    setSecondTime('');
    (async () => {
      try {
        const res = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-cbd74580/tutors/${tutorId}/availability?date=${secondDate}&studentId=${studentId}`,
          { headers: { Authorization: `Bearer ${session.access_token}` } },
        );
        if (!res.ok) throw new Error();
        const data = await res.json();
        const times = (Array.isArray(data.slots) ? data.slots : [])
          .filter((sl: any) => sl.available && !sl.blocked)
          .map((sl: any) => sl.time as string);
        if (!cancelled) setSecondSlots(times);
      } catch {
        if (!cancelled) setSecondError('Couldn’t load the tutor’s times for that day. Please try again.');
      } finally {
        if (!cancelled) setLoadingSecond(false);
      }
    })();
    return () => { cancelled = true; };
  }, [pendingPlan, secondDate, tutorId, studentId, session.access_token]);

  const describeSchedule = (plan: Plan, second?: SecondSlot): string => {
    if (plan.sessions === 1) return '';
    const first = `${weekdayName(startDate)}s at ${fmt12(startTime)}`;
    return second ? `${first} and ${weekdayName(second.date)}s at ${fmt12(second.time)}` : first;
  };

  useEffect(() => {
    const frame = requestAnimationFrame(() => setShowPlans(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const confirmPayment = async (reference: string, planName: string, plan?: typeof PLANS[number]) => {
    const confirmRes = await fetch(
      `https://${projectId}.supabase.co/functions/v1/make-server-cbd74580/payments/confirm-plan/${reference}`,
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      }
    );

    let confirmData: any;
    const rawConfirm = await confirmRes.text();
    try {
      confirmData = JSON.parse(rawConfirm);
    } catch {
      throw new Error('Payment received but session creation failed. Please contact support with reference: ' + reference);
    }

    if (!confirmRes.ok || !confirmData.success) {
      throw new Error(confirmData.error || 'Sessions could not be created after payment');
    }

    if (plan) {
      trackPurchase({ transactionId: reference, value: plan.price, itemId: plan.planType, itemName: plan.name, category: 'lessons' });
    }
    setSuccess({ sessions: confirmData.sessionsCreated, planName });
  };

  const handleSelectPlan = async (plan: Plan, second?: SecondSlot) => {
    if (plan.sessionsPerWeek === 2 && !second) {
      setError('');
      setPendingPlan(plan);
      return;
    }
    setError('');
    setProcessing(plan.id);

    try {
      // 1. Initialise on backend — get Flutterwave tx_ref + amount
      const initRes = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-cbd74580/payments/initiate-plan`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            planType: plan.planType,
            tutorId,
            studentId,
            startDate,
            startTime,
            subject: subject ?? '',
            email: session.user.email,
            ...(second ? { secondDate: second.date, secondTime: second.time } : {}),
          }),
        }
      );

      let initData: any;
      const rawText = await initRes.text();
      try {
        initData = JSON.parse(rawText);
      } catch {
        throw new Error(
          initRes.ok
            ? 'Unexpected server response. Please try again.'
            : `Server error (${initRes.status}). Please ensure the edge function is deployed.`
        );
      }

      if (!initRes.ok || !initData.success) {
        throw new Error(initData.error || 'Failed to initialise payment');
      }

      const { reference } = initData;
      // In production, a missing VITE_FLUTTERWAVE_PUBLIC_KEY must fail loudly —
      // silently falling back to the test-mode key would let real users get all
      // the way through checkout on a sandbox key that never charges (or rejects)
      // a real card, with nothing telling anyone why payments are "broken".
      // The test-key fallback only applies to local/dev builds where the env var
      // is legitimately unset.
      if (!import.meta.env.VITE_FLUTTERWAVE_PUBLIC_KEY && import.meta.env.PROD) {
        throw new Error('Payments are not configured. Please contact support.');
      }
      const publicKey =
        import.meta.env.VITE_FLUTTERWAVE_PUBLIC_KEY ||
        'FLWPUBK_TEST-faf29eb495805d5a046cac66366b2eae-X';

      // 2. Open Flutterwave inline checkout.
      //    The callback must return synchronously so Flutterwave can close its
      //    modal immediately. We capture the tx_ref and run confirmPayment AFTER
      //    the modal is gone — otherwise the app is stuck behind Flutterwave's
      //    "Thanks for your payment!" screen while we await the backend call.
      let successTxRef: string | null = null;
      let paymentCancelled = false;

      await new Promise<void>((resolve) => {
        // @ts-ignore — FlutterwaveCheckout loaded via <script> in index.html
        const modal = window.FlutterwaveCheckout({
          public_key: publicKey,
          tx_ref: reference,
          amount: plan.price,
          currency: 'NGN',
          payment_options: 'card,banktransfer,ussd,mobilemoney',
          customer: {
            email: session.user.email,
            name: studentName,
          },
          customizations: {
            title: 'Knowledge Fons Academy',
            description: `${plan.name}${subject ? ' — ' + subject : ''}`,
            logo: 'https://app.knowledgefonsacademy.com/Logo.png',
          },
          callback: (response: { status: string; tx_ref: string; transaction_id: number }) => {
            if (response.status === 'successful' || response.status === 'completed') {
              successTxRef = response.tx_ref;
            }
            // Close the Flutterwave modal immediately — don't leave user on "Thanks for your payment!" screen
            try { modal?.close?.(); } catch (_) {}
            // Also remove the iframe directly as a fallback
            const frame = document.querySelector('#flwpugpaidiv') as HTMLElement | null;
            if (frame) frame.style.display = 'none';
            resolve();
          },
          onclose: () => {
            if (!successTxRef) paymentCancelled = true;
            resolve();
          },
        });
      });

      // 3. Modal is now closed — confirm payment if successful
      if (paymentCancelled || !successTxRef) {
        setProcessing(null);
        return;
      }

      setBookedSchedule(describeSchedule(plan, second));
      await confirmPayment(successTxRef, plan.name, plan);
    } catch (err: any) {
      console.error('Payment error:', err);
      setError(err.message || 'Payment failed. Please try again.');
    } finally {
      setProcessing(null);
    }
  };

  // ─── Success screen ──────────────────────────────────────────────────────
  if (success) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md text-center p-8 space-y-4 my-auto">
          <div className="w-16 h-16 rounded-full flex items-center justify-center mx-auto" style={{ backgroundColor: '#f0f4ff' }}>
            <CheckCircle className="w-9 h-9" style={{ color: '#625d9c' }} />
          </div>
          <h2 className="text-xl font-bold">Booking Confirmed!</h2>
          <p className="text-gray-600">
            <span className="font-semibold">{success.sessions} session{success.sessions > 1 ? 's' : ''}</span> have been scheduled
            with <span className="font-semibold">{tutorName}</span>.
          </p>
          <p className="text-sm text-gray-500">
            Starting <strong>{new Date(startDate + 'T12:00:00+01:00').toLocaleDateString('en-GB', { timeZone: WAT_TIMEZONE, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</strong> at <strong>{formatRawTimeWAT(startTime)}</strong>
          </p>
          {bookedSchedule && (
            <p className="text-sm text-gray-700">Every week: <strong>{bookedSchedule}</strong></p>
          )}
          <Alert className="bg-blue-50 border-blue-200 text-left">
            <AlertCircle className="h-4 w-4 text-blue-600" />
            <AlertDescription className="text-blue-800 text-sm">
              A confirmation email with your lesson link has been sent to you and your tutor. Join each lesson from that link or the Join button on your dashboard.
            </AlertDescription>
          </Alert>

          <p className="text-sm text-gray-500">Your invoice is available in the <strong>Invoices</strong> tab of your dashboard.</p>

          <Button
            className="w-full text-white"
            style={{ backgroundColor: '#625d9c' }}
            onClick={() => onSuccess?.(success.sessions)}
          >
            Go to My Bookings
          </Button>
        </div>
      </div>
    );
  }

  // ─── Plan selector ───────────────────────────────────────────────────────
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] overflow-y-auto">
        <div className="p-6 md:p-7 border-b bg-gradient-to-r from-indigo-50 via-white to-green-50 relative overflow-hidden rounded-t-2xl">
          <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full bg-indigo-200/30 blur-2xl" />
          <div className="absolute -bottom-8 -left-8 w-24 h-24 rounded-full bg-emerald-200/30 blur-2xl" />
          <div className="relative z-10">
            <h2 className="text-xl md:text-2xl font-bold text-gray-900">Choose Your Tutoring Plan</h2>
            <p className="mt-1 text-sm text-gray-500">
              Book sessions with <span className="font-semibold" style={{ color: '#625d9c' }}>{tutorName}</span>
              {subject ? ` for ${subject}` : ''}
            </p>
          </div>

          <div className="mt-4 grid sm:grid-cols-3 gap-2 text-sm relative z-10">
            <div className="rounded-lg border bg-white/90 backdrop-blur px-3 py-2 shadow-sm">
              <div className="text-xs text-gray-500">Student</div>
              <div className="font-medium text-gray-900 truncate">{studentName}</div>
            </div>
            <div className="rounded-lg border bg-white/90 backdrop-blur px-3 py-2 shadow-sm">
              <div className="text-xs text-gray-500">Start Date</div>
              <div className="font-medium text-gray-900">
                {new Date(startDate + 'T12:00:00+01:00').toLocaleDateString('en-GB', { timeZone: WAT_TIMEZONE, day: 'numeric', month: 'short', year: 'numeric' })}
              </div>
            </div>
            <div className="rounded-lg border bg-white/90 backdrop-blur px-3 py-2 shadow-sm">
              <div className="text-xs text-gray-500">Start Time</div>
              <div className="font-medium text-gray-900">{formatRawTimeWAT(startTime)}</div>
            </div>
          </div>
        </div>

        <div className="p-5 md:p-6 space-y-4">

        <Alert className="bg-blue-50 border-blue-200 py-2.5">
          <AlertCircle className="h-4 w-4 text-blue-600" />
          <AlertDescription className="text-blue-900 text-sm">
            Choose a plan below and complete payment securely.
          </AlertDescription>
        </Alert>

        {error && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {pendingPlan ? (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => { setPendingPlan(null); setSecondDate(''); setSecondTime(''); }}
              disabled={!!processing}
              className="inline-flex items-center gap-1.5 text-sm text-gray-600 hover:text-gray-900"
            >
              <ArrowLeft className="w-4 h-4" /> Back to plans
            </button>

            <div>
              <h3 className="text-lg font-semibold text-gray-900">Choose your second weekly lesson</h3>
              <p className="text-sm text-gray-600 mt-1">
                <strong>{pendingPlan.name}</strong> is two lessons a week. Your first is every <strong>{firstWeekday} at {fmt12(startTime)}</strong>.
                Pick the day and time for the second one. Times are Nigeria time.
              </p>
            </div>

            <div>
              <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Day</div>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                {dayOptions.map((d) => (
                  <button
                    key={d}
                    type="button"
                    id={`second-day-${d}`}
                    onClick={() => setSecondDate(d)}
                    className={`rounded-lg border-2 px-2 py-2 text-center transition-colors ${secondDate === d ? 'border-[#625d9c] bg-purple-50' : 'border-gray-200 hover:border-purple-300'}`}
                  >
                    <div className="text-sm font-semibold">{weekdayName(d, 'short')}</div>
                    <div className="text-[11px] text-gray-500">from {shortDate(d)}</div>
                  </button>
                ))}
              </div>
            </div>

            {secondDate && (
              <div>
                <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">
                  Time on {weekdayName(secondDate)}s
                </div>
                {loadingSecond ? (
                  <div className="flex items-center gap-2 text-sm text-gray-500 py-4"><Loader2 className="w-4 h-4 animate-spin" /> Loading the tutor’s free times…</div>
                ) : secondError ? (
                  <Alert variant="destructive"><AlertCircle className="h-4 w-4" /><AlertDescription>{secondError}</AlertDescription></Alert>
                ) : secondSlots.length === 0 ? (
                  <p className="text-sm text-gray-500 py-3">{tutorName} has no free times on {weekdayName(secondDate)}s. Try another day.</p>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 max-h-48 overflow-y-auto">
                    {secondSlots.map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setSecondTime(t)}
                        className={`rounded-lg border-2 p-2 text-xs font-medium transition-colors ${secondTime === t ? 'border-[#625d9c] bg-purple-50 text-purple-900' : 'border-gray-200 hover:border-purple-300'}`}
                      >
                        {fmt12(t)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {secondDate && secondTime && (
              <div className="rounded-lg border-2 border-[#625d9c] bg-purple-50/50 p-4 space-y-1 text-sm">
                <div className="font-semibold text-gray-900">Your weekly schedule</div>
                <div className="text-gray-700">Every <strong>{firstWeekday} at {fmt12(startTime)}</strong> and <strong>{weekdayName(secondDate)} at {fmt12(secondTime)}</strong></div>
                <div className="text-gray-500">
                  {pendingPlan.sessions} lessons over {pendingPlan.weeks} weeks, starting {weekdayName(startDate)} {shortDate(startDate)}
                </div>
              </div>
            )}

            <Button
              className="w-full h-11 text-white"
              style={{ backgroundColor: '#625d9c' }}
              disabled={!secondDate || !secondTime || !!processing}
              onClick={() => handleSelectPlan(pendingPlan, { date: secondDate, time: secondTime })}
            >
              {processing === pendingPlan.id
                ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Processing...</>
                : `Continue to payment · ${formatNaira(pendingPlan.price)}`}
            </Button>
          </div>
        ) : (<>
        {/* Value-prop banner */}
        <div className="mb-4 p-3 bg-purple-50 border border-purple-200 rounded-lg text-center">
          <p className="text-sm text-purple-800">
            <strong>Same ₦15,000 per session on every plan.</strong> Pay monthly for flexibility, or lock in a full term so your child keeps the same tutor and slot all term long.
          </p>
        </div>

        {/* Plans grid */}
        <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-4 mt-1">
          {PLANS.map((plan, index) => {
            const isPopular = plan.planType === 'once_weekly_monthly';
            const isBestValue = plan.planType === 'twice_weekly';
            const isProcessing = processing === plan.id;
            const perSession = Math.round(plan.price / plan.sessions);

            return (
              <Card
                key={plan.id}
                className={`relative transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5 ${isPopular || isBestValue ? 'border-[#625d9c] shadow-sm ring-1 ring-indigo-100' : 'border-gray-200'}`}
                  style={{
                    opacity: showPlans ? 1 : 0,
                    transform: showPlans ? 'translateY(0px)' : 'translateY(8px)',
                    transition: `opacity 320ms ease, transform 320ms ease`,
                    transitionDelay: `${index * 70}ms`,
                  }}
              >
                {isPopular && (
                  <div className="absolute -top-2.5 left-1/2 -translate-x-1/2">
                    <Badge className="px-2.5 py-0.5 text-[11px] sm:text-xs bg-[#625d9c] hover:bg-[#625d9c]/90">Most Popular</Badge>
                  </div>
                )}
                {isBestValue && (
                  <div className="absolute -top-2.5 left-1/2 -translate-x-1/2">
                    <Badge className="px-2.5 py-0.5 text-[11px] sm:text-xs bg-[#5d9827] hover:bg-[#5d9827]/90">Best Value</Badge>
                  </div>
                )}

                    <CardHeader className="pb-2.5">
                  <CardTitle className="text-lg flex items-center gap-2">
                    {plan.name}
                    <span className="text-[10px] font-normal text-gray-500 border border-gray-300 rounded px-1.5 py-0.5 leading-none whitespace-nowrap">
                      {plan.billing === 'once' ? 'One-off lesson' : plan.billing === 'monthly' ? 'Billed monthly' : 'Billed per term'}
                    </span>
                  </CardTitle>
                    <CardDescription className="text-xs min-h-0 sm:min-h-[2.5rem]">{plan.description}</CardDescription>
                </CardHeader>

                <CardContent className="space-y-3">
                    <div className="text-center py-2.5 rounded-lg border" style={{ backgroundColor: '#f7f7fc' }}>
                    <div className="text-2xl font-bold" style={{ color: '#625d9c' }}>
                      {formatNaira(plan.price)}
                    </div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      {plan.sessions > 1 ? `${formatNaira(perSession)} per session` : 'flat rate'}
                    </div>
                  </div>

                    <div className="space-y-2.5">
                    <div className="flex items-start gap-2">
                      <Calendar className="w-4 h-4 text-[#5d9827] mt-0.5 shrink-0" />
                        <div className="text-[11px] sm:text-xs leading-relaxed">
                        <div className="font-semibold">{plan.sessions} Session{plan.sessions > 1 ? 's' : ''}</div>
                        <div className="text-muted-foreground">
                          {plan.sessionsPerWeek === 2
                            ? `2× weekly — you pick both days${plan.weeks > 1 ? ` • ${plan.weeks} weeks` : ''}`
                            : `${plan.sessionsPerWeek}× weekly${plan.weeks > 1 ? ` • ${plan.weeks} weeks` : ''}`}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-start gap-2">
                      <Clock className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
                        <div className="text-[11px] sm:text-xs leading-relaxed">
                        <div className="font-semibold">60-minute sessions</div>
                        <div className="text-muted-foreground">Focused, structured lesson time</div>
                      </div>
                    </div>

                    <div className="flex items-start gap-2">
                      <Check className="w-4 h-4 text-[#625d9c] mt-0.5 shrink-0" />
                        <div className="text-[11px] sm:text-xs leading-relaxed">
                          <div className="font-semibold">Calendar scheduling included</div>
                        <div className="text-muted-foreground">
                            {plan.planType === 'trial' ? 'Single-slot booking' : 'Recurring plan schedule'}
                        </div>
                      </div>
                    </div>

                    {plan.planType !== 'trial' && (
                      <div className="flex items-start gap-2">
                        <TrendingUp className="w-4 h-4 text-orange-600 mt-0.5 shrink-0" />
                          <div className="text-[11px] sm:text-xs leading-relaxed">
                          <div className="font-semibold">Progress tracking</div>
                          <div className="text-muted-foreground">
                            {plan.billing === 'monthly' ? 'Session reports every lesson; rebook each month' : 'Monitor improvement over the term'}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </CardContent>

                <CardFooter className="pt-1">
                  <Button
                      className="w-full shadow-sm h-10 sm:h-11"
                    size="lg"
                    onClick={() => handleSelectPlan(plan)}
                    disabled={!!processing}
                    variant={isPopular || isBestValue ? 'default' : 'outline'}
                    style={isPopular || isBestValue ? { backgroundColor: '#625d9c' } : undefined}
                  >
                    {isProcessing ? (
                      <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Processing...</>
                    ) : plan.sessionsPerWeek === 2 ? (
                      'Choose 2nd weekly lesson →'
                    ) : (
                      `Pay ${formatNaira(plan.price)}`
                    )}
                  </Button>
                </CardFooter>
              </Card>
            );
          })}
        </div>

        {/* Footer info */}
        <div className="rounded-lg border bg-gray-50 px-3.5 py-3 text-xs text-gray-600 grid grid-cols-1 sm:grid-cols-3 gap-1.5 sm:gap-3">
          <span className="inline-flex items-center gap-1.5"><Check className="w-3.5 h-3.5 text-[#5d9827]" /> Secure checkout</span>
          <span className="inline-flex items-center gap-1.5"><Check className="w-3.5 h-3.5 text-[#5d9827]" /> NGN pricing</span>
          <span className="inline-flex items-center gap-1.5"><Check className="w-3.5 h-3.5 text-[#5d9827]" /> Instant scheduling</span>
        </div>
        </>)}

        <div className="flex justify-center pt-1">
          <Button variant="ghost" onClick={onCancel} disabled={!!processing}>Cancel</Button>
        </div>
        </div>
      </div>
    </div>
  );
}
