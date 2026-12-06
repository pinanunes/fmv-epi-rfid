// FMV EPI · RFID staff app: UI, routing, offline/install plumbing.
import { db, getSetting, setSetting } from './db.js';
import { TYPES, parseCode, encodeEpc, decodeEpc, lockPassword, randomKey, pieceName } from './epc.js';
import { STATUS, EVENT_LABEL, FAIL_REASONS, addEvent, createItem, tagsOf, eventsOf, saveTag, importItems, toCsv, backup, restore } from './model.js';
import { BleReader, SimReader } from './reader.js';

const APP_VERSION = '0.2.2';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (n) => `<svg class="ic"><use href="#i-${n}"/></svg>`;
const main = $('#main');
const S = { reader: null, busy: false, encode: { code: '', piece: 1 }, inspect: { mode: 'inspect', rows: [] }, found: [], itemFilter: { type: '', status: '', q: '' } };

const TITLES = { identify: 'Ler etiquetas', encode: 'Gravar etiqueta', inspect: 'Inspeção e limpeza', items: 'Itens', item: 'Item', settings: 'Definições', reader: 'Leitor' };
const NAV_OF = { item: 'items', reader: null };
const EVENT_DOT = { hygiene_fail: 'bad', hygiene_ok: 'ok', disinfected: 'ok', washed: 'ok', tag_written: 'info', retired: 'warn', returned: 'warn', checkout: 'info' };

// ---------- feedback ----------
let audio;
async function beep(ok = true) {
  if (!(await getSetting('sound', true))) return;
  try {
    audio ??= new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = ok ? 1320 : 220; o.type = ok ? 'sine' : 'square';
    g.gain.value = 0.15; o.connect(g).connect(audio.destination);
    o.start(); o.stop(audio.currentTime + (ok ? 0.12 : 0.4));
  } catch {}
  navigator.vibrate?.(ok ? 60 : [200, 80, 200]);
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600); }
const fmtTime = (iso) => new Date(iso).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' });
const statusBadge = (st) => `<span class="badge ${STATUS[st]?.cls || ''}">${esc(STATUS[st]?.label || st)}</span>`;
const avatar = (type) => `<span class="avatar">${type}</span>`;
function download(name, text, type = 'text/csv') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- dialogs ----------
const dlg = $('#dlg');
function openDialog(html, onReady) {
  return new Promise((resolve) => {
    dlg.innerHTML = html; dlg.showModal();
    const done = (v) => { dlg.close(); resolve(v); };
    dlg.onclose = () => resolve(undefined);
    onReady?.(dlg, done);
  });
}
const confirmBox = (msg, yes = 'Sim', danger = false) => openDialog(`<p style="margin-top:0">${esc(msg)}</p><div class="row"><button class="grow" data-n>Cancelar</button><button class="grow ${danger ? 'bad-btn' : 'primary'}" data-y>${esc(yes)}</button></div>`,
  (d, done) => { $('[data-y]', d).onclick = () => done(true); $('[data-n]', d).onclick = () => done(false); });
const promptBox = (msg, placeholder = '') => openDialog(`<h2>${esc(msg)}</h2><input data-v placeholder="${esc(placeholder)}" autocapitalize="characters"><div class="row" style="margin-top:14px"><button class="grow" data-n>Cancelar</button><button class="grow primary" data-y>OK</button></div>`,
  (d, done) => { const i = $('[data-v]', d); i.focus(); $('[data-y]', d).onclick = () => done(i.value); i.onkeydown = (e) => e.key === 'Enter' && done(i.value); $('[data-n]', d).onclick = () => done(null); });

