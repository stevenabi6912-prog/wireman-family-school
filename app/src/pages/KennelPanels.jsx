// Business HQ, kennel mode: the live view of Wireman Heritage Kennels. The
// kennel admin (wiremankennels.com) is the system of record — litter, puppies,
// inquiries and the ledger all come from its summary API. This page reads it,
// links straight into the right admin page, and keeps exactly one thing of
// its own: what the LLC has paid out to Layla (her distributions).
import { useState } from 'react';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { todayISO } from '../lib/assignments';
import { openKennelAdmin, kennelUrl, adminPathFor } from '../lib/kennel';

const money = (n) => `$${(Number(n) || 0).toFixed(2).replace(/\.00$/, '')}`;
const DISTRIBUTION = 'distribution to Layla';

// ---- small pieces ----

// A link the summary handed us: admin pages go through the one-click sign-in
// (a real form POST so the kennel's cookie lands), public pages open plainly.
export function KennelLink({ href, className = '', children }) {
  const next = adminPathFor(href);
  async function onClick(e) {
    if (!next) return;
    e.preventDefault();
    try { await openKennelAdmin(next); } catch { /* the tab already closed itself; the button stays to try again */ }
  }
  return (
    <a className={className} href={kennelUrl(href)} target="_blank" rel="noreferrer" onClick={onClick}>{children}</a>
  );
}

export function OpenKennelAdminButton({ next = null, className = 'biz-btn biz-btn-kennel', children = '🔑 Open the kennel admin' }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function go() {
    setBusy(true); setFailed(false);
    try { await openKennelAdmin(next); } catch { setFailed(true); }
    setBusy(false);
  }
  return (
    <span className="biz-kennel-open">
      <button className={className} onClick={go} disabled={busy}>{busy ? 'Opening…' : children}</button>
      {failed && <span className="biz-hint">Couldn't get your sign-in ready — sign out and back in, then try again.</span>}
    </span>
  );
}

function KennelStatus({ summary, parentView }) {
  const { status, error, reload, data } = summary;
  if (status === 'ok' || status === 'idle') return null;
  if (status === 'loading' && !data) return <p className="biz-kennel-status">🐾 Fetching the kennel…</p>;
  if (status === 'loading') return <p className="biz-kennel-status">Refreshing…</p>;
  if (status === 'unauthorized') {
    return (
      <div className="biz-kennel-status biz-kennel-warn">
        <strong>The kennel didn't accept {parentView ? 'your' : 'your school'} sign-in.</strong>{' '}
        Sign out of this app and sign back in, then tap Refresh. If it keeps happening, tell {parentView ? 'Steven' : 'Mom or Dad'}.
        <button className="biz-btn biz-btn-ghost biz-btn-sm" onClick={reload}>Refresh</button>
      </div>
    );
  }
  return (
    <div className="biz-kennel-status biz-kennel-warn">
      <strong>Couldn't reach the kennel right now.</strong>{' '}
      {error?.message ? <em>({error.message})</em> : null} Check the wifi and try again — nothing is lost.
      <button className="biz-btn biz-btn-ghost biz-btn-sm" onClick={reload}>Try again</button>
    </div>
  );
}

const label = (x) => {
  if (x == null) return '';
  if (typeof x === 'string' || typeof x === 'number') return String(x);
  return x.title ?? x.text ?? x.summary ?? x.label ?? x.name ?? x.kind ?? x.type ?? '';
};
const detail = (x) => (x && typeof x === 'object' ? (x.detail ?? x.note ?? x.body ?? x.description ?? '') : '');
const when = (x) => (x && typeof x === 'object' ? (x.when ?? x.at ?? x.date ?? x.since ?? '') : '');
const linkOf = (x) => (x && typeof x === 'object' ? (x.href ?? x.admin ?? x.page ?? null) : null);
const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
const humanKey = (k) => String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase();

function GenericList({ items, empty, className = 'biz-kennel-list' }) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return empty ? <p className="biz-empty">{empty}</p> : null;
  return (
    <ul className={className}>
      {list.map((it, i) => {
        const href = linkOf(it);
        const text = label(it);
        return (
          <li key={it?.id ?? it?.key ?? i}>
            {href ? <KennelLink href={href}>{text || 'Open'}</KennelLink> : <span>{text}</span>}
            {detail(it) && <span className="biz-kennel-detail"> — {detail(it)}</span>}
            {when(it) && <em className="biz-kennel-when">{when(it)}</em>}
          </li>
        );
      })}
    </ul>
  );
}

