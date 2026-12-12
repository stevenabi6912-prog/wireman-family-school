import { useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { assignRetry } from '../lib/parentData';

// Puts a "second chance" copy of an assignment back on the kid's list. When
// the retry is graded, the original grade is lifted (capped at passing).
// Nothing is read until it's tapped (the gradebook has over a thousand rows),
// and an existing second chance is never overwritten.
export default function SecondChanceButton({ assignmentId, className = 'grade-see-btn grade-retry-btn' }) {
  const [state, setState] = useState('ready'); // ready | busy | done

  async function give() {
    setState('busy');
    try {
      const existing = await getDoc(doc(db, 'assignments', `${assignmentId}-retry`));
      if (!existing.exists()) {
        const a = await getDoc(doc(db, 'assignments', assignmentId));
        if (!a.exists()) { setState('ready'); return; }
        await assignRetry({ id: assignmentId, ...a.data() });
      }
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
