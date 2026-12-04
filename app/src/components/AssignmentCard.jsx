import { useEffect, useRef, useState } from 'react';
import { OpenKennelAdminButton } from '../pages/KennelPanels';
import { adminPathFor } from '../lib/kennel';
import { Link } from 'react-router-dom';
import { ref, uploadBytes } from 'firebase/storage';
import { storage } from '../lib/firebase';
import PdfViewer from './PdfViewer';
import SubmissionForm from './SubmissionForm';
import WorkViewer from './WorkViewer';
import { MathSprint, SubjectWarmUp } from './KidExtras';
import { markStarted, completeAssignment, resolveContentUrl, undoCompletion, skipForNow, unskip, submitWork, uploadSubmissionFile, todayISO } from '../lib/assignments';
import { reopenAssignment } from '../lib/parentData';

const TYPE_LABELS = {
  reading: '📖 Reading',
  worksheet: '✏️ Worksheet',
  test: '📝 Test',
  memorization: '🗣️ Memorize & recite',
  bible: '🙏 Bible',
  project: '🎨 Project',
  video: '🎬 Video lesson',
  audio: '🎧 Listen & speak',
  task: '⭐ From Mom',
};

// Checkoff-only types have no typed submission: Bible and memorization are done
// with a parent in person; reading, audio, and Mom's extras just need a tap.
// 'video' is NOT here — Math-U-See lessons pair the video with Practice A, and
// the instructions ask for a photo, so those need the upload form.
const CHECKOFF_TYPES = new Set(['bible', 'memorization', 'reading', 'audio', 'task']);

// Bible, memorization, and reading (chapter-with-Mom AND the reading-check
// assessment) all typically involve waiting for a parent before work truly
// begins — auto-starting the clock the instant the card becomes active counts
// that wait as work time, which is exactly what threw off Abi's weekly
// reports. These types wait for an explicit "we're starting" tap instead.
const MANUAL_START_TYPES = new Set(['bible', 'memorization', 'reading']);

// Work that happens off-screen shouldn't start its clock the instant the card
// opens. Beyond the types above, a paper worksheet is the big one: the kid
// opens the card, then goes and fetches the workbook, does it at the table,
// and only comes back to photograph it — all of which was being counted as
// working time.
function startsByHand(assignment) {
  if (MANUAL_START_TYPES.has(assignment.itemType)) return true;
  return assignment.itemType === 'worksheet' && assignment.subjectId === 'math';
}

