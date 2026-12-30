"use client";

import { FormEvent, useEffect, useRef, useState } from "react";

type AgentStatus = "ready" | "connecting" | "listening" | "processing" | "speaking";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const WS_URL = API_URL.replace(/^http/, "ws");

const questions = [
  "How did you get into AI and ML?",
  "Walk me through your experience at Encegen.",
  "What projects have you shipped?",
];

export default function VoiceAgent() {
  const [status, setStatus] = useState<AgentStatus>("ready");
  const [conversationId, setConversationId] = useState("");
  const [transcript, setTranscript] = useState("");
  const [answer, setAnswer] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const socketRef = useRef<WebSocket | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    fetch(`${API_URL}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "voice" }),
    })
      .then((response) => response.json())
      .then((data) => setConversationId(data.conversation_id))
      .catch(() => setError("The voice backend is not reachable."));
  }, []);

  useEffect(() => {
    if (!conversationId) return;
    const socket = new WebSocket(`${WS_URL}/api/voice/ws/${conversationId}`);
    socketRef.current = socket;

    socket.onopen = () => setStatus("ready");
    socket.onclose = () => setStatus("ready");
    socket.onmessage = async (event) => {
      const payload = JSON.parse(event.data);
      if (payload.type === "listening") setStatus("listening");
      if (payload.type === "processing") setStatus("processing");
      if (payload.type === "transcript_final") setTranscript(payload.text);
      if (payload.type === "assistant_final") setAnswer(payload.text);
      if (payload.type === "audio_chunk") {
        const binary = atob(payload.data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const blob = new Blob([bytes], { type: payload.content_type || "audio/mpeg" });
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audioRef.current = audio;
        setStatus("speaking");
        audio.onended = () => {
          URL.revokeObjectURL(url);
          setStatus("ready");
        };
        await audio.play();
      }
      if (payload.type === "tts_unavailable") {
        setStatus("ready");
      }
      if (payload.type === "error") {
        setError(payload.message);
        setStatus("ready");
      }
    };

    return () => socket.close();
  }, [conversationId]);

  async function startListening() {
    setError("");
    setAnswer("");
    setTranscript("");
    if (!socketRef.current || socketRef.current.readyState !== WebSocket.OPEN) {
      setError("Voice connection is not ready.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
      streamRef.current = stream;
      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ];
      const mimeType = preferredTypes.find((type) => MediaRecorder.isTypeSupported(type))
        || "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (!event.data.size) return;
        event.data.arrayBuffer().then((buffer) => {
          const bytes = new Uint8Array(buffer);
          let binary = "";
          const chunkSize = 0x8000;
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
          }
          socketRef.current?.send(JSON.stringify({
            type: "audio_chunk",
            data: btoa(binary),
          }));
        });
      };
      socketRef.current.send(JSON.stringify({ type: "start", mimeType }));
      recorder.start(250);
      setStatus("listening");
    } catch {
      setError("Microphone access was denied or is unavailable.");
      setStatus("ready");
    }
  }

  function stopListening() {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    setStatus("processing");
    socketRef.current?.send(JSON.stringify({ type: "stop" }));
  }

  async function sendText(message: string) {
    if (!conversationId || !message.trim()) return;
    setError("");
    setStatus("processing");
    setTranscript(message);
    setAnswer("");
    try {
      const response = await fetch(`${API_URL}/api/conversations/${conversationId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
      if (!response.ok) throw new Error(await response.text());
      const data = await response.json();
      setAnswer(data.reply);
      setStatus("ready");
    } catch {
      setError("I could not reach the conversation service.");
      setStatus("ready");
    }
  }

  function submitTextForm(event: FormEvent) {
    event.preventDefault();
    void sendText(input);
    setInput("");
  }

  function interrupt() {
    audioRef.current?.pause();
    socketRef.current?.send(JSON.stringify({ type: "cancel" }));
    setStatus("ready");
  }

  return (
    <section className="relative min-h-[760px] overflow-hidden border-b border-cyan-400/10 bg-[#050b19] px-6 pb-16 pt-8">
      <header className="mx-auto flex max-w-6xl items-center justify-between text-[10px] font-medium uppercase tracking-[0.16em] text-slate-400">
        <span className="font-bold text-white">Priya Gawhane</span>
        <nav className="hidden gap-5 md:flex">
          <a href="#experience">Experience</a>
          <a href="#projects">Projects</a>
          <a href="#skills">Skills</a>
        </nav>
        <a className="rounded-full border border-cyan-400/20 px-3 py-1.5 text-cyan-300" href="/resume.pdf">
          Download CV
        </a>
      </header>

      <div className="mx-auto mt-10 max-w-3xl text-center">
        <h1 className="text-4xl font-semibold tracking-tight md:text-5xl">
          Ask Priya&apos;s <span className="text-cyan-400">Agent</span>
        </h1>

        <button
          type="button"
          onClick={status === "listening" ? stopListening : status === "speaking" ? interrupt : startListening}
          className="mx-auto mt-12 flex h-24 w-24 items-center justify-center rounded-full border border-cyan-300/20 bg-[#2f73ef] shadow-[0_0_50px_rgba(47,115,239,0.38)] transition hover:scale-105"
          aria-label={status === "listening" ? "Stop listening" : "Start voice conversation"}
        >
          <span className={`block h-12 w-12 rounded-full bg-cyan-100/25 ${status === "speaking" ? "animate-pulse" : ""}`} />
        </button>

        <div className="mt-5 flex justify-center items-center gap-3 text-[10px] uppercase tracking-[0.28em] text-slate-500">
          <span>{status === "ready" ? "Ready" : status}</span>
          <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
          <span>Live signal</span>
        </div>

        <div className="mx-auto mt-8 max-w-xl">
          <p className="text-[10px] uppercase tracking-[0.22em] text-slate-500">Suggested questions</p>
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            {questions.map((question) => (
              <button
                key={question}
                type="button"
                onClick={() => void sendText(question)}
                className="rounded-md border border-slate-700/60 bg-slate-900/40 px-3 py-2 text-xs text-slate-300 hover:border-cyan-400/40"
              >
                {question}
              </button>
            ))}
          </div>
        </div>

        {(transcript || answer || error) && (
          <div className="mx-auto mt-7 max-w-xl space-y-3 text-left">
            {transcript && (
              <div className="ml-auto max-w-[78%] rounded-2xl bg-[#26386a] px-4 py-3 text-sm text-slate-100">
                {transcript}
              </div>
            )}
            {answer && (
              <div className="mr-auto max-w-[86%] rounded-2xl border border-cyan-400/10 bg-[#0d1728] px-4 py-3 text-sm leading-6 text-slate-200">
                {answer}
              </div>
            )}
            {error && <p className="text-center text-xs text-amber-300">{error}</p>}
          </div>
        )}

        <form
          onSubmit={submitTextForm}
          className="mx-auto mt-6 flex max-w-xl items-center rounded-full border border-slate-700/70 bg-[#0a1222] px-4"
        >
          <input
            value={input}
            onChange={(event) => setInput(event.target.value)}
            className="h-12 flex-1 bg-transparent text-sm outline-none placeholder:text-slate-600"
            placeholder="Ask a question..."
          />
          <button type="submit" className="ml-3 text-cyan-400" aria-label="Send message">
            ↑
          </button>
        </form>
      </div>
    </section>
  );
}
