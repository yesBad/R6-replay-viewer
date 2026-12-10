/**
 * Unit 124: "3 fallbacks" — a small count of the stand-ins this session, shown in the F3 overlay and on the
 * loading screen so a user notices before reporting. Renders only when there is one, and only re-renders when the
 * count changes.
 */
import { clsx } from 'clsx';
import { useFallbackCount } from './fallbacks';

export function FallbackBadge({
  className,
  testId = 'fallback-badge',
}: {
  className?: string;
  testId?: string;
}) {
  const n = useFallbackCount();
  if (!n) return null;
  return (
    <span
      className={clsx('font-mono text-[11px] text-yellow', className)}
      data-testid={testId}
      data-count={n}
      title="Some models, clips, textures or sounds loaded as stand-ins. Settings › Diagnostics lists them."
    >
      {n} fallback{n === 1 ? '' : 's'} · Settings › Diagnostics
    </span>
  );
}
