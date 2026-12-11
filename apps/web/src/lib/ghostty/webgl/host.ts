import { forcedRenderer, probeGpu, RENDERER_KEY, type GpuProbe, type RendererKind } from "../rendererPick.ts";
import { ATLAS_SIZE, GlyphAtlas } from "./atlas.ts";
import { LINES_PER_CELL } from "./lines.ts";
import { GLYPH_FLOATS, GLYPH_FRAGMENT, GLYPH_VERTEX, RECT_FLOATS, RECT_FRAGMENT, RECT_VERTEX } from "./shaders.ts";

/** the three passes of a pane's frame: rectangles first (backgrounds), then glyphs, then rectangles again (lines) */
export const PASSES = ["under", "glyphs", "over"] as const;
export type Pass = (typeof PASSES)[number];
/** instances one grid row may hold in each pass: a background and a glyph a cell, an underline and a strike a cell */
export const PER_CELL: Readonly<Record<Pass, number>> = { under: 1, glyphs: 1, over: LINES_PER_CELL };
const FLOATS: Readonly<Record<Pass, number>> = { under: RECT_FLOATS, glyphs: GLYPH_FLOATS, over: RECT_FLOATS };

/**
 * A pane's instance data on the GPU: one slot per grid row (and one for the row over the first), each as wide as a row
 * can need, so a row that changed is uploaded alone and nothing is allocated per frame. Unused instances are zero sized.
 */
export interface PaneBuffers {
  readonly rows: number;
  readonly cols: number;
  readonly generation: number;
  readonly vaos: Readonly<Record<Pass, WebGLVertexArrayObject>>;
  readonly buffers: Readonly<Record<Pass, WebGLBuffer>>;
  /** each slot's place on the canvas, top and height in device pixels (shaders.ts) */
  readonly places: WebGLTexture;
}

/** a context lost this long without coming back drops the page to DOM for good */
const RESTORE_WAIT_MS = 1000;
const LOSSES_IN = 60_000;
const MAX_LOSSES = 3;

interface Programs {
  rect: WebGLProgram;
  glyph: WebGLProgram;
  quad: WebGLBuffer;
  atlas: GlyphAtlas;
  /** the uniforms each frame sets, looked up once */
  rectSize: WebGLUniformLocation;
  glyphSize: WebGLUniformLocation;
  rectPlaces: WebGLUniformLocation;
  rectPerSlot: WebGLUniformLocation;
  glyphPlaces: WebGLUniformLocation;
  glyphPerSlot: WebGLUniformLocation;
  atlasSize: WebGLUniformLocation;
  atlasUnit: WebGLUniformLocation;
}

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`webgl2 shader: ${gl.getShaderInfoLog(shader)}`);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`webgl2 program: ${gl.getProgramInfoLog(program)}`);
  return program;
}

/** a vertex array: the unit quad at location 0, then the per-instance attributes of `sizes` floats each from `buffer` */
function instanced(gl: WebGL2RenderingContext, quad: WebGLBuffer, buffer: WebGLBuffer, sizes: readonly number[]): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = sizes.reduce((a, b) => a + b, 0) * 4;
  let offset = 0;
  sizes.forEach((size, i) => {
    gl.enableVertexAttribArray(i + 1);
    gl.vertexAttribPointer(i + 1, size, gl.FLOAT, false, stride, offset);
    gl.vertexAttribDivisor(i + 1, 1);
    offset += size * 4;
  });
  gl.bindVertexArray(null);
  return vao;
}

const ATTRIBUTES: Readonly<Record<Pass, readonly number[]>> = { under: [4, 4], glyphs: [4, 4, 4, 1], over: [4, 4] };

