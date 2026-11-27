/**
 * Library screen (FROZEN export; unit 21 owns): match list + match detail with rounds.
 * SCAFFOLD: plain list, click → detail, round → player.
 */
import type { MatchSummary } from '@r6/shared';
import { clsx } from 'clsx';
import { useEffect, useState } from 'react';
import { useLibrary, useMatch } from '../../data';
import { navigate } from '../../screens';
import { markReady } from '../../test/r6test';
import { Button, Panel, Spinner } from '../../ui';
import { MatchScoreboard } from '../scoreboard';

export interface LibraryScreenProps {
  matchId?: string;
}

function MatchRow({ m, selected, onClick }: { m: MatchSummary; selected: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="match-row"
      className={clsx(
        'flex w-full items-center gap-4 border-b border-border px-4 py-3 text-left hover:bg-raised',
        selected && 'bg-raised',
      )}
    >
      <span
        className={clsx(
          'w-1 self-stretch',
          m.result === 'win' ? 'bg-team-a' : m.result === 'loss' ? 'bg-accent' : 'bg-slate',
        )}
      />
      <span className="w-40 font-display text-xl uppercase">{m.mapName}</span>
      <span className="w-28 text-sm text-muted">{m.gameMode ?? m.playlist ?? ''}</span>
      <span className="font-num text-xl">
        {m.finalScore[0]} – {m.finalScore[1]}
      </span>
      <span className="ml-auto text-sm text-muted">{new Date(m.startTime).toLocaleString()}</span>
    </button>
  );
}

export function LibraryScreen({ matchId }: LibraryScreenProps) {
  const lib = useLibrary();
  const [sel, setSel] = useState<string | undefined>(matchId);
  const detail = useMatch(sel);
  useEffect(() => {
    if (lib.data) markReady('library');
  }, [lib.data]);
  return (
    <div className="flex h-full" data-testid="library" data-ready={lib.data ? 'true' : undefined}>
      <div className="w-[640px] shrink-0 overflow-auto border-r border-border">
        {lib.loading && (
          <div className="flex items-center gap-2 p-4">
            <Spinner /> Scanning replays…
          </div>
        )}
        {lib.error && <div className="p-4 text-accent">{lib.error}</div>}
        {lib.data?.map((m) => (
          <MatchRow key={m.matchId} m={m} selected={m.matchId === sel} onClick={() => setSel(m.matchId)} />
        ))}
        {lib.data && !lib.data.length && <div className="p-4 text-muted">No replays found.</div>}
      </div>
      <div className="min-w-0 flex-1 overflow-auto p-6">
        {detail.data && (
          <div className="flex flex-col gap-4" data-testid="match-detail">
            <h1 className="font-display text-4xl uppercase">{detail.data.mapName}</h1>
            <Panel title="Rounds">
              <div className="flex flex-wrap gap-2">
                {detail.data.rounds.map((r) => (
                  <Button
                    key={r.roundIndex}
                    data-testid="round-button"
                    onClick={() =>
                      navigate('player', {
                        round: { matchId: detail.data?.matchId ?? '', roundIndex: r.roundIndex },
                      })
                    }
                  >
                    R{r.roundIndex + 1} · {r.scoresAfter[0]}–{r.scoresAfter[1]}
                  </Button>
                ))}
              </div>
            </Panel>
            <Panel title="Scoreboard">
              <MatchScoreboard match={detail.data} />
            </Panel>
          </div>
        )}
      </div>
    </div>
  );
}