// QR scanning with the camera (BarcodeDetector: Chrome on Android, works offline).
// Draws every code found on top of the image; the one nearest the aim mark is highlighted
// and accepted once it has been read 3 frames in a row. Tapping a code accepts it at once.
// Light-on-dark labels are tried on an inverted copy of the frame.
async function scanQr() {
  if (!('BarcodeDetector' in window)) return (await promptBox('Este browser não lê QR. Escreva o código:', 'B-A12')) || null;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } }); }
  catch { toast('Sem acesso à câmara'); return null; }
  const det = new BarcodeDetector({ formats: ['qr_code'] });
  const inv = document.createElement('canvas'), ictx = inv.getContext('2d', { willReadFrequently: true });
  let stop = false;
  const res = await openDialog(`<h2>Ler QR</h2>
    <div class="scanbox"><video class="video" playsinline muted></video><div class="aim"></div><canvas class="overlay"></canvas></div>
    <p class="small" id="hint" style="min-height:2.6em">Aponte a mira ao código. Se houver vários, toque no que quer.</p>
    <div class="row"><button class="grow" data-n>Cancelar</button><button class="icon" data-l hidden aria-label="Lanterna">${ic('torch')}</button><button class="grow" data-t>Escrever código</button></div>`, async (d, done) => {
    const v = $('video', d), cv = $('canvas', d), ctx = cv.getContext('2d'), hint = $('#hint', d);
    v.srcObject = stream; await v.play().catch(() => {});
    // torch (phone LED): on by default while scanning, toggle with the button; hidden if the camera has none
    const track = stream.getVideoTracks()[0], lb = $('[data-l]', d);
    const setTorch = async (on) => {
      try { await track.applyConstraints({ advanced: [{ torch: on }] }); lb.classList.toggle('primary', on); lb.dataset.on = on ? '1' : ''; }
      catch { lb.hidden = true; }
    };
    if (track.getCapabilities?.().torch) {
      lb.hidden = false;
      lb.onclick = () => { const on = !lb.dataset.on; setTorch(on); setSetting('torch', on); };
      if (await getSetting('torch', true)) setTimeout(() => setTorch(true), 250);
    }
    $('[data-n]', d).onclick = () => done(null);
    $('[data-t]', d).onclick = () => { stop = true; done('__type__'); };
    let codes = [], last = '', stable = 0, frame = 0;

    const map = () => {   // video pixel -> overlay pixel (video uses object-fit: cover)
      const cw = cv.clientWidth, ch = cv.clientHeight, dpr = devicePixelRatio || 1;
      if (cv.width !== Math.round(cw * dpr)) { cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr); }
      const k = Math.max(cw / v.videoWidth, ch / v.videoHeight);
      return { k: k * dpr, ox: ((cw - v.videoWidth * k) / 2) * dpr, oy: ((ch - v.videoHeight * k) / 2) * dpr, dpr };
    };
    const draw = (target, final = false) => {
      const m = map();
      ctx.clearRect(0, 0, cv.width, cv.height);
      for (const c of codes) {
        const on = c === target, ok = !!parseCode(c.rawValue);
        const pts = c.cornerPoints.map((p) => [m.ox + p.x * m.k, m.oy + p.y * m.k]);
        ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath();
        ctx.lineWidth = (on ? 5 : 2.5) * m.dpr; ctx.setLineDash(on ? [] : [8 * m.dpr, 6 * m.dpr]);
        ctx.strokeStyle = on ? '#22c55e' : ok ? 'rgba(255,255,255,.9)' : 'rgba(255,107,107,.9)';
        if (on && final) { ctx.fillStyle = 'rgba(34,197,94,.35)'; ctx.fill(); }
        ctx.stroke(); ctx.setLineDash([]);
        const label = ok ? parseCode(c.rawValue).code : '?';
        const x = Math.min(...pts.map((p) => p[0])), y = Math.min(...pts.map((p) => p[1]));
        ctx.font = `700 ${(on ? 16 : 13) * m.dpr}px system-ui, sans-serif`;
        const w = ctx.measureText(label).width + 12 * m.dpr, h = (on ? 24 : 20) * m.dpr;
        ctx.fillStyle = on ? '#22c55e' : ok ? 'rgba(20,24,40,.75)' : 'rgba(194,47,47,.85)';
        ctx.fillRect(x, Math.max(0, y - h - 4 * m.dpr), w, h);
        ctx.fillStyle = '#fff'; ctx.fillText(label, x + 6 * m.dpr, Math.max(0, y - h - 4 * m.dpr) + h * 0.72);
      }
    };
    const accept = async (c) => {
      stop = true; draw(c, true); navigator.vibrate?.(40);
      hint.innerHTML = `<b style="color:var(--ok)">✓ ${esc(parseCode(c.rawValue)?.code || c.rawValue)}</b>`;
      await new Promise((r) => setTimeout(r, 450)); done(c.rawValue);
    };
    cv.onclick = (e) => {   // tap a code to choose it
      const m = map(), r = cv.getBoundingClientRect(), x = (e.clientX - r.left) * m.dpr, y = (e.clientY - r.top) * m.dpr;
      const hit = codes.find((c) => { const b = c.boundingBox; return x >= m.ox + b.left * m.k - 20 && x <= m.ox + b.right * m.k + 20 && y >= m.oy + b.top * m.k - 20 && y <= m.oy + b.bottom * m.k + 20; });
      if (hit && parseCode(hit.rawValue)) accept(hit);
      else if (hit) toast(`Código não reconhecido: ${hit.rawValue}`);
    };

    while (!stop && dlg.open) {
      try {
        if (v.videoWidth) {
          frame++;
          let found = await det.detect(v);
          if (!found.length || frame % 3 === 0) {   // light-on-dark labels: try the inverted frame
            if (inv.width !== v.videoWidth) { inv.width = v.videoWidth; inv.height = v.videoHeight; }
            ictx.filter = 'invert(1)'; ictx.drawImage(v, 0, 0);
            const more = await det.detect(inv);
            for (const c of more) if (!found.some((f) => f.rawValue === c.rawValue)) found = [...found, c];
          }
          codes = found;
          const cx = v.videoWidth / 2, cy = v.videoHeight / 2;
          const target = codes.filter((c) => parseCode(c.rawValue))
            .sort((a, b) => dist(a, cx, cy) - dist(b, cx, cy))[0];
          if (stop) break;
          draw(target);
          if (!codes.length) { hint.textContent = 'Aponte a mira ao código. Se houver vários, toque no que quer.'; stable = 0; last = ''; }
          else if (!target) hint.textContent = `Código não reconhecido: ${codes[0].rawValue}`;
          else {
            const code = parseCode(target.rawValue).code;
            stable = target.rawValue === last ? stable + 1 : 1; last = target.rawValue;
            hint.innerHTML = `A ler <b>${esc(code)}</b>${codes.length > 1 ? ` · ${codes.length} códigos à vista: toque noutro para o escolher` : ''}`;
            if (stable >= 3) { await accept(target); break; }
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 120));
    }
  });
  stop = true; stream.getTracks().forEach((t) => t.stop());
  if (res === '__type__') return (await promptBox('Código do item', 'B-A12')) || null;
  return res || null;
}
const dist = (c, x, y) => { const b = c.boundingBox; return Math.hypot(b.x + b.width / 2 - x, b.y + b.height / 2 - y); };

// photo: <input capture>, resized to max 1280 px JPEG
function takePhoto() {
  return new Promise((resolve) => {
    const inp = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', capture: 'environment' });
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return resolve(null);
      const img = await createImageBitmap(f);
      const k = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => resolve(b), 'image/jpeg', 0.8);
    };
    inp.click();
  });
}

// ---------- reader ----------
function setReader(r) {
  S.reader = r;
  const pill = $('#readerPill');
  if (!r) { pill.className = 'pill off'; $('span', pill).textContent = 'Sem leitor'; $('#simPanel').hidden = true; document.body.classList.remove('sim-on'); return; }
  pill.className = `pill ${r.kind === 'sim' ? 'sim' : 'on'}`; $('span', pill).textContent = r.name || 'Leitor';
  r.onDisconnect = () => { toast('Leitor desligado'); setReader(null); render(); };
  r.onButton = (pressed) => { if (pressed) mainAction(); };
  if (r.kind === 'sim') { r.onChange = renderSim; renderSim(); }
}
function needReader() {
  if (S.reader) return S.reader;
  toast('Ligue primeiro um leitor'); go('reader'); return null;
}
async function powers() { return { read: +(await getSetting('readDbm', 26)), write: +(await getSetting('writeDbm', 12)) }; }
async function readTags(ms = 1200) {
  const r = needReader(); if (!r) return null;
  return r.inventory(ms, (await powers()).read);
}

