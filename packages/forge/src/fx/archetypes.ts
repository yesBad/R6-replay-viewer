/**
 * Gadget archetypes → visual effect (unit 42). Browser-safe, pure data.
 *
 * Every thrown / deployed gadget in a replay is an entity whose spawn resource uid (`DeviceTrack.assetUid`,
 * unit 04) is a per-operator variant (kind 0x963A496D, or 0x52F685F5 / 0x39FF90CE for operator-unique
 * projectiles). The per-operator variants of one shared gadget reference the same **parent archetype**
 * (also kind 0x963A496D) in their payload, e.g. the smoke grenades of Thermite, Twitch, Glaz, Blitz …
 * all reference 238373638727.
 *
 * How the table was built (Y11S3, 171 local rounds, 7005 projectile / gadget placements):
 *  1. survey: per asset uid, owner operators, placement lifetime, time to rest, explosion events, damage
 *     within 0.4 s of the explosion;
 *  2. forge: the 0x963A496D refs of every asset payload → groups that share a parent;
 *  3. name: by the operators that carry the group (game loadouts) and the lifetime signature (fixed 3.2 s
 *     smoke fuse, ~2.3 s stun fuse, 3–4 s cookable frag, ~1 s impact-on-contact, remote nitro …).
 * Evidence per entry is in `evidence`; `confidence: 'inferred'` marks names that rest on the lifetime
 * signature alone. Regenerate the renderer's asset table with `bun packages/forge/src/fx/cli.ts table`.
 */

/** Effect families drawn by the renderer's fx system (apps/desktop/src/renderer/src/features/fx). */
export type GadgetFx =
  | 'frag'
  | 'impact'
  | 'nitro'
  | 'claymore'
  | 'breach'
  | 'hardBreach'
  | 'breachRound'
  | 'cluster'
  | 'pellet'
  | 'smallBlast'
  | 'smoke'
  | 'microSmoke'
  | 'gas'
  | 'stun'
  | 'flashPop'
  | 'emp'
  | 'fire'
  | 'fireSpan'
  | 'volcan'
  | 'thermite'
  | 'concussion'
  | 'none';

export interface ArchetypeFx {
  fx: GadgetFx;
  /** Gadget name as shown in game (upper case), when known. */
  name?: string;
  confidence: 'grouped' | 'inferred';
  evidence: string;
}

/** Resource kind of gadget archetypes and most per-operator gadget variants. */
export const KIND_GADGET_ARCHETYPE = 0x963a496d;

/**
 * Keyed by archetype uid (decimal). A per-operator asset resolves through the first 0x963A496D ref of its
 * payload; operator-unique assets without a shared parent are keyed by their own uid.
 */
