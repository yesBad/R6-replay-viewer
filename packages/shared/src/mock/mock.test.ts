import { describe, expect, it } from 'vitest';
import { buildSoundCues } from '../cues';
import { yawPitchFromQuat } from '../math/quat';
import { computeRoundStats } from '../stats';
import { MOCK_PLUG_ID, MOCK_PLUG_SHOTS, mockMediaWav, mockPlugInfo } from './audio';
import { createMockCharacter } from './character';
import { createMockLibrary, createMockMatchDetail } from './library';
import { createMockMapScene } from './mapscene';
import { createMockRound } from './round';
import { createMockSoundMap } from './soundmap';

describe('mock round', () => {
  const r = createMockRound(1);
  it('is deterministic and structured-clone safe', () => {
    const r2 = createMockRound(1);
    expect(r2.events.length).toBe(r.events.length);
    expect(structuredClone(r).tracks[0].pos.length).toBe(r.tracks[0].pos.length);
  });
  it('has 10 players and the scripted events', () => {
    expect(r.players).toHaveLength(10);
    const kinds = new Set(r.events.map((e) => e.kind));
    for (const k of [
      'kill',
      'dbno',
      'revive',
      'operatorSwap',
      'plant',
      'defuse',
      'shot',
      'reload',
      'gadget',
      'explosion',
      'roundEnd',
    ])
      expect(kinds.has(k as never)).toBe(true);
    const kills = r.events.filter((e) => e.kind === 'kill');
    expect(kills.some((k) => k.kind === 'kill' && k.headshot)).toBe(true);
    expect(kills.some((k) => k.kind === 'kill' && k.teamkill)).toBe(true);
  });
  it('player 0 walks +X facing +X at t=50', () => {
    const tr = r.tracks[0];
    const i = tr.t.findIndex((t) => t >= 50);
    expect(tr.pos[i * 3 + 3] - tr.pos[i * 3]).toBeGreaterThan(0);
    const q = Array.from(tr.bodyQ.subarray(i * 4, i * 4 + 4)) as [number, number, number, number];
    expect(yawPitchFromQuat(q).yaw).toBeCloseTo(-Math.PI / 2, 3);
  });
  it('stats', () => {
    const s = computeRoundStats(r);
    expect(s.players[0].kills).toBe(2);
    expect(s.winnerTeam).toBe(1);
  });
});

describe('mock map scene', () => {
  const { manifest, files } = createMockMapScene();
  it('buffer views are in range and indices valid', () => {
    for (const m of manifest.meshes) {
      const g = files[manifest.buffers[m.index.view.buffer].uri];
      expect(m.index.view.byteOffset + m.index.view.byteLength).toBeLessThanOrEqual(g.length);
      const idx = new Uint16Array(
        g.buffer,
        g.byteOffset + m.index.view.byteOffset,
        m.index.view.byteLength / 2,
      );
      for (const i of idx) expect(i).toBeLessThan(m.vertexCount);
    }
    for (const p of manifest.placements) {
      const b = files[manifest.buffers[p.instances.buffer].uri];
      expect(p.instances.byteLength).toBe(p.count * 64);
      expect(p.instances.byteOffset + p.instances.byteLength).toBeLessThanOrEqual(b.length);
    }
    for (const t of manifest.textures) expect(files[t.uri].length).toBeGreaterThan(0);
    expect(manifest.textures.some((t) => t.format === 'bc1')).toBe(true);
    expect(manifest.stats.instances).toBeGreaterThan(40);
  });
});

describe('mock sound', () => {
  it('wav + plug', () => {
    const w = mockMediaWav(900001);
    expect(w && new TextDecoder().decode(w.subarray(0, 4))).toBe('RIFF');
    const p = mockPlugInfo(MOCK_PLUG_ID);
    expect(p?.slices.filter((s) => s.kind === 'shot')).toHaveLength(MOCK_PLUG_SHOTS);
  });
  it('soundmap covers categories and cues build', () => {
    const map = createMockSoundMap();
    expect(map.categories['shot.generic']?.length).toBe(1);
    const cues = buildSoundCues(createMockRound(1), map);
    expect(cues.length).toBeGreaterThan(20);
  });
});

describe('mock library / character', () => {
  it('library', () => {
    const lib = createMockLibrary();
    expect(lib.length).toBe(3);
    expect(createMockMatchDetail(lib[0].matchId)?.stats?.players.length).toBe(10);
  });
  it('character skeleton', () => {
    const c = createMockCharacter();
    const lf = c.skeleton.bones.find((b) => b.name === 'LeftFoot');
    expect(lf?.hash).toBe(0x58988870);
  });
});
