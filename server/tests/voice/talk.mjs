// Mac専用。ブラウザにAPIキーは渡さず、会話中の接続を維持する。
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { WebSocket, WebSocketServer } from "ws";
import { provider, hasSound, sample } from "./compare.mjs";
import { ledger, timeoutMs } from "./usage.mjs";

const p = provider("gemini"),
  key = process.env[p.key];
if (!key) throw new Error("GEMINI_API_KEY 未設定");
const db = ledger();
const host = "127.0.0.1:48763";
const server = createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  if (req.headers.host !== host || req.method !== "GET")
    return res.writeHead(403).end();
  if (req.url === "/")
    return res
      .writeHead(200, { "Content-Type": "text/html;charset=utf-8" })
      .end(readFileSync(new URL("talk.html", import.meta.url)));
  if (req.url === "/sample") {
    try {
      return res.writeHead(200).end(sample(p.rate));
    } catch {
      return res.end();
    }
  }
  res.writeHead(404).end();
});
const clients = new WebSocketServer({
  server,
  path: "/talk",
  maxPayload: 8192,
  verifyClient: ({ origin, req }) =>
    origin === "http://" + host && req.headers.host === host,
});
let busy = false;
clients.on("connection", (client, req) => {
  const params = new URL(req.url, "http://" + host).searchParams;
  const oneShot = params.has("demo");
  const limit = oneShot ? timeoutMs : 180000;
  const voiceName = params.get("voice") === "Leda" ? "Leda" : "Puck";
  const setup = structuredClone(p.start.setup);
  setup.generationConfig.speechConfig = {
    voiceConfig: { prebuiltVoiceConfig: { voiceName } },
  };
  setup.systemInstruction.parts[0].text = [
    "あなたは睡眠を応援するにわとりの、ねるコッコです。最初の挨拶はせず、質問を聞いてから答えます。",
    "日本語の共通語で、親しい友達にやさしく話しかけるように話してください。東京式の自然な高低アクセントで、文節をなめらかにつなぎ、文末で自然に声を下げます。大げさな抑揚や単語ごとの区切りを避けてください。",
    "返答は短い一、二文。会話の続きを踏まえてください。実際の予定や睡眠記録は取得できません。",
    params.has("koke")
      ? "語尾のコケは最後の一度だけ、軽く添えてください。"
      : "語尾にコケを付けず、自然な口語で答えてください。",
  ].join("\n");
  const emit = (obj) => {
    if (client.readyState === 1) client.send(JSON.stringify(obj));
  };
  if (busy) return client.close(1008, "使用中");
  let id;
  try {
    id = db.reserve(p.model, key, limit);
  } catch {
    return client.close(1008, "予算または記録を確認してください");
  }
  busy = true;
  const start = performance.now();
  const ai = new WebSocket(p.url, { headers: p.headers(key) });
  let ready = false,
    done = false,
    input = 0,
    output = 0,
    last,
    first;
  let waiting = false,
    turns = 0,
    idle;
  const usage = () => ({
    inputMs: Math.round(input / 32),
    outputMs: Math.round(output / 48),
    elapsedMs: Math.round(performance.now() - start),
  });
  function restartIdle() {
    clearTimeout(idle);
    if (!oneShot) idle = setTimeout(() => finish("idle"), 30000);
  }
  const timer = setTimeout(() => finish("timeout"), limit);
  function finish(status) {
    if (done) return;
    done = true;
    busy = false;
    clearTimeout(timer);
    clearTimeout(idle);
    ai.close();
    const cost = db.finish(id, turns ? "audio" : status, usage());
    emit({ status, cost });
    client.close();
  }
  client.on("error", () => finish("client_error"));
  client.on("close", () => finish("cancel"));
  client.on("message", (bytes, binary) => {
    if (done || !ready) return;
    if (!binary) {
      if (bytes.toString() === "stop") return finish("stop");
      if (waiting && bytes.toString() === "resume") {
        waiting = false;
        first = last = undefined;
        restartIdle();
        emit({ listen: true });
      }
      return;
    }
    if (waiting || first || bytes.length % 2) return;
    input += bytes.length;
    if (input > limit * 32) return finish("timeout");
    if (hasSound(bytes, p.rate)) {
      last = performance.now();
      restartIdle();
    }
    if (ai.readyState === 1)
      ai.send(JSON.stringify(p.packet(bytes.toString("base64"))));
  });
  ai.on("open", () => ai.send(JSON.stringify({ setup })));
  ai.on("error", () => finish("connection_error"));
  ai.on("close", () => finish("closed"));
  ai.on("message", (data) => {
    if (done) return;
    try {
      const e = JSON.parse(data);
      if (e.error) return finish("api_error");
      if (p.ready(e)) {
        ready = true;
        restartIdle();
        emit({ listen: true });
      }
      if (e.serverContent?.outputTranscription?.text)
        emit({ text: e.serverContent.outputTranscription.text });
      for (const chunk of p.chunks(e)) {
        const pcm = Buffer.from(chunk, "base64");
        output += pcm.length;
        if (!first && hasSound(pcm)) {
          clearTimeout(idle);
          first = performance.now();
          emit({ speaking: true });
        }
        if (client.readyState === 1) client.send(pcm);
      }
      if (e.serverContent?.turnComplete && !waiting) {
        if (first) turns++;
        waiting = true;
        emit({
          turn: true,
          turns,
          ms: first && last ? Math.round(first - last) : null,
          cost: db.preview(id, usage()),
        });
        if (oneShot) finish(first ? "audio" : "empty");
      }
    } catch {
      finish("invalid_event");
    }
  });
});
server.listen(48763, "127.0.0.1", () => console.log("http://" + host));
