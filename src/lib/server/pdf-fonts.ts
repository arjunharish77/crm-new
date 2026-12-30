import path from "node:path";

// Letters for PDF files whose words people typed themselves. The fonts built into PDF know Western letters only: no
// rupee sign, no Hindi. These are the free Noto fonts (src/assets/fonts, licence in OFL.txt). Only what a text needs is
// loaded, because each font is read into memory.

type Library = Pick<typeof import("@react-pdf/renderer"), "Font">;
const FOLDER = path.join(process.cwd(), "src", "assets", "fonts"), BASE = "Noto Sans";
/** Scripts of India, by the letters they use. */
const SCRIPTS: Array<[name: string, letters: RegExp]> = [
  ["Devanagari", /[\u0900-\u097F\uA8E0-\uA8FF]/], ["Bengali", /[\u0980-\u09FF]/], ["Gurmukhi", /[\u0A00-\u0A7F]/], ["Gujarati", /[\u0A80-\u0AFF]/], ["Oriya", /[\u0B00-\u0B7F]/],
  ["Tamil", /[\u0B80-\u0BFF]/], ["Telugu", /[\u0C00-\u0C7F]/], ["Kannada", /[\u0C80-\u0CFF]/], ["Malayalam", /[\u0D00-\u0D7F]/],
];
/** Everything the fonts above can show; joiners shape Indian letters. */
const KNOWN = /[\t\n\r\u0020-\u007E\u00A0-\u052F\u0900-\u0D7F\u1E00-\u1FFF\u200B-\u200D\u2010-\u2027\u2030-\u205E\u2070-\u209C\u20A0-\u20BF\u2100-\u214F\u2190-\u2193\u2212\uA8E0-\uA8FF\uFB00-\uFB06]/u;
const registered = new Set<string>();

type Layout = (text: string, features?: unknown, ...rest: unknown[]) => unknown;
/**
 * fontkit stops with an error at some Telugu and Gurmukhi signs whose place the font leaves open. Such a piece of text
 * is set again without fine placing of signs above and below, so nobody's own words can stop their file.
 */
async function guard(library: Library, family: string) {
  for (const fontWeight of [400, 700]) {
    await library.Font.load({ fontFamily: family, fontWeight });
    const font = library.Font.getFont({ fontFamily: family, fontWeight })?.data as unknown as { layout: Layout; isGuarded?: boolean } | null | undefined;
    if (!font || font.isGuarded) continue;
    const layout = font.layout.bind(font) as Layout;
    font.isGuarded = true;
    // fontkit writes into the object it is given, and the renderer passes a list or an object.
    const without = (features: unknown) => ({ ...(Array.isArray(features) ? Object.fromEntries(features.map((name) => [String(name), true])) : features as object | undefined), abvm: false, blwm: false, mark: false, mkmk: false });
    font.layout = (text, features, ...rest) => { try { return layout(text, features, ...rest); } catch { return layout(text, without(features), ...rest); } };
  }
}

/** The font families for a text, in the order to look a letter up. Registers what is new. */
export async function pdfFamilies(library: Library, text: string): Promise<string[]> {
  const add = (family: string, files: Array<{ src: string; fontWeight: 400 | 700 }>) => { if (!registered.has(family)) { library.Font.register({ family, fonts: files.map((file) => ({ ...file, src: path.join(FOLDER, file.src) })) }); registered.add(family); } return family; };
  const families = [
    add(BASE, [{ src: "NotoSans-Regular.ttf", fontWeight: 400 }, { src: "NotoSans-Bold.ttf", fontWeight: 700 }]),
    ...SCRIPTS.filter(([, letters]) => letters.test(text)).map(([name]) => add(`${BASE} ${name}`, [400, 700].map((fontWeight) => ({ src: `NotoSans${name}-Regular.ttf`, fontWeight: fontWeight as 400 | 700 })))),
  ];
  for (const family of families) await guard(library, family);
  return families;
}
/** A letter none of the fonts has, an emoji for example, becomes a question mark instead of a wrong letter. */
export const pdfText = (text: string) => Array.from(text.normalize("NFC").replace(/[\uFE00-\uFE0F]/g, ""), (letter) => (KNOWN.test(letter) ? letter : "?")).join("");
