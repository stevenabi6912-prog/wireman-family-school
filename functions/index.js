import { onRequest, onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentUpdated, onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import admin from 'firebase-admin';
import Anthropic from '@anthropic-ai/sdk';
import { PDFDocument } from 'pdf-lib';
import nodemailer from 'nodemailer';

admin.initializeApp();

export { buildDayPacket, pushOnAssignment, pushOnGrade } from './extras.js';
export { kennelDailyTask, runKennelTaskNow } from './kennel.js';

// The Claude API caps PDF documents at ~100 pages; curriculum teacher guides
// run to 300+. keyPath/contentPath carry a "#page=N" anchor pointing at the
// relevant answers, so slice a window of pages around the anchor instead of
// sending the whole book.
const KEY_PAGE_WINDOW = 10;

async function sliceKeyPdf(buf, anchorPage) {
  const src = await PDFDocument.load(buf, { ignoreEncryption: true });
  const total = src.getPageCount();
  if (total <= 95 && !anchorPage) return buf; // small enough to send whole

  const start = Math.max(0, (anchorPage ? anchorPage - 1 : 0));
  const end = Math.min(total, start + KEY_PAGE_WINDOW);
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, Array.from({ length: end - start }, (_, i) => start + i));
  pages.forEach((p) => out.addPage(p));
  return Buffer.from(await out.save());
}

// The Anthropic API key lives only here, as a Firebase secret — never in
// frontend code. Set it with: firebase functions:secrets:set ANTHROPIC_API_KEY
const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
// Gmail app password for outbound mail — set with:
//   firebase functions:secrets:set SMTP_PASSWORD
const SMTP_PASSWORD = defineSecret('SMTP_PASSWORD');
const SMTP_USER = 'stevenabi6912@gmail.com';

const GRADING_MODEL = 'claude-sonnet-5';

export const health = onRequest((req, res) => {
  res.json({ ok: true });
});

// Only a trailing #page=N is an anchor. A photo named "Photo on 11-24-26 at
// 2.33 PM #4.jpeg" has a # in its real name; cutting there lost the file.
const stripAnchor = (p) => String(p).replace(/#page=\d+$/, '');

async function fetchStorageBase64(path) {
  const clean = stripAnchor(path);
  const [buf] = await admin.storage().bucket().file(clean).download();
  return buf.toString('base64');
}

async function fetchKeyPdfBase64(keyPath) {
  const [clean, anchor] = keyPath.split('#');
  const [buf] = await admin.storage().bucket().file(clean).download();
  const pageMatch = anchor?.match(/page=(\d+)/);
  const anchorPage = pageMatch ? Number(pageMatch[1]) : null;
  const sliced = await sliceKeyPdf(buf, anchorPage);
  return sliced.toString('base64');
}

function mediaTypeFor(path) {
  const p = stripAnchor(path).toLowerCase();
  if (p.endsWith('.pdf')) return 'application/pdf';
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

async function gradeWithClaude({ apiKey, assignment, submission, student, keyB64, parentNotes }) {
  const client = new Anthropic({ apiKey });

  // keyB64 may be null (clean-up items are graded keyless — the question
  // lives in the assignment's instructions, so there's no PDF to attach).
  const content = [];
  if (keyB64) {
    content.push({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: keyB64 },
      title: 'Answer key / teacher guide',
    });
  }

  // Photos of paper work, if any
  for (const filePath of submission.fileUrls ?? []) {
    let mt = mediaTypeFor(filePath);
    let b64;
    if (mt === 'application/pdf') {
      b64 = await fetchStorageBase64(filePath);
    } else {
      // iPhone photos can arrive as HEIC, which the grader can't read —
      // convert those to JPEG; label everything else by its real bytes.
      const [buf] = await admin.storage().bucket().file(stripAnchor(filePath)).download();
      const brand = buf.subarray(4, 12).toString('latin1');
      if (/^ftyp(heic|heix|hevc|hevx|mif1|msf1)/.test(brand)) {
        const { default: heicConvert } = await import('heic-convert');
        b64 = Buffer.from(await heicConvert({ buffer: buf, format: 'JPEG', quality: 0.85 })).toString('base64');
        mt = 'image/jpeg';
      } else {
        if (buf[0] === 0x89 && buf[1] === 0x50) mt = 'image/png';
        else if (buf[0] === 0xff && buf[1] === 0xd8) mt = 'image/jpeg';
        else if (buf.subarray(8, 12).toString('latin1') === 'WEBP') mt = 'image/webp';
        b64 = buf.toString('base64');
      }
    }
    if (mt === 'application/pdf') {
      content.push({ type: 'document', source: { type: 'base64', media_type: mt, data: b64 } });
    } else {
      content.push({ type: 'image', source: { type: 'base64', media_type: mt, data: b64 } });
    }
  }

  content.push({
    type: 'text',
    text: [
      `You are grading a homeschool assignment for a grade ${student.grade} student.`,
      `Assignment: ${assignment.title}`,
      assignment.instructions ? `Instructions given to the student: ${assignment.instructions}` : '',
      assignment.contentPath ? `The assignment came from: ${assignment.contentPath}` : '',
      '',
      'Typed answers from the student:',
      submission.text || '(none — see attached photos of paper work)',
      '',
      keyB64
        ? 'Use the attached answer key / teacher guide to grade. Be encouraging but accurate,'
        : 'There is no answer key for this item. Grade on whether the student\'s reply correctly answers the question posed in the instructions above. Be encouraging but accurate,',
      'and calibrate expectations to the student\'s grade level.',
      parentNotes ? `\nThe parent has set these grading preferences — follow them:\n${parentNotes}` : '',
      '',
      // Fix It! Grammar was coming back out of 1, 2 or 3 (the whole passage as
      // one "question", or one point per category) when a day's passage calls
      // for 30-40 separate corrections. Abi: the total is the number of
      // corrections the assignment calls for.
      /fix\s*it/i.test(assignment.title || '') ? [
        'FIX IT! GRAMMAR — how to count this assignment (this overrides any other way of counting):',
        `- Grade ONLY the day named in the title ("${assignment.title}"). The key page covers the whole week; find that day's passage on it.`,
        '- Using the teacher key for that day, list EVERY individual correction and marking the passage calls for, one perQuestion entry each: every indent, every capital letter fixed, every punctuation mark added or removed (each comma, quotation mark, apostrophe and end mark separately), every usage or homophone fix, and every required label (each part of speech, each subject-verb pair, each clause, each phrase, each numbered sentence opener).',
        '- Never score the passage as one item, and never give one point per category: "commas" is not one entry — if the key calls for four comma fixes, that is four entries. A typical day comes to roughly 30 to 40 entries.',
        '- maxScore is the number of corrections the key calls for that day, whether or not the student attempted them. An entry is correct when the student made that correction, either in the marked-up page or in the rewritten sentences; a correction the student missed, or got wrong, is an entry marked false.',
        '- Name each entry so the parent can find it, e.g. "comma after \'down\'" or "label: \'quickly\' adv". Leave the note empty when correct.',
        '- If the student changed something the key did not call for and it made the sentence wrong, add one false entry for it.',
        '',
      ].join('\n') : '',
      '',
      'SCORING DISCIPLINE — these rules are absolute:',
      '1. perQuestion must list EVERY problem the student was assigned, one entry each.',
      '2. If the page or the parent wrote a note assigning a subset (e.g. "odds only", "evens only", "just 1-10"), grade ONLY that subset — perQuestion lists only those problems and maxScore is the subset size.',
      '3. POINT VALUES: if the student\'s page prints point values (e.g. "100 points possible", "I. Simplify. (4 points each)", "(10 points)"), you MUST use them — give every perQuestion entry a "points" field with that problem\'s printed value. maxScore is then the sum of all entries\' points (it should match the printed total, e.g. 100), and score is the sum of points for entries marked correct. If no point values are printed anywhere, every problem is worth 1 point and you may leave "points" out.',
      '4. No partial credit and no adjustments outside perQuestion — if something deserves partial credit, say so in the note but mark it true or false; a true entry earns its full points, a false entry earns 0.',
      '5. Before responding, recount: sum the points of the true entries and confirm it equals score; sum all entries\' points and confirm it equals maxScore. A mismatch is a wrong grade.',
      '',
      'Respond with ONLY a JSON object, no other text, in this exact shape:',
      '{"score": <points earned>, "maxScore": <points possible>,',
      ' "perQuestion": [{"questionNumber": "<n>", "points": <printed point value, or 1>, "correct": true|false, "note": "<short note if wrong, else empty>"}],',
      ' "misunderstandingSummary": "<1-2 sentences on what the student misunderstood, or empty string if nothing>",',
      ' "confidence": "high"|"low"}',
      'Use "low" confidence when the answer key doesn\'t clearly cover this material,',
      'the student\'s work is illegible/ambiguous, or you had to guess which exercise was assigned.',
    ].filter(Boolean).join('\n'),
  });

  // The model thinks before it answers, and that thinking counts against
  // max_tokens: a page of graphing or multi-step algebra used up 8000 before
  // any JSON was written. Streamed so the larger ceiling can't time out.
  const msg = await client.messages
    .stream({
      model: GRADING_MODEL,
      max_tokens: 40000,
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content }],
    })
    .finalMessage();

  const text = msg.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(
      `No JSON in grading response (stop_reason=${msg.stop_reason}, blocks=${msg.content.map((b) => b.type).join(',')}): ${text.slice(0, 200)}`
    );
  }
  return JSON.parse(jsonMatch[0]);
}

