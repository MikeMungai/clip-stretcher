import {
  Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS,
  VideoSampleSink, QUALITY_HIGH, getFirstEncodableVideoCodec,
} from "./vendor/mediabunny.min.mjs";
import { createEffect } from "./effect.js";
import { slowDown } from "./slow.js";

const $ = (id) => document.getElementById(id);
const SLIDERS = ["blur", "clear", "haze", "dark"];
let files = [];
let effect = null;
let frame = null;          // the frame shown in the preview
let conversion = null;
let busy = false;
let stopped = false;

const choice = (name) => document.querySelector(`input[name=${name}]:checked`).value;
const status = (text) => { $("status").textContent = text; };

function settings() {
  const [width, height] = $("size").value === "custom"
    ? [$("width").value, $("height").value]
    : $("size").value.split("x");
  const s = {
    width: Math.floor(Number(width) / 2) * 2,       // video needs even numbers
    height: Math.floor(Number(height) / 2) * 2,
    shape: Number($("shape").value),
    speed: Number(choice("speed")),
    smoothing: $("smoothing").value,
    fps: Number($("fps").value),
    sound: $("sound").value,
  };
  if (!(s.width >= 64 && s.height >= 64 && s.width <= 3840 && s.height <= 3840)) {
    throw new Error("Width and height must be between 64 and 3840.");
  }
  for (const id of SLIDERS) s[id] = Number($(id).value);
  return s;
}

// Draw a decoded frame the right way up onto an ordinary canvas.
function toCanvas(sample, canvas = document.createElement("canvas")) {
  if (canvas.width !== sample.displayWidth || canvas.height !== sample.displayHeight) {
    canvas.width = sample.displayWidth;
    canvas.height = sample.displayHeight;
  }
  sample.draw(canvas.getContext("2d"), 0, 0, canvas.width, canvas.height);
  return canvas;
}

const openInput = (file) => new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

function showPreview() {
  if (!frame) return;
  try {
    effect ??= createEffect();
    const out = effect.render(frame, settings());
    const view = $("preview");
    view.width = out.width;
    view.height = out.height;
    view.getContext("2d").drawImage(out, 0, 0);
    view.hidden = false;
  } catch (e) {
    status(e.message);
  }
}

async function loadPreview() {
  frame = null;
  $("preview").hidden = true;
  const file = files[$("which").selectedIndex];
  if (!file) return;
  const input = openInput(file);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("no video found");
    const start = await track.getFirstTimestamp();
    const end = await track.computeDuration();
    const sample = await new VideoSampleSink(track).getSample((start + end) / 2);
    if (!sample) throw new Error("no frame found");
    frame = toCanvas(sample);
    sample.close();
    status("Ready.");
    showPreview();
  } catch (e) {
    status(`This browser cannot preview ${file.name}: ${e.message}`);
  } finally {
    input.dispose();
  }
}

async function convert(file, s) {
  const codec = await getFirstEncodableVideoCodec(["avc", "hevc", "vp9", "av1"],
                                                 { width: s.width, height: s.height });
  if (!codec) throw new Error("this browser cannot save video at that size");
  const input = openInput(file);
  const name = file.name.replace(/\.[^.]*$/, "") +
    (s.speed < 1 ? "_stretched_slow.mp4" : "_stretched.mp4");
  if (s.speed < 1) {
    try {
      const buffer = await slowDown({
        input, effect, codec, toCanvas, settings: s,
        speed: s.speed, smoothing: s.smoothing, fps: s.fps, sound: s.sound,
        onProgress: (p) => { $("bar").value = p; },
        isStopped: () => stopped,
      });
      return new File([buffer], name, { type: "video/mp4" });
    } finally {
      input.dispose();
    }
  }
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const scratch = document.createElement("canvas");
  try {
    conversion = await Conversion.init({
      input,
      output,
      showWarnings: false,
      video: {
        codec,
        quality: QUALITY_HIGH,
        forceTranscode: true,
        allowTransformationMetadata: false,
        processedWidth: s.width,
        processedHeight: s.height,
        process: (sample) => effect.render(toCanvas(sample, scratch), s),
      },
    });
    // Never save a file that silently lost its picture or sound.
    const lost = conversion.discardedTracks.filter((d) => ["video", "audio"].includes(d.track.type));
    if (!conversion.isValid || lost.length) {
      const what = lost.map((d) => `${d.track.type} (${d.reason.replaceAll("_", " ")})`).join(", ");
      throw new Error(`this browser cannot handle its ${what || "format"}`);
    }
    conversion.onProgress = (p) => { $("bar").value = p; };
    if (stopped) throw new Error("stopped");
    await conversion.execute();
    return new File([target.buffer], name, { type: "video/mp4" });
  } finally {
    conversion = null;
    input.dispose();
  }
}

