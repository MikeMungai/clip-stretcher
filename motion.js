// Makes in-between frames for slow motion.
// "motion": finds how each part of the picture moved and slides it part of the way.
// "blend": cross-fades the two frames.
const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
`;

const GREY = HEAD + `
uniform sampler2D source;
void main() {
  color = vec4(dot(texture(source, uv).rgb, vec3(0.299, 0.587, 0.114)));
}`;

// Block matching, coarse to fine. The motion is measured halfway between the frames:
// a spot at p - v/2 in frame A should look like the spot at p + v/2 in frame B.
const SEARCH = HEAD + `
uniform sampler2D a, b, previous;
uniform float lod, step, radius, hasPrevious;
uniform vec2 pixel;               // one pixel of this level, in uv
uniform vec2 cell;                // one cell of the previous motion grid, in uv

float cost(vec2 v) {
  float sum = 0.0;
  for (int y = -3; y <= 3; y++) {
    for (int x = -3; x <= 3; x++) {
      vec2 p = uv + vec2(x, y) * pixel;
      sum += abs(textureLod(a, p - v * 0.5, lod).r - textureLod(b, p + v * 0.5, lod).r);
    }
  }
  return sum / 49.0;
}

void main() {
  // Start from the best guess among "not moving" and the coarser level's neighbours.
  vec2 best = vec2(0.0);
  float bestCost = cost(best) - 0.004;
  if (hasPrevious > 0.5) {
    vec2 near[5] = vec2[](vec2(0), vec2(1, 0), vec2(-1, 0), vec2(0, 1), vec2(0, -1));
    for (int i = 0; i < 5; i++) {
      vec2 v = texture(previous, uv + near[i] * cell).xy;
      float c = cost(v);
      if (c < bestCost) { bestCost = c; best = v; }
    }
  }
  vec2 centre = best;
  int r = int(radius);
  for (int y = -r; y <= r; y++) {
    for (int x = -r; x <= r; x++) {
      vec2 offset = vec2(x, y) * step;
      vec2 v = centre + offset * pixel;
      float c = cost(v) + 0.0015 * length(offset);   // prefer small changes
      if (c < bestCost) { bestCost = c; best = v; }
    }
  }
  color = vec4(best, 0.0, 1.0);
}`;

// Remove lone wrong vectors: keep the one closest to all its neighbours.
const CLEAN = HEAD + `
uniform sampler2D source;
void main() {
  ivec2 size = textureSize(source, 0);
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec2 v[9];
  for (int i = 0; i < 9; i++) {
    v[i] = texelFetch(source, clamp(at + ivec2(i % 3 - 1, i / 3 - 1), ivec2(0), size - 1), 0).xy;
  }
  vec2 best = v[4];
  float bestSum = 1e9;
  for (int i = 0; i < 9; i++) {
    float sum = 0.0;
    for (int j = 0; j < 9; j++) sum += distance(v[i], v[j]);
    if (sum < bestSum) { bestSum = sum; best = v[i]; }
  }
  color = vec4(best, 0.0, 1.0);
}`;

const WARP = HEAD + `
uniform sampler2D a, b, motion;
uniform float t, useMotion;
void main() {
  vec2 v = useMotion > 0.5 ? texture(motion, uv).xy : vec2(0.0);
  vec3 from = texture(a, uv - v * t).rgb;
  vec3 to = texture(b, uv + v * (1.0 - t)).rgb;
  vec3 mixed = mix(from, to, t);
  if (useMotion > 0.5) {
    // Where the two sides disagree the match is bad: show the nearer real frame.
    vec3 nearest = t < 0.5 ? texture(a, uv).rgb : texture(b, uv).rgb;
    mixed = mix(mixed, nearest, smoothstep(0.2, 0.5, length(from - to)));
  }
  color = vec4(mixed, 1.0);
}`;

export function createInterpolator(mode) {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true });
  if (!gl) throw new Error("This browser cannot run slow motion (no WebGL 2).");
  // Motion needs number textures the graphics chip can draw into.
  const motionOk = mode === "motion" && !!gl.getExtension("EXT_color_buffer_float");

  function program(fragment) {
    const p = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, code);
      gl.compileShader(s);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }
  const programs = { grey: program(GREY), search: program(SEARCH), clean: program(CLEAN), warp: program(WARP) };

  function texture(format, width, height, levels = 1) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, levels, format, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER,
                     levels > 1 ? gl.LINEAR_MIPMAP_NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  function target(format, width, height, levels) {
    const tex = texture(format, width, height, levels);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, buffer, width, height };
  }

  function draw(p, out, textures, values = {}) {
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.buffer : null);
    gl.viewport(0, 0, out ? out.width : canvas.width, out ? out.height : canvas.height);
    Object.entries(textures).forEach(([name, tex], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(p, name), i);
    });
    for (const [name, v] of Object.entries(values)) {
      const where = gl.getUniformLocation(p, name);
      Array.isArray(v) ? gl.uniform2fv(where, v) : gl.uniform1f(where, v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
  }

  let size = null, frames, greys, levels, flow = null;

  function setUp(width, height) {
    size = [width, height];
    canvas.width = width;
    canvas.height = height;
    frames = [texture(gl.RGBA8, width, height), texture(gl.RGBA8, width, height)];
    if (!motionOk) return;
    const w = Math.min(512, width);
    const h = Math.max(16, Math.round(height * w / width));
    const mips = Math.floor(Math.log2(Math.max(w, h))) + 1;
    greys = [target(gl.RGBA8, w, h, mips), target(gl.RGBA8, w, h, mips)];
    levels = [];
    const top = Math.max(0, Math.min(4, Math.floor(Math.log2(Math.min(w, h) / 16))));
    for (let lod = top; lod >= 0; lod--) {
      const lw = Math.max(1, w >> lod), lh = Math.max(1, h >> lod);
      const gw = Math.max(1, Math.ceil(lw / 4)), gh = Math.max(1, Math.ceil(lh / 4));
      levels.push({ lod, lw, lh, raw: target(gl.RG16F, gw, gh), clean: target(gl.RG16F, gw, gh) });
    }
  }

  function upload(tex, source) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  // Load the two real frames that the next in-between frames sit between.
  function setPair(first, second) {
    if (size?.[0] !== first.width || size?.[1] !== first.height) setUp(first.width, first.height);
    upload(frames[0], first);
    upload(frames[1], second);
    if (!motionOk) return;
    frames.forEach((frame, i) => {
      draw(programs.grey, greys[i], { source: frame });
      gl.bindTexture(gl.TEXTURE_2D, greys[i].tex);
      gl.generateMipmap(gl.TEXTURE_2D);
    });
    let previous = null;
    for (const level of levels) {
      const textures = { a: greys[0].tex, b: greys[1].tex };
      if (previous) textures.previous = previous.tex;
      else textures.previous = greys[0].tex;          // unused at the coarsest level
      draw(programs.search, level.raw, textures, {
        lod: level.lod,
        step: level.lod === 0 ? 0.5 : 1,
        radius: previous ? 2 : 4,
        hasPrevious: previous ? 1 : 0,
        pixel: [1 / level.lw, 1 / level.lh],
        cell: previous ? [1 / previous.width, 1 / previous.height] : [0, 0],
      });
      draw(programs.clean, level.clean, { source: level.raw.tex });
      previous = level.clean;
    }
    flow = previous.tex;
  }

  // t: 0 is the first frame, 1 is the second.
  function at(t) {
    draw(programs.warp, null, { a: frames[0], b: frames[1], motion: motionOk ? flow : frames[0] },
         { t, useMotion: motionOk ? 1 : 0 });
    return canvas;
  }

  return { setPair, at };
}
