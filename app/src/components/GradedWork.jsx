import { useEffect, useState } from 'react';
import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { gradePct, scoreLabel } from '../lib/grades';
import './GradedWork.css';

const SHOW = 20;

// The kid's own graded work: the score, which questions they got, what to look
// at again, and Abi's note. (The grader's overall summary is written to Abi, so
// it stays off the kid's page.) Grades still waiting on Abi's review stay hidden
// until she's looked. While a second chance is waiting, the detailed notes
// (which can spell out the right answer) are held back so the retry is honest.
export default function GradedWork({ studentId, large, onClose }) {
  const [rows, setRows] = useState(null);
  const [more, setMore] = useState(SHOW);

  useEffect(() => {
    let live = true;
    (async () => {
      const snap = await getDocs(query(collection(db, 'grades'), where('studentId', '==', studentId)));
      const grades = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((g) => !g.needsManualReview && (g.overriddenScore ?? g.score) != null && g.gradedAt)
        .sort((a, b) => b.gradedAt.toMillis() - a.gradedAt.toMillis())
        .slice(0, 60);
      const full = await Promise.all(grades.map(async (g) => {
        const [a, r] = await Promise.all([
          getDoc(doc(db, 'assignments', g.assignmentId)),
          g.retryOf ? Promise.resolve(null) : getDoc(doc(db, 'assignments', `${g.assignmentId}-retry`)),
        ]);
        const retryWaiting = Boolean(r?.exists() && r.data().status !== 'graded');
        return { ...g, title: a.exists() ? a.data().title : 'Assignment', retryWaiting };
      }));
      if (live) setRows(full);
    })().catch((e) => { console.error(e); if (live) setRows([]); });
    return () => { live = false; };
  }, [studentId]);

  return (
    <div className="gw-overlay" onClick={onClose}>
      <div className={`gw-sheet ${large ? 'gw-large' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="gw-head">
          <h2>📬 {large ? 'My graded work' : 'My graded work'}</h2>
          <button className="gw-close" onClick={onClose}>✕</button>
        </div>
        {rows === null && <p className="gw-empty">Getting your work…</p>}
        {rows && rows.length === 0 && <p className="gw-empty">Nothing graded yet — it'll show up here!</p>}
        {rows && rows.slice(0, more).map((g) => {
          const pct = gradePct(g);
          const missed = (g.perQuestion ?? []).filter((q) => q.correct === false);
          const got = (g.perQuestion ?? []).filter((q) => q.correct === true).length;
          return (
            <div key={g.id} className="gw-card">
              <div className="gw-top">
                <strong>{g.title}</strong>
                <span className={`gw-score ${pct != null && pct < 70 ? 'gw-low' : ''}`}>
                  {scoreLabel(g)}{pct != null ? ` · ${pct}%` : ''}
                </span>
              </div>
              <div className="gw-date">{g.gradedAt.toDate().toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</div>
              {g.parentNote && <p className="gw-abi">💌 <strong>Mrs. Abi says:</strong> {g.parentNote}</p>}
              {(g.perQuestion ?? []).length > 0 && (
                <p className="gw-tally">✅ {got} right{missed.length ? ` · ✏️ ${missed.length} to look at again` : ' — all right!'}</p>
              )}
              {missed.length > 0 && !g.retryWaiting && (
                <ul className="gw-missed">
                  {missed.map((q, i) => <li key={i}><strong>{/^\d+$/.test(String(q.questionNumber)) ? `#${q.questionNumber}` : q.questionNumber}:</strong> {q.note}</li>)}
                </ul>
              )}
              {missed.length > 0 && g.retryWaiting && (
                <p className="gw-hold">You have a second chance coming — notes unlock after you do it again!</p>
              )}
            </div>
          );
        })}
        {rows && rows.length > more && (
          <button className="gw-more" onClick={() => setMore(more + SHOW)}>Show older work</button>
        )}
      </div>
    </div>
  );
}
