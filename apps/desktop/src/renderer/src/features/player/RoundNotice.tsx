/**
 * Non-blocking "no player positions" notice on the player screen (unit 139; when: ./roundNoticeRule.ts). It sits
 * under the top bar and the background-loading chip, leaves the viewport, kill feed, timeline and hotkeys usable,
 * hides with the HUD (H), under the scoreboard (Tab) and round menu (U) and while the loading screen is up, and
 * "Hide" dismisses it for the round (by match and round index, for the rest of the session).
 */
import type { MatchSummary, RoundData } from '@r6/shared';
import { clsx } from 'clsx';
import { useMemo, useState } from 'react';
import { Button } from '../../ui';
import { usePlayback } from '../playback/store';
import { noFocus } from './noFocus';
import { roundNotice } from './roundNoticeRule';

const BAR: Record<string, string> = {
  legacy: 'border-l-yellow',
  unsupported: 'border-l-accent',
  truncated: 'border-l-accent',
};

/** Rounds whose notice was hidden this session (a reload, retry or round switch keeps it hidden). */
const dismissed = new Set<string>();
const dismissKey = (r: Pick<RoundData, 'matchId' | 'roundIndex' | 'file'>) =>
  `${r.matchId}\u0000${r.roundIndex}\u0000${r.file}`;

/** Tests: forget every "Hide". */
export function resetRoundNoticeDismissals(): void {
  dismissed.clear();
}

export function RoundNotice({
  round,
  match,
  loading,
}: {
  round: RoundData;
  match?: Pick<MatchSummary, 'format' | 'formatReason'> | null;
  loading: boolean;
}) {
  const hidden = usePlayback((s) => !s.hudVisible || s.scoreboardOpen || s.roundMenuOpen);
  const [, rerender] = useState(0);
  const notice = useMemo(() => roundNotice(round, match), [round, match]);
  const key = dismissKey(round);
  if (!notice || loading || hidden || dismissed.has(key)) return null;
  return (
    <div
      role="status"
      className={clsx(
        // below the top bar and LoadingBackground's chip (top 118 px, about 26 px tall)
        'pointer-events-auto absolute left-1/2 top-[152px] z-10 w-[min(520px,calc(100%-32px))] -translate-x-1/2 border border-border border-l-4 bg-bg/85 px-4 py-3 shadow-lg backdrop-blur-[2px]',
        BAR[notice.level] ?? 'border-l-[#45abf3]',
      )}
      data-testid="round-notice"
      data-level={notice.level}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-display text-base font-bold uppercase leading-tight tracking-wider text-white">
            {notice.title}
          </p>
          <p className="mt-1 font-body text-sm text-muted">{notice.body}</p>
          {notice.reason && (
            <p className="mt-1.5 font-mono text-xs text-slate" data-testid="round-notice-reason">
              {notice.reason}
            </p>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            dismissed.add(key);
            rerender((n) => n + 1);
          }}
          data-testid="round-notice-hide"
          {...noFocus}
        >
          Hide
        </Button>
      </div>
    </div>
  );
}
