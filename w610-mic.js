// w610-mic.js — le micro des lunettes W610, reçu en Bluetooth web, rendu en fichier audio standard.
//
// Module autonome (aucune dépendance, ES module) pour une page ouverte dans un navigateur qui sait faire
// du Web Bluetooth (Bluefy sur iPhone, Chrome ailleurs). Il fait trois choses :
//   1. FrameAssembler : notifications BLE -> trames  BC | cmd | longueur(2, LE) | crc16(2, LE) | charge
//   2. MicCapture     : trames -> « prises de parole » délimitées par le bouton IA des lunettes
//   3. opusPacketsToOgg : les paquets d'une prise -> un fichier Ogg Opus que tout outil sait lire
//
// Ce que les lunettes envoient sur la caractéristique de notification, sans qu'on leur demande rien :
//   73 | 03 01      appui sur le bouton IA (ou « Hey Cyan »)
//   59 | <40 o>     micro : UN paquet Opus standard par trame (SILK, 16 kHz, mono, 20 ms), ~50 par seconde
//   73 | 0a 01      fin de la prise, 0,2 à 0,4 s après l'appui de fin
// Rien n'est écrit dans les lunettes par ce module. Preuves et mesures : ../docs/AUDIO_REVERSE.md
//
// Les sorties sont identiques, à l'octet près, à celles de ../w610/proto.py, session.py et ogg.py
// (vérifié par tests/test_web_module.py sur la capture réelle).

export const SERVICE_UUID = 'de5bf728-d711-4e47-af26-65e3012a5dc7';
export const NOTIFY_UUID = 'de5bf729-d711-4e47-af26-65e3012a5dc7';

export const CMD_MIC_AUDIO = 0x59;
export const CMD_EVENT = 0x73;
export const EVENT_VOICE_START = 0x03;
export const EVENT_VOICE_END = 0x0a;

const MAGIC = 0xbc;
const HEADER_LEN = 6;

/** Web Bluetooth hands a DataView; accept that, an ArrayBuffer or a Uint8Array. */
function toBytes(x) {
  if (x instanceof Uint8Array) return x;
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  throw new TypeError('attendu : DataView, ArrayBuffer ou Uint8Array');
}

/** CRC-16/MODBUS (poly 0xA001, init 0xFFFF) of the payload, as the glasses compute it. */
export function crc16Modbus(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) crc = (crc & 1) ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

/**
 * Notifications -> frames. One notification is one frame in every capture so far, but nothing guarantees
 * it, so this parses a byte stream: it checks length and CRC and resynchronises on the next 0xBC after
 * garbage or a lost chunk, without losing the frames that follow.
 */
export class FrameAssembler {
  constructor({ maxPayload = 4096, staleMs = 500 } = {}) {
    this.maxPayload = maxPayload;
    this.staleMs = staleMs;
    this.buf = new Uint8Array(0);
    this.headSince = null;
    this.crcErrors = 0;
    this.droppedBytes = 0;
  }

  reset() {
    this.buf = new Uint8Array(0);
    this.headSince = null;
  }

  /** @returns {{cmd: number, payload: Uint8Array}[]} */
  feed(chunk, now = Date.now()) {
    chunk = toBytes(chunk);
    let buf = this.buf;
    if (buf.length && this.headSince !== null && now - this.headSince > this.staleMs) {
      this.droppedBytes += 1;          // the rest of a half-received frame never came
      buf = buf.subarray(1);
    }
    const joined = new Uint8Array(buf.length + chunk.length);
    joined.set(buf, 0);
    joined.set(chunk, buf.length);
    buf = joined;

    const frames = [];
    let pos = 0;
    for (;;) {
      const start = buf.indexOf(MAGIC, pos);
      if (start < 0) {
        this.droppedBytes += buf.length - pos;
        pos = buf.length;
        break;
      }
      this.droppedBytes += start - pos;
      pos = start;
      if (buf.length - pos < HEADER_LEN) break;
      const length = buf[pos + 2] | (buf[pos + 3] << 8);
      if (length > this.maxPayload) {
        this.droppedBytes += 1;
        pos += 1;
        continue;
      }
      const total = HEADER_LEN + length;
      if (buf.length - pos < total) break;
      const payload = buf.slice(pos + HEADER_LEN, pos + total);
      if ((buf[pos + 4] | (buf[pos + 5] << 8)) !== crc16Modbus(payload)) {
        this.crcErrors += 1;
        this.droppedBytes += 1;
        pos += 1;
        continue;
      }
      frames.push({ cmd: buf[pos + 1], payload });
      pos += total;
    }
    this.buf = buf.slice(pos);
    this.headSince = this.buf.length ? now : null;
    return frames;
  }
}

/**
 * Frames -> takes. A take runs from the press on the AI button (73 03) to the glasses' own end marker
 * (73 0a); it is also closed here if the glasses fall silent without saying so.
 *
 *   const mic = new MicCapture({ onStart: () => ..., onEnd: (take) => ... });
 *   characteristic.addEventListener('characteristicvaluechanged', (e) => mic.handleNotification(e.target.value));
 *   setInterval(() => mic.tick(), 200);
 *
 * take = { packets: Uint8Array[], seconds, reason, startedAt, endedAt, startArg }
 * reason: 'glasses' (normal) | 'new press' (the user pressed again: drop it) | 'stream stalled' | 'no audio' | 'max length'
 */
export class MicCapture {
  constructor({ onStart = null, onEnd = null, onFrame = null, stallMs = 1500, noAudioMs = 5000, maxMs = 30000 } = {}) {
    this.onStart = onStart;
    this.onEnd = onEnd;
    this.onFrame = onFrame;           // every frame, mic or not, for a page that wants the other events too
    this.stallMs = stallMs;
    this.noAudioMs = noAudioMs;
    this.maxMs = maxMs;
    this.assembler = new FrameAssembler();
    this.current = null;
    this.lastPacketAt = 0;
  }