function clockLabel(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}`;
}

// Gentle pacing nudge for the active item only: compares now against the
// item's target start (with a 10-minute grace) — a goal, never a lock.
function paceLine(targetMinutes, large) {
  const now = new Date();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  if (nowMins < 8 * 60 + 30 || nowMins > 16 * 60) return null; // outside the school-day window
  const diff = nowMins - targetMinutes;
  if (diff <= 10) return large ? '🕘 Right on track!' : '🕘 Right on pace — nice!';
  if (diff <= 40) return large ? '🕘 A little behind — keep going!' : '🕘 A bit behind pace — no stress, just keep moving!';
  return large ? '🕘 Way behind — power time!' : '🕘 Behind pace — buckle down and you can still catch the day!';
}

export default function AssignmentCard({
  assignment, studentId, state, large, memoryWork, targetMinutes, grade,
  parentView, undoable, focused,
}) {
  // state: 'locked' | 'active' | 'done'
  const isActive = state === 'active';
  const [reopening, setReopening] = useState(false);
  const [seeWork, setSeeWork] = useState(false);

  // A card that just changed state gets a moment of animation (a stamp when
  // it's finished, a slide when it's up next). Only on a live change — cards
  // that were already done when the page loaded stay still.
  const prevState = useRef(state);
  const [flash, setFlash] = useState(null);
  useEffect(() => {
    if (prevState.current === state) return undefined;
    prevState.current = state;
    if (state !== 'done' && state !== 'active') return undefined;
    setFlash(state);
    const t = setTimeout(() => setFlash(null), 900);
    return () => clearTimeout(t);
  }, [state]);

  // Abi can always send an item back. A kid can only take back an accidental
  // tap on a check-off item that hasn't been graded yet.
  const canParentReopen = parentView && state === 'done';
  const canKidUndo =
    !parentView && state === 'done' && undoable &&
    assignment.status === 'submitted' && CHECKOFF_TYPES.has(assignment.itemType);

  async function reopen() {
    setReopening(true);
    try {
      await reopenAssignment(assignment.id);
    } finally {
      setReopening(false);
    }
  }

  const needsManualStart = startsByHand(assignment);

  // Start the clock the first time this item becomes the active one — except
  // for types where a parent is typically involved, which wait for the tap
  // below instead of starting the moment the previous item was checked off.
  // NEVER auto-start a future-dated item: the bonus round renders those as
  // active cards, and merely LOOKING at the list was stamping startedAt on
  // days-away work — which later read as 8 hours of "work" apiece.
  // ...and never from a parent's peek view either: Abi browsing a kid's page
  // (today's or a past day's) must not stamp startedAt on their work.
  useEffect(() => {
    const isFuture = assignment.scheduledDate > todayISO();
    if (isActive && !assignment.startedAt && !needsManualStart && !isFuture && !parentView) {
      markStarted(assignment.id).catch(() => {});
    }
  }, [isActive, assignment.id, assignment.startedAt, needsManualStart, assignment.scheduledDate, parentView]);

  async function markDone() {
    await completeAssignment(assignment);
  }

  return (
    <div
      id={`item-${assignment.id}`}
      className={`assignment-card assignment-${state} ${large ? 'assignment-large' : ''} ${focused ? 'assignment-focused' : ''} ${flash ? `assignment-just-${flash}` : ''}`}
    >
      <div className="assignment-header">
        <span className="assignment-type">{assignment.catchUp && state !== 'done' ? '⏰ ' : ''}{TYPE_LABELS[assignment.itemType] ?? assignment.itemType}</span>
        <span className="assignment-title">{assignment.title}</span>
        {targetMinutes != null && state !== 'done' && (
          <span className="assignment-target">🕘 {clockLabel(targetMinutes)}</span>
        )}
        <span className="assignment-time">
          {state === 'done' ? '✅' : state === 'locked' ? '🔒' : `~${assignment.estimatedMinutes} min`}
        </span>
      </div>

      {assignment.skipped && state !== 'done' && !isActive && (
        <div className="reopen-row">
          <button className="reopen-btn" onClick={() => unskip(assignment.id)}>
            ⤴️ Bring it back — do it now
          </button>
          <span className="reopen-hint">It was skipped for later; this puts it back in its spot.</span>
        </div>
      )}

      {canParentReopen && (
        <div className="reopen-row">
          <button className="reopen-btn" onClick={() => setSeeWork((v) => !v)}>
            {seeWork ? 'hide their work' : '👀 See their work'}
          </button>
          <button className="reopen-btn" onClick={reopen} disabled={reopening}>
            {reopening ? 'Reopening…' : '↩️ Let them do this again'}
          </button>
          <span className="reopen-hint">Clears the score and the timer — it goes back on their list.</span>
        </div>
      )}
      {canParentReopen && seeWork && <WorkViewer assignmentId={assignment.id} open />}

      {canKidUndo && (
        <div className="reopen-row">
          <button className="reopen-btn" onClick={() => undoCompletion(assignment.id)}>
            ↩️ Oops — I'm not done yet!
          </button>
        </div>
      )}

      {isActive && (
        <div className="assignment-body">
          {needsManualStart && !assignment.startedAt && (
            <button className="start-now-btn" onClick={() => markStarted(assignment.id).catch(() => {})}>
              ▶ {assignment.itemType === 'worksheet'
                ? (large ? "I have my worksheet — start!" : "I've got my worksheet out — start the clock")
                : (large ? "We're starting!" : "Tap when you actually start — this is what times it")}
            </button>
          )}

          {/* "We need to do Bible later today" — push this card to the end of
              the list and move on; its clock resets so time stays honest. */}
          {!parentView && (
            <button className="skip-btn" onClick={() => skipForNow(assignment.id)}>
              ⏭ {large ? 'Do it later!' : "Skip for now — I'll come back to it"}
            </button>
          )}

          <SubjectWarmUp subjectId={assignment.subjectId} studentId={studentId} large={large} />

          {targetMinutes != null && paceLine(targetMinutes, large) && (
            <p className="pace-line">{paceLine(targetMinutes, large)}</p>
          )}
          {assignment.parentNote && (
            <p className="parent-note">📌 From Mom: {assignment.parentNote}</p>
          )}
          {assignment.parentVoicePath && <MomSays path={assignment.parentVoicePath} />}

          {/* Abi's plan: "2 min at the top of every math hour" — every math
              session, not just the one day out of five with the video lesson.
              Skip only the placement screener, which is its own careful,
              one-time assessment. */}
          {assignment.subjectId === 'math' && assignment.itemType !== 'test' && (
            <MathSprint studentId={studentId} grade={grade ?? 8} large={large} />
          )}
          {assignment.instructions && (
            <p className="assignment-instructions">
              {assignment.instructions}
              {'speechSynthesis' in window && (
                <button
                  className="speak-btn"
                  title="Read it to me"
                  onClick={() => {
                    window.speechSynthesis.cancel();
                    const u = new SpeechSynthesisUtterance(`${assignment.title}. ${assignment.instructions}`);
                    u.rate = 0.95;
                    window.speechSynthesis.speak(u);
                  }}
                >
                  🔈
                </button>
              )}
            </p>
          )}

          {/* Kennel work: each task opens the kennel admin already signed in.
              Layla has no kennel password — the school sign-in IS her key. */}
          {Array.isArray(assignment.kennelTasks) && assignment.kennelTasks.length > 0 && (
            <div className="kennel-task-list">
              {assignment.kennelTasks.map((t, i) => (
                <div key={t.key || i} className="kennel-task">
                  <span><strong>{i + 1}. {t.title}</strong>{t.detail ? ` — ${t.detail}` : ''}</span>
                  <OpenKennelAdminButton next={adminPathFor(t.href)} className="video-link kennel-task-btn">🐶 Do it →</OpenKennelAdminButton>
                </div>
              ))}
            </div>
          )}

          {assignment.subjectId === 'entrepreneurship' && (
            <Link className="video-link" to={parentView ? `/business/${studentId}` : '/business'}>
              💼 Open my Business HQ and do today's task
            </Link>
          )}

          {/* Any item with a site to visit gets its button, whatever its type —
              the label used to always say "math lesson" regardless of subject. */}
          {assignment.externalUrl ? (
            <a className="video-link" href={assignment.externalUrl} target="_blank" rel="noreferrer">
              ▶ {assignment.externalUrl.includes('schoology') ? 'Open Schoology — do my check-in' : assignment.externalUrl.includes('tfmchelsea') ? 'Open TFM — my ministry training' : assignment.subjectId === 'bible' ? 'Open Blue Letter Bible' : assignment.subjectId === 'math' ? 'Open your math lesson' : assignment.subjectId === 'ela' ? 'Open Easy Peasy — my language arts' : 'Open the link'}
            </a>
          ) : assignment.itemType === 'video' ? (
            <p className="video-placeholder">Your math video link is coming soon — ask Mom which lesson to watch.</p>
          ) : null}

          <ChapterAudio assignment={assignment} />

          {assignment.itemType === 'memorization' && memoryWork && (
            <div className="memwork-list">
              <p className="memwork-list-title">📜 Your memory work from Mom:</p>
              <pre className="memwork-list-body">{memoryWork}</pre>
            </div>
          )}

          {assignment.contentPath && !assignment.quiz && (
            assignment.contentPath.endsWith('.mp3')
              ? <LessonAudio path={assignment.contentPath} large={large} />
              : <PdfViewer contentPath={assignment.contentPath} studentId={studentId} />
          )}

          {assignment.itemType === 'audio' && (
            <EchoRecorder assignment={assignment} studentId={studentId} large={large} />
          )}

          {assignment.itemType === 'bible' ? (
            <BibleJournalCheckoff assignment={assignment} studentId={studentId} large={large} onDone={markDone} />
          ) : CHECKOFF_TYPES.has(assignment.itemType) ? (
            <button className="submit-btn" onClick={markDone}>
              {assignment.itemType === 'memorization'
                ? 'I recited it to Mom ✓'
                : assignment.itemType === 'audio'
                  ? 'I said it all out loud ✓'
                  : 'I finished it ✓'}
            </button>
          ) : (
            <SubmissionForm
              assignment={assignment}
              studentId={studentId}
              large={large}
              onSubmitted={() => {}}
            />
          )}
        </div>
      )}
    </div>
  );
}

// Audio players remember where you left off (per track, per device) so a
// snack break doesn't mean starting a 12-minute chapter over.
function useAudioBookmark(path) {
  const audioRef = useRef(null);
  const lastSave = useRef(0);
  const key = `apos:${path}`;

  function onLoadedMetadata() {
    const a = audioRef.current;
    const saved = Number(localStorage.getItem(key));
    if (a && saved > 5 && saved < a.duration - 10) a.currentTime = saved;
  }

  function onTimeUpdate() {
    const a = audioRef.current;
    if (!a) return;
    const now = Date.now();
    if (now - lastSave.current > 3000) {
      lastSave.current = now;
      localStorage.setItem(key, String(a.currentTime));
    }
  }

  function onEnded() {
    localStorage.removeItem(key);
  }

  return { ref: audioRef, onLoadedMetadata, onTimeUpdate, onEnded };
}

// Audio-lesson content (e.g. daily Flip Flop Spanish): a play button that
// resolves the private Storage track and streams it in place.
function LessonAudio({ path, large }) {
  const [url, setUrl] = useState(null);
  const [loading, setLoading] = useState(false);
  const bookmark = useAudioBookmark(path);

  async function load() {
    setLoading(true);
    try {
      setUrl(await resolveContentUrl(path));
    } catch {
      setUrl(null);
    }
    setLoading(false);
  }

  if (url) return <audio className="chapter-audio" controls autoPlay src={url} {...bookmark} />;
  return (
    <button className="video-link" onClick={load} disabled={loading}>
      {loading ? 'Loading…' : large ? '▶ Play my Spanish!' : '▶ Play today\'s lesson'}
    </button>
  );
}

// Say-it-back recorder for Spanish: record yourself echoing the lesson, hear
// it back, and it lands on Mom's "Spanish echoes" shelf automatically.
function EchoRecorder({ assignment, studentId, large }) {
  const [state, setState] = useState('idle'); // idle | recording | saving | done | error
  const [playbackUrl, setPlaybackUrl] = useState(null);
  const recRef = useRef(null);
  const chunksRef = useRef([]);

  async function start() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      chunksRef.current = [];
      rec.ondataavailable = (e) => chunksRef.current.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || 'audio/webm' });
        setPlaybackUrl(URL.createObjectURL(blob));
        setState('saving');
        try {
          await uploadBytes(
            ref(storage, `submissions/${studentId}/echo/${assignment.id}-${Date.now()}.webm`),
            blob
          );
          setState('done');
        } catch {
          setState('done'); // playback still works locally even if upload failed
        }
      };
      rec.start();
      recRef.current = rec;
      setState('recording');
    } catch {
      setState('error');
    }
  }

  function stop() {
    recRef.current?.stop();
  }

  if (state === 'error') return null; // no mic — hide quietly

  return (
    <div className="echo-recorder">
      {state === 'recording' ? (
        <button className="echo-btn echo-btn-rec" onClick={stop}>⏹ {large ? 'Stop!' : 'Stop recording'}</button>
      ) : (
        <button className="echo-btn" onClick={start}>
          🎙️ {large ? 'Say it back!' : state === 'idle' ? 'Record yourself saying it' : 'Record again'}
        </button>
      )}
      {playbackUrl && state !== 'recording' && (
        <span className="echo-play">
          <audio controls src={playbackUrl} />
          {state === 'done' && <em className="echo-sent">Sent to Mom ✓</em>}
          {state === 'saving' && <em className="echo-sent">Saving…</em>}
        </span>
      )}
    </div>
  );
}

// Story of the World audiobook: any history item that names a chapter gets a
// listen button, so the younger kids can hear the story read aloud.
function ChapterAudio({ assignment }) {
  const [url, setUrl] = useState(null);
  const [loading, setLoading] = useState(false);

  const chapter =
    assignment.subjectId === 'history'
      ? assignment.title?.match(/Ch(?:apter|\.)\s*(\d+)/)?.[1]
      : null;

  if (!chapter) return null;

  async function load() {
    setLoading(true);
    try {
      const u = await resolveContentUrl(`curriculum/history/sotw2-audio/chapter-${chapter}.mp3`);
      setUrl(u);
    } catch {
      setUrl('missing');
    }
    setLoading(false);
  }

  if (url && url !== 'missing') {
    return <ChapterAudioPlayer url={url} path={`curriculum/history/sotw2-audio/chapter-${chapter}.mp3`} />;
  }
  if (url === 'missing') return null;
  return (
    <button className="video-link" onClick={load} disabled={loading}>
      {loading ? 'Loading the story…' : `🎧 Listen to Chapter ${chapter}`}
    </button>
  );
}

function ChapterAudioPlayer({ url, path }) {
  const bookmark = useAudioBookmark(path);
  return <audio className="chapter-audio" controls autoPlay src={url} {...bookmark} />;
}

// Abi's recorded voice note on this assignment.
function MomSays({ path }) {
  const [url, setUrl] = useState(null);
  async function load() {
    try { setUrl(await resolveContentUrl(path)); } catch { /* note missing */ }
  }
  if (url) return <audio className="chapter-audio" controls autoPlay src={url} />;
  return <button className="video-link" onClick={load}>▶ Mom says…</button>;
}

// Bible stays a check-off — but a journal photo turns it into real, gradable
// work: the photo becomes a submission, and the grader scores it against the
// week's Name and verse (which live right in the card's instructions).
function BibleJournalCheckoff({ assignment, studentId, large, onDone }) {
  const [files, setFiles] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onPick(e) {
    const picked = Array.from(e.target.files ?? []);
    if (picked.length === 0) return;
    setUploading(true);
    try {
      const paths = [];
      for (const f of picked) paths.push(await uploadSubmissionFile(studentId, todayISO(), f));
      setFiles((prev) => [...prev, ...paths]);
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  }

  async function finish() {
    setBusy(true);
    try {
      if (files.length) {
        await submitWork(assignment, studentId, { responseType: 'file', text: '', fileUrls: files });
      } else {
        await onDone();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bible-checkoff">
      <label className="upload-btn">
        {uploading ? 'Uploading…' : large ? '📷 Add my journal page' : '📷 Add a photo of my journal page (optional)'}
        <input type="file" accept="image/*" multiple onChange={onPick} hidden disabled={uploading} />
      </label>
      {files.length > 0 && (
        <span className="file-count">{files.length} page{files.length > 1 ? 's' : ''} attached — it\'ll get graded!</span>
      )}
      <button className="submit-btn" onClick={finish} disabled={busy || uploading}>
        {busy ? 'Turning in…' : files.length ? 'Turn in my journal ✓' : 'We finished our Bible lesson ✓'}
      </button>
    </div>
  );
}
