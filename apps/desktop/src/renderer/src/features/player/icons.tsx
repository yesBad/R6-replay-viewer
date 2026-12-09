/** Minimal geometric control-bar glyphs (inline SVG, currentColor). */
import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" {...rest}>
      {children}
    </svg>
  );
}

export const PlayGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M4 2.5v11L13.5 8z" />
  </Svg>
);

export const PauseGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z" />
  </Svg>
);

export const RewindGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M8 3V0.8L4.2 3.8 8 6.8V4.6a4.4 4.4 0 1 1-4.4 4.4H2a6 6 0 1 0 6-6z" />
  </Svg>
);

export const ChevronGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M3 10.5 8 5.5l5 5-1.1 1.1L8 7.7l-3.9 3.9z" />
  </Svg>
);

export const SkullGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M8 1.5c-3.3 0-5.5 2.2-5.5 5.2 0 1.9.9 3.1 2 3.8v2.5h1.6v-1.4h1.1v1.4h1.6v-1.4h1.1v1.4h1.6v-2.5c1.1-.7 2-1.9 2-3.8 0-3-2.2-5.2-5.5-5.2zM5.7 8.9a1.3 1.3 0 1 1 0-2.6 1.3 1.3 0 0 1 0 2.6zm4.6 0a1.3 1.3 0 1 1 0-2.6 1.3 1.3 0 0 1 0 2.6z" />
  </Svg>
);

/** Previous timeline event: a bar and a left-pointing triangle. */
export const PrevEventGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M3 3h2v10H3zM13 3v10L6 8z" />
  </Svg>
);

/** Next timeline event: a right-pointing triangle and a bar. */
export const NextEventGlyph = (p: P) => (
  <Svg {...p}>
    <path d="M11 3h2v10h-2zM3 3v10l7-5z" />
  </Svg>
);
