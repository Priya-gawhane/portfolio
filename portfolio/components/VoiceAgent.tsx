"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";

type AgentStatus =
  | "ready"
  | "connecting"
  | "disconnected"
  | "paused"
  | "listening"
  | "processing"
  | "speaking";

const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000").replace(/\/$/, "");
const WS_URL = API_URL.startsWith("https://")
  ? `wss://${API_URL.slice("https://".length)}`
  : API_URL.startsWith("http://")
    ? `ws://${API_URL.slice("http://".length)}`
    : `ws://${API_URL}`;

const questions = [
  "How did you get into AI and ML?",
  "Walk me through your experience at Encegen.",
  "What projects have you shipped?",
];

export default function VoiceAgent() {
  const [status, setStatus] = useState<AgentStatus>("connecting");
  const [conversationId, setConversationId] = useState("");
  const [transcript, setTranscript] = useState("");
  const [answer, setAnswer] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const socketRef = useRef<WebSocket | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const vadFrameRef = useRef<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const statusRef = useRef<AgentStatus>("connecting");
  const micPausedRef = useRef(false);
  const speechActiveRef = useRef(false);
  const speechStartedAtRef = useRef(0);
  const silenceStartedAtRef = useRef(0);

  const updateStatus = useCallback((nextStatus: AgentStatus) => {
    statusRef.current = nextStatus;
    setStatus(nextStatus);
  }, []);

  const playAudioBlob = useCallback((payload: { data: string; content_type?: string }) => {
    const binary = atob(payload.data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const blob = new Blob([bytes], { type: payload.content_type || "audio/mpeg" });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audioRef.current = audio;
    updateStatus("speaking");
    audio.onended = () => {
      URL.revokeObjectURL(url);
      updateStatus(micPausedRef.current ? "paused" : "listening");
    };
    void audio.play().catch(() => {
      URL.revokeObjectURL(url);
      updateStatus("ready");
      setError("The browser blocked audio playback. Click the microphone and try again.");
    });
  }, [updateStatus]);

  async function synthesizeAndPlay(text: string) {
    try {
      const response = await fetch(`${API_URL}/api/voice/synthesize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) throw new Error(await response.text());
      const data = await response.json();
      playAudioBlob({ data: data.audio, content_type: data.content_type });
    } catch {
      updateStatus(micPausedRef.current ? "paused" : "listening");
      setError("The response was generated, but the Cartesia voice is unavailable.");
    }
  }

  useEffect(() => {
    fetch(`${API_URL}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "voice" }),
    })
      .then((response) => {
        if (!response.ok) throw new Error(`Backend returned ${response.status}`);
        return response.json();
      })
      .then((data) => setConversationId(data.conversation_id))
      .catch(() => {
        updateStatus("disconnected");
        setError(`Voice backend is not reachable at ${API_URL}.`);
      });
  }, [updateStatus]);

  useEffect(() => {
    if (!conversationId) return;
    updateStatus("connecting");
    setError("");
    const socket = new WebSocket(`${WS_URL}/api/voice/ws/${conversationId}`);
    socketRef.current = socket;

    socket.onopen = () => updateStatus(micPausedRef.current ? "paused" : "ready");
    socket.onerror = () => {
      updateStatus("disconnected");
      setError("The voice WebSocket could not connect.");
    };
    socket.onclose = () => {
      if (!micPausedRef.current) updateStatus("disconnected");
    };
    socket.onmessage = async (event) => {
      const payload = JSON.parse(event.data);
      if (payload.type === "listening") updateStatus("listening");
      if (payload.type === "processing") updateStatus("processing");
      if (payload.type === "transcript_final") setTranscript(payload.text);
      if (payload.type === "assistant_final") setAnswer(payload.text);
      if (payload.type === "audio_chunk") playAudioBlob(payload);
      if (payload.type === "tts_unavailable") {
        setError(payload.message);
        updateStatus(micPausedRef.current ? "paused" : "listening");
      }
      if (payload.type === "error") {
        setError(payload.message);
        updateStatus(micPausedRef.current ? "paused" : "listening");
      }
    };

    return () => socket.close();
  }, [conversationId, playAudioBlob, updateStatus]);

  function sendRecorderChunk(event: BlobEvent) {
    if (!event.data.size) return;
    void event.data.arrayBuffer().then((buffer) => {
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
  }

  function finishUtterance() {
    if (!speechActiveRef.current) return;
    speechActiveRef.current = false;
    silenceStartedAtRef.current = 0;
    updateStatus("processing");
    socketRef.current?.send(JSON.stringify({ type: "stop" }));
  }

  function runVoiceActivityDetection() {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const samples = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) {
      const normalized = (sample - 128) / 128;
      sum += normalized * normalized;
    }
    const rms = Math.sqrt(sum / samples.length);
    const now = performance.now();

    if (micPausedRef.current) {
      vadFrameRef.current = requestAnimationFrame(runVoiceActivityDetection);
      return;
    }

    if (statusRef.current === "speaking" && rms > 0.045) {
      audioRef.current?.pause();
      socketRef.current?.send(JSON.stringify({ type: "cancel" }));
      updateStatus("listening");
    }

    if (statusRef.current !== "listening") {
      vadFrameRef.current = requestAnimationFrame(runVoiceActivityDetection);
      return;
    }

    if (rms > 0.018) {
      if (!speechActiveRef.current) {
        speechActiveRef.current = true;
        speechStartedAtRef.current = now;
        socketRef.current?.send(JSON.stringify({
          type: "start",
          mimeType: recorderRef.current?.mimeType || "audio/webm",
        }));
      }
      silenceStartedAtRef.current = 0;
    } else if (speechActiveRef.current) {
      if (!silenceStartedAtRef.current) silenceStartedAtRef.current = now;
      const speechLength = now - speechStartedAtRef.current;
      const silenceLength = now - silenceStartedAtRef.current;
      if (speechLength > 500 && silenceLength > 1250) finishUtterance();
    }

    vadFrameRef.current = requestAnimationFrame(runVoiceActivityDetection);
  }

  async function startListening() {
    setError("");
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Microphone access requires a secure HTTPS connection or localhost.");
      updateStatus("disconnected");
      return;
    }
    if (!socketRef.current || socketRef.current.readyState !== WebSocket.OPEN) {
      setError("Voice connection is not ready.");
      updateStatus("disconnected");
      return;
    }
    if (streamRef.current) {
      micPausedRef.current = false;
      updateStatus("listening");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      streamRef.current = stream;
      micPausedRef.current = false;

      const audioContext = new AudioContext();
      await audioContext.resume();
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ];
      const mimeType = preferredTypes.find((type) => MediaRecorder.isTypeSupported(type))
        || "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;
      recorder.ondataavailable = sendRecorderChunk;
      recorder.start(250);
      updateStatus("listening");
      vadFrameRef.current = requestAnimationFrame(runVoiceActivityDetection);
    } catch {
      updateStatus("ready");
      setError("Microphone access was denied or is unavailable.");
    }
  }

  function stopListening() {
    micPausedRef.current = true;
    speechActiveRef.current = false;
    if (vadFrameRef.current !== null) cancelAnimationFrame(vadFrameRef.current);
    vadFrameRef.current = null;
    if (recorderRef.current?.state !== "inactive") recorderRef.current?.stop();
    recorderRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    void audioContextRef.current?.close();
    audioContextRef.current = null;
    analyserRef.current = null;
    audioRef.current?.pause();
    socketRef.current?.send(JSON.stringify({ type: "cancel" }));
    updateStatus("paused");
  }

  async function sendText(message: string) {
    if (!conversationId || !message.trim()) return;
    setError("");
    updateStatus("processing");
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
      await synthesizeAndPlay(data.reply);
    } catch {
      setError("I could not reach the conversation service.");
      updateStatus(micPausedRef.current ? "paused" : "listening");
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
    updateStatus(micPausedRef.current ? "paused" : "listening");
  }

  useEffect(() => {
    return () => {
      if (vadFrameRef.current !== null) cancelAnimationFrame(vadFrameRef.current);
      if (recorderRef.current?.state !== "inactive") recorderRef.current?.stop();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      void audioContextRef.current?.close();
    };
  }, []);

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
          onClick={
            status === "paused" || status === "ready"
              ? () => void startListening()
              : status === "speaking"
                ? interrupt
                : stopListening
          }
          className="mx-auto mt-12 flex h-24 w-24 items-center justify-center rounded-full border border-cyan-300/20 bg-[#2f73ef] shadow-[0_0_50px_rgba(47,115,239,0.38)] transition hover:scale-105"
          aria-label={status === "paused" ? "Resume continuous listening" : status === "speaking" ? "Interrupt voice" : "Pause continuous listening"}
        >
          <span className={`block h-12 w-12 rounded-full bg-cyan-100/25 ${status === "speaking" ? "animate-pulse" : ""}`} />
        </button>

        <div className="mt-5 flex justify-center items-center gap-3 text-[10px] uppercase tracking-[0.28em] text-slate-500">
          <span>{status === "ready" ? "Start voice" : status}</span>
          <span className={`h-1.5 w-1.5 rounded-full ${status === "disconnected" ? "bg-amber-400" : "bg-cyan-400"}`} />
          <span>{status === "disconnected" ? "Connection unavailable" : status === "paused" ? "Microphone paused" : "Continuous listening"}</span>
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
