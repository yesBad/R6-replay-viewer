/**
 * Readable names for spawn resource uids (`uid → name / category` table). Resource names are hashed in
 * the forges, so names come from structure:
 *
 *   1. exact uid (map objects without an operator: barricades, reinforcements, the defuser …), identified
 *      from the corpus survey + the model previews (docs/units/36-gadget-models.md §Names)
 *   2. operator gadget items (0x963A496D) reference their operator record: slot 5 = the operator's unique
 *      gadget (name by operator key), slot 8 = drone
 *   3. every operator's copy of a general gadget references the same category record (0x04868BFE): one
 *      name per category, inferred from which operators carry it in the corpus (e.g. the category held
 *      by Thermite / Glaz / Blitz / Ying / Twitch / Kali = smoke grenade)
 *   4. otherwise a generic name from the replay device kind and the item kind (`source: 'kind'`)
 */
import { OPERATORS } from '@r6/game-data';
import type { DeviceKind, GadgetCategory, GadgetInfo } from '@r6/shared';
import { GKIND } from './records';
import type { ResolvedGadget } from './resolve';

export interface GadgetHints {
  /** Replay device kind (DeviceTrack.kind), or 'barricade' for misc barricades. */
  deviceKind?: DeviceKind | 'barricade';
  /** Replay classifier gadget name (`drone`, `security_camera`, `black_eye`, `defuser`). */
  gadget?: string;
}

type Entry = [name: string, category: GadgetCategory];

/**
 * Exact spawn resource uids (generic object items 0x39FF90CE / projectiles 0x52F685F5 without an operator
 * record). Barricades are misc `barricade` objects on every map; the four variants differ in width only
 * (…92 1.18 m, …90 1.42 m, …91 2.18 m, …89 2.60 m, all door height). The rest were named from the model
 * preview and the corpus owner survey (OWNER_UIDS): "likely" in the report where only the shape says it.
 */
export const UID_NAMES: Record<string, Entry> = {
  '406076330089': ['Barricade', 'barricade'],
  '406076330090': ['Barricade', 'barricade'],
  '406076330091': ['Barricade', 'barricade'],
  '406076330092': ['Barricade', 'barricade'],
  // 2 × 2 m flat panel next to the barricade uids, deployed by defenders of any operator: hatch reinforcement
  '406076330074': ['Hatch Reinforcement', 'reinforcement'],
  '311807951223': ['Defuser', 'defuser'],
  '375382544571': ['Kiba Barrier', 'barricade'],
  '311776456053': ['KS79 Lifeline Grenade', 'projectile'],
  '392233332963': ['KS79 Lifeline Grenade', 'projectile'],
  '391794727583': ['Crossbow Bolt', 'projectile'],
  '392233335597': ['Crossbow Bolt', 'projectile'],
  '391794703535': ['Breaching Round', 'projectile'],
  '391794754080': ['Pest', 'drone'],
  '370092345902': ['Candela', 'grenade'],
  '391794748337': ['X-KAIROS Pellet', 'projectile'],
  '378015312549': ['Cluster Charge Bomblet', 'grenade'],
  '361321226210': ['Armor Panel', 'barricade'],
  '391794756179': ['Shumikha Grenade', 'projectile'],
  '383322885052': ['Airjab', 'trap'],
  // ownerless hexagonal pads spawned in clusters right after Gridlock's Trax canister: one stinger each
  '396495645780': ['Trax Stinger', 'trap'],
};

/**
 * Generic object items only one operator deploys across the corpus (owner survey of `DeviceTrack.ownerPlayerIndex`):
 * the operator key, so the name falls back to that operator's unique gadget.
 */
export const OWNER_UIDS: Record<string, string> = {
  '424122402879': 'denari',
  '416011594318': 'rauora',
  '446645529444': 'noor',
  '391794738235': 'doc',
  '311776456053': 'zofia',
  '392233332963': 'zofia',
  '391794727583': 'capitao',
  '392233335597': 'capitao',
  '391794703535': 'ash',
  '391794754080': 'mozzie',
  '370092345902': 'ying',
  '391794748337': 'hibana',
  '378015312549': 'fuze',
  '361321226210': 'castle',
  '391794756179': 'tachanka',
  '383322885052': 'nomad',
  '375382544571': 'azami',
};

