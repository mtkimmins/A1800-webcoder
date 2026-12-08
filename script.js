// A1800 Webcoder — wires the wireframe (issue #1) up to John-K's
// a1800_codec via WASM (a1800-wasm/pkg/a1800.js, built with wasm-pack).
// Everything runs in the browser; no file is ever uploaded.
//
// State rule: each direction (encode / decode) has its own state badge,
// and changing an upstream file wipes everything downstream of it —
// outputs, downloads, players and comparison data — so stale audio can
// never pass as a fresh conversion.

import init, { encode_pcm, decode_a18 } from "./a1800-wasm/pkg/a1800.js";

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
const FRAME_BYTES = 40; // 40-byte frames at 16 kbps
const HEADER_BYTES = 6;

const $ = (id) => document.getElementById(id);
const statusEl = $("status");

let wasmReady = false;

// State carried between the panels.
let wavFile = null;
let wavPcm = null; // Int16Array, 16 kHz mono
let encodedA18 = null; // Uint8Array, full .a18 including header
let a18FileBytes = null; // Uint8Array, full .a18 including header
let a18Source = null; // "upload" | "roundtrip" | null
let decodedWavUrl = null;
let originalWavUrl = null;

function setStatus(text) {
  statusEl.textContent = text;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const minutes = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatTime(date) {
  return date.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function baseName(name) {
  return name.replace(/\.[^.]+$/, "");
}

function downloadUrl(blob, filename) {
  return URL.createObjectURL(blob);
}

// --- Per-direction state badges ---

const STATE_CLASSES = {
  empty: "state state-empty",
  pending: "state state-pending",
  done: "state state-done",
  error: "state state-error",
};

function setPanelState(el, text, kind) {
  el.textContent = text;
  el.className = STATE_CLASSES[kind] || STATE_CLASSES.empty;
}

// --- Failsafe resets: wipe everything downstream of a changed upstream ---

function resetComparisonDecoded() {
  const comparisonDecoded = $("comparison-decoded-audio");
  comparisonDecoded.removeAttribute("src");
  comparisonDecoded.load();
  $("comparison-decoded-name").textContent = "—";
  $("comparison-decoded-size").textContent = "—";
  setPanelState($("roundtrip-state"), "Roundtrip not run yet.", "empty");
}

function resetComparisonOriginal() {
  if (originalWavUrl) {
    URL.revokeObjectURL(originalWavUrl);
    originalWavUrl = null;
  }
  const comparisonOriginal = $("comparison-original-audio");
  comparisonOriginal.removeAttribute("src");
  comparisonOriginal.load();
  $("comparison-original-name").textContent = "—";
  $("comparison-original-size").textContent = "—";
}

// Wipe the encoded output: the old .a18, its download, and the roundtrip.
function resetEncodeOutput() {
  encodedA18 = null;
  $("a18-output-name").textContent = "—";
  $("a18-output-size").textContent = "—";
  $("a18-output-frames").textContent = "—";
  const a18Download = $("a18-download");
  a18Download.removeAttribute("href");
  a18Download.setAttribute("aria-disabled", "true");
  $("roundtrip-button").disabled = true;
  setPanelState($("encode-state"), "Audio file uploaded — not encoded yet.", "pending");
  resetComparisonDecoded();
}

// Wipe the decoded output: the decoded .wav, its download and its players.
function resetDecodeOutput() {
  if (decodedWavUrl) {
    URL.revokeObjectURL(decodedWavUrl);
    decodedWavUrl = null;
  }
  $("wav-output-name").textContent = "—";
  $("wav-output-size").textContent = "—";
  $("wav-output-duration").textContent = "—";
  const decodedAudio = $("decoded-audio");
  decodedAudio.removeAttribute("src");
  decodedAudio.load();
  const wavDownload = $("wav-download");
  wavDownload.removeAttribute("href");
  wavDownload.setAttribute("aria-disabled", "true");
  setPanelState($("decode-state"), ".a18 uploaded — not decoded yet.", "pending");
  resetComparisonDecoded();
}

// Wipe the decode panel's input itself. Used only when that input came
// from a roundtrip: the .a18 it held was built from an encoded output
// that no longer exists, so the decode panel must not keep it.
function resetDecodeInput() {
  a18FileBytes = null;
  a18Source = null;
  $("a18-input").value = "";
  $("a18-name").textContent = "—";
  $("a18-size").textContent = "—";
  $("a18-uploaded").textContent = "—";
  $("a18-header-bytes").textContent = "—";
  $("a18-bitrate").textContent = "—";
  $("a18-frames").textContent = "—";
  $("a18-duration").textContent = "—";
  $("decode-button").disabled = true;
  resetDecodeOutput();
  setPanelState($("decode-state"), "No .a18 uploaded yet.", "empty");
}

// Build a 16 kHz mono 16-bit WAV file from Int16Array PCM samples.
function pcmToWav(pcm) {
  const dataSize = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  function writeString(offset, string) {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  }

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(44 + i * 2, pcm[i], true);
  }

  return new Blob([buffer], { type: "audio/wav" });
}

// Parse a .a18 header. Returns null on invalid input.
function parseA18Header(bytes) {
  if (bytes.length < HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frameDataBytes = view.getUint32(0, true);
  const bitrate = view.getUint16(4, true);
  if (bitrate === 0) return null;
  const frameBytes = (bitrate / 800) * 2;
  if (!Number.isInteger(frameBytes) || frameBytes <= 0) return null;
  return {
    frameDataBytes,
    bitrate,
    frameBytes,
    frameCount: Math.floor(frameDataBytes / frameBytes),
  };
}

function fillA18Details(header, fileName, fileSize) {
  $("a18-name").textContent = fileName;
  $("a18-size").textContent = formatBytes(fileSize);
  $("a18-header-bytes").textContent = String(header.frameDataBytes);
  $("a18-bitrate").textContent = `${(header.bitrate / 1000).toFixed(0)} kbps`;
  $("a18-frames").textContent = String(header.frameCount);
  $("a18-duration").textContent = formatDuration(header.frameCount * 0.02);
}

// Decode one .a18 byte stream to WAV and fill the decode panel.
// Returns true on success. On failure the decoded outputs are wiped,
// so no stale audio survives a bad file.
function decodeA18Bytes(bytes, fileName) {
  const header = parseA18Header(bytes);
  if (!header) {
    resetDecodeOutput();
    setPanelState($("decode-state"), "Decode failed — invalid .a18 header.", "error");
    setStatus("That .a18 file does not have a valid 6-byte header.");
    return false;
  }
  if (header.bitrate !== 16000) {
    setStatus(
      `Warning: this .a18 uses ${header.bitrate} bps, not 16 kbps. Trying to decode it anyway.`,
    );
  }
  if (bytes.length - HEADER_BYTES < header.frameDataBytes) {
    setStatus(
      `Warning: header says ${header.frameDataBytes} frame bytes, but the file only has ${bytes.length - HEADER_BYTES}. Decoding what is there.`,
    );
  }

  fillA18Details(header, fileName, bytes.length);

  const pcmBytes = decode_a18(bytes);
  if (pcmBytes.length === 0) {
    resetDecodeOutput();
    setPanelState($("decode-state"), "Decode failed — data could not be decoded.", "error");
    setStatus("Decoding failed — the .a18 data could not be decoded.");
    return false;
  }

  const pcm = new Int16Array(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    pcmBytes.length / 2,
  );
  const wavBlob = pcmToWav(pcm);

  if (decodedWavUrl) URL.revokeObjectURL(decodedWavUrl);
  decodedWavUrl = downloadUrl(wavBlob, `${baseName(fileName)}.wav`);

  $("wav-output-name").textContent = `${baseName(fileName)}.wav`;
  $("wav-output-size").textContent = formatBytes(wavBlob.size);
  $("wav-output-duration").textContent = formatDuration(pcm.length / SAMPLE_RATE);
  $("decoded-audio").src = decodedWavUrl;
  const wavDownload = $("wav-download");
  wavDownload.href = decodedWavUrl;
  wavDownload.download = `${baseName(fileName)}.wav`;
  wavDownload.removeAttribute("aria-disabled");
  setPanelState($("decode-state"), "Decoded — .wav ready.", "done");

  // Keep the roundtrip comparison's decoded player in step with the
  // decode panel: any successful decode updates it, not just roundtrips.
  $("comparison-decoded-audio").src = decodedWavUrl;
  $("comparison-decoded-name").textContent = `${baseName(fileName)}.wav`;
  $("comparison-decoded-size").textContent = formatBytes(wavBlob.size);
  setPanelState(
    $("roundtrip-state"),
    a18Source === "roundtrip"
      ? "Roundtrip complete — compare the original and decoded audio below."
      : "Decoded audio is in the comparison below.",
    "done",
  );

  return true;
}

// --- Encode panel ---

$("wav-input").addEventListener("change", async () => {
  const file = $("wav-input").files[0];
  if (!file) return;

  wavFile = file;
  // New upstream file: wipe the old encoded output, and if the decode
  // panel was holding a roundtrip .a18 built from it, wipe that too.
  resetEncodeOutput();
  if (a18Source === "roundtrip") resetDecodeInput();

  $("wav-name").textContent = file.name;
  $("wav-size").textContent = formatBytes(file.size);
  $("wav-uploaded").textContent = formatTime(new Date());
  setStatus(`Reading ${file.name}…`);

  try {
    // decodeAudioData detaches the ArrayBuffer passed to it, so decode
    // from a copy and keep the original file for playback.
    const arrayBuffer = await file.arrayBuffer();
    const audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    const audioBuffer = await audioContext.decodeAudioData(arrayBuffer.slice(0));
    await audioContext.close();

    // Mix all channels down to mono by averaging.
    const channelData = [];
    for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
      channelData.push(audioBuffer.getChannelData(c));
    }
    const length = audioBuffer.length;
    const mono = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      let sum = 0;
      for (const channel of channelData) sum += channel[i];
      mono[i] = sum / channelData.length;
    }

    wavPcm = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      wavPcm[i] = Math.round(s * 32767);
    }

    $("wav-sample-rate").textContent = `${SAMPLE_RATE} Hz`;
    $("wav-channels").textContent = "1 (mono)";
    $("wav-bit-depth").textContent = "16-bit";
    $("wav-duration").textContent = formatDuration(length / SAMPLE_RATE);
    $("wav-validation").textContent = "";
    $("encode-button").disabled = !wasmReady;
    setPanelState($("encode-state"), "Audio file uploaded — ready to encode.", "pending");

    if (originalWavUrl) URL.revokeObjectURL(originalWavUrl);
    originalWavUrl = URL.createObjectURL(file);
    $("comparison-original-audio").src = originalWavUrl;
    $("comparison-original-name").textContent = file.name;
    $("comparison-original-size").textContent = formatBytes(file.size);

    setStatus(
      wasmReady
        ? "Audio ready. Press Encode to make a .a18."
        : "Audio ready, but the WASM encoder is still loading.",
    );
  } catch (error) {
    wavPcm = null;
    resetEncodeOutput();
    resetComparisonOriginal();
    $("wav-sample-rate").textContent = "—";
    $("wav-channels").textContent = "—";
    $("wav-bit-depth").textContent = "—";
    $("wav-duration").textContent = "—";
    $("wav-validation").textContent = "Could not decode that file as audio.";
    $("encode-button").disabled = true;
    setPanelState($("encode-state"), "Upload failed — not a readable audio file.", "error");
    setStatus(`Could not decode ${file.name} as audio: ${error.message}`);
  }
});

