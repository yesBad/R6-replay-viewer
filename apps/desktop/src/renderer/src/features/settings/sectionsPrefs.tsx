/** Settings sections: team colours, camera, audio, graphics, HUD & interface, playback. */
import { TEAM_COLOR_PRESETS } from '@r6/game-data';
import {
  CAMERA_MODES,
  type CameraMode,
  DEFAULT_FREE_CAM_SLOW_KEY,
  type DeepPartial,
  freeCamSlowKeyAllowed,
  type Settings,
} from '@r6/shared';
import { clsx } from 'clsx';
import { useEffect, useRef, useState } from 'react';
import { codeLabel } from '../../input/keymap';
import { sameColor, TEAM_SWATCHES } from '../../theme';
import { Button, ColorSwatch, Icon, playUiSound, Segmented, Select, TeamChip, Toggle } from '../../ui';
import { autoQualityNote } from './autoQuality';
import { QUALITY_LABEL } from './hardwareTier';
import {
  BUS_LABELS,
  BUS_ORDER,
  CAMERA_MODE_LABELS,
  HUD_LABELS,
  HUD_ORDER,
  pct,
  QUALITY_OPTIONS,
  SPEED_OPTIONS,
  TEXTURE_TIERS,
} from './model';
import { SettingGroup, SettingRow, SliderSetting } from './rows';

export interface SectionProps {
  settings: Settings;
  update(patch: DeepPartial<Settings>): Promise<Settings>;
  /** FOV read from GameSettings.ini by install detection, when available. */
  gameFov?: number;
}

// ─────────────── Team colours ───────────────

function CustomColor({ value, onPick, testId }: { value: string; onPick(c: string): void; testId?: string }) {
  const [draft, setDraft] = useState<string | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Latest onPick (it closes over the other team's colour) and the colour still waiting to be committed.
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const pending = useRef<string | undefined>(undefined);
  // Leaving the section mid-drag still commits the last colour.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (pending.current) pickRef.current(pending.current);
    },
    [],
  );
  const shown = draft ?? value;
  const isCustom = !TEAM_SWATCHES.some((s) => sameColor(s.color, value));
  return (
    <label
      className={clsx(
        'relative flex h-8 cursor-pointer items-center gap-2 border px-2 font-body text-xs font-semibold uppercase tracking-wider text-muted hover:text-white',
        isCustom ? 'border-white' : 'border-border',
      )}
      title="Custom colour"
    >
      <span className="h-4 w-4" style={{ background: shown }} />
      Custom
      <input
        type="color"
        data-testid={testId}
        value={/^#[0-9a-f]{6}$/i.test(shown) ? shown.toLowerCase() : '#ffffff'}
        onChange={(e) => {
          const c = e.target.value.toUpperCase();
          setDraft(c);
          pending.current = c;
          clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            pending.current = undefined;
            pickRef.current(c);
            setDraft(undefined);
          }, 120);
        }}
        className="absolute inset-0 cursor-pointer opacity-0"
      />
    </label>
  );
}

function TeamPreview({ colors }: { colors: [string, string] }) {
  return (
    <div className="flex flex-col gap-3" data-testid="team-preview">
      <div className="flex items-stretch">
        <div className="flex h-11 w-14 items-center justify-center bg-team-a font-num text-3xl font-bold text-team-a-ink">
          3
        </div>
        <div className="flex h-11 w-24 items-center justify-center bg-overlay font-num text-2xl">1:42</div>
        <div className="flex h-11 w-14 items-center justify-center bg-team-b font-num text-3xl font-bold text-team-b-ink">
          2
        </div>
      </div>
      <div className="flex w-fit items-center gap-2 bg-overlay px-3 py-1 font-display text-lg uppercase">
        <span className="text-team-a">Operator_A</span>
        <Icon name="headshot" size={16} />
        <span className="text-team-b">Operator_B</span>
      </div>
      <div className="flex gap-2">
        <TeamChip team={0}>Team A</TeamChip>
        <TeamChip team={1}>Team B</TeamChip>
        <span className="font-mono text-xs uppercase text-slate">
          {colors[0]} · {colors[1]}
        </span>
      </div>
    </div>
  );
}

