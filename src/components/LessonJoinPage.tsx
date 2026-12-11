import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { Session } from '@supabase/supabase-js';
import { Loader2, Video, CalendarDays, Clock, AlertCircle, ArrowLeft, CheckCircle2 } from 'lucide-react';
import { Button } from './ui/button';
import { SessionCallModal } from './SessionCallModal';
import { projectId } from '../utils/supabase/info';

/**
 * /lesson/:bookingId — where every confirmation email and calendar invite
 * sends people. One link serves a whole plan: the server resolves it to the
 * lesson that's on now (or next) and says whether its classroom is open.
 * Joining goes through the same SessionCallModal as the dashboard's Join
 * button, which fetches a per-person token for the private room — the raw
 * room URL these emails used to carry can't be opened on its own.
 */

interface LessonSlot {
  bookingId: string;
  date: string;
  startTime: string;
  endTime: string;
  sessionNumber: number;
}

interface LessonInfo {
  role: 'tutor' | 'parent' | 'student';
  status: 'open' | 'upcoming' | 'finished';
  opensAt: string | null;
  serverNow: string;
  subject: string | null;
  tutorName: string | null;
  studentName: string | null;
  totalSessions: number;
  lesson: LessonSlot | null;
  nextLessons: LessonSlot[];
}

function fmt12(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}
function longDate(date: string): string {
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}
function shortDate(date: string): string {
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function countdown(ms: number): string {
  if (ms <= 0) return 'now';
  const mins = Math.ceil(ms / 60_000);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  if (d > 0) return `in ${d} day${d > 1 ? 's' : ''}${h ? ` ${h} hr` : ''}`;
  if (h > 0) return `in ${h} hr ${m} min`;
  return `in ${m} min`;
}

export function LessonJoinPage({ session, dashboardPath }: { session: Session; dashboardPath: string }) {
  const { bookingId = '' } = useParams();
  const navigate = useNavigate();
  const [info, setInfo] = useState<LessonInfo | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState(false);
  const [skew, setSkew] = useState(0); // server clock minus this device's clock
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-cbd74580/sessions/${bookingId}/lesson`,
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Couldn’t load this lesson.');
      setSkew(Date.parse(data.serverNow) - Date.now());
      setInfo(data);
      setError('');
    } catch (e: any) {
      setError(e.message || 'Couldn’t load this lesson.');
    } finally {
      setLoading(false);
    }
  }, [bookingId, session.access_token]);

  useEffect(() => { load(); }, [load]);

  // Tick the countdown, and re-check with the server the moment the
  // classroom is due to open, so nobody has to refresh.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (info?.status === 'upcoming' && info.opensAt && now + skew >= Date.parse(info.opensAt)) load();
  }, [now, skew, info, load]);

  const who = info?.role === 'tutor'
    ? (info.studentName ? `with ${info.studentName}` : '')
    : (info?.tutorName ? `with ${info.tutorName}` : '');

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#f5f4fb] to-white px-4 py-8 sm:py-14">
      <div className="mx-auto w-full max-w-lg space-y-5">
        <div className="flex items-center justify-between">
          <img src="/Knowledge_Fons_Academy_Logo.png" alt="Knowledge Fons Academy" className="h-10 w-auto" />
          <Button variant="ghost" size="sm" onClick={() => navigate(dashboardPath)}>
            <ArrowLeft className="w-4 h-4 mr-1.5" /> Dashboard
          </Button>
        </div>

        <div className="rounded-2xl bg-white shadow-lg border border-gray-100 overflow-hidden">
          {loading ? (
            <div className="flex flex-col items-center gap-3 py-16 text-gray-500">
              <Loader2 className="w-8 h-8 animate-spin text-[#625d9c]" />
              <p className="text-sm">Finding your lesson…</p>
            </div>
          ) : error || !info ? (
            <div className="p-8 text-center space-y-4">
              <AlertCircle className="w-10 h-10 mx-auto text-red-500" />
              <p className="text-gray-800">{error || 'Couldn’t load this lesson.'}</p>
              <Button onClick={() => navigate(dashboardPath)} style={{ backgroundColor: '#625d9c' }} className="text-white">
                Go to my dashboard
              </Button>
            </div>
          ) : (
            <>
              <div className="px-6 pt-6 pb-5 border-b bg-[#625d9c] text-white">
                <p className="text-xs uppercase tracking-wider text-white/75">
                  {info.lesson ? `Lesson ${info.lesson.sessionNumber} of ${info.totalSessions}` : 'Lesson plan'}
                </p>
                <h1 className="mt-1 text-2xl font-semibold text-balance">
                  {info.subject || 'Tutoring'} lesson {who}
                </h1>
              </div>

              <div className="p-6 space-y-5">
                {info.lesson ? (
                  <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
                    <CalendarDays className="w-4 h-4 mt-0.5 text-[#625d9c]" />
                    <span className="font-medium text-gray-900">{longDate(info.lesson.date)}</span>
                    <Clock className="w-4 h-4 mt-0.5 text-[#625d9c]" />
                    <span className="text-gray-700">
                      {fmt12(info.lesson.startTime)} – {fmt12(info.lesson.endTime)} <span className="text-gray-500">(Nigeria time)</span>
                    </span>
                  </div>
                ) : null}

                {info.status === 'open' && info.lesson && (
                  <div className="space-y-3">
                    <Button
                      className="w-full h-12 text-base text-white"
                      style={{ backgroundColor: '#5d9827' }}
                      onClick={() => setJoining(true)}
                    >
                      <Video className="w-5 h-5 mr-2" />
                      {info.role === 'tutor' ? 'Start lesson' : 'Join lesson'}
                    </Button>
                    <p className="text-xs text-gray-500 text-center">
                      Allow your camera and microphone when your browser asks.
                    </p>
                  </div>
                )}

                {info.status === 'upcoming' && info.opensAt && (
                  <div className="rounded-xl bg-[#f5f4fb] border border-[#e3e1f2] p-4 text-sm text-gray-700">
                    <p className="font-medium text-gray-900">
                      The classroom opens {countdown(Date.parse(info.opensAt) - (now + skew))}
                    </p>
                    <p className="mt-1">
                      You can join from 30 minutes before the lesson starts. Keep this page open and the
                      Join button will appear by itself, or come back using the same link.
                    </p>
                  </div>
                )}

                {info.status === 'finished' && (
                  <div className="flex items-start gap-3 rounded-xl bg-green-50 border border-green-200 p-4 text-sm text-green-900">
                    <CheckCircle2 className="w-5 h-5 mt-0.5 shrink-0" />
                    <p>All the lessons in this plan have taken place. You can see session reports and book more lessons from your dashboard.</p>
                  </div>
                )}

                {info.nextLessons.length > 0 && (
                  <div>
                    <p className="text-xs uppercase tracking-wider text-gray-500 mb-2">Coming up</p>
                    <ul className="divide-y rounded-lg border text-sm">
                      {info.nextLessons.map((l) => (
                        <li key={l.bookingId} className="flex justify-between px-3 py-2">
                          <span className="text-gray-800">{shortDate(l.date)}</span>
                          <span className="text-gray-600 tabular-nums">{fmt12(l.startTime)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        <p className="text-center text-xs text-gray-500">
          This link works for every lesson in the plan. Problems joining? Reply to your booking email and we'll help.
        </p>
      </div>

      {joining && info?.lesson && (
        <SessionCallModal
          bookingId={info.lesson.bookingId}
          accessToken={session.access_token}
          onClose={() => { setJoining(false); load(); }}
        />
      )}
    </div>
  );
}