  get listening() {
    return this.current !== null;
  }

  /** Feed the raw value of a notification. */
  handleNotification(value, now = Date.now()) {
    for (const frame of this.assembler.feed(value, now)) this.handleFrame(frame, now);
  }

  /** Feed an already parsed frame (for a page that has its own frame parser). */
  handleFrame(frame, now = Date.now()) {
    if (this.onFrame) this.onFrame(frame);
    const p = frame.payload;
    if (frame.cmd === CMD_MIC_AUDIO) {
      if (this.current === null) this._open(now, null);     // audio without a start marker: keep it anyway
      this.current.packets.push(p);
      this.lastPacketAt = now;
    } else if (frame.cmd === CMD_EVENT && p.length && p[0] === EVENT_VOICE_START) {
      if (this.current !== null) this._close(now, 'new press');
      this._open(now, p.length > 1 ? p[1] : null);
    } else if (frame.cmd === CMD_EVENT && p.length && p[0] === EVENT_VOICE_END) {
      if (this.current !== null) this._close(now, 'glasses');
    }
  }

  /** Call a few times per second: closes a take the glasses never closed. */
  tick(now = Date.now()) {
    const t = this.current;
    if (t === null) return;
    if (t.packets.length && now - this.lastPacketAt > this.stallMs) this._close(now, 'stream stalled');
    else if (!t.packets.length && now - t.startedAt > this.noAudioMs) this._close(now, 'no audio');
    else if (now - t.startedAt > this.maxMs) this._close(now, 'max length');
  }

  /** Drop the current take without reporting it (disconnection). */
  abort() {
    this.current = null;
    this.assembler.reset();
  }

  _open(now, startArg) {
    this.current = { packets: [], startedAt: now, endedAt: null, reason: '', startArg, seconds: 0 };
    this.lastPacketAt = now;
    if (this.onStart) this.onStart(this.current);
  }

  _close(now, reason) {
    const take = this.current;
    this.current = null;
    take.endedAt = now;
    take.reason = reason;
    take.seconds = take.packets.length * 0.02;
    if (this.onEnd) this.onEnd(take);
  }
}

// ---- Ogg Opus (RFC 7845) ---------------------------------------------------------------------------

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  return table;
})();

/** The Ogg page checksum: CRC-32, polynomial 0x04C11DB7, no reflection, initial value 0. */
export function oggCrc(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

function oggPage(packets, granule, serial, sequence, flags) {
  const lacing = [];
  let bodyLength = 0;
  for (const p of packets) {
    for (let n = Math.floor(p.length / 255); n > 0; n--) lacing.push(255);
    lacing.push(p.length % 255);
    bodyLength += p.length;
  }
  if (lacing.length > 255) throw new RangeError('trop de paquets pour une page Ogg');
  const page = new Uint8Array(27 + lacing.length + bodyLength);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0);                    // "OggS"
  page[4] = 0;                                              // version
  page[5] = flags;
  view.setUint32(6, granule >>> 0, true);                   // 64-bit granule position, low then high
  view.setUint32(10, Math.floor(granule / 4294967296), true);
  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, sequence >>> 0, true);
  view.setUint32(22, 0, true);                              // checksum, filled in below
  page[26] = lacing.length;
  page.set(lacing, 27);
  let pos = 27 + lacing.length;
  for (const p of packets) {
    page.set(p, pos);
    pos += p.length;
  }
  view.setUint32(22, oggCrc(page), true);
  return page;
}

/**
 * An Ogg Opus file made of raw Opus packets (mono, 20 ms each): what the glasses send, made readable by
 * ffmpeg, Whisper, VLC or an <audio> element.
 * @param {Uint8Array[]} packets the payloads of the 0x59 frames, in order
 * @returns {Uint8Array}
 */
export function opusPacketsToOgg(packets, { serial = 0x57363130, packetsPerPage = 50, preSkip = 0, vendor = 'w610' } = {}) {
  packets = Array.from(packets, toBytes);
  packets.forEach((p, i) => {
    if (!(p.length > 0 && p.length < 255 * 255)) throw new RangeError(`paquet ${i} de taille impossible (${p.length} octets)`);
  });
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  const hv = new DataView(head.buffer);
  head[8] = 1;                          // version
  head[9] = 1;                          // channels
  hv.setUint16(10, preSkip, true);
  hv.setUint32(12, 16000, true);        // input sample rate (informative)
  hv.setInt16(16, 0, true);             // output gain
  head[18] = 0;                         // channel mapping family
  const v = new TextEncoder().encode(vendor);
  const tags = new Uint8Array(8 + 4 + v.length + 4);
  tags.set(new TextEncoder().encode('OpusTags'), 0);
  new DataView(tags.buffer).setUint32(8, v.length, true);
  tags.set(v, 12);

  const pages = [oggPage([head], 0, serial, 0, 0x02), oggPage([tags], 0, serial, 1, 0x00)];
  let sequence = 2;
  let done = 0;
  if (!packets.length) {
    pages.push(oggPage([], 0, serial, sequence, 0x04));
  } else {
    for (let start = 0; start < packets.length; start += packetsPerPage) {
      const chunk = packets.slice(start, start + packetsPerPage);
      done += chunk.length;
      pages.push(oggPage(chunk, done * 960, serial, sequence, done === packets.length ? 0x04 : 0x00));
      sequence += 1;
    }
  }
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of pages) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}