export function TeamsSection({ settings, update }: SectionProps) {
  const colors = settings.ui.teamColors;
  const setTeam = (i: 0 | 1, c: string) => {
    const next: [string, string] = [...colors];
    next[i] = c;
    void update({ ui: { teamColors: next } });
  };
  return (
    <>
      <SettingGroup title="Presets">
        <SettingRow
          label="Colour preset"
          description="Quick pairs of team colours. The game's Match Replay uses blue for the first team and orange for the second by default."
          testId="row-team-presets"
        >
          <div className="flex flex-wrap justify-end gap-2">
            {TEAM_COLOR_PRESETS.map((p) => {
              const active = sameColor(p.colors[0], colors[0]) && sameColor(p.colors[1], colors[1]);
              return (
                <button
                  key={p.id}
                  type="button"
                  data-testid={`team-preset-${p.id}`}
                  aria-pressed={active}
                  onClick={() => {
                    playUiSound('click');
                    void update({ ui: { teamColors: [p.colors[0], p.colors[1]] } });
                  }}
                  className={clsx(
                    'relative flex h-10 items-center gap-3 border pl-1 pr-4 font-body text-xs font-semibold uppercase tracking-wider transition-colors duration-150 ease-ui',
                    "after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-accent after:content-['']",
                    active
                      ? 'border-accent bg-white/10 text-white after:opacity-100'
                      : 'border-border text-muted after:opacity-0 hover:border-line hover:text-white',
                  )}
                >
                  <span className="flex h-7">
                    <span className="w-5" style={{ background: p.colors[0] }} />
                    <span className="w-5" style={{ background: p.colors[1] }} />
                  </span>
                  {p.name}
                </button>
              );
            })}
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Per team">
        {([0, 1] as const).map((i) => (
          <SettingRow
            key={i}
            label={i === 0 ? 'Team A colour' : 'Team B colour'}
            description={
              i === 0
                ? 'Colour of the first team (header team 0): HUD scores, kill feed names, outlines.'
                : 'Colour of the second team (header team 1).'
            }
            testId={`row-team-${i}`}
          >
            <div className="flex flex-wrap items-center justify-end gap-2">
              {TEAM_SWATCHES.map((s) => (
                <ColorSwatch
                  key={s.id}
                  color={s.color}
                  label={s.name}
                  size={28}
                  selected={sameColor(s.color, colors[i])}
                  onClick={() => setTeam(i, s.color)}
                  testId={`team-${i}-swatch-${s.id}`}
                />
              ))}
              <CustomColor value={colors[i]} onPick={(c) => setTeam(i, c)} testId={`team-${i}-custom`} />
            </div>
          </SettingRow>
        ))}
        <SettingRow label="Swap colours" description="Exchange the two team colours.">
          <Button
            size="sm"
            data-testid="team-swap"
            onClick={() => void update({ ui: { teamColors: [colors[1], colors[0]] } })}
          >
            Swap
          </Button>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Preview">
        <div className="px-4 py-3">
          <TeamPreview colors={colors} />
        </div>
      </SettingGroup>
    </>
  );
}

// ─────────────── Camera ───────────────

