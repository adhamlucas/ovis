export type RendererKind = "webgl2" | "dom";

/** what the page's WebGL2 context says about itself: null when there is none, or it names no renderer */
export interface GpuProbe { readonly renderer: string | null }

/**
 * Rasterizers that draw on the CPU. WebGL2 there costs more main-thread time than the DOM rows, so the
 * terminal keeps the DOM: Chrome's SwiftShader (every headless CI runner and VM), Mesa's llvmpipe,
 * softpipe and lavapipe, and Windows' Basic Render Driver.
 */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|lavapipe|software rasterizer|microsoft basic render/i;

export function softwareRenderer(renderer: string): boolean {
  return SOFTWARE.test(renderer);
}

/** The renderer a page draws with: a forced choice wins (tests and the switch), else WebGL2 only on a real GPU. */
export function pickRenderer(probe: GpuProbe, forced: RendererKind | null = null): RendererKind {
  if (forced !== null) return forced;
  const { renderer } = probe;
  return renderer !== null && renderer.trim() !== "" && !softwareRenderer(renderer) ? "webgl2" : "dom";
}

/** Reads the GPU name from the page's one context: the unmasked renderer where the browser gives it, else the masked one. */
export function probeGpu(gl: WebGL2RenderingContext | null): GpuProbe {
  if (!gl) return { renderer: null };
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name: unknown = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  return { renderer: typeof name === "string" ? name : null };
}

export const RENDERER_KEY = "ovis:renderer";

/** The force switch: `?renderer=dom|webgl2` in the address, else `localStorage["ovis:renderer"]`, else none (auto). */
export function forcedRenderer(search: string, stored: string | null): RendererKind | null {
  const asked = new URLSearchParams(search).get("renderer") ?? stored;
  return asked === "dom" || asked === "webgl2" ? asked : null;
}
