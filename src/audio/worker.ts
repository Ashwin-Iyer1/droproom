import { DspCore } from './dsp-core';
import { SNAP_LEN, packSnapshot, type MainToWorkerMsg, type WorkerToMainMsg } from './protocol';

interface WorkerScope {
  onmessage: ((ev: MessageEvent<MainToWorkerMsg>) => void) | null;
  postMessage(message: WorkerToMainMsg, transfer: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;
const core = new DspCore();

// Fixed-size pool of reusable snapshot buffers (ping-ponged with main thread -> zero memory growth)
const snapPool: ArrayBuffer[] = [
  new ArrayBuffer(SNAP_LEN * Float64Array.BYTES_PER_ELEMENT),
  new ArrayBuffer(SNAP_LEN * Float64Array.BYTES_PER_ELEMENT),
];

scope.onmessage = (ev: MessageEvent<MainToWorkerMsg>) => {
  const msg = ev.data;
  if (msg.type === 'pcm') {
    if (msg.returnSnap && snapPool.length < 6) {
      snapPool.push(msg.returnSnap);
    }

    const pcm = new Float32Array(msg.buffer, 0, msg.length);
    core.push(pcm, msg.sampleRate, msg.captureTime);

    // The main thread extrapolates from features.time. Publish the state at
    // that exact hop boundary, avoiding a second phase/envelope advance.
    const features = core.sample();
    const onsets = core.drainOnsets();

    const snapBuf = snapPool.pop() ?? new ArrayBuffer(SNAP_LEN * Float64Array.BYTES_PER_ELEMENT);
    const snapView = new Float64Array(snapBuf, 0, SNAP_LEN);
    packSnapshot(snapView, features, onsets);

    const reply: WorkerToMainMsg = {
      type: 'snapshot',
      pcmBuffer: msg.buffer,
      snapBuffer: snapBuf,
    };
    scope.postMessage(reply, [msg.buffer, snapBuf]);
  } else if (msg.type === 'clock') {
    core.setClock(msg.hint);
  } else if (msg.type === 'reset') {
    core.reset();
  }
};