export function CameraSection({ settings, update, gameFov }: SectionProps) {
  const c = settings.camera;
  return (
    <>
      <SettingGroup title="View">
        <SettingRow
          label="Field of view"
          description="Vertical field of view of the first-person and follow cameras, in degrees (as in the game's display options)."
          testId="row-camera-fov"
        >
          <SliderSetting
            value={c.fovDeg}
            min={50}
            max={110}
            step={1}
            format={(v) => `${v}°`}
            commit={(v) => update({ camera: { fovDeg: v } })}
            testId="setting-camera-fov"
            aria-label="Field of view"
          />
          {gameFov !== undefined && Math.round(gameFov) !== c.fovDeg && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void update({ camera: { fovDeg: Math.round(gameFov) } })}
            >
              Use game ({Math.round(gameFov)}°)
            </Button>
          )}
        </SettingRow>
        <SettingRow
          label="Eye smoothing"
          description="Smooths the recorded view direction in first person (0 = raw)."
        >
          <SliderSetting
            value={c.eyeSmoothingMs}
            min={0}
            max={300}
            step={10}
            format={(v) => `${v} ms`}
            commit={(v) => update({ camera: { eyeSmoothingMs: v } })}
            aria-label="Eye smoothing"
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Free camera">
        <SettingRow label="Mouse sensitivity" description="Mouse look speed for the free camera.">
          <SliderSetting
            value={c.mouseSensitivity}
            min={0.1}
            max={5}
            step={0.05}
            format={(v) => `${v.toFixed(2)}×`}
            commit={(v) => update({ camera: { mouseSensitivity: v } })}
            testId="setting-camera-sensitivity"
            aria-label="Mouse sensitivity"
          />
        </SettingRow>
        <SettingRow label="Invert Y axis" description="Moving the mouse up looks down.">
          <Toggle
            checked={c.invertY}
            onChange={(v) => void update({ camera: { invertY: v } })}
            testId="setting-camera-invert"
            aria-label="Invert Y axis"
          />
        </SettingRow>
        <SettingRow
          label="Free cam speed"
          description="Base fly speed (Shift ×4, move slow ×0.25, mouse wheel adjusts)."
        >
          <SliderSetting
            value={c.freeCamSpeed}
            min={1}
            max={30}
            step={0.5}
            format={(v) => `${v} m/s`}
            commit={(v) => update({ camera: { freeCamSpeed: v } })}
            aria-label="Free cam speed"
          />
        </SettingRow>
        <SettingRow
          label="Move slow"
          description="Hold to fly at a quarter speed in free cam. Click, then press a key (Esc cancels)."
        >
          <KeyCapture
            value={c.freeCamSlowKey ?? DEFAULT_FREE_CAM_SLOW_KEY}
            commit={(code) => update({ camera: { freeCamSlowKey: code } })}
            testId="setting-camera-slow-key"
            aria-label="Move slow key"
          />
        </SettingRow>
      </SettingGroup>
    </>
  );
}

/**
 * One-key binding: click, then press a key. Esc cancels; keys the free cam or a hotkey already uses
 * and Ctrl / Alt / Meta (flight keys, OS chords) are refused (`freeCamSlowKeyAllowed`). Listens in the capture phase so the key
 * never reaches the global hotkeys.
 */
function KeyCapture({
  value,
  commit,
  testId,
  'aria-label': ariaLabel,
}: {
  value: string;
  commit(code: string): void;
  testId?: string;
  'aria-label'?: string;
}) {
  const [listening, setListening] = useState(false);
  const [refused, setRefused] = useState<string | undefined>();
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === 'Escape') {
        setListening(false);
        return;
      }
      if (!freeCamSlowKeyAllowed(e.code)) {
        setRefused(e.code);
        return;
      }
      setRefused(undefined);
      setListening(false);
      commitRef.current(e.code);
    };
    const stop = () => setListening(false);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', stop);
    };
  }, [listening]);
  return (
    <div className="flex items-center gap-3">
      {listening && refused && (
        <span className="text-xs text-muted" data-testid={testId && `${testId}-refused`}>
          {codeLabel(refused)} is taken
        </span>
      )}
      <Button
        size="sm"
        active={listening}
        onClick={() => {
          setRefused(undefined);
          setListening((v) => !v);
        }}
        data-testid={testId}
        aria-label={ariaLabel}
        aria-pressed={listening}
      >
        {listening ? 'Press a key…' : codeLabel(value)}
      </Button>
    </div>
  );
}

// ─────────────── Audio ───────────────