function addResult(video) {
  const item = document.createElement("li");
  const url = URL.createObjectURL(video);
  const player = document.createElement("video");
  Object.assign(player, { src: url, controls: true, playsInline: true, preload: "metadata" });
  const label = document.createElement("span");
  label.textContent = video.name;
  const actions = document.createElement("div");
  actions.className = "actions";
  if (navigator.canShare?.({ files: [video] })) {
    const share = document.createElement("button");
    share.textContent = "Save / Share";
    share.onclick = () => navigator.share({ files: [video] }).catch((e) => {
      if (e.name !== "AbortError") status("Sharing failed. Use Download instead.");
    });
    actions.append(share);
  }
  const link = document.createElement("a");
  link.href = url;
  link.download = video.name;
  link.textContent = "Download";
  actions.append(link);
  item.append(player, label, actions);
  $("results").prepend(item);
  $("done").hidden = false;
}

async function exportAll() {
  if (busy) return;
  let s;
  try {
    s = settings();
    effect ??= createEffect();
  } catch (e) {
    status(e.message);
    return;
  }
  busy = true;
  stopped = false;
  $("export").disabled = $("files").disabled = $("which").disabled = true;
  $("stop").hidden = $("bar").hidden = false;
  let awake = null;
  try { awake = await navigator.wakeLock?.request("screen"); } catch { /* optional */ }

  const failed = [];
  let done = 0;
  for (const [i, file] of files.entries()) {
    if (stopped) break;
    status(`Clip ${i + 1} of ${files.length}: ${file.name}. Keep this page open.`);
    $("bar").value = 0;
    try {
      addResult(await convert(file, s));
      done++;
    } catch (e) {
      if (!stopped) failed.push(`${file.name}: ${e.message}`);
    }
  }
  status([stopped ? `Stopped. ${done} finished.` : `Done: ${done} ready to save below.`,
          ...failed].join("\n"));
  awake?.release();
  busy = false;
  $("export").disabled = $("files").disabled = $("which").disabled = false;
  $("stop").hidden = $("bar").hidden = true;
  showPreview();
}

const LOOKS = {
  off: [0, 55, 0, 0], soft: [8, 55, 20, 25], dreamy: [14, 40, 55, 10], cinema: [6, 50, 5, 60],
};

function refresh() {
  $("custom").hidden = $("size").value !== "custom";
  for (const id of SLIDERS) $(`${id}-value`).textContent = $(id).value;
  $("slow-options").hidden = choice("speed") === "1";
  if (!busy) showPreview();
}

function pickFiles(list) {
  if (busy) return;
  const videos = [...list].filter((f) => f.type.startsWith("video/") || /\.(mkv|mov|mp4|webm|m4v)$/i.test(f.name));
  if (!videos.length) return status("Those are not video files.");
  files = videos;
  $("which").replaceChildren(...files.map((f) => new Option(f.name)));
  $("which").hidden = files.length < 2;
  $("drop-text").textContent = files.length === 1 ? files[0].name : `${files.length} clips picked`;
  $("export").disabled = false;
  loadPreview();
}

$("files").onchange = () => pickFiles($("files").files);
for (const type of ["dragover", "drop"]) {
  window.addEventListener(type, (e) => {
    e.preventDefault();
    if (type === "drop") pickFiles(e.dataTransfer.files);
  });
}
$("which").onchange = loadPreview;
for (const el of document.querySelectorAll("main input:not(#files), main select:not(#which)")) {
  el.addEventListener("input", refresh);
}
for (const button of document.querySelectorAll("[data-look]")) {
  button.onclick = () => {
    LOOKS[button.dataset.look].forEach((v, i) => { $(SLIDERS[i]).value = v; });
    refresh();
  };
}
$("export").onclick = exportAll;
$("stop").onclick = () => { stopped = true; conversion?.cancel(); };
window.addEventListener("beforeunload", (e) => { if (busy) e.preventDefault(); });

if (!("VideoEncoder" in window)) {
  status("This browser is too old to make videos. Update it (iPhone/iPad: update iOS).");
  $("files").disabled = true;
}
navigator.serviceWorker?.register("sw.js");
