import { useEffect, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { assignRetry } from '../lib/parentData';

// Puts a "second chance" copy of an assignment back on the kid's list. When
// the retry is graded, the original grade is lifted (capped at passing).
export default function SecondChanceButton({ assignmentId, className = 'grade-see-btn grade-retry-btn' }) {
  const [state, setState] = useState('checking'); // checking | ready | busy | done

  useEffect(() => {
    let live = true;
    getDoc(doc(db, 'assignments', `${assignmentId}-retry`))
      .then((s) => { if (live) setState(s.exists() ? 'done' : 'ready'); })
      .catch(() => { if (live) setState('ready'); });
    return () => { live = false; };
  }, [assignmentId]);

  async function give() {
    setState('busy');
    try {
      const a = await getDoc(doc(db, 'assignments', assignmentId));
      if (!a.exists()) { setState('ready'); return; }
      await assignRetry({ id: assignmentId, ...a.data() });
      setState('done');
    } catch (err) {
      console.error('second chance failed', err);
      setState('ready');
    }
  }

  return (
    <button className={className} disabled={state !== 'ready'} onClick={give}>
      {state === 'done' ? 'on their list ✓' : state === 'busy' ? 'sending…' : '🔁 second chance'}
    </button>
  );
}
