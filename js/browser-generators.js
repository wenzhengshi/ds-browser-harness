const clampNumber = (value, minimum, maximum, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
};

const supportedVideoMime = (format, withAudio = false) => {
  const candidates =
    format === "mp4"
      ? withAudio
        ? [
            "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
            "video/mp4;codecs=avc1.42001E,mp4a.40.2",
            "video/mp4",
          ]
        : [
            "video/mp4;codecs=avc1.42E01E",
            "video/mp4;codecs=avc1.42001E",
            "video/mp4",
          ]
      : withAudio
        ? [
            "video/webm;codecs=vp9,opus",
            "video/webm;codecs=vp8,opus",
            "video/webm",
          ]
        : [
            "video/webm;codecs=vp9",
            "video/webm;codecs=vp8",
            "video/webm",
          ];
  return (
    candidates.find(
      (mimeType) =>
        typeof MediaRecorder !== "undefined" &&
        MediaRecorder.isTypeSupported(mimeType)
    ) || ""
  );
};

const recordCanvasVideoIframeLegacy = async (options = {}) => {
  const format = options.format === "webm" ? "webm" : "mp4";
  const mimeType = supportedVideoMime(format);
  if (!mimeType) {
    throw new Error(
      `当前浏览器不支持 ${format.toUpperCase()} MediaRecorder 编码`
    );
  }
  const width = Math.round(
    clampNumber(options.width, 64, 1920, 1280)
  );
  const height = Math.round(
    clampNumber(options.height, 64, 1080, 720)
  );
  const fps = Math.round(
    clampNumber(options.fps, 1, 60, 30)
  );
  const duration = clampNumber(options.duration, 0.2, 60, 5);
  const code = String(options.code || "").trim();
  if (!code) {
    throw new Error("canvas-video 需要提供绘制代码 code");
  }
  const token = crypto.randomUUID();
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.style.cssText =
    "position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;border:0;";
  const payload = JSON.stringify({
    token,
    width,
    height,
    fps,
    duration,
    mimeType,
    code,
  }).replaceAll("<", "\\u003c");
  iframe.srcdoc = `<!doctype html>
<html>
<body style="margin:0;background:#000">
<canvas id="film" width="${width}" height="${height}"></canvas>
<script>
(() => {
  const options = ${payload};
  const canvas = document.getElementById("film");
  const context = canvas.getContext("2d", { alpha: false });
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const draw = new AsyncFunction(
    "ctx",
    "canvas",
    "time",
    "frame",
    "options",
    options.code
  );
  const stream = canvas.captureStream(options.fps);
  const recorder = new MediaRecorder(stream, {
    mimeType: options.mimeType,
    videoBitsPerSecond: Math.max(
      500000,
      Math.round(options.width * options.height * options.fps * 0.12)
    ),
  });
  const chunks = [];
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };
  recorder.onerror = (event) => {
    parent.postMessage(
      {
        token: options.token,
        ok: false,
        error: event.error?.message || "MediaRecorder 录制失败",
      },
      "*"
    );
  };
  recorder.onstop = async () => {
    try {
      const blob = new Blob(chunks, { type: options.mimeType });
      const bytes = await blob.arrayBuffer();
      parent.postMessage(
        {
          token: options.token,
          ok: true,
          bytes,
          mimeType: options.mimeType,
          size: blob.size,
        },
        "*",
        [bytes]
      );
    } catch (error) {
      parent.postMessage(
        {
          token: options.token,
          ok: false,
          error: error?.message || String(error),
        },
        "*"
      );
    } finally {
      stream.getTracks().forEach((track) => track.stop());
    }
  };
  recorder.start(250);
  const startedAt = performance.now();
  let frame = 0;
  const nextFrame = async () => {
    try {
      const time = (performance.now() - startedAt) / 1000;
      frame += 1;
      await draw(context, canvas, time, frame, options);
      if (time < options.duration) {
        setTimeout(nextFrame, Math.max(1, 1000 / options.fps));
      } else {
        setTimeout(() => {
          if (recorder.state !== "inactive") recorder.stop();
        }, 120);
      }
    } catch (error) {
      if (recorder.state !== "inactive") recorder.stop();
      parent.postMessage(
        {
          token: options.token,
          ok: false,
          error: error?.stack || error?.message || String(error),
        },
        "*"
      );
    }
  };
  nextFrame();
})();
</script>
</body>
</html>`;

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timer);
      iframe.remove();
    };
    const onMessage = (event) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data;
      if (!data || data.token !== token) return;
      if (settled) return;
      settled = true;
      if (!data.ok) {
        cleanup();
        reject(new Error(data.error || "浏览器视频生成失败"));
        return;
      }
      const blob = new Blob([data.bytes], {
        type: data.mimeType || mimeType,
      });
      cleanup();
      resolve(blob);
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("浏览器视频生成超时"));
    }, Math.ceil(duration * 1000) + 20000);
    window.addEventListener("message", onMessage);
    document.body.appendChild(iframe);
  });
};

