# Handheld reader firmware (XIAO ESP32-C3 + YRM100/R200)

Status: **v0.1, written but not yet compiled or run** (the build tools couldn't be downloaded in
Claude's sandbox). The first build on your PC may show small compile errors: send me the output.

## Build and flash (Windows)

1. Install VS Code + the **PlatformIO** extension.
2. Open this `firmware` folder in VS Code.
3. Plug the XIAO in by USB-C. In the PlatformIO toolbar pick the environment:
   - `mock`: bare XIAO, no R200. It shows 1 virtual tag in front of the antenna; send
     `{"c":"mock","n":2}` to put 2 (0–3). Use this to test the app over real Bluetooth now.
   - `reader`: the real YRM100 wired as in DESIGN.md (D6→RXD, D7←TXD, D2→EN, D3 button→GND).
4. Upload, then open the Serial Monitor (115200). It prints `Advertising as FMV-RFID-xxxx`.
   You can type the same JSON commands in the Serial Monitor, e.g. `{"c":"info"}`, `{"c":"inv","ms":1000}`.

## What it does

- BLE Nordic UART Service, name `FMV-RFID-xxxx`, one JSON object per line (ARCHITECTURE.md §5).
- R200 is switched on (EN) for each command and off after 3 s idle. Region set to EU at each power-up.
- `inv`: multi-poll for `ms`, tags deduplicated by EPC; with `"tid":true` it also reads each tag's TID
  (select by EPC, read TID bank).
- `write`: at the requested power: inventory → refuses unless exactly one tag and it is the TID the
  app asked for → select by TID → write PC + 96-bit EPC (tries password 0, then the tag's password)
  → write the access password → read EPC back and compare → lock (EPC, access and kill passwords
  password-locked, not permanent) → `{"e":"wrote","ok":true}` or the step that failed.
- Trigger button on D3 → `{"e":"btn","s":1}`; the app treats it like its main button.

## To check when the YRM100 arrives [GUESS]

- EN polarity (high = on) and boot time (150 ms).
- Power command range (5–26 dBm), region code 0x03 = EU.
- TID length 96 bits (Impinj M730/M750: yes).
- Write and lock error codes, read range at 12 dBm for writing (should be only a few cm).