// ---------------------------------------------------------------------------
// Post-grade follow-ups. When a grade lands with a real miss (score below 80%
// and the grader noted a misunderstanding):
//   1. Review deck — one kid-friendly multiple-choice question targeting the
//      misunderstanding, appended to reviewDecks/{studentId} for the kids'
//      break-time trivia game.
//   2. Next-day clean-up — a 5-minute practice item scheduled for tomorrow
//      (deterministic id assignments/{studentId}-cleanup-{tomorrowISO}, so at
//      most one clean-up per kid per day).
// ---------------------------------------------------------------------------

// Grade levels for age-appropriate wording, if the student doc lacks one.
const FOLLOWUP_GRADE_FALLBACK = { luke: 8, layla: 8, logan: 5, lazarus: 3 };

function detroitTomorrowIso() {
  const d = new Date(isoToday() + 'T12:00:00');
  d.setDate(d.getDate() + 1);
  return d.toLocaleDateString('sv-SE'); // YYYY-MM-DD
}

// The real next SCHOOL day, not just tomorrow's date on the wall calendar —
// mirrors app/src/lib/calendar.js's buildCalendar predicate exactly. Without
// this, a clean-up graded right before a gap (early-start days, a blockout, a
// holiday) lands on a day with no school at all and never gets reached.
async function nextSchoolDayAfter(db, fromIsoExclusive) {
  const famSnap = await db.doc('families/wireman').get();
  const fam = famSnap.exists ? famSnap.data() : null;
  if (!fam) return detroitTomorrowIso(); // no calendar on file — fall back rather than throw

  const { schoolYearStart, schoolDays = [], holidays = [], blockouts = [], extraDays = [] } = fam;
  const inAnyRange = (iso, ranges) => (ranges ?? []).some((r) => iso >= r.start && iso <= r.end);

  const d = new Date(fromIsoExclusive + 'T12:00:00');
  for (let i = 0; i < 60; i++) { // 60-day safety cap — well past any real gap
    d.setDate(d.getDate() + 1);
    const iso = d.toLocaleDateString('sv-SE');
    const isoWeekday = ((d.getDay() + 6) % 7) + 1; // Mon=1..Sun=7
    const isSchoolDay =
      extraDays.includes(iso) ||
      (iso >= schoolYearStart && schoolDays.includes(isoWeekday) && !inAnyRange(iso, holidays) && !inAnyRange(iso, blockouts));
    if (isSchoolDay) return iso;
  }
  return detroitTomorrowIso(); // shouldn't happen — same fallback rather than throw
}

