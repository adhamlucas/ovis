// Two instanced programs over one unit quad. Coordinates are device pixels from the canvas's top left; colours arrive
// straight (not premultiplied) and are premultiplied here, so the canvas stays see-through where nothing is drawn.

/** per rectangle: x, y, w, h, then r, g, b, a in 0..1 */
export const RECT_FLOATS = 8;
/** per glyph: x, y, w, h, then the atlas slot u, v, uw, vh in pixels, r, g, b, a, and 1 for a colour glyph */
export const GLYPH_FLOATS = 13;

const HEADER = "#version 300 es\nprecision highp float;\n";

export const RECT_VERTEX = `${HEADER}
layout(location = 0) in vec2 corner;
layout(location = 1) in vec4 box;
layout(location = 2) in vec4 colour;
uniform vec2 size;
out vec4 fill;
void main() {
  vec2 p = box.xy + corner * box.zw;
  gl_Position = vec4(p / size * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
  fill = vec4(colour.rgb * colour.a, colour.a);
}`;

export const RECT_FRAGMENT = `${HEADER}
in vec4 fill;
out vec4 outColour;
void main() { outColour = fill; }`;

export const GLYPH_VERTEX = `${HEADER}
layout(location = 0) in vec2 corner;
layout(location = 1) in vec4 box;
layout(location = 2) in vec4 slot;
layout(location = 3) in vec4 colour;
layout(location = 4) in float coloured;
uniform vec2 size;
uniform vec2 atlasSize;
out vec2 uv;
out vec4 tint;
out float isColour;
void main() {
  vec2 p = box.xy + corner * box.zw;
  gl_Position = vec4(p / size * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
  uv = (slot.xy + corner * slot.zw) / atlasSize;
  tint = colour;
  isColour = coloured;
}`;

// a mask glyph is white on transparent in the atlas: its alpha is the coverage the cell's colour is drawn with; a
// colour glyph (an emoji) keeps its own colours, faded by the colour's alpha (faint, invisible)
export const GLYPH_FRAGMENT = `${HEADER}
uniform sampler2D atlas;
in vec2 uv;
in vec4 tint;
in float isColour;
out vec4 outColour;
void main() {
  vec4 texel = texture(atlas, uv);
  outColour = isColour > 0.5 ? texel * tint.a : vec4(tint.rgb, 1.0) * (texel.a * tint.a);
}`;
