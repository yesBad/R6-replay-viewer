/**
 * Launch intro (`settings.ui.showIntroVideo`): the game's boot logo clip from the install
 * (`videos/bootflow/…`), played once per session over a black screen with sound, skippable with a click,
 * Esc, Space or Enter. Never shown in e2e / mock runs or when opening a replay directly.
 */
import { gameFileUrl } from '@r6/shared';
import { useEffect, useState } from 'react';
import { INTRO_VIDEO } from '../theme';
import { Kbd } from '../ui';
import { AnimatePresence, motion } from '../ui/motion';

const SESSION_KEY = 'r6.introShown';

export function introAlreadyShown(): boolean {
  try {
    return sessionStorage.getItem(SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

function markShown(): void {
  try {
    sessionStorage.setItem(SESSION_KEY, '1');
  } catch {
    /* ignore */
  }
}

export function IntroVideo({ volume, onDone }: { volume: number; onDone(): void }) {
  const [open, setOpen] = useState(true);
  const finish = () => setOpen(false);
  useEffect(() => {
    markShown();
  }, []);
  // Only swallow skip keys while the intro is actually showing (not during its fade-out).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
  return (
    <AnimatePresence onExitComplete={onDone}>
      {open && (
        <motion.div
          key="intro"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black"
          initial={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.6, ease: 'easeIn' }}
          onClick={finish}
          data-testid="intro-video"
        >
          {/* biome-ignore lint/a11y/useMediaCaption: wordless logo sting from the game install */}
          <video
            className="h-full w-full object-contain"
            src={gameFileUrl(INTRO_VIDEO)}
            autoPlay
            playsInline
            ref={(el) => {
              if (el) el.volume = Math.max(0, Math.min(1, volume));
            }}
            onEnded={finish}
            onError={finish}
          />
          <div className="absolute bottom-8 right-10 flex items-center gap-2 font-display text-sm uppercase tracking-widest text-muted">
            <Kbd>Esc</Kbd> Skip
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
