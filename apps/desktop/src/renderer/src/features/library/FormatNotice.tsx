/**
 * Format notice (unit 139): a hard-edged callout with a level-coloured left bar saying what a replay's format
 * lets the viewer show (./replayFormat.ts). Used by the match detail; the player has its own, smaller one.
 */
import { clsx } from 'clsx';
import type { ReactNode } from 'react';
import type { FormatNotice } from './replayFormat';

export const NOTICE_BAR: Record<FormatNotice['level'], string> = {
  legacy: 'border-l-yellow',
  unsupported: 'border-l-accent',
  damaged: 'border-l-accent',
  unverified: 'border-l-[#45abf3]',
};

export const NOTICE_TITLE: Record<FormatNotice['level'], string> = {
  legacy: 'text-yellow',
  unsupported: 'text-accent',
  damaged: 'text-accent',
  unverified: 'text-[#45abf3]',
};

export function FormatNoticeBox({
  notice,
  className,
  testId = 'format-notice',
  children,
}: {
  notice: FormatNotice;
  className?: string;
  testId?: string;
  children?: ReactNode;
}) {
  return (
    <div
      role="note"
      className={clsx(
        'border border-border border-l-4 bg-raised/60 px-4 py-3',
        NOTICE_BAR[notice.level],
        className,
      )}
      data-testid={testId}
      data-level={notice.level}
    >
      <p
        className={clsx(
          'font-display text-base font-bold uppercase leading-tight tracking-wider',
          NOTICE_TITLE[notice.level],
        )}
      >
        {notice.title}
      </p>
      <p className="mt-1 font-body text-sm text-muted" data-testid={`${testId}-body`}>
        {notice.body}
      </p>
      {notice.reason && (
        <p className="mt-1.5 font-mono text-xs text-slate" data-testid={`${testId}-reason`}>
          {notice.reason}
        </p>
      )}
      {children}
    </div>
  );
}