function renderSim() {
  const r = S.reader, box = $('#simPanel');
  document.body.classList.toggle('sim-on', !!r && r.kind === 'sim');
  if (!r || r.kind !== 'sim') { box.hidden = true; return; }
  box.hidden = false;
  const open = box.querySelector('details')?.open ?? false;
  const label = (t) => { const d = decodeEpc(t.epc); return d ? `${d.code} ${pieceName(d.type, d.piece)}${t.locked ? ' 🔒' : ''}` : t.epc.startsWith('3034') ? 'estranha (outro sistema)' : 'virgem'; };
  box.innerHTML = `<details ${open ? 'open' : ''}><summary>${ic('flask')} Campo simulado: ${r.field.length} etiqueta(s)</summary>
    <ul class="list">${Object.values(r.tags).map((t) => `<li><input type="checkbox" style="width:20px;min-height:0;height:20px" data-t="${t.tid}" ${r.field.includes(t.tid) ? 'checked' : ''}><span class="grow">${esc(label(t))}<br><span class="mono">${t.tid}</span></span><button class="ghost sm" data-x="${t.tid}" aria-label="Apagar">${ic('x')}</button></li>`).join('') || '<li class="small">Nenhuma etiqueta virtual</li>'}</ul>
    <div class="row"><button data-a="blank">+ virgem</button><button data-a="foreign">+ estranha</button><button data-a="clear">Esvaziar campo</button><button data-a="fail">Falhar próxima gravação</button></div>
    <p class="small">Marque as etiquetas que estão em frente à antena.</p></details>`;
  $$('[data-t]', box).forEach((el) => (el.onchange = () => r.toggle(el.dataset.t)));
  $$('[data-x]', box).forEach((el) => (el.onclick = () => r.forget(el.dataset.x)));
  $('[data-a=blank]', box).onclick = () => r.addBlank();
  $('[data-a=foreign]', box).onclick = () => r.addForeign();
  $('[data-a=clear]', box).onclick = () => r.clearField();
  $('[data-a=fail]', box).onclick = () => { r.failNext = true; toast('A próxima gravação vai falhar'); };
}

// ---------- routing (#/view/arg) ----------
const views = {};
let mainAction = () => {};
function route() {
  const [, v, ...rest] = location.hash.split('/');
  return { view: views[v] ? v : null, arg: rest.length ? decodeURIComponent(rest.join('/')) : undefined };
}
function go(view, arg) {
  const h = `#/${view}${arg ? '/' + encodeURIComponent(arg) : ''}`;
  if (location.hash === h) render(); else location.hash = h;
}
async function render() {
  let { view, arg } = route();
  if (!view) { history.replaceState(null, '', `#/${S.reader ? 'identify' : 'reader'}`); ({ view, arg } = route()); }
  const navOn = view in NAV_OF ? NAV_OF[view] : view;
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.v === navOn));
  $('#title').textContent = view === 'item' && arg ? arg : TITLES[view];
  document.title = `${TITLES[view]} · FMV EPI`;
  mainAction = () => {};
  main.style.animation = 'none'; void main.offsetWidth; main.style.animation = '';
  await views[view](arg);
  storeInfo();
}
window.addEventListener('hashchange', render);

// ---------- views ----------
views.reader = async () => {
  const r = S.reader;
  main.innerHTML = `<div class="narrow"><div class="card">${r
    ? `<div class="row"><span class="avatar">${ic(r.kind === 'sim' ? 'flask' : 'bt')}</span><div class="grow"><b>${esc(r.name)}</b><div class="small">ligado</div></div><button id="disc">Desligar</button></div><p class="mono" id="rinfo"></p>`
    : `<button class="big primary" id="ble" ${BleReader.supported() ? '' : 'disabled'}>${ic('bt')} Ligar leitor Bluetooth</button>
       ${BleReader.supported() ? '<p class="small">O leitor aparece como FMV-RFID-xxxx. Tem de estar ligado ao telemóvel pelo cabo USB-C.</p>' : '<p class="small">Este browser não tem Web Bluetooth. Use o Chrome (Android, Windows, macOS) numa página https ou em localhost.</p>'}
       <button class="grow" id="simBtn" style="width:100%;margin-top:12px">${ic('flask')} Usar leitor simulado</button>
       <p class="small">O leitor simulado permite experimentar tudo sem hardware: aparece um painel para pôr etiquetas virtuais à frente da antena.</p>`}</div></div>`;
  if (r) {
    $('#disc').onclick = () => { r.disconnect(); setReader(null); render(); };
    try { $('#rinfo').textContent = JSON.stringify(await r.info()); } catch (e) { $('#rinfo').textContent = e.message; }
    return;
  }
  $('#simBtn').onclick = async () => { const s = new SimReader(); await s.connect(); setReader(s); toast('Leitor simulado ligado'); go('identify'); };
  if (BleReader.supported()) $('#ble').onclick = async () => {
    try { const b = new BleReader(); await b.connect(); setReader(b); beep(); go('identify'); }
    catch (e) { if (e.name !== 'NotFoundError') toast(e.message); }
  };
};

