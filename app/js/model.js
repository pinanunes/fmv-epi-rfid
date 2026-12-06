// Items, tags and events: the stage-1 data model (same shapes as the future server tables).
import { db, getSetting } from './db.js';
import { TYPES, parseCode } from './epc.js';

export const STATUS = {
  available: { label: 'Disponível', cls: 'ok' },
  assigned: { label: 'Atribuído', cls: 'info' },
  to_inspect: { label: 'Por inspecionar', cls: 'warn' },
  dirty: { label: 'Por limpar', cls: 'bad' },
  retired: { label: 'Abatido', cls: 'muted' },
};

export const EVENT_LABEL = {
  item_created: 'Registado',
  tag_written: 'Etiqueta gravada',
  seen: 'Lido',
  returned: 'Devolvido',
  checkout: 'Levantado',
  hygiene_ok: 'Inspeção OK',
  hygiene_fail: 'Inspeção: FALHA',
  disinfected: 'Desinfetado',
  washed: 'Lavado',
  retired: 'Abatido',
};

export const FAIL_REASONS = ['Sujo', 'Com resíduos orgânicos', 'Molhado', 'Danificado', 'Falta uma peça', 'Outro'];

// What each event does to the item's status (null = no change)
const NEXT = {
  item_created: 'available', checkout: 'assigned', returned: 'to_inspect',
  hygiene_ok: 'available', hygiene_fail: 'dirty', disinfected: 'available',
  washed: 'available', retired: 'retired',
};

export async function addEvent(code, kind, extra = {}) {
  const ev = {
    item: code, kind, time: new Date().toISOString(),
    device: await getSetting('deviceName', ''), person: await getSetting('operator', ''),
    ...extra,
  };
  ev.id = await db.put('events', ev);
  const item = await db.get('items', code);
  if (item) {
    let st = NEXT[kind];
    if (item.status === 'retired' && kind !== 'retired') st = null;
    // a dirty item must be cleaned before it is available again
    if (item.status === 'dirty' && kind === 'hygiene_ok') st = null;
    if (st) item.status = st;
    item.last = { kind, time: ev.time };
    await db.put('items', item);
  }
  return ev;
}

export async function createItem({ code, size = '', notes = '' }) {
  const p = parseCode(code);
  if (!p) throw new Error(`Código inválido: ${code}`);
  if (await db.get('items', p.code)) return { item: await db.get('items', p.code), created: false };
  const item = { code: p.code, type: p.type, area: p.area, number: p.number, size: String(size), notes, status: 'available', created: new Date().toISOString() };
  await db.put('items', item);
  await addEvent(p.code, 'item_created');
  return { item: await db.get('items', p.code), created: true };
}

export const tagsOf = (code) => db.byIndex('tags', 'item', code);
export const eventsOf = async (code) => (await db.byIndex('events', 'item', code)).sort((a, b) => b.time.localeCompare(a.time));

export async function saveTag({ tid, epc, item, piece, pwdSet }) {
  // a new tag for the same item+piece replaces the old one
  for (const t of await tagsOf(item)) {
    if (t.piece === piece && t.tid !== tid && t.active) { t.active = false; await db.put('tags', t); }
  }
  await db.put('tags', { tid, epc, item, piece, locked: !!pwdSet, active: true, written: new Date().toISOString() });
}

// ---------- CSV ----------
export function parseCsv(text) {
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c;
    } else if (c === '"') q = true;
    else if (c === ',' || c === ';') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else f += c;
  }
  row.push(f);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export function toCsv(rows, cols) {
  const esc = (v) => { v = v == null ? '' : String(v); return /[",;\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n') + '\n';
}

// make_tags.py CSV (area,number,size,copies) with a chosen type, or our own export (code,size,...)
export async function importItems(text, type = 'B') {
  let made = 0, existing = 0; const bad = [];
  for (const r of parseCsv(text)) {
    const code = r.code || `${type}-${r.area}${r.number}`;
    try { (await createItem({ code, size: r.size || '', notes: r.notes || '' })).created ? made++ : existing++; }
    catch { bad.push(code); }
  }
  return { made, existing, bad };
}

export async function backup() {
  const out = {};
  for (const s of ['items', 'tags', 'events', 'settings']) out[s] = await db.all(s);
  out.photos = await Promise.all((await db.all('photos')).map(async (p) => ({ id: p.id, type: p.blob.type, data: await blobToDataUrl(p.blob) })));
  out.exported = new Date().toISOString();
  out.format = 'fmv-ppe-backup-1';
  return out;
}

export async function restore(obj) {
  if (obj.format !== 'fmv-ppe-backup-1') throw new Error('Ficheiro de cópia desconhecido');
  for (const s of ['items', 'tags', 'events', 'settings']) for (const v of obj[s] || []) await db.put(s, v);
  for (const p of obj.photos || []) await db.put('photos', { id: p.id, blob: await (await fetch(p.data)).blob() });
}

export const blobToDataUrl = (blob) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });

export { TYPES };