$("encode-button").addEventListener("click", () => {
  if (!wasmReady) {
    setStatus("The WASM encoder is not ready yet.");
    return;
  }
  if (!wavPcm || wavPcm.length < FRAME_SAMPLES) {
    setStatus("Choose an audio file first — it needs at least one 20 ms frame.");
    return;
  }

  try {
    const a18 = encode_pcm(wavPcm);
    encodedA18 = a18;

    const header = parseA18Header(a18);
    const frameCount = header ? header.frameCount : 0;

    $("a18-output-name").textContent = `${baseName(wavFile.name)}.a18`;
    $("a18-output-size").textContent = formatBytes(a18.length);
    $("a18-output-frames").textContent = String(frameCount);
    const a18Blob = new Blob([a18], { type: "application/octet-stream" });
    const a18Url = downloadUrl(a18Blob, `${baseName(wavFile.name)}.a18`);
    const a18Download = $("a18-download");
    a18Download.href = a18Url;
    a18Download.download = `${baseName(wavFile.name)}.a18`;
    a18Download.removeAttribute("aria-disabled");

    $("roundtrip-button").disabled = false;
    setPanelState($("encode-state"), "Encoded — .a18 ready.", "done");
    setStatus(
      `Encoded ${frameCount} frames (${formatBytes(a18.length)}). Download the .a18, or send it to decode for a roundtrip.`,
    );
  } catch (error) {
    resetEncodeOutput();
    setPanelState($("encode-state"), "Encoding failed.", "error");
    setStatus(`Encoding failed: ${error.message}`);
  }
});

