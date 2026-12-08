/**
 * Y10S4 pawn camera block (docs/research/rec-y10s4.md §2) on synthetic payloads: the second view quaternion
 * (0x4), the 19-byte device-view struct (0x40), the Y11S3 fields from 0x40 up one bit higher, and the
 * `20 n` list trailer.
 */
import { quatFromYawPitch } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { profileFor } from '../../core/profiles';
import { CAM, CAM_Y10S4, camLayout, parseCameraBlock } from './index';
import { CAM_MAGIC, dataView, SPEED_MARKER, trailerLength } from './pawnPayload';

class W {
  b: number[] = [];
  u8(...v: number[]) {
    for (const x of v) this.b.push(x & 0xff);
    return this;
  }
  u16(v: number) {
    return this.u8(v, v >> 8);
  }
  u32(v: number) {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  u64(v: bigint | number) {
    const x = BigInt(v);
    return this.u32(Number(x & 0xffffffffn)).u32(Number(x >> 32n));
  }
  f32(...v: number[]) {
    const dv = new DataView(new ArrayBuffer(4));
    for (const x of v) {
      dv.setFloat32(0, x, true);
      for (let i = 0; i < 4; i++) this.b.push(dv.getUint8(i));
    }
    return this;
  }
  raw(a: ArrayLike<number>) {
    for (let i = 0; i < a.length; i++) this.b.push(a[i]);
    return this;
  }
  bytes() {
    return Uint8Array.from(this.b);
  }
}

/** Pawn update prefix: class, mask 0x3b8, feet position, body quaternion, some component bytes. */
function prefix(): W {
  return new W().u32(0xfe857360).u16(0x3b8).f32(10, -5, 14.6, 0).f32(0, 0, 0, 1).raw(new Array(40).fill(0));
}

const Y10S4 = profileFor({ version: 'Y10S4_01', code: 9429324, containerVersion: 8 });

describe('Y10S4 camera block', () => {
  it('the Y10S4 profile carries CAM_Y10S4; Y11S3 keeps CAM', () => {
    expect(Y10S4.constants?.pawn.camFlags).toBe(CAM_Y10S4);
    expect(camLayout({ profile: Y10S4 })).toBe(CAM_Y10S4);
    expect(camLayout({})).toBe(CAM);
    expect(camLayout({ profile: profileFor({ version: 'Y11S3_Alpha04', code: 10030685 }) })).toBe(CAM);
  });

  it('reads view, second quaternion, zoom, device state, speed, stance and lean (magic header)', () => {
    const q = quatFromYawPitch(0.7, -0.2);
    const q2 = quatFromYawPitch(0.71, -0.2);
    const flags = 0x2 | 0x4 | 0x8 | 0x40 | 0x100000 | 0x8000 | 0x10000;
    const b = prefix()
      .u32(CAM_MAGIC)
      .u32(1)
      .f32(-3.5)
      .u32(flags)
      .f32(...q)
      .f32(...q2)
      .f32(0.9) // zoom
      .u8(0x01, 0x01, 0x0e) // device state: …, recording player, index
      .u64(0xf001328e) // viewed drone
      .f32(-0.74, -0.31) // device yaw / pitch
      .u32(SPEED_MARKER)
      .f32(2.5)
      .u8(1) // stance
      .u8(2) // lean
      .u8(0) // terminator
      .u8(0x20, 0, 0) // empty list trailer
      .bytes();
    const dv = dataView(b);
    const c = parseCameraBlock(b, dv, 6, undefined, CAM_Y10S4);
    expect(c).toMatchObject({ flags, magic: true, zoom: expect.closeTo(0.9, 5), stance: 1, lean: 2 });
    expect(c?.speed).toBeCloseTo(2.5, 5);
    expect(c?.q?.[2]).toBeCloseTo(q[2], 5);
    // the Y11S3 layout does not read it (0x4 and 0x100000 / 0x10000 are not Y11S3 fields)
    expect(parseCameraBlock(b, dv, 6)).toBeNull();
  });

  it('finds a block without the magic header (shifted f32 fields, speed, `10 00` trailer)', () => {
    const b = prefix()
      .raw(new Array(12).fill(0))
      .u32(0x100180)
      .f32(0.2173, 2.443)
      .u32(SPEED_MARKER)
      .f32(2.439)
      .u8(0)
      .u8(0x10, 0)
      .bytes();
    const c = parseCameraBlock(b, dataView(b), 6, undefined, CAM_Y10S4);
    expect(c).toMatchObject({ flags: 0x100180, magic: false });
    expect(c?.speed).toBeCloseTo(2.439, 3);
  });

  it('reads the 0x80000 list and the `20 n` trailer with 65-byte entries', () => {
    const q = quatFromYawPitch(-2, 0.3);
    const b = prefix()
      .u32(CAM_MAGIC)
      .u32(1)
      .f32(1)
      .u32(0x2 | 0x80000 | 0x100000)
      .f32(...q)
      .u32(2)
      .u32(0xdb16a235)
      .f32(50)
      .u32(0xdb16a235)
      .f32(50)
      .u32(SPEED_MARKER)
      .f32(0)
      .u8(0)
      .u8(0x20)
      .u16(2)
      .raw(new Array(130).fill(7))
      .bytes();
    const dv = dataView(b);
    const c = parseCameraBlock(b, dv, 6, undefined, CAM_Y10S4);
    expect(c?.q?.[3]).toBeCloseTo(q[3], 5);
    expect(c?.speed).toBe(0);
    const at = b.length - 133;
    expect(trailerLength(b, at, CAM_Y10S4)).toBe(133);
    // a list trailer whose size does not match its count, and any list trailer under Y11S3, is not one
    expect(trailerLength(b.subarray(0, b.length - 1), at, CAM_Y10S4)).toBe(0);
    expect(trailerLength(b, at)).toBe(0);
  });

  it('a header-only block followed by the list trailer is an empty block', () => {
    const b = prefix().u32(CAM_MAGIC).u32(1).f32(-3).u8(0x20, 0, 0).bytes();
    expect(parseCameraBlock(b, dataView(b), 6, undefined, CAM_Y10S4)).toMatchObject({
      flags: 0,
      magic: true,
    });
  });
});