function build(gl: WebGL2RenderingContext): Programs {
  const quad = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const texture = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, ATLAS_SIZE, ATLAS_SIZE);
  for (const param of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, param, gl.NEAREST);
  for (const param of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, param, gl.CLAMP_TO_EDGE);
  const rect = compile(gl, RECT_VERTEX, RECT_FRAGMENT), glyph = compile(gl, GLYPH_VERTEX, GLYPH_FRAGMENT);
  return {
    rect, glyph, quad, atlas: new GlyphAtlas(gl, texture),
    rectSize: gl.getUniformLocation(rect, "size")!, glyphSize: gl.getUniformLocation(glyph, "size")!,
    rectPlaces: gl.getUniformLocation(rect, "places")!, rectPerSlot: gl.getUniformLocation(rect, "perSlot")!,
    glyphPlaces: gl.getUniformLocation(glyph, "places")!, glyphPerSlot: gl.getUniformLocation(glyph, "perSlot")!,
    atlasSize: gl.getUniformLocation(glyph, "atlasSize")!, atlasUnit: gl.getUniformLocation(glyph, "atlas")!,
  };
}

/**
 * The page's one WebGL2 context, drawing into an OffscreenCanvas each pane's frame in turn and handing the picture to
 * the pane's own canvas (bitmaprenderer). Browsers keep about 16 contexts per page, so 50 panes share this one. When the
 * context is lost every pane keeps its last picture; one that does not come back within a second, or a third loss within
 * a minute, drops the page to DOM for good (`dropped`, then `onDrop`).
 */
export class GlHost {
  dropped = false;
  /** for browser scripts: rows encoded for the GPU and mirror rows written, over the page's life */
  readonly counts = { encoded: 0, mirrorWrites: 0 };
  readonly gpu: GpuProbe;
  private programs: Programs | null;
  private readonly losses: number[] = [];
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly dropListeners = new Set<() => void>();
  private readonly repaintListeners = new Set<() => void>();
  /** taken before any loss: a lost context answers getExtension with null, so it could not be asked for then */
  private readonly loseContext: WEBGL_lose_context | null;
  /** goes up with every context the host builds: pane buffers of an older one are gone */
  private generation = 0;

