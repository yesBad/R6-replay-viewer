/**
 * Operator table. OWNER: unit 06. SCAFFOLD: a small seed list; unit 06 fills ids (from r6-dissect's
 * header.go, MIT), heroName uids, squads and icons, and implements learn-from-rolename.
 */
import type { OperatorRef } from '@r6/shared';

export interface OperatorInfo {
  key: string;
  name: string;
  side: 'attacker' | 'defender';
  /** Property-tree operator ids (decimal strings). */
  ids: string[];
  /** Header heroname uids seen for this operator. */
  heroNames?: string[];
  squad?: string;
}

const SEED: [key: string, name: string, side: OperatorInfo['side'], ids?: string[]][] = [
  ['thermite', 'THERMITE', 'attacker'],
  ['ash', 'ASH', 'attacker'],
  ['sledge', 'SLEDGE', 'attacker'],
  ['thatcher', 'THATCHER', 'attacker'],
  ['hibana', 'HIBANA', 'attacker'],
  ['solid_snake', 'SOLID SNAKE', 'attacker', ['444310693746']],
  ['valkyrie', 'VALKYRIE', 'defender'],
  ['mute', 'MUTE', 'defender'],
  ['smoke', 'SMOKE', 'defender'],
  ['jager', 'JÄGER', 'defender'],
  ['bandit', 'BANDIT', 'defender'],
  ['kapkan', 'KAPKAN', 'defender'],
  ['noor', 'NOOR', 'defender', ['456757346397']],
];

export const OPERATORS: OperatorInfo[] = SEED.map(([key, name, side, ids]) => ({
  key,
  name,
  side,
  ids: ids ?? [],
}));

const byKey = new Map(OPERATORS.map((o) => [o.key, o]));
const byId = new Map<string, OperatorInfo>();
for (const o of OPERATORS) for (const id of o.ids) byId.set(id, o);

/** Normalise a display name to a key: "JÄGER" → "jager", "SOLID SNAKE" → "solid_snake". */
export function operatorKeyFromName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

export function operatorByKey(key: string | undefined): OperatorInfo | undefined {
  return key ? byKey.get(key) : undefined;
}
export function operatorById(id: string | undefined): OperatorInfo | undefined {
  return id ? byId.get(id) : undefined;
}

/** Fill missing OperatorRef fields from the table (key from name, side, canonical name). */
export function resolveOperator(ref: OperatorRef): OperatorRef {
  const guessKey = ref.key ?? (ref.name ? operatorKeyFromName(ref.name) : undefined);
  const info = operatorById(ref.id) ?? operatorByKey(guessKey);
  if (!info) return { ...ref, key: guessKey };
  return { ...ref, key: info.key, name: ref.name ?? info.name, side: ref.side ?? info.side };
}
