import type { CSSProperties } from 'react';

export type GlyphName =
  | 'check' | 'x' | 'play' | 'volume' | 'book' | 'settings' | 'sun' | 'moon'
  | 'arrow-left' | 'arrow-right' | 'chevron-left' | 'chevron-right' | 'shuffle'
  | 'calendar' | 'download' | 'printer' | 'user' | 'close' | 'refresh' | 'clock'
  | 'library' | 'plus' | 'upload' | 'image' | 'trash' | 'edit' | 'search' | 'sparkles'
  | 'shield' | 'users' | 'sliders' | 'grid' | 'log-out' | 'eye' | 'eye-off' | 'star';

const paths: Record<GlyphName, React.ReactNode> = {
  check: <path d="M4 12.5l5 5L20 6.5" />,
  x: <path d="M5 5l14 14M19 5L5 19" />,
  play: <path d="M8 5v14l11-7z" />,
  volume: <><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M16 8.5a5 5 0 010 7M18.7 6a8.5 8.5 0 010 12" /></>,
  book: <><path d="M12 6.5C9.5 5 6.5 4.5 4 5.5v13c2.5-1 5.5-.5 8 1 2.5-1.5 5.5-2 8-1v-13c-2.5-1-5.5-.5-8 1z" /><path d="M12 6.5v13M7 9.5c1.2-.3 2.3-.2 3.4.3M7 13c1.2-.3 2.3-.2 3.4.3M13.6 9.8c1.1-.5 2.2-.6 3.4-.3M13.6 13.3c1.1-.5 2.2-.6 3.4-.3" /></>,
  settings: <><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" /><circle cx="15" cy="6" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="17" cy="18" r="2" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" /></>,
  moon: <path d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z" />,
  'arrow-left': <path d="M19 12H5M11 6l-6 6 6 6" />,
  'arrow-right': <path d="M5 12h14M13 6l6 6-6 6" />,
  'chevron-left': <path d="M15 5l-7 7 7 7" />,
  'chevron-right': <path d="M9 5l7 7-7 7" />,
  shuffle: <><path d="M3 7h3c5 0 7 10 12 10h3M18 5l3 2-3 2M3 17h3c1.8 0 3.2-1.3 4.5-3M21 15l-3 2 3 2M14.5 10c1.1-1.7 2.4-3 4.5-3h2" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" /><path d="M3 10h18M8 3v4M16 3v4" /></>,
  download: <path d="M12 3v12M7 11l5 5 5-5M4 20h16" />,
  printer: <><path d="M7 8V3h10v5M7 17H4V9h16v8h-3M7 14h10v7H7z" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" /></>,
  close: <path d="M5 5l14 14M19 5L5 19" />,
  refresh: <><path d="M20 11a8 8 0 10-2.3 6.7M20 4v7h-7" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v6l4 2" /></>,
  library: <><rect x="3" y="4" width="4" height="16" /><rect x="9" y="4" width="4" height="16" /><path d="M15.5 5.2l3.6-.8 3.2 15.2-3.6.8z" /><path d="M2 21h20" /></>,
  plus: <path d="M12 4v16M4 12h16" />,
  upload: <><path d="M12 16V4M7 9l5-5 5 5M4 20h16" /></>,
  image: <><rect x="3" y="4" width="18" height="16" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="M20 15.5l-4.5-4.5-5 5-2.5-2.5-4 4" /></>,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" /></>,
  edit: <><path d="M4 20l4.5-1L20 7.5 16.5 4 5 15.5 4 20z" /><path d="M13.5 7l3.5 3.5" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>,
  sparkles: <><path d="M11 3l1.7 4.8L17.5 9.5l-4.8 1.7L11 16l-1.7-4.8L4.5 9.5l4.8-1.7L11 3z" /><path d="M18.5 14l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9.9-2.4z" /></>,
  shield: <><path d="M12 3l8 3v5.5c0 4.4-3 7.9-8 9.5-5-1.6-8-5.1-8-9.5V6l8-3z" /><path d="M8.5 12l2.4 2.4 4.6-4.8" /></>,
  users: <><circle cx="9" cy="8" r="3.2" /><path d="M3 20c0-3.3 2.7-5.2 6-5.2s6 1.9 6 5.2" /><path d="M16 4.8a3 3 0 010 5.8M17.5 15.2c2.1.6 3.5 2.2 3.5 4.8" /></>,
  sliders: <><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" /><circle cx="15" cy="6" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="17" cy="18" r="2" /></>,
  grid: <><rect x="3" y="3" width="7.5" height="7.5" /><rect x="13.5" y="3" width="7.5" height="7.5" /><rect x="3" y="13.5" width="7.5" height="7.5" /><rect x="13.5" y="13.5" width="7.5" height="7.5" /></>,
  'log-out': <><path d="M10 4H4v16h6M14 8l4 4-4 4M8 12h10" /></>,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="3" /></>,
  'eye-off': <><path d="M3 3l18 18M10.6 6A9.7 9.7 0 0112 5.5c6 0 9.5 6.5 9.5 6.5a17.6 17.6 0 01-3.4 4.1M6.5 7.5A17 17 0 002.5 12S6 18.5 12 18.5c1.4 0 2.7-.3 3.9-.8" /><path d="M9.9 9.9a3 3 0 004.2 4.2" /></>,
  star: <path d="M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.1 6.6 20l1-6.1L3.2 9.6l6.1-.9L12 3.2z" />,
};

export function Glyph({ name, size = 20, className, style }: { name: GlyphName; size?: number; className?: string; style?: CSSProperties }) {
  return (
    <svg className={className} style={style} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true" focusable="false">
      {paths[name]}
    </svg>
  );
}
