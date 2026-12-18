import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { hasSound, measure, provider } from "./compare.mjs";

const voice = Buffer.alloc(960, 8);
const silence = Buffer.alloc(960);

test("無音と短いノイズを除外する", () => {
  const noise = Buffer.from(silence);
  noise.writeInt16LE(500);
  assert.equal(hasSound(noise), false);
  assert.equal(hasSound(voice), true);
});

for (const name of ["openai", "gemini"]) {
  test(name + " の接続準備、送信、無音を飛ばした初音の検出", async () => {
    const p = provider(name);
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.close = () => {
      socket.readyState = 3;
    };
    socket.terminate = () => {};
    const emit = (e) => socket.emit("message", JSON.stringify(e));
    let frames = 0;
    socket.send = (data) => {
      const event = JSON.parse(data);
      if (event.setup || event.type === "session.start") {
        emit(
          name === "openai"
            ? { type: "session.started" }
            : { setupComplete: {} },
        );
      } else if (event.type !== "session.close") {
        const frame = event.audio ?? event.realtimeInput.audio.data;
        assert.equal(Buffer.from(frame, "base64").length, p.rate / 25);
        frames++;
        const delta = (frames === 1 ? silence : voice).toString("base64");
        queueMicrotask(() =>
          emit(
            name === "openai"
              ? { type: "session.output_audio.delta", delta }
              : {
                  serverContent: {
                    modelTurn: { parts: [{ inlineData: { data: delta } }] },
                    turnComplete: frames === 2,
                  },
                },
          ),
        );
      }
    };
    queueMicrotask(() => socket.emit("open"));
    const result = await measure(
      p,
      voice.subarray(0, p.rate / 25),
      "dummy",
      () => socket,
    );
    assert.equal(result.status, "audio");
    assert.equal(frames, 2);
    assert.ok(result.voiceMs >= 0);
    assert.equal(socket.readyState, 3);
  });
}

import { estimate, ledger } from "./usage.mjs";
test("両モデルをそれぞれ音声時間・接続時間で計算する", () => {
  const usage = { inputMs: 10000, outputMs: 10000, elapsedMs: 20000 };
  assert.ok(Math.abs(estimate("gemini-live-1", usage) - 0.023 / 6) < 1e-10);
  assert.ok(Math.abs(estimate("gpt-live-1.1", usage) - 0.05 / 3) < 1e-10);
  assert.throws(() => estimate("unknown", usage));
});
test("実行中の予算を確保し、完了後に差額を戻し、失敗も数える", () => {
  const db = ledger(
    ":memory:",
    0.02 * Number(process.env.VOICE_USD_JPY ?? 150),
  );
  const id = db.reserve("gpt-live-1.1", "dummy");
  assert.throws(() => db.reserve("gpt-live-1.1", "dummy"), /月予算/);
  db.finish(id, "timeout", {
    inputMs: 0,
    outputMs: 0,
    elapsedMs: 1000,
    transcript: "会話内容",
  });
  db.reserve("gpt-live-1.1", "dummy");
  const rows = db.rows();
  assert.equal(rows[0].試行, 2);
  assert.equal(rows[0].成功, 0);
  assert.equal(rows[0].仮確保, 1);
  assert.doesNotMatch(JSON.stringify(rows), /dummy|会話内容/);
  db.close();
});

test("連続会話は3分の枠を確保し、途中表示で二重計上しない", () => {
  const db = ledger(
    ":memory:",
    0.075 * Number(process.env.VOICE_USD_JPY ?? 150),
  );
  const id = db.reserve("gemini-live-1", "dummy", 180000);
  assert.throws(() => db.reserve("gemini-live-1", "dummy", 180000), /月予算/);
  const usage = { inputMs: 4000, outputMs: 2000, elapsedMs: 7500 };
  const preview = db.preview(id, usage);
  assert.equal(db.rows()[0].仮確保, 1);
  assert.deepEqual(db.finish(id, "audio", usage), preview);
  assert.equal(db.rows()[0].仮確保, 0);
  db.close();
});
