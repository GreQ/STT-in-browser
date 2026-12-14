# Steps done: LLM turn detection + punctuation

Goal: no more manual "Send". The browser buffers speech, a small LLM decides when a sentence/thought is finished and punctuates it, and only finished sentences go to the chat model.

```
mic ─► Web Speech API ─► final chunks ─► buffer ──(700 ms pause)──► POST /api/turn ─► Gemini flash-lite (JSON)
                          interim ──► grey live text          (3 s silence = force)        │
                                                                                            ▼
                     chat bubble ◄─ TTS (mic paused) ◄─ POST /api/transcriptions ◄─ complete sentence(s)
                                                                       remainder stays in buffer
```

## 1. Backend: new `POST /api/turn` endpoint (`app.py`)
- **What:** `detect_turn(buffer, history, force)` sends the raw STT buffer, the last 3 chat turns and a `force` flag to `gemini-3.5-flash-lite` and returns `{complete, type, text, remainder}`.
- **Why:** Web Speech gives unpunctuated text and decides "final" on short pauses, not on meaning. An LLM can tell "what is the weather in" (pause) from "what is the weather in Berlin". The chat history helps with short answers like "yes, the second one".
- **How:**
  - Structured output via `GenerateContentConfig(response_mime_type="application/json", response_schema=TurnResult)`, where `TurnResult` is a Pydantic model, and `temperature=0`. `response.parsed` gives the typed object directly (with a `json.loads` fallback).
  - The prompt is in `TURN_PROMPT`. `TURN_MODEL` is a separate constant, so you can swap in a different/faster model later.
  - With `force=true` the server also merges `text + remainder` itself, so a forced send never leaves text behind even if the model ignores the instruction.
  - If the LLM call fails on a forced send, the raw buffer is passed through unpunctuated (`fallback: true`). Otherwise the endpoint returns 502 and the client simply tries again on the next pause.

## 2. Backend: `ask()` now uses the system prompt and the chat history (`app.py`)
- **What:** `ask(text, history)` switched from `client.interactions.create(input=text)` to `client.models.generate_content(contents=[...], config=GenerateContentConfig(system_instruction=SYSTEM_PROMPT))`.
- **Why:** Before, `SYSTEM_PROMPT` was built but never sent, and every question was answered without context. A conversation needs both.
- **How:** The client sends `history` (`[{role: "user"|"assistant", text}]`). `clean_history()` validates it and caps it at `MAX_HISTORY = 10`. It is then mapped to Gemini roles (`assistant` → `model`).
- `/api/transcriptions` accepts the optional `history` field. The request/response shape is otherwise unchanged.

## 3. Backend: small fixes (`app.py`)
- Removed `from pydantic import json` (wrong import, unused). The stdlib `json` is used now.
- Removed the unused `CORS` comments and the dead code after `return` in `text_to_speech`.
- `/api/text-to-speech` takes an optional `lang` form field, so gTTS speaks German when `de-DE` is selected (before, German text was read with an English voice).

## 4. Frontend: turn buffer with two timers (`static/app.js`)
- **What:** STT finals are collected in `buffer`, and interim text is shown grey in `#live`. Every `onresult` restarts two timers:
  - `PAUSE_MS = 700` → `checkTurn(false)`: ask the detector.
  - `SILENCE_MS = 3000` → `checkTurn(true)`: force-send everything, including pending interim text.
- **Why:** Pause length alone isn't enough to detect the end of a turn (too short cuts people off, too long feels laggy). The 700 ms check lets the LLM decide early, and the 3 s forced send guarantees that nothing gets stuck.
- **How:**
  - `onresult` now reads only from `event.resultIndex`, so already-buffered finals aren't added twice. Before, all results were concatenated on every event.
  - Race handling: the user may keep talking while `/api/turn` runs. The buffer only ever grows by appending, so the client stores the `sent` string and afterwards keeps `remainder + everything after sent`. If the buffer no longer starts with `sent`, the response is stale and gets dropped.
  - Only one detector call runs at a time (`detectorBusy`). A timer that fires during a call is queued (`detectorAgain`), and a queued force wins over a normal check.
  - Turns are answered strictly in order through a promise queue (`chatQueue`).

## 5. Frontend: mic paused during TTS, auto-restart (`static/app.js`)
- **What:** `speak()` stops recognition while the answer plays and restarts it afterwards. `onend` restarts recognition while the user hasn't pressed Stop.
- **Why:** Without this, the mic transcribes the assistant's voice and the detector sends it back as a new user turn (feedback loop). Chrome also ends "continuous" recognition by itself after a while of silence.
- **How:** flags `wantListening` (the user's intent) and `pausedForTts`. The old `speak_ss` also referenced an undefined `bubbleAnimation`, which threw a ReferenceError after every playback. That is removed, and object URLs are now revoked.

## 6. UI: chat view instead of textarea (`templates/index.html`, `static/style.css`)
- **What:** `#chat` holds the user/assistant bubbles (the clean, punctuated transcript), `#live` holds the grey not-yet-sent text, there is an "Auto-send finished sentences" checkbox, and a text input + Send as a manual fallback.
- **Why:** The live/grey vs. sent/punctuated split makes it visible what the detector is doing.
- **How:**
  - Send with typed text submits that text directly.
  - Send with an empty input force-sends the speech buffer.
  - Stop also force-sends the buffer.
  - With Auto-send unchecked, nothing goes out until you press Send.

## 7. README
- Replaced the outdated "echoes the transcript, HTTP 201" API docs with the current endpoints and a short "How it works" section.

## 8. Verification
- `python -m py_compile app.py` and `node --check static/app.js` pass.
- Backend tested with Flask's test client and a mocked Gemini client: `/api/turn` returns the split, force mode merges the remainder, and `/api/transcriptions` sends `user/model/user` contents with the system instruction.
- **Not tested yet:** real Gemini calls and the browser/mic flow. Run `python app.py` and try it in Chrome or Edge.

## Tuning knobs
- `PAUSE_MS`, `SILENCE_MS`, `TURN_CONTEXT` at the top of `static/app.js`
- `TURN_MODEL`, `MAX_HISTORY`, `TURN_PROMPT` in `app.py`
