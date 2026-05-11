import WebSocket from "ws";

const DEFAULT_BASE_URL = "http://127.0.0.1:8000/v1";
const DEFAULT_MODEL = "Systran/faster-distil-whisper-small.en";
const DEFAULT_API_KEY = "cant-be-empty";
const DEFAULT_SILENCE_MS = 800;
const DEFAULT_VAD_THRESHOLD = 0.5;
const MAX_QUEUED_BYTES = 2 * 1024 * 1024;

function readRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function readString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readNumber(value) {
  const next = typeof value === "number" ? value : typeof value === "string" ? Number.parseFloat(value) : undefined;
  return Number.isFinite(next) ? next : undefined;
}

function readBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function normalizeProviderConfig(rawConfig) {
  const raw = readRecord(rawConfig);
  return {
    baseUrl: readString(raw.baseUrl) ?? process.env.SPEACHES_BASE_URL ?? DEFAULT_BASE_URL,
    model: readString(raw.model) ?? process.env.SPEACHES_STT_MODEL ?? DEFAULT_MODEL,
    apiKey: readString(raw.apiKey) ?? process.env.SPEACHES_API_KEY ?? DEFAULT_API_KEY,
    apiKeyQuery: readBoolean(raw.apiKeyQuery) ?? false,
    silenceDurationMs: readNumber(raw.silenceDurationMs) ?? DEFAULT_SILENCE_MS,
    vadThreshold: readNumber(raw.vadThreshold) ?? DEFAULT_VAD_THRESHOLD,
    prefixPaddingMs: readNumber(raw.prefixPaddingMs) ?? 0,
    convertTwilioMulaw: readBoolean(raw.convertTwilioMulaw) ?? true
  };
}

function toSpeachesWsUrl(config) {
  const base = new URL(config.baseUrl.replace(/\/+$/, ""));
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  const path = base.pathname.replace(/\/+$/, "");
  base.pathname = path.endsWith("/v1") ? `${path}/realtime` : `${path}/v1/realtime`;
  base.searchParams.set("model", config.model);
  base.searchParams.set("intent", "transcription");
  if (config.apiKeyQuery) base.searchParams.set("api_key", config.apiKey);
  return base.toString();
}

