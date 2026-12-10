# `.rec` replay format (Siege X, Y11S3 — `version` = `Y11S3_Alpha04`, `code` 10030685 / 10048442)

Verified read-only on 57 files from 30 matches in
`C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege\MatchReplay\`.
Every byte up to EOF parses structurally. All integers little-endian. Offsets in the worked example are for
`Match-2026-11-26_21-21-48-3440-R01.rec` (10,202,782 B).

The implemented container reader lives in `packages/rec-parser/src/core/container.ts`; use it, don't re-parse.

**Y11S4** (`Y11S4_Alpha05`, build 10050079) keeps this layout except for the possession bits (§3), one byte in
the destructible hit header (§2.4) and localised feed messages (§4.1): see [rec-y11s4.md](rec-y11s4.md).

## 1. Container

### 1.1 Fixed prefix + key/value header (uncompressed)

```
0x00  char[8]  "dissect\0"
0x08  u32      8                 container version (all files)
0x0C  u64      7 + "UNKNOWN"     u64-length-prefixed string (constant)
0x1B  u32      0
0x1F  u32      lastFrameIndex    (= nFrames-1)
0x23  u32      nKV               (117 for 10 players; 108/109 when a player is missing)
0x27  u32      0
0x2B  nKV × { u64 keyLen, key, u64 valLen, val }   UTF-8, no terminator
```

- Key order: 5 player blocks, then match fields, then the other 5 player blocks, then `teamscore0`, `teamscore1`, `endtime`.
- Player block keys: `playerid` (u64 session id), `profileid` (Ubisoft UUID), `playername`, `team` (0/1), `heroname` (uid of the operator _name record_ in `datapc64.forge`, see characters.md), `alliance` (3/4), `roleimage` (UI icon uid), `rolename` (operator display name at round end, e.g. `THORN`, `SOLID SNAKE`), `roleportrait` (portrait uid).
- Match keys: `version`, `code`, `datetime` (local `YYYY-MM-DD-HH-mm-ss`), `matchtype` (2 = Ranked), `worldid` (= map World resource uid), `recordingplayerid`, `recordingprofileid`, `additionaltags`, `gamemodeid` (327933806 = Bomb), `roundspermatch`, `roundspermatchovertime`, `roundnumber` (0-based), `overtimeroundnumber`, `teamname0/1`, `startingteamscore0/1`, `gmsetting` (×3, duplicate key), `maxnbplayersperteam`, `playlistcategory`, `id` (match UUID), `starttime`/`endtime` (Unix epoch ms UTC), `teamscore0/1`, `matchresult` (only final-round files; values 1, 2, 7).
- `rolename` is the operator at the END of the round (a prep-phase swap changes it).
- r6-dissect reads each length as "u8 + 7 zero bytes" — same thing as a u64. Its header loop stops at `teamscore1` and drops the last player block; we read all nKV entries.

### 1.2 Tables after the KV header (uncompressed)

```
u32 A, u32 B                      unknown (e.g. 6115112, 7647473)
u32 nFrames
nFrames × { u32 index(=i), f64 seconds }     monotonic; last ≈ (endtime-starttime)/1000; median 3.6 ms apart
12 bytes                          observed all zero
u32 nStreams (10 or 11)
nStreams × 25 B StreamInfo { u32 h1, u32 h2, u32 typeId(h0), u32 x, u32 lastFrame, u8 0, u32 streamId }
u32 nStreams
nStreams × 36 B Locator    { u32 streamId, u64 fileOffset, u64 size, u64 size(dup), u32 0, i32 -1 }
-- static stream blobs at Locator.fileOffset --
u32 1, u64 0, u32 frameStreamId, u32 1
36 B Locator for the frame stream { id, u64 off, u64 size, u64 size, u32 0, u32 0 }
-- frame stream blob, runs exactly to EOF --
```
Example: KV end 0x10F2, frame table 0x10FE, StreamInfo count 0xA2EFA, Locator count 0xA2FF8, first static blob 0xA3164, frame-stream descriptor 0xA68E0, frame blob 0xA6918, EOF 0x9BAE9E.
Stream ids are a session-wide counter — identify channels by `typeId`, which is stable across matches.
The game's `DissectTmp\P<pid>_<n>_…_{StreamInfo,StaticData,FrameDataStream}.tmprec` are the in-progress parts; ignore that folder.

### 1.3 Blob / chunk format

- Blob = `u32 1`, then chunks back to back: `"200VRPMC"` (8 B, "CMPRV002" reversed), `u32 rawLen`, `u32 zLen`, one standalone zstd frame (`28 B5 2F FD`; single segment, no checksum, no dictionary). Decompressed chunks ≤ 512 KiB.
- A static blob decompresses to `u64 payloadLen` + payload.
- The frame blob is 60–180 chunks, ~30–90 MB decompressed (`node:zlib.zstdDecompressSync` ~95 ms for 86.6 MB; `Bun.zstdDecompressSync` also works; `fzstd` is the pure-JS fallback).

### 1.4 Decompressed frame stream

```
u32 firstFrame(0), u32 lastFrame, u32 nSections, u32 0
per section: 33 B header { u32 typeId(h0), u32 h1, u32 h2, u8 0, u32 count(=nRecords+1), u32 0, u32 x, u64 0 }
             records { u32 frameIndex, u32 len, u32 0, payload[len] } …
             terminator record: frameIndex = lastFrame, len = 0
