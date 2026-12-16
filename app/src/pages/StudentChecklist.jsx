import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { doc, onSnapshot } from 'firebase/firestore';
import { useAuth } from '../contexts/AuthContext';
import { db } from '../lib/firebase';
import { watchDayAssignments, watchUpcomingAssignments, watchYearSoFar, todayISO, resolveContentUrl } from '../lib/assignments';
import { resolveTheme } from '../config/themes';
import { playDing, playFanfare, isMuted, setMuted } from '../lib/sounds';
import AssignmentCard from '../components/AssignmentCard';
import ThemePicker from '../components/ThemePicker';
import Confetti from '../components/Confetti';
import BreakRoom from '../components/BreakRoom';
import YearTrail from '../components/YearTrail';
import SchoolCalendar from '../components/SchoolCalendar';
import WeeklyReport from '../components/WeeklyReport';
import ExplorerClub from '../components/ExplorerClub';
import BugReport from '../components/BugReport';
import GradedWork from '../components/GradedWork';
import MemoryBlock from '../components/MemoryBlock';
import { FamilyQuest } from '../components/MorningBriefing';
import { VerseOfDay, SurpriseChest, KudosSend, KudosInbox, PersonalRecords, buddyStage } from '../components/KidExtras';
import { tickWork, breakAvailable, minutesUntilBreak, startBreak } from '../lib/breaks';
import { deriveStreakStats } from '../lib/streaks';
import SeasonLayer, { SeasonChip, useSeason } from '../components/SeasonLayer';
import './StudentChecklist.css';

const DONE_STATUSES = new Set(['submitted', 'graded', 'waived']);

const EMPTY_DAY_LINES = [
  'No school today — go build a fort!',
  'Nothing on the list. Free day!',
  'School\'s closed. Adventure time!',
];

function shiftDay(iso, delta) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function cheerLine(done, total, large) {
  if (total === 0 || done === 0) return null;
  const frac = done / total;
  if (frac === 1) return null;
  if (total - done === 1) return large ? 'LAST ONE! 💪' : 'One more to go! 💪';
  if (frac >= 0.5) return large ? 'Over halfway! 🚀' : 'Past halfway — keep rolling! 🚀';
  return large ? 'Great start! 🔥' : 'Nice — momentum! 🔥';
}

