import { Component } from 'react';

const KEY = 'crash-reloaded-at';

// If anything on a page throws while drawing, React leaves a blank white
// screen. Instead: reload once on its own (that also picks up a newer build if
// the tab was holding old code), and if it crashes again right away, show a
// friendly Reload button rather than nothing.
export default class CrashGuard extends Component {
  state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  componentDidCatch(error) {
    console.error('Page crashed:', error);
    let last = 0;
    try { last = Number(sessionStorage.getItem(KEY)) || 0; } catch { /* private window */ }
    if (Date.now() - last > 60_000) {
      try { sessionStorage.setItem(KEY, String(Date.now())); } catch { /* private window */ }
      window.location.reload();
    }
  }

  render() {
    if (!this.state.crashed) return this.props.children;
    return (
      <div style={{ maxWidth: 420, margin: '20vh auto', padding: 24, textAlign: 'center', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ fontSize: 48 }}>🛠️</div>
        <h2 style={{ margin: '12px 0 8px' }}>Oops — the page hiccuped.</h2>
        <p style={{ margin: '0 0 20px', color: '#555' }}>Tap Reload. If it keeps happening, tell Mom or Dad.</p>
        <button
          onClick={() => window.location.reload()}
          style={{ fontSize: 18, padding: '10px 28px', borderRadius: 999, border: 'none', background: '#2e7d4f', color: '#fff', cursor: 'pointer' }}
        >
          Reload
        </button>
      </div>
    );
  }
}
