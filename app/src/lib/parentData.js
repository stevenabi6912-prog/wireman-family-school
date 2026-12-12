import {
  collection,
  doc,
  setDoc,
  query,
  where,
  onSnapshot,
  updateDoc,
  getDoc,
  getDocs,
  deleteDoc,
  serverTimestamp,
  deleteField,
} from 'firebase/firestore';
import { db } from './firebase';
import { buildCalendar } from './calendar';
import { todayISO } from './assignments';

export const DONE_STATUSES = new Set(['submitted', 'graded', 'waived']);

// One live subscription covering today + everything overdue for every student.
// A single-field range query needs no composite index, and at family scale the
// result set is tiny; per-student grouping happens client-side.
export function watchAssignmentsThroughToday(callback) {
  const q = query(collection(db, 'assignments'), where('scheduledDate', '<=', todayISO()));
  return onSnapshot(q, (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  });
}

function isoDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// What the dashboard actually needs, instead of the whole year every time it
// opens: the last few weeks (today, recent history for the trend flags and the
// Bible queue) plus anything OLDER that's still unfinished, so missing work
// never falls off the edge of the window. Emits one merged list.
export const DASHBOARD_WINDOW_DAYS = 35;

export function watchDashboardAssignments(callback) {
  const col = collection(db, 'assignments');
  const cutoff = isoDaysAgo(DASHBOARD_WINDOW_DAYS);
  let recent = null;
  let stale = [];
  const emit = () => {
    if (recent === null) return; // wait for the main window before first paint
    const seen = new Set(recent.map((a) => a.id));
    callback([...stale.filter((a) => !seen.has(a.id)), ...recent]);
  };
  const unsubRecent = onSnapshot(
    query(col, where('scheduledDate', '>=', cutoff), where('scheduledDate', '<=', todayISO())),
    (snap) => { recent = snap.docs.map((d) => ({ id: d.id, ...d.data() })); emit(); }
  );
  const unsubStale = onSnapshot(
    query(col, where('status', 'in', ['not_started', 'in_progress']), where('scheduledDate', '<', cutoff)),
    (snap) => { stale = snap.docs.map((d) => ({ id: d.id, ...d.data() })); emit(); },
    (err) => console.error('older unfinished work:', err)
  );
  return () => { unsubRecent(); unsubStale(); };
}

export function watchStudents(callback) {
  return onSnapshot(collection(db, 'students'), (snap) => {
    const byId = {};
    snap.docs.forEach((d) => {
      byId[d.id] = { id: d.id, ...d.data() };
    });
    callback(byId);
  });
}

export async function waiveAssignment(assignmentId, reason = 'Waived by Abi') {
  await updateDoc(doc(db, 'assignments', assignmentId), {
    status: 'waived',
    waivedReason: reason,
    updatedAt: serverTimestamp(),
  });
}

export async function rescheduleAssignment(assignmentId, dateISO) {
  // Moving work that's already turned in or graded only changes its date.
  // Resetting it to "not started" left the kid with a locked answer box
  // (their submission was no longer a draft) and a Turn it in that did nothing.
  // To have them redo it, use Reopen.
  const snap = await getDoc(doc(db, 'assignments', assignmentId));
  const turnedIn = ['submitted', 'graded'].includes(snap.data()?.status);
  await updateDoc(doc(db, 'assignments', assignmentId), {
    scheduledDate: dateISO,
    ...(turnedIn ? {} : { status: 'not_started' }),
    // Hand-moved items leave the year-plan grid, so a later vacation
    // reflow won't snap them back to their old slot.
    dayIndex: deleteField(),
    updatedAt: serverTimestamp(),
  });
}

// "He clicked done before he was done." Puts an item all the way back to
// untouched: the status, the work clock, any auto-grade it picked up, and a
// submitted answer becomes an editable draft again. Parent-only — clearing a
// grade needs her rights (and isDraft true never re-triggers the grader).
export async function reopenAssignment(assignmentId) {
  const graded = await getDocs(query(collection(db, 'grades'), where('assignmentId', '==', assignmentId)));
  await Promise.all(graded.docs.map((d) => deleteDoc(d.ref)));

  const subRef = doc(db, 'submissions', assignmentId);
  if ((await getDoc(subRef)).exists()) {
    await updateDoc(subRef, { isDraft: true, updatedAt: serverTimestamp() });
  }

  await updateDoc(doc(db, 'assignments', assignmentId), {
    status: 'not_started',
    startedAt: deleteField(),
    actualMinutes: deleteField(),
    updatedAt: serverTimestamp(),
  });
}

// A failed assignment goes back on the kid's list as a second chance.
// When the retry is graded, the grading function lifts the ORIGINAL grade
// up to the retry's percent, capped at passing (family.retryCapPct, default
// 70) — extra credit that can bring a fail up to passing, never above it.
export async function assignRetry(assignment) {
  const retryId = `${assignment.id}-retry`;
  await setDoc(doc(db, 'assignments', retryId), {
    studentId: assignment.studentId,
    dayIndex: assignment.dayIndex ?? null,
    sequence: assignment.sequence ?? 50,
    scheduledDate: todayOrNextSchoolDay(),
    originalDate: assignment.scheduledDate ?? todayISO(),
    status: 'not_started',
    waivedReason: null,
    subjectId: assignment.subjectId,
    itemType: assignment.itemType,
    estimatedMinutes: assignment.estimatedMinutes ?? 20,
    title: `Second chance: ${assignment.title}`,
    instructions: `Mom's giving you another shot at this one! Redo it carefully — a better score here brings your grade up. ${assignment.instructions ?? ''}`.trim(),
    contentPath: assignment.contentPath ?? null,
    keyPath: assignment.keyPath ?? null,
    externalUrl: assignment.externalUrl ?? null,
    retryOf: assignment.id,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return retryId;
}

// The family calendar, remembered once the dashboard loads it, so "Tomorrow"
// buttons can mean the next SCHOOL day. On a Thursday, calendar-tomorrow is a
// Friday off: work moved there was overdue by Monday.
let knownFamily = null;
export function rememberFamily(family) {
  knownFamily = family ?? null;
}

// Today if it's a school day, otherwise the next one — so a second chance
// given on a weekend lands on Monday's list instead of showing up overdue.
export function todayOrNextSchoolDay() {
  const plain = todayISO();
  if (!knownFamily?.schoolYearStart) return plain;
  try {
    return buildCalendar(knownFamily).find((iso) => iso >= plain) ?? plain;
  } catch {
    return plain;
  }
}

export function tomorrowISO() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const plain = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (!knownFamily?.schoolYearStart) return plain;
  try {
    const next = buildCalendar(knownFamily).find((iso) => iso >= plain);
    return next ?? plain;
  } catch {
    return plain;
  }
}

export function daysOverdue(dateISO) {
  const [y, m, d] = dateISO.split('-').map(Number);
  const then = new Date(y, m - 1, d);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((today - then) / 86400000);
}
