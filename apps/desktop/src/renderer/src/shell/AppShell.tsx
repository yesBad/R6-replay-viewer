/**
 * App shell (FROZEN props; unit 20 owns): top navigation bar + content. The player screen renders
 * full-bleed without the shell (`bare`).
 *
 * Non-bare: hub-video background (game install, read-only), in-game top nav, screen transitions with
 * `motion` (instant under settings.ui.reducedMotion), toasts, the optional launch intro and the first-run
 * redirect (real installs only — never under mock/e2e or when launched into a specific screen/round).
 */

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useLaunchOptions, useSettings } from '../data';
import { muteFallbacks } from '../features/diagnostics/fallbacks';
import { navigate, useScreen } from '../screens';
import { MOTION } from '../theme';
import { ToastHost } from '../ui';
import { MotionConfig, motion } from '../ui/motion';
import { HubBackground } from './HubBackground';
import { IntroVideo, introAlreadyShown } from './IntroVideo';
import { detectInstall, useInstall } from './install';
import { TopNav } from './TopNav';

export interface AppShellProps {
  children: ReactNode;
  bare?: boolean;
  /** Menu background: the game's hub video (default) or the static gradient only. */
  background?: 'video' | 'plain';
}

/** Root-level effects that apply to every screen (bare or not). */
function useGlobalUiSettings(reducedMotion: boolean, scale: number): void {
  useEffect(() => {
    document.documentElement.dataset.reducedMotion = reducedMotion ? 'true' : 'false';
  }, [reducedMotion]);
  useEffect(() => {
    const s = Number.isFinite(scale) && scale > 0 ? Math.min(2, Math.max(0.5, scale)) : 1;
    document.documentElement.style.fontSize = s === 1 ? '' : `${16 * s}px`;
  }, [scale]);
}

export function AppShell({ children, bare, background = 'video' }: AppShellProps) {
  const { screen } = useScreen();
  const { settings, loaded } = useSettings();
  const { data: launch } = useLaunchOptions();
  const install = useInstall();
  const reduced = settings.ui.reducedMotion;
  useGlobalUiSettings(reduced, settings.ui.scale);

  // '' / null = "auto-detect" (optional paths are cleared with null; older builds stored '').
  const gameDir = settings.core.gameDir || install.info?.gameDir;
  const realRun = !!launch && !launch.e2e && !launch.mock;
  // unit 124: the mock build's stand-ins (synthetic operators without weapons, no game sound) are not fallbacks
  useEffect(() => muteFallbacks(!!launch?.mock), [launch?.mock]);

  // Re-detect when the game folder setting changes (after the first detection).
  const lastDir = useRef(settings.core.gameDir);
  useEffect(() => {
    if (lastDir.current === settings.core.gameDir) return;
    lastDir.current = settings.core.gameDir;
    void detectInstall();
  }, [settings.core.gameDir]);

  // First run: send real users to setup once, unless they launched into something specific.
  const redirected = useRef(false);
  useEffect(() => {
    if (redirected.current || !loaded || !launch || !realRun) return;
    redirected.current = true;
    if (!settings.ui.firstRunCompleted && !launch.screen && !launch.round && screen === 'library')
      navigate('firstRun');
  }, [loaded, launch, realRun, settings.ui.firstRunCompleted, screen]);

  const [intro, setIntro] = useState<'pending' | 'playing' | 'done'>('pending');
  useEffect(() => {
    if (intro !== 'pending' || !loaded || !launch || install.detecting) return;
    const play =
      realRun &&
      !bare &&
      !launch.round &&
      settings.ui.showIntroVideo &&
      !reduced &&
      !!gameDir &&
      !introAlreadyShown();
    setIntro(play ? 'playing' : 'done');
  }, [intro, loaded, launch, install.detecting, realRun, bare, settings.ui.showIntroVideo, reduced, gameDir]);

  const content = bare ? (
    <div className="relative h-full w-full">{children}</div>
  ) : (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-bg" data-testid="app-shell">
      <HubBackground
        gameDir={gameDir}
        listed={install.info?.gameDir === gameDir ? install.info?.hubVideos : undefined}
        enabled={background === 'video' && settings.ui.showIntroVideo !== false && !reduced}
      />
      <TopNav screen={screen} mock={!!launch?.mock} minimal={screen === 'firstRun'} />
      <main className="relative min-h-0 flex-1 overflow-auto">
        <motion.div
          key={screen}
          className="h-full"
          data-screen={screen}
          initial={{ opacity: 0, y: reduced ? 0 : 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduced ? 0 : MOTION.screen, ease: MOTION.ease }}
        >
          {children}
        </motion.div>
      </main>
    </div>
  );

  return (
    <MotionConfig reducedMotion={reduced ? 'always' : 'user'}>
      {content}
      <ToastHost />
      {intro === 'playing' && (
        <IntroVideo
          volume={settings.audio.master * (settings.audio.buses.music ?? 0.5)}
          onDone={() => setIntro('done')}
        />
      )}
    </MotionConfig>
  );
}
