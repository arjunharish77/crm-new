import { describe, expect, it } from "vitest";
import { clock, isVoiceNote, webmToOgg } from "@/lib/whatsapp/voice";

const ascii = (text: string) => [...Buffer.from(text, "latin1")];
const head = (channels: number) => [...ascii("OpusHead"), 1, channels, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0];
// An element: id bytes, an 8-byte size, content. "null" is a live recording's unknown size.
const element = (id: number[], content: number[] | null) => {
  const size = new Uint8Array(8);
  new DataView(size.buffer).setBigUint64(0, BigInt(content?.length ?? 0));
  return [...id, ...(content ? [0x01, ...size.slice(1)] : [0x01, 255, 255, 255, 255, 255, 255, 255]), ...(content ?? [])];
};
const packet = (length: number) => [0x48 | 0x00, ...Array(length - 1).fill(7)]; // config 9: 20 ms
const block = (sound: number[], flags = 0x80) => element([0xa3], [0x81, 0, 0, flags, ...sound]);
const webm = (blocks: number[][], channels = 1) => new Uint8Array([
  ...element([0x1a, 0x45, 0xdf, 0xa3], ascii("webm")), ...element([0x18, 0x53, 0x80, 0x67], null),
  ...element([0x16, 0x54, 0xae, 0x6b], element([0xae], [...element([0xd7], [1]), ...element([0x63, 0xa2], head(channels))])),
  ...element([0x1f, 0x43, 0xb6, 0x75], null), ...element([0xe7], [0]), ...blocks.flat(),
]);

// Reads the Ogg file back the way a player does, checking each page's checksum.
function read(ogg: Uint8Array) {
  const view = new DataView(ogg.buffer, ogg.byteOffset, ogg.byteLength);
  const packets: number[] = [], pages: Array<{ flags: number; position: number; number: number }> = [];
  let at = 0, open = 0;
  while (at < ogg.length) {
    expect(String.fromCharCode(...ogg.subarray(at, at + 4))).toBe("OggS");
    const count = ogg[at + 26], lengths = ogg.subarray(at + 27, at + 27 + count), size = 27 + count + lengths.reduce((sum, value) => sum + value, 0);
    const bytes = ogg.slice(at, at + size);
    bytes.fill(0, 22, 26);
    let crc = 0;
    for (const byte of bytes) { crc ^= byte << 24; for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1; }
    expect(view.getUint32(at + 22, true)).toBe(crc >>> 0);
    pages.push({ flags: ogg[at + 5], position: Number(view.getBigUint64(at + 6, true)), number: view.getUint32(at + 18, true) });
    for (const length of lengths) { open += length; if (length < 255) { packets.push(open); open = 0; } }
    at += size;
  }
  return { packets, pages };
}

describe("a Chrome recording as a WhatsApp voice message", () => {
  it("moves every sound packet into an Ogg file, in order, with the right length", () => {
    const lengths = Array.from({ length: 120 }, (_, index) => 40 + index), odd = [255, 510, 700];
    const ogg = webmToOgg(webm([...lengths, ...odd].map((length) => block(packet(length)))))!;
    const { packets, pages } = read(ogg);
    expect(packets).toEqual([19, 24, ...lengths, ...odd]);
    expect(pages.map((page) => page.number)).toEqual(pages.map((_, index) => index));
    expect([pages[0].flags, pages.at(-1)!.flags, pages.at(-1)!.position]).toEqual([2, 4, 123 * 960]);
    expect(isVoiceNote(ogg)).toBe(true);
  });
  it("ends the file properly when the last page is exactly full", () => {
    const { packets, pages } = read(webmToOgg(webm(Array.from({ length: 50 }, () => block(packet(60)))))!);
    expect([packets.length, pages.length, pages.at(-1)!.flags]).toEqual([52, 3, 4]);
  });
  it("keeps what was recorded before a cut", () => {
    const whole = webm([block(packet(60)), block(packet(60))]);
    expect(read(webmToOgg(whole.subarray(0, whole.length - 10))!).packets).toEqual([19, 24, 60]);
  });
  it("gives nothing for anything else", () => {
    for (const bytes of [new Uint8Array(), new Uint8Array(500), new Uint8Array(ascii("OggS and more")), webm([]), webm([block(packet(60), 0x82)])]) expect(webmToOgg(bytes)).toBeNull();
  });
  it("sends two-channel sound or another codec as a plain audio file", () => {
    expect(isVoiceNote(webmToOgg(webm([block(packet(60))], 2))!)).toBe(false);
    for (const text of ["OggS", "OggS then sound", "%PDF-1.7", ""]) expect(isVoiceNote(new Uint8Array(ascii(text)))).toBe(false);
  });
});

it("shows the time", () => expect([clock(0), clock(9.9), clock(65), clock(180)]).toEqual(["0:00", "0:09", "1:05", "3:00"]));