```
Sections appear in streamId order (varies per file); each channel's data is contiguous. Record time = `frameTime[frameIndex]`. Only ~21 % of frames are referenced.

### 1.5 Channels (typeId = h0, stable)

| typeId                             | Content                                                                                                                                                | Size / ~200 s round                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `E3C4A520`                         | Entity replication: pawns (feet pos, body quat, camera block, IK targets), drones, gadgets, Black Eye, destruction (§2.4)                              | 30–70 MB, ~6000 records at ~28.6 Hz |
| `0BDD8FA9`                         | Game-state property tree: players, operators, round clock, kill feed, defuser, site, scoreboard, ammo, messages                                        | 0.4–0.9 MB (+ ~46 KB static)        |
| `D354FE63`                         | Sound-engine replication: posted events, emitter positions / orientations, switches, RTPCs (§5; `CHANNEL.health` in code, but health is in `0BDD8FA9`) | 3–8 MB                              |
| `35C4A4AC`                         | Possession: header playerid → controlled pawn / viewed drone / camera                                                                                  | 20–150 KB                           |
| `3D6AEEF5`                         | FX instances: creates {u64 fx resource, u64 target, u32 handle …}, params, positions, rotations, removes (§5.1)                                        | ~1 MB                               |
| `832DE4EE`                         | Probably loadouts (weapon hash `0x516BCE2C` + playerid)                                                                                                | 1–3 KB                              |
| `6F97875F`                         | Surface decals: bullet impacts, blood, others (unit 04, `channels/misc`)                                                                               | ~50 KB                              |
| `C1C2B926`                         | Position + playerid records (pings?)                                                                                                                   | ~2 KB                               |
| `1C78F6E3`, `67425EBE`, `F43A4E01` | Tiny / empty                                                                                                                                           | —                                   |

## 2. Entity channel `E3C4A520`

Record payload:

```
u16 nEntities
n × { u64 entityId (0x00000000F0xxxxxx), u32 len, payload[len] }
payload: u32 class (0xFE857360 = update, 0xFE857361 = spawn/full)
         u16 mask   (0x10 and 0x20 always set; 0x08 = camera/control block at the END of the record)
         if ((mask & 0x180) == 0x180): f32 x, y, z, pad        at +6   (feet/root, world, metres, Z up)
         if ((mask & 0x280) == 0x280): f32 qx, qy, qz, qw      at +6, or +22 when a position is present (body facing)
         … IK entries … camera block …
