/**
 * Voice mode's microphone tap (src/scripts/talk/mic.ts loads it). Runs on the
 * audio thread: collects the input into ~20 ms blocks and posts them to the
 * page, which resamples them and looks for speech. A plain file in public/
 * because the CSP only lets worklets load from this origin (no blob: URLs).
 */
const BLOCK = 1024;

class TalkMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(BLOCK);
    this.filled = 0;
  }

  process(inputs) {
    // The node is mono (channelCount 1, explicit), so channel 0 is the whole input.
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    let at = 0;
    while (at < input.length) {
      const take = Math.min(BLOCK - this.filled, input.length - at);
      this.block.set(input.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === BLOCK) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(BLOCK);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('talk-mic', TalkMic);
