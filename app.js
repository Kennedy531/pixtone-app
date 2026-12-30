import { SAMPLE_RATE, SPEEDS, encode, makeHeader } from "./codec.js";

const $ = (id) => document.getElementById(id);

function say(id, text, problem = false) {
  $(id).textContent = text;
  $(id).classList.toggle("problem", problem);
}

// ------------------------------------------------------------------ tabs

function showTab(name) {
  for (const tab of ["send", "receive"]) {
    $(tab).hidden = tab !== name;
    $(`tab-${tab}`).setAttribute("aria-selected", String(tab === name));
  }
  if (name === "send") stopListening();
  else stopPlaying();
}
$("tab-send").onclick = () => showTab("send");
$("tab-receive").onclick = () => showTab("receive");

// ------------------------------------------------- keeping the screen on

let wakeLock = null;
let wantScreenOn = false;

async function keepScreenOn(on) {
  wantScreenOn = on;
  try {
    if (on) wakeLock = await navigator.wakeLock?.request("screen");
    else await wakeLock?.release();
  } catch {
    // Not supported, or refused to save battery. Everything else still works.
  }
}
document.addEventListener("visibilitychange", () => {
  if (wantScreenOn && document.visibilityState === "visible") keepScreenOn(true);
});

// iPhones choose the speaker and microphone set-up from this.
function setAudioUse(type) {
  if (navigator.audioSession) navigator.audioSession.type = type;
}

// --------------------------------------------------------------- sending

let photo = null; // the chosen picture, as a canvas
let outgoing = null; // the small version that gets sent, as described in color.js
let player = null;

$("file").onchange = async () => {
  const file = $("file").files[0];
  $("file").value = ""; // so choosing the same picture again still counts
  if (!file) return;
  stopPlaying();
  try {
    photo = await openPicture(file);
  } catch {
    say("send-status", "This phone can't open that picture. Try a JPEG or PNG.", true);
    return;
  }
  prepare();
};
$("size").onchange = $("speed").onchange = $("color").onchange = () => {
  stopPlaying();
  prepare();
};
$("play").onclick = () => (player ? stopPlaying() : play());

async function openPicture(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    // Shrink once here so that a huge photo isn't kept in memory.
    return shrink(image, image.naturalWidth, image.naturalHeight, 1024);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Draw a picture on white, with its longest side at most `side`. */
function shrink(source, width, height, side) {
  const scale = Math.min(1, side / Math.max(width, height));
  const target = [width, height].map((n) => Math.max(1, Math.round(n * scale)));
  // Halving in steps keeps fine detail from turning into speckles.
  while (width / 2 >= target[0] && height / 2 >= target[1]) {
    const halves = [Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2))];
    if (halves[0] === width && halves[1] === height) break;
    source = draw(source, ...halves);
    [width, height] = halves;
  }
  return draw(source, ...target);
}

function draw(source, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, width, height);
  return canvas;
}

function prepare() {
  if (!photo) return;
  const small = shrink(photo, photo.width, photo.height, Number($("size").value));
  const { width, height } = small;
  const { data } = small.getContext("2d").getImageData(0, 0, width, height);
  const color = $("color").checked && hasColor(data);
  const pixels = new Uint8Array(width * height * (color ? 3 : 1));
  for (let i = 0; i < width * height; i++) {
    const [red, green, blue] = data.subarray(4 * i, 4 * i + 3);
    if (color) pixels.set([red, green, blue], 3 * i);
    else pixels[i] = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
  }
  outgoing = { width, height, color, pixels };

  $("send-empty").hidden = true;
  const view = startCanvas($("send-canvas"), width, height);
  paint(view, outgoing, 0, height);
  $("play").disabled = false;
  const { totalSamples } = makeHeader(width, height, color, SPEEDS[$("speed").value]);
  say("send-status", `${Math.round(totalSamples / SAMPLE_RATE)} seconds of sound. `
    + "Start the other phone listening first.");
}

/** False for black-and-white photos, which are then sent the quicker way. */
function hasColor(data) {
  for (let i = 0; i < data.length; i += 4) {
    const [red, green, blue] = data.subarray(i, i + 3);
    if (Math.max(red, green, blue) - Math.min(red, green, blue) > 4) return true;
  }
  return false;
}

function play() {
  setAudioUse("playback");
  // A sound file in an <audio> element plays even with the silent switch on.
  const url = URL.createObjectURL(wavFile(encode(outgoing, $("speed").value)));
  const audio = new Audio(url);
  player = { audio, url };
  $("play").textContent = "Stop";
  $("play").classList.add("active");
  $("send-progress").hidden = false;
  say("send-status", "Playing. Keep the volume up and the phones close.");
  keepScreenOn(true);

  audio.onended = () => {
    stopPlaying();
    say("send-status", "Finished.");
  };
  audio.play().catch(() => {
    if (player?.audio !== audio) return; // stopped before it began
    stopPlaying();
    say("send-status", "This phone couldn't play the sound. Try again.", true);
  });
  const tick = () => {
    if (player?.audio !== audio) return;
    $("send-progress").value = audio.currentTime / audio.duration || 0;
    requestAnimationFrame(tick);
  };
  tick();
}

function stopPlaying() {
  if (!player) return;
  const { audio, url } = player;
  player = null;
  audio.pause();
  URL.revokeObjectURL(url);
  $("play").textContent = "Play";
  $("play").classList.remove("active");
  $("send-progress").hidden = true;
  say("send-status", "Stopped.");
  keepScreenOn(false);
}

function wavFile(samples) {
  const lead = SAMPLE_RATE / 4; // some speakers cut off the first moments
  const size = 2 * (lead + samples.length);
  const view = new DataView(new ArrayBuffer(44 + size));
  const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + size, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // plain samples
  view.setUint16(22, 1, true); // one channel
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, size, true);
  samples.forEach((s, i) => view.setInt16(44 + 2 * (lead + i), Math.round(s * 0.8 * 32767), true));
  return new Blob([view], { type: "audio/wav" });
}

