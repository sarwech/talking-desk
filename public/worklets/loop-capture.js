// Mic capture for the loop station (/minis/loops/). Posts runs of mono samples
// tagged with the AudioContext frame they started at, so a recording can be cut
// to the exact bar. A file in public/ because the CSP allows scripts from 'self'
// only (no blob: modules).
class LoopCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.buf = new Float32Array(4096);
    this.n = 0;
    this.start = 0;
    this.port.onmessage = (e) => {
      this.on = !!e.data;
      if (!this.on) this.flush();
    };
  }
  flush() {
    if (this.n > 0) {
      this.port.postMessage({ frame: this.start, data: this.buf.slice(0, this.n) });
      this.n = 0;
    }
  }
  process(inputs) {
    const inp = inputs[0];
    if (this.on && inp && inp.length) {
      const a = inp[0];
      const b = inp[1];
      const len = a.length;
      if (this.n > 0 && (currentFrame !== this.start + this.n || this.n + len > this.buf.length)) this.flush();
      if (this.n === 0) this.start = currentFrame;
      for (let i = 0; i < len; i++) this.buf[this.n + i] = b ? (a[i] + b[i]) * 0.5 : a[i];
      this.n += len;
      if (this.n >= this.buf.length) this.flush();
    }
    return true;
  }
}
registerProcessor('loop-capture', LoopCapture);