```
28 payloads per round are < 6 bytes — skip them. Common pawn masks: `3b8`, `1b0`, `630`, `1b8`, `438`, `2b8`. Full updates 950–1990 B.
Validation: 224,933 position samples 99.996 % plausible; 150,061 rotations 99.989 % unit-norm. 10 pawn entities per round (9 if a player is missing). Defender pawns exist from t=0, attacker pawns appear at ~42–43 s (prep end). Positions are sent only when they change — hold last value. Dead pawns stop and disappear 3–4 s after the kill.
Conventions: metres, Z up (Villa 2F z≈14.6, Clubhouse floors e.g. 31.30 / 35.70), x/y within ±100 m. Local +Y forward, +X right. Body heading: forward = q·(0,1,0)·q⁻¹; for yaw-only quats `yaw = 2·atan2(qz,qw)` rotates +Y.

### 2.1 IK entries (inside pawn updates)

`[u8 0x0b|0x07][u32 boneHash][u16 id][u64 targetEnt][floats]`

- Feet: `0x58988870` = CRC32("LeftFoot"), `0x9B14362C` = CRC32("RightFoot"): f32 x,y,z (local to root), f32 1.0, quat ×4, f32 1.0. Planted foot z ≈ 0.10 (skeleton bind foot height 0.114). Clear gait cycle (~0.69 s per cycle at 3 m/s).
- Hands: `0xB675F36C` LeftHand, `0x75F94D30` RightHand, each with a u64 target entity (held item). A target change = weapon switch.
- Other hashes seen: `0x6FA387E3 0x6EFB24C4 0x83D81C2B 0x02325860`.
- NOTE: wnc-replay calls these "head"/"chest" bones (`BMA`/`BMB`) — wrong; they are the foot IK targets. Its `inferStance` (from Z) does not work.

### 2.2 Camera / control block (usually the last 33 bytes of a pawn record)

```
u32 0xA5B2F3A5 (bytes A5 F3 B2 A5) | u32 1 | f32 val (≈±90, unknown) | u32 flags
[0x2]      f32 qx, qy, qz, qw     VIEW quaternion = Rz(yaw)·Rx(pitch) (+roll when leaning); pitch + = up
[0x8]      f32 zoom multiplier    1.0 → 0.9 over ~0.25 s (sights); 1.0 → 0.42 together with 0x10 (scopes)
[0x10]     f32 (0.85–1.0, unknown)
[0x40]     f32 (unknown)
[0x80]     f32 (unknown)
[0x200]    variable length, not decoded
[0x40000]  u32 n, n × {u32 0xDB16A235, f32 50.0}
[0x80000]  u32 0xA644FE30, f32 speed (m/s)
[0x4000]   u8 stance  0 stand / 1 crouch / 2 prone    <- written AFTER 0x80000 (not plain bit order)
[0x8000]   u8 lean    0 none / 1 left (+roll) / 2 right (−roll)
u8 00
```
15,300/16,510 blocks (92.7 %) parse exactly to the end; failures are in `0x200`/`0x40000`.
View forward f = q·(0,1,0)·q⁻¹; pitch = asin(f.z), yaw = atan2(−f.x, f.y). Sent only when it changes — hold last value.
**Validation:** kill aim (42 kills / 4 matches, eye 1.6 m above feet, target 1.2 m): angle error p50 2.4°, p75 5.6°, p90 11.7° (88 % < 10°); yaw-only p50 1.1°. Body yaw vs view yaw within 0.5° in 96 %. Roll ≈0 except ~5 % at ±6–7° (lean). Median speed by stance 2.35 / 1.73 / 1.19 m/s.
Eye height (to calibrate, estimates): stand 1.60–1.70 (Head bone 1.641), crouch ~1.10, prone ~0.40; lean offset ~±0.30 m.

### 2.3 Drones / gadgets / cameras

Drones: masks `1c0`/`1e0` (position), `3c0`/`3e0` (position + yaw quat), ~28 Hz. Black Eye: `3c0`/`3e0` in flight then `0x280` full-quat updates. Fixed cams (e.g. `f00cea9a`) mostly send `0x420` (no pose) — position must come from map data or spawn records. Gadget spawn counters (research note from sound agent: 142 thrown/placed, 146 deployed, 98/266 projectile), flags `0x0380/0x07C0/0x3FC0`. Same position rule is 95.6 % plausible on non-pawn entities.

Device frames and views (unit 128, measured on 148 rounds of 7 built maps; [units/128-device-cameras.md](../units/128-device-cameras.md)):

- **Map security cameras** (`725A7F58`, uid 0): the position is the mount point on the ceiling; on every built map the map's camera prop (meshes `22439858489` / `22439858518`, a dome reaching 0.115 / 0.215 m down) sits at exactly that position with the same rotation. The view is mount × Rz(yaw) · Rx(pitch) from possession `0x1000`: 0 % of forward rays blocked, against 32 % with the pitch flipped and 50 % in the world frame. Each map also has one camera entity with an identity rotation and no prop that nobody views (a placeholder).
- **Black Eye** (`725A7F58+B2133B51+16F69084`): device +Z points out of the surface it sticks to (the surface is 0.05 m along −Z). The look angles are gravity-levelled, not mount-relative: rest direction = +Z, yaw adds to the heading of +Z (on floors and ceilings, of −Y), pitch adds to its elevation (walls look down with negative pitch, ceilings sit at +57..+77°, a floor at −90°). 6 % of forward rays blocked within 1 m over 3899 samples, against 86 % for the device quaternion.
- **Placed gadget cameras** (Bulletproof Camera, Evil Eye, …): the same gimbal as Black Eye (0–9 % blocked against 7–93 % mount-relative).
- **Drones**: the origin is 0.067 m above the floor (median); the quaternion is yaw only. Look angles exist in 10–30 % of drone viewing spans (yaw ±45°, pitch −35..+20°). Unit 152: look samples come only while the drone is parked. In 166 drone spans with look samples (30 rounds), the body sent 634 pose samples, and none moved or turned it, against 140,044 pose samples in the 1122 spans without look samples. The look yaw starts near 0, stays within ±90° and carries over between spans: it pans the camera on the parked body (view yaw = body yaw + look yaw).
- Viewing spans resolve to a device track in nearly every round, and switching between cameras leaves no gap (median 0 s). There is no zoom or FOV field for device views.

### 2.4 Destruction: the destructible component (unit 33)

**Update framing.** The "u16 mask" of §2 is really `u8 compMask` at +4 and, when component `0x80` (transform) is set, `u8 propMask` at +5. Component bits follow the entity's spawn tag list: tag _i_ owns bit `0x80 >> (1 + i)`. Component data follows in descending bit order. Transform props: `0x01` pos (16 B: xyz + pad), `0x02` rot (16 B quat), `0x04` (1 B), `0x08` (2 B), `0x10` (1 B). `(mask & 0x180) == 0x180` is "transform with position".

**Who carries it.** Spawn tag `0x351CA56E` (named "barricade" in `devices/classify.ts`) is the generic _destructible_ tag:

- **Map breakables** (soft walls and their layers, stud frames, floors, hatches, trims, props, glass, windows) are replicated only once first damaged. They are map spawns (`0xFE857362`) whose **entity id is the map entity uid** of the breakable (27,267 / 27,353 = 99.7 % of hit targets resolve to a forge breakable). Tag list `[351CA56E]`, so the destructible bit is `0x40`. The spawn pos/quat equals the forge entity matrix (26,086 / 26,094 within 1 cm).
- **Barricades and other destructible gadgets** are dynamic spawns with tags `[9A86604C deployable, 351CA56E, …]`, so the destructible bit is `0x20`. They are pooled at z = −100 and placed by transform updates. Tag sets seen (57 rounds):

  | Tags                                         | Lives |
  | -------------------------------------------- | ----- |
  | `[9A86604C,351CA56E]` (barricades)           | 1634  |
  | `+23A2C6C1`                                  | 79    |
  | `+23A2C6C1,85637E76`                         | 4     |
  | `+B2133B51,23A2C6C1,85637E76` (Osa's shield) | 5     |
  | `[351CA56E(,23A2C6C1)]`                      | 18    |

- **Reinforcements** (`[9A86604C]`, `[9A86604C,B2133B51]`) have **no** destructible component.

**Deployable component** (tag `9A86604C`, before the destructible one):

- `u8 fieldMask` with bits `0x01`, `0x02`, `0x04`.
- One value per set bit, each a u64 (`0x04` looks like a map uid, e.g. `5ECEA247AD`).
- Exception: in full updates (prop mask `0x1F`) the lowest set field is a compact 3-byte value (`cf 00 02`, `ce 00 00`, `d1 00 00` …).

**Destructible component** = `u32 count`, then `count` elements:

```
u8 0xFE                                  destroyed (1 byte; FE sits in chronological order inside the list)
u8 state (0..3) + 108-byte hit + n × 40-byte entries (object-local frame):
  +0   f32[3] origin, f32 1.0            trace start (~1 m before the surface for shots; impact for melee)
  +16  f32[3] dir, f32 0                 direction of travel (zero for pellets / explosions)
  +32  u64 instigator                    pawn / projectile / gadget entity (0 = none)
  +40  u64 0
  +48  u64 damage resource               forge kind 0x92712E48 (see below)
  +56  i32 k                             per-player shooter id (-1 = none); stable within a round
  +60  u16 a, +62 u16 b                  65535/65535 = none; b has a 0x8000 flag
  +64  f32[9] basis                      3x3 (identity for bullets)
  +100 i32 x                             -1 mostly; 0..4
  +104 u32 n
  +108 n × { f32[3] point, f32 w, f32[3] normal, f32 0, i32 idx, f32 strength }
