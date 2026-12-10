//! Per-frame compute kernels of the renderer, for `wasm32-unknown-unknown` with SIMD128 (unit 122,
//! docs/units/122-rust-kernels.md).
//!
//! Each kernel is a port of a TypeScript function that stays the reference:
//!  - `blend_pose`: `sampleBlend` (apps/desktop/src/renderer/src/features/characters/animLoco.ts), the
//!    locomotion clip blend and forward kinematics of one character;
//!  - `cell_world`, `bin_lights`, `pack_clusters`: the cell transform, the binning loop and the header / index
//!    packing of `LightClusters.build` (engine/lightingClusters.ts).
//!
//! The ports are bit-exact: every floating-point operation is the TS one, in the same order and precision
//! (f64, with the Float32Array reads widened and the writes rounded to f32 as the typed arrays do), so the
//! results match to the last bit. `Math.hypot` is V8's (normalise by the largest value, Kahan sum), and
//! `Math.max` keeps JS's NaN and signed-zero rules. The vector lanes below run the same IEEE operations per
//! lane, so they do not change a result either.
//!
//! There is no allocator: the TS side lays out every array in linear memory (after `__heap_base`) and passes
//! byte offsets. Nothing here allocates, panics or reads outside the ranges it is given.
#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

/// Version of the exported ABI (bumped when a signature or a layout changes).
#[no_mangle]
pub extern "C" fn kernels_abi() -> u32 {
    1
}

#[inline(always)]
fn sqrt(x: f64) -> f64 {
    f64x2_extract_lane::<0>(f64x2_sqrt(f64x2_splat(x)))
}

#[inline(always)]
fn abs(x: f64) -> f64 {
    f64::from_bits(x.to_bits() & 0x7fff_ffff_ffff_ffff)
}

