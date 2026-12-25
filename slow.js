// Slow motion export: new video frames in between the real ones, and slowed sound.
import {
  Output, BufferTarget, Mp4OutputFormat, CanvasSource, AudioSampleSource, AudioSample,
  VideoSampleSink, AudioSampleSink, QUALITY_HIGH, getFirstEncodableAudioCodec,
} from "./vendor/mediabunny.min.mjs";
import { createInterpolator } from "./motion.js";
import { stretchSound } from "./sound.js";

// Read a whole sound track into one list of numbers per channel, starting at `start`.
async function readSound(track, start, end) {
  const rate = await track.getSampleRate();
  const count = await track.getNumberOfChannels();
  const length = Math.max(1, Math.round((end - start) * rate));
  const channels = Array.from({ length: count }, () => new Float32Array(length));
  for await (const sample of new AudioSampleSink(track).samples()) {
    const offset = Math.round((sample.timestamp - start) * rate);
    for (let c = 0; c < count; c++) {
      const data = new Float32Array(sample.numberOfFrames);
      sample.copyTo(data, { planeIndex: c, format: "f32-planar" });
      const skip = Math.max(0, -offset);
      const room = length - Math.max(0, offset);
      if (room > 0 && skip < data.length) {
        channels[c].set(data.subarray(skip, skip + room), Math.max(0, offset));
      }
    }
    sample.close();
  }
  return { channels, rate };
}

async function writeSound(source, sound, speed, keepPitch, check) {
  let written = 0;
  for (const block of stretchSound(sound.channels, sound.rate, speed, keepPitch)) {
    check();
    const frames = block[0].length;
    const data = new Float32Array(frames * block.length);
    block.forEach((channel, c) => data.set(channel, c * frames));
    const sample = new AudioSample({
      data, format: "f32-planar", numberOfChannels: block.length,
      sampleRate: sound.rate, timestamp: written / sound.rate,
    });
    await source.add(sample);
    sample.close();
    written += frames;
  }
  source.close();
}

// job: { input, effect, settings, codec, speed, smoothing, fps, sound, toCanvas,
//        onProgress, isStopped }
export async function slowDown(job) {
  const { input, effect, settings, codec, speed, toCanvas } = job;
  const check = () => { if (job.isStopped()) throw new Error("stopped"); };
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error("no video found");
  if (!(await video.canDecode())) throw new Error("this browser cannot read this kind of video");
  const start = await video.getFirstTimestamp();
  const end = await video.computeDuration();
  const stats = await video.computePacketStats(120);
  const fps = job.fps || Math.min(60, Math.max(1, Math.round(stats.averagePacketRate)));

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  effect.render(toBlank(settings), settings);        // sets the canvas size before encoding
  const videoOut = new CanvasSource(effect.canvas, { codec, quality: QUALITY_HIGH });
  output.addVideoTrack(videoOut, { frameRate: fps });

  const sounds = [];
  if (job.sound !== "mute") {
    for (const track of await input.getAudioTracks()) {
      if (!(await track.canDecode())) throw new Error("cannot read its sound. Choose Mute");
      const sound = await readSound(track, start, end);
      const audioCodec = await getFirstEncodableAudioCodec(["aac", "opus"], {
        numberOfChannels: sound.channels.length, sampleRate: sound.rate,
      });
      if (!audioCodec) throw new Error("this browser cannot save slowed sound. Choose Mute");
      const source = new AudioSampleSource({ codec: audioCodec, quality: QUALITY_HIGH });
      output.addAudioTrack(source);
      sounds.push({ source, sound });
    }
  }

  const smoother = job.smoothing === "off" ? null : createInterpolator(job.smoothing);
  const total = Math.max(1, Math.round((end - start) / speed * fps));

  async function writePictures() {
    let first = null, second = document.createElement("canvas");
    let firstTime = 0, n = 0;
    const timeOf = (i) => start + i / fps * speed;   // moment in the original clip
    async function emit(picture) {
      check();
      effect.render(picture, settings);
      await videoOut.add(n / fps, 1 / fps);
      n++;
      job.onProgress(n / total);
    }
    for await (const sample of new VideoSampleSink(video).samples()) {
      check();
      const time = sample.timestamp;
      toCanvas(sample, second);
      sample.close();
      if (first && n < total && timeOf(n) < time) {
        smoother?.setPair(first, second);
        while (n < total && timeOf(n) < time) {
          const t = Math.min(1, Math.max(0, (timeOf(n) - firstTime) / (time - firstTime)));
          // Real frames are used as they are; only the gaps are made up.
          await emit(!smoother || t < 0.02 ? first : smoother.at(t));
        }
      }
      [first, second] = [second, first ?? document.createElement("canvas")];
      firstTime = time;
    }
    while (first && n < total) await emit(first);    // hold the last frame
    videoOut.close();
  }

  try {
    await output.start();
    await Promise.all([
      writePictures(),
      ...sounds.map((s) => writeSound(s.source, s.sound, speed, job.sound === "pitch", check)),
    ]);
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
  return target.buffer;
}

function toBlank(s) {
  const c = document.createElement("canvas");
  c.width = s.width;
  c.height = s.height;
  return c;
}
