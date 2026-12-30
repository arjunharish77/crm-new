import { z } from "zod";

// The look of a portal and of each of its parts. Only checked values: numbers, names from a list and colours. The
// CSS is made from them here, so nothing a person or an AI app writes in a style can become other CSS.

export const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
export const COLOR_TOKENS = ["primary", "onPrimary", "accent", "onAccent", "text", "muted", "background", "surface", "border", "success", "warning", "danger", "transparent"] as const;
export type ColorToken = (typeof COLOR_TOKENS)[number];
export const colorValue = z.union([z.enum(COLOR_TOKENS), z.string().regex(HEX, "Use a colour such as #1f6feb or a colour of the theme")]);
const hex = z.string().regex(HEX, "Use a colour such as #1f6feb");

// Fonts that need no outside request: the visitor's own system fonts, or a font the workspace uploaded ("asset:<id>").
export const SYSTEM_FONTS: Record<string, { label: string; stack: string }> = {
  system: { label: "System (clean)", stack: 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif' },
  humanist: { label: "Humanist", stack: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", "Noto Sans", sans-serif' },
  geometric: { label: "Geometric", stack: 'Avenir, Montserrat, Corbel, "URW Gothic", "Noto Sans", sans-serif' },
  grotesque: { label: "Grotesque", stack: '"Helvetica Neue", Helvetica, Arial, "Noto Sans", sans-serif' },
  serif: { label: "Serif", stack: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, "Noto Serif", serif' },
  oldstyle: { label: "Old style serif", stack: '"Iowan Old Style", "Palatino Linotype", Palatino, "URW Palladio L", "Noto Serif", serif' },
  slab: { label: "Slab serif", stack: 'Rockwell, "Rockwell Nova", "Roboto Slab", "DejaVu Serif", "Noto Serif", serif' },
  rounded: { label: "Rounded", stack: 'ui-rounded, "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, "Noto Sans", sans-serif' },
  mono: { label: "Monospace", stack: 'ui-monospace, "Cascadia Code", Menlo, Consolas, monospace' },
};
export const ASSET_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const fontValue = z.string().refine((value) => value in SYSTEM_FONTS || (value.startsWith("asset:") && ASSET_ID.test(value.slice(6))), "Choose a font from the list or one you uploaded");

export const SHADOWS = {
  none: "none", small: "0 1px 2px rgb(0 0 0 / .08)", medium: "0 4px 14px rgb(0 0 0 / .10)", large: "0 14px 40px rgb(0 0 0 / .16)",
} as const;

export const themeSchema = z.strictObject({
  colors: z.strictObject({
    primary: hex, onPrimary: hex, accent: hex, onAccent: hex, text: hex, muted: hex, background: hex, surface: hex, border: hex,
    success: hex, warning: hex, danger: hex,
  }),
  headingFont: fontValue, bodyFont: fontValue,
  baseSize: z.number().min(13).max(22),
  /** How much bigger each heading level is than the one below. */
  scale: z.number().min(1.05).max(1.6),
  headingWeight: z.number().int().min(300).max(900),
  lineHeight: z.number().min(1.2).max(2),
  radius: z.number().min(0).max(40),
  /** One step of spacing in px. */
  spacing: z.number().min(2).max(16),
  contentWidth: z.number().int().min(480).max(1920),
  shadow: z.enum(["none", "small", "medium", "large"]),
  buttons: z.strictObject({ radius: z.number().min(0).max(60), weight: z.number().int().min(300).max(900), uppercase: z.boolean(), size: z.enum(["small", "medium", "large"]) }),
  fields: z.strictObject({ radius: z.number().min(0).max(40), look: z.enum(["outline", "filled", "underline"]) }),
});
export type PortalTheme = z.infer<typeof themeSchema>;

export const DEFAULT_THEME: PortalTheme = {
  colors: {
    primary: "#1d4ed8", onPrimary: "#ffffff", accent: "#0f766e", onAccent: "#ffffff", text: "#111827", muted: "#4b5563", background: "#ffffff",
    surface: "#f5f7fa", border: "#d5dae1", success: "#15803d", warning: "#a16207", danger: "#b91c1c",
  },
  headingFont: "system", bodyFont: "system", baseSize: 16, scale: 1.25, headingWeight: 700, lineHeight: 1.55, radius: 10, spacing: 8, contentWidth: 1120,
  shadow: "small", buttons: { radius: 8, weight: 600, uppercase: false, size: "medium" }, fields: { radius: 8, look: "outline" },
};

const px = (min: number, max: number) => z.number().min(min).max(max);
const side = px(0, 400);
const sides = z.strictObject({ top: side.optional(), right: side.optional(), bottom: side.optional(), left: side.optional() });
const margins = z.strictObject({ top: px(-400, 400).optional(), right: px(-400, 400).optional(), bottom: px(-400, 400).optional(), left: px(-400, 400).optional() });
const length = z.union([z.enum(["auto", "full", "fit"]), px(0, 2400), z.string().regex(/^(?:100|[1-9]?\d)(?:\.\d{1,2})?%$/, "Use a number of pixels, a percentage such as 50%, auto, full or fit")]);

/** One screen size's look. Everything is optional; what isn't set follows the theme or the block's own look. */
export const styleValuesSchema = z.strictObject({
  hidden: z.boolean(),
  padding: sides, margin: margins, gap: px(0, 200),
  width: length, maxWidth: length, minHeight: px(0, 1600), height: length,
  direction: z.enum(["row", "column", "row-reverse", "column-reverse"]), wrap: z.boolean(),
  align: z.enum(["start", "center", "end", "stretch"]), justify: z.enum(["start", "center", "end", "between", "around"]), selfAlign: z.enum(["start", "center", "end", "stretch"]),
  /** Columns of a grid or a row of columns: a number of equal ones, or their widths compared with each other. */
  columns: z.union([z.number().int().min(1).max(12), z.array(px(0.1, 12)).min(1).max(12)]),
  span: z.number().int().min(1).max(12), grow: z.boolean(), order: z.number().int().min(-20).max(20),
  background: colorValue,
  gradient: z.strictObject({ from: colorValue, to: colorValue, angle: z.number().min(0).max(360) }),
  backgroundImage: z.strictObject({ assetId: z.string().regex(ASSET_ID), fit: z.enum(["cover", "contain", "repeat"]).default("cover"), position: z.enum(["center", "top", "bottom", "left", "right"]).default("center"), overlay: colorValue.optional(), overlayOpacity: z.number().min(0).max(1).optional() }),
  color: colorValue, font: z.enum(["heading", "body"]), fontSize: px(8, 160), fontWeight: z.number().int().min(100).max(900), lineHeight: z.number().min(0.8).max(3), letterSpacing: px(-5, 20),
  textAlign: z.enum(["start", "center", "end", "justify"]), italic: z.boolean(), uppercase: z.boolean(), underline: z.boolean(),
  radius: px(0, 200), shadow: z.enum(["none", "small", "medium", "large"]), opacity: z.number().min(0).max(1),
  border: z.strictObject({ width: px(0, 20), color: colorValue, style: z.enum(["solid", "dashed", "dotted"]).default("solid"), sides: z.array(z.enum(["top", "right", "bottom", "left"])).max(4).optional() }),
  fit: z.enum(["cover", "contain"]), aspect: z.enum(["auto", "1/1", "4/3", "3/2", "16/9", "21/9", "3/4", "9/16"]), overflow: z.enum(["visible", "hidden"]),
  sticky: z.boolean(),
}).partial();
export type StyleValues = z.infer<typeof styleValuesSchema>;

export const nodeStyleSchema = z.strictObject({
  base: styleValuesSchema.optional(), tablet: styleValuesSchema.optional(), phone: styleValuesSchema.optional(),
  hover: styleValuesSchema.pick({ background: true, color: true, shadow: true, opacity: true, border: true, underline: true }).extend({ lift: z.boolean().optional(), zoom: z.boolean().optional() }).optional(),
  animation: z.enum(["none", "fade", "rise", "slide-left", "slide-right", "zoom"]).optional(),
  /** Turns the theme's colours round for this part and what is in it. */
  dark: z.boolean().optional(),
}).partial();
export type NodeStyle = z.infer<typeof nodeStyleSchema>;

export const TABLET_WIDTH = 1023;
export const PHONE_WIDTH = 639;

const cssColor = (value: string) => value === "transparent" ? "transparent" : value.startsWith("#") ? value : `var(--p-${value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)})`;
const cssLength = (value: string | number) => typeof value === "number" ? `${value}px` : value === "full" ? "100%" : value === "fit" ? "fit-content" : value;
const FLEX: Record<string, string> = { start: "flex-start", end: "flex-end", center: "center", stretch: "stretch", between: "space-between", around: "space-around" };

export function fontStack(value: string): string {
  if (value.startsWith("asset:") && ASSET_ID.test(value.slice(6))) return `"pf-${value.slice(6)}", ${SYSTEM_FONTS.system.stack}`;
  return SYSTEM_FONTS[value]?.stack ?? SYSTEM_FONTS.system.stack;
}

/** The CSS declarations of one screen size. `assetUrl` turns a picture's id into its address on this portal. */
export function styleDeclarations(values: StyleValues | undefined, assetUrl: (id: string) => string): string {
  if (!values) return "";
  const out: string[] = [];
  const put = (name: string, value: string | number | undefined | null) => { if (value !== undefined && value !== null && value !== "") out.push(`${name}:${value}`); };
  for (const [name, box] of [["padding", values.padding], ["margin", values.margin]] as const) {
    for (const part of ["top", "right", "bottom", "left"] as const) if (box?.[part] !== undefined) put(`${name}-${part}`, `${box[part]}px`);
  }
  if (values.gap !== undefined) put("gap", `${values.gap}px`);
  if (values.width !== undefined) put("width", cssLength(values.width));
  if (values.maxWidth !== undefined) put("max-width", values.maxWidth === "auto" ? "none" : cssLength(values.maxWidth));
  if (values.minHeight !== undefined) put("min-height", `${values.minHeight}px`);
  if (values.height !== undefined) put("height", cssLength(values.height));
  put("flex-direction", values.direction);
  if (values.wrap !== undefined) put("flex-wrap", values.wrap ? "wrap" : "nowrap");
  if (values.align) put("align-items", FLEX[values.align]);
  if (values.justify) put("justify-content", FLEX[values.justify]);
  if (values.selfAlign) put("align-self", FLEX[values.selfAlign]);
  if (values.columns !== undefined) put("grid-template-columns", typeof values.columns === "number" ? `repeat(${values.columns},minmax(0,1fr))` : values.columns.map((part) => `minmax(0,${part}fr)`).join(" "));
  if (values.span !== undefined) put("grid-column", `span ${values.span}`);
  if (values.grow !== undefined) put("flex-grow", values.grow ? 1 : 0);
  put("order", values.order);
  if (values.background) put("background-color", cssColor(values.background));
  const layers: string[] = [];
  if (values.gradient) layers.push(`linear-gradient(${values.gradient.angle}deg,${cssColor(values.gradient.from)},${cssColor(values.gradient.to)})`);
  if (values.backgroundImage) {
    const image = values.backgroundImage;
    if (image.overlay) { const tint = `color-mix(in srgb,${cssColor(image.overlay)} ${Math.round((image.overlayOpacity ?? 0.5) * 100)}%,transparent)`; layers.push(`linear-gradient(${tint},${tint})`); }
    layers.push(`url("${assetUrl(image.assetId)}")`);
    put("background-size", image.fit === "repeat" ? "auto" : image.fit); put("background-position", image.position); put("background-repeat", image.fit === "repeat" ? "repeat" : "no-repeat");
  }
  if (layers.length) put("background-image", layers.join(","));
  if (values.color) put("color", cssColor(values.color));
  if (values.font) put("font-family", `var(--p-font-${values.font})`);
  if (values.fontSize !== undefined) put("font-size", `${values.fontSize / 16}rem`);
  put("font-weight", values.fontWeight); put("line-height", values.lineHeight);
  if (values.letterSpacing !== undefined) put("letter-spacing", `${values.letterSpacing}px`);
  put("text-align", values.textAlign);
  if (values.italic !== undefined) put("font-style", values.italic ? "italic" : "normal");
  if (values.uppercase !== undefined) put("text-transform", values.uppercase ? "uppercase" : "none");
  if (values.underline !== undefined) put("text-decoration", values.underline ? "underline" : "none");
  if (values.radius !== undefined) put("border-radius", `${values.radius}px`);
  if (values.shadow) put("box-shadow", SHADOWS[values.shadow]);
  put("opacity", values.opacity);
  if (values.border) {
    const line = `${values.border.width}px ${values.border.style ?? "solid"} ${cssColor(values.border.color)}`;
    if (values.border.sides?.length) for (const part of values.border.sides) put(`border-${part}`, line); else put("border", line);
  }
  put("object-fit", values.fit);
  if (values.aspect) put("aspect-ratio", values.aspect);
  put("overflow", values.overflow);
  if (values.sticky) { put("position", "sticky"); put("top", "0"); put("z-index", 20); }
  return out.join(";");
}

/** The colours, fonts and sizes of the whole portal as CSS variables on its root. */
export function themeVariables(theme: PortalTheme): string {
  const names = Object.entries(theme.colors).map(([key, value]) => `--p-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`);
  const size = (level: number) => `${Math.round((theme.baseSize / 16) * theme.scale ** level * 1000) / 1000}rem`;
  return [
    ...names, `--p-font-heading:${fontStack(theme.headingFont)}`, `--p-font-body:${fontStack(theme.bodyFont)}`,
    `--p-size-base:${size(0)}`, `--p-size-small:${Math.round(theme.baseSize * 0.875) / 16}rem`, ...[1, 2, 3, 4, 5, 6].map((level) => `--p-size-h${level}:${size(6 - level)}`),
    `--p-heading-weight:${theme.headingWeight}`, `--p-line-height:${theme.lineHeight}`, `--p-radius:${theme.radius}px`, `--p-space:${theme.spacing}px`, `--p-content:${theme.contentWidth}px`,
    "--p-dark-background:color-mix(in srgb,var(--p-primary) 24%,#0b0f19)", "--p-dark-surface:color-mix(in srgb,var(--p-primary) 18%,#1b2230)",
    `--p-shadow:${SHADOWS[theme.shadow]}`, `--p-button-radius:${theme.buttons.radius}px`, `--p-button-weight:${theme.buttons.weight}`, `--p-button-case:${theme.buttons.uppercase ? "uppercase" : "none"}`,
    `--p-button-height:${{ small: 36, medium: 44, large: 52 }[theme.buttons.size]}px`, `--p-field-radius:${theme.fields.radius}px`,
  ].join(";");
}

/** The colours turned round for a dark part. */
export const DARK_SECTION_VARIABLES = "--p-background:var(--p-dark-background);--p-surface:var(--p-dark-surface);--p-text:#ffffff;--p-muted:#d1d5db;--p-border:rgb(255 255 255 / .24);background-color:var(--p-background);color:var(--p-text)";

/** All CSS of one node: its look, its look on a tablet and phone, and when pointed at. */
export function nodeCss(root: string, id: string, style: NodeStyle | undefined, assetUrl: (id: string) => string): string {
  if (!style) return "";
  const target = `${root} .pn-${id}`;
  const rule = (selector: string, body: string) => body ? `${selector}{${body}}` : "";
  const hover = style.hover ? [styleDeclarations(style.hover as StyleValues, assetUrl), style.hover.lift ? "transform:translateY(-3px)" : "", style.hover.zoom ? "transform:scale(1.03)" : ""].filter(Boolean).join(";") : "";
  // Hidden is worked out per screen size and written for exactly that size, so "hidden on a laptop, shown on a phone" works.
  const onLaptop = !!style.base?.hidden, onTablet = style.tablet?.hidden ?? onLaptop, onPhone = style.phone?.hidden ?? onTablet;
  const none = rule(target, "display:none !important");
  const hidden = onLaptop && onTablet && onPhone ? none : [
    onLaptop ? `@container portal (min-width:${TABLET_WIDTH + 1}px){${none}}` : "",
    onTablet ? `@container portal (min-width:${PHONE_WIDTH + 1}px) and (max-width:${TABLET_WIDTH}px){${none}}` : "",
    onPhone ? `@container portal (max-width:${PHONE_WIDTH}px){${none}}` : "",
  ].join("");
  return [
    hidden, style.dark ? rule(target, DARK_SECTION_VARIABLES) : "",
    rule(target, styleDeclarations(style.base, assetUrl)),
    hover ? `@media (hover:hover){${rule(`${target}:hover`, hover)}}` : "",
    style.tablet ? `@container portal (max-width:${TABLET_WIDTH}px){${rule(target, styleDeclarations(style.tablet, assetUrl))}}` : "",
    style.phone ? `@container portal (max-width:${PHONE_WIDTH}px){${rule(target, styleDeclarations(style.phone, assetUrl))}}` : "",
  ].join("");
}

function luminance(color: string) {
  const full = color.length === 4 ? `#${[...color.slice(1)].map((part) => part + part).join("")}` : color;
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(full.slice(at, at + 2), 16) / 255).map((part) => part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** How well two colours can be told apart (1 to 21); 4.5 is needed for ordinary text. */
export function contrast(first: string, second: string) {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}
export function resolveColor(theme: PortalTheme, value: string | undefined): string | null {
  if (!value || value === "transparent") return null;
  return value.startsWith("#") ? value : theme.colors[value as keyof PortalTheme["colors"]] ?? null;
}