/** Uid ranges of one family (reinforcement wall variants are 623 uids apart). */
const UID_FAMILIES: { from: bigint; to: bigint; entry: Entry }[] = [
  { from: 417911060317n, to: 417911065301n, entry: ['Reinforcement', 'reinforcement'] },
];

/** Shared category records (0x04868BFE) of general gadgets. */
export const CATEGORY_NAMES: Record<string, Entry> = {
  '248730238862': ['Drone', 'drone'],
  '248730238908': ['Deployable Shield', 'shield'],
  '248730238917': ['Impact Grenade', 'grenade'],
  '248730238921': ['Nitro Cell', 'charge'],
  '248730238883': ['Smoke Grenade', 'grenade'],
  '248730238884': ['Stun Grenade', 'grenade'],
  '248730238871': ['Frag Grenade', 'grenade'],
  '248730238858': ['Claymore', 'trap'],
  '248730238851': ['Breach Charge', 'charge'],
  '272000455793': ['Hard Breach Charge', 'charge'],
  '248730238906': ['Bulletproof Camera', 'camera'],
  '248730238903': ['Barbed Wire', 'trap'],
  '366700467647': ['Observation Blocker', 'device'],
  '261358924378': ['Proximity Alarm', 'trap'],
  '366700425918': ['Impact EMP Grenade', 'grenade'],
  '311807959692': ['Defuser', 'defuser'],
};

/** Unique gadgets by operator key (operator slot 5). */
export const UNIQUE_NAMES: Record<string, Entry> = {
  // attackers
  ace: ['S.E.L.M.A. Aqua Breacher', 'charge'],
  amaru: ['Garra Hook', 'device'],
  ash: ['Breaching Round', 'projectile'],
  blitz: ['Flash Shield', 'shield'],
  brava: ['Kludge Drone', 'drone'],
  buck: ['Skeleton Key', 'projectile'],
  capitao: ['Tactical Crossbow', 'projectile'],
  deimos: ['DeathMARK Tracker', 'device'],
  dokkaebi: ['Logic Bomb', 'device'],
  finka: ['Adrenal Surge', 'device'],
  flores: ['RCE-Ratero Charge', 'drone'],
  fuze: ['Cluster Charge', 'charge'],
  glaz: ['Flip Sight', 'device'],
  gridlock: ['Trax Stingers', 'trap'],
  grim: ['Kawan Hive Launcher', 'projectile'],
  hibana: ['X-KAIROS', 'projectile'],
  iana: ['Gemini Replicator', 'device'],
  iq: ['Electronics Detector', 'device'],
  jackal: ['Eyenox Model III', 'device'],
  kali: ['LV Explosive Lance', 'projectile'],
  lion: ['EE-ONE-D', 'drone'],
  maverick: ['Breaching Torch', 'device'],
  montagne: ['Extendable Shield', 'shield'],
  nokk: ['HEL Presence Reduction', 'device'],
  nomad: ['Airjab', 'projectile'],
  osa: ['Talon-8 Clear Shield', 'shield'],
  rauora: ['D.O.M. Panel Launcher', 'barricade'],
  ram: ['BU-GI Auto Breacher', 'projectile'],
  sens: ['R.O.U. Projector', 'projectile'],
  sledge: ['Breaching Hammer', 'device'],
  thatcher: ['EMP Grenade', 'grenade'],
  thermite: ['Exothermic Charge', 'charge'],
  twitch: ['Shock Drone', 'drone'],
  ying: ['Candela', 'grenade'],
  zero: ['Argus Camera', 'camera'],
  zofia: ['KS79 Lifeline', 'projectile'],
  // defenders
  alibi: ['Prisma', 'device'],
  aruni: ['Surya Gate', 'trap'],
  azami: ['Kiba Barrier', 'projectile'],
  bandit: ['Shock Wire', 'device'],
  castle: ['Armor Panel', 'barricade'],
  caveira: ['Silent Step', 'device'],
  clash: ['CCE Shield', 'shield'],
  denari: ['T.R.I.P. Connector', 'trap'],
  doc: ['Stim Pistol', 'device'],
  echo: ['Yokai', 'drone'],
  ela: ['Grzmot Mine', 'projectile'],
  fenrir: ['Dread Mine', 'trap'],
  frost: ['Welcome Mat', 'trap'],
  goyo: ['Volcán Canister', 'trap'],
  jager: ['Active Defense System', 'device'],
  kaid: ['Rtila Electroclaw', 'projectile'],
  kapkan: ['Entry Denial Device', 'trap'],
  lesion: ['Gu Mine', 'projectile'],
  maestro: ['Evil Eye', 'camera'],
  melusi: ['Banshee', 'device'],
  mira: ['Black Mirror', 'barricade'],
  mozzie: ['Pest Launcher', 'projectile'],
  mute: ['Signal Disruptor', 'device'],
  oryx: ['Remah Dash', 'device'],
  pulse: ['Cardiac Sensor', 'device'],
  rook: ['Armor Pack', 'device'],
  skopos: ['V10 Pantheon Shell', 'device'],
  smoke: ['Remote Gas Grenade', 'grenade'],
  solis: ['SPEC-IO Electro-Sensor', 'device'],
  tachanka: ['Shumikha Launcher', 'projectile'],
  thorn: ['Razorbloom Shell', 'projectile'],
  thunderbird: ['Kóna Station', 'device'],
  tubarao: ['Zoto Canister', 'projectile'],
  valkyrie: ['Black Eye', 'blackEye'],
  vigil: ['ERC-7', 'device'],
  wamai: ['Mag-NET', 'projectile'],
  warden: ['Glance Smart Glasses', 'device'],
};