export const ARCHETYPE_FX: Record<string, ArchetypeFx> = {
  // ── shared secondary gadgets (parent archetypes) ──
  '238373638727': {
    fx: 'smoke',
    name: 'SMOKE GRENADE',
    confidence: 'grouped',
    evidence:
      '13 operators (Thermite, Twitch, Montagne, Glaz, Fuze, Blitz, Ying, Dokkaebi, Brava, Ram, Kali, Gridlock, Rauora); fixed 3.2 s fuse',
  },
  '238373638692': {
    fx: 'frag',
    name: 'FRAG GRENADE',
    confidence: 'grouped',
    evidence:
      '16 variants (Sledge, IQ, Glaz, Nøkk, Finka, Lion, Blackbeard, Maverick, Deimos, Sens, Osa, Jackal, Gridlock, Striker, Solid Snake); 3–4.7 s cookable fuse; damage near 23 % of blasts',
  },
  '238373638729': {
    fx: 'stun',
    name: 'STUN GRENADE',
    confidence: 'grouped',
    evidence:
      '10 variants (Buck, Hibana, Nomad, Thermite, Amaru, Flores, Ram, Ace, Striker, Solid Snake); ~2.3 s fuse',
  },
  '238373638700': {
    fx: 'impact',
    name: 'IMPACT GRENADE',
    confidence: 'grouped',
    evidence:
      '13 defender variants (Azami, Vigil, Solis, Goyo, Ela, Caveira …); explodes on contact (life = time to rest ≈ 1 s)',
  },
  '238373638707': {
    fx: 'nitro',
    name: 'NITRO CELL',
    confidence: 'grouped',
    evidence:
      '13 defender variants (Mute, Kaid, Valkyrie, Bandit, Pulse, Wamai, Tubarão, Mira, Warden, Mozzie, Rook, Sentry); remote detonation after rest',
  },
  '238373638673': {
    fx: 'claymore',
    name: 'CLAYMORE',
    confidence: 'grouped',
    evidence:
      '10 attacker variants (Ash, Thatcher, Twitch, Zofia, Kali, Ace, Flores, Grim, Brava, Hibana); deployed, long-lived',
  },
  '238373638664': {
    fx: 'breach',
    name: 'BREACH CHARGE',
    confidence: 'grouped',
    evidence: 'deployed by Ash, Fuze, Nomad, Dokkaebi, Rauora; detonated 2.5–3.8 s after placement',
  },
  '272000455787': {
    fx: 'hardBreach',
    name: 'HARD BREACH CHARGE',
    confidence: 'grouped',
    evidence: 'deployed by Montagne, Ying, Fuze, Capitão, Zofia, Grim, Nøkk, Striker; fixed 5.5–5.7 s timer',
  },
  '366700425874': {
    fx: 'emp',
    name: 'IMPACT EMP GRENADE',
    confidence: 'grouped',
    evidence: 'attacker variants (Osa, Iana, Grim, Striker); bursts on contact',
  },
  '261358924371': {
    fx: 'none',
    confidence: 'inferred',
    evidence:
      'defender thrown sticky gadget (Goyo, Castle, Smoke, Alibi, Wamai, Solis, Oryx); lives tens of seconds, no blast',
  },
  '238373638661': {
    fx: 'none',
    confidence: 'inferred',
    evidence: 'defender deployable shared by 13 operators; placement lasts < 1 s (pre-placement), no blast',
  },
  '366700467474': {
    fx: 'none',
    confidence: 'inferred',
    evidence: 'defender deployable (Alibi, Jäger, Fenrir, Lesion); long-lived, no blast',
  },

  // ── operator-unique (keyed by their own parent) ──
  '339570004331': {
    fx: 'gas',
    name: 'REMOTE GAS GRENADE',
    confidence: 'grouped',
    evidence: 'Smoke only; releases 1.9 s after the throw (explosion event); kill weapon 0x1F1E3979B0',
  },
  '238373638687': {
    fx: 'thermite',
    name: 'EXOTHERMIC CHARGE',
    confidence: 'grouped',
    evidence: 'Thermite only; deployed, burns ≈ 6 s',
  },
  '322306219061': {
    fx: 'volcan',
    name: 'VOLCÁN SHIELD',
    confidence: 'grouped',
    evidence: 'Goyo only; deployed shield, an early despawn is the shield being shot (incendiary)',
  },
  '238373638695': {
    fx: 'concussion',
    name: 'GRZMOT MINE',
    confidence: 'grouped',
    evidence: 'Ela only; thrown sticky mine, despawn = triggered',
  },
  '238373638732': {
    fx: 'none',
    name: 'TRAX STINGERS',
    confidence: 'grouped',
    evidence: 'Gridlock only; the launcher spawns pads (396495645780) that spread for ~7 s',
  },
  '373332376379': {
    fx: 'none',
    name: 'KIBA BARRIER',
    confidence: 'grouped',
    evidence: 'Azami only (foam, not a blast)',
  },
  '238373638654': { fx: 'none', name: 'MAG-NET', confidence: 'grouped', evidence: 'Wamai only' },
  '238373638717': { fx: 'none', name: 'ELECTROCLAW', confidence: 'grouped', evidence: 'Kaid only' },
  '348621045214': { fx: 'none', name: 'GU MINE', confidence: 'grouped', evidence: 'Lesion only' },
  '348621050623': { fx: 'none', name: 'PRISMA', confidence: 'grouped', evidence: 'Alibi only' },
  '393596493459': { fx: 'none', name: 'F-NATT DREAD MINE', confidence: 'grouped', evidence: 'Fenrir only' },
  '424122402483': { fx: 'none', confidence: 'grouped', evidence: 'Denari only (connector)' },
  '399508320615': { fx: 'none', confidence: 'grouped', evidence: 'Tubarão only (canister)' },
  '365494678601': { fx: 'none', name: 'RAZORBLOOM SHELL', confidence: 'grouped', evidence: 'Thorn only' },
  '263102439725': { fx: 'none', name: 'S.E.L.M.A.', confidence: 'grouped', evidence: 'Ace only' },
  '397807658679': { fx: 'none', name: 'BU-GI', confidence: 'grouped', evidence: 'Ram only' },

  // ── operator-unique projectiles without a 0x963A496D parent (keyed by asset uid) ──
  '311776456053': {
    fx: 'impact',
    name: 'KS79 IMPACT GRENADE',
    confidence: 'grouped',
    evidence: 'Zofia only; bursts on contact (0.1 s), damage near 16 %',
  },
  '392233332963': {
    fx: 'concussion',
    name: 'KS79 CONCUSSION GRENADE',
    confidence: 'grouped',
    evidence: 'Zofia only; 2 s',
  },
  '391794703535': {
    fx: 'breachRound',
    name: 'BREACHING ROUND',
    confidence: 'grouped',
    evidence: 'Ash only; sticks, detonates ≈ 1.5 s later',
  },
  '391794756179': {
    fx: 'fire',
    name: 'SHUMIKHA (INCENDIARY)',
    confidence: 'grouped',
    evidence: 'Tachanka only; bursts 1.1 s after launch',
  },
  '391794727583': {
    fx: 'fireSpan',
    name: 'ASPHYXIATING BOLT',
    confidence: 'inferred',
    evidence: 'Capitão; lives 13.5 s after rest with no blast (burning bolt)',
  },
  '392233335597': {
    fx: 'microSmoke',
    name: 'MICRO SMOKE GRENADE',
    confidence: 'inferred',
    evidence: 'Capitão; despawns 0.2 s after launch with an explosion event',
  },
  '392233337653': {
    fx: 'smallBlast',
    name: 'LV EXPLOSIVE LANCE',
    confidence: 'grouped',
    evidence: 'Kali only',
  },
  '391794748337': { fx: 'pellet', name: 'X-KAIROS PELLET', confidence: 'grouped', evidence: 'Hibana only' },
  '378015312549': {
    fx: 'cluster',
    name: 'CLUSTER CHARGE BOMBLET',
    confidence: 'grouped',
    evidence: 'Fuze; released by the deployed cluster charge 238373640936',
  },
  '378015312553': {
    fx: 'flashPop',
    name: 'CANDELA BOMBLET',
    confidence: 'grouped',
    evidence: 'spawned in groups where Ying’s Candela (370092345902) despawns; 0.5 s fuse',
  },
  '370092345902': {
    fx: 'none',
    name: 'CANDELA',
    confidence: 'grouped',
    evidence: 'Ying; the bomblets flash',
  },
  '396495645780': {
    fx: 'none',
    name: 'TRAX PAD',
    confidence: 'grouped',
    evidence: 'spawned by Gridlock’s launcher',
  },
  '385049526209': { fx: 'none', name: 'KAWAN HIVE', confidence: 'grouped', evidence: 'Grim only (bees)' },
  '391794754080': { fx: 'none', name: 'PEST', confidence: 'grouped', evidence: 'Mozzie only' },
  '391794738235': { fx: 'none', name: 'STIM DART', confidence: 'grouped', evidence: 'Doc only' },
  '446645529444': { fx: 'none', confidence: 'grouped', evidence: 'Noor only' },
  '383322885052': { fx: 'none', name: 'AIRJAB', confidence: 'grouped', evidence: 'Nomad only' },
  '435324831830': {
    fx: 'none',
    confidence: 'inferred',
    evidence: 'stationary, unowned, lives to the round end (dropped item); co-spawns with the defuser',
  },
};