views.identify = async () => {
  main.innerHTML = `<div class="narrow">
    <button class="big primary" id="read">${ic('scan')} LER</button>
    <div class="row" style="margin-top:10px"><button class="grow" id="qr">${ic('camera')} Ler QR</button><button class="grow" id="type">${ic('search')} Escrever código</button></div>
    <div id="res" style="margin-top:14px"></div></div>`;
  const show = async () => {
    if (!S.found.length) { $('#res').innerHTML = `<div class="empty">${ic('scan')}Aponte o leitor e carregue em LER<br>(ou no botão do leitor).</div>`; return; }
    const groups = new Map(); let foreign = 0, blank = 0;
    for (const t of S.found) {
      const d = decodeEpc(t.epc);
      if (!d) { (/^E2/.test(t.epc) ? blank++ : foreign++); continue; }
      const g = groups.get(d.code) || { code: d.code, type: d.type, pieces: new Set(), qr: false };
      if (t.qr) g.qr = true; else g.pieces.add(d.piece);
      groups.set(d.code, g);
    }
    let html = `<div class="card"><h2>${groups.size} item(s)</h2><ul class="list">`;
    for (const g of groups.values()) {
      const it = await db.get('items', g.code);
      const need = TYPES[g.type].pieces;
      const pcs = g.qr ? 'por QR' : need === 2 ? `${g.pieces.size}/2 botas` : 'RFID';
      const warn = need === 2 && !g.qr && g.pieces.size < 2;
      html += `<li data-c="${g.code}">${avatar(g.type)}<div class="grow"><div class="code">${g.code}</div><div class="small">${esc(TYPES[g.type].one)}${it?.size ? ' · tam. ' + esc(it.size) : ''} · ${pcs}${warn ? ' · <b style="color:var(--warn)">falta uma bota</b>' : ''}</div></div>${it ? statusBadge(it.status) : '<span class="badge warn">Não registado</span>'}</li>`;
    }
    html += '</ul>';
    if (blank || foreign) html += `<p class="small">${blank ? `${blank} etiqueta(s) por gravar. ` : ''}${foreign ? `${foreign} etiqueta(s) de outro sistema (ignoradas).` : ''}</p>`;
    $('#res').innerHTML = html + '</div>';
    $$('#res [data-c]').forEach((li) => (li.onclick = () => go('item', li.dataset.c)));
  };
  const showCode = (raw) => { const p = parseCode(raw); if (!p) return raw && toast(`Código não reconhecido: ${raw}`); beep(); S.found = [{ epc: encodeEpc({ ...p, piece: 0 }), tid: 'qr', qr: true }]; show(); };
  const read = async () => {
    if (S.busy) return; S.busy = true; $('#read').disabled = true;
    try { const tags = await readTags(); if (tags) { S.found = tags; beep(tags.some((t) => decodeEpc(t.epc))); } }
    catch (e) { toast(e.message); beep(false); }
    finally { S.busy = false; if ($('#read')) $('#read').disabled = false; }
    show();
  };
  mainAction = read;
  $('#read').onclick = read;
  $('#qr').onclick = async () => showCode(await scanQr());
  $('#type').onclick = async () => showCode(await promptBox('Código do item', 'B-A12'));
  show();
};

views.encode = async () => {
  const E = S.encode;
  main.innerHTML = `<div class="split">
  <div class="card">
    <h2>Item</h2>
    <div class="row"><input class="grow" id="code" placeholder="B-A12" autocapitalize="characters" value="${esc(E.code)}" aria-label="Código do item"><button class="icon" id="qr" aria-label="Ler QR">${ic('camera')}</button></div>
    <button id="next" style="width:100%;margin-top:10px">${ic('tag')} Próximo sem etiqueta</button>
    <div id="iteminfo"></div>
  </div>
  <div>
    <button class="big primary" id="write" disabled>${ic('pen')} GRAVAR</button>
    <div id="st"></div>
    <div class="card" style="margin-top:14px"><p class="small" style="margin:0">${ic('lock')} Encoste a etiqueta à antena e afaste as outras. A gravação usa potência baixa, verifica que só há uma etiqueta, grava, confirma por leitura e bloqueia com a chave deste sistema.</p></div>
  </div></div>`;

  const showItem = async () => {
    const p = parseCode(E.code); const box = $('#iteminfo');
    $('#write').disabled = !p;
    if (!p) { box.innerHTML = E.code ? '<p class="small" style="color:var(--bad)">Código inválido. Formato: B-A12 (botas), O-A12 (fato), L-C7 (bata).</p>' : '<p class="small">Escreva o código, leia o QR, ou use "Próximo sem etiqueta".</p>'; return; }
    E.code = p.code;
    const it = await db.get('items', p.code);
    const tags = (await tagsOf(p.code)).filter((t) => t.active);
    const two = TYPES[p.type].pieces === 2;
    if (!two) E.piece = 0; else if (!E.piece) E.piece = 1;
    box.innerHTML = `<div class="row" style="margin:16px 0 4px">${avatar(p.type)}<div class="grow"><div class="code">${p.code}</div><div class="small">${esc(TYPES[p.type].one)}${it?.size ? ' · tam. ' + esc(it.size) : ''}</div></div>${it ? statusBadge(it.status) : '<span class="badge warn">Novo</span>'}</div>
      ${it ? '' : `<label for="size">Tamanho (novo item)</label><input id="size" placeholder="ex. 42">`}
      ${two ? `<label>Qual bota?</label><div class="seg">${[1, 2].map((n) => `<button data-p="${n}" class="${E.piece === n ? 'on' : ''}">Bota ${n} ${tags.some((t) => t.piece === n) ? '✓' : ''}</button>`).join('')}</div>` : ''}
      <p class="small">Etiquetas gravadas: ${tags.length ? tags.map((t) => (pieceName(p.type, t.piece) || 'etiqueta') + (t.locked ? ' 🔒' : '')).join(', ') : 'nenhuma'}</p>`;
    $$('[data-p]', box).forEach((b) => (b.onclick = () => { E.piece = +b.dataset.p; showItem(); }));
  };
  const st = (cls, msg) => ($('#st').innerHTML = `<div class="status ${cls}">${cls === 'ok' ? ic('check') : cls === 'bad' ? ic('x') : ''}<span>${msg}</span></div>`);

  $('#code').oninput = (e) => { E.code = e.target.value; showItem(); };
  $('#code').onchange = (e) => { const p = parseCode(e.target.value); if (p) { e.target.value = p.code; E.code = p.code; showItem(); } };
  $('#qr').onclick = async () => { const p = parseCode(await scanQr()); if (!p) return toast('QR não reconhecido'); beep(); E.code = p.code; E.piece = 1; $('#code').value = p.code; showItem(); };
  $('#next').onclick = async () => {
    const items = (await db.all('items')).filter((i) => i.status !== 'retired').sort((a, b) => a.code.localeCompare(b.code, 'pt', { numeric: true }));
    for (const it of items) {
      const have = new Set((await tagsOf(it.code)).filter((t) => t.active).map((t) => t.piece));
      const miss = (TYPES[it.type].pieces === 2 ? [1, 2] : [0]).find((n) => !have.has(n));
      if (miss !== undefined) { E.code = it.code; E.piece = miss; $('#code').value = it.code; return showItem(); }
    }
    toast('Todos os itens têm etiqueta');
  };

  const write = async () => {
    const p = parseCode(E.code); if (!p || S.busy) return;
    const r = needReader(); if (!r) return;
    S.busy = true; $('#write').disabled = true;
    try {
      const key = await getSetting('lockKey');
      const { write: dbm } = await powers();
      st('busy', 'A procurar etiqueta…');
      const tags = await r.inventory(800, dbm, true);
      if (tags.length === 0) { beep(false); return st('bad', 'Nenhuma etiqueta encontrada. Encoste-a à antena.'); }
      if (tags.length === 1 && !tags[0].tid) { beep(false); return st('bad', 'Não foi possível ler o número de série (TID). Tente de novo.'); }
      if (tags.length > 1) { beep(false); return st('bad', `${tags.length} etiquetas no campo. Afaste as outras e tente de novo.`); }
      const t = tags[0], old = decodeEpc(t.epc);
      const piece = TYPES[p.type].pieces === 2 ? E.piece : 0;
      if (old && (old.code !== p.code || old.piece !== piece)) {
        if (!(await confirmBox(`Esta etiqueta já está gravada como ${old.code} ${pieceName(old.type, old.piece)}. Regravar como ${p.code} ${pieceName(p.type, piece)}?`, 'Regravar'))) return st('bad', 'Cancelado.');
      }
      if (!(await db.get('items', p.code))) await createItem({ code: p.code, size: $('#size')?.value || '' });
      const epc = encodeEpc({ ...p, piece });
      const pwd = await lockPassword(key, t.tid);
      st('busy', 'A gravar, verificar e bloquear…');
      const res = await r.write({ tid: t.tid, epc, pwd, dbm, lock: true });
      if (!res.ok) { beep(false); return st('bad', `Falhou (${esc(res.step || '?')}): ${esc(res.m || '')}`); }
      if (old?.code && old.code !== p.code) { const prev = await db.get('tags', t.tid); if (prev) { prev.active = false; await db.put('tags', prev); } }
      await saveTag({ tid: t.tid, epc, item: p.code, piece, pwdSet: res.locked });
      await addEvent(p.code, 'tag_written', { piece, tid: t.tid });
      beep(true);
      st('ok', `${p.code} ${pieceName(p.type, piece)} gravada, verificada e bloqueada.`);
      if (piece === 1) E.piece = 2;
      await showItem();
    } catch (e) { beep(false); st('bad', esc(e.message)); }
    finally { S.busy = false; if ($('#write')) $('#write').disabled = !parseCode(E.code); }
  };
  mainAction = write;
  $('#write').onclick = write;
  showItem();
};