const createProceduralMusic = async (audio, duration) => {
  const settings =
    audio === true
      ? { enabled: true }
      : audio && typeof audio === "object"
        ? audio
        : null;
  if (!settings || settings.enabled === false) return null;
  const AudioContextClass =
    window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    throw new Error("当前浏览器不支持 Web Audio，无法给视频配音乐");
  }
  const context = new AudioContextClass({ sampleRate: 48000 });
  if (context.state === "suspended") {
    await context.resume().catch(() => {});
  }
  if (context.state !== "running") {
    await context.close().catch(() => {});
    throw new Error("浏览器阻止了音频启动，请再次点击生成");
  }
  const destination = context.createMediaStreamDestination();
  const master = context.createGain();
  master.connect(destination);
  const bpm = clampNumber(settings.bpm, 60, 180, 120);
  const beat = 60 / bpm;
  const start = context.currentTime + 0.08;
  const end = start + duration;
  const volume = clampNumber(settings.volume, 0.05, 0.8, 0.28);
  master.gain.setValueAtTime(volume, start);
  master.gain.setValueAtTime(volume, Math.max(start, end - 1));
  master.gain.linearRampToValueAtTime(0.0001, end);

  const tone = ({
    frequency,
    when,
    length,
    type = "sine",
    gain = 0.08,
    endFrequency = 0,
  }) => {
    if (when >= end || length <= 0) return;
    const oscillator = context.createOscillator();
    const envelope = context.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, when);
    if (endFrequency > 0) {
      oscillator.frequency.exponentialRampToValueAtTime(
        endFrequency,
        when + Math.min(length, 0.16)
      );
    }
    envelope.gain.setValueAtTime(0.0001, when);
    envelope.gain.exponentialRampToValueAtTime(
      Math.max(0.0002, gain),
      when + 0.012
    );
    envelope.gain.exponentialRampToValueAtTime(
      0.0001,
      when + length
    );
    oscillator.connect(envelope);
    envelope.connect(master);
    oscillator.start(when);
    oscillator.stop(when + length + 0.02);
  };

  const noise = ({
    when,
    length,
    gain = 0.03,
    highpass = 5000,
  }) => {
    if (when >= end) return;
    const sampleCount = Math.max(
      1,
      Math.ceil(context.sampleRate * length)
    );
    const buffer = context.createBuffer(
      1,
      sampleCount,
      context.sampleRate
    );
    const data = buffer.getChannelData(0);
    for (let index = 0; index < data.length; index += 1) {
      data[index] = Math.random() * 2 - 1;
    }
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const envelope = context.createGain();
    source.buffer = buffer;
    filter.type = "highpass";
    filter.frequency.value = highpass;
    envelope.gain.setValueAtTime(gain, when);
    envelope.gain.exponentialRampToValueAtTime(
      0.0001,
      when + length
    );
    source.connect(filter);
    filter.connect(envelope);
    envelope.connect(master);
    source.start(when);
    source.stop(when + length);
  };

  const chords = [
    [261.63, 329.63, 392.0],
    [196.0, 246.94, 392.0],
    [220.0, 261.63, 329.63],
    [174.61, 220.0, 261.63],
  ];
  const melody = [
    523.25, 659.25, 783.99, 659.25,
    587.33, 493.88, 587.33, 659.25,
    523.25, 659.25, 880.0, 783.99,
    698.46, 587.33, 523.25, 493.88,
  ];
  const barLength = beat * 4;
  const barCount = Math.ceil(duration / barLength);
  for (let bar = 0; bar < barCount; bar += 1) {
    const barStart = start + bar * barLength;
    const chord = chords[bar % chords.length];
    chord.forEach((frequency, index) => {
      tone({
        frequency,
        when: barStart + 0.015 * index,
        length: Math.min(barLength * 0.92, end - barStart),
        type: "triangle",
        gain: 0.035,
      });
    });
    tone({
      frequency: chord[0] / 2,
      when: barStart,
      length: Math.min(beat * 1.8, end - barStart),
      type: "sine",
      gain: 0.07,
    });
    tone({
      frequency: chord[0] / 2,
      when: barStart + beat * 2,
      length: Math.min(beat * 1.8, end - barStart - beat * 2),
      type: "sine",
      gain: 0.06,
    });
    for (let step = 0; step < 8; step += 1) {
      const when = barStart + step * (beat / 2);
      tone({
        frequency: melody[(bar * 8 + step) % melody.length],
        when,
        length: beat * 0.42,
        type: step % 2 === 0 ? "triangle" : "sine",
        gain: 0.052,
      });
      noise({
        when,
        length: 0.035,
        gain: step % 2 === 0 ? 0.018 : 0.011,
        highpass: 7000,
      });
    }
    for (let step = 0; step < 4; step += 1) {
      if (step === 0 || step === 2) {
        tone({
          frequency: 130,
          when: barStart + step * beat,
          length: 0.16,
          type: "sine",
          gain: 0.16,
          endFrequency: 45,
        });
      } else {
        noise({
          when: barStart + step * beat,
          length: 0.1,
          gain: 0.045,
          highpass: 1200,
        });
      }
    }
  }

  return {
    context,
    destination,
    stop: () => context.close().catch(() => {}),
  };
};

