import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  where,
  setDoc,
  updateDoc,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import { db } from './firebase';

// Effective percentage for a grade doc (Abi's override wins).
export function gradePct(g) {
  const score = g.overriddenScore ?? g.score;
  if (score == null || !g.maxScore) return null;
  return Math.round((score / g.maxScore) * 100);
}

// How a grade reads on screen. Never "null": a grade with no score is still
// Abi's to give, and a score with no "out of" on file shows bare points.
export function scoreLabel(g, { pending = 'review' } = {}) {
  const score = g.overriddenScore ?? g.score;
  if (score == null) return pending;
  const star = g.overriddenScore != null ? ' *' : '';
  return g.maxScore > 0 ? `${score}/${g.maxScore}${star}` : `${score} pts${star}`;
}

export function watchAllGrades(callback) {
  return onSnapshot(collection(db, 'grades'), (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  });
}

// The dashboard's slice of the gradebook: recent grades (trend flags, today's
// low scores, the Bible queue) plus everything still waiting on Abi however
// old it is. The gradebook page itself still loads the lot.
export function watchDashboardGrades(callback, days = 35) {
  const col = collection(db, 'grades');
  const since = new Date();
  since.setDate(since.getDate() - days);
  let recent = null;
  let waiting = [];
  const emit = () => {
    if (recent === null) return;
    const seen = new Set(recent.map((g) => g.id));
    callback([...waiting.filter((g) => !seen.has(g.id)), ...recent]);
  };
  const unsubRecent = onSnapshot(query(col, where('gradedAt', '>=', Timestamp.fromDate(since))), (snap) => {
    recent = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    emit();
  });
  const unsubWaiting = onSnapshot(query(col, where('needsManualReview', '==', true)), (snap) => {
    waiting = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    emit();
  });
  return () => { unsubRecent(); unsubWaiting(); };
}

// { [studentId]: { [subjectId]: { avg, count } } } over graded work with scores.
export function computeAverages(grades) {
  const acc = {};
  for (const g of grades) {
    // a second-chance grade lifts its ORIGINAL grade (capped at passing);
    // counting it again here would double-dip the average
    if (g.retryOf) continue;
    const pct = gradePct(g);
    if (pct == null) continue;
    acc[g.studentId] = acc[g.studentId] ?? {};
    const s = (acc[g.studentId][g.subjectId] = acc[g.studentId][g.subjectId] ?? { sum: 0, count: 0 });
    s.sum += pct;
    s.count++;
  }
  const out = {};
  for (const [stu, subjects] of Object.entries(acc)) {
    out[stu] = {};
    for (const [sub, { sum, count }] of Object.entries(subjects)) {
      out[stu][sub] = { avg: Math.round(sum / count), count };
    }
  }
  return out;
}

// Once Abi scores or approves a piece of work, it is graded. When the grader
// had errored, its "needs your eyes" grade left the item at "submitted", and
// her score never moved it on — 82 items sat that way into December.
async function markGraded(assignmentId) {
  const ref = doc(db, 'assignments', assignmentId);
  const snap = await getDoc(ref).catch(() => null);
  if (snap?.data()?.status === 'submitted') {
    await updateDoc(ref, { status: 'graded', updatedAt: serverTimestamp() });
  }
}

// Abi's score wins. Items with no answer key are stored with no maxScore at
// all, so when she scores one by hand we take the "out of" from her too —
// otherwise the grade renders as "8/null" everywhere and never counts toward
// an average.
export async function overrideGrade(gradeId, overriddenScore, maxScore = null) {
  const patch = {
    overriddenScore,
    needsManualReview: false,
    reviewedAt: serverTimestamp(),
  };
  if (maxScore != null) patch.maxScore = maxScore;
  await updateDoc(doc(db, 'grades', gradeId), patch);
  await markGraded(gradeId);
}

// Undo an override — back to whatever the grader said. If the grader never
// scored it (no answer key), there's nothing to fall back to, so it returns to
// Abi's review queue rather than sitting in the gradebook with no score.
export async function clearOverride(gradeId, { needsReview = false } = {}) {
  await updateDoc(doc(db, 'grades', gradeId), {
    overriddenScore: null,
    needsManualReview: needsReview,
    reviewedAt: serverTimestamp(),
  });
}

export async function approveGrade(gradeId) {
  await updateDoc(doc(db, 'grades', gradeId), {
    needsManualReview: false,
    reviewedAt: serverTimestamp(),
  });
  await markGraded(gradeId);
}

export function gradesToCSV(grades, assignmentTitleById = {}) {
  const rows = [['Student', 'Subject', 'Assignment', 'Graded on', 'Score', 'Out of', 'Percent', 'Overridden', 'Notes']];
  for (const g of grades) {
    const pct = gradePct(g);
    rows.push([
      g.studentId,
      g.subjectId,
      assignmentTitleById[g.assignmentId] ?? g.assignmentId,
      g.gradedAt?.toDate?.()?.toISOString?.()?.slice(0, 10) ?? '',
      g.overriddenScore ?? g.score ?? '',
      g.maxScore ?? '',
      pct == null ? '' : `${pct}%`,
      g.overriddenScore != null ? 'yes' : '',
      (g.misunderstandingSummary ?? '').replaceAll('"', "'"),
    ]);
  }
  return rows.map((r) => r.map((c) => `"${String(c)}"`).join(',')).join('\n');
}

// A grade Abi enters herself, for work the auto-grader never sees — Bible is
// read-and-discuss with Mom, so there's no submission to grade and no key to
// grade it against. Her score IS the grade (not an override of anything), so
// it lands in `score` and the gradebook shows it without the parent star.
export async function setParentGrade(assignment, { score, maxScore, note = '' }) {
  await setDoc(
    doc(db, 'grades', assignment.id),
    {
      assignmentId: assignment.id,
      studentId: assignment.studentId,
      subjectId: assignment.subjectId,
      score,
      maxScore,
      perQuestion: [],
      misunderstandingSummary: note,
      confidence: 'high',
      needsManualReview: false,
      reviewReason: null,
      gradedBy: 'abi',
      overriddenScore: null,
      gradedAt: serverTimestamp(),
    },
    { merge: true }
  );
  await markGraded(assignment.id);
}

// Abi's note to the kid, shown with the graded work on their page. Blank clears it.
export async function saveStudentNote(gradeId, text) {
  const note = (text ?? '').trim();
  await updateDoc(doc(db, 'grades', gradeId), {
    parentNote: note || null,
    parentNoteAt: note ? serverTimestamp() : null,
  });
}