  private constructor(private readonly canvas: OffscreenCanvas, private readonly gl: WebGL2RenderingContext) {
    this.gpu = probeGpu(gl);
    this.loseContext = gl.getExtension("WEBGL_lose_context");
    this.programs = build(gl);
    this.generation++;
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.programs = null;
      const now = performance.now();
      this.losses.push(now);
      while (this.losses.length > 0 && now - this.losses[0]! > LOSSES_IN) this.losses.shift();
      if (this.losses.length >= MAX_LOSSES) this.drop(`the context was lost ${MAX_LOSSES} times in a minute`);
      else this.restoreTimer ??= setTimeout(() => this.drop("the context did not come back within a second"), RESTORE_WAIT_MS);
    });
    canvas.addEventListener("webglcontextrestored", () => {
      if (this.dropped) return;
      try {
        this.programs = build(gl);
        this.generation++;
      } catch (error) {
        // a context that came back but cannot build its programs draws nothing: the page goes to DOM now
        this.drop(`the context came back but could not draw (${String(error)})`);
        return;
      }
      if (this.restoreTimer !== null) clearTimeout(this.restoreTimer);
      this.restoreTimer = null;
      this.repaint();
    });
    // a face that loads late (the Hangul and icon fonts load on demand) changes glyphs a slot already holds: start over
    document.fonts?.addEventListener("loadingdone", () => {
      if (!this.programs || this.dropped) return;
      this.programs.atlas.fontsChanged();
      this.repaint();
    });
  }

  /** a host, or null where this browser cannot draw this way (no OffscreenCanvas WebGL2, no bitmaprenderer, a small texture limit) */
  static create(): GlHost | null {
    if (typeof OffscreenCanvas === "undefined" || typeof document === "undefined") return null;
    if (!document.createElement("canvas").getContext("bitmaprenderer")) return null;
    const canvas = new OffscreenCanvas(1, 1);
    // no failIfMajorPerformanceCaveat: a forced WebGL2 must draw on a software GPU too; the automatic pick reads `gpu`
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" });
    if (!gl || typeof canvas.transferToImageBitmap !== "function") return null;
    if ((gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) < ATLAS_SIZE) return null;
    try {
      return new GlHost(canvas, gl);
    } catch {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return null;
    }
  }

  get atlas(): GlyphAtlas | null { return this.programs?.atlas ?? null; }

  onDrop(listener: () => void): () => void {
    this.dropListeners.add(listener);
    return () => this.dropListeners.delete(listener);
  }

  /** told when every pane must draw again: the context came back, or the glyphs were drawn again */
  onRepaint(listener: () => void): () => void {
    this.repaintListeners.add(listener);
    return () => this.repaintListeners.delete(listener);
  }

  /** a frame that does not fit an empty atlas cannot be drawn this way: the page goes to DOM */
  giveUp(): void {
    // after the frame that found it returns: the DOM layer then starts from a full paint, not from that frame's rows
    queueMicrotask(() => this.drop("a frame's glyphs do not fit an empty atlas"));
  }

  private repaint(): void {
    for (const listener of this.repaintListeners) listener();
  }

  /** whether `pane` still holds buffers of the current context at its size (else the pane makes new ones and uploads every row) */
  current(pane: PaneBuffers | null, rows: number, cols: number): pane is PaneBuffers {
    return pane !== null && pane.generation === this.generation && pane.rows === rows && pane.cols === cols;
  }

  /** buffers for a pane of `rows` and `cols`, every instance zero sized; null when the context is lost */
  paneBuffers(rows: number, cols: number, previous: PaneBuffers | null): PaneBuffers | null {
    const p = this.programs;
    if (!p || this.dropped) return null;
    this.freePane(previous);
    const { gl } = this;
    const vaos = {} as Record<Pass, WebGLVertexArrayObject>, buffers = {} as Record<Pass, WebGLBuffer>;
    for (const pass of PASSES) {
      const buffer = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, (rows + 1) * cols * PER_CELL[pass] * FLOATS[pass] * 4, gl.DYNAMIC_DRAW);
      buffers[pass] = buffer;
      vaos[pass] = instanced(gl, p.quad, buffer, ATTRIBUTES[pass]);
    }
    // one texel a slot: float texels are read with texelFetch, so they need no filtering extension
    const places = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, places);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, rows + 1, 1);
    for (const param of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, param, gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0);
    return { rows, cols, generation: this.generation, vaos, buffers, places };
  }

  /** where each slot is drawn now: `places` holds a top and a height for each of the pane's rows + 1 slots */
  placeRows(pane: PaneBuffers, places: Float32Array): void {
    if (!this.programs || pane.generation !== this.generation) return;
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, pane.places);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, pane.rows + 1, 1, gl.RG, gl.FLOAT, places);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** writes one row's slot of one pass (slots 0 to rows - 1 hold grid rows, slot `rows` the row over the first), padded with zeros */
  writeRow(pane: PaneBuffers, pass: Pass, slot: number, data: Float32Array): void {
    if (!this.programs || pane.generation !== this.generation) return;
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, pane.buffers[pass]);
    gl.bufferSubData(gl.ARRAY_BUFFER, slot * pane.cols * PER_CELL[pass] * FLOATS[pass] * 4, data);
  }

  /** gives a pane's buffers back (its layer went, or it grew) */
  freePane(pane: PaneBuffers | null): void {
    if (!pane || pane.generation !== this.generation || !this.programs) return;
    const { gl } = this;
    for (const pass of PASSES) {
      gl.deleteVertexArray(pane.vaos[pass]);
      gl.deleteBuffer(pane.buffers[pass]);
    }
    gl.deleteTexture(pane.places);
  }

  /** draws `pane`'s rows into a `width` by `height` picture and hands it to `target`; false when the context is lost */
  present(target: ImageBitmapRenderingContext, pane: PaneBuffers, width: number, height: number): boolean {
    const p = this.programs;
    if (!p || this.dropped || pane.generation !== this.generation || width < 1 || height < 1) return false;
    const { gl, canvas } = this;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const count = (pass: Pass): number => (pane.rows + 1) * pane.cols * PER_CELL[pass];
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, pane.places);
    gl.useProgram(p.rect);
    gl.uniform2f(p.rectSize, width, height);
    gl.uniform1i(p.rectPlaces, 1);
    gl.uniform1i(p.rectPerSlot, pane.cols * PER_CELL.under);
    gl.bindVertexArray(pane.vaos.under);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count("under"));
    gl.useProgram(p.glyph);
    gl.uniform2f(p.glyphSize, width, height);
    gl.uniform2f(p.atlasSize, ATLAS_SIZE, ATLAS_SIZE);
    gl.uniform1i(p.glyphPlaces, 1);
    gl.uniform1i(p.glyphPerSlot, pane.cols * PER_CELL.glyphs);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, p.atlas.texture);
    gl.uniform1i(p.atlasUnit, 0);
    gl.bindVertexArray(pane.vaos.glyphs);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count("glyphs"));
    gl.useProgram(p.rect);
    gl.uniform1i(p.rectPerSlot, pane.cols * PER_CELL.over);
    gl.bindVertexArray(pane.vaos.over);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count("over"));
    gl.bindVertexArray(null);
    target.transferFromImageBitmap(canvas.transferToImageBitmap());
    return true;
  }

  /** for browser scripts: lose the context on purpose (resolved once the loss was handled), and give it back */
  loseForTest(): Promise<void> {
    if (!this.loseContext) return Promise.reject(new Error("WEBGL_lose_context is not available"));
    // resolved in the task after the loss event: a context lets itself be restored only once that event's dispatch ended
    const lost = new Promise<void>((resolve) => this.canvas.addEventListener("webglcontextlost", () => {
      const next = new MessageChannel();
      next.port1.onmessage = () => { next.port1.close(); resolve(); };
      next.port2.postMessage(null);
    }, { once: true }));
    this.loseContext?.loseContext();
    return lost;
  }
  /** resolved once the context came back and the panes drew again, or the page dropped to DOM instead */
  restoreForTest(): Promise<void> {
    if (!this.loseContext) return Promise.reject(new Error("WEBGL_lose_context is not available"));
    const settled = new Promise<void>((resolve) => {
      const done = (): void => { stopRepaint(); stopDrop(); resolve(); };
      const stopRepaint = this.onRepaint(done);
      const stopDrop = this.onDrop(done);
    });
    this.loseContext?.restoreContext();
    return settled;
  }

  private drop(reason: string): void {
    if (this.dropped) return;
    this.dropped = true;
    console.warn(`WebGL2 text layer: ${reason}; the page draws its terminals with DOM until it reloads`);
    if (this.restoreTimer !== null) clearTimeout(this.restoreTimer);
    this.restoreTimer = null;
    for (const listener of this.dropListeners) listener();
  }
}

let host: GlHost | null | undefined;

/** the page's host, made on first use; null for good where the browser cannot draw this way or the page dropped to DOM */
export function glHost(): GlHost | null {
  if (host === undefined) host = GlHost.create();
  return host && !host.dropped ? host : null;
}

function storedRenderer(): string | null {
  try { return localStorage.getItem(RENDERER_KEY); } catch { return null; }
}

/**
 * The text layer a terminal asks for. Only the force switch picks WebGL2 for now: the automatic pick keeps DOM until
 * WebGL2's look and numbers on real GPUs are signed off. A forced page also gets the context-loss hooks scripts use.
 */
export function pageRendererKind(): RendererKind {
  if (typeof location === "undefined" || forcedRenderer(location.search, storedRenderer()) !== "webgl2") return "dom";
  const page = glHost();
  if (!page) return "dom";
  (globalThis as { ovisRendererTest?: unknown }).ovisRendererTest ??= { lose: () => page.loseForTest(), restore: () => page.restoreForTest(), stats: () => ({ ...page.counts }), clearAtlas: () => page.atlas?.clear() };
  return "webgl2";
}