const recordCanvasVideo = async (options = {}) => {
  const format = options.format === "webm" ? "webm" : "mp4";
  const audioRequested =
    options.audio === true ||
    (options.audio &&
      typeof options.audio === "object" &&
      options.audio.enabled !== false);
  const mimeType = supportedVideoMime(format, audioRequested);
  if (!mimeType) {
    throw new Error(
      `当前浏览器不支持 ${format.toUpperCase()} MediaRecorder 编码`
    );
  }
  const width = Math.round(
    clampNumber(options.width, 64, 1920, 1280)
  );
  const height = Math.round(
    clampNumber(options.height, 64, 1080, 720)
  );
  const fps = Math.round(
    clampNumber(options.fps, 1, 60, 30)
  );
  const duration = clampNumber(options.duration, 0.2, 60, 5);
  const code = String(options.code || "").trim();
  if (!code) {
    throw new Error("canvas-video 需要提供绘制代码 code");
  }
  const engine =
    options.engine === "three" ? "three" : "canvas";
  const configuredServerBase = String(
    window.__CHAT_DEMO_HARNESS_SERVER_URL__ || ""
  ).trim();
  const serverBase = (
    configuredServerBase ||
    (["http:", "https:"].includes(window.location.protocol)
      ? `${window.location.origin}/`
      : "http://127.0.0.1:8899/")
  ).replace(/\/+$/, "/");
  const threeUrl =
    window.__DS_STANDALONE_THREE_URL__ ||
    new URL("vendor/three.min.js", serverBase).href;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.style.cssText =
    "position:fixed;left:0;top:0;pointer-events:none;opacity:0.001;z-index:-1;";
  document.body.appendChild(canvas);
  const context = canvas.getContext("2d", { alpha: false });
  const canvasStream = canvas.captureStream(fps);
  let music;
  try {
    music = await createProceduralMusic(options.audio, duration);
  } catch (error) {
    canvas.remove();
    throw error;
  }
  const stream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...(music?.destination.stream.getAudioTracks() || []),
  ]);
  const track = stream.getVideoTracks()[0];
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: Math.max(
      500000,
      Math.round(width * height * fps * 0.12)
    ),
    audioBitsPerSecond: 128000,
  });
  const chunks = [];
  recorder.ondataavailable = (event) => {
    if (event.data?.size) chunks.push(event.data);
  };

  const workerSource = `
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    self.onmessage = async (event) => {
      const {
        code,
        width,
        height,
        fps,
        duration,
        options,
        engine,
        threeUrl,
      } = event.data;
      try {
        const canvas = new OffscreenCanvas(width, height);
        let context;
        let THREE = null;
        let renderer = null;
        let scene = null;
        let camera = null;
        if (engine === "three") {
          importScripts(threeUrl);
          THREE = self.THREE;
          const gl = canvas.getContext("webgl2", {
            alpha: false,
            antialias: true,
            preserveDrawingBuffer: true,
          });
          if (!gl || !THREE) {
            throw new Error("Three.js WebGL2 初始化失败");
          }
          renderer = new THREE.WebGLRenderer({
            canvas,
            context: gl,
            antialias: true,
          });
          renderer.setSize(width, height, false);
          renderer.setClearColor(0x050816, 1);
          scene = new THREE.Scene();
          camera = new THREE.PerspectiveCamera(
            50,
            width / height,
            0.1,
            100
          );
          camera.position.set(0, 0, 4);
          context = gl;
        } else {
          context = canvas.getContext("2d", { alpha: false });
        }
        const draw = new AsyncFunction(
          "ctx",
          "canvas",
          "time",
          "frame",
          "options",
          "THREE",
          "scene",
          "camera",
          "renderer",
          code
        );
        const totalFrames = Math.max(1, Math.ceil(duration * fps));
        const frameDelay = 1000 / fps;
        for (let frame = 0; frame < totalFrames; frame += 1) {
          const startedAt = performance.now();
          const time = frame / fps;
          await draw(
            context,
            canvas,
            time,
            frame,
            options,
            THREE,
            scene,
            camera,
            renderer
          );
          if (renderer && scene && camera) {
            renderer.render(scene, camera);
          }
          const bitmap = canvas.transferToImageBitmap();
          self.postMessage(
            { type: "frame", bitmap, time },
            [bitmap]
          );
          const remaining = frameDelay - (performance.now() - startedAt);
          if (remaining > 0) {
            await new Promise((resolve) => setTimeout(resolve, remaining));
          }
        }
        self.postMessage({ type: "done" });
      } catch (error) {
        self.postMessage({
          type: "error",
          error: error?.stack || error?.message || String(error),
        });
      }
    };
  `;
  const workerUrl = URL.createObjectURL(
    new Blob([workerSource], { type: "text/javascript" })
  );
  const worker = new Worker(workerUrl);

  let settled = false;
  let timeoutId = 0;
  const cleanup = () => {
    window.clearTimeout(timeoutId);
    worker.terminate();
    URL.revokeObjectURL(workerUrl);
    stream.getTracks().forEach((item) => item.stop());
    void music?.stop();
    canvas.remove();
  };
  const blob = await new Promise((resolve, reject) => {
    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // The stream may already be stopped after a recorder error.
        }
      }
      cleanup();
      reject(
        error instanceof Error ? error : new Error(String(error))
      );
    };
    recorder.onerror = (event) =>
      fail(event.error || new Error("MediaRecorder 录制失败"));
    recorder.onstop = () => {
      if (settled) return;
      settled = true;
      const output = new Blob(chunks, { type: mimeType });
      cleanup();
      resolve(output);
    };
    worker.onerror = (event) =>
      fail(new Error(event.message || "生成 Worker 执行失败"));
    worker.onmessage = (event) => {
      const message = event.data || {};
      if (message.type === "frame" && message.bitmap) {
        context.drawImage(
          message.bitmap,
          0,
          0,
          width,
          height
        );
        message.bitmap.close();
        track.requestFrame?.();
      } else if (message.type === "done") {
        window.setTimeout(() => {
          if (recorder.state !== "inactive") recorder.stop();
        }, 180);
      } else if (message.type === "error") {
        fail(new Error(message.error || "生成代码执行失败"));
      }
    };
    timeoutId = window.setTimeout(
      () => fail(new Error("浏览器视频生成超时")),
      Math.ceil(duration * 1000) + 20000
    );
    recorder.start(200);
    worker.postMessage({
      code,
      width,
      height,
      fps,
      duration,
      options,
      engine,
      threeUrl,
    });
  });
  if (!blob.size) {
    throw new Error("MediaRecorder 没有生成有效的视频数据");
  }
  return blob;
};