const KIND_NAMES: Record<DeviceKind | 'barricade', Entry> = {
  drone: ['Drone', 'drone'],
  blackEye: ['Black Eye', 'blackEye'],
  camera: ['Camera', 'camera'],
  gadget: ['Gadget', 'device'],
  projectile: ['Projectile', 'projectile'],
  barricade: ['Barricade', 'barricade'],
  unknown: ['Device', 'unknown'],
};

const GADGET_NAMES: Record<string, Entry> = {
  drone: ['Drone', 'drone'],
  security_camera: ['Security Camera', 'camera'],
  black_eye: ['Black Eye', 'blackEye'],
  defuser: ['Defuser', 'defuser'],
};

function operatorKey(nameUid: bigint | undefined): string | undefined {
  if (nameUid === undefined) return undefined;
  const s = nameUid.toString();
  return OPERATORS.find((o) => o.heroNames?.includes(s))?.key;
}

function uidEntry(key: string): Entry | undefined {
  const e = UID_NAMES[key];
  if (e) return e;
  if (!/^\d{1,20}$/.test(key)) return undefined;
  const v = BigInt(key);
  return UID_FAMILIES.find((f) => v >= f.from && v <= f.to && (v - f.from) % 623n === 0n)?.entry;
}

/** Name / category of a resolved spawn resource. */
export function gadgetInfo(g: ResolvedGadget, assetUid: string, hints: GadgetHints = {}): GadgetInfo {
  const info: GadgetInfo = { assetUid, name: '', category: 'unknown', source: 'kind' };
  if (g.kind !== undefined) info.itemKind = (g.kind >>> 0).toString(16).padStart(8, '0');
  if (g.categoryUid !== undefined) info.categoryUid = g.categoryUid.toString();
  const op = operatorKey(g.operatorName) ?? OWNER_UIDS[assetUid];
  if (op) info.operatorKey = op;
  if (g.slot === 5) info.role = 'unique';
  else if (g.slot === 8) info.role = 'drone';
  else if (g.slot !== undefined) info.role = 'secondary';
  else if (
    g.kind === GKIND.itemGadget &&
    g.categoryUid !== undefined &&
    CATEGORY_NAMES[info.categoryUid ?? '']
  )
    info.role = 'general';

  const set = (e: Entry | undefined, source: GadgetInfo['source']) => {
    if (!e) return false;
    info.name = e[0];
    info.category = e[1];
    info.source = source;
    return true;
  };
  if (set(uidEntry(assetUid), 'table')) return info;
  if ((g.slot === 5 || OWNER_UIDS[assetUid]) && op && set(UNIQUE_NAMES[op], 'table')) return info;
  if (set(CATEGORY_NAMES[info.categoryUid ?? ''], 'table')) return info;
  if (hints.gadget && set(GADGET_NAMES[hints.gadget], 'table')) return info;
  set(KIND_NAMES[hints.deviceKind ?? 'unknown'], 'kind');
  if (op && info.source === 'kind') info.name = `${info.name} (${op})`;
  return info;
}