```

- World = object pos + rotate(object quat, local). Barricades use their current placed transform.
- **States:**
  - 0 = server hit without weapon (melee, explosions, level pre-damage);
  - 1 = server weapon hit;
  - 2 = the recording client's prediction; it is always followed by state 3 with identical bytes.
- Updates carry only the elements since the previous update (re-sends exist). A hit is identified by its bytes without the state byte. The history is the ordered set of unique hits plus the first `FE`.
- **Entries are impact points:** one per pellet for shotguns, and one per face or piece crossed for a bullet, with `strength` 1 → 0.5 → 0.25 → 0.125.
- **Entry `idx` on pre-fractured objects is a 1-based piece index:** piece _k_ = forge `fragments[k−1]`.
  - 635 / 635 resolvable entries lie inside that fragment's bounds; a 0-based reading gives 74 / 577.
  - `idx` 0 means none. On runtime-cut surfaces `idx` is −1 / 0 / 1024.
  - 3.7 % of piece references exceed the forge fragment count (396 / 1239 fractured objects). Their points lie outside the known geometry, so forge lists fewer pieces than the game uses for those objects.

**Damage resources** (forge kind `0x92712E48`, 228 B; 292 / 534 B for a few). The u32 at payload `+0x10` is a category, and the f32 pair at `+0x63` / `+0x67` is the destruction radius. All 76 uids seen resolve; the table is in `@r6/game-data` `damageByUid`.

| Category                                         | Meaning (inferred from users)                  | Radius (m)                             |
| ------------------------------------------------ | ---------------------------------------------- | -------------------------------------- |
| 0                                                | bullets                                        | 0.007–0.011                            |
| 1 / 2 / 3                                        | shotgun slug, blast / pellets                  | 0.01–0.025; 0.4 for the "breach" blast |
| 4 / 5 / 6 / 7 / 12 / 16 / 18 / 23 / 27 / 36 / 37 | explosions                                     | 0.08–2.3                               |
| 9                                                | breach charges, impact grenades, Ram, Thermite | 0–3                                    |
| 10                                               | unidentified (every operator, close range)     | 0.17                                   |
| 11                                               | Sledge's hammer                                | 0.95                                   |
| 13                                               | debris                                         | 0                                      |
| 15 / 24 / 25 / 26 / 29                           | Hibana / Kali / Oryx / Ace / Maverick          | 0.1–1.5                                |
| 17 / 28 / 32 / 33 / 34                           | other gadgets                                  | 0.01–0.5                               |
| 22                                               | **melee**                                      | 0.433                                  |

**Validation (unit 33)** covers 30 matches, first and last rounds, 57 rounds. Every count below is over those 57 rounds, and the 0 parse failures are out of every destructible update in them.

| Check                                          | Result                                                     |
| ---------------------------------------------- | ---------------------------------------------------------- |
| Hit records                                    | 31,077 unique hits (p50 533 / round)                       |
| Map-object breaks (`FE`)                       | 1,337                                                      |
| Barricade / gadget breaks                      | 285                                                        |
| Parse failures                                 | 0                                                          |
| Holes within target bounds (grown by radius)   | 96.2 %                                                     |
| Holes inside bounds within 2 cm                | 90 %                                                       |
| Hits with an instigator attributed to a player | 95.9 % (pawn 90.2 %, device owner 5.3 %, shooter id 0.4 %) |
| Hits before their object is replicated         | 0                                                          |

- **Unresolved targets:** 86 events on 24 Outback objects whose uids are not among forge's collected world entities.
- **Level pre-damage:** hits at t ≈ 0.04 with no instigator. They are identical across the rounds of a map (e.g. 75/75, 124/122), so they come from level design and are not shots.

### 2.5 Melee (unit 43)

A melee swing leaves a trace in the replay only through what it hit:

| Swing outcome                          | Recorded as                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| Hits a destructible (wall, barricade…) | category-22 hits in the destructible component (§2.4), instigator = the swinger's pawn     |
| Kills a player                         | kill-feed entry with weapon hash `3099101909` (§4.1) plus an hp drop with no shooter       |
| Hits a player without killing          | only the victim's hp drop (property tree, `channels/health`); the attacker is not recorded |
| Misses, or hits indestructible surface | nothing                                                                                    |

One swing's hits usually arrive within 0.05 s. A swing that cuts neighbouring cells of a soft wall can replicate them up to 0.38 s apart, and the same wall gives the same pattern in different matches. Consecutive swings by one player are at least 0.66 s apart. The parser therefore merges a player's melee hits within 0.45 s of the swing's first hit (`MELEE_MERGE_S`).

**Searched without a result**: 272 swing windows (−0.6 … +0.3 s around labelled swings) against 1,144 control windows (the same player 1.5–4 s away), over 57 rounds. Every feature that is more frequent in swing windows is explained by the hit itself, by standing still or by aim. The sources searched:

- the pawn payload: every u32 at every offset, the 722-byte anim block per offset and value, the IK chains, the camera flags, and the component mask bits;
- the weapon entities and every other entity whose payload names the swinger (only destructibles do);
- the property tree, as token keys and small values, also for the recording player's own 28 swings;
- `D354FE63` events, params and sections, keyed by the swinger's entities or by any entity;
- `3D6AEEF5` FX creates (only the destruction debris FX of the hit);
- `6F97875F` decals and the `35C4A4AC` possession records.

Hit-indicator nodes (`86BA476F` children, §5.2) carry no damage type, and the one measured melee kill has none.

### 2.6 Rappel (unit 127)

There is no rappel flag. A pawn on a rope is told by its **body quaternion**, which is yaw-only everywhere else.
On the rope the game turns the pawn frame onto the wall:

| Stance               | Body forward (+Y)  | Body up (+Z)        | Measured `up.z` / `fwd.z` |
| -------------------- | ------------------ | ------------------- | ------------------------- |
| Upright (not on one) | horizontal, facing | world up            | 1 / 0                     |
| Seated (feet first)  | world up           | out of the wall (n) | ≈ 0 / +1                  |
| Aussie (head down)   | world down         | out of the wall (n) | ≈ 0 / −1                  |

- **Attach and detach** are 0.15–0.2 s ramps of the tilt: the seated attach pitches the body back (forward
  turns from the wall to up), the Aussie entry from an edge pitches it forward (forward turns from the drop to
  down). The rotation is replicated on change only, so it holds while the player hangs still.
- **Stance changes** happen on the rope without passing upright: the frame turns 180° about the wall normal
  in ≈ 0.35 s, and the up vector stays horizontal. A seated → Aussie → seated sequence is one span.
- **Root position**: the pawn root hangs in the wall plane, below the hook. The foot IK targets (§2.1) are
  root-local in the tilted body frame, ≈ (−0.35, −0.9, 0): on the wall, 0.9 m below the root. While the
  attach and detach play, the IK component's field byte changes from 06 to 04 / 05 and its entries switch
  to hashes `0x6FA387E3` / `0xFB24C4BB` with tag `0x0b` and a target entity that has no updates of its own.
- **Speeds on the rope** (every 0.1 s of 26,395 samples, a third of the corpus): vertical 63 % near 0,
  climbing peaks at 2.5–3 m/s with a shoulder at 1.5–2 m/s; descent spreads to −8 m/s (fast descent);
  sideways 1–3 m/s.

**Corpus** (314 rounds decoded with the Y10S4, Y11S3 and Y11S4 profiles, Y11S1 included): 911 spans, all on attacker
operators, 126 with an Aussie phase, 17 still tilted when the track ends (death or round end on the rope). The
decoder (`channels/entities/rappel.ts`) calls a sample tilted when `up.z < 0.5`, takes the stance from the
sign of `fwd.z` with a ±0.3 hysteresis, and the wall normal from the mean horizontal up vector of the fully
tilted samples (`PlayerTrack.rappel`). Confidence: high; no false positive was seen (no defender, no
non-rope tilt).

**Rope entities** (templates the same on Y10S4, Y11S3 and Y11S4). Each attacker gets two entities at the
end of the prep phase, pooled at z = −100 until used:

- **Hook**, spawn payload holding the u64 template `0x5A23121FFD` (at ≈ +58): position updates
  (`mask & 0x180 == 0x180`, +6) on the edge above the attach point, then rotation-only updates
  (q ≈ (0.38, −0.02, −0.05, 0.92)); it slides along the edge with the player (x 51.6 → 52.2 on Villa R07),
  and its x, y equal the pawn's on the rope.
- **Rope**, template `0x5A2312A2FC`: placed once at the anchor, then component `0x40` updates
  `40 u32 n, n × {f32 x, y, z, w}` with alternating top (w = 1, near the anchor) and bottom (w = 3, ≈ 0.65 m
  out of the wall at the pawn's height) points: the rope's simulated end points, several per frame.

The decoder matches a span to the hook with a sample (or the one held) within 2 s of the span's start closest
to the pawn horizontally, within 1.5 m. 905 of 911 corpus spans get a hook. The other 6 are one Y10S4 player
whose hook kept its first position while its later ropes were placed elsewhere (its rope entity still moved:
the rope's top points would place them), and one 0.9 s span.

## 3. Possession `35C4A4AC`

Y11S4 moved the bits (`index` and `view type` are gone, every higher bit is two places lower): [rec-y11s4.md](rec-y11s4.md) §1.

Static = `u64 len, u8 count`; records = `u8 count; count × {u64 playerId, u16 flags, fields in ascending bit order}`. Initial copy begins `u64 0xc6, u8 9`.

| Bit                                                                                                                                                                 | Payload            | Meaning                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------- |
| `0x08`                                                                                                                                                              | u8                 | slot                                                                          |
| `0x10`                                                                                                                                                              | u8                 | team                                                                          |
| `0x20`                                                                                                                                                              | u8                 | 0x01 recording player, 0xff others                                            |
| `0x40`                                                                                                                                                              | u8                 | index                                                                         |
| `0x80`                                                                                                                                                              | u8                 | view type                                                                     |
| `0x100`                                                                                                                                                             | u64                | drone/camera being viewed (0 = none)                                          |
| `0x400`                                                                                                                                                             | u64                | the player's body (pawn) entity; 0 after death; set for attackers at prep end |
| `0x1000`                                                                                                                                                            | f32 yaw, f32 pitch | radians; yaw ±1.57, pitch −1.44..0.49 (camera look angles, §2.3)              |
| `0x01`, `0x02`                                                                                                                                                      | none               | —                                                                             |
| 1592/1604 records parse exactly; failures are entries with flags `0x2001`. Dead players view entities like `66ded60957` (world cameras).                            |
| Robust fallback for pawn↔player: find each pawn id's 8 bytes in possession records and assign to the nearest preceding header playerid (10/10 correct on 3 rounds). |

## 4. Property tree `0BDD8FA9`

Tokens (tokenizer implemented in `core/propertyTree.ts`):

- `0x22 [u32 hash][u8 type][val]` property (type 1 = u8, 4 = u32/f32, 8 = u64; strings: `[u8 len][bytes]` — r6-dissect's "skip 1")
- `0x23 [u64 ent][u32 hash][u8 type][val]` entity property
- `0x26 [u32 hash][u32 index][value]` array element
- `0x1a [u32 hash][u64 ent]` declares a node
- `0x18 [u64 ent][u32 hash][u32 size]` starts a block
- `0x1b [u64 parent][u32 hash][u64 child]` links nodes
- `0x1e`, `0x21` not decoded
  Known hashes: weapon node `0x1a 0xD67FD11E`; magazine `0xDE96CA77`; reserve `0x29C80A40`; loaded ammo `0x3E6D5B6D`; player id field `0xC845D4EE` (player entities `f0039bxx`); links `0xBCACE5ED` player→inventory, `0x29AA7AA5` inventory→item; owner `0x0AD3AA3E`; round time ms `0x6C463718`.

### 4.1 r6-dissect markers (still valid in Y11S3)

| Marker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Meaning                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `22 07 94 9B DC`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Player name (static snapshot only)                                          |
| `22 A9 26 0B E4 08 <u64>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Operator id at round start; later updates = operator swaps                  |
| `1F 07 EF C9 04 <u32>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Round clock seconds: prep counts 44→0, action 179→0 (gap > 5 s = new phase) |
| `18 37 46 6C 04 <u32 ms>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Millisecond round countdown (precedes ammo records)                         |
| `22 A9 C8 58 D9`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Defuser timer string (planting / disabling / planted_idle ticks)            |
| `AF 98 99 CA`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Spawn/site string; sites contain `<br/>` and are localised                  |
| `EC DA 4F 80` / `4D 73 7F 9E` / `1C D2 B1 9D`                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Scoreboard score / assists / kills                                          |
| `59 34 E5 8B 04`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Kill-feed / feedback entry                                                  |
| `77 CA 96 DE`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Ammo record                                                                 |
| Kill feed: after `59 34 E5 8B 04`, skip 38 bytes, read u8; if 0 the next bytes are `22 D9 13 3C BA` + killer name, then 15 bytes, victim name, then 56 bytes, then the headshot byte. The skips are fixed-size TLVs: `0x70DE98C1` (4 B), `0x700F19AC` = victim name, then `0x507B2E78`, `0xD13DA88D`, `0x3187B853`, `0x0B64ADA5`, `0x37BF3E90`, `0x4EA45BC3` = headshot, `0x65DD6CF8` = weapon hash (u64). 5/5 kills in R01, 8–14 in other rounds. Duplicates exist — de-duplicate per (killer, victim). |
| Feedback messages (e.g. "X has found the bombs") = element 0 of array `0x790009E3`.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Old `40 F2 15 04` and `33 D8 3D 4F 23` markers are only in the static snapshot.                                                                                                                                                                                                                                                                                                                                                                                                                          |

