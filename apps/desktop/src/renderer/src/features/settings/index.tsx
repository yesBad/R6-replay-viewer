/** Settings screen (FROZEN export; unit 20 owns). SCAFFOLD: core paths + FOV + master volume. */
import { useSettings } from '../../data';
import { Panel } from '../../ui';

export function SettingsScreen() {
  const { settings, update } = useSettings();
  return (
    <div className="flex max-w-3xl flex-col gap-4 p-6" data-testid="settings" data-ready="true">
      <Panel title="Camera">
        <label className="flex items-center gap-4">
          <span className="w-40 font-display uppercase text-muted">Field of view</span>
          <input
            type="range"
            min={50}
            max={110}
            value={settings.camera.fovDeg}
            onChange={(e) => void update({ camera: { fovDeg: Number(e.target.value) } })}
          />
          <span className="font-num">{settings.camera.fovDeg}°</span>
        </label>
      </Panel>
      <Panel title="Audio">
        <label className="flex items-center gap-4">
          <span className="w-40 font-display uppercase text-muted">Master volume</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={settings.audio.master}
            onChange={(e) => void update({ audio: { master: Number(e.target.value) } })}
          />
          <span className="font-num">{Math.round(settings.audio.master * 100)}</span>
        </label>
      </Panel>
      <Panel title="Game install">
        <div className="text-muted">{settings.core.gameDir ?? 'Auto-detected'}</div>
      </Panel>
    </div>
  );
}
