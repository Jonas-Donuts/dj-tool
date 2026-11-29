// Captures the master output as raw PCM blocks for the WAV recorder. Runs on the audio thread.
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 4096;
    this.l = new Float32Array(this.size);
    this.r = new Float32Array(this.size);
    this.n = 0;
    this.on = true;
    this.port.onmessage = (e) => {
      if (e.data === "stop") { this.flush(); this.on = false; this.port.postMessage("stopped"); }
    };
  }
  flush() {
    if (!this.n) return;
    const l = this.l.slice(0, this.n), r = this.r.slice(0, this.n);
    this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
    this.n = 0;
  }
  process(inputs) {
    if (!this.on) return false;
    const input = inputs[0];
    if (input && input.length) {
      const l = input[0], r = input[1] || input[0];
      for (let i = 0; i < l.length; i++) {
        this.l[this.n] = l[i];
        this.r[this.n] = r[i];
        if (++this.n === this.size) this.flush();
      }
    }
    return true;
  }
}
registerProcessor("recorder-processor", RecorderProcessor);
