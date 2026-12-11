/**
 * Match detail (OWNER: unit 21): map-art banner header with result and score, match facts, the
 * round-by-round outcome strip, the `<MatchScoreboard>` slot (unit 23), and the open-round / archive
 * actions. Data and navigation come in through props; archive status comes from the library store.
 */
import type { MatchDetail } from '@r6/shared';
import { clsx } from 'clsx';
import type { ReactNode, Ref } from 'react';
import { Button, Panel, Spinner } from '../../ui';
import { MatchScoreboard } from '../scoreboard';
import { FormatNoticeBox } from './FormatNotice';
import { MapArt } from './MapArt';
import { BadgeChip, RESULT_TEXT, teamColor } from './MatchList';
import {
  formatBytes,
  formatDate,
  formatDuration,
  formatTime,
  matchBadges,
  modeLabel,
  perspectiveScore,
  RESULT_LABEL,
  recordingTeam,
  roundOutcomes,
} from './model';
import { RoundStrip } from './RoundStrip';
import { formatBadges, matchFormatNotice, seasonLabel } from './replayFormat';
import { archiveMatch, useLibraryLive } from './store';

const NOTE = 'font-display text-xs uppercase tracking-[0.18em] text-slate';

/**
 * The scoreboard panel's note: progress while the rounds are read in the background (the table fills in
 * round by round), how many rounds the stats cover when some could not be read, or nothing when complete.
 */
function statsNote(m: MatchDetail): ReactNode {
  const s = m.statsRounds;
  if (!s) {
    if (m.stats) return null;
    return (
      <span className={NOTE} data-testid="stats-pending" title="Player stats appear once the rounds are read">
        Round stats not read yet
      </span>
    );
  }
  const done = s.parsed + s.failed;
  if (done < s.total)
    return (
      <span
        className={clsx(NOTE, 'inline-flex items-center gap-2')}
        data-testid="stats-pending"
        title="The rounds of this match are read in the background; the stats fill in as each one finishes"
      >
        <Spinner size={12} />
        Reading rounds {done}/{s.total}
      </span>
    );
  return (
    <span
      className={NOTE}
      data-testid="stats-partial"
      title={`${s.failed} round${s.failed === 1 ? '' : 's'} of this match could not be read`}
    >
      {s.parsed} of {s.total} rounds
    </span>
  );
}

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 border-l border-border px-4 first:border-l-0 first:pl-0">
      <span className="font-display text-[11px] font-semibold uppercase tracking-[0.22em] text-slate">
        {label}
      </span>
      <span className="truncate font-num text-xl font-semibold leading-none tabular" data-testid={testId}>
        {children}
      </span>
    </div>
  );
}

export interface MatchDetailViewProps {
  match: MatchDetail;
  onOpenRound(roundIndex: number): void;
  /** ← on the first round tile (back to the list). */
  onExitRounds?(): void;
  roundsRef?: Ref<HTMLDivElement>;
  /** Previous match kept on screen while the selected one loads: not ready, not interactive. */
  stale?: boolean;
}

