# FMV PPE tracking: RFID reader, apps and API — architecture (v0.2, agreed)

FMV-ULisboa biosecurity: boots now, overalls and lab coats later.
Status: **agreed 2026-12-06; stage 1 built** (`app/`, `firmware/`). **[GUESS]** = assumption.

v0.2 (2026-12-06), after the requirements review: several equipment types, one tag per boot (2 per pair),
weekly assignment to students through a separate student app, rack reader for automatic
check-out/return, hygiene-fail recording, later disinfection/washing records,
an API for other apps, PostgreSQL later, hosting on a faculty HTTPS server, tags locked.

## 0. Decisions (2026-12-06)

- Item codes are free to choose (nothing printed yet): `B-A12`, `O-A12`, `L-C7`. The printed label is the item's identifier.
- Server: the faculty IT crew runs it; Docker available; use the **existing PostgreSQL server**.
- Staff sign-in: dedicated app logins first, then the faculty federated OAuth2.
- Hygiene fail: **photo is mandatory**; a failed item must be cleaned (disinfected/washed) before it can be assigned again.
- Testing host before the faculty server: GitHub Pages (this repository).
- Tags are locked after writing.

## 1. The whole system (target)

```
 Student app (separate, student sign-in)      Other apps / reports
        │ assign "B-A12" (typed or QR)              │
        ▼                                           ▼
 ┌────────────────────────── Faculty server (HTTPS) ─────────────────────────┐
 │  REST API (JSON, OpenAPI docs)  ──►  PostgreSQL                            │
 │  serves the staff web app (PWA)                                           │
 └───────▲──────────────────────────────────────────────▲─────────────────────┘
         │ sync (when online)                             │ tag reads
 ┌───────┴───────────────┐                     ┌──────────┴─────────────────┐
 │ Staff phone app (M53) │  BLE   ┌─────────┐  │ Rack reader (fixed, ~10 m) │
 │ encode / read /       │◄──────►│ Handheld│  │ periodic inventory of the  │
 │ inspect / disinfect   │        │ reader  │  │ boot rack → in/out events  │
 └───────────────────────┘        └─────────┘  └────────────────────────────┘
```

Stages (each one usable on its own):

1. **Staff phone app + handheld reader, data on the phone** (IndexedDB, CSV export).
   Encode tags, read/identify, record hygiene failures. Simulated reader until hardware arrives.
2. **Server**: PostgreSQL + REST API + the same app served from the faculty server;
   the phone app syncs to it. Student app can start using the API (assignments).
3. **Rack reader**: automatic check-out / return from rack presence.
4. **Disinfection (boots) and washing (overalls, coats, faculty laundry)** records.

The data model below is designed for stage 4 from the start, so stage 1 data moves
into PostgreSQL without changes.

## 2. Data model (same in phone storage and PostgreSQL)

| Table | Key fields | Notes |
|---|---|---|
| `item_type` | code (`B`, `O`, `L`), name, pieces_per_item | boots = 2 pieces, overall = 1, lab coat = 1 |
| `item` | id, code (`B-A12`), type, area, number, size, status (active/retired), notes | the thing a student is given: a **pair** of boots, one overall |
| `tag` | epc, tid, item_id, piece (1/2), written_at, locked, active | one physical label; boots have 2 tags per item. TID = chip serial, unique |
| `person` | id, external_id (student/staff number), role | no names needed in this system **[ASK]**; the student app owns accounts |
| `assignment` | item_id, person_id, from, to, source | created by the student app through the API (start of week) |
| `event` | id, time, item_id, piece, kind, source, device, person_id, reason, notes | everything that happens (list below) |
| `device` | id, kind (handheld/rack), name, location, api_key | readers and apps allowed to post |

Event kinds: `tag_written`, `seen` (handheld read), `rack_in`, `rack_out`,
`checkout` (assignment confirmed by the boot leaving the rack), `returned`,
`hygiene_fail` (reason: dirty, wet, damaged, missing piece, other), `hygiene_ok`,
`disinfected`, `washed`, `retired`.

Auto check-out logic (stage 3): the rack reader reports which tags it sees every N minutes.
A pair whose two tags disappear → `rack_out`; if it has an open assignment → `checkout`,
otherwise an **alert** (taken without registering). Tags back in the rack → `rack_in` /
`returned`, and the item is flagged "to inspect" until someone records `hygiene_ok` or
`hygiene_fail`. Only one tag of a pair present → "pair split" alert.

## 3. IDs, QR and what goes on the tag

