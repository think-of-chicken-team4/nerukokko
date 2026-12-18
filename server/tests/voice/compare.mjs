// Macのサーバー開発環境専用。合成音声のみ使用し、会話や音声は保存しない。
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger, timeoutMs } from "./usage.mjs";
import WebSocket from "ws";

const instructions =
  "あなたは睡眠を応援するにわとりです。最初の挨拶は不要です。質問を聞いてから日本語で短く一文で答えてください。語尾はコケ。";
const question = "寝る前に何をしたらいいかな";
const frameMs = 20;

// PCM16の10msごとの実効値。無音のパケットや単発の小さいノイズを除く。
export function hasSound(pcm, rate = 24000) {
  const size = rate / 100;
  for (let i = 0; i + size * 2 <= pcm.length; i += size * 2) {
    let energy = 0;
    for (let j = 0; j < size; j++) energy += pcm.readInt16LE(i + 2 * j) ** 2;
    if (energy > size * 200 ** 2) return true;
  }
  return false;
}

function run(command, args, input) {
  const result = spawnSync(command, args, { input });
  if (result.status !== 0) throw new Error(command + " の実行失敗");
  return result.stdout;
}

export function sample(rate) {
  const dir = mkdtempSync(join(tmpdir(), "neru-"));
  try {
    const wav = join(dir, "question.wav");
    run("say", [
      "-v",
      "Kyoko",
      "-o",
      wav,
      "--data-format=LEI16@16000",
      question,
    ]);
    return run("ffmpeg", [
      "-v",
      "error",
      "-i",
      wav,
      "-ar",
      String(rate),
      "-ac",
      "1",
      "-f",
      "s16le",
      "pipe:1",
    ]);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

export function provider(name) {
  if (name === "openai")
    return {
      key: "OPENAI_API_KEY",
      model: "gpt-live-1.1",
      rate: 24000,
      url: "wss://api.openai.com/v1/live/sessions",
      headers: (key) => ({ Authorization: "Bearer " + key }),
      start: {
        type: "session.start",
        event_id: "event_start",
        session: {
          model: "gpt-live-1.1",
          instructions,
          delegation: null,
          audio: {
            format: { type: "audio/pcm", rate: 24000 },
            output: { voice: "marin" },
          },
        },
      },
      ready: (e) => e.type === "session.started",
      packet: (audio) => ({ type: "session.input_audio.append", audio }),
      chunks: (e) => (e.type === "session.output_audio.delta" ? [e.delta] : []),
    };
  if (name !== "gemini")
    throw new Error("gemini または openai を指定してください");
  return {
    key: "GEMINI_API_KEY",
    model: "gemini-live-1",
    rate: 16000,
    url: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    headers: (key) => ({ "x-goog-api-key": key }),
    start: {
      setup: {
        model: "models/gemini-live-1",
        generationConfig: { responseModalities: ["AUDIO"] },
        systemInstruction: { parts: [{ text: instructions }] },
        outputAudioTranscription: {},
      },
    },
    ready: (e) => !!e.setupComplete,
    packet: (data) => ({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data } },
    }),
    chunks: (e) =>
      (e.serverContent?.modelTurn?.parts ?? []).flatMap((p) =>
        p.inlineData?.data ? [p.inlineData.data] : [],
      ),
  };
}

export async function measure(
  p,
  pcm,
  key,
  connect = (url, headers) => new WebSocket(url, { headers }),
) {
  const size = (p.rate * frameMs) / 500;
  let last = pcm.length;
  while (
    last > 0 &&
    !hasSound(pcm.subarray(Math.max(0, last - size), last), p.rate)
  )
    last -= size;
  if (last <= 0) throw new Error("入力が無音です");
  const started = performance.now();
  const ws = connect(p.url, p.headers(key));
  return new Promise((resolve) => {
    let inputMs = 0,
      outputBytes = 0;
    let ready,
      end,
      first,
      done = false,
      transcript = "";
    const send = (event) => ws.send(JSON.stringify(event));
    const timeout = setTimeout(() => finish("timeout"), timeoutMs);
    function finish(status) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      if (ws.readyState === WebSocket.OPEN && p.key === "OPENAI_API_KEY")
        send({ type: "session.close" });
      ws.close();
      setTimeout(() => ws.terminate(), 1000).unref();
      resolve({
        status,
        usage: {
          inputMs,
          outputMs: Math.round(outputBytes / 48),
          elapsedMs: Math.ceil(performance.now() - started),
        },
        setupMs: ready && Math.round(ready - started),
        voiceMs: first && end && Math.round(first - end),
        transcript,
      });
    }
    async function stream() {
      ready = performance.now();
      for (let i = 0; !done; i += size) {
        const frame = Buffer.alloc(size);
        if (i < pcm.length) pcm.copy(frame, 0, i, i + size);
        await sleep(
          Math.max(0, ready + (i / size + 1) * frameMs - performance.now()),
        );
        if (done || ws.readyState !== WebSocket.OPEN) return;
        send(p.packet(frame.toString("base64")));
        inputMs += frameMs;
        if (i < last && i + size >= last) end = performance.now();
      }
    }
    ws.on("open", () => send(p.start));
    ws.on("error", () => finish("connection_error"));
    ws.on("close", (code) => finish("closed_" + code));
    ws.on("message", (data) => {
      try {
        const e = JSON.parse(data);
        if (e.error || e.type === "error") return finish("api_error");
        if (p.ready(e) && !ready) stream().catch(() => finish("send_error"));
        transcript += e.serverContent?.outputTranscription?.text ?? "";
        for (const chunk of p.chunks(e)) {
          const bytes = Buffer.from(chunk, "base64");
          outputBytes += bytes.length;
          if (!first && hasSound(bytes)) {
            if (!end) return finish("early_audio");
            first = performance.now();
            if (p.key === "OPENAI_API_KEY") return finish("audio");
          }
        }
        if (e.serverContent?.turnComplete && first) finish("audio");
      } catch {
        finish("invalid_event");
      }
    });
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const p = provider(process.argv[2]);
  const count = Number(process.argv[3] ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 10)
    throw new Error("回数は1〜10");
  const key = process.env[p.key];
  if (!key) throw new Error(p.key + " 未設定");
  const pcm = sample(p.rate);
  const db = ledger();
  try {
    for (let i = 0; i < count; i++) {
      const id = db.reserve(p.model, key);
      const result = await measure(p, pcm, key);
      const cost = db.finish(id, result.status, result.usage);
      console.log(
        JSON.stringify({ model: p.model, trial: i + 1, ...result, ...cost }),
      );
      if (result.status !== "audio") {
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    db.show();
    db.close();
  }
}