export function MatchDetailView({
  match: m,
  onOpenRound,
  onExitRounds,
  roundsRef,
  stale,
}: MatchDetailViewProps) {
  const archiveState = useLibraryLive((s) => s.archiving[m.matchId]);
  const { own, score } = perspectiveScore(m);
  const enemy = own === 0 ? 1 : 0;
  const rec = m.recordingPlayer;
  const recTeam = recordingTeam(m);
  const rounds = roundOutcomes(m);
  const badges = [...matchBadges(m), ...formatBadges(m)];
  const notice = matchFormatNotice(m);
  const season = seasonLabel(m);
  const archived = m.archived || m.source === 'archive';
  const teamName = (t: 0 | 1) => m.teamNames[t] || `Team ${t + 1}`;

  return (
    <div
      className={clsx(
        'flex flex-col transition-opacity duration-150',
        stale && 'pointer-events-none opacity-50',
      )}
      data-testid="match-detail"
      data-match-id={m.matchId}
      data-ready={stale ? undefined : 'true'}
      data-stale={stale ? 'true' : undefined}
      aria-busy={stale || undefined}
      inert={stale || undefined}
    >
      <MapArt
        worldId={m.worldId}
        mapKey={m.mapKey}
        mapName={m.mapName}
        vignette={false}
        glyphClassName="opacity-60"
        className="h-[260px] shrink-0"
      >
        <div
          className="absolute inset-0"
          style={{
            background:
              'linear-gradient(to top, #0c0f16 0%, rgb(12 15 22 / 0.82) 38%, rgb(12 15 22 / 0.2) 100%), linear-gradient(to right, rgb(12 15 22 / 0.85), transparent 70%)',
          }}
        />
        <div className="absolute inset-x-8 bottom-6 flex items-end justify-between gap-6">
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="bg-info px-1.5 py-0.5 font-mono text-[13px] uppercase leading-5 text-muted">
                {formatDate(m.startTime)} · {formatTime(m.startTime)}
              </span>
              <span className="font-display text-sm font-semibold uppercase tracking-[0.18em] text-muted">
                {modeLabel(m)}
              </span>
              {badges.map((b) => (
                <BadgeChip key={b.key} badge={b} />
              ))}
            </div>
            <h1
              className="truncate font-display text-[64px] font-bold uppercase leading-[0.9] tracking-wide"
              style={{ textShadow: '0 0 2px #151d30' }}
              data-testid="detail-map"
            >
              {m.mapName}
            </h1>
            <div className="flex items-baseline gap-5">
              <span
                className={clsx(
                  'font-display text-3xl font-bold uppercase tracking-[0.14em]',
                  RESULT_TEXT[m.result] ?? 'text-slate',
                )}
                data-testid="detail-result"
              >
                {RESULT_LABEL[m.result] ?? RESULT_LABEL.unknown}
              </span>
              <span
                className="font-num text-[44px] font-bold leading-none tabular"
                data-testid="detail-score"
              >
                <span style={{ color: teamColor(own) }}>{score[0]}</span>
                <span className="px-2 text-slate">–</span>
                <span style={{ color: teamColor(enemy) }}>{score[1]}</span>
              </span>
              <span className="truncate font-display text-base font-semibold uppercase tracking-[0.12em] text-muted">
                <span style={{ color: teamColor(own) }}>{teamName(own)}</span>
                <span className="px-2 text-slate">vs</span>
                <span style={{ color: teamColor(enemy) }}>{teamName(enemy)}</span>
              </span>
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2">
            <div className="flex gap-2">
              <Button
                variant="secondary"
                size="lg"
                disabled={archived || archiveState?.busy}
                onClick={() => void archiveMatch(m.matchId)}
                data-testid="archive-button"
                title={
                  archived
                    ? 'This match is archived'
                    : 'Copy this match to the archive so the game never deletes it'
                }
              >
                <span className="flex items-center gap-2">
                  {archiveState?.busy && <Spinner />}
                  {archived ? 'Archived' : archiveState?.busy ? 'Archiving' : 'Archive'}
                </span>
              </Button>
              <Button
                variant="primary"
                size="lg"
                disabled={!m.rounds.length}
                onClick={() => onOpenRound(m.rounds[0]?.roundIndex ?? 0)}
                data-testid="watch-button"
              >
                Watch replay
              </Button>
            </div>
            {archiveState?.error && (
              <span className="max-w-[360px] text-right text-sm text-accent" data-testid="archive-error">
                Archive failed: {archiveState.error}
              </span>
            )}
          </div>
        </div>
      </MapArt>

      <div className="flex flex-col gap-5 px-8 pt-4 pb-10">
        <div className="flex flex-wrap gap-y-3 border-y border-border py-3" data-testid="match-facts">
          <Fact label="Rounds" testId="fact-rounds">
            {m.rounds.length}
          </Fact>
          <Fact label="Duration">{formatDuration(m.durationSec)}</Fact>
          <Fact label="Players">{m.players.length}</Fact>
          {rec && (
            <Fact label="Recorded by">
              <span
                className="font-display uppercase"
                style={{ color: recTeam === undefined ? undefined : teamColor(recTeam) }}
              >
                {rec.name}
              </span>
            </Fact>
          )}
          <Fact label="Size">{formatBytes(m.totalBytes)}</Fact>
          <Fact label="Season" testId="fact-season">
            {season ?? '—'}
          </Fact>
          <Fact label="Version">
            <span className="font-mono text-sm text-muted">{m.version || '—'}</span>
          </Fact>
        </div>

        {notice && <FormatNoticeBox notice={notice} />}

        <Panel
          title="Rounds"
          actions={
            <span className="font-display text-xs uppercase tracking-[0.18em] text-slate">
              Select a round to watch
            </span>
          }
        >
          <div ref={roundsRef}>
            <RoundStrip rounds={rounds} teamNames={m.teamNames} onOpen={onOpenRound} onExit={onExitRounds} />
          </div>
        </Panel>

        <Panel title="Match scoreboard" actions={statsNote(m)}>
          {!m.stats && m.statsRounds && m.statsRounds.parsed + m.statsRounds.failed < m.statsRounds.total ? (
            <div
              className="py-4 font-display text-sm uppercase tracking-widest text-muted"
              data-testid="stats-loading"
            >
              Reading the rounds for player stats…
            </div>
          ) : (
            <MatchScoreboard match={m} />
          )}
        </Panel>
      </div>
    </div>
  );
}
