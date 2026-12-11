import { ShelfPacker, type Slot } from "./packer.ts";

export const ATLAS_SIZE = 2048;

/** what the atlas's glyphs are drawn with, the same for every pane of a page; a change of any part starts it over */
export interface AtlasFont {
  readonly family: string;
  /** device pixels */
  readonly size: number;
}

/** emoji drawn in their own colours, told by what the character is, never by its pixels (no read-back) */
const COLOUR_GLYPH = /\p{Emoji_Presentation}|\ufe0f|\p{Regional_Indicator}|\u20e3/u;

export const isColourGlyph = (text: string): boolean => COLOUR_GLYPH.test(text);

/**
 * One page of glyphs for the page's one context, shared by every pane. A glyph is drawn white on transparent (a colour
 * glyph in its own colours) by a small 2D canvas and uploaded as it is: no pixel is ever read back, so a browser that
 * guards against fingerprinting by noising read-back pixels draws the same text. Slots are sized from the font's own
 * advance and line box, not a pane's rounded cell, so panes of different widths share them. When the page is full it
 * starts over and `epoch` goes up: a frame that saw the epoch move encodes again, so no frame samples two generations.
 */
export class GlyphAtlas {
  epoch = 0;
  private readonly packer = new ShelfPacker(ATLAS_SIZE, 1);
  private readonly slots = new Map<string, Slot | null>();
  private readonly scratch = new OffscreenCanvas(1, 1);
  private readonly ctx = this.scratch.getContext("2d", { willReadFrequently: false })!;
  private font: AtlasFont | null = null;
  private fontKey = "";
  private advance = 0;
  private lineBox = 0;
  private ascent = 0;

  constructor(private readonly gl: WebGL2RenderingContext, readonly texture: WebGLTexture) {}

  /** the font the glyphs are drawn in; a different one empties the atlas */
  use(font: AtlasFont): void {
    const key = `${font.family}|${font.size}`;
    if (key === this.fontKey) return;
    this.fontKey = key;
    this.font = font;
    this.ctx.font = `${font.size}px ${font.family}`;
    const metrics = this.ctx.measureText("W");
    this.advance = metrics.width;
    this.ascent = Math.ceil(metrics.fontBoundingBoxAscent);
    this.lineBox = Math.ceil(metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent);
    this.clear();
  }

  /** the font's own line box in device pixels, which a glyph's slot is as tall as */
  get glyphHeight(): number { return this.lineBox; }

  /** the baseline's distance from the top of a slot, in device pixels */
  get baselinePx(): number { return this.ascent; }

  /** a face loaded late: the font is measured again at its next use, and every glyph drawn again */
  fontsChanged(): void {
    this.fontKey = "";
    this.clear();
  }

  /** empties the atlas (full, a late font face, a new font); every pane encodes its rows again */
  clear(): void {
    this.packer.clear();
    this.slots.clear();
    this.epoch++;
  }

  /**
   * the slot of `text` drawn over `cells` columns, drawing it now if it is new; null when it draws nothing. When no room
   * is left the atlas starts over (the epoch moves) and this answers null: the caller encodes its frame again.
   */
  glyph(text: string, bold: boolean, italic: boolean, cells: number): Slot | null {
    const key = `${bold ? 1 : 0}${italic ? 1 : 0}${cells}${text}`;
    const known = this.slots.get(key);
    if (known !== undefined) return known;
    const font = this.font;
    if (!font) return null;
    const w = Math.max(1, Math.ceil(this.advance * cells)), h = Math.max(1, this.lineBox);
    const slot = this.packer.place(w, h);
    if (!slot) {
      this.clear();
      return null;
    }
    this.scratch.width = w;
    this.scratch.height = h;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);
    ctx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${font.size}px ${font.family}`;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#ffffff";
    ctx.fillText(text, 0, this.ascent);
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, slot.x, slot.y, gl.RGBA, gl.UNSIGNED_BYTE, this.scratch);
    this.slots.set(key, slot);
    return slot;
  }
}
