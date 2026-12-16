/**
 * 终末地风格线性图标：24×24 网格、1.5px 描边、currentColor、无填充。
 * 图标默认装饰（aria-hidden）；图标按钮必须另外提供可见文字或 aria-label。
 * 用法：<Icon name='volume' size={20} />
 */

const ICON_PATHS = {
  check: ['M20 6 9 17l-5-5'],
  x: ['M18 6 6 18', 'M6 6l12 12'],
  close: ['M18 6 6 18', 'M6 6l12 12'],
  play: ['M8 5.5v13l10.5-6.5z'],
  volume: [
    'M4 9.5v5h3.5l4.5 4V5.5L7.5 9.5H4z',
    'M15.5 8.5a5 5 0 0 1 0 7',
    'M18.5 6a8.5 8.5 0 0 1 0 12',
  ],
  book: [
    'M12 6.5C10.5 5 8 4.5 4 4.5v13c4 0 6.5.5 8 2 1.5-1.5 4-2 8-2v-13c-4 0-6.5.5-8 2z',
    'M12 6.5v13',
  ],
  settings: [
    'M4 7h8',
    'M16 7h4',
    'M4 12h2',
    'M10 12h10',
    'M4 17h8',
    'M16 17h4',
    'M12 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
    'M6 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
    'M12 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  ],
  sun: [
    'M8 12a4 4 0 1 0 8 0a4 4 0 1 0-8 0',
    'M12 2v2.5',
    'M12 19.5V22',
    'M2 12h2.5',
    'M19.5 12H22',
    'M4.6 4.6l1.8 1.8',
    'M17.6 17.6l1.8 1.8',
    'M19.4 4.6l-1.8 1.8',
    'M6.4 17.6l-1.8 1.8',
  ],
  moon: ['M20.5 14.3A8.6 8.6 0 0 1 9.7 3.5 8.5 8.5 0 1 0 20.5 14.3z'],
  'arrow-left': ['M19 12H5', 'M11 6l-6 6 6 6'],
  'arrow-right': ['M5 12h14', 'M13 6l6 6-6 6'],
  'chevron-left': ['M15 5l-7 7 7 7'],
  'chevron-right': ['M9 5l7 7-7 7'],
  shuffle: [
    'M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.2-8.6c.8-1.1 2-1.7 3.3-1.7H22',
    'M18 2l4 4-4 4',
    'M2 6h1.9c1.5 0 2.9.9 3.6 2.2',
    'M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8',
    'M18 14l4 4-4 4',
  ],
  calendar: ['M4 5h16v15H4z', 'M8 3v4', 'M16 3v4', 'M4 10h16'],
  download: ['M12 4v11', 'M7.5 10.5 12 15l4.5-4.5', 'M5 20h14'],
  printer: ['M7 8V4h10v8', 'M5 8h14v8h-3.5', 'M8 13h8v7H8z'],
  user: [
    'M8 8a4 4 0 1 0 8 0a4 4 0 1 0-8 0',
    'M4 20c0-3.8 3.6-6 8-6s8 2.2 8 6',
  ],
  plus: ['M12 5v14', 'M5 12h14'],
  undo: ['M9 14l-5-5 5-5', 'M4 9h10a6 6 0 0 1 0 12h-3'],
  refresh: [
    'M20 11a8 8 0 0 0-14.3-4.3L4 8',
    'M4 4v4h4',
    'M4 13a8 8 0 0 0 14.3 4.3L20 16',
    'M20 20v-4h-4',
  ],
  alert: ['M12 4 3 20h18L12 4z', 'M12 10v4', 'M12 17.5v.5'],
  info: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0', 'M12 11v6', 'M12 7.5v.5'],
  clock: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0', 'M12 7v5l3 2'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'],
} as const;

export type IconName = keyof typeof ICON_PATHS;

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
}

export function Icon({ name, size = 20, className }: IconProps) {
  const paths = ICON_PATHS[name];
  return (
    <svg
      className={className ? 'ui-icon ' + className : 'ui-icon'}
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth={1.5}
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
      focusable='false'
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