/** Normalised gadget name → effect (accepts the replay's `gadget` keys and forge / UI display names). */
export function fxForGadgetName(name: string | undefined): GadgetFx | undefined {
  if (!name) return undefined;
  const n = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
  const has = (...w: string[]) => w.some((x) => n.includes(x));
  if (has('impact_emp', 'emp_grenade', 'egs', 'mko_emp') || n === 'emp') return 'emp';
  if (has('micro_smoke')) return 'microSmoke';
  if (has('gas', 'toxic')) return 'gas';
  if (has('smoke')) return 'smoke';
  if (has('frag')) return 'frag';
  if (has('candela', 'bomblet_flash')) return 'flashPop';
  if (has('stun', 'flash')) return 'stun';
  if (has('cluster')) return 'cluster';
  if (has('hard_breach', 'hardbreach')) return 'hardBreach';
  if (has('breaching_round', 'breach_round')) return 'breachRound';
  if (has('breach')) return 'breach';
  if (has('claymore')) return 'claymore';
  if (has('nitro', 'c4')) return 'nitro';
  if (has('impact')) return 'impact';
  if (has('exothermic', 'thermite')) return 'thermite';
  if (has('volcan')) return 'volcan';
  if (has('asphyxiating', 'incendiary', 'shumikha', 'fire')) return 'fire';
  if (has('grzmot', 'concussion')) return 'concussion';
  if (has('kairos', 'pellet')) return 'pellet';
  if (has('lance', 'grenade', 'explosive')) return 'smallBlast';
  return undefined;
}