// ---- 🐶 Kennel tab ----
export function KennelTab({ summary, parentView }) {
  const d = summary.data;
  const litter = d?.litter;
  const you = parentView ? 'Layla' : 'you';
  return (
    <section className="biz-panel">
      <div className="biz-kennel-bar">
        <OpenKennelAdminButton />
        <button className="biz-btn biz-btn-ghost" onClick={summary.reload} disabled={summary.status === 'loading'}>
          {summary.status === 'loading' ? 'Refreshing…' : '↻ Refresh'}
        </button>
        {d?.generatedAt && <span className="biz-hint">as of {new Date(d.generatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>}
        {d?.role && <span className="biz-kennel-role">{d.role === 'owner' ? 'owner' : 'student'} · {d.who}</span>}
      </div>
      <KennelStatus summary={summary} parentView={parentView} />

      {d && (
        <>
          <div className="biz-goal-card">
            <h3>🐶 {litter ? (litter.name || 'Current litter') : 'No litter on the books right now'}</h3>
            {litter ? (
              <div className="biz-timeline">
                {litter.dob && <span className="biz-tl">🐣 Born: <strong>{litter.dob}</strong></span>}
                {litter.ageDays != null && <span className="biz-tl">📆 Age: <strong>{litter.ageDays} days</strong> ({Math.floor(litter.ageDays / 7)} wks)</span>}
                {litter.goHomeDate && (
                  <span className="biz-tl">🏠 Go-home: <strong>{litter.goHomeDate}</strong>
                    {litter.daysToGoHome != null && <> ({litter.daysToGoHome > 0 ? `in ${litter.daysToGoHome} days` : litter.daysToGoHome === 0 ? 'today!' : 'passed'})</>}
                  </span>
                )}
                {litter.price != null && <span className="biz-tl">💰 Price: <strong>{money(litter.price)}</strong></span>}
                {litter.deposit != null && <span className="biz-tl">🧾 Deposit: <strong>{money(litter.deposit)}</strong></span>}
              </div>
            ) : (
              <p className="biz-hint">When the next litter is entered in the kennel admin it shows up here on its own.</p>
            )}
            {d.counts && typeof d.counts === 'object' && (
              <div className="biz-kennel-chips">
                {Object.entries(d.counts).filter(([, v]) => typeof v === 'number').map(([k, v]) => (
                  <span key={k} className="biz-chip">{v} {humanKey(k)}</span>
                ))}
              </div>
            )}
          </div>

          <div className="biz-split-card">
            <h3>📋 Today's kennel tasks</h3>
            {Array.isArray(d.tasks) && d.tasks.length > 0 ? (
              <ul className="biz-kennel-tasks">
                {d.tasks.map((t, i) => (
                  <li key={t.key ?? i}>
                    <span className="biz-kennel-task-main">
                      <strong>{t.title}</strong>
                      {t.detail && <span className="biz-kennel-detail">{t.detail}</span>}
                    </span>
                    {t.href && <KennelLink className="biz-btn biz-btn-sm" href={t.href}>Do it →</KennelLink>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="biz-empty">Nothing on the kennel list today — the dogs still want {you} though. 🐾</p>
            )}
            {(Array.isArray(d.attention) ? d.attention.length : d.attention) ? (
              <>
                <h4>⚠️ Needs attention</h4>
                <GenericList items={Array.isArray(d.attention) ? d.attention : [d.attention]} />
              </>
            ) : null}
            {Array.isArray(d.upcoming) && d.upcoming.length > 0 && (
              <>
                <h4>🗓️ Coming up</h4>
                <GenericList items={d.upcoming} />
              </>
            )}
          </div>

          <div>
            <h3 className="biz-kennel-h">🐾 The puppies</h3>
            {Array.isArray(d.puppies) && d.puppies.length > 0 ? (
              <div className="biz-pup-grid">
                {d.puppies.map((p) => {
                  const cover = p.cover || (Array.isArray(p.photos) ? p.photos[0] : null);
                  const coverUrl = typeof cover === 'string' ? cover : cover?.url ?? cover?.src ?? null;
                  return (
                    <div key={p.id ?? p.name} className="biz-pup">
                      {coverUrl
                        ? <img className="biz-pup-img" src={kennelUrl(coverUrl)} alt={p.name ?? 'puppy'} loading="lazy" />
                        : <div className="biz-pup-img biz-pup-noimg">🐶</div>}
                      <div className="biz-pup-body">
                        <strong>{p.name ?? 'Unnamed'}</strong>
                        <span className="biz-pup-meta">{p.sex === 'F' || /^f/i.test(p.sex ?? '') ? '♀' : '♂'} {p.color ?? ''}</span>
                        {p.status && <span className={`biz-pupstatus biz-pupstatus-${slug(p.status)}`}>{p.status}</span>}
                        <span className="biz-pup-links">
                          {p.page && <KennelLink href={p.page}>Public page</KennelLink>}
                          {p.admin && <KennelLink href={p.admin}>Edit</KennelLink>}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : <p className="biz-empty">No puppies listed right now.</p>}
          </div>

          <div className="biz-split-card">
            <h3>💌 Inquiries</h3>
            {Array.isArray(d.inquiries) && d.inquiries.length > 0 ? (
              <ul className="biz-kennel-list">
                {d.inquiries.map((q, i) => (
                  <li key={q.id ?? i}>
                    {q.href ? <KennelLink href={q.href}><strong>{q.name || 'Someone'}</strong></KennelLink> : <strong>{q.name || 'Someone'}</strong>}
                    {q.where && <span className="biz-kennel-detail"> via {q.where}</span>}
                    {q.since && <em className="biz-kennel-when">{q.since}</em>}
                    <span className={`biz-pupstatus ${q.replied ? 'biz-pupstatus-sold' : 'biz-pupstatus-reserved'}`}>{q.replied ? 'replied ✓' : 'waiting for a reply'}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="biz-empty">No open inquiries.</p>}
            {!parentView && <p className="biz-hint">Replies to buyers go to Mom or Dad to approve before they send — that's the rule for the whole kennel, not just you.</p>}
          </div>

          {d.role === 'student' && d.approvals && (
            <div className="biz-split-card">
              <h3>✅ Waiting on a parent</h3>
              <GenericList items={d.approvals.pending} empty="Nothing waiting — you're all caught up." />
              {Array.isArray(d.approvals.decided) && d.approvals.decided.length > 0 && (
                <>
                  <h4>Answered</h4>
                  <GenericList items={d.approvals.decided} />
                </>
              )}
            </div>
          )}

          {Array.isArray(d.activity) && d.activity.length > 0 && (
            <details className="biz-care-history" open>
              <summary>Recent activity ({d.activity.length})</summary>
              <GenericList items={d.activity} className="biz-kennel-list biz-kennel-activity" />
            </details>
          )}
        </>
      )}
    </section>
  );
}

// ---- 📒 Money, kennel mode: the ledger is read-only here ----
export function KennelMoneyTab({ studentId, summary, txns, parentView }) {
  const m = summary.data?.money;
  const [adding, setAdding] = useState(false);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');

  const distributions = txns.filter((t) => t.type === 'expense' && t.category === DISTRIBUTION);
  const distTotal = distributions.reduce((s, t) => s + Number(t.amount || 0), 0);
  const older = txns.filter((t) => !(t.type === 'expense' && t.category === DISTRIBUTION));

  async function saveDistribution() {
    if (!Number(amount)) return;
    await addDoc(collection(db, 'businesses', studentId, 'transactions'), {
      type: 'expense', amount: Number(amount), note, category: DISTRIBUTION,
      holder: 'bank', paidBy: 'llc', date: todayISO(), createdAt: serverTimestamp(),
    });
    setAdding(false); setAmount(''); setNote('');
  }

  const byCategory = m?.byCategory
    ? (Array.isArray(m.byCategory)
      ? m.byCategory.map((r) => [r.category ?? r.name ?? r.label ?? '—', r.amount ?? r.total ?? r.net ?? 0, r])
      : Object.entries(m.byCategory).map(([k, v]) => [k, typeof v === 'number' ? v : (v?.amount ?? v?.total ?? v?.net ?? 0), v]))
    : [];

  return (
    <section className="biz-panel">
      <p className="biz-hint">📒 The LLC's books live in the <strong>kennel ledger</strong> — one set of numbers, kept by the kennel admin. This page shows them; changes are made over there{parentView ? '' : ' and approved by a parent'}.</p>
      <KennelStatus summary={summary} parentView={parentView} />

      {m && (
        <>
          <div className="biz-totals">
            <span className="biz-chip">Income {money(m.income)}</span>
            <span className="biz-chip">Expenses {money(m.expenses)}</span>
            <span className={`biz-chip biz-chip-profit ${Number(m.net) < 0 ? 'biz-neg' : ''}`}>Net {money(m.net)}</span>
            {m.toCollect != null && <span className="biz-chip biz-chip-collect">Still to collect {money(m.toCollect)}</span>}
          </div>
          <div className="biz-actions">
            {m.page && <KennelLink className="biz-btn biz-btn-kennel" href={m.page}>📖 See the full ledger</KennelLink>}
            <button className="biz-btn biz-btn-ghost" onClick={summary.reload} disabled={summary.status === 'loading'}>↻ Refresh</button>
          </div>

          {byCategory.length > 0 && (
            <table className="biz-table">
              <thead><tr><th>By category</th><th className="biz-right">Amount</th></tr></thead>
              <tbody>
                {byCategory.map(([k, v], i) => (
                  <tr key={`${k}-${i}`}><td>{humanKey(k)}</td><td className="biz-right">{money(v)}</td></tr>
                ))}
              </tbody>
            </table>
          )}

          {Array.isArray(m.recent) && m.recent.length > 0 && (
            <table className="biz-table">
              <thead><tr><th>Date</th><th>What</th><th className="biz-right">Amount</th></tr></thead>
              <tbody>
                {m.recent.map((r, i) => {
                  const kind = String(r.kind ?? r.type ?? '').toLowerCase();
                  const amt = Number(r.amount ?? 0);
                  const isExpense = kind.includes('expense') || kind === 'out' || amt < 0;
                  return (
                    <tr key={r.id ?? i} className={isExpense ? 'biz-row-exp' : ''}>
                      <td>{r.date ?? r.when ?? ''}</td>
                      <td>{r.note ?? r.memo ?? r.description ?? r.title ?? r.category ?? ''}{r.category && (r.note || r.memo || r.description) ? <em className="biz-kennel-when">{r.category}</em> : null}</td>
                      <td className="biz-right">{isExpense ? '−' : '+'}{money(Math.abs(amt))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}

      <div className="biz-split-card">
        <h3>💼 Distributions to Layla</h3>
        <p className="biz-hint">The one thing this page keeps itself: what the LLC has paid out to {parentView ? 'Layla' : 'you'}. Your give/save/spend applies to this money.</p>
        <p className="biz-goal-nums">Paid out so far: <strong>{money(distTotal)}</strong></p>
        {!adding ? (
          <button className="biz-btn biz-btn-ghost" onClick={() => setAdding(true)}>+ Record a distribution</button>
        ) : (
          <div className="biz-form">
            <label>Amount $<input type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
            <label>Note<input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. first puppy deposit share" /></label>
            <button className="biz-btn" onClick={saveDistribution} disabled={!Number(amount)}>Save it</button>
            <button className="biz-cancel" onClick={() => setAdding(false)}>cancel</button>
          </div>
        )}
        {distributions.length > 0 && (
          <table className="biz-table">
            <tbody>
              {distributions.map((t) => (
                <tr key={t.id}><td>{t.date}</td><td>{t.note || DISTRIBUTION}</td><td className="biz-right">{money(t.amount)}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {older.length > 0 && (
        <details className="biz-care-history">
          <summary>Older entries kept from before the kennel ledger took over ({older.length})</summary>
          <table className="biz-table">
            <tbody>
              {older.map((t) => (
                <tr key={t.id} className={t.type === 'expense' ? 'biz-row-exp' : ''}>
                  <td>{t.date}</td><td>{t.note || t.category}</td><td className="biz-right">{t.type === 'expense' ? '−' : '+'}{money(t.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}