views.inspect = async () => {
  const I = S.inspect;
  main.innerHTML = `<div class="narrow">
    <div class="seg" style="margin-bottom:14px"><button data-m="inspect" class="${I.mode === 'inspect' ? 'on' : ''}">${ic('shield')} Inspeção</button><button data-m="clean" class="${I.mode === 'clean' ? 'on' : ''}">${ic('sparkle')} Limpeza</button></div>
    <div class="row"><button class="grow primary" id="read" style="min-height:56px">${ic('scan')} LER</button><button class="grow" id="qr" style="min-height:56px">${ic('camera')} QR</button></div>
    <div class="row" style="margin-top:8px"><input class="grow" id="manual" placeholder="ou escreva o código" autocapitalize="characters"><button class="icon" id="add" aria-label="Adicionar">${ic('plus')}</button></div>
    <div id="rows" style="margin-top:14px"></div>
    ${I.rows.length ? `<button class="ghost" id="clearRows">${ic('trash')} Limpar lista</button>` : ''}</div>`;
  $$('[data-m]').forEach((b) => (b.onclick = () => { I.mode = b.dataset.m; I.rows = []; render(); }));

  const addCodes = async (codes) => {
    let n = 0;
    for (const c of codes) {
      if (I.rows.some((r) => r.code === c)) continue;
      if (!(await db.get('items', c))) { toast(`${c} não está registado`); continue; }
      I.rows.unshift({ code: c, done: null }); n++;
    }
    if (n) beep(); render();
  };
  const read = async () => {
    if (S.busy) return; S.busy = true;
    try { const tags = await readTags(); if (tags) await addCodes([...new Set(tags.map((t) => decodeEpc(t.epc)?.code).filter(Boolean))]); }
    catch (e) { toast(e.message); beep(false); } finally { S.busy = false; }
  };
  mainAction = read;
  $('#read').onclick = read;
  $('#qr').onclick = async () => { const p = parseCode(await scanQr()); if (p) addCodes([p.code]); else toast('QR não reconhecido'); };
  const addManual = () => { const p = parseCode($('#manual').value); if (p) addCodes([p.code]); else toast('Código inválido'); };
  $('#add').onclick = addManual;
  $('#manual').onkeydown = (e) => e.key === 'Enter' && addManual();
  $('#clearRows') && ($('#clearRows').onclick = () => { I.rows = []; render(); });

  if (!I.rows.length) { $('#rows').innerHTML = `<div class="empty">${ic(I.mode === 'inspect' ? 'shield' : 'sparkle')}${I.mode === 'inspect' ? 'Leia os itens devolvidos. Para cada um: OK, ou FALHA com motivo e fotografia.' : 'Leia os itens limpos: botas desinfetadas, fatos e batas lavados.'}</div>`; return; }
  let html = '<div class="card"><ul class="list">';
  for (const r of I.rows) {
    const it = await db.get('items', r.code);
    const act = r.done ? `<span class="badge ${r.done === 'fail' ? 'bad' : 'ok'}">${r.done === 'fail' ? 'FALHA' : r.done === 'ok' ? 'OK' : 'Limpo'}</span>`
      : I.mode === 'inspect' ? `<button class="ok-btn" data-ok="${r.code}">OK</button><button class="bad-btn" data-fail="${r.code}">FALHA</button>`
        : `<button class="ok-btn" data-clean="${r.code}">${TYPES[it.type].clean === 'disinfected' ? 'Desinfetado' : 'Lavado'}</button>`;
    html += `<li>${avatar(it.type)}<div class="grow"><div class="code">${r.code}</div><div class="small">${esc(TYPES[it.type].one)}${it.size ? ' · tam. ' + esc(it.size) : ''}</div><div style="margin-top:4px">${statusBadge(it.status)}</div></div><div class="row">${act}</div></li>`;
  }
  $('#rows').innerHTML = html + '</ul></div>';
  const mark = (code, v) => { I.rows.find((r) => r.code === code).done = v; };
  $$('[data-ok]').forEach((b) => (b.onclick = async () => {
    const it = await db.get('items', b.dataset.ok);
    await addEvent(it.code, 'hygiene_ok');
    if (it.status === 'dirty') toast(`${it.code} continua por limpar (falha anterior)`);
    mark(it.code, 'ok'); beep(); render();
  }));
  $$('[data-fail]').forEach((b) => (b.onclick = async () => { if (await failDialog(b.dataset.fail)) { mark(b.dataset.fail, 'fail'); render(); } }));
  $$('[data-clean]').forEach((b) => (b.onclick = async () => {
    const it = await db.get('items', b.dataset.clean);
    await addEvent(it.code, TYPES[it.type].clean); mark(it.code, 'clean'); beep(); render();
  }));
};

