/**
 * Settings screen in the in-game Options layout: big uppercase title, horizontal section tabs with the
 * accent bar, hover-highlighted rows on the left, an info panel on the right describing the hovered
 * option, and a footer of key prompts. Every change applies immediately through `settings:update`.
 */
import { useEffect, useState } from 'react';
import { useSettings } from '../../data';
import { goBack } from '../../screens';
import { useInstall } from '../../shell/install';
import { markReady } from '../../test/r6test';
import { Button, Heading, Kbd, Modal, playUiSound, Tabs, toast } from '../../ui';
import { BuildsSection } from '../builds/BuildsSection';
import { DiagnosticsSection } from '../diagnostics/DiagnosticsSection';
import { redetectQuality } from './autoQuality';
import { SECTION_INTRO, sectionDefaults } from './model';
import { HintPanel, useHint } from './rows';
import {
  AudioSection,
  CameraSection,
  GraphicsSection,
  HudSection,
  PlaybackSection,
  TeamsSection,
} from './sectionsPrefs';
import { AssetsSection, GameSection, StorageSection } from './sectionsSystem';
import { SETTINGS_SECTIONS, setSettingsSection, useSettingsSection } from './store';

function isTyping(el: EventTarget | null): boolean {
  const t = el as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
}

export function SettingsScreen() {
  const { settings, loaded, update } = useSettings();
  const section = useSettingsSection((s) => s.section);
  // Shared with the shell and first-run, so a re-detect refreshes the hub video too.
  const { info: install, detecting, redetect } = useInstall();
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    markReady('settings', loaded);
    return () => markReady('settings', false);
  }, [loaded]);

  // Clear the hovered-row hint when switching sections.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on section change by design
  useEffect(() => {
    useHint.setState({ hint: undefined });
  }, [section]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTyping(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === 'Escape') {
        playUiSound('back');
        goBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const label = SETTINGS_SECTIONS.find((s) => s.id === section)?.label ?? 'Settings';
  const props = { settings, update, gameFov: install?.defaultFov };

  const resetSection = async () => {
    setConfirmReset(false);
    const next = await update(sectionDefaults(section));
    // unit 107: the graphics defaults are the ones chosen for this PC
    if (section === 'graphics') await redetectQuality(next);
    toast(`${label} restored to defaults.`, { title: 'Defaults restored', tone: 'ok' });
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="settings"
      data-ready={loaded ? 'true' : undefined}
      data-section={section}
    >
      <header className="shrink-0 px-10 pt-8">
        <div className="flex items-end justify-between gap-6">
          <div>
            <div className="mb-2 font-mono text-xs uppercase tracking-[0.2em] text-slate">Replay viewer</div>
            <Heading level={1}>Settings</Heading>
          </div>
          {section !== 'diagnostics' && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setConfirmReset(true)}
              data-testid="settings-reset"
            >
              Reset section
            </Button>
          )}
        </div>
        <Tabs
          items={SETTINGS_SECTIONS}
          value={section}
          onChange={setSettingsSection}
          testIdPrefix="settings-tab"
          aria-label="Settings sections"
          className="mt-6 h-12 overflow-x-auto border-b border-border"
        />
      </header>
      <div className="flex min-h-0 flex-1 gap-8 px-10 pt-6">
        <div
          className="min-w-0 flex-1 overflow-y-auto pb-10 pr-2"
          data-testid={`settings-section-${section}`}
        >
          {section === 'game' && (
            <GameSection {...props} install={install} detecting={detecting} redetect={redetect} />
          )}
          {section === 'builds' && <BuildsSection {...props} />}
          {section === 'assets' && <AssetsSection {...props} />}
          {section === 'teams' && <TeamsSection {...props} />}
          {section === 'camera' && <CameraSection {...props} />}
          {section === 'audio' && <AudioSection {...props} />}
          {section === 'graphics' && <GraphicsSection {...props} />}
          {section === 'hud' && <HudSection {...props} />}
          {section === 'playback' && <PlaybackSection {...props} />}
          {section === 'storage' && <StorageSection {...props} />}
          {section === 'diagnostics' && <DiagnosticsSection settings={settings} />}
        </div>
        <div className="hidden w-[380px] shrink-0 xl:block">
          <HintPanel title={label} intro={SECTION_INTRO[section]} />
        </div>
      </div>
      <footer className="flex h-12 shrink-0 items-center gap-6 border-t border-border bg-bg/80 px-10 font-display text-sm font-semibold uppercase tracking-[0.08em] text-muted">
        <span className="flex items-center gap-2">
          <Kbd>Esc</Kbd> Back
        </span>
        <span className="flex items-center gap-2">
          <Kbd>←</Kbd>
          <Kbd>→</Kbd> Change value / section
        </span>
        <span className="ml-auto font-mono text-[11px] normal-case tracking-normal text-slate">
          Changes apply immediately
        </span>
      </footer>
      <Modal
        open={confirmReset}
        title={`Reset ${label}?`}
        onClose={() => setConfirmReset(false)}
        testId="reset-confirm"
        actions={
          <>
            <Button variant="ghost" sound="back" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void resetSection()} data-testid="reset-confirm-ok">
              Reset
            </Button>
          </>
        }
      >
        All options in this section go back to their default values.
      </Modal>
    </div>
  );
}
