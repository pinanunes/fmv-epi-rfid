// Item codes, EPC layout and per-tag lock passwords (see ARCHITECTURE.md §3).
export const TYPES = {
  B: { name: 'Botas', one: 'Par de botas', pieces: 2, clean: 'disinfected' },
  O: { name: 'Fatos', one: 'Fato', pieces: 1, clean: 'washed' },
  L: { name: 'Batas', one: 'Bata', pieces: 1, clean: 'washed' },
};
const MARK = [0xF4, 0xD0];
const VERSION = 1;

export function crc8(bytes) {
  let c = 0;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

export const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
export const unhex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));

// "B-A12", "ba12", "https://x.pt/i/B-A12" -> {type, area, number, code}
// Labels printed without a type letter ("A12", as make_tags.py makes them now) are read as `dflt` (boots).
export function parseCode(raw, dflt = 'B') {
  if (!raw) return null;
  let s = String(raw).trim().toUpperCase();
  if (s.includes('/')) s = s.split('/').filter(Boolean).pop();
  const m = s.match(/^(?:([BOL])[-_ ]?)?([A-Z])[-_ ]?0*(\d{1,5})$/);
  if (!m) return null;
  const number = parseInt(m[3], 10);
  if (number > 65535) return null;
  const type = m[1] || dflt;
  return { type, area: m[2], number, code: `${type}-${m[2]}${number}` };
}

export function encodeEpc({ type, area, number, piece }) {
  const b = new Uint8Array(12);
  b[0] = MARK[0]; b[1] = MARK[1]; b[2] = VERSION;
  b[3] = type.charCodeAt(0); b[4] = area.charCodeAt(0);
  b[5] = (number >> 8) & 0xff; b[6] = number & 0xff;
  b[7] = piece || 0;
  b[11] = crc8(b.subarray(0, 11));
  return hex(b);
}

// -> null for foreign/blank tags
export function decodeEpc(epcHex) {
  if (!epcHex || epcHex.length !== 24) return null;
  const b = unhex(epcHex);
  if (b[0] !== MARK[0] || b[1] !== MARK[1] || b[2] !== VERSION) return null;
  if (crc8(b.subarray(0, 11)) !== b[11]) return null;
  const type = String.fromCharCode(b[3]), area = String.fromCharCode(b[4]);
  if (!TYPES[type] || !/[A-Z]/.test(area)) return null;
  const number = (b[5] << 8) | b[6];
  return { type, area, number, piece: b[7], code: `${type}-${area}${number}` };
}

// 32-bit access password = first 4 bytes of HMAC-SHA256(key, TID). Never 0 (0 = unlocked).
export async function lockPassword(keyHex, tidHex) {
  const key = await crypto.subtle.importKey('raw', unhex(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, unhex(tidHex)));
  const p = hex(sig.subarray(0, 4));
  return p === '00000000' ? '00000001' : p;
}

export function randomKey() {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

export function pieceName(type, piece) {
  if (TYPES[type]?.pieces === 2) return piece === 1 ? 'Bota 1' : piece === 2 ? 'Bota 2' : '?';
  return '';
}
