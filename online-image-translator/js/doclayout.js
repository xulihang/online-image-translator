// Layout analysis with PP-DocLayoutV3 (ONNX Runtime Web).
// Port of the web-sdk-PP-DocLayoutV3 preprocessing and postprocessing, cut
// down to the boxes used to group OCR lines into panels before merging.
// Detected text regions (paragraphs, captions, balloons) become the panels
// PanelMerger groups the lines by, so neighbouring paragraphs and speech
// balloons stay separate.
//
// The model is the 74 MB fp16 export (input 1x3x800x800). It is loaded and
// cached through the same IndexedDB store as the PaddleOCR models.

const DocLayout = (function() {
  'use strict';

  // ModelScope is the primary source; the GitHub Pages mirror is the fallback.
  const MODEL_URLS = [
    'https://modelscope.cn/models/chenmohan/web-sdk-pp-doclayoutv3/resolve/master/model-fp16.onnx',
    'https://chenmohan123.github.io/web-sdk-PP-DocLayoutV3/models/model-fp16.onnx'
  ];

  const INPUT_SIZE = 800;
  const SCORE_THRESHOLD = 0.5;
  const MIN_BOX_SIZE = 4;

  // The model's 25 output classes, in manifest order. Some names repeat
  // because the model has duplicate class slots.
  const LABELS = [
    'abstract', 'algorithm', 'aside_text', 'chart', 'content',
    'formula', 'doc_title', 'figure_title', 'footer', 'footer',
    'footnote', 'formula_number', 'header', 'header', 'image',
    'formula', 'number', 'paragraph_title', 'reference', 'reference_content',
    'seal', 'table', 'text', 'text', 'vision_footnote'
  ];

  // Only regions that hold running text make useful panels. Figures, tables,
  // charts, seals and formulas are skipped: the lines over them are then
  // clustered by proximity like the lines no region covers.
  const TEXT_LABELS = {
    abstract: true, algorithm: true, aside_text: true, content: true,
    doc_title: true, figure_title: true, footer: true, footnote: true,
    header: true, number: true, paragraph_title: true, reference: true,
    reference_content: true, text: true, vision_footnote: true
  };

  let session = null;
  let sessionPromise = null;
  let sessionBackend = null;
  // Set when WebGPU cannot run the model, so later detections skip it.
  let forceWasm = false;
  // ONNX Runtime sessions are not guaranteed to accept concurrent runs (the
  // tall-image path starts several OCR parts at once), so detections queue up.
  let queue = Promise.resolve();

  function sigmoid(value) {
    if (value >= 0) return 1 / (1 + Math.exp(-value));
    const exponential = Math.exp(value);
    return exponential / (1 + exponential);
  }

  function disposeSession(ortSession) {
    try {
      if (ortSession && typeof ortSession.release === 'function') {
        const released = ortSession.release();
        if (released && typeof released.catch === 'function') released.catch(function() {});
      }
    } catch (e) {}
  }

  async function createSession(useWasm) {
    if (!window.ort) throw new Error('ONNX Runtime is not loaded');

    let modelBuffer = null;
    for (let i = 0; i < MODEL_URLS.length; i++) {
      try {
        modelBuffer = await OCR.loadModelBuffer(MODEL_URLS[i]);
        break;
      } catch (e) {
        if (i === MODEL_URLS.length - 1) throw e;
        console.warn('[DocLayout] Model download failed, trying mirror:', e);
      }
    }

    // Follow the OCR backend setting. The model is 74 MB in memory and runs
    // much faster on WebGPU; if WebGPU cannot run it, ensureSession() rebuilds
    // the session on WASM.
    sessionBackend = useWasm ? 'wasm' : 'webgpu';
    session = await window.ort.InferenceSession.create(modelBuffer, {
      executionProviders: useWasm ? ['wasm'] : ['webgpu', 'wasm'],
      graphOptimizationLevel: 'all'
    });
    return session;
  }

  // Create the ONNX session once, on the backend selected for PaddleOCR.
  // If WebGPU session creation fails, fall back to WASM straight away.
  async function ensureSession() {
    if (session) return session;
    if (sessionPromise) return sessionPromise;

    const wantedWasm = forceWasm || typeof OCR === 'undefined'
      || !OCR.getBackend || OCR.getBackend() !== 'webgpu';
    sessionPromise = createSession(wantedWasm).catch(async function(e) {
      if (wantedWasm) throw e;
      console.warn('[DocLayout] WebGPU session failed, falling back to WASM:', e);
      forceWasm = true;
      return createSession(true);
    });

    try {
      return await sessionPromise;
    } catch (e) {
      // Let a later run retry (e.g. the network came back).
      sessionPromise = null;
      throw e;
    }
  }

  async function runOnce(ortSession, data) {
    const input = new window.ort.Tensor('float32', data, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    const feeds = {};
    feeds[ortSession.inputNames[0]] = input;
    try {
      return await ortSession.run(feeds);
    } finally {
      if (input.dispose) input.dispose();
    }
  }

  // Some models/ops are claimed by the WebGPU EP but fail when the kernel is
  // compiled (e.g. MaxPool with ceil_mode). Rebuild the session on WASM and
  // retry the inference once.
  async function runWithFallback(data) {
    let ortSession = await ensureSession();
    try {
      return await runOnce(ortSession, data);
    } catch (e) {
      if (sessionBackend !== 'webgpu') throw e;
      console.warn('[DocLayout] WebGPU inference failed, retrying on WASM:', e);
      forceWasm = true;
      disposeSession(ortSession);
      session = null;
      sessionPromise = null;
      ortSession = await ensureSession();
      return await runOnce(ortSession, data);
    }
  }

  // Resize the whole image to the model's square input (as the SDK's
  // preprocessor does) and return a normalized NCHW float32 tensor.
  function preprocess(img) {
    const canvas = document.createElement('canvas');
    canvas.width = INPUT_SIZE;
    canvas.height = INPUT_SIZE;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, INPUT_SIZE, INPUT_SIZE);

    const pixels = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
    const plane = INPUT_SIZE * INPUT_SIZE;
    const data = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      data[i] = pixels[i * 4] / 255;
      data[plane + i] = pixels[i * 4 + 1] / 255;
      data[2 * plane + i] = pixels[i * 4 + 2] / 255;
    }
    return data;
  }

  function findOutput(outputs, ortSession, name, index) {
    if (outputs[name]) return outputs[name];
    const fallback = ortSession.outputNames && ortSession.outputNames[index];
    return fallback ? outputs[fallback] : null;
  }

  // logits: [1, queries, classes], boxes: [1, queries, 4] normalized
  // center-x/center-y/width/height. Scores are sigmoid logits; the boxes are
  // scaled to the original image size.
  function postprocess(logits, boxes, width, height) {
    const queries = logits.dims[1];
    const classes = logits.dims[2];
    const scores = logits.data;
    const coords = boxes.data;
    const regions = [];

    for (let q = 0; q < queries; q++) {
      let best = -Infinity;
      let bestClass = 0;
      const offset = q * classes;
      for (let c = 0; c < classes; c++) {
        const value = scores[offset + c];
        if (value > best) {
          best = value;
          bestClass = c;
        }
      }
      const score = sigmoid(best);
      if (score < SCORE_THRESHOLD) continue;
      const label = LABELS[bestClass];
      if (!TEXT_LABELS[label]) continue;

      const b = q * 4;
      const boxWidth = coords[b + 2] * width;
      const boxHeight = coords[b + 3] * height;
      let left = (coords[b] - coords[b + 2] / 2) * width;
      let top = (coords[b + 1] - coords[b + 3] / 2) * height;
      let rightEdge = left + boxWidth;
      let bottomEdge = top + boxHeight;

      left = Math.max(0, Math.min(width, left));
      top = Math.max(0, Math.min(height, top));
      rightEdge = Math.max(0, Math.min(width, rightEdge));
      bottomEdge = Math.max(0, Math.min(height, bottomEdge));

      if (rightEdge - left < MIN_BOX_SIZE || bottomEdge - top < MIN_BOX_SIZE) continue;

      regions.push({
        left: left,
        top: top,
        width: rightEdge - left,
        height: bottomEdge - top,
        label: label,
        score: score
      });
    }
    return regions;
  }

  // Detect the text regions of an image. Resolves with
  // [{ left, top, width, height, label, score }] in the image's own pixels.
  function detectPanels(imageDataURL, onProgress) {
    const operation = queue.then(function() {
      return detectOnce(imageDataURL, onProgress);
    });
    queue = operation.then(function() {}, function() {});
    return operation;
  }

  async function detectOnce(imageDataURL, onProgress) {
    const img = new Image();
    img.src = imageDataURL;
    await new Promise(function(resolve, reject) {
      img.onload = resolve;
      img.onerror = function() { reject(new Error('Failed to load image for layout analysis')); };
    });

    if (onProgress) onProgress(t('layout_model_loading'));
    await ensureSession();

    if (onProgress) onProgress(t('layout_analyzing'));
    const data = preprocess(img);
    const outputMap = await runWithFallback(data);
    const logits = findOutput(outputMap, session, 'logits', 0);
    const boxes = findOutput(outputMap, session, 'pred_boxes', 1);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;

    let regions = [];
    try {
      if (logits && boxes) regions = postprocess(logits, boxes, width, height);
    } finally {
      const seen = [];
      for (const name in outputMap) {
        const tensor = outputMap[name];
        if (tensor && tensor.dispose && seen.indexOf(tensor) === -1) {
          seen.push(tensor);
          tensor.dispose();
        }
      }
    }
    return regions;
  }

  return {
    detectPanels: detectPanels
  };
})();