const artifactRuntimeWorkerSource = String.raw`
  const HarnessArtifact = (() => {
    const encoder = new TextEncoder();
    const toBytes = (value) => {
      if (value instanceof Uint8Array) return value;
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(
          value.buffer,
          value.byteOffset,
          value.byteLength
        );
      }
      return encoder.encode(
        typeof value === "string" ? value : JSON.stringify(value)
      );
    };
    const concat = (...values) => {
      const chunks = [];
      const append = (value) => {
        if (Array.isArray(value)) {
          value.forEach(append);
          return;
        }
        chunks.push(value);
      };
      values.forEach(append);
      const bytes = chunks.map(toBytes);
      const total = bytes.reduce(
        (sum, chunk) => sum + chunk.byteLength,
        0
      );
      const output = new Uint8Array(total);
      let offset = 0;
      for (const chunk of bytes) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return output;
    };
    const crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value =
          value & 1
            ? 0xedb88320 ^ (value >>> 1)
            : value >>> 1;
      }
      crcTable[index] = value >>> 0;
    }
    const crc32 = (value) => {
      let result = 0xffffffff;
      for (const byte of toBytes(value)) {
        result =
          crcTable[(result ^ byte) & 0xff] ^ (result >>> 8);
      }
      return (result ^ 0xffffffff) >>> 0;
    };
    const zip = (entries) => {
      const input = Array.isArray(entries)
        ? entries
        : Object.entries(entries || {}).map(([path, data]) => ({
            path,
            data,
          }));
      if (!input.length) {
        throw new Error("HarnessArtifact.zip 至少需要一个文件");
      }
      const now = new Date();
      const dosTime =
        (now.getHours() << 11) |
        (now.getMinutes() << 5) |
        Math.floor(now.getSeconds() / 2);
      const dosDate =
        ((Math.max(1980, now.getFullYear()) - 1980) << 9) |
        ((now.getMonth() + 1) << 5) |
        now.getDate();
      const localChunks = [];
      const centralChunks = [];
      let localOffset = 0;
      for (const entry of input) {
        const name = encoder.encode(
          String(entry.path || "file")
            .replaceAll("\\", "/")
            .replace(/^\/+/, "")
        );
        const data = toBytes(entry.data);
        const checksum = crc32(data);
        const localHeader = new Uint8Array(30 + name.length);
        const localView = new DataView(localHeader.buffer);
        localView.setUint32(0, 0x04034b50, true);
        localView.setUint16(4, 20, true);
        localView.setUint16(6, 0x0800, true);
        localView.setUint16(8, 0, true);
        localView.setUint16(10, dosTime, true);
        localView.setUint16(12, dosDate, true);
        localView.setUint32(14, checksum, true);
        localView.setUint32(18, data.length, true);
        localView.setUint32(22, data.length, true);
        localView.setUint16(26, name.length, true);
        localView.setUint16(28, 0, true);
        localHeader.set(name, 30);
        localChunks.push(localHeader, data);

        const centralHeader = new Uint8Array(46 + name.length);
        const centralView = new DataView(centralHeader.buffer);
        centralView.setUint32(0, 0x02014b50, true);
        centralView.setUint16(4, 20, true);
        centralView.setUint16(6, 20, true);
        centralView.setUint16(8, 0x0800, true);
        centralView.setUint16(10, 0, true);
        centralView.setUint16(12, dosTime, true);
        centralView.setUint16(14, dosDate, true);
        centralView.setUint32(16, checksum, true);
        centralView.setUint32(20, data.length, true);
        centralView.setUint32(24, data.length, true);
        centralView.setUint16(28, name.length, true);
        centralView.setUint16(30, 0, true);
        centralView.setUint16(32, 0, true);
        centralView.setUint16(34, 0, true);
        centralView.setUint16(36, 0, true);
        centralView.setUint32(38, 0, true);
        centralView.setUint32(42, localOffset, true);
        centralHeader.set(name, 46);
        centralChunks.push(centralHeader);
        localOffset += localHeader.length + data.length;
      }
      const centralDirectory = concat(centralChunks);
      const end = new Uint8Array(22);
      const endView = new DataView(end.buffer);
      endView.setUint32(0, 0x06054b50, true);
      endView.setUint16(4, 0, true);
      endView.setUint16(6, 0, true);
      endView.setUint16(8, input.length, true);
      endView.setUint16(10, input.length, true);
      endView.setUint32(12, centralDirectory.length, true);
      endView.setUint32(16, localOffset, true);
      endView.setUint16(20, 0, true);
      return concat(localChunks, centralDirectory, end);
    };
    const image = async (
      width,
      height,
      draw,
      type = "image/png",
      quality = 0.92
    ) => {
      const surface = new OffscreenCanvas(
        Math.max(1, Math.round(width)),
        Math.max(1, Math.round(height))
      );
      const context = surface.getContext("2d", { alpha: false });
      if (!context || typeof draw !== "function") {
        throw new Error("HarnessArtifact.image 需要有效尺寸和 draw 函数");
      }
      await draw(context, surface);
      const blob = await surface.convertToBlob({ type, quality });
      return new Uint8Array(await blob.arrayBuffer());
    };
    const dataUrl = (mime, value) => {
      const bytes = toBytes(value);
      let binary = "";
      const step = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += step) {
        binary += String.fromCharCode(
          ...bytes.subarray(offset, offset + step)
        );
      }
      return "data:" + mime + ";base64," + btoa(binary);
    };
    return Object.freeze({
      utf8: (value) => encoder.encode(String(value ?? "")),
      json: (value, pretty = true) =>
        encoder.encode(JSON.stringify(value, null, pretty ? 2 : 0)),
      bytes: toBytes,
      concat,
      crc32,
      zip,
      image,
      dataUrl,
    });
  })();
`;

