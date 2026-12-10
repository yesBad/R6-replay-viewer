/**
 * Unit 145: the order of the equipment warm-up queue (characters/equipment.ts). The warm-up has a cap (60 s,
 * `equipmentCaps`); on a slow machine it is reached with part of the groups compiled, and the rest compile in play.
 * Before this unit the queue ran in planning order (device templates, barricade holes and planks, cut
 * reinforcements, then the weapons, then the held items), so what a round shows first could be left for play.
 * Now the groups compile by when they are drawn:
 *
 *   0 `first`  drawn from the first frame: the players' weapons (third-person holders and the viewmodel of the
 *              followed player), the device templates placed at the round start, the accent probe
 *   1 `soon`   drawn once something happens: held items (gadgets, shields in hand), a barricade's holed clones
 *   2 `late`   drawn only after a break or a cut: barricade planks, holed reinforcements
 *
 * Within a rank the planning order is kept. Pure.
 */

export const WARM_RANK = { first: 0, soon: 1, late: 2 } as const;
export type WarmRank = (typeof WARM_RANK)[keyof typeof WARM_RANK];

/** Insert `job` after every queued job of the same or an earlier rank (stable within a rank). */
export function enqueueRanked<T extends { rank: WarmRank }>(queue: T[], job: T): void {
  let i = queue.length;
  while (i > 0 && queue[i - 1].rank > job.rank) i--;
  queue.splice(i, 0, job);
}