/// `Math.hypot(x, y, z, w)` as V8 computes it (builtins/math.tq): NaN or ±Infinity first, then the values
/// normalised by the largest one and summed with Kahan compensation.
#[inline(always)]
fn hypot4(v: [f64; 4]) -> f64 {
    let mut a = [0.0f64; 4];
    let mut nan = false;
    let mut max = 0.0f64;
    for i in 0..4 {
        let x = v[i];
        if x != x {
            nan = true;
        } else {
            let ax = abs(x);
            a[i] = ax;
            if ax > max {
                max = ax;
            }
        }
    }
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if nan {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0f64;
    let mut comp = 0.0f64;
    for x in a {
        let n = x / max;
        let summand = n * n - comp;
        let pre = sum + summand;
        comp = (pre - sum) - summand;
        sum = pre;
    }
    sqrt(sum) * max
}

/// `Math.hypot(...) || 1`
#[inline(always)]
fn norm_or_one(v: [f64; 4]) -> f64 {
    let l = hypot4(v);
    if l == 0.0 || l != l {
        1.0
    } else {
        l
    }
}

/// `Math.max(a, b)` per lane: wasm's `f64x2.max` has JS's rules (NaN wins, +0 over −0).
#[inline(always)]
fn js_max2(a: v128, b: v128) -> v128 {
    f64x2_max(a, b)
}

/// `Math.max(a, b)` (scalar, through lane 0).
#[inline(always)]
fn js_max(a: f64, b: f64) -> f64 {
    f64x2_extract_lane::<0>(f64x2_max(f64x2_splat(a), f64x2_splat(b)))
}

#[inline(always)]
fn lanes(v: v128) -> (f64, f64) {
    (f64x2_extract_lane::<0>(v), f64x2_extract_lane::<1>(v))
}

#[inline(always)]
unsafe fn f32_at(p: *const f32, i: usize) -> f64 {
    *p.add(i) as f64
}

// ── character pose: `sampleBlend` ──

/// `locate` of anim.ts: the key interval [i, j] and blend u of `t` (keys ascending; n ≥ 1).
#[inline(always)]
unsafe fn locate(times: *const f32, n: usize, t: f64) -> (usize, usize, f64) {
    if n == 1 || t <= f32_at(times, 0) {
        return (0, 0, 0.0);
    }
    if t >= f32_at(times, n - 1) {
        return (n - 1, n - 1, 0.0);
    }
    let mut lo = 0usize;
    let mut hi = n - 1;
    while hi - lo > 1 {
        let mid = (lo + hi) >> 1;
        if f32_at(times, mid) <= t {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let a = f32_at(times, lo);
    let b = f32_at(times, hi);
    (lo, hi, if b > a { (t - a) / (b - a) } else { 0.0 })
}

/// A track of the TS side's track table: [times offset, key count, values offset, unused] (u32).
#[inline(always)]
unsafe fn track(table: *const u32, k: usize) -> (*const f32, usize, *const f32) {
    let e = table.add(4 * k);
    (
        *e as usize as *const f32,
        *e.add(1) as usize,
        *e.add(2) as usize as *const f32,
    )
}

/// `sampleRotInto`: nlerp between the two keys around `t`, on the shorter arc.
#[inline(always)]
unsafe fn sample_rot(table: *const u32, k: usize, t: f64) -> [f64; 4] {
    let (times, n, v) = track(table, k);
    let (i, j, u) = locate(times, n, t);
    let a = v128_load64_zero(v.add(4 * i) as *const u64); // ax, ay as f32
    let b = v128_load64_zero(v.add(4 * j) as *const u64);
    let a2 = v128_load64_zero(v.add(4 * i + 2) as *const u64); // az, aw
    let b2 = v128_load64_zero(v.add(4 * j + 2) as *const u64);
    let axy = f64x2_promote_low_f32x4(a);
    let azw = f64x2_promote_low_f32x4(a2);
    let mut bxy = f64x2_promote_low_f32x4(b);
    let mut bzw = f64x2_promote_low_f32x4(b2);
    let (ax, ay) = (f64x2_extract_lane::<0>(axy), f64x2_extract_lane::<1>(axy));
    let (az, aw) = (f64x2_extract_lane::<0>(azw), f64x2_extract_lane::<1>(azw));
    let (bx, by) = (f64x2_extract_lane::<0>(bxy), f64x2_extract_lane::<1>(bxy));
    let (bz, bw) = (f64x2_extract_lane::<0>(bzw), f64x2_extract_lane::<1>(bzw));
    if ax * bx + ay * by + az * bz + aw * bw < 0.0 {
        bxy = f64x2_neg(bxy);
        bzw = f64x2_neg(bzw);
    }
    // a + (b − a) · u, per lane
    let uu = f64x2_splat(u);
    let xy = f64x2_add(axy, f64x2_mul(f64x2_sub(bxy, axy), uu));
    let zw = f64x2_add(azw, f64x2_mul(f64x2_sub(bzw, azw), uu));
    let q = [
        f64x2_extract_lane::<0>(xy),
        f64x2_extract_lane::<1>(xy),
        f64x2_extract_lane::<0>(zw),
        f64x2_extract_lane::<1>(zw),
    ];
    let l = f64x2_splat(norm_or_one(q));
    let xy = f64x2_div(xy, l);
    let zw = f64x2_div(zw, l);
    [
        f64x2_extract_lane::<0>(xy),
        f64x2_extract_lane::<1>(xy),
        f64x2_extract_lane::<0>(zw),
        f64x2_extract_lane::<1>(zw),
    ]
}

/// `samplePosInto`: lerp between the two keys around `t`.
#[inline(always)]
unsafe fn sample_pos(table: *const u32, k: usize, t: f64) -> [f64; 3] {
    let (times, n, v) = track(table, k);
    let (i, j, u) = locate(times, n, t);
    let mut o = [0.0f64; 3];
    for c in 0..3 {
        let a = f32_at(v, 3 * i + c);
        o[c] = a + (f32_at(v, 3 * j + c) - a) * u;
    }
    o
}

/// `qmulInto`: a · b
#[inline(always)]
fn qmul(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let [ax, ay, az, aw] = a;
    let [bx, by, bz, bw] = b;
    [
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ]
}

/// `qrotInto`: rotate v by q
#[inline(always)]
fn qrot(q: [f64; 4], vx: f64, vy: f64, vz: f64) -> [f64; 3] {
    let [x, y, z, w] = q;
    let tx = 2.0 * (y * vz - z * vy);
    let ty = 2.0 * (z * vx - x * vz);
    let tz = 2.0 * (x * vy - y * vx);
    [
        vx + w * tx + (y * tz - z * ty),
        vy + w * ty + (z * tx - x * tz),
        vz + w * tz + (x * ty - y * tx),
    ]
}

#[inline(always)]
unsafe fn load4(p: *const f64) -> [f64; 4] {
    [*p, *p.add(1), *p.add(2), *p.add(3)]
}

#[inline(always)]
unsafe fn load3(p: *const f64) -> [f64; 3] {
    [*p, *p.add(1), *p.add(2)]
}

/// `sampleBlend` of animLoco.ts: blend the samples' local rotations (weighted, sign-aligned sum, normalised)
/// and translations (weighted mean) of every bone in `need` (parents first), run FK into `oq` / `op`
/// (model frame, 4 / 3 f64 per bone), and scale and lift the Hips.
///
/// Skeleton: `parent` (i32 per bone, −1 = root), `local_q` / `local_t` (bind-local, f64 × 4 / × 3).
/// Samples: `sf` holds t, w, lift (f64) and `si` the track table, the rotation binding and the position
/// binding (u32 offsets; a binding is the track index per bone, −1 = none) of each of the `ns` samples.
#[no_mangle]
pub unsafe extern "C" fn blend_pose(
    parent: *const i32,
    local_q: *const f64,
    local_t: *const f64,
    need: *const i32,
    m: u32,
    hips: i32,
    sf: *const f64,
    si: *const u32,
    ns: u32,
    ratio: f64,
    oq: *mut f64,
    op: *mut f64,
) {
    let ns = ns as usize;
    let mut wsum = 0.0f64;
    let mut lift = 0.0f64;
    for k in 0..ns {
        let w = *sf.add(3 * k + 1);
        wsum += w;
        lift += w * *sf.add(3 * k + 2);
    }
    if wsum > 0.0 {
        lift /= wsum;
    }
    for ii in 0..m as usize {
        let i = *need.add(ii) as usize;
        let mut q = [0.0f64; 4];
        let mut p = [0.0f64; 3];
        let mut wq = 0.0f64;
        let mut wp = 0.0f64;
        for k in 0..ns {
            let t = *sf.add(3 * k);
            let w = *sf.add(3 * k + 1);
            let table = *si.add(3 * k) as usize as *const u32;
            let rb = *si.add(3 * k + 1) as usize as *const i32;
            let pb = *si.add(3 * k + 2) as usize as *const i32;
            let rt = *rb.add(i);
            let tmp = if rt >= 0 {
                sample_rot(table, rt as usize, t)
            } else {
                load4(local_q.add(4 * i))
            };
            let sgn = if q[0] * tmp[0] + q[1] * tmp[1] + q[2] * tmp[2] + q[3] * tmp[3] < 0.0 {
                -w
            } else {
                w
            };
            for c in 0..4 {
                q[c] += sgn * tmp[c];
            }
            wq += w;
            let pt = *pb.add(i);
            let tp = if pt >= 0 {
                sample_pos(table, pt as usize, t)
            } else {
                load3(local_t.add(3 * i))
            };
            for c in 0..3 {
                p[c] += w * tp[c];
            }
            wp += w;
        }
        if wq <= 0.0 {
            q = load4(local_q.add(4 * i));
            p = load3(local_t.add(3 * i));
        } else {
            let l = norm_or_one(q);
            for c in 0..4 {
                q[c] /= l;
            }
            for c in 0..3 {
                p[c] /= wp;
            }
        }
        let par = *parent.add(i);
        let wo = oq.add(4 * i);
        let po = op.add(3 * i);
        if par < 0 {
            for c in 0..4 {
                *wo.add(c) = q[c];
            }
            for c in 0..3 {
                *po.add(c) = p[c];
            }
        } else {
            let par = par as usize;
            let pq = load4(oq.add(4 * par));
            let r = qmul(pq, q);
            for c in 0..4 {
                *wo.add(c) = r[c];
            }
            let tp = qrot(pq, p[0], p[1], p[2]);
            for c in 0..3 {
                *po.add(c) = *op.add(3 * par + c) + tp[c];
            }
        }
        if i as i32 == hips {
            *po *= ratio;
            *po.add(1) *= ratio;
            *po.add(2) = (*po.add(2) + lift) * ratio;
        }
    }
}

// ── light clusters: `LightClusters.build` ──

/// The cells' centres in the replay frame: `cw[c] = toWorld · cv[c].xyz` (f32 out, f64 maths), for `count`
/// cells; `tw` is the column-major 4 × 4 (f64).
#[no_mangle]
pub unsafe extern "C" fn cell_world(cv: *const f32, cw: *mut f32, tw: *const f64, count: u32) {
    // lanes (x, y) of the output: (t0, t1)·x + (t4, t5)·y + (t8, t9)·z + (t12, t13), as the TS sums them
    let col = |k: usize| f64x2(*tw.add(k), *tw.add(k + 1));
    let (c0, c4, c8, c12) = (col(0), col(4), col(8), col(12));
    let (t2, t6, t10, t14) = (*tw.add(2), *tw.add(6), *tw.add(10), *tw.add(14));
    for c in 0..count as usize {
        let x = f32_at(cv, 4 * c);
        let y = f32_at(cv, 4 * c + 1);
        let z = f32_at(cv, 4 * c + 2);
        let xy = f64x2_add(
            f64x2_add(
                f64x2_add(f64x2_mul(c0, f64x2_splat(x)), f64x2_mul(c4, f64x2_splat(y))),
                f64x2_mul(c8, f64x2_splat(z)),
            ),
            c12,
        );
        let (wx, wy) = lanes(xy);
        *cw.add(3 * c) = wx as f32;
        *cw.add(3 * c + 1) = wy as f32;
        *cw.add(3 * c + 2) = (t2 * x + t6 * y + t10 * z + t14) as f32;
    }
}

/// Values per light in `bin_lights`'s float input: view position (3), range, luminance, influence box min (3)
/// and max (3).
pub const LIGHT_F: usize = 11;
/// Values per light in the int input: tile x0, x1, y0, y1, slice z0, z1, and 1 = skip (not binned).
pub const LIGHT_I: usize = 8;
/// Slots per cell in `slots` / `score`.
pub const SLOTS: usize = 32;

/// The binning loop of `LightClusters.build`: every light's cells (its tile and slice range) whose bounding
/// sphere (`cv`: view centre + radius; `cw`: replay-frame centre) meets the range sphere and the influence
/// box take it, up to `cap` per cell; a full cell swaps its weakest light for a stronger one. Clears
/// `counts` (`clusters` cells) first. Returns the (light, cell) pairs dropped by the cap.
#[no_mangle]
pub unsafe extern "C" fn bin_lights(
    n: u32,
    lf: *const f64,
    li: *const i32,
    cv: *const f32,
    cw: *const f32,
    cluster_x: u32,
    cluster_y: u32,
    clusters: u32,
    cap: u32,
    counts: *mut u8,
    slots: *mut i16,
    score: *mut f32,
) -> u32 {
    for c in 0..clusters as usize {
        *counts.add(c) = 0;
    }
    let cx = cluster_x as usize;
    let cy = cluster_y as usize;
    let cap = cap as usize;
    let mut dropped = 0u32;
    for i in 0..n as usize {
        let ip = li.add(LIGHT_I * i);
        if *ip.add(6) != 0 {
            continue;
        }
        let (tx0, tx1, ty0, ty1, s0, s1) = (
            *ip as usize,
            *ip.add(1) as usize,
            *ip.add(2) as usize,
            *ip.add(3) as usize,
            *ip.add(4) as usize,
            *ip.add(5) as usize,
        );
        let fp = lf.add(LIGHT_F * i);
        let (pz, range, lum) = (*fp.add(2), *fp.add(3), *fp.add(4));
        let pxy = f64x2(*fp, *fp.add(1));
        let bmin_xy = f64x2(*fp.add(5), *fp.add(6));
        let bmax_xy = f64x2(*fp.add(8), *fp.add(9));
        let (bminz, bmaxz) = (*fp.add(7), *fp.add(10));
        let zero = f64x2_splat(0.0);
        for z in s0..=s1 {
            for y in ty0..=ty1 {
                let row = (z * cy + y) * cx;
                for x in tx0..=tx1 {
                    let c = row + x;
                    // the cell's bounding sphere against the range sphere (view space): x, y in lanes
                    let cxy =
                        f64x2_promote_low_f32x4(v128_load64_zero(cv.add(c * 4) as *const u64));
                    let r = f32_at(cv, c * 4 + 3);
                    let dz = f32_at(cv, c * 4 + 2) - pz;
                    let dxy = f64x2_sub(cxy, pxy);
                    let (sx, sy) = lanes(f64x2_mul(dxy, dxy));
                    let d2 = sx + sy + dz * dz;
                    if d2 >= (range + r) * (range + r) {
                        continue;
                    }
                    // and the influence box (replay frame): max(0, min − w, w − max) per axis
                    let wxy =
                        f64x2_promote_low_f32x4(v128_load64_zero(cw.add(c * 3) as *const u64));
                    let wz = f32_at(cw, c * 3 + 2);
                    let oxy = js_max2(
                        js_max2(zero, f64x2_sub(bmin_xy, wxy)),
                        f64x2_sub(wxy, bmax_xy),
                    );
                    let oz = js_max(js_max(0.0, bminz - wz), wz - bmaxz);
                    let (qx, qy) = lanes(f64x2_mul(oxy, oxy));
                    if qx + qy + oz * oz >= r * r {
                        continue;
                    }
                    let sc = lum / js_max(d2, 0.09);
                    let k = *counts.add(c) as usize;
                    let b = c * SLOTS;
                    if k < cap {
                        *slots.add(b + k) = i as i16;
                        *score.add(b + k) = sc as f32;
                        *counts.add(c) = (k + 1) as u8;
                        continue;
                    }
                    // full: the weakest light here makes way for a stronger one
                    dropped += 1;
                    let mut m = 0usize;
                    for j in 1..k {
                        if *score.add(b + j) < *score.add(b + m) {
                            m = j;
                        }
                    }
                    if sc > *score.add(b + m) as f64 {
                        *slots.add(b + m) = i as i16;
                        *score.add(b + m) = sc as f32;
                    }
                }
            }
        }
    }
    dropped
}

/// The headers (two per texel: offset, count) and compact, texel-aligned index lists of `LightClusters.build`
/// (`head` and `idx` are the texture's header and index ranges, f32). Writes clusters used, the largest list
/// and the sum of the list lengths to `stats` (u32 × 3); returns the index slots used.
#[no_mangle]
pub unsafe extern "C" fn pack_clusters(
    clusters: u32,
    counts: *const u8,
    slots: *const i16,
    head: *mut f32,
    idx: *mut f32,
    capacity: u32,
    stats: *mut u32,
) -> u32 {
    let mut off = 0usize;
    let (mut used, mut max_per, mut sum) = (0u32, 0u32, 0u32);
    let capacity = capacity as usize;
    for c in 0..clusters as usize {
        let k = *counts.add(c) as usize;
        let h = (c >> 1) * 4 + (c & 1) * 2;
        if k == 0 || off + k > capacity {
            *head.add(h) = 0.0;
            *head.add(h + 1) = 0.0;
            continue;
        }
        *head.add(h) = off as f32;
        *head.add(h + 1) = k as f32;
        for j in 0..k {
            *idx.add(off + j) = *slots.add(c * SLOTS + j) as f32;
        }
        off += (k + 3) & !3;
        used += 1;
        sum += k as u32;
        if k as u32 > max_per {
            max_per = k as u32;
        }
    }
    *stats = used;
    *stats.add(1) = max_per;
    *stats.add(2) = sum;
    off as u32
}
