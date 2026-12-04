// Layla's kennel work: today's real tasks become today's entrepreneurship item.
//
// The kennel admin (wiremankennels.com) knows what the dogs need today. Each
// school-day morning this reads its summary with a service key and files ONE
// assignment on Layla's plan: "Kennel work: N tasks", linking each task to the
// exact admin page. Entrepreneurship items are graded on completion, and her
// card already links to Business HQ, whose Kennel tab shows the same list.
//
// The key is the kennel project's SCHOOL_API_KEY, kept only in Secret Manager:
//   firebase functions:secrets:set KENNEL_SCHOOL_KEY
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import admin from 'firebase-admin';

const KENNEL_SCHOOL_KEY = defineSecret('KENNEL_SCHOOL_KEY');
const KENNEL_SITE = 'https://wiremankennels.com';
const KENNEL_STUDENT = 'layla';
const FAMILY_DOC = 'families/wireman';

const db = () => admin.firestore();

function isoToday(tz = 'America/Detroit') {
  return new Date().toLocaleDateString('sv-SE', { timeZone: tz }); // YYYY-MM-DD
}

// Mirrors buildCalendar()'s predicate (app/src/lib/calendar.js) and the copy
// in index.js — is this ISO date an actual scheduled school day?
async function isRealSchoolDay(iso) {
  const famSnap = await db().doc(FAMILY_DOC).get();
  const fam = famSnap.exists ? famSnap.data() : null;
  if (!fam) return true; // no calendar on file — fail open
  const { schoolYearStart, schoolDays = [], holidays = [], blockouts = [], extraDays = [] } = fam;
  const inAnyRange = (i, ranges) => (ranges ?? []).some((r) => i >= r.start && i <= r.end);
  const d = new Date(iso + 'T12:00:00');
  const isoWeekday = ((d.getDay() + 6) % 7) + 1; // Mon=1..Sun=7
  return extraDays.includes(iso)
    || (iso >= schoolYearStart && schoolDays.includes(isoWeekday) && !inAnyRange(iso, holidays) && !inAnyRange(iso, blockouts));
}

function kennelAbsoluteUrl(href) {
  if (!href) return KENNEL_SITE;
  if (/^https?:\/\//i.test(href)) return href;
  return `${KENNEL_SITE}${href.startsWith('/') ? '' : '/'}${href}`;
}

async function fetchKennelSummaryWithKey(key) {
  const res = await fetch(`${KENNEL_SITE}/api/school/summary`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`kennel summary answered ${res.status}`);
  const data = await res.json();
  if (!data?.ok) throw new Error(`kennel summary not ok: ${data?.error ?? 'unknown'}`);
  return data;
}

// Returns { created, reason, id, count }. Idempotent per day: the deterministic
// id (plus source:'kennel' on the doc) is the "already filed today?" check.
async function createKennelAssignment({ force = false } = {}) {
  const today = isoToday();
  const id = `${KENNEL_STUDENT}-kennel-${today}`;
  const ref = db().doc(`assignments/${id}`);

  if (!force && !(await isRealSchoolDay(today))) {
    return { created: false, reason: 'not a school day', id, count: 0 };
  }
  if ((await ref.get()).exists) return { created: false, reason: 'already filed today', id, count: 0 };

  const summary = await fetchKennelSummaryWithKey(KENNEL_SCHOOL_KEY.value().trim());
  const tasks = (Array.isArray(summary.tasks) ? summary.tasks : [])
    .filter((t) => t && typeof t.title === 'string' && t.title.trim())
    .slice(0, 20)
    .map((t) => ({
      key: String(t.key ?? ''),
      title: t.title.trim(),
      detail: typeof t.detail === 'string' ? t.detail.trim() : '',
      href: kennelAbsoluteUrl(t.href),
    }));
  if (!tasks.length) return { created: false, reason: 'no kennel tasks today', id, count: 0 };

  const n = tasks.length;
  // No web addresses in the words: typed in by hand they land on the kennel's
  // password page, which Layla has no password for. The card's buttons sign her in.
  const lines = tasks.map((t, i) => `${i + 1}. ${t.title}${t.detail ? ` — ${t.detail}` : ''}`);
  const litter = summary.litter?.name ? ` (${summary.litter.name})` : '';
  const instructions = [
    `The kennel needs ${n === 1 ? 'one thing' : `${n} things`} from you today${litter}:`,
    '',
    ...lines,
    '',
    'Tap "Do it →" on each one: it opens the kennel admin already signed in as you, on the right page. You never need a kennel password. Check this off once they\'re all done.',
  ].join('\n');

  try {
    // create() (not set) so the schedule and a manual run can't double-file.
    await ref.create({
      studentId: KENNEL_STUDENT,
      subjectId: 'entrepreneurship',
      itemType: 'task',
      source: 'kennel',
      title: `Kennel work: ${n} ${n === 1 ? 'task' : 'tasks'}`,
      instructions,
      kennelTasks: tasks,
      kennelLitter: summary.litter?.name ?? null,
      estimatedMinutes: Math.min(45, Math.max(10, n * 5)),
      scheduledDate: today,
      originalDate: today,
      sequence: 50,
      status: 'not_started',
      waivedReason: null,
      contentPath: null,
      keyPath: null,
      externalUrl: null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (err) {
    if (err?.code === 6 || /already exists/i.test(String(err))) {
      return { created: false, reason: 'already filed today', id, count: n };
    }
    throw err;
  }
  return { created: true, reason: 'filed', id, count: n };
}

export const kennelDailyTask = onSchedule(
  { schedule: '30 6 * * 1-5', timeZone: 'America/Detroit', secrets: [KENNEL_SCHOOL_KEY], timeoutSeconds: 60 },
  async () => {
    const r = await createKennelAssignment();
    console.log(`kennelDailyTask ${r.created ? 'filed' : 'skipped'} — ${r.reason} (${r.id}, ${r.count} tasks)`);
  }
);

// Parent-only "file today's kennel work now" — for testing without waiting
// for 06:30, or when the schedule was missed. Files on a non-school day too,
// since a parent asking for it is the decision.
export const runKennelTaskNow = onCall({ invoker: 'public', secrets: [KENNEL_SCHOOL_KEY], timeoutSeconds: 60 }, async (request) => {
  if (request.auth?.token?.role !== 'parent') throw new HttpsError('permission-denied', 'Parent only.');
  try {
    return { ok: true, ...(await createKennelAssignment({ force: true })) };
  } catch (err) {
    console.error('runKennelTaskNow failed', err);
    throw new HttpsError('unavailable', `Could not reach the kennel: ${String(err?.message ?? err).slice(0, 160)}`);
  }
});
