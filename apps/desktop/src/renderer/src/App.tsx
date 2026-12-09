/**
 * App root (coordinator-owned): launch options → initial screen; screen switch; theme hooks. The 3D engine
 * lives for the app session, outside React (unit 99, features/engine/appEngine.ts): the player's viewport
 * borrows it, the library leaves it stopped (or released, by the keep policy).
 */
import { useEffect, useRef } from 'react';
import { on } from './bridge';
import { useAssetManifest, useLaunchOptions, useTeamColors } from './data';
import { installEngineHost } from './features/engine/appEngine';
import { FirstRunScreen } from './features/firstRun';
import { LibraryScreen } from './features/library';
import { PlayerScreen } from './features/player';
import { SettingsScreen } from './features/settings';
import { SoundLabScreen } from './features/soundlab';
import { navigate, useScreen } from './screens';
import { AppShell } from './shell/AppShell';
import { markReady } from './test/r6test';
import { applyTeamColors, loadGameFonts } from './theme';

export function App() {
  const { data: launch } = useLaunchOptions();
  const { screen, params } = useScreen();
  const colors = useTeamColors();
  const { data: manifest } = useAssetManifest();
  const started = useRef(false);
  const opened = useRef(false);

  useEffect(() => installEngineHost(), []);

  // A replay opened from the OS while running (main also makes it the launch round for a renderer
  // that has not loaded its launch options yet). Subscribed in the same effect pass that requests them;
  // once one arrived it is the newest request, so the launch round below must not replace it.
  useEffect(
    () =>
      on('app:openReplay', (ref) => {
        opened.current = true;
        navigate('player', { round: ref });
      }),
    [],
  );

  useEffect(() => {
    if (!launch || started.current) return;
    started.current = true;
    if (!opened.current) {
      if (launch.round) navigate('player', { round: launch.round });
      else if (launch.screen) navigate(launch.screen);
    }
    markReady('app');
  }, [launch]);

  useEffect(() => applyTeamColors(colors), [colors]);
  useEffect(() => {
    void loadGameFonts(manifest);
  }, [manifest]);

  if (!launch) return <div className="h-full bg-bg" />;
  if (screen === 'player' && params.round) {
    return (
      <AppShell bare>
        <PlayerScreen round={params.round} />
      </AppShell>
    );
  }
  return (
    <AppShell>
      {screen === 'settings' ? (
        <SettingsScreen />
      ) : screen === 'firstRun' ? (
        <FirstRunScreen />
      ) : screen === 'soundlab' ? (
        <SoundLabScreen />
      ) : (
        <LibraryScreen matchId={params.matchId} />
      )}
    </AppShell>
  );
}