// One text-only Claude call; returns the concatenated text blocks.
async function askClaudeShort(prompt) {
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
  const msg = await client.messages.create({
    model: GRADING_MODEL,
    max_tokens: 1000,
    messages: [{ role: 'user', content: prompt }],
  });
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

// Defensive JSON extraction — returns null instead of throwing.
function extractJsonBlock(text) {
  const match = text?.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

async function addReviewCard({ db, student, studentId, assignment, assignmentId, result }) {
  if (NO_REAL_WORK.test(result.misunderstandingSummary ?? '')) return;
  const grade = student.grade ?? FOLLOWUP_GRADE_FALLBACK[studentId] ?? 5;
  const text = await askClaudeShort([
    `A grade ${grade} homeschool student just missed part of a ${assignment.subjectId ?? ''} assignment titled "${assignment.title ?? ''}".`,
    `The grader noted this misunderstanding: "${result.misunderstandingSummary}"`,
    '',
    `Write ONE kid-friendly multiple-choice review question targeting exactly that misunderstanding, age-appropriate for grade ${grade}. It will appear in the kids' break-time trivia game, so keep it fun but on-concept.`,
    '',
    'Respond with ONLY a JSON object, no other text, in this exact shape:',
    '{"question": "<the question>", "choices": ["<option 1>", "<option 2>", "<option 3>", "<option 4>"],',
    ' "answerIndex": <0-3 index of the correct choice>, "explanation": "<one encouraging sentence explaining the right answer>"}',
  ].join('\n'));

  const card = extractJsonBlock(text);
  if (
    !card
    || typeof card.question !== 'string' || !card.question.trim()
    || !Array.isArray(card.choices) || card.choices.length !== 4
    || !Number.isInteger(card.answerIndex) || card.answerIndex < 0 || card.answerIndex > 3
  ) {
    console.warn(`review card skipped for ${assignmentId} — unusable model response`);
    return;
  }

  // Read-modify-write (arrayUnion can't carry serverTimestamp, and we cap the
  // deck anyway) — keep only the 25 newest cards.
  const deckRef = db.doc(`reviewDecks/${studentId}`);
  const deckSnap = await deckRef.get();
  const cards = deckSnap.exists && Array.isArray(deckSnap.data().cards) ? deckSnap.data().cards : [];
  cards.push({
    question: card.question.trim(),
    choices: card.choices.map(String),
    answerIndex: card.answerIndex,
    explanation: String(card.explanation ?? '').trim(),
    subjectId: assignment.subjectId ?? null,
    sourceAssignmentId: assignmentId,
    createdAt: new Date().toISOString(), // NOT serverTimestamp — inside an array
  });
  await deckRef.set({
    studentId,
    cards: cards.slice(-25),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
}

// When the grader's note says there was no real work (a bare "Done", blank
// page), there is no misunderstanding to practice: the kid hasn't learned
// the material yet, so a "review" of it would just be a surprise quiz.
const NO_REAL_WORK = /did not (provide|submit|show|include|write|answer)|didn'?t (provide|submit|show|include|write|answer)|no (actual |real )?(answers?|work|content|response)|(just|only|simply) (typed|wrote|said|entered) ['"“]?(done|ok|finished)|\bblank\b|nothing (was )?(submitted|written|provided)/i;

async function scheduleCleanupItem({ db, student, studentId, assignment, assignmentId, result }) {
  if (assignment.cleanupFor) return; // never chain a clean-up off a clean-up
  if (NO_REAL_WORK.test(result.misunderstandingSummary ?? '')) return;

  const nextDay = await nextSchoolDayAfter(db, isoToday());
  // Deterministic id doubles as the "already scheduled?" check and enforces
  // max one clean-up per kid per real school day (Firestore can't query !=
  // on a missing cleanupFor field).
  const cleanupRef = db.doc(`assignments/${studentId}-cleanup-${nextDay}`);
  if ((await cleanupRef.get()).exists) return;

  const grade = student.grade ?? FOLLOWUP_GRADE_FALLBACK[studentId] ?? 5;
  const text = await askClaudeShort([
    `A grade ${grade} homeschool student misunderstood a concept on a ${assignment.subjectId ?? ''} assignment titled "${assignment.title ?? ''}".`,
    `The grader noted: "${result.misunderstandingSummary}"`,
    '',
    `Write ONE short practice question (plain text, about 5 minutes of work, not multiple choice) directly on the misunderstood concept, age-appropriate for grade ${grade}. Also give a 3-6 word label naming the concept.`,
    '',
    'Respond with ONLY a JSON object, no other text, in this exact shape:',
    '{"conceptLabel": "<3-6 word concept label>", "question": "<the practice question, plain text>"}',
  ].join('\n'));

  const parsed = extractJsonBlock(text);
  if (!parsed || typeof parsed.question !== 'string' || !parsed.question.trim()) {
    console.warn(`clean-up skipped for ${assignmentId} — unusable model response`);
    return;
  }
  const label = String(parsed.conceptLabel ?? 'yesterday\'s concept').trim().slice(0, 60);

  // create() (not set) so a concurrent grading run can't double-write.
  await cleanupRef.create({
    studentId,
    scheduledDate: nextDay,
    originalDate: nextDay,
    sequence: 45,
    status: 'not_started',
    waivedReason: null,
    subjectId: assignment.subjectId ?? null,
    itemType: 'worksheet',
    estimatedMinutes: 5,
    title: `Clean-up: ${label}`,
    instructions: `${parsed.question.trim()}\n\nType your answer below — this is just to lock it in from yesterday.`,
    contentPath: null,
    keyPath: null,
    externalUrl: null,
    cleanupFor: assignmentId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function runGrading(submissionId, submission) {
  const db = admin.firestore();

  const assignmentSnap = await db.doc(`assignments/${submission.assignmentId}`).get();
  if (!assignmentSnap.exists) {
    console.error(`Assignment ${submission.assignmentId} not found for submission ${submissionId}`);
    return;
  }
  const assignment = assignmentSnap.data();
  // A submission may only grade its own assignment, for its own kid. Without
  // this, a hand-made submission could point at a sibling's assignment and
  // overwrite that grade. (Every real submission's id is its assignment's id.)
  if (submissionId !== submission.assignmentId || assignment.studentId !== submission.studentId) {
    console.error(`Refused: submission ${submissionId} (${submission.studentId}) does not match assignment ${submission.assignmentId} (${assignment.studentId})`);
    return;
  }

  const studentSnap = await db.doc(`students/${submission.studentId}`).get();
  const student = studentSnap.exists ? studentSnap.data() : { grade: 5 };

  const gradeRef = db.doc(`grades/${submission.assignmentId}`);

  // Abi's learned grading preferences for this subject (see gradingTuneUp)
  const notesSnap = await db.doc(`gradingNotes/${assignment.subjectId}`).get();
  const parentNotes = notesSnap.exists ? notesSnap.data().notes : null;

  // No answer key → route to Abi's manual review queue instead of guessing.
  // Exceptions, both deliberately keyless and auto-graded from instructions:
  // clean-up items (cleanupFor set), and entrepreneurship — Luke's daily
  // business-admin work is graded on completion, not answers, and a manual
  // review every school day would bury Abi's queue.
  if (!assignment.keyPath && !assignment.cleanupFor && !['entrepreneurship', 'bible'].includes(assignment.subjectId)) {
    await gradeRef.set({
      assignmentId: submission.assignmentId,
      studentId: submission.studentId,
      subjectId: assignment.subjectId,
      score: null,
      maxScore: null,
      perQuestion: [],
      misunderstandingSummary: '',
      confidence: 'low',
      needsManualReview: true,
      reviewReason: 'No answer key on file for this assignment',
      gradedBy: null,
      overriddenScore: null,
      gradedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await assignmentSnap.ref.update({ status: 'graded' });
    return;
  }

  try {
    const keyB64 = assignment.keyPath ? await fetchKeyPdfBase64(assignment.keyPath) : null;
    const result = await gradeWithClaude({
      apiKey: ANTHROPIC_API_KEY.value(),
      assignment,
      submission,
      student,
      keyB64,
      parentNotes,
    });

    // Backstop: the per-question list is the grade — the headline numbers
    // must agree with it (the model occasionally invented half-points or a
    // maxScore unrelated to the questions it actually marked). Each entry is
    // worth its printed point value (e.g. "4 points each"), or 1 if the page
    // prints none.
    if (Array.isArray(result.perQuestion) && result.perQuestion.length > 0) {
      const worth = (q) => (Number.isFinite(Number(q.points)) && Number(q.points) > 0 ? Number(q.points) : 1);
      const earned = result.perQuestion.reduce((t, q) => t + (q.correct === true ? worth(q) : 0), 0);
      const possible = result.perQuestion.reduce((t, q) => t + worth(q), 0);
      if (result.score !== earned || result.maxScore !== possible) {
        console.warn(`grade reconciled for ${submission.assignmentId}: ${result.score}/${result.maxScore} -> ${earned}/${possible}`);
        result.score = earned;
        result.maxScore = possible;
      }
    }

    await gradeRef.set({
      assignmentId: submission.assignmentId,
      studentId: submission.studentId,
      subjectId: assignment.subjectId,
      retryOf: assignment.retryOf ?? null,
      score: result.score,
      maxScore: result.maxScore,
      perQuestion: result.perQuestion ?? [],
      misunderstandingSummary: result.misunderstandingSummary ?? '',
      confidence: result.confidence === 'low' ? 'low' : 'high',
      needsManualReview: result.confidence === 'low',
      reviewReason: result.confidence === 'low' ? 'Grader was not confident — please spot-check' : null,
      gradedBy: GRADING_MODEL,
      overriddenScore: null,
      gradedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await assignmentSnap.ref.update({ status: 'graded' });

    // Second chance: a retry's better score lifts the ORIGINAL grade, capped
    // at passing (family.retryCapPct, default 70) — Abi's extra-credit rule.
    if (assignment.retryOf && result.score != null && result.maxScore > 0) {
      try {
        const origRef = db.doc(`grades/${assignment.retryOf}`);
        const origSnap = await origRef.get();
        if (origSnap.exists) {
          const orig = origSnap.data();
          const famSnap = await db.doc('families/wireman').get();
          const cap = famSnap.data()?.retryCapPct ?? 70;
          const retryPct = (result.score / result.maxScore) * 100;
          const origPct = orig.maxScore > 0 ? (((orig.overriddenScore ?? orig.score) ?? 0) / orig.maxScore) * 100 : 0;
          const liftedPct = Math.min(retryPct, cap);
          if (orig.maxScore > 0 && liftedPct > origPct) {
            const lifted = Math.round((orig.maxScore * liftedPct) / 100 * 10) / 10;
            await origRef.update({
              overriddenScore: lifted,
              retryNote: `Second chance taken: scored ${result.score}/${result.maxScore} on the retry — grade lifted to ${Math.round(liftedPct)}% (capped at ${cap}%).`,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        }
      } catch (err) {
        console.error(`retry lift failed for ${assignment.retryOf}:`, String(err).slice(0, 200));
      }
    }

    // Post-grade follow-ups on a real miss (below 80% with a noted
    // misunderstanding). Each is isolated in its own try/catch — a failure
    // here must never break grading itself.
    const realMiss = result.score != null && result.maxScore > 0
      && result.score / result.maxScore < 0.8
      && (result.misunderstandingSummary ?? '').trim();
    if (realMiss) {
      const followUpCtx = {
        db,
        student,
        studentId: submission.studentId,
        assignment,
        assignmentId: submission.assignmentId,
        result,
      };
      try {
        await addReviewCard(followUpCtx);
      } catch (err) {
        console.error(`review card failed for ${submission.assignmentId}:`, String(err).slice(0, 200));
      }
      try {
        await scheduleCleanupItem(followUpCtx);
      } catch (err) {
        console.error(`clean-up scheduling failed for ${submission.assignmentId}:`, String(err).slice(0, 200));
      }
    }
  } catch (err) {
    console.error(`Grading failed for ${submissionId}:`, err);
    await gradeRef.set({
      assignmentId: submission.assignmentId,
      studentId: submission.studentId,
      subjectId: assignment.subjectId,
      score: null,
      maxScore: null,
      perQuestion: [],
      misunderstandingSummary: '',
      confidence: 'low',
      needsManualReview: true,
      reviewReason: `Auto-grading errored (${String(err).slice(0, 140)}) — grade manually`,
      gradedBy: null,
      overriddenScore: null,
      gradedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
}

// Draft -> submitted transition on update
export const gradeSubmission = onDocumentUpdated(
  { document: 'submissions/{submissionId}', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 540, memory: '512MiB' },
  async (event) => {
    const before = event.data.before.data();
    const after = event.data.after.data();
    if (before.isDraft === false || after.isDraft !== false) return;
    await runGrading(event.params.submissionId, after);
  }
);

// Direct submit with no prior draft (created already submitted)
export const gradeSubmissionOnCreate = onDocumentCreated(
  { document: 'submissions/{submissionId}', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 540, memory: '512MiB' },
  async (event) => {
    const data = event.data.data();
    if (data.isDraft !== false) return;
    await runGrading(event.params.submissionId, data);
  }
);

// ---------------------------------------------------------------------------
// Nightly report: what each kid finished, what's missing, grades posted today.
// Runs school evenings; writes reports/{date} (parent-readable) and queues an
// email doc for the firestore-send-email extension (no-op until installed).
// ---------------------------------------------------------------------------

const REPORT_EMAIL = 'stevenabi6912@gmail.com';
const STUDENT_ORDER = ['luke', 'layla', 'logan', 'lazarus'];

// Deep links Abi can tap straight from an email. The kid pages accept
// ?item=<assignmentId>, which scrolls to that card and highlights it; the
// dashboard's review queue is anchored at #needs-your-eyes.
const APP_URL = 'https://stevenabi6912-prog.github.io/wireman-family-school/';
const kidItemUrl = (studentId, assignmentId) =>
  `${APP_URL}dashboard/kid/${encodeURIComponent(studentId)}?item=${encodeURIComponent(assignmentId)}`;
const REVIEW_URL = `${APP_URL}dashboard#needs-your-eyes`;

const escHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');

// Never show Abi the word "null". Two cases produce a scoreless grade:
//   - nothing scored yet (no answer key, or grading errored) — that's hers to do;
//   - a score with no "out of" on file, which is what a keyless item looks like
//     after she types a score into the review queue (maxScore stays unset).
// The second used to render as "8/null"; show the bare points instead.
function scoreLabel(g) {
  const score = g.overriddenScore ?? g.score;
  if (score == null) return 'waiting for your review';
  if (!(g.maxScore > 0)) return `${score} points`;
  return `${score}/${g.maxScore} (${Math.round((score / g.maxScore) * 100)}%)`;
}
const DONE = new Set(['submitted', 'graded', 'waived']);

function isoToday(tz = 'America/Detroit') {
  return new Date().toLocaleDateString('sv-SE', { timeZone: tz }); // YYYY-MM-DD
}

const FAMILY_DOC = 'families/wireman';

// The parent dashboard writes families/wireman.emailPrefs =
// { nightly, fridayWins, sundayPacket, kidReports } (booleans). A missing
// field — or a missing doc, or a read error — means TRUE: only an explicit
// false silences a scheduled email. Manual runNow callables never check this.
async function emailPrefEnabled(key) {
  try {
    const snap = await admin.firestore().doc(FAMILY_DOC).get();
    return snap.data()?.emailPrefs?.[key] !== false;
  } catch (err) {
    console.error(`emailPrefs read failed for '${key}' — sending anyway:`, String(err).slice(0, 160));
    return true;
  }
}

async function buildNightlyReport() {
  const db = admin.firestore();
  const today = isoToday();

  const [assignSnap, gradeSnap, studentSnap] = await Promise.all([
    db.collection('assignments').where('scheduledDate', '<=', today).get(),
    db.collection('grades').get(),
    db.collection('students').get(),
  ]);
  const students = {};
  studentSnap.docs.forEach((d) => { students[d.id] = d.data(); });

  // Titles for every assignment in play, so nothing in the email is ever
  // labelled with a raw document id.
  const titles = {};
  assignSnap.docs.forEach((d) => {
    const t = d.data().title;
    if (t) titles[d.id] = t;
  });

  const perStudent = {};
  for (const id of STUDENT_ORDER) {
    perStudent[id] = { name: students[id]?.name ?? id, completedToday: [], missing: [], gradesToday: [] };
  }
  assignSnap.docs.forEach((d) => {
    const a = d.data();
    const bucket = perStudent[a.studentId];
    if (!bucket) return;
    const item = { id: d.id, title: a.title ?? 'Untitled item', scheduledDate: a.scheduledDate ?? today };
    if (a.scheduledDate === today && DONE.has(a.status)) bucket.completedToday.push(item);
    if (!DONE.has(a.status) && a.scheduledDate <= today) bucket.missing.push(item);
  });

  // Grades posted today. Worked-ahead (future-dated) items are graded today
  // but sit outside the assignment query above, so fetch their titles too.
  const todaysGrades = gradeSnap.docs
    .map((d) => d.data())
    .filter((g) => g.gradedAt?.toDate?.()?.toLocaleDateString?.('sv-SE', { timeZone: 'America/Detroit' }) === today);
  const unknownIds = [...new Set(todaysGrades.map((g) => g.assignmentId).filter((id) => id && !titles[id]))];
  if (unknownIds.length) {
    const docs = await db.getAll(...unknownIds.map((id) => db.doc(`assignments/${id}`)));
    docs.forEach((d) => {
      const t = d.exists ? d.data().title : null;
      if (t) titles[d.id] = t;
    });
  }
  todaysGrades.forEach((g) => {
    const bucket = perStudent[g.studentId];
    if (!bucket) return;
    bucket.gradesToday.push({
      id: g.assignmentId ?? null,
      title: titles[g.assignmentId] ?? 'Untitled item',
      score: scoreLabel(g),
      needsReview: Boolean(g.needsManualReview),
    });
  });

  const lines = [`Wireman Family School — evening report for ${today}`, ''];
  for (const id of STUDENT_ORDER) {
    const s = perStudent[id];
    lines.push(`${s.name}:`);
    lines.push(`  Done today: ${s.completedToday.length ? s.completedToday.map((i) => i.title).join('; ') : 'nothing completed'}`);
    if (s.missing.length) {
      lines.push(`  Missing (${s.missing.length}): ${s.missing.slice(0, 5).map((i) => `${i.title} (${i.scheduledDate})`).join('; ')}${s.missing.length > 5 ? '…' : ''}`);
    }
    if (s.gradesToday.length) {
      lines.push(`  Grades posted: ${s.gradesToday.map((g) => `${g.title}: ${g.score}${g.needsReview ? ' (flagged for review)' : ''}`).join('; ')}`);
    }
    lines.push('');
  }
  lines.push(`Open the dashboard: ${APP_URL}dashboard`);
  const text = lines.join('\n');

  // Pretty HTML version — one colored card per kid (inline styles for email clients)
  const KID_STYLE = {
    luke: { color: '#0076B6', emoji: '🦁' },
    layla: { color: '#12939b', emoji: '🐬' },
    logan: { color: '#4a6b3a', emoji: '🎣' },
    lazarus: { color: '#1f9e46', emoji: '🎯' },
  };
  const esc = escHtml;
  // Every item name is a link to that exact card on the kid's page — tap it in
  // the email and land on the assignment, no hunting.
  const link = (kid, itemId, label, color) => (itemId
    ? `<a href="${kidItemUrl(kid, itemId)}" style="color:${color};text-decoration:underline;">${esc(label)}</a>`
    : esc(label));
  const list = (items, icon, color, kid, extra = () => '') => items.length
    ? `<ul style="margin:6px 0;padding-left:4px;list-style:none;">${items.map((i) => `<li style="margin:3px 0;color:${color};font-size:14px;">${icon} ${link(kid, i.id, i.title, color)}${extra(i)}</li>`).join('')}</ul>`
    : '';
  const lateChip = (i) => (i.scheduledDate && i.scheduledDate !== today
    ? `<span style="color:#b3402f;font-size:12px;"> — due ${i.scheduledDate}</span>`
    : '');
  const gradeTail = (g) => ` <span style="color:#555;">— ${esc(g.score)}</span>${g.needsReview
    ? ` <a href="${REVIEW_URL}" style="color:#b3402f;font-size:12px;">review it →</a>`
    : ''}`;
  const cards = STUDENT_ORDER.map((id) => {
    const s = perStudent[id];
    const k = KID_STYLE[id];
    const av = students[id]?.theme?.avatar ?? k.emoji;
    const allClear = s.missing.length === 0 && s.completedToday.length > 0;
    return `
    <div style="background:#ffffff;border-radius:14px;border-top:5px solid ${k.color};box-shadow:0 2px 6px rgba(0,0,0,0.08);padding:14px 18px;margin:0 0 14px;">
      <div style="font-size:18px;font-weight:800;color:#222;">${av} ${esc(s.name)}
        ${allClear ? '<span style="background:#def0e3;color:#2c7a48;border-radius:999px;padding:2px 10px;font-size:12px;margin-left:8px;">Day done 🎉</span>' : ''}
        ${s.missing.length ? `<span style="background:#fde3df;color:#b3402f;border-radius:999px;padding:2px 10px;font-size:12px;margin-left:8px;">${s.missing.length} not done</span>` : ''}
      </div>
      ${list(s.completedToday, '✅', '#2c7a48', id)}
      ${s.completedToday.length === 0 ? '<p style="color:#999;font-size:13px;margin:6px 0;">Nothing finished today.</p>' : ''}
      ${list(s.missing.slice(0, 6), '⏰', '#9c5518', id, lateChip)}
      ${s.missing.length > 6 ? `<p style="color:#9c5518;font-size:12px;">…and ${s.missing.length - 6} more</p>` : ''}
      ${list(s.gradesToday, '📊', '#3b6ea8', id, gradeTail)}
    </div>`;
  }).join('');
  const html = `
  <div style="background:#f4f2ee;padding:22px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;">
    <h1 style="font-size:20px;color:#2a2a2a;margin:0 0 4px;">🏫 Wireman Family School</h1>
    <p style="color:#777;margin:0 0 16px;">Evening report — ${new Date(today + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}</p>
    ${cards}
    <p style="color:#aaa;font-size:12px;">Tap any item above to open it. Or go to the <a href="${APP_URL}dashboard" style="color:#5b4b8a;">dashboard</a> to reschedule, waive, or <a href="${REVIEW_URL}" style="color:#5b4b8a;">review grades</a>.</p>
  </div>`;

  await db.doc(`reports/${today}`).set({
    date: today,
    perStudent,
    text,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Our own outbound queue (see sendOutbox below).
  await db.collection('outbox').add({
    to: REPORT_EMAIL,
    subject: `School report ${today} — ${STUDENT_ORDER.map((id) => {
      const s = perStudent[id];
      return `${s.name} ${s.completedToday.length}✓${s.missing.length ? ` ${s.missing.length}!` : ''}`;
    }).join(', ')}`,
    text,
    html,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Family scoreboard: all-time completed counts, merged onto the family doc
  // for the dashboard. Best-effort — a failure here never sinks the report.
  try {
    const doneSnap = await db.collection('assignments').where('status', 'in', [...DONE]).get();
    const byKid = Object.fromEntries(STUDENT_ORDER.map((id) => [id, 0]));
    doneSnap.docs.forEach((d) => {
      const sid = d.data().studentId;
      if (byKid[sid] != null) byKid[sid]++;
    });
    await db.doc(FAMILY_DOC).set({
      scoreboard: {
        totalDone: doneSnap.size,
        byKid,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
    }, { merge: true });
  } catch (err) {
    console.error('scoreboard update failed (report already queued):', String(err).slice(0, 200));
  }
  return today;
}

// Mirrors buildCalendar()'s predicate (app/src/lib/calendar.js) — is this ISO
// date an actual scheduled school day, including early-start make-up days?
async function isRealSchoolDay(db, iso) {
  const famSnap = await db.doc(FAMILY_DOC).get();
  const fam = famSnap.exists ? famSnap.data() : null;
  if (!fam) return true; // no calendar on file — fail open, always send
  const { schoolYearStart, schoolDays = [], holidays = [], blockouts = [], extraDays = [] } = fam;
  const inAnyRange = (i, ranges) => (ranges ?? []).some((r) => i >= r.start && i <= r.end);
  const d = new Date(iso + 'T12:00:00');
  const isoWeekday = ((d.getDay() + 6) % 7) + 1; // Mon=1..Sun=7
  return extraDays.includes(iso)
    || (iso >= schoolYearStart && schoolDays.includes(isoWeekday) && !inAnyRange(iso, holidays) && !inAnyRange(iso, blockouts));
}

export const nightlyReport = onSchedule(
  { schedule: '30 17 * * 1-4', timeZone: 'America/Detroit' },
  async () => {
    if (!(await emailPrefEnabled('nightly'))) {
      console.log("nightlyReport skipped — emailPrefs.nightly is off");
      return;
    }
    // No email for a day nothing was scheduled on, UNLESS a kid actually did
    // work-ahead on their own — then it's worth knowing about.
    const db = admin.firestore();
    const today = isoToday();
    if (!(await isRealSchoolDay(db, today))) {
      const doneToday = await db.collection('assignments')
        .where('scheduledDate', '==', today)
        .where('status', 'in', [...DONE])
        .limit(1)
        .get();
      if (doneToday.empty) {
        console.log(`nightlyReport skipped — ${today} has no school scheduled and nothing was completed`);
        return;
      }
    }
    await buildNightlyReport();
  }
);

// Our own mail sender — no extension needed. Writes delivery state back so
// failures are visible in the outbox collection.
export const sendOutbox = onDocumentCreated(
  { document: 'outbox/{mailId}', secrets: [SMTP_PASSWORD] },
  async (event) => {
    const data = event.data.data();
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: SMTP_USER, pass: SMTP_PASSWORD.value() },
    });
    try {
      await transporter.sendMail({
        from: `Wireman Family School <${SMTP_USER}>`,
        to: data.to,
        subject: data.subject,
        text: data.text,
        html: data.html,
        attachments: data.attachmentB64
          ? [{ filename: data.attachmentName ?? 'attachment.pdf', content: Buffer.from(data.attachmentB64, 'base64') }]
          : data.attachmentUrl
            ? [{ filename: data.attachmentName ?? 'attachment.pdf', path: data.attachmentUrl }]
            : undefined,
      });
      await event.data.ref.update({ state: 'sent', sentAt: admin.firestore.FieldValue.serverTimestamp() });
    } catch (err) {
      console.error('sendOutbox failed:', err);
      await event.data.ref.update({ state: 'error', error: String(err).slice(0, 300) });
    }
  }
);

// ---------------------------------------------------------------------------
// Bug reports: when anyone files one in the app, Dad gets an email with
// the kid's words plus the technical context.
// ---------------------------------------------------------------------------

export const bugReportEmail = onDocumentCreated(
  { document: 'bugReports/{id}' },
  async (event) => {
    const b = event.data.data();
    const who = b.studentId === 'abi' || !b.studentId ? 'Abi' : b.studentId[0].toUpperCase() + b.studentId.slice(1);
    await admin.firestore().collection('outbox').add({
      to: REPORT_EMAIL,
      subject: `🐞 Bug report from ${who}`,
      text: `${who} says:\n\n"${b.text}"\n\nContext:\n- Page: ${b.page}\n- Screen: ${b.screen}\n- Device: ${b.userAgent}\n\nPaste this into the Claude session and we'll squash it.`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

// ---------------------------------------------------------------------------
// Work-samples portfolio: assembles each kid's official packet for the
// school — gradebook summary + their submitted work photos — as one PDF.
// ---------------------------------------------------------------------------

export const buildPortfolio = onCall(
  { invoker: 'public', memory: '1GiB', timeoutSeconds: 540 },
  async (request) => {
    if (request.auth?.token?.role !== 'parent') throw new HttpsError('permission-denied', 'Parent only.');
    const db = admin.firestore();
    const [gradeSnap, subSnap, assignSnap, studentSnap] = await Promise.all([
      db.collection('grades').get(),
      db.collection('submissions').get(),
      db.collection('assignments').get(),
      db.collection('students').get(),
    ]);
    const titles = {};
    assignSnap.docs.forEach((d) => { titles[d.id] = d.data().title; });
    const students = {};
    studentSnap.docs.forEach((d) => { students[d.id] = d.data(); });

    const out = await PDFDocument.create();
    const font = await out.embedFont('Helvetica-Bold');
    const body = await out.embedFont('Helvetica');

    for (const kid of STUDENT_ORDER) {
      const s = students[kid] ?? {};
      const cover = out.addPage([612, 792]);
      cover.drawText('Work Samples & Grades 2026-27', { x: 60, y: 710, size: 22, font });
      cover.drawText(`${s.name ?? kid} — Grade ${s.grade ?? ''}`, { x: 60, y: 675, size: 16, font });
      cover.drawText('Hillsdale Classical — Offsite Program', { x: 60, y: 650, size: 12, font: body });

      // gradebook lines
      let y = 610;
      const kidGrades = gradeSnap.docs.map((d) => d.data()).filter((g) => g.studentId === kid);
      for (const g of kidGrades.slice(0, 35)) {
        const score = g.overriddenScore ?? g.score;
        const scoreText = score == null
          ? 'reviewed by parent'
          : g.maxScore > 0 ? `${score}/${g.maxScore}` : `${score} points`;
        const line = `${String(titles[g.assignmentId] ?? g.assignmentId).slice(0, 60)}  —  ${scoreText}`;
        cover.drawText(line, { x: 60, y, size: 10, font: body });
        y -= 16;
        if (y < 60) break;
      }
      if (!kidGrades.length) cover.drawText('(grades accumulate as the year progresses)', { x: 60, y, size: 10, font: body });

      // photo work samples
      const kidSubs = subSnap.docs.map((d) => d.data()).filter((x) => x.studentId === kid && x.fileUrls?.length);
      let photos = 0;
      for (const sub of kidSubs) {
        for (const p of sub.fileUrls) {
          if (photos >= 20) break;
          try {
            const [buf] = await admin.storage().bucket().file(p).download();
            const img = p.toLowerCase().endsWith('.png') ? await out.embedPng(buf) : await out.embedJpg(buf);
            const page = out.addPage([612, 792]);
            page.drawText(`${s.name ?? kid} — ${(titles[sub.assignmentId] ?? '').slice(0, 70)}`, { x: 40, y: 760, size: 11, font });
            const scale = Math.min(532 / img.width, 690 / img.height, 1);
            page.drawImage(img, { x: 40, y: 740 - img.height * scale, width: img.width * scale, height: img.height * scale });
            photos++;
          } catch (err) {
            console.warn('portfolio photo skip', p, String(err).slice(0, 80));
          }
        }
      }
    }

    const bytes = Buffer.from(await out.save());
    const today = isoToday();
    await admin.storage().bucket().file(`reports/portfolio-${today}.pdf`).save(bytes, { contentType: 'application/pdf' });
    const fits = bytes.length < 18 * 1024 * 1024;
    const mail = {
      to: REPORT_EMAIL,
      subject: `📁 Work-samples portfolio — all four kids (${today})`,
      text: fits
        ? 'The current work-samples portfolio for all four kids is attached — gradebook summary plus their submitted work photos.'
        : 'The portfolio grew too large to email — it is saved in the app\'s storage under reports/, and the Records page print view covers the same content.',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (fits) {
      mail.attachmentB64 = bytes.toString('base64');
      mail.attachmentName = `wireman-portfolio-${today}.pdf`;
    }
    await db.collection('outbox').add(mail);
    return { ok: true, bytes: bytes.length };
  }
);

// ---------------------------------------------------------------------------
// Explorer's Club: a kid picks ANY topic and gets a fresh, age-tuned
// mini-lesson written on the spot — short read, fun facts, 3-question quiz.
// ---------------------------------------------------------------------------

export const exploreTopic = onCall(
  { invoker: 'public', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 120 },
  async (request) => {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    const studentId = auth.token.role === 'student' ? auth.token.studentId : request.data?.studentId;
    if (!studentId) throw new HttpsError('invalid-argument', 'No student.');
    const topic = String(request.data?.topic ?? '').slice(0, 80).trim();
    if (!topic) throw new HttpsError('invalid-argument', 'Pick a topic!');

    const db = admin.firestore();
    const student = (await db.doc(`students/${studentId}`).get()).data() ?? { grade: 5, name: studentId };

    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
    const msg = await client.messages.create({
      model: GRADING_MODEL,
      max_tokens: 2500,
      messages: [{
        role: 'user',
        content: `Write a mini-lesson for a grade ${student.grade} homeschooler who chose to learn about: "${topic}".
Requirements: wholesome and age-appropriate for a child; factually accurate — if unsure of a specific number or claim, phrase it generally rather than inventing precision; ${student.grade <= 3 ? 'very simple words, short sentences' : 'engaging but not babyish'}; about a 4-5 minute read.
If the topic is inappropriate for a child or you cannot write about it responsibly, reply with ONLY {"refused": true, "message": "<kind one-sentence redirect suggesting a similar OK topic>"}.
Otherwise reply with ONLY JSON:
{"title": "<fun title>", "lesson": ["<paragraph 1>", "<paragraph 2>", "<paragraph 3>", "<optional 4th>"], "funFacts": ["<fact 1>", "<fact 2>", "<fact 3>"], "quiz": [{"q": "<question about the lesson>", "a": ["<4 options>"], "c": <correct index 0-3>}, {…}, {…}]}`,
      }],
    });
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    let lesson;
    try {
      lesson = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    } catch {
      throw new HttpsError('internal', 'The lesson came out scrambled — try again!');
    }
    if (!lesson.refused) {
      await db.collection('explorations').add({
        studentId,
        topic,
        title: lesson.title,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    return lesson;
  }
);

// ---------------------------------------------------------------------------
// Weekly kid reports: every Thursday evening each kid gets a personal,
// age-tuned report — what they did, their grades, where they're shining,
// what to work on. Shows on their own page Friday through the weekend.
// ---------------------------------------------------------------------------

async function buildKidReports(onlyKid = null) {
  const db = admin.firestore();
  const today = isoToday();
  const weekAgo = new Date(today + 'T12:00:00');
  weekAgo.setDate(weekAgo.getDate() - 6);
  const weekStart = weekAgo.toLocaleDateString('sv-SE');

  const [assignSnap, gradeSnap, studentSnap] = await Promise.all([
    db.collection('assignments').where('scheduledDate', '>=', weekStart).where('scheduledDate', '<=', today).get(),
    db.collection('grades').get(),
    db.collection('students').get(),
  ]);
  const students = {};
  studentSnap.docs.forEach((d) => { students[d.id] = d.data(); });
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });

  for (const kid of STUDENT_ORDER) {
    if (onlyKid && kid !== onlyKid) continue;
    const already = await db.doc(`kidReports/${kid}-${today}`).get();
    if (already.exists) continue; // one per day max
    const items = assignSnap.docs.map((d) => d.data()).filter((a) => a.studentId === kid);
    if (!items.length) continue; // no school this week
    const done = items.filter((a) => DONE.has(a.status));
    const bySubject = {};
    done.forEach((a) => { bySubject[a.subjectId] = (bySubject[a.subjectId] ?? 0) + 1; });
    const slow = items.filter((a) => a.actualMinutes && a.estimatedMinutes && a.actualMinutes >= a.estimatedMinutes * 1.5);
    const weekGrades = gradeSnap.docs.map((d) => d.data()).filter((g) => {
      const when = g.gradedAt?.toDate?.()?.toLocaleDateString?.('sv-SE', { timeZone: 'America/Detroit' });
      return g.studentId === kid && when && when >= weekStart;
    }).map((g) => ({
      subject: g.subjectId,
      pct: (g.overriddenScore ?? g.score) != null && g.maxScore ? Math.round(((g.overriddenScore ?? g.score) / g.maxScore) * 100) : null,
      note: g.misunderstandingSummary ?? '',
    }));

    const student = students[kid] ?? {};
    const stats = {
      finished: done.length,
      assigned: items.length,
      grades: weekGrades.filter((g) => g.pct != null),
      slowCount: slow.length,
    };

    let ai = null;
    try {
      const msg = await client.messages.create({
        model: GRADING_MODEL,
        max_tokens: 1200,
        messages: [{
          role: 'user',
          content: `Write a short weekly school report FOR a grade ${student.grade ?? 5} homeschooler named ${student.name ?? kid} to read themselves. Their week: finished ${done.length} of ${items.length} items. Subjects completed: ${JSON.stringify(bySubject)}. Grades: ${JSON.stringify(weekGrades)}. Items that took much longer than planned: ${slow.map((s) => s.title).join('; ') || 'none'}.
Speak directly to the kid, warm and specific, ${(student.grade ?? 5) <= 3 ? 'very simple words and short sentences' : 'age-appropriate but not babyish'}. Never shame; frame weak spots as next-week goals. Do not invent facts beyond the data given.
Reply with ONLY JSON: {"headline": "<one fun sentence>", "wins": ["<2-3 specific things they did well>"], "workOn": ["<1-2 specific gentle goals>"], "note": "<one encouraging closing line>"}`,
        }],
      });
      const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      ai = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    } catch (err) {
      console.error(`kid report AI failed for ${kid}:`, String(err).slice(0, 200));
      ai = {
        headline: `You finished ${done.length} things this week!`,
        wins: Object.entries(bySubject).map(([s, n]) => `${n} ${s} items done`),
        workOn: [],
        note: 'Keep it up!',
      };
    }

    await db.doc(`kidReports/${kid}-${today}`).set({
      studentId: kid,
      weekStart,
      weekEnd: today,
      stats,
      ...ai,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
}

// Fallback sweep Thursday evening for kids who didn't finish their day
export const weeklyKidReports = onSchedule(
  { schedule: '0 18 * * 4', timeZone: 'America/Detroit', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 300 },
  async () => {
    if (!(await emailPrefEnabled('kidReports'))) {
      console.log("weeklyKidReports skipped — emailPrefs.kidReports is off");
      return;
    }
    await buildKidReports();
  }
);

// The real magic: the report lands the moment a kid finishes the week's
// LAST item (normally Thursday right after school).
export const kidReportOnFinish = onDocumentUpdated(
  { document: 'assignments/{assignmentId}', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 120 },
  async (event) => {
    const before = event.data.before.data();
    const after = event.data.after.data();
    if (DONE.has(before.status) || !DONE.has(after.status)) return; // only fire on becoming done
    const kid = after.studentId;
    const db = admin.firestore();
    const today = isoToday();
    // Is today the last school day of this kid's week? (nothing scheduled
    // tomorrow..Sunday)
    const d = new Date(today + 'T12:00:00');
    const daysToSunday = (7 - d.getDay()) % 7;
    if (daysToSunday === 0) return; // Sunday itself: weekly cycle over
    const sunday = new Date(d);
    sunday.setDate(d.getDate() + daysToSunday);
    const restOfWeek = await db.collection('assignments')
      .where('studentId', '==', kid)
      .where('scheduledDate', '>', today)
      .where('scheduledDate', '<=', sunday.toLocaleDateString('sv-SE'))
      .limit(1)
      .get();
    if (!restOfWeek.empty) return; // more school days coming this week
    // Are ALL of today's items done?
    const todaySnap = await db.collection('assignments')
      .where('studentId', '==', kid)
      .where('scheduledDate', '==', today)
      .get();
    const allDone = todaySnap.docs.length > 0 && todaySnap.docs.every((x) => DONE.has(x.data().status));
    if (!allDone) return;
    await buildKidReports(kid);
  }
);

export const runKidReportsNow = onCall({ invoker: 'public', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 300 }, async (request) => {
  if (request.auth?.token?.role !== 'parent') throw new HttpsError('permission-denied', 'Parent only.');
  await buildKidReports();
  return { ok: true };
});

// ---------------------------------------------------------------------------
// Friday wins: the celebration email — best grades, days finished, bonus
// items banked, week's trail progress. The one to forward to grandparents.
// ---------------------------------------------------------------------------

export const fridayWins = onSchedule(
  { schedule: '0 17 * * 5', timeZone: 'America/Detroit' },
  async () => {
    if (!(await emailPrefEnabled('fridayWins'))) {
      console.log("fridayWins skipped — emailPrefs.fridayWins is off");
      return;
    }
    const db = admin.firestore();
    const today = isoToday();
    const weekAgo = new Date(today + 'T12:00:00');
    weekAgo.setDate(weekAgo.getDate() - 7);
    const weekStart = weekAgo.toLocaleDateString('sv-SE');

    const [assignSnap, gradeSnap, studentSnap] = await Promise.all([
      db.collection('assignments').where('scheduledDate', '>=', weekStart).where('scheduledDate', '<=', today).get(),
      db.collection('grades').get(),
      db.collection('students').get(),
    ]);
    const students = {};
    studentSnap.docs.forEach((d) => { students[d.id] = d.data(); });

    const wins = {};
    for (const id of STUDENT_ORDER) wins[id] = { done: 0, total: 0, bestGrade: null, banked: 0 };
    const titles = {};
    assignSnap.docs.forEach((d) => {
      const a = d.data();
      if (a.title) titles[d.id] = a.title;
      const w = wins[a.studentId];
      if (!w) return;
      w.total++;
      if (DONE.has(a.status)) w.done++;
    });
    gradeSnap.docs.forEach((d) => {
      const g = d.data();
      const when = g.gradedAt?.toDate?.()?.toLocaleDateString?.('sv-SE', { timeZone: 'America/Detroit' });
      if (!when || when < weekStart) return;
      const score = g.overriddenScore ?? g.score;
      if (score == null || !g.maxScore) return;
      const pct = Math.round((score / g.maxScore) * 100);
      const w = wins[g.studentId];
      if (w && (!w.bestGrade || pct > w.bestGrade.pct)) {
        w.bestGrade = { pct, assignmentId: g.assignmentId ?? null, title: titles[g.assignmentId] ?? null };
      }
    });

    if (Object.values(wins).every((w) => w.total === 0)) return; // no school this week

    const KID_STYLE = { luke: '#0076B6', layla: '#12939b', logan: '#4a6b3a', lazarus: '#1f9e46' };
    const cards = STUDENT_ORDER.map((id) => {
      const w = wins[id];
      const av = students[id]?.theme?.avatar ?? '⭐';
      const lines = [];
      if (w.total) lines.push(`✅ Finished ${w.done} of ${w.total} items this week`);
      if (w.bestGrade) {
        const label = w.bestGrade.title
          ? `${w.bestGrade.pct}% on <a href="${kidItemUrl(id, w.bestGrade.assignmentId)}" style="color:#3b6ea8;">${escHtml(w.bestGrade.title)}</a>`
          : `${w.bestGrade.pct}%`;
        lines.push(`🏆 Best grade: ${label}`);
      }
      return `<div style="background:#fff;border-radius:14px;border-top:5px solid ${KID_STYLE[id]};padding:14px 18px;margin-bottom:12px;box-shadow:0 2px 6px rgba(0,0,0,0.08);">
        <div style="font-size:17px;font-weight:800;">${av} ${students[id]?.name ?? id}</div>
        ${lines.map((l) => `<div style="font-size:14px;margin-top:4px;">${l}</div>`).join('') || '<div style="color:#999;font-size:13px;">Quiet week.</div>'}
      </div>`;
    }).join('');

    await db.collection('outbox').add({
      to: REPORT_EMAIL,
      subject: `🎉 This week's wins — ${STUDENT_ORDER.map((id) => `${students[id]?.name} ${wins[id].done}✓`).join(', ')}`,
      text: STUDENT_ORDER.map((id) => `${students[id]?.name}: ${wins[id].done}/${wins[id].total} done${wins[id].bestGrade ? `, best ${wins[id].bestGrade.pct}%${wins[id].bestGrade.title ? ` on ${wins[id].bestGrade.title}` : ''}` : ''}`).join('\n'),
      html: `<div style="background:#f4f2ee;padding:22px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;">
        <h1 style="font-size:20px;margin:0 0 4px;">🎉 This week's wins</h1>
        <p style="color:#777;margin:0 0 16px;">Wireman Family School — week ending ${today}</p>
        ${cards}
        <p style="color:#aaa;font-size:12px;">Forward-to-grandparents approved.</p>
      </div>`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

// ---------------------------------------------------------------------------
// Sunday packet: merge the coming week's printable pages (everything with a
// page anchor) into one PDF per family and email it for one print run.
// ---------------------------------------------------------------------------

function nextSchoolWeek(todayIso) {
  // Monday..Sunday window starting the first Monday >= today
  const d = new Date(todayIso + 'T12:00:00');
  const day = d.getDay(); // 0 Sun .. 6 Sat
  const daysToMonday = day === 0 ? 1 : day === 1 ? 0 : 8 - day;
  d.setDate(d.getDate() + daysToMonday);
  const start = d.toLocaleDateString('sv-SE');
  d.setDate(d.getDate() + 6);
  return [start, d.toLocaleDateString('sv-SE')];
}

const PRINTABLE_TYPES = new Set(['worksheet', 'test']);
const KID_NAMES = { luke: 'Luke', layla: 'Layla', logan: 'Logan', lazarus: 'Lazarus' };

async function buildSundayPacket() {
  const db = admin.firestore();
  const [weekStart, weekEnd] = nextSchoolWeek(isoToday());
  const snap = await db.collection('assignments')
    .where('scheduledDate', '>=', weekStart)
    .where('scheduledDate', '<=', weekEnd)
    .get();

  const byKid = {};
  snap.docs.forEach((d) => {
    const a = d.data();
    if (!PRINTABLE_TYPES.has(a.itemType) || !a.contentPath?.includes('#page=')) return;
    (byKid[a.studentId] = byKid[a.studentId] ?? []).push(a);
  });

  const out = await PDFDocument.create();
  const font = await out.embedFont('Helvetica-Bold');
  const srcCache = new Map();
  let pageCount = 0;
  const skipped = [];

  for (const kid of STUDENT_ORDER) {
    const items = (byKid[kid] ?? []).sort((a, b) => a.dayIndex - b.dayIndex || a.sequence - b.sequence);
    if (!items.length) continue;
    const cover = out.addPage([612, 792]);
    cover.drawText(`${KID_NAMES[kid]} — week of ${weekStart}`, { x: 60, y: 700, size: 24, font });
    cover.drawText(`${items.length} printable items`, { x: 60, y: 665, size: 14, font });
    for (const a of items) {
      try {
        const [path, anchor] = a.contentPath.split('#');
        const page = Number(anchor.match(/page=(\d+)/)?.[1]);
        if (!srcCache.has(path)) {
          const [buf] = await admin.storage().bucket().file(path).download();
          srcCache.set(path, await PDFDocument.load(buf, { ignoreEncryption: true }));
        }
        const src = srcCache.get(path);
        const take = Math.min(2, src.getPageCount() - (page - 1)); // anchor page + 1
        const pages = await out.copyPages(src, Array.from({ length: take }, (_, i) => page - 1 + i));
        pages.forEach((p) => out.addPage(p));
        pageCount += take;
      } catch (err) {
        skipped.push(`${KID_NAMES[kid]}: ${a.title}`);
        console.warn('packet skip', a.title, String(err).slice(0, 120));
      }
    }
  }

  if (pageCount === 0) return { weekStart, pageCount: 0, skipped: 'no school days that week — no email sent' };

  const bytes = Buffer.from(await out.save());
  const dest = `reports/packet-${weekStart}.pdf`;
  await admin.storage().bucket().file(dest).save(bytes, { contentType: 'application/pdf' });

  const mail = {
    to: REPORT_EMAIL,
    subject: `🖨️ Print packet — week of ${weekStart} (${pageCount} pages)`,
    text: `The week's printable worksheets and tests for all four kids are attached.${skipped.length ? `\n\nCouldn't include: ${skipped.join('; ')}` : ''}`,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (bytes.length < 18 * 1024 * 1024) {
    mail.attachmentB64 = bytes.toString('base64');
    mail.attachmentName = `wireman-week-${weekStart}.pdf`;
  } else {
    mail.text += '\n\n(The packet was too large to attach — open the dashboard Records page to print it.)';
  }
  await db.collection('outbox').add(mail);
  return { weekStart, pageCount, bytes: bytes.length };
}

export const sundayPacket = onSchedule(
  { schedule: '0 7 * * 0', timeZone: 'America/Detroit', memory: '1GiB', timeoutSeconds: 300 },
  async () => {
    if (!(await emailPrefEnabled('sundayPacket'))) {
      console.log("sundayPacket skipped — emailPrefs.sundayPacket is off");
      return;
    }
    await buildSundayPacket();
  }
);

export const runPacketNow = onCall({ invoker: 'public', memory: '1GiB', timeoutSeconds: 300 }, async (request) => {
  if (request.auth?.token?.role !== 'parent') throw new HttpsError('permission-denied', 'Parent only.');
  return await buildSundayPacket();
});

// ---------------------------------------------------------------------------
// Grading feedback loop: monthly, learn from Abi's overrides so the grader
// drifts toward how she actually grades. Writes gradingNotes/{subjectId}.
// ---------------------------------------------------------------------------

export const gradingTuneUp = onSchedule(
  { schedule: '0 6 1 * *', timeZone: 'America/Detroit', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 300 },
  async () => {
    const db = admin.firestore();
    const snap = await db.collection('grades').where('overriddenScore', '>=', 0).get();
    const bySubject = {};
    snap.docs.forEach((d) => {
      const g = d.data();
      if (g.overriddenScore === g.score) return;
      // A second-chance lift writes overriddenScore too, but it is the retry
      // raising the grade, not Abi correcting the grader — learning from it
      // would teach the grader to mark more leniently.
      if (g.retryNote) return;
      // Keyless items are never auto-scored — say so rather than feeding the
      // model "auto null/null".
      const out = g.maxScore > 0 ? `/${g.maxScore}` : ' points';
      const auto = g.score == null ? 'not auto-graded (no answer key)' : `auto ${g.score}${out}`;
      (bySubject[g.subjectId] = bySubject[g.subjectId] ?? []).push(
        `${auto} -> Abi set ${g.overriddenScore}${out}; grader note: ${g.misunderstandingSummary ?? 'none'}`
      );
    });
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
    for (const [subjectId, cases] of Object.entries(bySubject)) {
      if (cases.length < 2) continue;
      const msg = await client.messages.create({
        model: GRADING_MODEL,
        max_tokens: 1000,
        messages: [{
          role: 'user',
          content: `A parent regrades her kids' homeschool work when the auto-grader misses her standards. Here are recent ${subjectId} corrections:\n${cases.join('\n')}\n\nWrite 2-4 short imperative rules the grader should follow next time to match her grading (e.g. "Accept phonetic spelling", "Give half credit for right method with arithmetic slips"). Reply with ONLY the rules, one per line.`,
        }],
      });
      const notes = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (notes) {
        await db.doc(`gradingNotes/${subjectId}`).set({
          notes,
          casesConsidered: cases.length,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    }
  }
);

// ---------------------------------------------------------------------------
// Memory Book: the end-of-year "Year in Review" email — for each kid, what
// they finished, hours put in, per-subject counts and grade averages, and the
// recitations they mastered by heart. Mastery uses the same derived rule as
// the app (app/src/lib/memory.js): two 'pass' attempts at least 14 days apart.
// ---------------------------------------------------------------------------

const MEMORY_KID_STYLE = {
  luke: { color: '#0076B6', emoji: '🦁' },
  layla: { color: '#12939b', emoji: '🐬' },
  logan: { color: '#4a6b3a', emoji: '🎣' },
  lazarus: { color: '#1f9e46', emoji: '🎯' },
};

async function buildMemoryBook() {
  const db = admin.firestore();
  const [assignSnap, gradeSnap, studentSnap, attemptSnap, memSnap] = await Promise.all([
    db.collection('assignments').get(),
    db.collection('grades').get(),
    db.collection('students').get(),
    db.collection('memoryAttempts').get(),
    db.collection('memoryItems').get(),
  ]);
  const students = {};
  studentSnap.docs.forEach((d) => { students[d.id] = d.data(); });
  const memTitles = {};
  memSnap.docs.forEach((d) => { memTitles[d.id] = d.data().title ?? d.id; });

  // Mastered = two 'pass' recitations at least 14 days apart, per item per kid.
  const passDates = {}; // itemId -> { studentId -> [date, ...] }
  attemptSnap.docs.forEach((d) => {
    const a = d.data();
    if (a.result !== 'pass' || !a.itemId || !a.studentId || !a.date) return;
    ((passDates[a.itemId] = passDates[a.itemId] ?? {})[a.studentId] =
      passDates[a.itemId][a.studentId] ?? []).push(a.date);
  });
  const masteredByKid = Object.fromEntries(STUDENT_ORDER.map((id) => [id, []]));
  for (const [itemId, byStudent] of Object.entries(passDates)) {
    for (const [sid, dates] of Object.entries(byStudent)) {
      if (!masteredByKid[sid]) continue;
      dates.sort();
      const spanDays = (new Date(dates[dates.length - 1]) - new Date(dates[0])) / 86400000;
      if (dates.length >= 2 && spanDays >= 14) masteredByKid[sid].push(memTitles[itemId] ?? itemId);
    }
  }

  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const subjectLabel = (s) => (s ? s[0].toUpperCase() + s.slice(1) : 'Other');

  let familyDone = 0;
  let familyMinutes = 0;
  let familyMastered = 0;
  const textLines = ['Wireman Family School — Year in Review 2026–27', ''];

  const sections = STUDENT_ORDER.map((kid) => {
    const s = students[kid] ?? {};
    const k = MEMORY_KID_STYLE[kid];
    const av = s.theme?.avatar ?? k.emoji;
    const name = s.name ?? KID_NAMES[kid];

    const doneItems = assignSnap.docs.map((d) => d.data()).filter((a) => a.studentId === kid && DONE.has(a.status));
    const minutes = doneItems.reduce((sum, a) => sum + (a.actualMinutes ?? a.estimatedMinutes ?? 0), 0);
    const hours = (minutes / 60).toFixed(1);
    const bySubject = {};
    doneItems.forEach((a) => {
      const sub = a.subjectId ?? 'other';
      bySubject[sub] = (bySubject[sub] ?? 0) + 1;
    });

    // Grade averages per subject: avg of score/maxScore as a percent.
    // Subjects with no scored grades simply show no average.
    const gradeFractions = {};
    gradeSnap.docs.forEach((d) => {
      const g = d.data();
      if (g.studentId !== kid) return;
      const score = g.overriddenScore ?? g.score;
      if (score == null || !g.maxScore) return;
      const sub = g.subjectId ?? 'other';
      (gradeFractions[sub] = gradeFractions[sub] ?? []).push(score / g.maxScore);
    });
    const avgBySubject = {};
    for (const [sub, arr] of Object.entries(gradeFractions)) {
      avgBySubject[sub] = Math.round((arr.reduce((x, y) => x + y, 0) / arr.length) * 100);
    }

    const mastered = masteredByKid[kid];
    familyDone += doneItems.length;
    familyMinutes += minutes;
    familyMastered += mastered.length;

    textLines.push(`${name}: ${doneItems.length} items, ${hours} hours, ${mastered.length} pieces mastered by heart`);

    const subjects = [...new Set([...Object.keys(bySubject), ...Object.keys(avgBySubject)])]
      .sort((a, b) => (bySubject[b] ?? 0) - (bySubject[a] ?? 0));
    const subjectRows = subjects.map((sub) => `
        <tr>
          <td style="padding:5px 10px 5px 0;font-size:14px;color:#333;border-bottom:1px solid #f0ede8;">${esc(subjectLabel(sub))}</td>
          <td style="padding:5px 10px;font-size:14px;color:#333;text-align:right;border-bottom:1px solid #f0ede8;">${bySubject[sub] ?? 0} done</td>
          <td style="padding:5px 0;font-size:14px;text-align:right;border-bottom:1px solid #f0ede8;color:${avgBySubject[sub] != null ? '#3b6ea8' : '#bbb'};">${avgBySubject[sub] != null ? `${avgBySubject[sub]}%` : '—'}</td>
        </tr>`).join('');

    return `
    <div style="background:#ffffff;border-radius:14px;border-top:5px solid ${k.color};box-shadow:0 2px 6px rgba(0,0,0,0.08);padding:14px 18px;margin:0 0 14px;">
      <div style="font-size:18px;font-weight:800;color:#222;">${av} ${esc(name)}${s.grade ? ` <span style="font-weight:400;color:#999;font-size:13px;">Grade ${esc(s.grade)}</span>` : ''}</div>
      <div style="font-size:14px;color:#555;margin:6px 0 10px;">✅ <b>${doneItems.length}</b> items completed &nbsp;·&nbsp; ⏱️ <b>${hours}</b> hours of schoolwork</div>
      ${subjects.length ? `<table style="border-collapse:collapse;width:100%;">${subjectRows}</table>` : '<p style="color:#999;font-size:13px;margin:6px 0;">No completed work recorded.</p>'}
      ${mastered.length ? `
      <div style="font-size:14px;font-weight:700;color:#5b4b8a;margin:12px 0 2px;">🧠 Mastered by heart (${mastered.length})</div>
      <ul style="margin:4px 0 2px;padding-left:4px;list-style:none;">${mastered.map((t) => `<li style="margin:3px 0;color:#5b4b8a;font-size:14px;">🎤 ${esc(t)}</li>`).join('')}</ul>` : ''}
    </div>`;
  }).join('');

  const familyHours = (familyMinutes / 60).toFixed(1);
  textLines.push('', `Family totals: ${familyDone} items completed, ${familyHours} hours, ${familyMastered} pieces mastered.`);

  const html = `
  <div style="background:#f4f2ee;padding:22px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;">
    <h1 style="font-size:20px;color:#2a2a2a;margin:0 0 4px;">🎓 Wireman Family School</h1>
    <p style="color:#777;margin:0 0 16px;">Year in Review — 2026–27</p>
    ${sections}
    <div style="background:#ffffff;border-radius:14px;border-top:5px solid #5b4b8a;box-shadow:0 2px 6px rgba(0,0,0,0.08);padding:14px 18px;">
      <div style="font-size:16px;font-weight:800;color:#222;">🏫 The whole family, all year</div>
      <div style="font-size:14px;color:#555;margin-top:6px;">✅ <b>${familyDone}</b> items completed &nbsp;·&nbsp; ⏱️ <b>${familyHours}</b> hours of schoolwork &nbsp;·&nbsp; 🧠 <b>${familyMastered}</b> pieces mastered by heart</div>
    </div>
    <p style="color:#aaa;font-size:12px;margin-top:14px;">What a year. Print one for the memory box.</p>
  </div>`;

  await db.collection('outbox').add({
    to: REPORT_EMAIL,
    subject: '🎓 Wireman Family School — Year in Review 2026–27',
    text: textLines.join('\n'),
    html,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { queued: true };
}

export const memoryBook = onCall({ invoker: 'public' }, async (request) => {
  if (request.auth?.token?.role !== 'parent') {
    throw new HttpsError('permission-denied', 'Parent only.');
  }
  return await buildMemoryBook();
});

// June 4 at 9:00 AM — just after the school year wraps.
export const memoryBookJune = onSchedule(
  { schedule: '0 9 4 6 *', timeZone: 'America/Detroit' },
  async () => {
    await buildMemoryBook();
  }
);

// Manual trigger so Abi (or a test) can generate tonight's report on demand.
// invoker 'public' opens the HTTPS gateway; the parent-role check inside is
// the real gate (same model as every Firebase callable).
export const runReportNow = onCall({ invoker: 'public' }, async (request) => {
  if (request.auth?.token?.role !== 'parent') {
    throw new HttpsError('permission-denied', 'Parent only.');
  }
  const date = await buildNightlyReport();
  return { ok: true, date };
});
