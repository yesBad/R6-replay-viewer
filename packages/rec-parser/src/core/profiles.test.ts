import type { RoundTruncation } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { HIT_LAYOUT_Y11S4 } from '../channels/destruction/parse';
import { POSS, POSS_Y11S4 } from '../channels/possession/parse';
import { PROP } from '../channels/properties/hashes';
import { WH } from '../channels/weapons/hashes';
import { checkBlobChunks } from '../cli/versions';
import {
  describeDamage,
  hasRecMagic,
  inspectHeader,
  readContainer,
  readFrameStream,
  readHeader,
} from './container';
import { CHANNEL, PacketStream } from './PacketStream';
import {
  FULL_LAYOUTS,
  formatSupport,
  fullSeasonsText,
  identityFromKV,
  layoutForSeason,
  PROFILES,
  profileFor,
  Y9S3,
  Y10S4,
  Y11S3,
  Y11S4,
} from './profiles';
import { buildRec, fixtureRecords } from './recFixture';
import { UnsupportedReplayError } from './version';

describe('formatSupport / profileFor', () => {
  it('Y11S3 builds of the corpus are full and verified', () => {
    for (const code of [10030685, 10048442]) {
      const p = profileFor({ version: 'Y11S3_Alpha04', code, containerVersion: 8 });
      expect(p).toMatchObject({ id: 'Y11S3', support: 'full', verified: true, season: 'Y11S3' });
      expect(p.reason).toBeUndefined();
      expect(p.constants).toBe(Y11S3.constants);
    }
  });

  it('an unknown build or a newer season is tried as full, unverified, with a reason', () => {
    const build = profileFor({ version: 'Y11S3_Alpha05', code: 10099999, containerVersion: 8 });
    expect(build).toMatchObject({ id: 'Y11S3', support: 'full', verified: false });
    expect(build.reason).toMatch(/build 10099999 was not verified/);
    const noCode = profileFor({ version: 'Y11S3_Alpha04', containerVersion: 8 });
    expect(noCode).toMatchObject({ support: 'full', verified: false });
    expect(noCode.reason).toMatch(/no build code/);
    // a season after the newest layout decodes with the newest profile
    const newer = profileFor({ version: 'Y12S1_Release', code: 11000000, containerVersion: 8 });
    expect(newer).toMatchObject({ id: 'Y11S4', support: 'full', verified: false, season: 'Y12S1' });
    expect(newer.reason).toMatch(
      /Y12S1 is newer than the verified Y11S4 layout; decoded with the Y11S4 profile/,
    );
    expect(newer.constants).toBe(Y11S4.constants);
    // a container-8 header whose version is not a season string is tried too (never refused outright)
    expect(formatSupport({ version: 'Release_2027', containerVersion: 8 })).toMatchObject({
      support: 'full',
      verified: false,
    });
  });

  it('older seasons and unknown containers are unsupported (with a reason) unless the legacy parser claims them', () => {
    // unit 79 (merged): the legacy parser claims Y7S1–Y11S2
    const old = profileFor({ version: 'Y9S4_Update', code: 8000000, containerVersion: 8 });
    expect(old).toMatchObject({ id: 'legacy:Y9S4', support: 'legacy', season: 'Y9S4' });
    expect(old.reason).toMatch(
      /Y9S4_Update \(build 8000000\) is not a season a full layout was measured on \(Y9S3, Y10S4, Y11S1, Y11S3\+\); read by the legacy parser/,
    );
    expect(old.constants).toBeUndefined();
    const y11s2 = profileFor({ version: 'Y11S2_Release', code: 9900000, containerVersion: 8 });
    expect(y11s2).toMatchObject({ id: 'legacy:Y11S2', support: 'legacy', season: 'Y11S2' });
    expect(y11s2.constants).toBeUndefined();
    const cv = formatSupport({ version: 'Y12S2', containerVersion: 9 });
    expect(cv).toMatchObject({ support: 'unsupported', season: 'Y12S2' });
    expect(cv.reason).toMatch(/container version 9 is not a known layout \(known: 8\)/);
  });

  it('Y11S4 replays get the Y11S4 profile (verified on build 10050079)', () => {
    const p = profileFor({ version: 'Y11S4_Alpha05', code: 10050079, containerVersion: 8 });
    expect(p).toMatchObject({ id: 'Y11S4', support: 'full', verified: true, season: 'Y11S4' });
    expect(p.reason).toBeUndefined();
    expect(p.profile).toBe(Y11S4);
    expect(p.constants).toBe(Y11S4.constants);
    const other = profileFor({ version: 'Y11S4_Alpha07', code: 10060000, containerVersion: 8 });
    expect(other).toMatchObject({ id: 'Y11S4', verified: false });
    expect(other.reason).toMatch(
      /build 10060000 was not verified \(verified: 10050079\); decoded with the Y11S4 profile/,
    );
    // Y11S3 is unchanged
    expect(profileFor({ version: 'Y11S3_Alpha04', code: 10048442, containerVersion: 8 }).constants).toBe(
      Y11S3.constants,
    );
    expect(PROFILES.map((x) => x.id)).toEqual(['Y9S3', 'Y10S4', 'Y11S3', 'Y11S4']);
  });

  it('Y9S3 replays get the Y9S3 profile: the Y10S4 constants and the body players (unit 137)', () => {
    for (const code of [8583286, 8605680]) {
      const p = profileFor({ version: 'Y9S3', code, containerVersion: 8 });
      expect(p).toMatchObject({ id: 'Y9S3', support: 'full', verified: true, season: 'Y9S3' });
      expect(p.reason).toBeUndefined();
      expect(p.profile).toBe(Y9S3);
      expect(p.constants).toBe(Y10S4.constants);
    }
    expect(Y9S3.bodyPlayers).toBe(true);
    expect(Y10S4.bodyPlayers ?? false).toBe(false);
    expect(Object.isFrozen(Y9S3)).toBe(true);
    const other = profileFor({ version: 'Y9S3', code: 8600000, containerVersion: 8 });
    expect(other).toMatchObject({ id: 'Y9S3', support: 'full', verified: false });
    expect(other.reason).toMatch(/build 8600000 was not verified \(verified: 8583286, 8605680\)/);
    // the seasons around it were not measured: still the legacy reader
    for (const version of ['Y9S2', 'Y9S4_Update', 'Y10S1_Release'])
      expect(formatSupport({ version, code: 8500000, containerVersion: 8 }).support, version).toBe('legacy');
    // a Y9S3 header on another container is not the full layout
    expect(formatSupport({ version: 'Y9S3', code: 8605680, containerVersion: 7 }).support).toBe('legacy');
  });

  it('a version that is not a season string takes the season from the build code', () => {
    const id = (code?: number) => formatSupport({ version: '', code, containerVersion: 8 });
    // a measured build: its season's layout, unverified (the header is odd)
    expect(id(8605680)).toMatchObject({ id: 'Y9S3', support: 'full', verified: false, season: undefined });
    expect(id(8605680).reason).toMatch(
      /version "" is not a season string; build 8605680 is a Y9S3 build \(game-data\); decoded with the Y9S3 profile/,
    );
    expect(id(9429324)).toMatchObject({ id: 'Y10S4', support: 'full', verified: false });
    expect(id(9636829)).toMatchObject({ id: 'Y10S4', support: 'full' });
    expect(id(10030685)).toMatchObject({ id: 'Y11S3', support: 'full' });
    expect(id(10050079)).toMatchObject({ id: 'Y11S4', support: 'full' });
    // a season without a full layout: the legacy reader (it claims codes below 9.9M)
    const y9s4 = id(8800000);
    expect(y9s4).toMatchObject({ id: 'legacy', support: 'legacy' });
    expect(y9s4.reason).toMatch(/^build 8800000 \(a Y9S4 build\) is not a season a full layout/);
    expect(formatSupport({ version: 'Release', code: 9100000, containerVersion: 8 }).support).toBe('legacy');
    // no known season: the legacy claim by code, else the newest layout
    expect(id(9800000)).toMatchObject({ support: 'legacy' });
    expect(id(10060000)).toMatchObject({ id: 'Y11S4', support: 'full', verified: false });
    expect(id(10060000).reason).toMatch(/build 10060000 has no known season; decoded with the Y11S4 profile/);
    expect(id(undefined)).toMatchObject({ id: 'Y11S4', support: 'full', verified: false });
    expect(id(undefined).reason).toMatch(/the header has no build code/);
  });

  it('layoutForSeason / fullSeasonsText follow FULL_LAYOUTS', () => {
    const season = (id: string) => profileFor({ version: id, code: 1, containerVersion: 8 });
    expect(['Y9S3', 'Y10S4', 'Y11S1', 'Y11S3', 'Y11S4', 'Y12S1'].map((v) => season(v).id)).toEqual([
      'Y9S3',
      'Y10S4',
      'Y10S4',
      'Y11S3',
      'Y11S4',
      'Y11S4',
    ]);
    expect(layoutForSeason({ raw: 'Y10S2', year: 10, season: 2, id: 'Y10S2' })).toBeUndefined();
    expect(layoutForSeason({ raw: 'Y9S3', year: 9, season: 3, id: 'Y9S3' })?.since.id).toBe('Y9S3');
    expect(fullSeasonsText()).toBe('Y9S3, Y10S4, Y11S1, Y11S3+');
    expect(FULL_LAYOUTS.map((l) => l.since.id)).toEqual(PROFILES.map((p) => p.id));
  });

  it('the Y11S4 constants replace only the groups whose layout changed', () => {
    const [a, b] = [Y11S3.constants, Y11S4.constants];
    expect(b.possession).toBe(POSS_Y11S4);
    expect(b.destruction).toMatchObject({ ...a.destruction, ...HIT_LAYOUT_Y11S4 });
    expect(a.destruction).toMatchObject({ hitHead: 108, hitCountAt: 104 });
    for (const k of Object.keys(a) as (keyof typeof a)[])
      if (k !== 'possession' && k !== 'destruction') expect(b[k], k).toBe(a[k]);
    expect(Object.isFrozen(Y11S4)).toBe(true);
  });

  it('the Y11S3 constants are the decoders’ own (by reference: decoding is unchanged)', () => {
    const k = Y11S3.constants;
    expect(k.channels).toBe(CHANNEL);
    expect(k.propertyTree.props).toBe(PROP);
    expect(k.weapons.hashes).toBe(WH);
    expect(k.possession).toBe(POSS);
    expect(k.channels.entities).toBe(0xe3c4a520);
    expect(k.destruction.tagDestructible).toBe(0x351ca56e);
    expect(k.pawn.camMagic).toBe(0xa5b2f3a5);
    expect(Object.isFrozen(Y11S3)).toBe(true);
  });

  it('identityFromKV takes the first version / code', () => {
    expect(
      identityFromKV(
        [
          ['version', 'Y11S3_Alpha04'],
          ['code', '10030685'],
          ['code', '1'],
        ],
        8,
      ),
    ).toEqual({ version: 'Y11S3_Alpha04', code: 10030685, containerVersion: 8 });
    expect(identityFromKV([])).toEqual({ version: '', code: undefined, containerVersion: undefined });
  });
});