export default function StudentChecklist() {
  const { studentId: ownStudentId, logout } = useAuth();
  // Abi peeking: /dashboard/kid/:kidId renders a kid's page under her login.
  const { kidId } = useParams();
  const studentId = kidId ?? ownStudentId;
  const parentView = Boolean(kidId);
  // ?item=<assignmentId> — the nightly email links straight at one card.
  const [searchParams] = useSearchParams();
  const focusItemId = searchParams.get('item');
  const [student, setStudent] = useState(null);
  const [assignments, setAssignments] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [burst, setBurst] = useState(null); // 'small' | 'big' | null
  const [muted, setMutedState] = useState(isMuted());
  const [headerImageUrl, setHeaderImageUrl] = useState(null);
  const [upcoming, setUpcoming] = useState([]); // future-dated items for the bonus round
  const [breakOpen, setBreakOpen] = useState(false);
  const [breakGame, setBreakGame] = useState(null); // jump straight to a game
  const [calOpen, setCalOpen] = useState(false);
  const [gradedOpen, setGradedOpen] = useState(false);
  const [breakReady, setBreakReady] = useState(false);
  const [minsToBreak, setMinsToBreak] = useState(30);
  const [family, setFamily] = useState(null); // pause-the-day + family quest
  const [yearDocs, setYearDocs] = useState(null); // every item dated today or earlier, live
  const [, setMinuteTick] = useState(0); // re-render each minute so clock-based lines stay current
  const [buddyGrew, setBuddyGrew] = useState(null); // { emoji, name } right after the buddy levels up
  const prevBuddy = useRef(null);
  const { season, off: seasonOff, toggle: toggleSeason } = useSeason();
  const prevDone = useRef(null);
  const prevBonusDone = useRef(null);
  const date = todayISO();
  // Earlier days' work, from the year listener already open. (It used to be
  // its own query capped at the 30 OLDEST items of the year — all long done
  // by December — so anything left unfinished recently never showed.)
  const overdueRaw = useMemo(
    () => (yearDocs ?? []).filter((a) => a.scheduledDate < date).sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate)),
    [yearDocs, date]
  );
  // Abi can page back through past school days to reopen work for a redo
  // (e.g. the math lessons that had the wrong book attached). Kids always
  // see today; this only exists under /dashboard/kid/:kidId.
  const [viewDate, setViewDate] = useState(null); // null = today
  const dayShown = parentView && viewDate ? viewDate : date;
  const browsingOtherDay = dayShown !== date;

  useEffect(() => {
    if (!studentId) return;
    const unsubStudent = onSnapshot(doc(db, 'students', studentId), (snap) => {
      if (snap.exists()) setStudent(snap.data());
    });
    const unsubFamily = onSnapshot(doc(db, 'families', 'wireman'), (s) => setFamily(s.data()));
    const unsubYear = watchYearSoFar(studentId, date, setYearDocs);
    const unsubDay = watchDayAssignments(studentId, dayShown, setAssignments);
    const unsubUpcoming = watchUpcomingAssignments(studentId, date, setUpcoming);
    return () => {
      unsubStudent();
      unsubFamily();
      unsubYear();
      unsubDay();
      unsubUpcoming();
    };
  }, [studentId, date, dayShown]);

  // Resolve the kid's optional custom header image (private Storage path)
  useEffect(() => {
    const path = student?.theme?.headerImagePath;
    if (!path) {
      setHeaderImageUrl(null);
      return;
    }
    let cancelled = false;
    resolveContentUrl(path)
      .then((u) => !cancelled && setHeaderImageUrl(u))
      .catch(() => !cancelled && setHeaderImageUrl(null));
    return () => {
      cancelled = true;
    };
  }, [student?.theme?.headerImagePath]);

  // Streaks, badges and personal records all come from the one live year
  // listener — no extra reads when an item is checked off.
  const streakStats = useMemo(
    () => (yearDocs ? deriveStreakStats(yearDocs, date) : null),
    [yearDocs, date]
  );
  const buddy = useMemo(
    () => (streakStats ? { ...buddyStage(streakStats.totalDone), totalDone: streakStats.totalDone } : null),
    [streakStats]
  );

  // The buddy just grew a stage: say so, loudly, once.
  useEffect(() => {
    if (!buddy) return;
    if (prevBuddy.current && prevBuddy.current !== buddy.name) {
      setBuddyGrew({ emoji: buddy.emoji, name: buddy.name });
      playFanfare();
      const t = setTimeout(() => setBuddyGrew(null), 7000);
      prevBuddy.current = buddy.name;
      return () => clearTimeout(t);
    }
    prevBuddy.current = buddy.name;
    return undefined;
  }, [buddy?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  // Catch-up first: unfinished items from earlier days go to the FRONT of
  // today's list (plus any caught-up today, so progress doesn't jump around).
  const combined = useMemo(() => {
    if (!assignments) return null;
    if (browsingOtherDay) return assignments; // a past day shows just that day
    const isToday = (t) => {
      const w = t?.toDate?.();
      return w && todayISO() === `${w.getFullYear()}-${String(w.getMonth() + 1).padStart(2, '0')}-${String(w.getDate()).padStart(2, '0')}`;
    };
    // A past item stays on today's list once done only if the KID finished it
    // today: a check-off they just ticked (status submitted), or work they
    // opened today. updatedAt alone isn't enough — a parent's or the grader's
    // change to an old item also stamps it, which flooded the list with weeks
    // of finished work after a bulk fix.
    const finishedToday = (a) => isToday(a.updatedAt) && (a.status === 'submitted' || isToday(a.startedAt));
    const catchUp = overdueRaw
      .filter((a) => !DONE_STATUSES.has(a.status) || finishedToday(a))
      .map((a) => ({ ...a, catchUp: true }));
    // "Skip for now" sinks an unfinished item below everything else (stable
    // otherwise), so the next subject becomes active and the skipped one
    // waits at the bottom until they come back to it.
    const list = [...catchUp, ...assignments];
    const sinks = (a) => (a.skipped && !DONE_STATUSES.has(a.status) ? 1 : 0);
    // among skipped items, most recently skipped goes LAST (a pending
    // serverTimestamp reads as "just now"), so repeated skips cycle the list
    const skipOrder = (a) => a.skippedAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
    return list
      .map((a, i) => [a, i])
      .sort((x, y) =>
        sinks(x[0]) - sinks(y[0]) ||
        (sinks(x[0]) ? skipOrder(x[0]) - skipOrder(y[0]) : 0) ||
        x[1] - y[1])
      .map(([a]) => a);
  }, [assignments, overdueRaw, browsingOtherDay]);

  // Land on the exact card an email link pointed at: scroll it into view and
  // let the highlight fade. Nothing happens if the item isn't on this page.
  useEffect(() => {
    if (!focusItemId || !combined) return;
    const el = document.getElementById(`item-${focusItemId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focusItemId, combined]);

  // Followed a link to something that isn't on the list in front of her:
  // either worked ahead (it's in the bonus round) or from another day.
  const focusElsewhere = Boolean(focusItemId) && Boolean(combined) && !combined.some((a) => a.id === focusItemId)
    ? (upcoming.some((a) => a.id === focusItemId) ? 'bonus' : 'other-day')
    : null;

  const { doneCount, activeIndex } = useMemo(() => {
    if (!combined) return { doneCount: 0, activeIndex: -1 };
    let done = 0;
    let active = -1;
    for (let i = 0; i < combined.length; i++) {
      if (DONE_STATUSES.has(combined[i].status)) done++;
      else if (active === -1) active = i;
    }
    return { doneCount: done, activeIndex: active };
  }, [combined]);
  const catchUpLeft = combined?.filter((a) => a.catchUp && !DONE_STATUSES.has(a.status)).length ?? 0;

  // The one item a kid may take back themselves: whatever they finished most
  // recently, within the last 15 minutes (an accidental tap, not a change of heart).
  const undoableId = useMemo(() => {
    if (!combined) return null;
    let best = null;
    for (const a of combined) {
      if (!DONE_STATUSES.has(a.status)) continue;
      const when = a.updatedAt?.toDate?.();
      if (when && (!best || when > best.when)) best = { id: a.id, when };
    }
    if (!best) return null;
    return Date.now() - best.when.getTime() < 15 * 60 * 1000 ? best.id : null;
  }, [combined]);

  // ---- pacing guide: the family plan starts school at 8:30. Each item gets
  // a target clock time (8:30 + the estimates of everything before it) so the
  // kids always know roughly where they should be in the day. If Abi paused
  // the day (appointment, errand), every target shifts by that much. ----
  const pauseMinutes = family?.pause?.date === date ? family.pause.minutes : 0;
  const targets = useMemo(() => {
    let t = 8 * 60 + 30 + pauseMinutes;
    if (!combined) return [];
    return combined.map((a) => {
      const start = t;
      t += a.estimatedMinutes ?? 20;
      return start;
    });
  }, [combined, pauseMinutes]);

  const total = combined?.length ?? 0;
  const allDone = total > 0 && activeIndex === -1;

  // ---- bonus round: work ahead, max ONE extra item per subject per day ----
  // "Done ahead today" = future-dated items completed today (updatedAt today).
  const { bonusCandidates, bonusDoneToday, bonusUncapped } = useMemo(() => {
    const doneAheadBySubject = {};
    for (const a of upcoming) {
      if (!DONE_STATUSES.has(a.status)) continue;
      const when = a.updatedAt?.toDate?.();
      if (when && todayISO() === `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`) {
        doneAheadBySubject[a.subjectId] = a;
      }
    }
    // On SCHOOL days: one extra per subject (no six-history binges).
    // On BREAK days (nothing scheduled today): uncapped — items come in
    // plan order, so a day off can be spent doing "the next school day".
    const isBreakDay = (assignments?.length ?? 0) === 0;
    let candidates;
    if (isBreakDay) {
      candidates = upcoming
        .filter((a) => !DONE_STATUSES.has(a.status))
        .sort((x, y) => x.dayIndex - y.dayIndex || x.sequence - y.sequence)
        .slice(0, 10);
    } else {
      const nextBySubject = {};
      for (const a of upcoming) {
        if (DONE_STATUSES.has(a.status)) continue;
        if (doneAheadBySubject[a.subjectId]) continue;
        if (!nextBySubject[a.subjectId]) nextBySubject[a.subjectId] = a;
      }
      candidates = Object.values(nextBySubject).sort((x, y) => x.sequence - y.sequence);
    }
    return {
      bonusCandidates: candidates,
      bonusDoneToday: Object.values(doneAheadBySubject),
      bonusUncapped: isBreakDay,
    };
  }, [upcoming, assignments]);

  // celebrate bonus completions too
  useEffect(() => {
    if (prevBonusDone.current === null) {
      prevBonusDone.current = bonusDoneToday.length;
      return;
    }
    if (bonusDoneToday.length > prevBonusDone.current) {
      playDing(student?.theme?.ding);
      setBurst('small');
    }
    prevBonusDone.current = bonusDoneToday.length;
  }, [bonusDoneToday.length]);

  // Celebrate transitions: ding+confetti per item, fanfare+big confetti for the day
  useEffect(() => {
    if (assignments === null) return;
    if (prevDone.current === null) {
      prevDone.current = doneCount; // first load — no celebration for old progress
      return;
    }
    if (doneCount > prevDone.current) {
      if (allDone) {
        playFanfare();
        setBurst('big');
      } else {
        playDing(student?.theme?.ding);
        setBurst('small');
      }
    }
    prevDone.current = doneCount;
  }, [doneCount, allDone, assignments]);

  // Work clock: one tick per minute while there's an active item on a visible
  // tab. 30 worked minutes earn a 5-minute brain break.
  useEffect(() => {
    if (!studentId) return;
    setBreakReady(breakAvailable(studentId));
    setMinsToBreak(minutesUntilBreak(studentId));
    const t = setInterval(() => {
      setMinuteTick((n) => n + 1);
      if (document.visibilityState === 'visible' && activeIndex >= 0 && !breakOpen) {
        tickWork(studentId);
        setBreakReady(breakAvailable(studentId));
        setMinsToBreak(minutesUntilBreak(studentId));
      }
    }, 60000);
    return () => clearInterval(t);
  }, [studentId, activeIndex, breakOpen]);

  // Once the day is finished — or there was never a day to finish — the break
  // room is just the game room: no countdown, and it doesn't spend the break
  // they earned by working. Breaks are only rationed against work still to do.
  const freePlay = total === 0 || allDone;

  function openBreak(toGame = null) {
    if (!freePlay) {
      startBreak(studentId);
      setBreakReady(false);
      setMinsToBreak(30);
    }
    setBreakGame(toGame);
    setBreakOpen(true);
  }

  function toggleMute() {
    const next = !muted;
    setMuted(next);
    setMutedState(next);
  }

  const theme = resolveTheme(studentId, student?.theme);
  const large = (student?.grade ?? 8) <= 3;
  const firstName = student?.name ?? '';
  const emptyLine = EMPTY_DAY_LINES[date.split('-').reduce((a, b) => a + Number(b), 0) % EMPTY_DAY_LINES.length];
  const cheer = cheerLine(doneCount, total, large);
  const pct = total ? (doneCount / total) * 100 : 0;

  if (!combined) {
    return <div className="loading-screen">Getting your list ready…</div>;
  }

  // "Done by about 1:40": now plus what's left by the estimates, crediting
  // the active item for the time already spent on it. Rounded to 5 minutes —
  // it's a forecast, not a deadline.
  let finishLabel = null;
  if (!browsingOtherDay && total > 0 && !allDone) {
    let remaining = 0;
    for (const a of combined) {
      if (DONE_STATUSES.has(a.status)) continue;
      const est = a.estimatedMinutes ?? 20;
      const startedMs = a.startedAt?.toMillis?.();
      const spent = startedMs ? Math.max(0, (Date.now() - startedMs) / 60000) : 0;
      remaining += startedMs ? Math.max(est - spent, 2) : est;
    }
    const finish = new Date(Math.ceil((Date.now() + remaining * 60000) / 300000) * 300000);
    finishLabel = `${((finish.getHours() + 11) % 12) + 1}:${String(finish.getMinutes()).padStart(2, '0')}`;
  }

  const styleVars = {
    '--t-bg': theme.colors.bg,
    '--t-card': theme.colors.card,
    '--t-accent': theme.colors.accent,
    '--t-accent-soft': theme.colors.accentSoft,
    '--t-header': theme.colors.header,
    '--t-text': theme.colors.darkBg ? '#f2f2f8' : '#2a2a2a',
  };

  return (
    <div className={`checklist-screen ${large ? 'checklist-large' : ''}`} style={styleVars}>
      <SeasonLayer season={season} off={seasonOff} />
      {parentView && (
        <div className="parentview-bar">
          <Link to="/dashboard">← Back to my dashboard</Link>
          <span>You're seeing {firstName}'s page exactly as they do — checking things off here is real.</span>
          <span className="parentview-daynav">
            <button onClick={() => setViewDate(shiftDay(dayShown, -1))} title="Earlier day">◀</button>
            <input
              type="date"
              value={dayShown}
              max={date}
              onChange={(e) => setViewDate(e.target.value >= date ? null : e.target.value)}
            />
            <button onClick={() => setViewDate(shiftDay(dayShown, 1) >= date ? null : shiftDay(dayShown, 1))} disabled={!browsingOtherDay} title="Later day">▶</button>
            {browsingOtherDay
              ? <button className="parentview-today" onClick={() => setViewDate(null)}>Back to today</button>
              : <em>browse an earlier day to reopen past work</em>}
          </span>
        </div>
      )}
      {browsingOtherDay && (
        <div className="focus-miss-bar">
          Looking at {firstName}'s list for <strong>{dayShown}</strong>. Tap “Let them do this again” on anything they should redo — it goes back on their list as catch-up work.
        </div>
      )}
      {focusElsewhere && (
        <div className="focus-miss-bar">
          {focusElsewhere === 'bonus'
            ? 'That one was worked ahead — it belongs to a later day, so it isn\'t on this list.'
            : `That item isn't on ${firstName ? `${firstName}'s` : 'this'} list right now — it was scheduled for another day.`}{' '}
          <Link to="/records">Open the gradebook</Link> to find it.
        </div>
      )}
      <header
        className={`hero-header ${headerImageUrl ? 'hero-header-image' : ''}`}
        style={headerImageUrl ? { backgroundImage: `url(${headerImageUrl})` } : undefined}
      >
        <div className="hero-left">
          <button className="hero-avatar" onClick={() => setPickerOpen(true)} title="Change your look">
            {theme.avatar}
          </button>
          <div>
            <h1>{large ? `Hi ${firstName}!` : `Let's go, ${firstName}!`}</h1>
            <p className="hero-date">
              {new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
            </p>
            <SeasonChip season={season} off={seasonOff} onToggle={toggleSeason} />
          </div>
        </div>
        <div className="hero-actions">
          {breakReady && !allDone && (
            <button className="break-btn" onClick={openBreak}>🧠 {large ? 'Break time!' : 'Brain break earned!'}</button>
          )}
          <button className="mine-btn" onClick={() => setPickerOpen(true)}>✨ {large ? 'My look' : 'Make it mine'}</button>
          <div className="hero-small-actions">
            {student?.business && (
              <Link className="mute-btn biz-hq-btn" to={parentView ? `/business/${studentId}` : '/business'} title="My Business HQ">
                {/Kennel/i.test(student.business) ? '🐾' : '🚜'}
              </Link>
            )}
            <BugReport studentId={studentId} large={large} />
            <button className="mute-btn" onClick={() => setGradedOpen(true)} title="My graded work">📬</button>
            <button className="mute-btn" onClick={() => setCalOpen(true)} title="School calendar">📅</button>
            <button className="mute-btn" onClick={toggleMute} title={muted ? 'Turn sounds on' : 'Turn sounds off'}>
              {muted ? '🔇' : '🔊'}
            </button>
            <button className="logout-btn" onClick={logout}>Switch</button>
          </div>
        </div>
      </header>

      <VerseOfDay large={large} />

      <KudosInbox studentId={studentId} />

      {streakStats && (
        <div className="streak-strip">
          {buddy && (
            <span
              key={buddy.name}
              className="streak-badge streak-buddy"
              title={buddy.next ? `Grows again at ${buddy.next.at} items!` : 'Fully grown!'}
            >
              {buddy.emoji} {buddy.name}{buddy.next && ` · next: ${buddy.next.emoji} at ${buddy.next.at}`}
            </span>
          )}
          {streakStats.streak > 0 && (
            <span className="streak-flame">🔥 {streakStats.streak}-day streak{large ? '!' : ''}</span>
          )}
          {streakStats.badges.map((b) => (
            <span key={b.label} className="streak-badge" title={b.label}>{b.emoji} {b.label}</span>
          ))}
        </div>
      )}

      {buddyGrew && (
        <div className="buddy-grew" role="status">
          <span className="buddy-grew-emoji">{buddyGrew.emoji}</span>
          {large ? `Your buddy grew into a ${buddyGrew.name}!` : `Your study buddy just grew into a ${buddyGrew.name}! Keep feeding it finished work.`}
        </div>
      )}

      {total === 0 && browsingOtherDay ? (
        <div className="empty-day">
          <h2>No school items for {firstName} on {dayShown}.</h2>
        </div>
      ) : total === 0 ? (
        <div className="empty-day">
          <div className="empty-day-emoji">{theme.avatar}</div>
          <h2>{emptyLine}</h2>
          <BonusRound
            candidates={bonusCandidates}
            doneToday={bonusDoneToday}
            studentId={studentId}
            large={large}
            uncapped={bonusUncapped}
          />
          <ExplorerClub large={large} />
          <button className="versus-btn" onClick={() => openBreak('versus')}>
            ⚔️ {large ? 'Play a game with someone!' : 'Play a sibling — or Mom or Dad'}
          </button>
        </div>
      ) : (
        <>
          <div className="progress-zone">
            <div className="progress-track" role="progressbar" aria-valuenow={doneCount} aria-valuemax={total}>
              <div className="progress-fill" style={{ width: `${pct}%` }}>
                {/* keyed on the count so each check-off replays the sweep */}
                {doneCount > 0 && <span key={doneCount} className="progress-shimmer" />}
              </div>
              <span className="progress-runner" style={{ left: `calc(${pct}% - 18px)` }}>
                <span key={doneCount} className="progress-runner-hop">{theme.avatar}</span>
              </span>
              <span className="progress-label">
                {doneCount} of {total} done
              </span>
            </div>
            {catchUpLeft > 0 && (
              <p className="catchup-banner">
                ⏰ {large ? `Finish ${catchUpLeft} from before first!` : `First: ${catchUpLeft} item${catchUpLeft > 1 ? 's' : ''} to catch up from earlier days — then today's list.`}
              </p>
            )}
            {cheer && <p className="cheer-line">{cheer}</p>}
            {finishLabel && (
              <p className="finish-forecast">
                🏁 {large ? `Done by about ${finishLabel}!` : `At this pace you'll be done around ${finishLabel}.`}
              </p>
            )}
          </div>

          {allDone && parentView && (
            <p className="parentview-done">🎉 {firstName} finished everything today. Tap any item below to send it back.</p>
          )}

          {allDone && !parentView ? (
            <div className="day-complete">
              <div className="day-complete-emoji">{theme.avatar}</div>
              <div className="day-complete-burst">🌟🎉🌟</div>
              <h2>{large ? 'ALL DONE! You rock!' : `That's everything — great work today, ${firstName}!`}</h2>
              <p>School's out. Go tell Mom!</p>
              <SurpriseChest studentId={studentId} large={large} />
              <KudosSend studentId={studentId} large={large} />
              {/* Finishing must not lock them out of a sibling game, or the
                  other kid's match would sit waiting forever. */}
              <button className="versus-btn" onClick={() => openBreak('versus')}>
                ⚔️ {large ? 'Play a game with someone!' : 'Play a sibling — or Mom or Dad'}
              </button>
              <BonusRound
                candidates={bonusCandidates}
                doneToday={bonusDoneToday}
                studentId={studentId}
                large={large}
              />
              <ExplorerClub large={large} />
            </div>
          ) : (
            <div className="assignment-list">
              {combined.map((a, i) => (
                <AssignmentCard
                  key={a.id}
                  assignment={a}
                  studentId={studentId}
                  large={large}
                  memoryWork={student?.memoryWork}
                  targetMinutes={targets[i]}
                  grade={student?.grade}
                  parentView={parentView}
                  undoable={a.id === undoableId}
                  focused={a.id === focusItemId}
                  state={DONE_STATUSES.has(a.status) ? 'done' : i === activeIndex ? 'active' : 'locked'}
                />
              ))}
            </div>
          )}
        </>
      )}

      <MemoryBlock studentId={studentId} large={large} />

      <WeeklyReport studentId={studentId} justFinished={allDone} yearDocs={yearDocs} streak={streakStats?.streak ?? 0} />

      <FamilyQuest />

      <PersonalRecords stats={streakStats} large={large} />

      <YearTrail docs={yearDocs} family={family} avatar={theme.avatar} buddy={buddy} />

      {burst && <Confetti size={burst} style={student?.theme?.confetti} onDone={() => setBurst(null)} />}

      {breakOpen && (
        <BreakRoom
          studentId={studentId}
          large={large}
          initialGame={breakGame}
          unlimited={freePlay}
          noSchoolToday={total === 0}
          onClose={() => { setBreakOpen(false); setBreakGame(null); }}
        />
      )}

      {calOpen && <SchoolCalendar onClose={() => setCalOpen(false)} />}
      {gradedOpen && <GradedWork studentId={studentId} large={large} onClose={() => setGradedOpen(false)} />}

      {pickerOpen && (
        <ThemePicker
          studentId={studentId}
          current={{
            palette: theme.palette,
            avatar: theme.avatar,
            headerImagePath: student?.theme?.headerImagePath ?? null,
            ding: student?.theme?.ding ?? 'classic',
            confetti: student?.theme?.confetti ?? 'classic',
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}

// Work ahead after the day is done: the NEXT item from each subject, one
// extra per subject per day. Worked-ahead items keep their future date, so
// that day starts already partly finished.
function BonusRound({ candidates, doneToday, studentId, large, uncapped }) {
  const [open, setOpen] = useState(false);

  if (candidates.length === 0 && doneToday.length === 0) return null;

  return (
    <div className="bonus-round">
      {doneToday.length > 0 && (
        <p className="bonus-banked">
          🏦 {doneToday.length} bonus item{doneToday.length > 1 ? 's' : ''} banked for later days!
        </p>
      )}
      {candidates.length > 0 && !open && (
        <button className="bonus-open-btn" onClick={() => setOpen(true)}>
          {large ? '⚡ Do more!' : '⚡ Feeling unstoppable? Get a head start'}
        </button>
      )}
      {open && candidates.length > 0 && (
        <div className="bonus-list">
          <p className="bonus-hint">
            {uncapped
              ? (large ? 'Day off — do as much as you want!' : 'It\'s a day off — no limits today. Items come in order; everything you finish is banked.')
              : (large ? 'Pick one from each — tomorrow gets easier!' : 'One bonus item per subject — anything you finish is already done when its day comes.')}
          </p>
          {candidates.map((a) => (
            <AssignmentCard
              key={a.id}
              assignment={a}
              studentId={studentId}
              large={large}
              state="active"
            />
          ))}
        </div>
      )}
    </div>
  );
}
