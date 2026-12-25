/**
 * Audio thread code for the built-in decks. Plain JavaScript because AudioWorklet modules are loaded by URL.
 *  - "deck": plays a stereo buffer at any speed, forwards and backwards, so the jog wheels can scratch
 *  - "tap":  copies what the crowd would hear to the main thread for the beat analysis
 */
class DeckProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = null; this.right = null; this.position = 0; this.speed = 0; this.target = 0; this.count = 0; this.loop = null;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'load') { this.left = m.left; this.right = m.right; this.position = 0; this.speed = this.target = 0; this.loop = null; }
      else if (m.type === 'speed') { this.target = m.speed; this.glide = m.glide; }
      else if (m.type === 'seek') this.position = m.position;
      else if (m.type === 'loop') this.loop = m.loop;
    };
    this.glide = 0.004;
  }
  process(_inputs, outputs) {
    const [l, r] = outputs[0];
    if (!this.left) return true;
    const n = this.left.length, k = 1 - Math.exp(-1 / (this.glide * sampleRate));
    for (let i = 0; i < l.length; i++) {
      this.speed += (this.target - this.speed) * k;
      let p = this.position;
      if (p < 0) p += n; else if (p >= n) p -= n;
      if (this.loop && this.target > 0 && p >= this.loop.end) p -= this.loop.end - this.loop.start;
      const a = Math.floor(p), f = p - a, i0 = a > 0 ? a - 1 : n - 1, i2 = a + 1 < n ? a + 1 : 0, i3 = a + 2 < n ? a + 2 : (a + 2) % n;
      // cubic interpolation, clean enough for slow scratching
      const read = (b) => { const y0 = b[i0], y1 = b[a], y2 = b[i2], y3 = b[i3]; const c1 = 0.5 * (y2 - y0), c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3, c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2); return ((c3 * f + c2) * f + c1) * f + y1; };
      const quiet = Math.min(1, Math.abs(this.speed) * 25); // no DC hum when the platter stands still
      l[i] = read(this.left) * quiet;
      if (r) r[i] = read(this.right) * quiet;
      this.position = p + this.speed;
    }
    if (++this.count % 6 === 0) this.port.postMessage({ position: this.position, speed: this.speed, time: currentTime });
    return true;
  }
}

class TapProcessor extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(960); this.fill = 0; this.start = 0; }
  process(inputs) {
    const input = inputs[0];
    const l = input[0], r = input[1] || l;
    const n = l ? l.length : 128;
    for (let i = 0; i < n; i++) {
      if (this.fill === 0) this.start = currentTime + i / sampleRate;
      this.buffer[this.fill * 2] = l ? l[i] : 0; this.buffer[this.fill * 2 + 1] = l ? r[i] : 0;
      if (++this.fill === 480) { const out = this.buffer; this.port.postMessage({ pcm: out, time: this.start }, [out.buffer]); this.buffer = new Float32Array(960); this.fill = 0; }
    }
    return true;
  }
}
registerProcessor('deck', DeckProcessor);
registerProcessor('tap', TapProcessor);
