import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import {
  watchDashboardAssignments,
  watchStudents,
  waiveAssignment,
  rescheduleAssignment,
  tomorrowISO,
  rememberFamily,
  daysOverdue,
  DONE_STATUSES,
} from '../lib/parentData';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { todayISO } from '../lib/assignments';
import { resolveTheme } from '../config/themes';
import { projectYear } from '../lib/reflow';
import { watchDashboardGrades } from '../lib/grades';
import { computeStruggleFlags } from '../lib/struggles';
import DaysOff from '../components/DaysOff';
import ReviewCard from '../components/ReviewCard';
import MemoryWork from '../components/MemoryWork';
import RecitePanel from '../components/RecitePanel';
import MorningBriefing, { FamilyQuest, EmailPrefs, LowScoreAlert } from '../components/MorningBriefing';
import { SweepPanel, WeekPreview, QuickAdd, EchoShelf } from '../components/PlanningTools';
import { SearchBox } from '../components/AbiExtras';
import ReadingAssessment from '../components/ReadingAssessment';
import SchoolCalendar from '../components/SchoolCalendar';
import BugReport from '../components/BugReport';
import AbiTheme from '../components/AbiTheme';
import { PALETTES } from '../config/themes';
import { PEOPLE, PARENTS } from '../config/students';
import VersusGames from '../components/VersusGames';
import MoveToDate, { MoveAllToDate } from '../components/MoveToDate';
import LiveBoard from '../components/LiveBoard';
import PacketBuilder from '../components/PacketBuilder';
import PushToggle from '../components/PushToggle';
import BibleGrading from '../components/BibleGrading';
import { watchMyGames, awaitingMe } from '../lib/versus';
import './ParentDashboard.css';

const STUDENT_ORDER = ['luke', 'layla', 'logan', 'lazarus'];

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

