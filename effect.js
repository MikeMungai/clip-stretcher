// The picture effect, run on the graphics chip: crop, stretch, blur, haze, vignette.
const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const COPY = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform vec2 keep;          // share of the source kept by the crop
in vec2 uv;
out vec4 color;
void main() { color = texture(source, (uv - 0.5) * keep + 0.5); }`;

const BLUR = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform vec2 step;          // one pixel, sideways or downwards
uniform float sigma;
in vec2 uv;
out vec4 color;
void main() {
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int i = -12; i <= 12; i++) {
    float w = exp(-float(i * i) / (2.0 * sigma * sigma));
    sum += texture(source, uv + step * float(i)) * w;
    total += w;
  }
  color = sum / total;
}`;

const MIX = `#version 300 es
precision highp float;
uniform sampler2D sharp, soft;
uniform float clear, low, high;
in vec2 uv;
out vec4 color;
void main() {
  float dist = length(uv * 2.0 - 1.0);
  float t = clamp((dist - clear) / (1.25 - clear), 0.0, 1.0);
  float amount = t * t * (3.0 - 2.0 * t);
  vec3 edge = low + texture(soft, uv).rgb * (high - low);
  color = vec4(mix(texture(sharp, uv).rgb, edge, amount), 1.0);
}`;

export function createEffect() {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true });
  if (!gl) throw new Error("This browser cannot run the effect (no WebGL 2). Please update it.");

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
  const programs = { copy: program(COPY), blur: program(BLUR), mix: program(MIX) };

  function texture(width, height, levels) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    if (width) gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER,
                     levels > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  function target(width, height, mipmaps) {
    const levels = mipmaps ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
    const tex = texture(width, height, levels);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, buffer, width, height };
  }

  const input = texture(0, 0, 1);
  let targets = null;

  function draw(p, out, textures, values) {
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

  // source: a canvas holding one upright frame. s: the settings.
  function render(source, s) {
    const { width, height } = s;
    const sigma = s.blur * height / 1080;            // same look at any size
    const down = Math.max(1, sigma / 4);             // blur a smaller copy: much faster
    const sw = Math.max(1, Math.round(width / down));
    const sh = Math.max(1, Math.round(height / down));
    const key = `${width}x${height}/${sw}x${sh}`;
    if (targets?.key !== key) {
      for (const t of targets?.list ?? []) {
        gl.deleteTexture(t.tex);
        gl.deleteFramebuffer(t.buffer);
      }
      canvas.width = width;
      canvas.height = height;
      const list = [target(width, height, true), target(sw, sh), target(sw, sh)];
      targets = { key, list };
    }
    const [sharp, half, soft] = targets.list;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, input);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

    const keep = [1, 1];
    if (s.shape) {
      const now = source.width / source.height;
      if (now > s.shape) keep[0] = s.shape / now;
      else keep[1] = now / s.shape;
    }
    draw(programs.copy, sharp, { source: input }, { keep });
    gl.bindTexture(gl.TEXTURE_2D, sharp.tex);
    gl.generateMipmap(gl.TEXTURE_2D);

    let blurred = sharp;
    if (sigma > 0) {
      const small = Math.max(0.01, sigma / down);
      draw(programs.blur, half, { source: sharp.tex }, { step: [1 / sw, 0], sigma: small });
      draw(programs.blur, soft, { source: half.tex }, { step: [0, 1 / sh], sigma: small });
      blurred = soft;
    }
    const dark = 1 - s.dark / 100;
    draw(programs.mix, null, { sharp: sharp.tex, soft: blurred.tex },
         { clear: s.clear / 100, low: s.haze / 100 * 0.25 * dark, high: dark });
    return canvas;
  }

  return { canvas, render };
}
