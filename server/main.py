from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import sqlite3
import uuid
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Header, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

load_dotenv(Path(__file__).with_name(".env"))

SERVER_DIR = Path(__file__).resolve().parent
PROJECT_DIR = SERVER_DIR.parent
DATABASE_PATH = SERVER_DIR / "portfolio.db"
RESUME_PATH = PROJECT_DIR / "client" / "public" / "resume.pdf"

GROQ_API_KEY = os.getenv("GROQ_API_KEY") or os.getenv("GROK_API_KEY")
GROQ_MODEL = os.getenv("GROQ_MODEL", "openai/gpt-oss-20b")
DEEPGRAM_API_KEY = os.getenv("DEEPGRAM_API_KEY")
CARTESIA_API_KEY = os.getenv("CARTESIA_API_KEY")
CARTESIA_VOICE_ID = os.getenv("CARTESIA_VOICE_ID")
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN")

origins = [
    origin.strip()
    for origin in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:3000,http://127.0.0.1:3000",
    ).split(",")
    if origin.strip()
]

app = FastAPI(title="Priya Gawhane Portfolio Agent", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3})(:\d+)?",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatRequest(BaseModel):
    message: str
    conversation_id: str | None = None


class Database:
    def __init__(self, path: Path) -> None:
        self.path = path

    def connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, check_same_thread=False)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def initialize(self) -> None:
        with self.connect() as db:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS profile (
                    id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    title TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    cv_text TEXT NOT NULL,
                    system_prompt TEXT NOT NULL,
                    source_hash TEXT,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS conversation (
                    id TEXT PRIMARY KEY,
                    session_key TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'text',
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS message (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    conversation_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    provider TEXT,
                    latency_ms INTEGER,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (conversation_id) REFERENCES conversation(id) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS voice_turn (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    conversation_id TEXT NOT NULL,
                    stt_text TEXT,
                    stt_latency_ms INTEGER,
                    llm_latency_ms INTEGER,
                    tts_latency_ms INTEGER,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (conversation_id) REFERENCES conversation(id) ON DELETE CASCADE
                );
                """
            )


db = Database(DATABASE_PATH)
db.initialize()


def extract_pdf_text(path: Path) -> str:
    if not path.exists():
        return ""
    try:
        from pypdf import PdfReader

        reader = PdfReader(str(path))
        return "\n".join((page.extract_text() or "").strip() for page in reader.pages)
    except Exception:
        return ""


def get_active_profile() -> sqlite3.Row | None:
    with db.connect() as connection:
        return connection.execute("SELECT * FROM profile WHERE id = 1").fetchone()


def seed_profile() -> None:
    cv_text = extract_pdf_text(RESUME_PATH)
    if not cv_text:
        cv_text = """
Priya Gawhane
AI/ML Developer at Encegen AI Labs, August 2025 to present.
Python backend developer specializing in FastAPI, Django, LangChain, RAG, agentic AI,
ChromaDB, vector databases, REST APIs, MongoDB, and full-stack development.
Machine Learning Intern at Codsoft, January 2024 to February 2024.
Projects include an AI resume analyzer and a breast cancer prediction web app.
Education: B.E. Computer Engineering from Sinhgad College of Engineering.
"""
    source_hash = hashlib.sha256(cv_text.encode("utf-8")).hexdigest()
    system_prompt = f"""You are Priya Gawhane's professional portfolio voice agent.

Answer as Priya's knowledgeable representative. Use only the verified profile below.
Do not invent employers, dates, degrees, projects, or metrics.
If the answer is not in the supplied profile, say so clearly and offer the closest verified topic.
Keep answers conversational, concise, accurate, and suitable for voice.
Use first-person language only for experience that is clearly Priya's.
Do not claim personal access to private or unpublished details.

VERIFIED PROFILE
{cv_text[:16000]}
"""
    with db.connect() as connection:
        existing = connection.execute(
            "SELECT source_hash FROM profile WHERE id = 1"
        ).fetchone()
        if existing and existing["source_hash"] == source_hash:
            return
        connection.execute(
            """
            INSERT INTO profile (id, name, title, summary, cv_text, system_prompt, source_hash)
            VALUES (1, 'Priya Gawhane', 'AI/ML Developer', ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                title = excluded.title,
                summary = excluded.summary,
                cv_text = excluded.cv_text,
                system_prompt = excluded.system_prompt,
                source_hash = excluded.source_hash,
                updated_at = CURRENT_TIMESTAMP
            """,
            (
                "Python backend developer and AI/ML engineer focused on production LLM applications.",
                cv_text,
                system_prompt,
                source_hash,
            ),
        )


seed_profile()


def require_admin(x_admin_token: str | None) -> None:
    if not ADMIN_TOKEN:
        raise HTTPException(status_code=503, detail="Admin token is not configured")
    if not x_admin_token or not hmac.compare_digest(x_admin_token, ADMIN_TOKEN):
        raise HTTPException(status_code=401, detail="Unauthorized")


def create_conversation(mode: str = "text") -> str:
    conversation_id = str(uuid.uuid4())
    with db.connect() as connection:
        connection.execute(
            "INSERT INTO conversation (id, session_key, mode) VALUES (?, ?, ?)",
            (conversation_id, uuid.uuid4().hex, mode),
        )
    return conversation_id


def get_conversation(conversation_id: str) -> sqlite3.Row:
    with db.connect() as connection:
        row = connection.execute(
            "SELECT * FROM conversation WHERE id = ?", (conversation_id,)
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return row


def get_history(conversation_id: str, limit: int = 12) -> list[dict[str, str]]:
    with db.connect() as connection:
        rows = connection.execute(
            """
            SELECT role, content FROM message
            WHERE conversation_id = ?
            ORDER BY id DESC LIMIT ?
            """,
            (conversation_id, limit),
        ).fetchall()
    return [
        {"role": row["role"], "content": row["content"]}
        for row in reversed(rows)
    ]


def save_message(
    conversation_id: str,
    role: str,
    content: str,
    provider: str | None = None,
    latency_ms: int | None = None,
) -> None:
    with db.connect() as connection:
        connection.execute(
            """
            INSERT INTO message (conversation_id, role, content, provider, latency_ms)
            VALUES (?, ?, ?, ?, ?)
            """,
            (conversation_id, role, content, provider, latency_ms),
        )
        connection.execute(
            "UPDATE conversation SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (conversation_id,),
        )


async def generate_reply(conversation_id: str, message: str) -> tuple[str, int]:
    if not GROQ_API_KEY:
        raise HTTPException(status_code=503, detail="GROQ_API_KEY is not configured")

    profile = get_active_profile()
    system_prompt = (
        profile["system_prompt"]
        if profile
        else "Answer as Priya Gawhane's portfolio representative using only verified portfolio facts."
    )
    messages = [{"role": "system", "content": system_prompt}, *get_history(conversation_id)]
    messages.append({"role": "user", "content": message})

    started = asyncio.get_running_loop().time()
    async with httpx.AsyncClient(timeout=45.0) as client:
        response = await client.post(
            "https://api.groq.com/openai/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {GROQ_API_KEY}",
                "Content-Type": "application/json",
            },
            json={
                "model": GROQ_MODEL,
                "messages": messages,
                "temperature": 0.2,
                "max_tokens": 400,
            },
        )
    if response.status_code >= 400:
        raise HTTPException(status_code=502, detail=f"LLM provider error: {response.text[:300]}")
    reply = response.json()["choices"][0]["message"]["content"].strip()
    latency_ms = int((asyncio.get_running_loop().time() - started) * 1000)
    save_message(conversation_id, "user", message, provider="groq")
    save_message(conversation_id, "assistant", reply, provider="groq", latency_ms=latency_ms)
    return reply, latency_ms


async def transcribe_audio(audio: bytes, mime_type: str) -> tuple[str, int]:
    if not DEEPGRAM_API_KEY:
        raise HTTPException(status_code=503, detail="DEEPGRAM_API_KEY is not configured")
    started = asyncio.get_running_loop().time()
    async with httpx.AsyncClient(timeout=45.0) as client:
        response = await client.post(
            "https://api.deepgram.com/v1/listen",
            params={"model": "nova-3", "smart_format": "true", "language": "en"},
            headers={
                "Authorization": f"Token {DEEPGRAM_API_KEY}",
                "Content-Type": mime_type or "audio/webm",
            },
            content=audio,
        )
    if response.status_code >= 400:
        raise HTTPException(status_code=502, detail=f"STT provider error: {response.text[:300]}")
    payload = response.json()
    alternatives = payload.get("results", {}).get("channels", [{}])[0].get("alternatives", [{}])
    transcript = alternatives[0].get("transcript", "").strip() if alternatives else ""
    latency_ms = int((asyncio.get_running_loop().time() - started) * 1000)
    return transcript, latency_ms


async def synthesize_audio(text: str) -> tuple[bytes, int]:
    if not CARTESIA_API_KEY or not CARTESIA_VOICE_ID:
        raise HTTPException(
            status_code=503,
            detail="CARTESIA_API_KEY or CARTESIA_VOICE_ID is not configured",
        )
    started = asyncio.get_running_loop().time()
    async with httpx.AsyncClient(timeout=45.0) as client:
        response = await client.post(
            "https://api.cartesia.ai/tts/bytes",
            headers={
                "X-API-Key": CARTESIA_API_KEY,
                "Cartesia-Version": "2025-04-16",
                "Content-Type": "application/json",
            },
            json={
                "model_id": "sonic-3",
                "transcript": text,
                "voice": {"mode": "id", "id": CARTESIA_VOICE_ID},
                "output_format": {
                    "container": "mp3",
                    "encoding": "mp3",
                    "sample_rate": 44100,
                },
            },
        )
    if response.status_code >= 400:
        raise HTTPException(status_code=502, detail=f"TTS provider error: {response.text[:300]}")
    latency_ms = int((asyncio.get_running_loop().time() - started) * 1000)
    return response.content, latency_ms


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "database": "sqlite",
        "groq_configured": bool(GROQ_API_KEY),
        "deepgram_configured": bool(DEEPGRAM_API_KEY),
        "cartesia_configured": bool(CARTESIA_API_KEY and CARTESIA_VOICE_ID),
    }


@app.get("/api/profile")
async def public_profile() -> dict[str, Any]:
    profile = get_active_profile()
    if not profile:
        raise HTTPException(status_code=404, detail="Profile not found")
    return {
        "name": profile["name"],
        "title": profile["title"],
        "summary": profile["summary"],
        "cv_source_available": bool(profile["cv_text"]),
    }


@app.post("/api/conversations")
async def new_conversation(payload: dict[str, str] | None = None) -> dict[str, str]:
    mode = payload.get("mode", "text") if payload else "text"
    return {"conversation_id": create_conversation(mode)}


@app.get("/api/conversations/{conversation_id}")
async def conversation_detail(conversation_id: str) -> dict[str, Any]:
    get_conversation(conversation_id)
    return {
        "conversation_id": conversation_id,
        "messages": get_history(conversation_id, 100),
    }


@app.delete("/api/conversations/{conversation_id}")
async def delete_conversation(conversation_id: str) -> dict[str, bool]:
    get_conversation(conversation_id)
    with db.connect() as connection:
        connection.execute("DELETE FROM conversation WHERE id = ?", (conversation_id,))
    return {"deleted": True}


@app.post("/api/conversations/{conversation_id}/messages")
async def chat(conversation_id: str, payload: ChatRequest) -> dict[str, Any]:
    get_conversation(conversation_id)
    message = payload.message.strip()
    if not message:
        raise HTTPException(status_code=400, detail="Message cannot be empty")
    if len(message) > 4000:
        raise HTTPException(status_code=400, detail="Message is too long")
    reply, latency_ms = await generate_reply(conversation_id, message)
    return {
        "conversation_id": conversation_id,
        "reply": reply,
        "latency_ms": latency_ms,
    }


@app.post("/api/voice/transcribe")
async def voice_transcribe(file: UploadFile = File(...)) -> dict[str, Any]:
    content = await file.read()
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Audio file is too large")
    transcript, latency_ms = await transcribe_audio(
        content,
        file.content_type or "audio/webm",
    )
    return {"transcript": transcript, "latency_ms": latency_ms}


@app.post("/api/voice/synthesize")
async def voice_synthesize(payload: dict[str, str]) -> Any:
    text = payload.get("text", "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text cannot be empty")
    audio, latency_ms = await synthesize_audio(text)
    return JSONResponse(
        content={
            "audio": base64.b64encode(audio).decode("ascii"),
            "content_type": "audio/mpeg",
            "latency_ms": latency_ms,
        }
    )


@app.post("/api/admin/profile/import")
async def import_profile(
    file: UploadFile = File(...),
    x_admin_token: str | None = Header(default=None),
) -> dict[str, Any]:
    require_admin(x_admin_token)
    content = await file.read()
    if len(content) > 5 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="CV file is too large")
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Upload a PDF CV")

    temp_path = SERVER_DIR / "uploaded_cv.pdf"
    temp_path.write_bytes(content)
    cv_text = extract_pdf_text(temp_path)
    if len(cv_text.strip()) < 100:
        raise HTTPException(status_code=400, detail="Could not extract readable text from PDF")

    source_hash = hashlib.sha256(content).hexdigest()
    system_prompt = f"""You are Priya Gawhane's professional portfolio voice agent.

Answer as Priya's knowledgeable representative. Use only the verified profile below.
Do not invent employers, dates, degrees, projects, or metrics.
If the answer is not in the supplied profile, say so clearly.
Keep answers conversational, concise, accurate, and suitable for voice.

VERIFIED PROFILE
{cv_text[:16000]}
"""
    with db.connect() as connection:
        connection.execute(
            """
            INSERT INTO profile (id, name, title, summary, cv_text, system_prompt, source_hash)
            VALUES (1, 'Priya Gawhane', 'AI/ML Developer', ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                summary = excluded.summary,
                cv_text = excluded.cv_text,
                system_prompt = excluded.system_prompt,
                source_hash = excluded.source_hash,
                updated_at = CURRENT_TIMESTAMP
            """,
            (
                "Python backend developer and AI/ML engineer focused on production LLM applications.",
                cv_text,
                system_prompt,
                source_hash,
            ),
        )
    temp_path.unlink(missing_ok=True)
    return {"imported": True, "source_hash": source_hash}


@app.websocket("/api/voice/ws/{conversation_id}")
async def voice_websocket(websocket: WebSocket, conversation_id: str) -> None:
    await websocket.accept()
    get_conversation(conversation_id)
    audio_chunks = bytearray()
    mime_type = "audio/webm"

    try:
        while True:
            message = await websocket.receive()
            if "text" in message:
                payload = json.loads(message["text"])
                message_type = payload.get("type")
                if message_type == "start":
                    audio_chunks.clear()
                    mime_type = payload.get("mimeType", "audio/webm")
                    await websocket.send_json({"type": "listening"})
                elif message_type == "audio_chunk":
                    encoded = payload.get("data", "")
                    if encoded:
                        audio_chunks.extend(base64.b64decode(encoded))
                elif message_type == "stop":
                    if not audio_chunks:
                        await websocket.send_json({"type": "error", "message": "No audio was received"})
                        continue
                    await websocket.send_json({"type": "processing"})
                    transcript, stt_latency = await transcribe_audio(bytes(audio_chunks), mime_type)
                    await websocket.send_json({
                        "type": "transcript_final",
                        "text": transcript,
                        "latency_ms": stt_latency,
                    })
                    if not transcript:
                        await websocket.send_json({"type": "error", "message": "No speech was detected"})
                        audio_chunks.clear()
                        continue
                    reply, llm_latency = await generate_reply(conversation_id, transcript)
                    await websocket.send_json({
                        "type": "assistant_final",
                        "text": reply,
                        "latency_ms": llm_latency,
                    })
                    try:
                        audio, tts_latency = await synthesize_audio(reply)
                        await websocket.send_json({
                            "type": "audio_chunk",
                            "data": base64.b64encode(audio).decode("ascii"),
                            "content_type": "audio/mpeg",
                            "latency_ms": tts_latency,
                        })
                    except HTTPException as exc:
                        await websocket.send_json({"type": "tts_unavailable", "message": exc.detail})
                    audio_chunks.clear()
                elif message_type == "cancel":
                    audio_chunks.clear()
            elif "bytes" in message:
                audio_chunks.extend(message["bytes"])
    except WebSocketDisconnect:
        return
    except HTTPException as exc:
        await websocket.send_json({"type": "error", "message": exc.detail})