async function failDialog(code) {
  const sel = new Set(); let photo = null;
  return openDialog(`<h2>FALHA · ${code}</h2>
    <label>Motivo(s)</label><div class="chips">${FAIL_REASONS.map((r) => `<button data-r="${esc(r)}">${esc(r)}</button>`).join('')}</div>
    <label for="note">Nota</label><textarea id="note" rows="2"></textarea>
    <label>Fotografia (obrigatória)</label><div class="row"><button id="ph">${ic('camera')} Tirar fotografia</button><img id="pv" class="thumb" alt="" hidden></div>
    <div class="row" style="margin-top:18px"><button class="grow" data-n>Cancelar</button><button class="grow bad-btn" data-y disabled>Registar falha</button></div>`, (d, done) => {
    const check = () => ($('[data-y]', d).disabled = !(sel.size && photo));
    $$('[data-r]', d).forEach((b) => (b.onclick = () => { sel.has(b.dataset.r) ? sel.delete(b.dataset.r) : sel.add(b.dataset.r); b.classList.toggle('on'); check(); }));
    $('#ph', d).onclick = async () => { photo = await takePhoto(); if (photo) { const pv = $('#pv', d); pv.src = URL.createObjectURL(photo); pv.hidden = false; } check(); };
    $('[data-n]', d).onclick = () => done(false);
    $('[data-y]', d).onclick = async () => {
      const id = crypto.randomUUID();
      await db.put('photos', { id, blob: photo });
      await addEvent(code, 'hygiene_fail', { reasons: [...sel], note: $('#note', d).value, photo: id });
      beep(false); done(true);
    };
  });
}

