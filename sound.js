// Slows sound down. Yields short blocks: one Float32Array per channel.
// keepPitch: repeats tiny overlapping pieces so voices do not get deeper.
// Otherwise it plays like a slowed tape.
export function* stretchSound(channels, rate, speed, keepPitch) {
  const length = channels[0].length;
  const total = Math.round(length / speed);
  const block = rate;                                 // about one second at a time

  if (!keepPitch) {
    for (let done = 0; done < total; done += block) {
      const size = Math.min(block, total - done);
      yield channels.map((data) => {
        const out = new Float32Array(size);
        for (let i = 0; i < size; i++) {
          const at = (done + i) * speed;
          const k = Math.floor(at);
          const a = data[Math.min(k, length - 1)];
          const b = data[Math.min(k + 1, length - 1)];
          out[i] = a + (b - a) * (at - k);
        }
        return out;
      });
    }
    return;
  }

  const hop = Math.round(rate * 0.02);                // pieces are two hops long
  const reach = Math.round(rate * 0.01);              // how far to look for a good join
  const fade = Float32Array.from({ length: hop * 2 }, (_, i) =>
    0.5 - 0.5 * Math.cos(Math.PI * i / hop));
  const get = (data, i) => (i >= 0 && i < length ? data[i] : 0);

  let buffers = channels.map(() => new Float32Array(block + hop * 2));
  let filled = 0, sent = 0, previous = null;

  for (let n = 0; sent < total; n++) {
    const ideal = Math.round(n * hop * speed);
    let from = ideal;
    if (previous !== null) {
      // Pick the piece that best continues the one before, so there are no clicks.
      const wanted = previous + hop;
      let best = -Infinity;
      for (let offset = -reach; offset <= reach; offset += 4) {
        let score = 0, energy = 1e-9;
        for (let i = 0; i < hop; i += 4) {
          const x = get(channels[0], ideal + offset + i);
          score += x * get(channels[0], wanted + i);
          energy += x * x;
        }
        score /= Math.sqrt(energy);
        if (score > best) { best = score; from = ideal + offset; }
      }
    }
    previous = from;
    channels.forEach((data, c) => {
      for (let i = 0; i < hop * 2; i++) {
        // The very first piece starts at full volume instead of fading in.
        const gain = n === 0 && i < hop ? 1 : fade[i];
        buffers[c][filled + i] += get(data, from + i) * gain;
      }
    });
    filled += hop;
    if (filled >= block || sent + filled >= total) {
      const size = Math.min(filled, total - sent);
      yield buffers.map((b) => b.slice(0, size));
      sent += size;
      buffers = buffers.map((b) => {
        const next = new Float32Array(b.length);
        next.set(b.subarray(filled, filled + hop));
        return next;
      });
      filled = 0;
    }
  }
}