// --- Decode panel ---

$("a18-input").addEventListener("change", async () => {
  const file = $("a18-input").files[0];
  if (!file) return;

  const bytes = new Uint8Array(await file.arrayBuffer());
  // New upstream file: wipe the old decoded output first, so a failed
  // or pending decode never leaves stale audio in place.
  resetDecodeOutput();
  a18FileBytes = bytes;
  a18Source = "upload";
  $("a18-uploaded").textContent = formatTime(new Date());

  const header = parseA18Header(bytes);
  if (!header) {
    setPanelState($("decode-state"), "Upload failed — invalid .a18 header.", "error");
    setStatus("That file does not look like a .a18 — its header is missing or invalid.");
    $("decode-button").disabled = true;
    return;
  }
  fillA18Details(header, file.name, file.size);
  $("decode-button").disabled = !wasmReady;
  if (wasmReady) {
    // Re-uploading an .a18 updates the comparison's decoded player
    // straight away — no need to press Decode first.
    if (decodeA18Bytes(bytes, file.name)) {
      setStatus("Decoded. Listen above, or download the .wav.");
    }
    return;
  }
  setPanelState($("decode-state"), ".a18 uploaded — waiting for the decoder.", "pending");
  setStatus("A18 ready, but the WASM decoder is still loading.");
});

