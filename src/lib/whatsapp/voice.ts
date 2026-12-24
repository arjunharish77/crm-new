// Voice messages recorded in the chat. WhatsApp shows a voice message only for one-channel Opus sound in an
// Ogg file (Meta's audio message rules, checked 23 Dec 2026). Chrome and Edge record the same Opus sound
// inside a WebM file, so it is moved into an Ogg file as it is: nothing is encoded again. Browser-safe.

/** 3 minutes stays under 512 KB at this quality; above that WhatsApp shows a download instead of a play button. */
export const MAX_VOICE_SECONDS = 180;
export const VOICE_BITS_PER_SECOND = 20_000;

const text = (bytes: Uint8Array, start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));

/** Whether an Ogg file holds one-channel Opus sound: the only kind sent as a voice message. */
export function isVoiceNote(bytes: Uint8Array): boolean {
  if (text(bytes, 0, 4) !== "OggS") return false;
  const start = 27 + (bytes[26] ?? 0);
  return text(bytes, start, 8) === "OpusHead" && bytes[start + 9] === 1;
}

// WebM is a tree of elements: an id, a size, then content. These hold others and are stepped into, which
// also covers a live recording's "size unknown"; everything else is stepped over.
const CONTAINERS = new Set([0x18538067, 0x1f43b675, 0x1654ae6b, 0xae, 0xa0]); // Segment, Cluster, Tracks, TrackEntry, BlockGroup
const CODEC_PRIVATE = 0x63a2, SIMPLE_BLOCK = 0xa3, BLOCK = 0xa1;

function readOpus(webm: Uint8Array): { head: Uint8Array; packets: Uint8Array[] } | null {
  let at = 0, head: Uint8Array | null = null;
  const packets: Uint8Array[] = [];
  const width = (first: number) => Math.clz32(first) - 23;
  while (at < webm.length) {
    const idWidth = width(webm[at]);
    if (idWidth > 4 || at + idWidth >= webm.length) break;
    let id = 0;
    for (let i = 0; i < idWidth; i++) id = id * 256 + webm[at + i];
    at += idWidth;
    const sizeWidth = width(webm[at]);
    if (sizeWidth > 8 || at + sizeWidth > webm.length) break;
    let size = webm[at] & (0xff >> sizeWidth);
    for (let i = 1; i < sizeWidth; i++) size = size * 256 + webm[at + i];
    at += sizeWidth;
    if (CONTAINERS.has(id)) continue;
    const content = webm.subarray(at, at + size);
    if (id === CODEC_PRIVATE) head = content;
    // Track number, 2 bytes of time and 1 of flags come before the sound. A recording cut short ends mid-block.
    if ((id === SIMPLE_BLOCK || id === BLOCK) && content.length === size && size > 4) {
      const skip = width(content[0]) + 3;
      if (content[skip - 1] & 0x06) return null; // several packets in one block: recorders don't write this
      packets.push(content.subarray(skip));
    }
    at += size;
  }
  return head && text(head, 0, 8) === "OpusHead" && packets.length ? { head, packets } : null;
}

/** Length of an Opus packet in samples at 48 kHz, from its first bytes (RFC 6716, section 3.1). */
function samples(packet: Uint8Array): number {
  const config = packet[0] >> 3, code = packet[0] & 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3];
  return frame * (code === 0 ? 1 : code < 3 ? 2 : (packet[1] ?? 0) & 0x3f);
}

const CRC = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
  return value >>> 0;
});

/** A WebM recording as an Ogg file with the same Opus sound, or null when it isn't one. */
export function webmToOgg(webm: Uint8Array, serial = Math.floor(Math.random() * 0xffffffff)): Uint8Array<ArrayBuffer> | null {
  const sound = readOpus(webm);
  if (!sound) return null;
  const pages: Uint8Array[] = [];
  const page = (packets: Uint8Array[], position: number, flags: number) => {
    // A packet's length is written in steps of 255, ending with a smaller number.
    const lengths = packets.flatMap((packet) => [...Array<number>(Math.floor(packet.length / 255)).fill(255), packet.length % 255]);
    const bytes = new Uint8Array(27 + lengths.length + packets.reduce((sum, packet) => sum + packet.length, 0));
    const view = new DataView(bytes.buffer);
    bytes.set([0x4f, 0x67, 0x67, 0x53, 0, flags]); // "OggS"
    view.setBigUint64(6, BigInt(position), true);
    view.setUint32(14, serial, true);
    view.setUint32(18, pages.length, true);
    bytes[26] = lengths.length;
    bytes.set(lengths, 27);
    let at = 27 + lengths.length;
    for (const packet of packets) { bytes.set(packet, at); at += packet.length; }
    let crc = 0;
    for (const byte of bytes) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ byte]) >>> 0;
    view.setUint32(22, crc, true);
    pages.push(bytes);
  };
  page([sound.head], 0, 2);
  const maker = new TextEncoder().encode("Unnatify");
  const tags = new Uint8Array(8 + 4 + maker.length + 4);
  tags.set(new TextEncoder().encode("OpusTags"));
  new DataView(tags.buffer).setUint32(8, maker.length, true);
  tags.set(maker, 12);
  page([tags], 0, 0);
  let position = 0, waiting: Uint8Array[] = [], segments = 0;
  sound.packets.forEach((packet, index) => {
    const needed = Math.floor(packet.length / 255) + 1;
    if (segments + needed > 255) { page(waiting, position, 0); waiting = []; segments = 0; }
    waiting.push(packet);
    segments += needed;
    position += samples(packet);
    // About a second a page, so a player can start and jump quickly.
    if (index === sound.packets.length - 1) page(waiting, position, 4);
    else if (waiting.length >= 50) { page(waiting, position, 0); waiting = []; segments = 0; }
  });
  const file = new Uint8Array(pages.reduce((sum, bytes) => sum + bytes.length, 0));
  let at = 0;
  for (const bytes of pages) { file.set(bytes, at); at += bytes.length; }
  return file;
}

/** "1:05" */
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