views.items = async () => {
  const f = S.itemFilter;
  const all = (await db.all('items')).sort((a, b) => a.code.localeCompare(b.code, 'pt', { numeric: true }));
  const list = all.filter((i) => (!f.type || i.type === f.type) && (!f.status || i.status === f.status) && (!f.q || i.code.includes(f.q.toUpperCase().replace(/\s/g, ''))));
  const tagCount = {}; for (const t of await db.all('tags')) if (t.active) tagCount[t.item] = (tagCount[t.item] || 0) + 1;
  const count = (st) => all.filter((i) => i.status === st).length;
  main.innerHTML = `
    <div class="stats">${['available', 'to_inspect', 'dirty', 'retired'].map((st) => `<div class="stat ${f.status === st ? 'on' : ''}" data-s="${st}"><b>${count(st)}</b><span class="small">${STATUS[st].label}</span></div>`).join('')}</div>
    <div class="row" style="margin-bottom:14px"><div class="search grow" style="min-width:200px">${ic('search')}<input id="fq" placeholder="Procurar código" value="${esc(f.q)}"></div>
      <select id="ft" style="width:auto"><option value="">Todos os tipos</option>${Object.entries(TYPES).map(([k, t]) => `<option value="${k}" ${f.type === k ? 'selected' : ''}>${t.name}</option>`).join('')}</select>
      <button id="addBtn" class="primary">${ic('plus')} Adicionar</button></div>
    ${list.length ? `<div class="tiles">${list.map((i) => `<div class="tile" data-c="${i.code}">${avatar(i.type)}<div class="grow" style="min-width:0"><div class="code">${i.code}</div><div class="small">${esc(TYPES[i.type].one)}${i.size ? ' · ' + esc(i.size) : ''} · ${ic('tag').replace('class="ic"', 'class="ic" style="width:13px;height:13px;vertical-align:-2px"')} ${tagCount[i.code] || 0}/${TYPES[i.type].pieces}</div></div>${statusBadge(i.status)}</div>`).join('')}</div>`
      : `<div class="card empty">${ic('box')}${all.length ? 'Nenhum item com estes filtros.' : 'Ainda não há itens. Adicione um, ou importe o CSV do make_tags.py.'}</div>`}`;
  $$('[data-s]').forEach((el) => (el.onclick = () => { f.status = f.status === el.dataset.s ? '' : el.dataset.s; render(); }));
  $('#ft').onchange = (e) => { f.type = e.target.value; render(); };
  $('#fq').oninput = (e) => { f.q = e.target.value; clearTimeout(S.qT); S.qT = setTimeout(async () => { await render(); const q = $('#fq'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 250); };
  $$('[data-c]').forEach((el) => (el.onclick = () => go('item', el.dataset.c)));
  $('#addBtn').onclick = addItemsDialog;
};

function addItemsDialog() {
  return openDialog(`<h2>Adicionar itens</h2>
    <label for="nc">Um item</label>
    <div class="row"><input class="grow" id="nc" placeholder="B-A12" autocapitalize="characters"><input id="ns" placeholder="Tam." style="width:90px"><button class="primary" id="nadd">${ic('plus')}</button></div>
    <label>Importar CSV (area,number,size,copies do make_tags.py)</label>
    <div class="row"><select id="itype" style="width:auto">${Object.entries(TYPES).map(([k, t]) => `<option value="${k}">${t.name}</option>`).join('')}</select>
    <label class="btn grow" style="margin:0;color:var(--ink);font-weight:500">${ic('upload')} Escolher ficheiro<input type="file" id="csv" accept=".csv,text/csv" hidden></label></div>
    <div class="row" style="margin-top:18px"><button class="grow" data-n>Fechar</button></div>`, (d, done) => {
    $('[data-n]', d).onclick = () => { done(); render(); };
    $('#nadd', d).onclick = async () => {
      try { const r = await createItem({ code: $('#nc', d).value, size: $('#ns', d).value }); toast(r.created ? `${r.item.code} registado` : `${r.item.code} já existia`); $('#nc', d).value = ''; $('#ns', d).value = ''; }
      catch (e) { toast(e.message); }
    };
    $('#csv', d).onchange = async (e) => {
      const file = e.target.files[0]; if (!file) return;
      const r = await importItems(await file.text(), $('#itype', d).value);
      toast(`${r.made} novos, ${r.existing} já existiam${r.bad.length ? `, ${r.bad.length} inválidos` : ''}`); done(); render();
    };
  });
}

views.item = async (code) => {
  const it = await db.get('items', code);
  if (!it) { main.innerHTML = `<div class="narrow card empty">${ic('box')}${esc(code)} não está registado.<br><br><button id="mk" class="primary">Registar ${esc(code)}</button></div>`; $('#mk').onclick = async () => { await createItem({ code }); render(); }; return; }
  const tags = await tagsOf(code), evs = await eventsOf(code);
  main.innerHTML = `<button class="ghost" id="back" style="margin:-6px 0 8px -8px">${ic('back')} Itens</button>
  <div class="split"><div>
    <div class="card"><div class="row">${avatar(it.type)}<div class="grow"><div class="code" style="font-size:24px">${it.code}</div><div class="small">${esc(TYPES[it.type].one)} · área ${it.area} · nº ${it.number}${it.size ? ' · tamanho ' + esc(it.size) : ''}</div></div>${statusBadge(it.status)}</div>
    <div class="row" style="margin-top:16px">
      <button id="enc">${ic('pen')} Gravar etiquetas</button>
      ${it.status === 'dirty' || it.status === 'to_inspect' ? `<button class="ok-btn" id="clean">${ic('sparkle')} ${TYPES[it.type].clean === 'disinfected' ? 'Desinfetado' : 'Lavado'}</button>` : ''}
      ${it.status !== 'retired' ? `<button class="ghost" id="ret">${ic('trash')} Abater</button>` : ''}</div></div>
    <h3>Etiquetas</h3><div class="card">${tags.length ? `<ul class="list">${tags.map((t) => `<li><span class="avatar">${ic(t.locked ? 'lock' : 'tag')}</span><div class="grow"><b>${pieceName(it.type, t.piece) || 'Etiqueta'}</b> ${t.active ? '' : '<span class="badge">substituída</span>'}<div class="mono">TID ${t.tid}</div><div class="mono">EPC ${t.epc}</div><div class="small">${fmtTime(t.written)}</div></div></li>`).join('')}</ul>` : '<p class="small" style="margin:0">Nenhuma etiqueta gravada.</p>'}</div>
  </div><div>
    <h3 style="margin-top:0">Histórico</h3><div class="card"><ul class="list timeline">${evs.map((e) => `<li><span class="dot ${EVENT_DOT[e.kind] || ''}"></span><div class="grow"><b>${esc(EVENT_LABEL[e.kind] || e.kind)}</b> ${e.piece ? esc(pieceName(it.type, e.piece)) : ''}
      ${e.reasons ? `<div>${esc(e.reasons.join(', '))}</div>` : ''}${e.note ? `<div class="small">${esc(e.note)}</div>` : ''}
      <div class="small">${fmtTime(e.time)}${e.person ? ' · ' + esc(e.person) : ''}${e.device ? ' · ' + esc(e.device) : ''}</div></div>${e.photo ? `<img class="thumb" alt="Fotografia" data-ph="${e.photo}">` : ''}</li>`).join('')}</ul></div>
  </div></div>`;
  for (const img of $$('[data-ph]')) {
    const p = await db.get('photos', img.dataset.ph);
    if (p) { img.src = URL.createObjectURL(p.blob); img.onclick = () => openDialog(`<img src="${img.src}" alt="" style="width:100%;border-radius:14px"><button style="margin-top:12px;width:100%" data-n>Fechar</button>`, (d, done) => ($('[data-n]', d).onclick = () => done())); }
  }
  $('#back').onclick = () => (history.length > 1 ? history.back() : go('items'));
  $('#enc').onclick = () => { S.encode = { code, piece: TYPES[it.type].pieces === 2 ? 1 : 0 }; go('encode'); };
  $('#clean') && ($('#clean').onclick = async () => { await addEvent(code, TYPES[it.type].clean); beep(); render(); });
  $('#ret') && ($('#ret').onclick = async () => { if (await confirmBox(`Abater ${code}? Deixa de poder ser atribuído.`, 'Abater', true)) { await addEvent(code, 'retired'); render(); } });
};

views.settings = async () => {
  const g = async (k, d) => esc(await getSetting(k, d));
  const key = await getSetting('lockKey');
  const persisted = (await navigator.storage?.persisted?.()) ?? false;
  const est = (await navigator.storage?.estimate?.()) || {};
  const mb = (b) => (b / 1048576).toFixed(1).replace('.', ',') + ' MB';
  main.innerHTML = `<div class="split"><div>
  <div class="card"><h2>Este dispositivo</h2>
    <label for="dn">Nome deste dispositivo</label><input id="dn" data-k="deviceName" value="${await g('deviceName', '')}" placeholder="ex. Telemóvel vestiário 1">
    <label for="op">Operador (nº de funcionário)</label><input id="op" data-k="operator" value="${await g('operator', '')}">
    <div class="row"><div class="grow"><label for="rd">Potência de leitura (dBm)</label><input id="rd" type="number" min="10" max="26" data-k="readDbm" value="${await g('readDbm', 26)}"></div>
    <div class="grow"><label for="wd">Potência de gravação (dBm)</label><input id="wd" type="number" min="5" max="26" data-k="writeDbm" value="${await g('writeDbm', 12)}"></div></div>
    <label class="check" style="margin-top:14px"><input type="checkbox" id="sound" ${(await getSetting('sound', true)) ? 'checked' : ''}> Som e vibração</label>
    <label class="check"><input type="checkbox" id="torch" ${(await getSetting('torch', true)) ? 'checked' : ''}> Acender a lanterna ao ler QR</label>
  </div>
  <div class="card"><h2>${ic('lock')} Chave de bloqueio</h2>
    <p class="small">A palavra-passe de cada etiqueta é calculada a partir desta chave e do número de série da etiqueta. <b>Todos os dispositivos têm de ter a mesma chave</b>, e sem ela não é possível regravar etiquetas. Guarde uma cópia em local seguro.</p>
    <p class="mono" id="key">••••••••••••••••••••••••••••••••</p>
    <div class="row"><button id="showKey">Mostrar</button><button id="setKey">Introduzir chave</button><button id="newKey" class="ghost">Gerar nova</button></div></div>
  </div><div>
  <div class="card"><h2>App</h2>
    <ul class="list">
      <li><div class="grow">Funciona sem internet</div><span class="badge ${navigator.serviceWorker?.controller ? 'ok' : 'warn'}">${navigator.serviceWorker?.controller ? 'Sim' : 'Ainda não (recarregue)'}</span></li>
      <li><div class="grow">Dados protegidos contra limpeza automática</div><span class="badge ${persisted ? 'ok' : 'warn'}">${persisted ? 'Sim' : 'Não'}</span></li>
      <li><div class="grow">Espaço usado</div><span class="small">${est.usage != null ? mb(est.usage) : '?'}${est.quota ? ' de ' + mb(est.quota) : ''}</span></li>
      <li><div class="grow">Versão</div><span class="small">${APP_VERSION}</span></li>
    </ul>
    <div class="row" style="margin-top:10px">${installEvt ? `<button class="primary" id="inst">${ic('install')} Instalar app</button>` : ''}${persisted ? '' : `<button id="persist">Proteger dados</button>`}</div>
    <p class="small">Os dados ficam só neste dispositivo (fase 1). Faça cópias regulares.</p></div>
  <div class="card"><h2>Dados</h2>
    <div class="row"><button id="xItems">${ic('download')} Itens CSV</button><button id="xEvents">${ic('download')} Eventos CSV</button><button id="xTags">${ic('download')} Etiquetas CSV</button></div>
    <div class="row" style="margin-top:8px"><button id="xBackup" class="primary">${ic('download')} Cópia completa (com fotos)</button>
    <label class="btn" style="margin:0;color:var(--ink);font-weight:500">${ic('upload')} Restaurar cópia<input type="file" id="rBackup" accept=".json" hidden></label></div>
    <div class="row" style="margin-top:8px"><button id="wipe" class="ghost" style="color:var(--bad)">${ic('trash')} Apagar todos os dados</button></div></div>
  </div></div>`;
  $$('[data-k]').forEach((el) => (el.onchange = () => setSetting(el.dataset.k, el.value)));
  $('#sound').onchange = (e) => setSetting('sound', e.target.checked);
  $('#torch').onchange = (e) => setSetting('torch', e.target.checked);
  $('#showKey').onclick = () => ($('#key').textContent = key);
  $('#setKey').onclick = async () => {
    const v = ((await promptBox('Chave (32 caracteres hexadecimais)')) || '').trim().toUpperCase();
    if (!/^[0-9A-F]{32}$/.test(v)) return v && toast('Chave inválida');
    await setSetting('lockKey', v); toast('Chave guardada'); render();
  };
  $('#newKey').onclick = async () => {
    if (!(await confirmBox('Gerar uma chave nova? As etiquetas já bloqueadas com a chave antiga deixam de poder ser regravadas com este dispositivo.', 'Gerar', true))) return;
    await setSetting('lockKey', randomKey()); render();
  };
  $('#inst') && ($('#inst').onclick = install);
  $('#persist') && ($('#persist').onclick = async () => { const ok = await navigator.storage?.persist?.(); toast(ok ? 'Dados protegidos' : 'O browser não permitiu (instale a app e tente de novo)'); render(); });
  const stamp = new Date().toISOString().slice(0, 10);
  $('#xItems').onclick = async () => download(`itens_${stamp}.csv`, toCsv(await db.all('items'), ['code', 'type', 'area', 'number', 'size', 'status', 'notes', 'created']));
  $('#xEvents').onclick = async () => download(`eventos_${stamp}.csv`, toCsv((await db.all('events')).map((e) => ({ ...e, reasons: e.reasons?.join('|') })), ['id', 'time', 'item', 'kind', 'piece', 'reasons', 'note', 'photo', 'person', 'device', 'tid']));
  $('#xTags').onclick = async () => download(`etiquetas_${stamp}.csv`, toCsv(await db.all('tags'), ['tid', 'epc', 'item', 'piece', 'locked', 'active', 'written']));
  $('#xBackup').onclick = async () => { download(`fmv-epi-copia_${stamp}.json`, JSON.stringify(await backup()), 'application/json'); await setSetting('lastBackup', new Date().toISOString()); };
  $('#rBackup').onchange = async (e) => {
    try { await restore(JSON.parse(await e.target.files[0].text())); toast('Cópia restaurada'); render(); } catch (err) { toast(err.message); }
  };
  $('#wipe').onclick = async () => {
    if (!(await confirmBox('Apagar todos os itens, etiquetas, eventos e fotos deste dispositivo? (A chave fica.)', 'Apagar tudo', true))) return;
    for (const s of ['items', 'tags', 'events', 'photos']) await db.clear(s);
    toast('Dados apagados'); render();
  };
};

// ---------- offline, install, updates ----------
let installEvt = null;
async function install() {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice;
  installEvt = null; $('#installBtn').hidden = true; render();
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#installBtn').hidden = false; });
window.addEventListener('appinstalled', () => { installEvt = null; $('#installBtn').hidden = true; toast('App instalada'); navigator.storage?.persist?.(); });
$('#installBtn').onclick = install;

const net = () => ($('#netPill').hidden = navigator.onLine);
window.addEventListener('online', net); window.addEventListener('offline', net); net();

async function storeInfo() {
  const n = (await db.all('items')).length;
  $('#storeInfo').textContent = `${n} itens neste dispositivo · v${APP_VERSION}`;
}

async function setupSW() {
  if (!('serviceWorker' in navigator) || !(location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) return;
  const reg = await navigator.serviceWorker.register('sw.js');
  const offer = (w) => {
    $('#updateBar').hidden = false;
    $('#updateBtn').onclick = () => w.postMessage('skipWaiting');
  };
  if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w); });
  });
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading && !$('#updateBar').hidden) { reloading = true; location.reload(); } });
  setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
}

// ---------- start ----------
$('#readerPill').onclick = () => go('reader');
if (!(await getSetting('lockKey'))) await setSetting('lockKey', randomKey());
navigator.storage?.persist?.().catch(() => {});
setupSW().catch(console.warn);
storeInfo();
render();
