import { useState } from 'react';
import { saveStudentNote } from '../lib/grades';

// Abi's note to the kid. It shows up with the graded work on their page.
export default function StudentNote({ grade }) {
  const [text, setText] = useState(grade.parentNote ?? '');
  const [state, setState] = useState('idle'); // idle | saving | saved
  const changed = text.trim() !== (grade.parentNote ?? '');

  async function save() {
    setState('saving');
    try {
      await saveStudentNote(grade.id ?? grade.assignmentId, text);
      setState('saved');
    } catch (err) {
      console.error('note save failed', err);
      setState('idle');
    }
  }

  return (
    <div className="student-note">
      <label>
        💌 Note to {grade.studentId ? 'the student' : 'them'} (they see it with their graded work)
        <textarea
          rows={2}
          value={text}
          placeholder="e.g. Great job on the first half! Look again at #8 and #9."
          onChange={(e) => { setText(e.target.value); setState('idle'); }}
        />
      </label>
      <button className="grade-see-btn" disabled={!changed || state === 'saving'} onClick={save}>
        {state === 'saving' ? 'Saving…' : state === 'saved' && !changed ? 'Sent ✓' : 'Send note'}
      </button>
    </div>
  );
}