export function AudioSection({ settings, update }: SectionProps) {
  const a = settings.audio;
  return (
    <>
      <SettingGroup title="Volume">
        <SettingRow
          label="Master volume"
          description="Overall volume of all game sounds."
          testId="row-audio-master"
        >
          <SliderSetting
            value={a.master}
            min={0}
            max={1}
            step={0.01}
            format={pct}
            commit={(v) => update({ audio: { master: v } })}
            testId="setting-audio-master"
            aria-label="Master volume"
          />
        </SettingRow>
        {BUS_ORDER.map((b) => (
          <SettingRow key={b} label={BUS_LABELS[b].label} description={BUS_LABELS[b].description}>
            <SliderSetting
              value={a.buses[b] ?? 1}
              min={0}
              max={1}
              step={0.01}
              format={pct}
              commit={(v) => update({ audio: { buses: { [b]: v } } })}
              testId={`setting-audio-bus-${b}`}
              aria-label={`${BUS_LABELS[b].label} volume`}
            />
          </SettingRow>
        ))}
        <SettingRow label="Test" description="Plays the game's menu sound at the current interface volume.">
          <Button size="sm" onClick={() => playUiSound('back')} sound="click">
            Play test sound
          </Button>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Spatial">
        <SettingRow
          label="HRTF 3D audio"
          description="Binaural (headphone) panning of positional sounds. Off uses equal-power stereo panning."
        >
          <Toggle
            checked={a.hrtf}
            onChange={(v) => void update({ audio: { hrtf: v } })}
            testId="setting-audio-hrtf"
          />
        </SettingRow>
        <SettingRow label="Occlusion" description="Muffle sounds behind walls and floors of the 3D map.">
          <Toggle
            checked={a.occlusion}
            onChange={(v) => void update({ audio: { occlusion: v } })}
            testId="setting-audio-occlusion"
          />
        </SettingRow>
        <SettingRow
          label="Listener"
          description="Spectator hears from the camera; Player hears like the followed operator (their own weapon close and dry)."
        >
          <Select<Settings['audio']['perspective']>
            value={a.perspective}
            options={[
              { value: 'spectator', label: 'Spectator' },
              { value: 'player', label: 'Player' },
            ]}
            onChange={(v) => void update({ audio: { perspective: v } })}
            testId="setting-audio-perspective"
            aria-label="Listener"
          />
        </SettingRow>
        <SettingRow label="Mute while scrubbing" description="Silence the mix while dragging the timeline.">
          <Toggle
            checked={a.muteWhenScrubbing}
            onChange={(v) => void update({ audio: { muteWhenScrubbing: v } })}
          />
        </SettingRow>
      </SettingGroup>
    </>
  );
}

// ─────────────── Graphics ───────────────