function mulawByteToPcm16(byte) {
  const mu = (~byte) & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

function twilioMulaw8kToPcm16k(mulaw) {
  const pcm = new Int16Array(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) {
    const current = mulawByteToPcm16(mulaw[i]);
    const next = i + 1 < mulaw.length ? mulawByteToPcm16(mulaw[i + 1]) : current;
    pcm[i * 2] = current;
    pcm[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round((current + next) / 2)));
  }
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

function readText(event) {
  return readString(event?.transcript) ?? readString(event?.text) ?? readString(event?.delta) ?? readString(event?.partial);
}

class SpeachesRealtimeTranscriptionSession {
  constructor(req) {
    this.req = req;
    this.config = normalizeProviderConfig(req.providerConfig);
    this.ws = null;
    this.closed = false;
    this.ready = false;
    this.pendingTranscript = "";
    this.lastFinalTranscript = "";
    this.lastFinalAt = 0;
    this.queue = [];
    this.queuedBytes = 0;
  }

  async connect() {
    if (this.ws && this.ready) return;
    const url = toSpeachesWsUrl(this.config);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Speaches realtime transcription connection timeout"));
        try { this.ws?.close(); } catch {}
      }, 10000);

      this.ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        maxPayload: 16 * 1024 * 1024
      });

      this.ws.once("open", () => {
        clearTimeout(timer);
        this.ready = true;
        this.sendJson({
          type: "session.update",
          session: {
            input_audio_transcription: { model: this.config.model },
            turn_detection: {
              type: "server_vad",
              threshold: this.config.vadThreshold,
              silence_duration_ms: this.config.silenceDurationMs,
              prefix_padding_ms: this.config.prefixPaddingMs,
              create_response: false
            }
          }
        });
        this.flushQueue();
        resolve();
      });

      this.ws.on("message", (data) => this.handleMessage(data));
      this.ws.on("error", (error) => {
        clearTimeout(timer);
        if (!this.ready) reject(error);
        else this.req.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
      this.ws.on("close", () => {
        this.ready = false;
        if (!this.closed) this.req.onError?.(new Error("Speaches realtime transcription connection closed"));
      });
    });
  }

  sendAudio(audio) {
    const payload = this.config.convertTwilioMulaw ? twilioMulaw8kToPcm16k(audio) : audio;
    const json = JSON.stringify({ type: "input_audio_buffer.append", audio: payload.toString("base64") });
    if (!this.isConnected()) {
      if (this.queuedBytes + Buffer.byteLength(json) <= MAX_QUEUED_BYTES) {
        this.queue.push(json);
        this.queuedBytes += Buffer.byteLength(json);
      }
      return;
    }
    this.ws.send(json);
  }

  close() {
    this.closed = true;
    try { this.sendJson({ type: "input_audio_buffer.commit" }); } catch {}
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.ready = false;
    this.queue = [];
    this.queuedBytes = 0;
  }

  isConnected() {
    return Boolean(this.ws && this.ready && this.ws.readyState === WebSocket.OPEN);
  }

  sendJson(value) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(value));
    return true;
  }

  flushQueue() {
    if (!this.isConnected()) return;
    for (const item of this.queue) this.ws.send(item);
    this.queue = [];
    this.queuedBytes = 0;
  }

  emitFinalTranscript(text) {
    const normalized = typeof text === "string" ? text.trim() : "";
    if (!normalized) return;
    const now = Date.now();
    if (normalized === this.lastFinalTranscript && now - this.lastFinalAt < 5000) return;
    this.lastFinalTranscript = normalized;
    this.lastFinalAt = now;
    this.req.onTranscript?.(normalized);
  }

  handleMessage(data) {
    let event;
    try {
      event = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    } catch {
      return;
    }

    switch (event?.type) {
      case "session.created":
      case "session.updated":
      case "transcription_session.updated":
        this.ready = true;
        this.flushQueue();
        return;
      case "input_audio_buffer.speech_started":
        this.pendingTranscript = "";
        this.req.onSpeechStart?.();
        return;
      case "conversation.item.input_audio_transcription.delta": {
        const text = readText(event);
        if (!text) return;
        this.pendingTranscript += text;
        this.req.onPartial?.(this.pendingTranscript);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const text = readText(event) ?? this.pendingTranscript;
        this.pendingTranscript = "";
        this.emitFinalTranscript(text);
        return;
      }
      case "transcript.partial":
      case "transcription.partial": {
        const text = readText(event);
        if (text) this.req.onPartial?.(text);
        return;
      }
      case "transcript.final":
      case "transcription.final": {
        const text = readText(event);
        this.emitFinalTranscript(text);
        return;
      }
      case "error": {
        const message = readString(event.message) ?? readString(event.error?.message) ?? "Speaches realtime transcription error";
        if (/already exists/i.test(message)) return;
        if (/prefix_padding_ms/i.test(message)) return;
        this.req.onError?.(new Error(message));
        return;
      }
      default:
        return;
    }
  }
}

export default {
  id: "speaches-stt",
  name: "Speaches STT",
  description: "Local Speaches realtime transcription provider for OpenClaw voice-call.",
  register(api) {
    api.registerRealtimeTranscriptionProvider({
      id: "speaches",
      label: "Speaches Realtime Transcription",
      aliases: ["speaches-realtime", "speaches-stt"],
      defaultModel: DEFAULT_MODEL,
      autoSelectOrder: 5,
      resolveConfig: ({ rawConfig }) => normalizeProviderConfig(rawConfig),
      isConfigured: ({ providerConfig }) => Boolean(normalizeProviderConfig(providerConfig).baseUrl),
      createSession: (req) => new SpeachesRealtimeTranscriptionSession(req)
    });
  }
};