### 4.2 Shots / ammo (drives gunshot sounds)

Ammo record `77 CA 96 DE`: magazine field `0x29C80A40`/`0xDE96CA77` decrementing; each record preceded by `18 37 46 6C 04 <u32 ms>` (millisecond countdown, e.g. 3767 → 3699 → 3630 → 3552). 1 ms timestamps on 42 % of records; carry forward otherwise. Gap p10/p50/p90 = 35/71/732 ms. Decrement size 1 in ~80 % (multi-round updates: spread at weapon cadence). R04 of `Match-2026-11-25_20-06-26-22976` has 628 shots in total. Reload = magazine goes up (45–60 per round). Weapon entity→player mapping needs the tree links (§4).

## 5. Sound `D354FE63` (named "health" in code)

Entries `0x4171D3C3`, keyed by values that look like memory addresses (the early reading; layout below).

Unit 33: records are `u16 section mask`, then per set bit `u16 n` + n entries. Sizes per bit: 0 = 58 B + optional parameters when the flag byte at +56 is 1 (a post-event: game-object key, event value, playing id, kind 10/4/0); 1 = 24 B (key + position); 2 = 24 B (key + orientation); 3 = 16 B (key, switch group, state); 4 = 16 B (key, RTPC hash, f32 value); 7 = 12 B. So this is sound-engine (Wwise-like) replication. DBNO not found yet (candidates: this channel, or the animation-state list on per-player entities like `f00cdd8a`). A damage rate of ~0.133 per bullet was observed by one fork ("healthEvents"). Health and DBNO are in the property tree instead (unit 04, `channels/health`).