- Item code = **type letter + area + number**: `B-A12` (boots), `O-A12` (overall), `L-C7` (lab coat).
- QR = item code (or URL prefix + code, as make_tags.py already allows). Both boots of a pair
  share the same QR, as now.
- **EPC (96 bits)**, written by the handheld reader:

| bytes | content | example `B-A12`, right boot |
|---|---|---|
| 0–1 | `F4 D0` marker "FMV item" | F4D0 |
| 2 | format version | 01 |
| 3 | type letter (ASCII) | 42 = B |
| 4 | area letter (ASCII) | 41 = A |
| 5–6 | number (0–65535) | 000C |
| 7 | piece (1, 2; 0 = single) | 02 |
| 8–10 | reserved (0) | 000000 |
| 11 | CRC-8 of bytes 0–10 | xx |

  Readers ignore tags without the marker. The piece byte lets the rack tell "both boots
  present" from "one boot present" without asking the server.
- **Locking**: after write + read-back, the reader sets a 32-bit access password and locks
  EPC and passwords (normal lock, not permanent). The password is derived per tag from its
  TID and a secret key (HMAC), so one leaked tag doesn't unlock the others, and staff can
  re-encode a tag with the key. The key lives in the staff app settings (later on the server),
  never on the tag or in the QR.

## 4. Handheld reader firmware (XIAO ESP32-C3 + YRM100/R200)

- Arduino core + NimBLE, PlatformIO; flashed by USB-C.
- R200 off (EN low) between commands. Commands: info, region EU, power, single/multi poll,
  stop, read memory (EPC/TID), write EPC, set access password, lock.
- **Safe write**: low power (~12 dBm) → inventory → exactly one tag, else refuse → write EPC
  (selected by TID) → write access password → read back → lock → report.
- **Mock build** for a bare XIAO (fake tags) to test BLE before the YRM100 arrives.
- The reader has no secrets: the app sends the access password for each write/lock.

## 5. BLE protocol (Nordic UART Service, one JSON object per line)

App → reader: `info`, `read`, `inv` (ms), `stop`, `pwr` (dBm),
`write` (epc, tid, pwd), `lock` (tid, pwd). Each may carry `"q":n`, echoed in the answer.
Reader → app: `tag` (epc, tid, rssi), `done` (n), `wrote` (ok, step that failed),
`locked`, `err` (m), `btn`, `info`.

## 6. Staff phone app (stage 1)

Web app (plain HTML + JS, no build step), installable, works offline, Portuguese UI.
Served from the faculty server later; for testing before that, from any HTTPS host
(GitHub Pages). Web Bluetooth: Chrome on Android.

Modes:
1. **Connect**: pick the reader, or "Simulated reader".
2. **Identify**: READ → items found, with type, size, piece, last event; or scan a QR.
3. **Encode**: scan QR / type code → choose piece (left/right boot) → place tag → write,
   verify, lock → ✓/✗ with reason. Batch mode following a make_tags.py CSV.
4. **Inspect** (returns): read or scan items one after another → each one OK or FAIL
   with a reason (big buttons, gloves friendly), note and mandatory photo.
5. **Items**: register, imported from boots.csv (later overalls/coats CSV); status per item.
6. **Settings**: powers, sounds, language, lock key, export/import CSV.

Later modes (stage 4): **Disinfect** (boots) and **Laundry** (overalls, coats): read a
batch → one `disinfected`/`washed` event per item.

## 7. Server (stage 2)

- Python (FastAPI) in Docker on the faculty server, using the existing PostgreSQL server.
- REST API with OpenAPI docs page, e.g.
  `GET /items?type=B`, `GET /items/B-A12`, `GET /items/B-A12/events`,
  `POST /assignments` (student app), `POST /events` (staff app, batches),
  `POST /reads` (rack reader), `GET /rack/status`, `GET /alerts`.
- Auth: API keys for apps and readers; staff sign-in with app accounts first, faculty OAuth2 later.
- The phone app keeps working offline and uploads its events when it's online.

## 8. Stage 1 as built (2026-12-06)

- Status rules: hygiene_fail → "Por limpar" (dirty); only `disinfected`/`washed` clears it (an OK inspection does not).
- Fail reasons: Sujo, Com resíduos orgânicos, Molhado, Danificado, Falta uma peça, Outro (multi-select) + note + photo.
- Encode reads the TID during inventory (`"tid":true`), so the lock password can be computed before writing.
- Firmware not compiled yet (PlatformIO packages blocked in Claude's sandbox): first build on a local PC.