export default function ParentDashboard() {
  const { logout, personId } = useAuth();
  const navigate = useNavigate();
  const { hash } = useLocation();
  const [students, setStudents] = useState(null);
  const [assignments, setAssignments] = useState(null);
  const [year, setYear] = useState(null); // { family, projectedEnd, targetEnd }
  // The listeners below fetch "today's" items, so they must restart when the
  // date rolls over — a dashboard left open overnight showed yesterday's
  // window and "Nothing scheduled today". Checked each minute and whenever
  // the tab comes back into view.
  const [today, setToday] = useState(todayISO);
  useEffect(() => {
    const check = () => setToday((prev) => (todayISO() === prev ? prev : todayISO()));
    const id = setInterval(check, 60000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  const [grades, setGrades] = useState([]);
  const [calOpen, setCalOpen] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  const [packetOpen, setPacketOpen] = useState(false);
  const [missingKid, setMissingKid] = useState('all');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [myGames, setMyGames] = useState([]);

  // Games the kids have started against this parent — the badge is the only
  // hint they'd get that someone is waiting on a move.
  useEffect(() => {
    if (!personId) return undefined;
    return watchMyGames(personId, setMyGames);
  }, [personId]);
  const pendingMoves = myGames.filter((g) => g.status !== 'over' && awaitingMe(g, personId)).length;

  useEffect(() => {
    const unsubA = watchDashboardAssignments(setAssignments);
    const unsubS = watchStudents(setStudents);
    const unsubG = watchDashboardGrades(setGrades);
    projectYear().then((y) => { rememberFamily(y?.family); setYear(y); }).catch(() => {});
    return () => {
      unsubA();
      unsubS();
      unsubG();
    };
  }, [today]);

  // Email links carry an anchor (#needs-your-eyes). The section only exists
  // once the data has loaded, so scroll when it appears — not just on mount.
  useEffect(() => {
    if (!hash) return;
    const el = document.getElementById(hash.slice(1));
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [hash, students, assignments, grades.length]);

  function refreshYear() {
    projectYear().then((y) => { rememberFamily(y?.family); setYear(y); }).catch(() => {});
  }

  const byStudent = useMemo(() => {
    const map = {};
    STUDENT_ORDER.forEach((id) => {
      map[id] = { today: [], overdue: [] };
    });
    (assignments ?? []).forEach((a) => {
      const bucket = map[a.studentId];
      if (!bucket) return;
      if (a.scheduledDate === today) bucket.today.push(a);
      else if (!DONE_STATUSES.has(a.status)) bucket.overdue.push(a);
    });
    Object.values(map).forEach((b) => b.today.sort((x, y) => x.sequence - y.sequence));
    return map;
  }, [assignments, today]);

  const allMissing = useMemo(
    () =>
      STUDENT_ORDER.flatMap((id) => byStudent[id]?.overdue ?? []).sort(
        (a, b) => a.scheduledDate.localeCompare(b.scheduledDate)
      ),
    [byStudent]
  );

  const shownMissing = useMemo(
    () => (missingKid === 'all' ? allMissing : allMissing.filter((a) => a.studentId === missingKid)),
    [allMissing, missingKid]
  );

  async function bulkMissing(action, label) {
    const n = shownMissing.length;
    if (!n || !window.confirm(`${label} — all ${n} item${n === 1 ? '' : 's'} shown?`)) return;
    setBulkBusy(true);
    try {
      for (const a of shownMissing) await action(a);
    } finally {
      setBulkBusy(false);
    }
  }

  // "All caught up" is a lie if today's list still has open items sitting on
  // it — say so in the SAME sentence instead of leaving a second card (the
  // sweep) to look like it's contradicting this one.
  const openToday = useMemo(
    () => STUDENT_ORDER.reduce(
      (n, id) => n + (byStudent[id]?.today.filter((a) => !DONE_STATUSES.has(a.status)).length ?? 0),
      0
    ),
    [byStudent]
  );

  const struggleFlags = useMemo(
    () => computeStruggleFlags({ grades, assignments: assignments ?? [] }),
    [grades, assignments]
  );
  // Rough scores from today, surfaced on the briefing so a low grade is
  // impossible to miss even if she never opens the email.
  const lowScoresToday = useMemo(() => {
    const titles = {};
    const dates = {};
    for (const a of assignments ?? []) { titles[a.id] = a.title; dates[a.id] = a.scheduledDate; }
    // Only recent work is news. A re-grade of an old page also lands "today",
    // but it shouldn't sound the alarm weeks later.
    const weekAgo = new Date(`${today}T12:00:00`);
    weekAgo.setDate(weekAgo.getDate() - 7);
    const recentFrom = weekAgo.toLocaleDateString('sv-SE');
    return grades
      .filter((g) => {
        const score = g.overriddenScore ?? g.score;
        if (score == null || !(g.maxScore > 0)) return false;
        const when = g.gradedAt?.toDate?.();
        if (!when || when.toLocaleDateString('sv-SE') !== today) return false;
        if (!dates[g.assignmentId] || dates[g.assignmentId] < recentFrom) return false;
        return score / g.maxScore < 0.7;
      })
      .map((g) => ({
        gradeId: g.id,
        assignmentId: g.assignmentId,
        summary: g.misunderstandingSummary ?? '',
        studentId: g.studentId,
        pct: Math.round(((g.overriddenScore ?? g.score) / g.maxScore) * 100),
        title: titles[g.assignmentId] ?? 'an assignment',
      }));
  }, [grades, assignments, today]);

  const reviewQueue = useMemo(
    () => grades.filter((g) => g.needsManualReview).sort((a, b) => (b.gradedAt?.seconds ?? 0) - (a.gradedAt?.seconds ?? 0)),
    [grades]
  );

  if (!students || !assignments) {
    return <div className="loading-screen">Loading the family…</div>;
  }

  const me = PEOPLE[personId] ?? PARENTS[0];
  // Each parent gets their own look. Abi's original pick lives on the legacy
  // `parentTheme` field — keep honouring it until she picks again.
  const myTheme = year?.family?.parentThemes?.[personId]
    ?? (personId === 'abi' ? year?.family?.parentTheme : null)
    ?? { palette: me.palette, avatar: me.emoji };
  const myColors = PALETTES[myTheme.palette] ?? PALETTES.bubblegum;

  return (
    <div className="dash-screen" style={{ '--a-bg': myColors.bg, '--a-accent': myColors.accent, background: myColors.bg }}>
      <header className="dash-header">
        <div>
          <h1>{greeting()}, {me.name} {myTheme.avatar}</h1>
          <p className="dash-date">
            {new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
          </p>
        </div>
        <div className="dash-header-right">
          <button className="dash-logout" onClick={() => setThemeOpen(true)}>✨</button>
          <BugReport studentId={null} large={false} />
          <button className="dash-logout" onClick={() => setCalOpen(true)}>📅 Calendar</button>
          <button className="dash-logout" onClick={() => setPacketOpen(true)}>🖨️ Print packet</button>
          {pendingMoves > 0 && (
            <button
              className="dash-logout dash-games-chip"
              onClick={() => document.getElementById('game-table')?.scrollIntoView({ behavior: 'smooth' })}
            >
              🎲 {pendingMoves} {pendingMoves === 1 ? 'move' : 'moves'} waiting
            </button>
          )}
          {year?.projectedEnd && (
            <span className={`year-chip ${year.projectedEnd > year.targetEnd ? 'year-chip-behind' : ''}`}>
              Last day: <strong>{year.projectedEnd}</strong>
              {year.projectedEnd > year.targetEnd ? ' (past June 3 goal)' : ' ✓ on track'}
            </span>
          )}
          <button className="dash-logout" onClick={logout}>Switch person</button>
        </div>
      </header>

      <LowScoreAlert lowScores={lowScoresToday} students={students} />

      <MorningBriefing
        students={students}
        byStudent={byStudent}
        order={STUDENT_ORDER}
        reviewCount={reviewQueue.length}
      />

      <LiveBoard students={students} byStudent={byStudent} order={STUDENT_ORDER} />

      <SearchBox students={students} />

      <ReadingAssessment students={students} order={STUDENT_ORDER} />

      <section className="student-grid">
        {STUDENT_ORDER.map((id) => {
          const s = students[id];
          if (!s) return null;
          const theme = resolveTheme(id, s.theme);
          const dayList = byStudent[id].today;
          const done = dayList.filter((a) => DONE_STATUSES.has(a.status)).length;
          const current = dayList.find((a) => !DONE_STATUSES.has(a.status));
          const overdueCount = byStudent[id].overdue.length;
          const pct = dayList.length ? Math.round((done / dayList.length) * 100) : 0;
          const complete = dayList.length > 0 && done === dayList.length;

          return (
            <div
              key={id}
              className="student-card student-card-clickable"
              style={{ '--s-header': theme.colors.header, '--s-accent': theme.colors.accent }}
              title={`Open ${s.name}'s page`}
              onClick={() => navigate(`/dashboard/kid/${id}`)}
            >
              <div className="student-card-top">
                <span className="student-card-avatar">{theme.avatar}</span>
                <div>
                  <h2>{s.name}</h2>
                  <span className="student-card-grade">Grade {s.grade}</span>
                </div>
                {overdueCount > 0 && (
                  <span className="overdue-chip">{overdueCount} overdue</span>
                )}
                {complete && <span className="done-chip">Day done 🎉</span>}
              </div>

              {dayList.length === 0 ? (
                <p className="student-card-empty">Nothing scheduled today</p>
              ) : (
                <>
                  <div className="mini-progress">
                    <div className="mini-progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <p className="student-card-status">
                    {complete
                      ? `All ${dayList.length} items finished`
                      : current
                        ? <>Now: <strong>{current.title}</strong> ({done}/{dayList.length} done)</>
                        : `${done}/${dayList.length} done`}
                  </p>
                </>
              )}
            </div>
          );
        })}
      </section>

      <section className="missing-section">
        <h2>Missing work</h2>
        {allMissing.length === 0 ? (
          <p className="missing-empty">
            {openToday > 0
              ? `✅ Nothing overdue from earlier days. ${openToday} item${openToday === 1 ? ' is' : 's are'} still open on today's list, though — that's the end-of-day sweep below.`
              : '✅ Nobody has missing work. All caught up!'}
          </p>
        ) : (
          <>
          <div className="missing-bulk">
            <select value={missingKid} onChange={(e) => setMissingKid(e.target.value)}>
              <option value="all">Everyone ({allMissing.length})</option>
              {STUDENT_ORDER.filter((id) => byStudent[id]?.overdue.length).map((id) => (
                <option key={id} value={id}>{students[id]?.name} ({byStudent[id].overdue.length})</option>
              ))}
            </select>
            <span className="missing-bulk-label">All {shownMissing.length} shown:</span>
            <button disabled={bulkBusy || !shownMissing.length} onClick={() => bulkMissing((a) => rescheduleAssignment(a.id, today), 'Move to today')}>Do today</button>
            <button disabled={bulkBusy || !shownMissing.length} onClick={() => bulkMissing((a) => rescheduleAssignment(a.id, tomorrowISO()), 'Move to tomorrow')}>Tomorrow</button>
            <MoveAllToDate assignments={shownMissing} noun="missing items" />
            <button className="waive-btn" disabled={bulkBusy || !shownMissing.length} onClick={() => bulkMissing((a) => waiveAssignment(a.id), 'Waive (excuse for good)')}>Waive</button>
            {bulkBusy && <span className="missing-bulk-label">Working…</span>}
          </div>
          <ul className="missing-list">
            {shownMissing.map((a) => {
              const s = students[a.studentId];
              const days = daysOverdue(a.scheduledDate);
              return (
                <li key={a.id} className="missing-row">
                  <span className="missing-who">{resolveTheme(a.studentId, s?.theme).avatar} {s?.name}</span>
                  <span className="missing-what">{a.title}</span>
                  <span className={`missing-age ${days > 3 ? 'missing-age-bad' : ''}`}>
                    {days === 1 ? '1 day' : `${days} days`} late
                  </span>
                  <span className="missing-actions">
                    <button onClick={() => rescheduleAssignment(a.id, today)}>Do today</button>
                    <button onClick={() => rescheduleAssignment(a.id, tomorrowISO())}>Tomorrow</button>
                    <MoveToDate assignment={a} compact />
                    <button className="waive-btn" onClick={() => waiveAssignment(a.id)}>Waive</button>
                  </span>
                </li>
              );
            })}
          </ul>
          </>
        )}
      </section>

      <section className="struggle-section">
        <h2>Worth a look</h2>
        {Object.keys(struggleFlags).length === 0 ? (
          <p className="struggle-empty">No struggle patterns detected right now.</p>
        ) : (
          STUDENT_ORDER.filter((id) => struggleFlags[id]?.length).map((id) => (
            <div key={id} className="struggle-card">
              <h3>{resolveTheme(id, students[id]?.theme).avatar} {students[id]?.name}</h3>
              <ul>
                {struggleFlags[id].map((text, i) => (
                  <li key={i}>{text}</li>
                ))}
              </ul>
            </div>
          ))
        )}
      </section>

      {/* anchored: the nightly email links flagged grades to #needs-your-eyes */}
      <section className="review-section" id="needs-your-eyes">
        <h2>Needs your eyes {reviewQueue.length > 0 && <span className="review-count">{reviewQueue.length}</span>}</h2>
        {reviewQueue.length === 0 ? (
          <p className="struggle-empty">Nothing waiting on you. ✅</p>
        ) : (
          <ul className="review-list">
            {reviewQueue.map((g) => (
              <ReviewCard key={g.id} grade={g} studentName={students[g.studentId]?.name ?? g.studentId} />
            ))}
          </ul>
        )}
        {/* Grades the grader was sure about never land here, so say where to
            change one of those. */}
        <p className="review-elsewhere">
          Want to change a score the grader got right? Every grade can be edited in the{' '}
          <Link to="/records">gradebook</Link>.
        </p>
      </section>

      <BibleGrading
        assignments={assignments}
        grades={grades}
        students={students}
        order={STUDENT_ORDER}
      />

      <SweepPanel assignments={assignments} students={students} />

      <WeekPreview students={students} order={STUDENT_ORDER} />

      <QuickAdd students={students} order={STUDENT_ORDER} />

      <FamilyQuest editable />

      <RecitePanel students={students ?? {}} order={STUDENT_ORDER} />

      <EchoShelf students={students} order={STUDENT_ORDER} />

      <MemoryWork students={students} order={STUDENT_ORDER} />

      {/* The kids challenge Mom and Dad from their break room; this is where
          the grown-up plays their turn back. */}
      <section className="games-section" id="game-table">
        <h2>Game table {pendingMoves > 0 && <span className="review-count">{pendingMoves}</span>}</h2>
        {personId
          ? <VersusGames studentId={personId} large={false} />
          : <p className="struggle-empty">Couldn't tell which parent is signed in — sign out and back in to play.</p>}
      </section>

      <EmailPrefs />

      <PushToggle personId={personId} />

      {year?.family && <DaysOff family={year.family} onChanged={refreshYear} />}

      {packetOpen && <PacketBuilder students={students} order={STUDENT_ORDER} onClose={() => setPacketOpen(false)} />}
      {calOpen && <SchoolCalendar onClose={() => setCalOpen(false)} />}
      {themeOpen && (
        <AbiTheme personId={personId} current={myTheme} onClose={() => { setThemeOpen(false); refreshYear(); }} />
      )}

      <p className="records-link-row">
        <Link to="/records" className="records-link">📄 Gradebook & printable records</Link>
        <Link to="/report-cards" className="records-link">🎓 Report cards</Link>
        <Link to="/memory-book" className="records-link">📔 Memory book</Link>
      </p>
    </div>
  );
}