**Exact layout (unit 43)**: 294,993 of 297,016 records (99.3 %) parse to their exact length over 57 rounds. Sections come in ascending bit order.

```
u16 mask; per set bit: u16 n, n entries
bit 0  event, 58 B:
  +0  u64 key (game object)       +8  u32 0
  +12 u64 a                       +20 u64 b
  +28 u64 key & ~0xff             +36 u16
  +38 u16 seq                     +40 u64 entity
  +48 u32 kind (10 / 4 / 0 / 1 / 9)   +52 u32 (0 / 3)
  +56 u8 flag                     +57 u8 type
  flag 1, type ≠ 0xff → params follow:
    38 B { u32 event id, u32 0, f32 (100 / FLT_MAX …), u32 (4 / 0), f32, u8, u8, u64, u64 }
    another param while the next two bytes are 01 <type ∈ {0, 1, 0d, 0e, 0f}>
    a single 00 terminator, when present
  flag 1, type 0xff → the event is 57 B (no params)
bit 1  24 B {u64 key, f32 x, y, z, u32 0}       position
bit 2  24 B {u64 key, f32[3] direction, u32}    orientation
bit 3  16 B {u64 key, u32 switch group, u32 state}
bit 4  16 B {u64 key, u32 RTPC hash, f32 value}  (e.g. A644FE30 = movement speed)
bit 5  11 B
bit 7  12 B {u64 key, u16, u16}
```