const generateBinaryInWorker = async (options = {}) => {
  const code = String(options.code || "").trim();
  if (!code) {
    throw new Error("worker-binary 需要提供生成代码 code");
  }
  const mime = String(
    options.mime || "application/octet-stream"
  );
  const timeoutMs = Math.round(
    clampNumber(options.timeout_ms, 500, 120000, 30000)
  );
  const workerSource = `
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    ${artifactRuntimeWorkerSource}
    self.onmessage = async (event) => {
      try {
        const generate = new AsyncFunction(
          "options",
          "HarnessArtifact",
          event.data.code
        );
        let value = await generate(
          event.data.options,
          HarnessArtifact
        );
        if (typeof value === "string" && /^data:/i.test(value)) {
          const response = await fetch(value);
          value = await response.arrayBuffer();
        }
        if (value instanceof Blob) {
          value = await value.arrayBuffer();
        }
        if (value == null) throw new Error("生成代码没有返回数据");
        const bytes =
          value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : value instanceof Uint8Array
              ? value
              : ArrayBuffer.isView(value)
                ? new Uint8Array(
                    value.buffer,
                    value.byteOffset,
                    value.byteLength
                  )
                : new TextEncoder().encode(String(value));
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        );
        self.postMessage({ ok: true, bytes: buffer }, [buffer]);
      } catch (error) {
        self.postMessage({
          ok: false,
          error: error?.stack || error?.message || String(error),
        });
      }
    };
  `;
  const workerUrl = URL.createObjectURL(
    new Blob([workerSource], { type: "text/javascript" })
  );
  const worker = new Worker(workerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        worker.terminate();
        reject(new Error("浏览器二进制生成超时"));
      }, timeoutMs);
      worker.onerror = (event) => {
        window.clearTimeout(timer);
        worker.terminate();
        reject(
          new Error(event.message || "生成 Worker 执行失败")
        );
      };
      worker.onmessage = (event) => {
        window.clearTimeout(timer);
        worker.terminate();
        if (!event.data?.ok) {
          reject(
            new Error(
              event.data?.error || "浏览器二进制生成失败"
            )
          );
          return;
        }
        resolve(new Blob([event.data.bytes], { type: mime }));
      };
      worker.postMessage({ code, options });
    });
  } finally {
    URL.revokeObjectURL(workerUrl);
  }
};

