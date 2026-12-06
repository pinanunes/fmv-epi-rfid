// Reader drivers. Both expose the same API:
//   connect() / disconnect() / info() / inventory(ms, dbm, wantTid) -> [{epc, tid?, rssi}]
//   write({tid, epc, pwd, dbm, lock}) -> {ok, step?, m?}
//   onButton = (pressed) => {}, onDisconnect = () => {}
// BLE protocol: Nordic UART Service, one JSON object per line (ARCHITECTURE.md §5).
import { hex } from './epc.js';

const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // app -> reader (write)
const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // reader -> app (notify)

export class BleReader {
  constructor() { this.q = 0; this.pending = new Map(); this.buf = ''; this.kind = 'ble'; }

  static supported() { return !!navigator.bluetooth; }

  async connect() {
    this.dev = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'FMV-RFID' }], optionalServices: [NUS] });
    this.dev.addEventListener('gattserverdisconnected', () => {
      for (const p of this.pending.values()) p.reject(new Error('Leitor desligado'));
      this.pending.clear();
      this.onDisconnect?.();
    });
    const gatt = await this.dev.gatt.connect();
    const svc = await gatt.getPrimaryService(NUS);
    this.rx = await svc.getCharacteristic(NUS_RX);
    this.tx = await svc.getCharacteristic(NUS_TX);
    await this.tx.startNotifications();
    this.tx.addEventListener('characteristicvaluechanged', (e) => this._data(e.target.value));
    this.name = this.dev.name;
    return this.info();
  }

  disconnect() { this.dev?.gatt?.disconnect(); }

  _data(dv) {
    this.buf += new TextDecoder().decode(dv);
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { console.warn('BLE linha inválida', line); continue; }
      this._msg(m);
    }
  }

  _msg(m) {
    if (m.e === 'btn') return this.onButton?.(!!m.s);
    const p = this.pending.get(m.q);
    if (!p) return;
    if (m.e === 'tag') { p.tags.set(m.tid || m.epc, m); return; }
    this.pending.delete(m.q); clearTimeout(p.timer);
    if (m.e === 'err') p.reject(new Error(m.m || 'Erro do leitor'));
    else if (m.e === 'done') p.resolve([...p.tags.values()]);
    else p.resolve(m);
  }

  async _send(cmd, timeoutMs = 5000) {
    const q = (this.q = (this.q % 9999) + 1);
    const line = JSON.stringify({ ...cmd, q }) + '\n';
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(q); reject(new Error('Sem resposta do leitor')); }, timeoutMs);
      this.pending.set(q, { resolve, reject, timer, tags: new Map() });
    });
    const bytes = new TextEncoder().encode(line);
    for (let i = 0; i < bytes.length; i += 180) await this.rx.writeValueWithoutResponse(bytes.slice(i, i + 180));
    return p;
  }

  info() { return this._send({ c: 'info' }); }
  inventory(ms = 1000, dbm, tid = false) { return this._send({ c: 'inv', ms, dbm, tid }, ms + 4000 + (tid ? 3000 : 0)); }
  write({ tid, epc, pwd, dbm, lock = true }) { return this._send({ c: 'write', tid, epc, pwd, dbm, lock }, 8000); }
}

// ---------- Simulated reader: a virtual field of tags, kept in localStorage ----------
const SIM_KEY = 'fmv-ppe-sim';
export class SimReader {
  constructor() {
    this.kind = 'sim'; this.name = 'Leitor simulado';
    const s = JSON.parse(localStorage.getItem(SIM_KEY) || '{}');
    this.tags = s.tags || {};       // tid -> {tid, epc, pwd, locked}
    this.field = s.field || [];     // tids currently in front of the antenna
    this.failNext = false;
  }
  _save() { localStorage.setItem(SIM_KEY, JSON.stringify({ tags: this.tags, field: this.field })); this.onChange?.(); }
  async connect() { await sleep(300); return this.info(); }
  disconnect() { this.onDisconnect?.(); }
  async info() { return { e: 'info', fw: 'sim-1.0', region: 'EU', dbm: 26, sim: true }; }

  addBlank() {
    const tid = 'E2801191' + hex(crypto.getRandomValues(new Uint8Array(8)));
    const epc = 'E28068940000' + hex(crypto.getRandomValues(new Uint8Array(6)));
    this.tags[tid] = { tid, epc, pwd: '00000000', locked: false };
    this.field.push(tid); this._save();
  }
  addForeign() {
    const tid = 'E2003412' + hex(crypto.getRandomValues(new Uint8Array(8)));
    this.tags[tid] = { tid, epc: '3034257BF7194E4000001A85', pwd: '00000000', locked: false };
    this.field.push(tid); this._save();
  }
  toggle(tid) {
    this.field = this.field.includes(tid) ? this.field.filter((t) => t !== tid) : [...this.field, tid];
    this._save();
  }
  clearField() { this.field = []; this._save(); }
  forget(tid) { delete this.tags[tid]; this.field = this.field.filter((t) => t !== tid); this._save(); }

  async inventory(ms = 1000) {
    await sleep(Math.min(ms, 600));
    return this.field.map((tid) => ({ e: 'tag', tid, epc: this.tags[tid].epc, rssi: -40 - Math.round(Math.random() * 25) }));
  }

  async write({ tid, epc, pwd, lock = true }) {
    await sleep(700);
    if (!this.field.includes(tid)) return { e: 'wrote', ok: false, step: 'select', m: 'Etiqueta saiu do campo' };
    if (this.field.length > 1) return { e: 'wrote', ok: false, step: 'select', m: `${this.field.length} etiquetas no campo` };
    if (this.failNext) { this.failNext = false; return { e: 'wrote', ok: false, step: 'verify', m: 'Leitura de verificação diferente' }; }
    const t = this.tags[tid];
    if (t.locked && t.pwd !== pwd) return { e: 'wrote', ok: false, step: 'access', m: 'Etiqueta bloqueada com outra palavra-passe' };
    t.epc = epc; t.pwd = pwd; t.locked = !!lock; this._save();
    return { e: 'wrote', ok: true, epc, locked: t.locked };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