The param event id is the same across rounds. Most param events are keyed by non-pawn objects (weapons, emitters). No event id, switch, RTPC or section entry keyed by the swinger's pawn, weapon or companion entities is enriched near melee swings: the best param id is 0.151 vs 0.128 in control windows, and the best RTPC is speed, 0.699 vs 0.497, a movement confound. The swing sound is not replicated.

### 5.1 FX instances `3D6AEEF5` (unit 43)

Over 10 rounds, 15,936 of 22,382 records parse exactly; the rest carry bit 6 or 7.

```
u8 mask; per set bit, in the order 0, 2, 3, 4, 5, (6, 7), 1: u32 n, n entries
bit 0  create 36 B {u64 fx resource, u64 target entity (0 = world), u32 handle, u32 0, u64 x, u32 y}
bit 2  12 B {u32 handle, u32 hash, u32 value}
bit 3  12 B {u32 handle, u32 param hash, f32 value}     e.g. 77EC438C
bit 4  24 B {u32 handle, u32 300BCC9A, f32 x, y, z, u32}  position (0 for attached / world FX)
bit 5  24 B {u32 handle, u32 hash, f32[4]}               rotation
bit 6, 7  variable length, not decoded
bit 1  remove 7 B {u32 handle, u8, u16}
```

FX resources are stable u64 ids. `4D55E0E9` is created on barricades as they go up; `734A6381`, `3084C833B2` and `5F23EA5D4` (target 0) come with destructible hits. No FX is specific to a swing.