const generators = new Map([
  [
    "canvas-video",
    {
      description:
        "在隔离 Worker 的 OffscreenCanvas 中绘制动画，把帧传回主线程，通过 MediaRecorder 输出 MP4 或 WebM。code 可使用 ctx、canvas、time、frame、options；engine=three 时额外提供 THREE、scene、camera、renderer。options.audio.enabled=true 时自动合成程序化配乐并合并到同一视频。",
      formats: ["mp4", "webm"],
      engines: ["canvas", "three"],
      run: recordCanvasVideo,
    },
  ],
  [
    "worker-binary",
    {
      description:
        "在隔离 Worker 中执行浏览器端生成代码。code 可返回 ArrayBuffer、Uint8Array、Blob、data URL 或字符串；适合使用 WebAssembly、WebCodecs 或纯 JavaScript 生成任意扩展名的二进制格式。内建 HarnessArtifact.utf8/json/concat/zip/image/dataUrl。",
      formats: ["任意扩展名", "任意二进制"],
      engines: ["worker"],
      run: generateBinaryInWorker,
    },
  ],
]);

export const registerBrowserGenerator = (name, generator) => {
  const normalized = String(name || "").trim();
  if (!normalized) throw new Error("生成器名称不能为空");
  if (typeof generator?.run !== "function") {
    throw new Error("浏览器生成器必须提供 run 函数");
  }
  generators.set(normalized, {
    description: String(generator.description || ""),
    formats: Array.isArray(generator.formats)
      ? generator.formats.map(String)
      : [],
    engines: Array.isArray(generator.engines)
      ? generator.engines.map(String)
      : [],
    run: generator.run,
  });
};

