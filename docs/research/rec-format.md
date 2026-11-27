# `.rec` replay format (Siege X, Y11S3 — `version` = `Y11S3_Alpha04`, `code` 10030685 / 10048442)

Verified read-only on 57 files from 30 matches in
`C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege\MatchReplay\`.
Every byte up to EOF parses structurally. All integers little-endian. Offsets in the worked example are for
`Match-2026-11-26_21-21-48-3440-R01.rec` (10,202,782 B).

The implemented container reader lives in `packages/rec-parser/src/core/container.ts`; use it, don't re-parse.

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

| typeId                             | Content                                                                                                         | Size / ~200 s round                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `E3C4A520`                         | Entity replication: pawns (feet pos, body quat, camera block, IK targets), drones, gadgets, Black Eye           | 30–70 MB, ~6000 records at ~28.6 Hz |
| `0BDD8FA9`                         | Game-state property tree: players, operators, round clock, kill feed, defuser, site, scoreboard, ammo, messages | 0.4–0.9 MB (+ ~46 KB static)        |
| `D354FE63`                         | Health (`0x4171D3C3` occurs only here) and other per-entity state                                               | 3–8 MB                              |
| `35C4A4AC`                         | Possession: header playerid → controlled pawn / viewed drone / camera                                           | 20–150 KB                           |
| `3D6AEEF5`                         | Unknown (appears once in some rounds — NOT a shots channel)                                                     | ~1 MB                               |
| `832DE4EE`                         | Probably loadouts (weapon hash `0x516BCE2C` + playerid)                                                         | 1–3 KB                              |
| `6F97875F`                         | Spawned objects with position, scale, asset id (marks/decals?)                                                  | ~50 KB                              |
| `C1C2B926`                         | Position + playerid records (pings?)                                                                            | ~2 KB                               |
| `1C78F6E3`, `67425EBE`, `F43A4E01` | Tiny / empty                                                                                                    | —                                   |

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

## 3. Possession `35C4A4AC`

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
| `0x1000`                                                                                                                                                            | f32 yaw, f32 pitch | radians; yaw ±1.57, pitch −1.44..0.49 (camera look angles)                    |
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

## 5. Health `D354FE63`

Entries `0x4171D3C3`, keyed by values that look like memory addresses. Not decoded. DBNO not found yet (candidates: this channel, or the animation-state list on per-player entities like `f00cdd8a`). A damage rate of ~0.133 per bullet was observed by one fork ("healthEvents").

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