$("decode-button").addEventListener("click", () => {
  if (!wasmReady) {
    setStatus("The WASM decoder is not ready yet.");
    return;
  }
  if (!a18FileBytes) {
    setStatus("Choose an .a18 file first.");
    return;
  }
  const file = $("a18-input").files[0];
  if (decodeA18Bytes(a18FileBytes, file ? file.name : "decoded.a18")) {
    setStatus("Decoded. Listen above, or download the .wav.");
  }
});

// --- Roundtrip ---

$("roundtrip-button").addEventListener("click", () => {
  if (!wasmReady) {
    setStatus("The WASM decoder is not ready yet.");
    return;
  }
  if (!encodedA18) {
    setStatus("Encode an audio file first — there is no .a18 to send to decode yet.");
    return;
  }

  a18FileBytes = encodedA18;
  a18Source = "roundtrip";
  const fileName = `${baseName(wavFile.name)}.a18`;
  if (decodeA18Bytes(encodedA18, fileName)) {
    setStatus("Roundtrip done — compare the original and decoded audio below.");
  }
});

// --- WASM startup ---

setStatus("Loading WASM encoder…");
try {
  await init();
  wasmReady = true;
  setStatus("Ready. Choose an audio file to encode, or an .a18 to decode.");
  if (wavPcm) $("encode-button").disabled = false;
  if (a18FileBytes) {
    $("decode-button").disabled = false;
    // An .a18 was uploaded while the decoder was still loading — decode
    // it now so the players and badges catch up.
    const pendingName = $("a18-name").textContent;
    if (pendingName && pendingName !== "—") {
      decodeA18Bytes(a18FileBytes, pendingName);
    }
  }
} catch (error) {
  setPanelState($("encode-state"), "WASM failed to load.", "error");
  setPanelState($("decode-state"), "WASM failed to load.", "error");
  setStatus(`Could not load the WASM encoder: ${error.message}`);
}
