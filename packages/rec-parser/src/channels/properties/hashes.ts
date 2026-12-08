/**
 * Property-tree (`0BDD8FA9`) hashes used by the match-events decoder (rec-format.md §4, verified on the
 * Y11S3 corpus by unit 01). Property hashes are what the decoder keys on; class hashes (the `hash2` of
 * the link / decl / array-ref that creates an entity) are only used as secondary hints.
 *
 * Byte order note: r6-dissect's markers are the little-endian bytes of these hashes, e.g. the round clock
 * marker `1F 07 EF C9 04` is property 0xC9EF071F with a 4-byte value.
 */
export const PROP = {
  // ── player entity (class PLAYER) ──
  /** u64 header `playerid` of a player entity. */
  playerId: 0xc845d4ee,
  /** string Ubisoft profile UUID (header `profileid`). */
  profileId: 0xd09b508a,
  /** string in-game player name. */
  playerName: 0xdc9b9407,
  /** u64 operator id (`22 A9 26 0B E4 08`). Static value = round-start operator, later values = swaps. */
  operatorId: 0xe40b26a9,
  /** u64 reference to the player's team entity. */
  teamRef: 0x50161c95,

  // ── per-player stats entity (scoreboard; values are match totals) ──
  kills: 0x9db1d21c,
  deaths: 0x725d9ccd,
  assists: 0x9e7f734d,
  /** i32 score (players) — the same hash is the team score on team entities. */
  score: 0x804fdaec,

  // ── team entity ──
  /** Array of references to the team's player entities. */
  teamPlayers: 0x302c7aa8,
  /** u32 per-team round-result code set at round end (meaning not fully known). */
  teamRoundResult: 0xf9fadcdd,

  // ── round clock entity ──
  /** u32 whole seconds remaining (`1F 07 EF C9 04`). */
  clockSeconds: 0xc9ef071f,
  /** u32 milliseconds remaining (`18 37 46 6C 04`). */
  clockMs: 0x6c463718,
  /** u32 round state: 3 = not running / ended, 0 = running, 1 = running with ≤ 10 s left (prep/action). */
  roundState: 0xd34f09bb,
  /**
   * u32 1 while the clock is "red": the last 10 s of prep/action AND the post-plant countdown. NOT a
   * planted flag on its own (unused by the decoder; documented to stop it being mistaken for one).
   */
  clockAlert: 0xcf8ff835,

  // ── kill feed / feedback entries (section 1) ──
  /** u32 entry type: 0 = kill (names set) or localised notice, 1 = template, 2 = feedback text. */
  feedType: 0x8be53459,
  /** u64 localisation id (−1 = literal) + array element [0] = text. */
  feedText: 0x790009e3,
  /** string killer name ("" when hidden or none). */
  feedKiller: 0xba3c13d9,
  /** string victim name ("" when hidden). */
  feedVictim: 0x700f19ac,
  /** u32 1 = kill entry, 2 = phase notice, 0 = other. */
  feedKind: 0x37bf3e90,
  feedHeadshot: 0x4ea45bc3,
  /** u64 weapon hash of the kill. */
  feedWeapon: 0x65dd6cf8,
  /** u8 1 when the entry has faded out of the feed. */
  feedExpired: 0x4c7eccfe,

  // ── per-player defuser interaction entity ──
  /** u32 0 = planting, 1 = disabling, 2 = idle. */
  defuserState: 0xe9068ce5,
  /** string countdown "7.000" → "0.000" while planting / disabling. */
  defuserTimer: 0xd958c8a9,
  /** u8 1 while this player carries the defuser. */
  defuserCarried: 0x55f8688d,

  // ── spawn / site strings ──
  /** string spawn name (attacker spawns) or the objective's bomb-site pair (`A<br/>B`) on site entities. */
  locationName: 0xca9998af,
  /**
   * u32 on a team's site entity: 1 = the site the current defenders picked for this round, 2 = the
   * other team's last pick (stale). "RANDOM" / "" are shown before or without a pick.
   */
  siteActive: 0xf62aa42c,
} as const;

/**
 * Localised feed messages: `feedText` holds a localisation id (not −1) and its array carries
 * `[1] u8 n` then n × (`[2k] u32 argument hash`, `[2k+1] value`), with no literal text at element 0.
 * Y11S4 (build 10050079) sends "… has found the bombs" this way; Y11S3 sent it as literal text
 * (docs/research/rec-y11s4.md §3). Only templates whose wording is known from Y11S3 are rendered.
 */
export const FEED_TEMPLATE = {
  /** "<player> has found the bombs" (args: player, site 1, site 2). */
  bombsFound: '7277816997831086437', // 0x6500000000059165
} as const;

/** Argument hashes of localised feed messages. */
export const FEED_ARG = {
  player: 0x0eb17f3c,
  site1: 0xd301fff0,
  site2: 0xf82cac33,
} as const;

/** Text of a localised feed message whose template is known; undefined otherwise. */
export function feedTemplateText(
  id: string | undefined,
  args: Record<number, string> | undefined,
): string | undefined {
  if (id === FEED_TEMPLATE.bombsFound) {
    const player = args?.[FEED_ARG.player];
    return player ? `${player} has found the bombs` : undefined;
  }
  return undefined;
}

/** Link hashes (`0x1b parent -hash-> child`). */
export const LINK = {
  /** player entity → its stats (scoreboard) entity. */
  stats: 0x389b21eb,
  /** player entity → its defuser interaction entity. */
  defuser: 0xca8dc027,
  /** team entity → its site-selection entity (class SITE). */
  teamSite: 0x895ef590,
} as const;

/** Class hashes (hash2 of the token that creates an entity). Hints only. */
export const CLASS = {
  player: 0x97e85927,
  stats: 0xa191a518,
  team: 0x12c6b1d2,
  clock: 0x210073fa,
  feedEntry: 0x47699d2b,
  defuser: 0xf36b21b2,
  site: 0x426a31a4,
  spawn: 0x69642ced,
} as const;
