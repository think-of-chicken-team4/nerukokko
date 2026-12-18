// 開発用の音声比較だけを集計する。金額は有料単価換算で、請求額とは異なる。
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export const timeoutMs = 18000;
const fx = Number(process.env.VOICE_USD_JPY ?? 150);
const budget = Number(process.env.VOICE_MONTHLY_JPY ?? 500);
if (!Number.isFinite(fx) || fx <= 0 || !Number.isFinite(budget) || budget < 0)
  throw new Error("為替または予算の設定が不正です");

export function estimate(model, { inputMs, outputMs, elapsedMs }) {
  if (model === "gemini-live-1")
    return (inputMs * 0.005 + outputMs * 0.018) / 60000;
  if (model === "gpt-live-1.1") return (elapsedMs * 0.05) / 60000;
  throw new Error("単価未登録のモデルです");
}

const yen = (usd) => (usd * fx).toFixed(3) + "円";
const month = () =>
  new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 7);
export function ledger(
  file = new URL("../../.voice-usage.sqlite", import.meta.url),
  limit = budget,
) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS runs (
      month TEXT, started TEXT, model TEXT, key_id TEXT, status TEXT,
      usd REAL, input_ms INTEGER, output_ms INTEGER, elapsed_ms INTEGER
    )`);
  const total = (m) =>
    db
      .prepare("SELECT coalesce(sum(usd),0) AS usd FROM runs WHERE month=?")
      .get(m).usd;
  return {
    reserve(model, key, durationMs = timeoutMs) {
      if (!Number.isFinite(durationMs) || durationMs <= 0)
        throw new Error("接続時間が不正です");
      // 同時起動や強制終了でも計測が抜けないよう、先に1試行分を確保する。
      const m = month();
      const hold = estimate(model, {
        inputMs: durationMs,
        outputMs: durationMs,
        elapsedMs: durationMs,
      });
      const id = createHash("sha256").update(key).digest("hex").slice(0, 10);
      db.exec("BEGIN IMMEDIATE");
      try {
        if ((total(m) + hold) * fx > limit)
          throw new Error(
            "音声比較の月予算を超える見込みのため接続を停止しました",
          );
        const result = db
          .prepare("INSERT INTO runs VALUES(?,?,?,?,'pending',?,0,0,0)")
          .run(m, new Date().toISOString(), model, id, hold);
        db.exec("COMMIT");
        return result.lastInsertRowid;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    preview(id, usage) {
      const row = db
        .prepare(
          "SELECT model,month,usd FROM runs WHERE rowid=? AND status='pending'",
        )
        .get(id);
      const cost = estimate(row.model, usage);
      const sum = total(row.month) - row.usd + cost;
      return {
        今回概算: yen(cost),
        今月概算: yen(sum),
        予算残り: yen(Math.max(0, limit / fx - sum)),
      };
    },
    finish(id, status, usage) {
      const { model, month: m } = db
        .prepare(
          "SELECT model,month FROM runs WHERE rowid=? AND status='pending'",
        )
        .get(id);
      const cost = estimate(model, usage);
      db.prepare(
        "UPDATE runs SET status=?,usd=?,input_ms=?,output_ms=?,elapsed_ms=? WHERE rowid=?",
      ).run(status, cost, usage.inputMs, usage.outputMs, usage.elapsedMs, id);
      return {
        今回概算: yen(cost),
        今月概算: yen(total(m)),
        予算残り: yen(Math.max(0, limit / fx - total(m))),
      };
    },
    rows(m = month()) {
      return db
        .prepare(
          `SELECT model AS モデル,key_id AS キー識別子,count(*) AS 試行,
        sum(status='audio') AS 成功,sum(status='pending') AS 仮確保,
        round(sum(input_ms)/1000.0,2) AS 送信秒,round(sum(output_ms)/1000.0,2) AS 受信秒,
        round(sum(elapsed_ms)/1000.0,2) AS 接続試行秒, sum(usd) AS usd
        FROM runs WHERE month=? GROUP BY model,key_id`,
        )
        .all(m)
        .map(({ usd, ...row }) => ({ ...row, 概算: yen(usd) }));
    },
    show(m = month()) {
      const spent = total(m);
      console.log(
        m + " JST 音声比較のみ（有料換算、仮確保含む） 1ドル=" + fx + "円",
      );
      console.table(this.rows(m));
      console.log(
        "概算 " +
          yen(spent) +
          " / " +
          limit +
          "円  残り " +
          yen(Math.max(0, limit / fx - spent)),
      );
      if (spent * fx >= 0.8 * limit)
        console.warn("注意：月予算の80%以上を使用しています");
    },
    close: () => db.close(),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const db = ledger();
  db.show(process.argv[2]);
  db.close();
}
