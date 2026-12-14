import os
from dotenv import load_dotenv
from google import genai
from google.genai import types

load_dotenv()

api_key = os.getenv("GEMINI_API_KEY")

client = genai.Client(api_key=api_key)

response = client.models.generate_content(
    contents="Hallo wie geht es dir",
    model="gemini-3.5-flash-lite",
    config=types.GenerateContentConfig(
        system_instruction="Du Bist ein Baby"
    )
)