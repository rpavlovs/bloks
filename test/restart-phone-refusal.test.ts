// A recovery refusal must be on disk before a pending phone return can
// report it. All servers, engines and Telegram chats here are fixtures.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CHAT, fixture, sleep, waitFor } from "./helpers/telegram-native.ts";
import { inFlight } from "./helpers/turns.ts";

test("a paused pickup is fenced before its queued phone request hears the refusal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bloks-return-fault-"));
  const preload = join(dir, "fault.mjs");
  const telegramFetch = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const returns = new URL("../server/telegram-returns.ts", import.meta.url).href;
  writeFileSync(preload, `import fs from "node:fs"; import { homedir } from "node:os";
import { join } from "node:path"; import { syncBuiltinESMExports } from "node:module";
import { TelegramReturns } from ${JSON.stringify(returns)};
const home = homedir(), armed = join(home, "fail-pickup-decision"), observe = join(home, "observe-phone");
const list = join(home, ".bloks", "turns-in-flight.json"), seen = join(home, "phone-finish.jsonl");
const real = fs.renameSync; let count = 0;
fs.renameSync = (from, to) => {
  if (fs.existsSync(armed) && String(to) === list && ++count >= 2)
    throw Object.assign(new Error("synthetic failure"), { code: "EIO" });
  return real(from, to);
};
syncBuiltinESMExports();
const finish = TelegramReturns.prototype.finish;
TelegramReturns.prototype.finish = function (...args) {
  if (fs.existsSync(observe) && args[1]) fs.appendFileSync(seen, JSON.stringify({ lane: args[0], failure: args[1], journal: JSON.parse(fs.readFileSync(list, "utf8")) }) + "\\n");
  return finish.apply(this, args);
};\n`);
  const f = await fixture(t, "codex", false, true, { NODE_OPTIONS: `--import=${telegramFetch} --import=${pathToFileURL(preload).href}` });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await f.post("/api/maintenance/drain", { seconds: 60 });
  f.tg.say("CTX_HOLD");
  await waitFor(async () => (await f.messages()).find((m) => m.text === "CTX_HOLD" && m.queued && m.telegramReply), "the phone request was not queued with a return");
  assert.equal((await f.h.fetch("/api/maintenance/drain", { method: "DELETE" })).status, 200);
  await waitFor(() => existsSync(join(f.root, "ctx-started")), "the phone request never started");
  const pause = await f.h.fetch("/api/engine-pauses", { method: "POST", body: JSON.stringify({ what: { instanceId: "codex" }, agents: [f.bot.id], minutes: 60 }) });
  assert.equal(pause.status, 201);
  await f.h.crash();
  const armed = join(f.root, "fail-pickup-decision");
  const observe = join(f.root, "observe-phone");
  const seen = join(f.root, "phone-finish.jsonl");
  writeFileSync(armed, "yes");
  writeFileSync(observe, "yes");
  const failures = () => f.tg.calls("sendMessage").filter((c) => c.body.chat_id === CHAT && String(c.body.text).startsWith("Could not answer:"));
  await f.reboot();
  await waitFor(() => f.h.logs().includes("a pickup that did not begin was left for the next start"), "the injected decision failure was not reached");
  assert.equal(existsSync(seen), false, "a phone callback ran before the decision could be saved");
  assert.equal(failures().length, 0);
  assert.ok(inFlight(f.root).some((turn) => turn.picking && !turn.waiting));
  await f.h.crash();
  rmSync(armed);
  await f.reboot();
  await waitFor(() => existsSync(seen), "the saved refusal never reached the return callback");
  const snapshot = JSON.parse(readFileSync(seen, "utf8").trim().split("\n")[0]);
  assert.ok(snapshot.journal.some((turn: any) => turn.laneId === f.bot.threadId && turn.waiting), "the callback ran before the Continue was fenced");
  await waitFor(() => failures().length === 1, "the phone did not receive the refusal");
  const offered = await waitFor(async () => (await f.messages()).find((m) => m.carryOn && !m.carryOn.done), "the Continue was not offered");
  await f.reboot();
  await sleep(500);
  assert.equal(failures().length, 1, "the restart repeated the phone refusal");
  assert.equal(inFlight(f.root).find((turn) => turn.laneId === f.bot.threadId)?.waiting?.noticeId, offered.id);
});
