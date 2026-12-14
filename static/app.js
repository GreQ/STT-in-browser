const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const $ = (sel) => document.querySelector(sel);
const startButton = $("#start");
const stopButton = $("#stop");
const sendButton = $("#send");
const manualInput = $("#manual");
const autoSendBox = $("#autosend");
const chatBox = $("#chat");
const liveBox = $("#live");
const statusBox = $("#status");
const audio = $("#audio");

// --- Tuning -----------------------------------------------------------------
const PAUSE_MS = 700;     // short pause -> ask the turn detector
const SILENCE_MS = 3000;  // long silence -> force-send whatever is buffered
const TURN_CONTEXT = 3;   // chat turns sent to the turn detector

// --- State ------------------------------------------------------------------
const history = [];       // [{role: "user"|"assistant", text}]
let recognition;
let wantListening = false; // user pressed Start (and not Stop)
let pausedForTts = false;  // mic paused while the answer is playing
let buffer = "";           // final STT chunks not yet sent as a turn
let interim = "";          // current interim (not final) STT text
let pauseTimer = null;
let silenceTimer = null;
let detectorBusy = false;
let detectorAgain = null;  // null | false | true (force) -> re-run after current call
let chatQueue = Promise.resolve(); // user turns are answered strictly in order

const lang = () => $("#language").value;

// --- UI helpers ---------------------------------------------------------------
function addMessage(role, text) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;
  chatBox.appendChild(div);
  chatBox.scrollTop = chatBox.scrollHeight;
  return div;
}

function renderLive() {
  liveBox.textContent = `${buffer} ${interim}`.trim();
}

// --- Turn detection ---------------------------------------------------------------
function clearTimers() {
  clearTimeout(pauseTimer);
  clearTimeout(silenceTimer);
}

function armTimers() {
  clearTimers();
  if (!autoSendBox.checked) return;
  pauseTimer = setTimeout(() => checkTurn(false), PAUSE_MS);
  silenceTimer = setTimeout(() => checkTurn(true), SILENCE_MS);
}

async function checkTurn(force) {
  // Text still in interim state is included on a forced send, otherwise only finals.
  if (force && interim) { buffer = `${buffer} ${interim}`.trim(); interim = ""; }
  const sent = buffer.trim();
  if (!sent) return;
  if (detectorBusy) { detectorAgain = force || detectorAgain === true; return; }

  detectorBusy = true;
  try {
    const response = await fetch("/api/turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buffer: sent, history: history.slice(-TURN_CONTEXT), force }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);

    // The user may have kept talking while we waited: buffer only grows by appending,
    // so everything after `sent` is new speech that must be kept.
    if (!buffer.trim().startsWith(sent)) return; // buffer was reset meanwhile -> stale
    const newSpeech = buffer.trim().slice(sent.length).trim();

    if (data.complete && data.text.trim()) {
      buffer = `${data.remainder || ""} ${newSpeech}`.trim();
      renderLive();
      submitTurn(data.text.trim());
    } else {
      statusBox.textContent = "Listening… (sentence not finished yet)";
    }
  } catch (error) {
    statusBox.textContent = `Turn detection error: ${error.message}`;
  } finally {
    detectorBusy = false;
    if (detectorAgain !== null) {
      const again = detectorAgain;
      detectorAgain = null;
      checkTurn(again);
    }
  }
}

// --- Chat + TTS ---------------------------------------------------------------
function submitTurn(text) {
  addMessage("user", text);
  const prior = history.slice(); // history *before* this turn
  history.push({ role: "user", text });
  chatQueue = chatQueue.then(() => askBackend(text, prior)).catch(() => {});
}

async function askBackend(text, prior) {
  const pending = addMessage("assistant pending", "…");
  statusBox.textContent = "Thinking…";
  try {
    const response = await fetch("/api/transcriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, history: prior }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    pending.className = "msg assistant";
    pending.textContent = data.response;
    history.push({ role: "assistant", text: data.response });
    await speak(data.response);
    statusBox.textContent = wantListening ? "Listening…" : "Ready.";
  } catch (error) {
    pending.className = "msg error";
    pending.textContent = `Error: ${error.message}`;
    statusBox.textContent = "Could not get an answer.";
  }
}

async function speak(text) {
  const formData = new FormData();
  formData.append("text", text);
  formData.append("lang", lang());
  const response = await fetch("/api/text-to-speech", { method: "POST", body: formData });
  if (!response.ok) throw new Error("Text-to-speech failed");
  const url = URL.createObjectURL(await response.blob());

  // Pause the mic so the assistant's voice isn't transcribed as a new user turn.
  if (wantListening && recognition) { pausedForTts = true; clearTimers(); recognition.stop(); }
  await new Promise((resolve) => {
    audio.src = url;
    audio.onended = audio.onerror = resolve;
    audio.play().catch(resolve);
  });
  URL.revokeObjectURL(url);
  if (pausedForTts) {
    pausedForTts = false;
    if (wantListening) startRecognition();
  }
}

// --- Speech recognition -------------------------------------------------------------
function startRecognition() {
  recognition.lang = lang();
  try { recognition.start(); } catch (error) { /* already running */ }
}

if (!SpeechRecognition) {
  startButton.disabled = true;
  statusBox.textContent = "Speech recognition is not supported in this browser. Try a browser with Web Speech API support.";
} else {
  recognition = new SpeechRecognition();
  recognition.continuous = true;
  recognition.interimResults = true;

  recognition.onstart = () => {
    startButton.disabled = true;
    stopButton.disabled = false;
    statusBox.textContent = "Listening…";
  };

  recognition.onresult = (event) => {
    // Only look at results that changed in this event; earlier finals are already in `buffer`.
    interim = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (result.isFinal) buffer = `${buffer} ${result[0].transcript.trim()}`.trim();
      else interim += result[0].transcript;
    }
    interim = interim.trim();
    renderLive();
    armTimers(); // every new result means the speaker is still talking
  };

  recognition.onerror = (event) => {
    if (event.error === "no-speech" || event.error === "aborted") return;
    statusBox.textContent = `Recognition error: ${event.error}`;
    if (event.error === "not-allowed") wantListening = false;
  };

  recognition.onend = () => {
    // Chrome ends continuous recognition on its own after a while; restart unless the user stopped.
    if (wantListening && !pausedForTts) { startRecognition(); return; }
    if (!wantListening) {
      startButton.disabled = false;
      stopButton.disabled = true;
      statusBox.textContent = "Stopped listening.";
    }
  };
}

startButton.addEventListener("click", () => {
  wantListening = true;
  startRecognition();
});

stopButton.addEventListener("click", () => {
  wantListening = false;
  recognition.stop();
  // Send what was said so far right away instead of waiting for the silence timer.
  setTimeout(() => checkTurn(true), 300);
});

// Manual fallback: send typed text, or the current buffer if the input is empty.
sendButton.addEventListener("click", () => {
  const typed = manualInput.value.trim();
  if (typed) {
    manualInput.value = "";
    submitTurn(typed);
  } else if (`${buffer} ${interim}`.trim()) {
    clearTimers();
    checkTurn(true);
  } else {
    statusBox.textContent = "Say or type something first.";
  }
});
manualInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendButton.click(); });
autoSendBox.addEventListener("change", () => { if (!autoSendBox.checked) clearTimers(); });