export const getBrowserGeneratorCapabilities = () => ({
  runtime: {
    execution: ["browser-main", "isolated-worker"],
    origin:
      typeof location !== "undefined" ? location.origin : "",
    hostShell: false,
    hostPython: false,
    hostNode: false,
    hostFfmpeg: false,
    webWorkers: typeof Worker === "function",
    offscreenCanvas: typeof OffscreenCanvas === "function",
    webAssembly: typeof WebAssembly === "object",
    compressionStream: typeof CompressionStream === "function",
    indexedDB: typeof indexedDB === "object",
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    crossOriginIsolated:
      typeof crossOriginIsolated === "boolean"
        ? crossOriginIsolated
        : false,
    hardwareConcurrency:
      typeof navigator !== "undefined"
        ? Number(navigator.hardwareConcurrency) || 0
        : 0,
    deviceMemory:
      typeof navigator !== "undefined"
        ? Number(navigator.deviceMemory) || 0
        : 0,
  },
  generators: [...generators.entries()].map(([name, generator]) => ({
    name,
    description: generator.description,
    formats: generator.formats,
    engines: generator.engines,
  })),
  mediaRecorder: {
    mp4: supportedVideoMime("mp4"),
    webm: supportedVideoMime("webm"),
    mp4WithAudio: supportedVideoMime("mp4", true),
    webmWithAudio: supportedVideoMime("webm", true),
  },
  proceduralMusic: {
    webAudio:
      typeof window.AudioContext === "function" ||
      typeof window.webkitAudioContext === "function",
    option: "audio.enabled=true",
  },
  webCodecs: {
    videoEncoder: typeof VideoEncoder === "function",
    audioEncoder: typeof AudioEncoder === "function",
    videoFrame: typeof VideoFrame === "function",
  },
});

export const runBrowserGenerator = async (name, options) => {
  const generator = generators.get(String(name || ""));
  if (!generator) throw new Error(`未知浏览器生成器：${name}`);
  return generator.run(options || {});
};