// ------------------------------------------------------------- receiving

let session = null;
let incoming = null; // the canvas context being drawn on

$("listen").onclick = () => (session ? stopListening() : startListening());

async function startListening() {
  const current = { stream: null, context: null, worker: null, receiving: false };
  session = current;
  $("listen").textContent = "Stop";
  $("listen").classList.add("active");
  say("receive-status", "Starting the microphone...");
  try {
    if (!navigator.mediaDevices) throw new Error("no microphone access");
    setAudioUse("auto");
    // Created before the first wait, while this still counts as a tap.
    current.context = new AudioContext({ sampleRate: SAMPLE_RATE });
    current.context.resume();
    // Voice clean-up would treat the picture's tones as noise and remove them.
    current.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    await current.context.audioWorklet.addModule("microphone.js");
    if (session !== current) return release(current); // stopped while starting

    current.worker = new Worker("worker.js", { type: "module" });
    current.worker.onmessage = ({ data }) => heard(current, data);
    current.worker.onerror = () => fail(current, "Something went wrong while listening. Try again.");
    const node = new AudioWorkletNode(current.context, "microphone", { outputChannelCount: [1] });
    node.port.onmessage = ({ data }) => {
      if (session !== current) return;
      showLevel(data);
      current.worker.postMessage({ samples: data }, [data.buffer]);
    };
    current.context.createMediaStreamSource(current.stream).connect(node);
    node.connect(current.context.destination); // silent, but keeps it running
    $("meter").hidden = false;
    say("receive-status", "Listening. Press Play on the other phone.");
    keepScreenOn(true);
  } catch (error) {
    fail(current, error.name === "NotAllowedError"
      ? "Microphone access is off. Allow it for this app in your phone's settings."
      : "This browser can't use the microphone here. Try Safari on iPhone or Chrome on Android.");
  }
}

function fail(current, message) {
  if (session !== current) return release(current);
  closeSession();
  say("receive-status", message, true);
}

function stopListening() {
  if (!session) return;
  const current = session;
  if (current.receiving) {
    // Keep the part that was heard. The worker answers with a last picture.
    stopMicrophone(current);
    current.worker.postMessage({ finish: true });
    return;
  }
  closeSession();
  say("receive-status", "Stopped.");
}

function closeSession() {
  release(session);
  session = null;
  $("listen").textContent = "Start listening";
  $("listen").classList.remove("active");
  $("meter").hidden = true;
  $("receive-progress").hidden = true;
  keepScreenOn(false);
}

function stopMicrophone({ stream, context }) {
  stream?.getTracks().forEach((track) => track.stop());
  if (context && context.state !== "closed") context.close();
}

function release(current) {
  stopMicrophone(current);
  current.worker?.terminate();
}

function heard(current, message) {
  if (session !== current) return;
  if (message.type === "start") {
    current.receiving = true;
    current.size = message;
    $("receive-empty").hidden = true;
    $("save").hidden = true;
    incoming = startCanvas($("receive-canvas"), message.width, message.height);
    $("receive-progress").hidden = false;
    $("receive-progress").value = 0;
    say("receive-status", `Receiving a ${message.width} x ${message.height} picture. Hold still.`);
  } else if (message.type === "row") {
    paint(incoming, { ...current.size, pixels: message.pixels }, message.row, 1);
    $("receive-progress").value = message.progress;
  } else if (message.type === "picture") {
    const { width, height, rows } = message;
    incoming = startCanvas($("receive-canvas"), width, height);
    paint(incoming, message, 0, rows);
    $("save").hidden = rows === 0;
    closeSession();
    say("receive-status", rows === height ? "Picture received."
      : `Stopped early, with ${rows} of ${height} rows.`);
  }
}

function showLevel(samples) {
  let sum = 0;
  for (const s of samples) sum += s * s;
  const decibels = 10 * Math.log10(sum / samples.length + 1e-9);
  const level = Math.min(1, Math.max(0, (decibels + 70) / 60));
  $("level").style.transform = `scaleX(${level})`;
}

$("save").onclick = async () => {
  const blob = await new Promise((done) => $("receive-canvas").toBlob(done, "image/png"));
  const file = new File([blob], "pixtone.png", { type: "image/png" });
  if (navigator.canShare?.({ files: [file] })) {
    // The phone's share sheet has "Save Image". Closing it is not an error.
    await navigator.share({ files: [file] }).catch(() => {});
    return;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
};

// --------------------------------------------------------------- drawing

function startCanvas(canvas, width, height) {
  canvas.hidden = false;
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d");
}

/** Draw the first `rows` rows of a picture's pixels, starting at row `top`. */
function paint(context, { width, color, pixels }, top, rows) {
  if (rows === 0) return;
  const image = context.createImageData(width, rows);
  for (let i = 0; i < width * rows; i++) {
    for (let c = 0; c < 3; c++) image.data[4 * i + c] = color ? pixels[3 * i + c] : pixels[i];
    image.data[4 * i + 3] = 255;
  }
  context.putImageData(image, 0, top);
}

// --------------------------------------------------------------- offline

async function prepareOffline() {
  if (!("serviceWorker" in navigator)) {
    $("offline").textContent = "Needs a connection";
    return;
  }
  try {
    await navigator.serviceWorker.register("offline.js");
    await navigator.serviceWorker.ready;
    $("offline").textContent = "Ready to use offline";
  } catch {
    $("offline").textContent = navigator.serviceWorker.controller
      ? "Ready to use offline" : "Not saved for offline use";
  }
}
prepareOffline();
