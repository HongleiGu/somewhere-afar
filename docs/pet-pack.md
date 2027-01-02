# Pet pack v1

A pet pack is everything a pet looks like: a `manifest.json` plus sprite sheets. Any pack
that passes the checker runs in every client, whoever made it: CharacterForge's 3D route,
hand-drawn frames or pixel art. The app asks for **roles** ("idle", "alert"). The pack
supplies clips for them, and the app stands in for what's missing.

```sh
pnpm pet check <folder>     # errors, stand-ins, emotes, custom clips and triggers; exit 1 on errors
```

The hub serves the pack at `/pet-set/` from `PET_SET_DIR` (on the box, `afar-data/pet-set`). To change the pet, copy a pack there and reload the app.

The design borrows from [VPet-Simulator](https://github.com/LorisYounger/VPet): a few required
animations with the rest optional, start/loop/end, mood variants, random variants, and custom
clips. The file layout is CharacterForge's pet set
(`CharacterForge/docs/pet_set.md`), which is a valid pack as it is.

## The roles

| Role | Required | If missing | Used for |
|---|---|---|---|
| `idle` | **yes** | | Standing, breathing (loop) |
| `walk` | **yes** | | Walking in place while the app slides the sprite at about 31 px/s (loop) |
| `sleep` | **yes** | | Asleep in quiet hours (loop) |
| `dangle` | **yes** | | Held by the cursor, grab anchor (loop) |
| `fall` | **yes** | | Dropped; the app moves it down (loop) |
| `run` | | `walk` | Moving fast, about 140 px/s (loop) |
| `talk` | | `idle` | While the assistant answers (loop) |
| `happy` | | `idle` | Petted, task done (loop; one cycle as an emote) |
| `alert` | | `happy` | A reminder or notice (one-shot) |
| `poke` | | `alert` | Clicked (one-shot) |
| `sit` | | stays standing | Focus time (loop) |
| `sit_down`, `stand_up` | | a cut | Into and out of `sit` |
| `lie_down`, `wake` | | a cut | Into and out of `sleep` |
| `pickup` | | `dangle` | Grabbed, grab anchor (one-shot) |
| `land` | | a cut | Feet hit the floor (one-shot) |

Sit and sleep each come as a start, a loop and an end (`sit_down` → `sit` → `stand_up`). The
start and end are optional: without them the app cuts.

**Emotes** play at random while the pet idles, about once every 45 minutes. They are the clips
tagged `"emote"`. A pack that tags none gets `stretch`, `groom`, `yawn` and `happy`, where
present.

## Clip names

```
<role>[@<mood>][#<n>]      idle   idle@happy   idle#2   walk@worried#3   cheer
```

- **Names** use lowercase `a-z`, `0-9` and `_`.
- **Mood variants** (`@happy`, `@neutral`, `@worried`) play while the pet's mood is in that
  band. The plain clip plays otherwise. A loop switches when the mood changes.
- **Random variants** (`#2`, `#3`, ...) are picked at random each time the role starts.
  Mood comes first, then the variant.
- **Custom clips** are any other name. They play as emotes, through triggers, or through
  another custom clip's `next`.

## manifest.json

```jsonc
{
  "pack": 1,                       // optional; CharacterForge's sets leave it out
  "set": "pet", "character": "blob",
  "fps": 12, "height": 160,        // height: ground to the top of the head, in pixels
  "dirs": ["e", "w", "s"],
  "clips": {
    "idle": {
      "loop": true, "next": null, "frames": 24, "seconds": 2.0,
      "anchor": "ground",          // "grab" for pickup and dangle
      "events": {},                // {name: frame}, e.g. {"notice": 1}
      "tags": [],                  // ["emote"] for an idle emote
      "dirs": {
        "e": { "sheet": "e/idle.png", "frame_size": [165, 172], "columns": 8,
               "ground": [82.5, 167],          // feet: pinned to the floor, the same every frame
               "grab": [[78, 105], ...] }      // scruff, per frame: needed when anchor is "grab"
      }
    },
    "cheer_start": { "loop": false, "next": "cheer", ... },
    "cheer": { "loop": true, ... }
  },
  "triggers": [
    { "on": "todo.completed", "play": "cheer_start" },
    { "on": "click", "play": "spin", "chance": 0.2 },
    { "on": "start", "play": "wave" }
  ]
}
```

- **Sheets:** a grid of `columns` frames per row. Frame `i` is at
  `(i % columns × w, floor(i / columns) × h)`. Frame sizes may differ between clips, so place
  frames by their anchor, never by the corner.
- **Facings:** `e` faces right, `w` left, `s` the user. A clip needs `e` or `w`. The other side
  is drawn mirrored, with its anchors mirrored too. Without `s`, the pet faces sideways
  when it stands still.
- **Length:** `frames` at the pack's `fps`. `seconds` is for people reading the manifest.
- **`next`:** the roles hand over by the pet's state, so the app ignores `next` on them. On a
  custom clip it chains to another custom clip, which plays one cycle if it loops.

## Triggers

`on` is a hub event type (`todo.completed`, `digest.ready`, `job.finished`, `chat.replied` and
the others in `packages/protocol`), or:

| `on` | When |
|---|---|
| `click` | The pet is clicked. A trigger that fires replaces the poke. |
| `drop` | The pet lands after being dropped. |
| `start` | The app starts. |

`chance` (above 0, at most 1) makes a trigger fire only sometimes. The first trigger that
fires wins. Triggered clips play standing only: while the pet sits, sleeps or is held, a
trigger does nothing. Hub events older than a minute, caught up after being offline, don't
trigger anything.

## Making a pack

- **CharacterForge** (3D): `creature new → model → rig → pack --set pet` gives the 20 clips
  of its pet set. See `CharacterForge/docs/pet_set.md`.
- **Hand-drawn or pixel art:** draw the five required clips facing right, lay each out as a
  sheet, and write the manifest. Add roles, moods and custom clips as you go. Run
  `pnpm pet check` after each change.

Use a character of your own. Cherry, the current test pet, is a Honkai: Star Rail character,
so it's only for testing.
