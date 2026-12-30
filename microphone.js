// Passes microphone audio on in pieces of about 40 ms.
class Microphone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.piece = new Float32Array(2048);
    this.used = 0;
  }

  process([input]) {
    const samples = input[0];
    if (samples) {
      for (const sample of samples) {
        this.piece[this.used++] = sample;
        if (this.used === this.piece.length) {
          this.port.postMessage(this.piece, [this.piece.buffer]);
          this.piece = new Float32Array(2048);
          this.used = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("microphone", Microphone);
