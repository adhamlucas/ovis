import { expect, test } from "bun:test";
import { forcedRenderer, pickRenderer } from "./rendererPick.ts";

test.each([
  ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", "dom"],
  ["Google SwiftShader", "dom"],
  ["llvmpipe (LLVM 15.0.7, 256 bits)", "dom"],
  ["ANGLE (Mesa, llvmpipe (LLVM 17.0.6 256 bits), OpenGL 4.5)", "dom"],
  ["softpipe", "dom"],
  ["lavapipe (LLVM 16.0.6, 256 bits)", "dom"],
  ["ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)", "dom"],
  ["ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)", "webgl2"],
  ["ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)", "webgl2"],
  ["Apple GPU", "webgl2"],
  ["Mali-G78", "webgl2"],
  ["Adreno (TM) 740", "webgl2"],
  ["Mesa Intel(R) UHD Graphics 620 (KBL GT2)", "webgl2"],
] as const)("%s draws with %s", (renderer, kind) => {
  expect(pickRenderer({ renderer })).toBe(kind);
});

test("no WebGL2, or one that names no renderer, keeps the DOM", () => {
  expect(pickRenderer({ renderer: null })).toBe("dom");
  expect(pickRenderer({ renderer: " " })).toBe("dom");
});

test("a forced renderer wins over the GPU either way", () => {
  expect(pickRenderer({ renderer: "Google SwiftShader" }, "webgl2")).toBe("webgl2");
  expect(pickRenderer({ renderer: "Apple GPU" }, "dom")).toBe("dom");
});

test("the switch reads the address first, then the stored choice, and ignores anything else", () => {
  expect(forcedRenderer("?renderer=webgl2", "dom")).toBe("webgl2");
  expect(forcedRenderer("?pane=1", "dom")).toBe("dom");
  expect(forcedRenderer("", "webgl2")).toBe("webgl2");
  expect(forcedRenderer("?renderer=canvas", null)).toBeNull();
  expect(forcedRenderer("", "auto")).toBeNull();
});
