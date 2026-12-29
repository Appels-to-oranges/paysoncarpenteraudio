import { BassEngine, Decimator } from "./dsp.js";

const CHUNK = 256; // samples per message to the key detector (~85 ms)
const METER_BLOCKS = 16;

class ChromeBassProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.engine = new BassEngine(sampleRate);
    this.engine.presetTrim(processorOptions?.trimDb ?? 0);
    this.engine.setProtection(processorOptions.protection);
    this.feed = new Decimator(sampleRate);
    this.chunk = new Float32Array(CHUNK);
    this.fill = 0;
    this.blocks = 0;
    this.quiet = new Float32Array(128);
    this.emit = (v) => {
      this.chunk[this.fill++] = v;
      if (this.fill === CHUNK) {
        this.port.postMessage({ samples: this.chunk.slice(), rate: this.feed.rate });
        this.fill = 0;
      }
    };
    this.port.onmessage = ({ data }) => {
      if (data.plan) this.engine.setPlan(data.plan, data.glideS);
      if (data.protection) this.engine.setProtection(data.protection);
      if (data.settle) this.engine.settle();
      if ("compare" in data) this.engine.setCompare(data.compare);
    };
  }

  process([input], [output]) {
    const n = output[0].length;
    if (this.quiet.length !== n) this.quiet = new Float32Array(n);
    const L = input[0] || this.quiet, R = input[1] || L;
    this.engine.process(L, R, output[0], output[1] || output[0]);
    this.feed.process(L, R, this.emit);
    if (++this.blocks >= METER_BLOCKS) {
      this.blocks = 0;
      this.port.postMessage({ meter: this.engine.takeMeter() });
    }
    return true;
  }
}

registerProcessor("chrome-bass", ChromeBassProcessor);
