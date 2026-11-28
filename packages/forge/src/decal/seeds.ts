/**
 * Seed decal definitions: every definition uid that the replay corpus (31 rounds, 16,966 decals, see
 * docs/units/41-decals.md) referenced, plus five that only live in other copies of those assets. They
 * are only starting points: the library build reads the asset that holds each seed and takes **every**
 * decal definition (kind 0x65F6B5B2) of that asset, so definitions the corpus never used are found too
 * (101 on Y11S3: the union over all 4,287 copies of the seed assets). A seed that no longer exists is
 * skipped.
 *
 *   0x02_4D7F5Exx / 0x02_4D7F5Fxx  bullet impacts, one per surface material (replay k = 2)
 *   0x03_F51CEB4C                  blood splatter (k = 3)
 *   0x06_0E39E93E                  blood trail while crawling (k = 6)
 *   0x58_63841728                  elongated holes, 1×4 atlas (k = 88)
 *   0x5C_65757536                  blood pool (k = 92, tinted, periodic while bleeding — interpretation)
 *   0x5D_1F866913                  timed cyan decal (k = 93; unknown gadget effect)
 *   0x68_E8654746                  impact on a light-class material (k = 104)
 */
export const DECAL_SEED_UIDS: readonly bigint[] = [
  0x024d7f5efcn,
  0x024d7f5efdn,
  0x024d7f5efen,
  0x024d7f5f08n,
  0x024d7f5f09n,
  0x024d7f5f0cn,
  0x024d7f5f0dn,
  0x024d7f5f0en,
  0x024d7f5f12n,
  0x024d7f5f14n,
  0x024d7f5f15n,
  0x024d7f5f16n,
  0x024d7f5f20n,
  0x024d7f5f21n,
  0x024d7f5f22n,
  0x024d7f5f26n,
  0x024d7f5f2an,
  0x024d7f5f2en,
  0x024d7f5f30n,
  0x024d7f5f31n,
  0x024d7f5f32n,
  0x024d7f5f36n,
  0x024d7f5f3an,
  0x024d7f5f3en,
  0x024d7f5f40n,
  0x024d7f5f41n,
  0x024d7f5f42n,
  0x024d7f5f43n,
  0x024d7f5f44n,
  0x024d7f5f45n,
  0x024d7f5f46n,
  0x024d7f5f49n,
  0x024d7f5f4an,
  0x024d7f5f4en,
  0x024d7f5f52n,
  0x024d7f5f56n,
  0x024d7f5f5bn,
  0x024d7f5f5cn,
  0x024d7f5f5dn,
  0x024d7f5f63n,
  0x024d7f5f64n,
  0x024d7f5f65n,
  0x024d7f5f69n,
  0x03f51ceb4cn,
  0x060e39e93en,
  0x5863841728n,
  0x5c65757536n,
  0x5d1f866913n,
  0x68e8654746n,
  // unused by the corpus, found only in other copies of the seed assets (map forges)
  0x024d7f5f1bn,
  0x2d33d57c8an,
  0x4abdf24915n,
  0x4b13b2c175n,
  0x589c07e3d9n,
];
