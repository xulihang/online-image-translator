// PP-DocLayoutV3 inference worker.
//
// Layout analysis runs in its own worker with its own ONNX Runtime instance:
// if the WebGPU EP cannot run the model (e.g. the MaxPool with ceil_mode
// throws) it leaves that ORT instance unusable. Keeping it in a worker means
// the main thread's ORT sessions (PaddleOCR) are not affected, so the
// detector can try WebGPU and still fall back to WASM safely.
//
// Messages:
//   { type: 'init', scripts, wasmPaths, backend, modelBuffer } -> { type: 'ready' }
//   { type: 'run', data, dims } -> { type: 'result', logits, logitsDims, boxes, boxesDims }
// Errors reply with { type: 'error', message }.

/* global importScripts, ort */
let session = null;
let inputName = null;

function disposeOutputs(outputs) {
  const seen = [];
  for (const name in outputs) {
    const tensor = outputs[name];
    if (tensor && tensor.dispose && seen.indexOf(tensor) === -1) {
      seen.push(tensor);
      tensor.dispose();
    }
  }
}

self.onmessage = async function(e) {
  const msg = e.data || {};
  try {
    if (msg.type === 'init') {
      let lastError = null;
      let loaded = false;
      for (const url of msg.scripts) {
        try {
          importScripts(url);
          loaded = true;
          break;
        } catch (err) {
          lastError = err;
        }
      }
      if (!loaded) throw lastError || new Error('Failed to load ONNX Runtime');

      self.ort.env.wasm.wasmPaths = msg.wasmPaths;
      session = await self.ort.InferenceSession.create(msg.modelBuffer, {
        executionProviders: msg.backend === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'],
        graphOptimizationLevel: 'all'
      });
      inputName = session.inputNames[0];
      self.postMessage({ type: 'ready' });
      return;
    }

    if (msg.type === 'run') {
      if (!session) throw new Error('Layout session is not initialized');
      const input = new self.ort.Tensor('float32', msg.data, msg.dims);
      const feeds = {};
      feeds[inputName] = input;

      let outputs;
      try {
        outputs = await session.run(feeds);
      } finally {
        if (input.dispose) input.dispose();
      }

      const logits = outputs.logits || outputs[session.outputNames[0]];
      const boxes = outputs.pred_boxes || outputs[session.outputNames[1]];
      if (!logits || !boxes) throw new Error('Layout model outputs are missing');

      const result = {
        type: 'result',
        logits: logits.data.slice(),
        logitsDims: Array.prototype.slice.call(logits.dims),
        boxes: boxes.data.slice(),
        boxesDims: Array.prototype.slice.call(boxes.dims)
      };
      disposeOutputs(outputs);
      self.postMessage(result, [result.logits.buffer, result.boxes.buffer]);
      return;
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
