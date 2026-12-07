// Little drawings for seasonal pieces that have no emoji. Sized in em so they
// scale with the text around them, exactly like an emoji would.
const ICING = '#fff8ee';
const DOUGH = '#b5692e';
const DOUGH_DARK = '#8a4a1c';

function GingerMan() {
  return (
    <svg viewBox="0 0 64 64" width="1.25em" height="1.25em" style={{ verticalAlign: '-0.25em' }} role="img" aria-label="gingerbread man">
      <g fill={DOUGH} stroke={DOUGH_DARK} strokeWidth="2" strokeLinejoin="round">
        <path d="M32 24c-4 0-7 1-9 3l-13-3c-4-1-7 2-7 5s2 6 6 6l12 2v6L11 53c-2 3-1 7 2 8s6 0 8-3l11-12 11 12c2 3 5 4 8 3s4-5 2-8L43 43v-6l12-2c4 0 6-3 6-6s-3-6-7-5l-13 3c-2-2-5-3-9-3z" />
        <circle cx="32" cy="14" r="12" />
      </g>
      <circle cx="27.5" cy="12" r="1.9" fill="#3a2010" />
      <circle cx="36.5" cy="12" r="1.9" fill="#3a2010" />
      <path d="M26 17.5c2 3 10 3 12 0" fill="none" stroke={ICING} strokeWidth="2" strokeLinecap="round" />
      <circle cx="32" cy="32" r="2.2" fill="#d6312b" />
      <circle cx="32" cy="39.5" r="2.2" fill="#2e9b4f" />
      <g fill="none" stroke={ICING} strokeWidth="2" strokeLinecap="round">
        <path d="M9 27.5c1 2 1 4 0 6" />
        <path d="M55 27.5c-1 2-1 4 0 6" />
        <path d="M13 53c2 0 4 1 5 3" />
        <path d="M51 53c-2 0-4 1-5 3" />
      </g>
    </svg>
  );
}

function GingerHouse() {
  return (
    <svg viewBox="0 0 64 64" width="1.3em" height="1.3em" style={{ verticalAlign: '-0.25em' }} role="img" aria-label="gingerbread house">
      <rect x="12" y="30" width="40" height="28" rx="2" fill={DOUGH} stroke={DOUGH_DARK} strokeWidth="2" />
      <path d="M32 6 4 32h56z" fill="#9a5524" stroke={DOUGH_DARK} strokeWidth="2" strokeLinejoin="round" />
      <path d="M32 6 4 32c3 2 5 0 7-2s4 3 7 1 3-4 6-2 4 2 8 0 5 2 8 0 3-1 6 1 4 4 7 2 4 2 7 0z" fill={ICING} />
      <rect x="27" y="42" width="10" height="16" rx="5" fill="#d6312b" stroke={DOUGH_DARK} strokeWidth="1.5" />
      <circle cx="34.5" cy="51" r="1.1" fill={ICING} />
      <rect x="15.5" y="38" width="8" height="8" rx="1.5" fill="#ffd866" stroke={ICING} strokeWidth="1.5" />
      <rect x="40.5" y="38" width="8" height="8" rx="1.5" fill="#ffd866" stroke={ICING} strokeWidth="1.5" />
      <circle cx="32" cy="24" r="3.2" fill="#2e9b4f" stroke={ICING} strokeWidth="1.5" />
      <path d="M12 58h40" stroke={ICING} strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

const ART = { gingerman: GingerMan, gingerhouse: GingerHouse };

// Renders an emoji as-is, or the drawing an 'art:<name>' piece points at.
export default function SeasonPiece({ piece }) {
  if (typeof piece === 'string' && piece.startsWith('art:')) {
    const Art = ART[piece.slice(4)];
    return Art ? <Art /> : null;
  }
  return piece;
}
