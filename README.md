# FMV EPI · RFID

- `docs/ARCHITECTURE.md`: the agreed design (v0.2).
- `app/`: staff web app, stage 1 (data on the device). Plain HTML + JS, no build step.
  - **Offline first**: everything is cached on first visit; it then opens and works with no network.
    New versions download in the background and show an "Atualizar" button.
  - **Installable** (Chrome/Edge, Android or desktop): "Instalar app" in the side menu or in Mais.
  - Responsive: bottom tabs on phones, side menu on tablets/PCs; follows the system light/dark theme.
  - Try it with **Leitor → Usar leitor simulado**: a dashed panel lets you put virtual tags in front of the antenna.
  - Needs **https** (or `http://localhost`) for offline mode, Bluetooth and the camera.
- `firmware/`: XIAO ESP32-C3 reader firmware (PlatformIO), real R200 build and mock build.

Test on a PC: in the `app` folder run `py -m http.server 8000` and open http://localhost:8000 in Chrome.
When you change any app file, bump `VERSION` in `app/sw.js` so devices pick up the update.

## Online test version

https://pinanunes.github.io/fmv-epi-rfid/ — published automatically from `app/` on every push to `main`
(workflow `.github/workflows/pages.yml`). Open it once with network; after that it works offline.
