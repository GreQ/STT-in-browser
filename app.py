from flask import Flask, jsonify, render_template, request, send_file
import json
import os
from io import BytesIO
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from google import genai
from google.genai import types
from gtts import gTTS
from pydantic import BaseModel

load_dotenv(Path(__file__).with_name(".env"))
API_KEY = os.environ.get("GEMINI_API_KEY")
if not API_KEY:
    raise ValueError("API_KEY is not set in the environment variables.")

CHAT_MODEL = "gemini-3.5-flash-lite"
TURN_MODEL = "gemini-3.5-flash-lite"  # small + fast model for turn detection
MAX_HISTORY = 10  # chat turns sent to the main model
TURN_CONTEXT = 3  # chat turns sent to the turn detector

PROMPTS_DIR = Path(__file__).with_name("prompts")


def load_prompt(name: str) -> str:
    return (PROMPTS_DIR / name).read_text(encoding="utf-8").strip()


SYSTEM_PROMPT = load_prompt("system_prompt.txt")
TURN_PROMPT = load_prompt("turn_prompt.txt")


class TurnResult(BaseModel):
    complete: bool
    type: Literal["question", "statement", "command", "fragment"]
    text: str
    remainder: str


client = genai.Client(api_key=API_KEY)


def clean_history(history, limit):
    """Validate history from the client: [{role: user|assistant, text: str}, ...]."""
    if not isinstance(history, list):
        return []
    out = []
    for item in history[-limit:]:
        if isinstance(item, dict) and item.get("role") in ("user", "assistant") and isinstance(item.get("text"), str):
            out.append({"role": item["role"], "text": item["text"].strip()})
    return out


def ask(text: str, history=None) -> str:
    print(f"asking question: {text}")
    contents = [
        types.Content(role="model" if h["role"] == "assistant" else "user", parts=[types.Part(text=h["text"])])
        for h in (history or [])
    ]
    contents.append(types.Content(role="user", parts=[types.Part(text=text.strip())]))
    response = client.models.generate_content(
        model=CHAT_MODEL,
        contents=contents,
        config=types.GenerateContentConfig(system_instruction=SYSTEM_PROMPT),
    )
    return response.text or ""


def detect_turn(buffer: str, history, force: bool) -> TurnResult:
    context = "\n".join(f"{h['role']}: {h['text']}" for h in history) or "(none)"
    user_msg = f"Recent conversation:\n{context}\n\nforce: {str(force).lower()}\nBuffer: {buffer}"
    response = client.models.generate_content(
        model=TURN_MODEL,
        contents=user_msg,
        config=types.GenerateContentConfig(
            system_instruction=TURN_PROMPT,
            response_mime_type="application/json",
            response_schema=TurnResult,
            temperature=0,
        ),
    )
    if response.parsed is not None:
        result = response.parsed
    else:
        result = TurnResult(**json.loads(response.text))
    if force:  # forced send: everything goes out, nothing stays in the buffer
        text = f"{result.text} {result.remainder}".strip() if result.complete else result.text
        result = TurnResult(complete=True, type="statement" if result.type == "fragment" else result.type,
                            text=text or buffer, remainder="")
    return result


def text_to_audio_file(text, lang="en"):
    tts = gTTS(text, lang=lang)
    audio_file = BytesIO()
    tts.write_to_fp(audio_file)
    audio_file.seek(0)
    return audio_file


app = Flask(__name__)


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/health")
def health():
    return jsonify(status="ok")


@app.post("/api/turn")
def turn():
    """Punctuate the buffered STT text and decide if the speaker finished a turn."""
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify(error="Expected a JSON object."), 400
    buffer = payload.get("buffer")
    if not isinstance(buffer, str) or not buffer.strip():
        return jsonify(error="The 'buffer' field must be a non-empty string."), 400
    history = clean_history(payload.get("history"), TURN_CONTEXT)
    force = bool(payload.get("force"))
    try:
        result = detect_turn(buffer.strip(), history, force)
    except Exception as exc:  # fall back: forced send passes raw text through
        print(f"turn detection failed: {exc}")
        if force:
            return jsonify(complete=True, type="statement", text=buffer.strip(), remainder="", fallback=True)
        return jsonify(error="turn detection failed"), 502
    return jsonify(result.model_dump())


@app.post("/api/transcriptions")
def create_transcription():
    """Send a complete user turn (plus chat history) to the chat model."""
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify(error="Expected a JSON object."), 400

    text = payload.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify(error="The 'text' field must be a non-empty string."), 400

    history = clean_history(payload.get("history"), MAX_HISTORY)
    resp = ask(text.strip(), history)
    return jsonify(response=resp, status="received"), 200


@app.route("/api/text-to-speech", methods=["POST"])
def text_to_speech():
    text = request.form.get("text")
    if not text:
        return jsonify({"error": "Missing 'text' field in request body"}), 400
    lang = (request.form.get("lang") or "en").split("-")[0]
    audio_file = text_to_audio_file(text, lang)
    return send_file(audio_file, mimetype="audio/mpeg")


if __name__ == "__main__":
    app.run(debug=True)