const KEEP_LOADED_OPTIONS: { value: 'auto' | 'on' | 'off'; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

export function GraphicsSection({ settings, update }: SectionProps) {
  const r = settings.render;
  // unit 107: what the hardware detection chose (or recommends, after an own choice)
  const note = autoQualityNote(settings);
  const why = note?.reasons.length ? ` (${note.reasons.join(', ')})` : '';
  return (
    <>
      <SettingGroup title="Quality">
        <SettingRow
          label="Render quality"
          description="Overall 3D quality preset (resolution scale, effects). Low suits integrated graphics and older laptops: no MSAA, ambient occlusion or bloom, a smaller shadow map, simpler characters at a distance."
          extra={
            note
              ? `${note.kind === 'chosen' ? 'Chosen for this PC' : 'Recommended for this PC'}: ${QUALITY_LABEL[note.quality]}${why}.`
              : undefined
          }
        >
          {note && (
            <span
              className="truncate font-mono text-[11px] uppercase tracking-[0.08em] text-slate"
              data-testid="setting-auto-quality"
              data-kind={note.kind}
              title={note.reasons.join(', ') || undefined}
            >
              {note.kind === 'chosen'
                ? `Chosen for this PC: ${QUALITY_LABEL[note.quality]} · change any time`
                : `Recommended for this PC: ${QUALITY_LABEL[note.quality]}`}
            </span>
          )}
          <Segmented
            value={r.quality}
            options={QUALITY_OPTIONS}
            // an own pick: the hardware detection never changes the graphics settings again (unit 107); the
            // already selected option is no pick (Segmented reports clicks on it too)
            onChange={(v) => {
              if (v !== r.quality) void update({ render: { quality: v, qualityChosen: true } });
            }}
            testId="setting-render-quality"
            aria-label="Render quality"
          />
        </SettingRow>
        <SettingRow
          label="Texture quality"
          description="Largest texture tier extracted for map scenes. Higher tiers take longer to extract and use more GPU memory."
        >
          <Select
            value={settings.assets.textureTier}
            options={TEXTURE_TIERS}
            onChange={(v) => void update({ assets: { textureTier: v } })}
            testId="setting-texture-tier"
            aria-label="Texture quality"
          />
        </SettingRow>
        <SettingRow
          label="Reduced texture memory"
          description="Uploads map textures without their largest size: about a quarter of the video memory and faster map loads, slightly softer surfaces up close. For integrated graphics and cards with 2 GB or less. Reloads the map."
        >
          <Toggle
            checked={r.reducedTextures === true}
            onChange={(v) => void update({ render: { reducedTextures: v } })}
            testId="setting-render-reduced-textures"
          />
        </SettingRow>
        <SettingRow label="Shadows" description="Real-time sun shadows.">
          <Toggle
            checked={r.shadows}
            onChange={(v) => void update({ render: { shadows: v } })}
            testId="setting-render-shadows"
          />
        </SettingRow>
        <SettingRow
          label="Target 60 fps"
          description="While playback runs below 60 fps, lowers the 3D resolution (to 67 % at most), then MSAA, ambient occlusion and bounce light when the graphics card is the limit, or the minimap refresh, the depth pre-pass and the draw distance when the processor is. Each step goes back as soon as there is room again. The HUD stays sharp. Off: always the preset's quality."
        >
          <Toggle
            checked={r.dynamicResolution}
            onChange={(v) => void update({ render: { dynamicResolution: v } })}
            testId="setting-render-dynres"
          />
        </SettingRow>
        <SettingRow
          label="Performance overlay"
          description="Shows fps, frame time, CPU and GPU time, draw calls and what Target 60 fps changed, in the player's corner. Hotkey: F3."
        >
          <Toggle
            checked={!!r.perfOverlay}
            onChange={(v) => void update({ render: { perfOverlay: v } })}
            testId="setting-render-perf-overlay"
          />
        </SettingRow>
        <SettingRow
          label="Keep 3D view loaded"
          description="Keeps the last map, its operators and compiled shaders loaded while the library is shown, so the next round of the same map opens in seconds. Auto: not on PCs with 8 GB of RAM or less, or when memory runs low."
        >
          <Segmented
            value={r.keepLoaded ?? 'auto'}
            options={KEEP_LOADED_OPTIONS}
            onChange={(v) => void update({ render: { keepLoaded: v } })}
            testId="setting-render-keep-loaded"
            aria-label="Keep 3D view loaded"
          />
        </SettingRow>
        <SettingRow label="Draw distance" description="Maximum distance at which map geometry is drawn.">
          <SliderSetting
            value={r.maxDrawDistance}
            min={100}
            max={1500}
            step={50}
            format={(v) => `${v} m`}
            commit={(v) => update({ render: { maxDrawDistance: v } })}
            aria-label="Draw distance"
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Scene">
        <SettingRow label="Breakables" description="Show destructible walls, barricades and hatches.">
          <Toggle
            checked={r.showBreakables}
            onChange={(v) => void update({ render: { showBreakables: v } })}
            testId="setting-render-breakables"
          />
        </SettingRow>
        <SettingRow
          label="Operator outlines"
          description="Team-coloured outlines around operators, as in the game's replay."
        >
          <Toggle checked={r.outlines} onChange={(v) => void update({ render: { outlines: v } })} />
        </SettingRow>
        <SettingRow label="Movement trails" description="Recent path of each operator on the floor.">
          <Toggle checked={r.trails} onChange={(v) => void update({ render: { trails: v } })} />
        </SettingRow>
      </SettingGroup>
    </>
  );
}

// ─────────────── HUD & interface ───────────────

export function HudSection({ settings, update }: SectionProps) {
  const el = settings.hud.elements;
  const allOn = HUD_ORDER.every((k) => el[k]);
  return (
    <>
      <SettingGroup
        title="Replay HUD"
        aside={
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void update({ hud: { elements: Object.fromEntries(HUD_ORDER.map((k) => [k, !allOn])) } })
            }
          >
            {allOn ? 'Hide all' : 'Show all'}
          </Button>
        }
      >
        {HUD_ORDER.map((k) => (
          <SettingRow key={k} label={HUD_LABELS[k].label} description={HUD_LABELS[k].description}>
            <Toggle
              checked={el[k]}
              onChange={(v) => void update({ hud: { elements: { [k]: v } } })}
              testId={`setting-hud-${k}`}
              aria-label={HUD_LABELS[k].label}
            />
          </SettingRow>
        ))}
      </SettingGroup>
      <SettingGroup title="Interface">
        <SettingRow
          label="Hide player names"
          description="Streamer mode: show “Blue 1” … “Orange 5” instead of the players' names in the HUD, kill feed, scoreboard, name tags, timeline and library."
        >
          <Toggle
            checked={settings.ui.hidePlayerNames === true}
            onChange={(v) => void update({ ui: { hidePlayerNames: v } })}
            testId="setting-ui-hide-names"
          />
        </SettingRow>
        <SettingRow
          label="Game videos"
          description="Play the game's launch intro and use its animated hub video as the menu background (read from your installation)."
        >
          <Toggle
            checked={settings.ui.showIntroVideo}
            onChange={(v) => void update({ ui: { showIntroVideo: v } })}
            testId="setting-ui-video"
          />
        </SettingRow>
        <SettingRow
          label="Reduced motion"
          description="Disable screen transitions, animated backgrounds and hover motion."
        >
          <Toggle
            checked={settings.ui.reducedMotion}
            onChange={(v) => void update({ ui: { reducedMotion: v } })}
            testId="setting-ui-reduced-motion"
          />
        </SettingRow>
        <SettingRow label="Interface scale" description="Scales menus and the HUD.">
          <SliderSetting
            value={settings.ui.scale}
            min={0.8}
            max={1.5}
            step={0.05}
            format={(v) => `${Math.round(v * 100)}%`}
            commit={(v) => update({ ui: { scale: v } })}
            aria-label="Interface scale"
            debounceMs={400}
          />
        </SettingRow>
      </SettingGroup>
    </>
  );
}