describe('header validation', () => {
  it('reads a valid header', () => {
    const { bytes } = buildRec();
    expect(hasRecMagic(bytes)).toBe(true);
    const h = readHeader(bytes);
    expect(h.containerVersion).toBe(8);
    expect(h.kv.find(([k]) => k === 'version')?.[1]).toBe('Y11S3_Alpha04');
  });

  it('a bad magic is an UnsupportedReplayError', () => {
    const { bytes } = buildRec({ magic: 'RIFF\0\0\0\0' });
    expect(hasRecMagic(bytes)).toBe(false);
    expect(() => readHeader(bytes)).toThrow(UnsupportedReplayError);
    expect(() => readHeader(bytes)).toThrow(/not a Siege replay: bad magic "RIFF/);
    const p = inspectHeader(bytes);
    expect(p.magic).toBe(false);
    expect(p.error).toMatch(/bad magic/);
  });

  it('an unknown container version is an UnsupportedReplayError with the version and season', () => {
    const { bytes } = buildRec({ containerVersion: 9, version: 'Y12S2_Patch1', code: 11223344 });
    let err: unknown;
    try {
      readHeader(bytes);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UnsupportedReplayError);
    const u = err as UnsupportedReplayError;
    expect(u.format).toBe('unsupported');
    expect(u.version).toBe('Y12S2_Patch1');
    expect(u.season).toBe('Y12S2');
    expect(u.message).toMatch(
      /container version 9 is not a known layout.*version Y12S2_Patch1, season Y12S2.*build 11223344/,
    );
    // the probe never throws and still finds the identity
    const probe = inspectHeader(bytes);
    expect(probe).toMatchObject({
      magic: true,
      containerVersion: 9,
      version: 'Y12S2_Patch1',
      code: 11223344,
    });
    expect(probe.header).toBeUndefined();
  });

  it('a short prefix is a RangeError (openRecHeader grows its read), and the probe marks it truncated', () => {
    const { bytes, offsets } = buildRec();
    expect(() => readHeader(bytes.subarray(0, 4))).toThrow(RangeError);
    expect(() => readHeader(bytes.subarray(0, offsets.kvEnd - 3))).toThrow(RangeError);
    const p = inspectHeader(bytes.subarray(0, offsets.kvEnd - 3));
    expect(p).toMatchObject({ magic: true, truncated: true, containerVersion: 8, version: 'Y11S3_Alpha04' });
    expect(p.header).toBeUndefined();
  });

  it('readContainer refuses a version whose profile is not full (unless anyVersion)', () => {
    const { bytes } = buildRec({ version: 'Y9S4_Update' });
    expect(() => readContainer(bytes)).toThrow(UnsupportedReplayError);
    expect(readContainer(bytes, { anyVersion: true }).frameTimes.length).toBe(50);
  });
});

describe('truncated files', () => {
  const recs = fixtureRecords(40);

  it('a complete file reads every record and is not marked', () => {
    const { bytes } = buildRec({ records: recs, chunkSize: 64 });
    const c = readContainer(bytes);
    expect(c.truncated).toBeUndefined();
    expect(c.frameTimes.length).toBe(50);
    expect(c.locators).toHaveLength(1);
    expect(checkBlobChunks(bytes, c.frameLocator.offset, c.frameLocator.size)).toMatchObject({ ok: true });
    const ps = new PacketStream(c);
    expect(ps.frames.truncated).toBeUndefined();
    expect(ps.byType(CHANNEL.entities)).toHaveLength(40);
    expect(Array.from(ps.static(CHANNEL.properties) ?? [])).toEqual([1, 2, 3, 4]);
  });

  it('never throws past the header: every cut keeps what the file holds and says where it ends', () => {
    const { bytes, offsets } = buildRec({ records: recs, chunkSize: 64 });
    let kept = 0;
    for (let size = offsets.kvEnd; size < bytes.length; size += 7) {
      const cut = bytes.subarray(0, size);
      const c = readContainer(cut);
      expect(c.truncated, `cut at ${size}`).toBeDefined();
      expect(c.truncated?.size).toBe(size);
      const ps = new PacketStream(c);
      const n = ps.byType(CHANNEL.entities).length;
      expect(n).toBeLessThan(40);
      if (size < offsets.frameBlob) expect(n).toBe(0);
      kept = Math.max(kept, n);
      // records kept are whole and in order
      ps.byType(CHANNEL.entities).forEach((p, i) => {
        expect(p.frame).toBe(i);
        expect(p.data[0]).toBe(i & 0xff);
      });
    }
    expect(kept).toBeGreaterThan(30); // a cut late in the frame blob keeps most records
  });

  it('names the cut section and how much frame data is left', () => {
    const { bytes, offsets } = buildRec({ records: recs, chunkSize: 64 });
    const at = (n: number) => readContainer(bytes.subarray(0, n)).truncated;
    expect(at(offsets.frameTable + 12 * 10 + 3)).toMatchObject({ section: 'frame table', frameData: 'none' });
    expect(readContainer(bytes.subarray(0, offsets.frameTable + 12 * 10 + 3)).frameTimes.length).toBe(10);
    expect(at(offsets.streams + 10)).toMatchObject({ section: 'stream table', frameData: 'none' });
    expect(at(offsets.locators + 10)).toMatchObject({ section: 'locator table', frameData: 'none' });
    expect(at(offsets.frameBlob + 300)).toMatchObject({
      section: 'frame stream',
      frameData: 'partial',
      kind: 'cut',
    });
    expect(at(offsets.frameBlob + 300)?.reason).toMatch(/file ends inside the frame stream/);
    expect(describeDamage(at(offsets.frameBlob + 300) as RoundTruncation)).toMatch(
      /^truncated file \(\d+ B, frame stream\): .*frame records before the cut kept$/,
    );
  });

  it('an unfinished locator table (uninitialised memory, as in the corpus) gives a header-only container', () => {
    const { bytes, offsets } = buildRec({ records: recs });
    const b = bytes.slice();
    // the corpus files hold pointer-like garbage where the locator count should be
    new DataView(b.buffer).setUint32(offsets.locators, 0x334243b0, true);
    const c = readContainer(b);
    expect(c.truncated).toMatchObject({ section: 'locator table', frameData: 'none', kind: 'unfinished' });
    expect(c.truncated?.reason).toMatch(/locator table is not finalised \(count 859980720\)/);
    expect(describeDamage(c.truncated as RoundTruncation)).toMatch(
      /^unfinished file \(not finalised by the game/,
    );
    expect(c.frameTimes.length).toBe(50);
    const fs = readFrameStream(c);
    expect(fs).toMatchObject({ truncated: true, sections: [] });
    expect(new PacketStream(c).duration).toBeCloseTo(4.9);
  });

  it('a locator pointing past the end is dropped', () => {
    const { bytes, offsets } = buildRec({ records: recs });
    const b = bytes.slice();
    new DataView(b.buffer).setUint32(offsets.locators + 4 + 4, b.length + 100, true);
    const c = readContainer(b);
    expect(c.truncated).toMatchObject({ section: 'locator table', kind: 'cut' });
    expect(c.locators).toHaveLength(0);
    // one pointing back into the tables is garbage, not a cut
    new DataView(b.buffer).setUint32(offsets.locators + 4 + 4, 16, true);
    expect(readContainer(b).truncated).toMatchObject({ section: 'locator table', kind: 'unfinished' });
  });

  it('checkBlobChunks finds a cut chunk chain without decompressing', () => {
    const { bytes, offsets } = buildRec({ records: recs, chunkSize: 64 });
    const c = readContainer(bytes);
    const r = checkBlobChunks(
      bytes.subarray(0, offsets.frameBlob + 200),
      c.frameLocator.offset,
      c.frameLocator.size,
    );
    expect(r.ok).toBe(false);
  });
});
