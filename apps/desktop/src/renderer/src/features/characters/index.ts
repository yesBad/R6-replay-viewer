/**
 * Characters (SCAFFOLD; unit 26 owns): T0 capsules per player in team colour, oriented by bodyQ,
 * scaled by stance, hidden when absent, laid flat when dead. Hides the followed player in fpv.
 */
import * as THREE from 'three';
import { markReady } from '../../test/r6test';
import { type EngineContext, setReplayPose } from '../engine/context';
import { registerSystem } from '../engine/registry';

const HEIGHT = [1.8, 1.25, 0.5] as const;

export function register(): void {
  let group: THREE.Group | null = null;
  let pawns: THREE.Mesh[] = [];
  let mats: THREE.MeshStandardMaterial[] = [];
  let colours = '';

  const build = (ctx: EngineContext) => {
    clear(ctx);
    const round = ctx.round;
    if (!round) return;
    group = new THREE.Group();
    group.name = 'characters';
    const geo = new THREE.CapsuleGeometry(0.28, 1.24, 4, 12);
    geo.rotateX(Math.PI / 2); // capsule axis Y → replay Z
    geo.translate(0, 0, 0.9);
    const nose = new THREE.ConeGeometry(0.08, 0.25, 8);
    nose.rotateX(0); // cone axis Y = replay forward
    nose.translate(0, 0.32, 1.55);
    mats = [0, 1].map(
      (t) => new THREE.MeshStandardMaterial({ color: new THREE.Color(ctx.teamColors[t]), roughness: 0.6 }),
    );
    colours = ctx.teamColors.join();
    pawns = round.players.map((p) => {
      const m = new THREE.Mesh(geo, mats[p.teamIndex]);
      m.add(new THREE.Mesh(nose, mats[p.teamIndex]));
      m.name = `pawn${p.index}`;
      m.userData.playerIndex = p.index;
      group?.add(m);
      return m;
    });
    ctx.world.add(group);
  };

  const clear = (ctx: EngineContext) => {
    if (group) {
      ctx.world.remove(group);
      group.traverse((o) => {
        if (o instanceof THREE.Mesh) o.geometry.dispose();
      });
    }
    for (const m of mats) m.dispose();
    group = null;
    pawns = [];
    mats = [];
  };

  registerSystem({
    id: 'characters',
    order: 50,
    init(ctx) {
      const off = ctx.on('round', () => build(ctx));
      build(ctx);
      markReady('characters');
      return () => {
        off();
        clear(ctx);
        markReady('characters', false);
      };
    },
    update(ctx) {
      const snap = ctx.snapshot;
      if (!snap) return;
      if (colours !== ctx.teamColors.join()) {
        for (let i = 0; i < mats.length; i++) mats[i].color.set(ctx.teamColors[i]);
        colours = ctx.teamColors.join();
      }
      for (const p of snap.players) {
        const m = pawns[p.index];
        if (!m) continue;
        const hideSelf =
          p.index === ctx.followed && (ctx.cameraMode === 'fpv' || ctx.cameraMode === 'device');
        m.visible = p.present && !hideSelf && (p.alive || (p.deadFor ?? 0) < 8);
        if (!m.visible) continue;
        setReplayPose(m, p.pos, p.bodyQ);
        const s = HEIGHT[Math.max(0, Math.min(2, Math.round(p.stance)))] / HEIGHT[0];
        m.scale.set(1, 1, p.alive ? s : 0.2);
      }
    },
  });
}
