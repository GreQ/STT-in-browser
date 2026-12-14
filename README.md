# Speech to Text API

A small Flask app with a browser microphone interface. Speech recognition runs in the browser; the resulting text is sent to the Flask backend as JSON.

## Run locally

```powershell
cd C:\GreQ\projects\MSIT\greq\STTapi
py -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python app.py
```

Open <http://127.0.0.1:5000>. Allow microphone access when prompted.

## How it works

Speech is recognized in the browser (Web Speech API). Final chunks are buffered; after a 700 ms pause the buffer is sent to `/api/turn`, where a small Gemini model punctuates it and decides whether the sentence is finished. Finished sentences go to the chat model (`/api/transcriptions`, with chat history), the answer is spoken via gTTS. After 3 s of silence the buffer is sent anyway. See `steps_done.md` for details.

## API

`POST /api/turn` – `{"buffer": "what is the weather in", "history": [...], "force": false}` → `{"complete": false, "type": "fragment", "text": "What is the weather in", "remainder": "what is the weather in"}`

`POST /api/transcriptions` – `{"text": "What is the weather in Berlin?", "history": [{"role": "user"|"assistant", "text": "..."}]}` → `{"status": "received", "response": "..."}`

`POST /api/text-to-speech` – form fields `text`, optional `lang` → `audio/mpeg`

`GET /api/health` returns `{"status":"ok"}`.