### 5.2 Hit indicator (property tree)

Player ─`3C8A7831`→ component; array `86BA476F` slots [0..2] point to nodes with:

| Field      | Content                                                                       |
| ---------- | ----------------------------------------------------------------------------- |
| `C1406A0D` | f32 hit direction in degrees (entity property, rewritten as the victim turns) |
| `DA242EFC` | 0                                                                             |
| `1850F906` | 1                                                                             |
| `F734528F` | 1, written when a slot is (re)filled                                          |

A new node arrives within ±0.06 s for 663 of 971 shooter-attributed damage events and for 68 of 158 unattributed ones (explosions included). It is a directional damage indicator with no damage type.

## 6. Lookup tables

Maps by `worldid` (from forge package trailers; ✓ = seen in local replays):
446546313105 House · 434715462383 Oregon ✓ · 407193663917 Clubhouse ✓ · 439976373310 Presidential Plane · 454336658645 Yacht · 418126004176 Consulate · 413779563590 Bank · 441408792952 Kanal ✓ · 407558616688 Chalet ✓ · 2697268122 Bartlett U. · 413845419788 Kafe ✓ · 407987100456 Border ✓ · 453996545976 Favela · 423767322185 Skyscraper · 436375283234 Coastline · 430788891316 Theme Park · 454245490351 Tower · 409325881472 Villa ✓ · 398899676157 Fortress ✓ · 441825219764 Outback ✓ · 441842102525 Emerald Plains · 418119057546 Nighthaven Labs ✓ · 417890697769 Lair ✓ · 447445273533 Stadium Alpha · 447442858240 Stadium Bravo · 419965653950 Calypso Casino ✓ (`PVP29_PrivateCasino_MOD`) · 376550097074 TDM `TDM01_MTown` (Close Quarter?).
Operators: r6-dissect `dissect/header.go` table + Solid Snake 444310693746, Noor 456757346397; fall back to header `rolename`; learn id→name from rounds without swaps.
Game mode 327933806 = Bomb; match type 2 = Ranked.

## 7. Prior art (licences)

- redraskal/r6-dissect — Go, **MIT** © 2022 Benjamin Ryan. Last release v0.24.0 (2025-03); no Y11 release; panics on unknown operator ids (#123, #130). Port with attribution.
- Forks (MIT, same notice): ImAAhmad (Y11S3, yaw/pitch — its `readPosition` misreads entity ids), iatinandrei (XYZ+yaw/pitch), prestonwillis10 (health/DBNO/loadouts/weapon per kill, docs), lumina-r6/siege-dissect (HP), nicktstewart (`codex-docs/Y11S2_format_overhaul.md`), defiancer6s-hub, aa-sasha.
- wnc-replay/replay-tool — docs/BINARY_FORMAT.md (facts only; repo has no licence except the MIT `dissect/` folder; two of its claims are wrong, see §2.1). `analysis/names.go` `gameItemNames` (~678 weapon/item hash → name facts).
- Holdi601/3DHeat-Ext-R6 — Python, **MIT**: positions, shots, reloads, gadgets, `sites.json` (79 bomb sites by world id).