// ─────────────── Playback ───────────────

export function PlaybackSection({ settings, update }: SectionProps) {
  const p = settings.playback;
  return (
    <SettingGroup title="When a round opens">
      <SettingRow
        label="Default speed"
        description="Playback speed a round starts at (K cycles it in the player)."
      >
        <Segmented
          value={p.defaultSpeed}
          options={SPEED_OPTIONS.map((s) => ({ value: s, label: `${s}×` }))}
          onChange={(v) => void update({ playback: { defaultSpeed: v } })}
          testId="setting-playback-speed"
        />
      </SettingRow>
      <SettingRow
        label="Default camera"
        description="Camera mode a round opens in (C toggles first person / overhead)."
      >
        <Select<CameraMode>
          value={p.defaultView}
          options={CAMERA_MODES.map((m) => ({ value: m, label: CAMERA_MODE_LABELS[m] }))}
          onChange={(v) => void update({ playback: { defaultView: v } })}
          testId="setting-playback-view"
          aria-label="Default camera"
        />
      </SettingRow>
      <SettingRow label="Autoplay" description="Start playing as soon as the round has loaded.">
        <Toggle checked={p.autoplay} onChange={(v) => void update({ playback: { autoplay: v } })} />
      </SettingRow>
      <SettingRow
        label="Follow recording player"
        description="Start by following the player who recorded the replay (otherwise the first player)."
      >
        <Toggle
          checked={p.followRecordingPlayer}
          onChange={(v) => void update({ playback: { followRecordingPlayer: v } })}
        />
      </SettingRow>
    </SettingGroup>
  );
}
