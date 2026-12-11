// A restart must not turn a delegate's work into the owner's work.
// The Telegram service and the Codex engine are loopback fixtures.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CHAT, STRANGER, fixture, heardContext, inputWords, sleep, waitFor } from "./helpers/telegram-native.ts";
import { inFlight, PICKUP } from "./helpers/turns.ts";

for (const grant of ["current", "revoked"] as const) test(`restart preserves a delegate's authority and other senders (${grant})`, async (t) => {
  const f = await fixture(t);
  f.tg.say("Hello there", undefined, STRANGER);
  const lee = await waitFor(async () => (await f.h.json(`/api/bots/${f.bot.id}/telegram`)).people.find((p: any) => p.name === "Lee"), "the delegate did not ask to join");
  assert.equal((await f.h.fetch(`/api/bots/${f.bot.id}/telegram`, { method: "POST", body: JSON.stringify({ personId: lee.id, action: "allow" }) })).status, 200);
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.chat_id === STRANGER && c.body.text.startsWith("This agent cannot answer from Telegram yet")), "the restricted request was not held");
  assert.equal((await f.h.fetch(`/api/bots/${f.bot.id}/telegram`, { method: "POST", body: JSON.stringify({ personId: lee.id, action: "full" }) })).status, 200);
  f.tg.say("CTX_HOLD", undefined, STRANGER);
  await waitFor(() => existsSync(join(f.root, "ctx-started")), "the delegate's turn did not start");
  if (grant === "current") {
    f.tg.say("OWNER-WAITS");
    await waitFor(async () => (await f.messages()).some((m) => m.text === "OWNER-WAITS" && m.queued), "the owner's words did not wait");
  }
  await f.h.crash();
  if (grant === "revoked") {
    // Model the persisted grant changing while this fixture is down. The
    // normal settings path also removes full access from this record.
    const config = join(f.root, ".bloks", "config.json");
    const saved = JSON.parse(readFileSync(config, "utf8"));
    delete saved.telegram.bots[f.bot.id].people[String(STRANGER)].full;
    writeFileSync(config, JSON.stringify(saved));
  }
  await f.reboot();
  const starts = () => heardContext(f).filter((c) => c.method === "turn/start");
  const pickup = () => starts().find((call) => inputWords(call).includes(PICKUP));
  if (grant === "current") {
    const resumed = await waitFor(pickup, "the delegate's turn did not resume");
    assert.doesNotMatch(inputWords(resumed), /OWNER-WAITS/, "the owner's words entered the delegate's pickup");
    await waitFor(() => starts().some((call) => inputWords(call).includes("OWNER-WAITS")), "the owner's words did not get their own turn");
    assert.equal(starts().filter((call) => inputWords(call).includes("OWNER-WAITS")).length, 1);
    assert.equal(f.tg.calls("sendMessage").some((c) => c.body.chat_id === CHAT && c.body.text === "CTX DONE"), false);
  } else {
    const offered = await waitFor(async () => (await f.messages()).find((m) => m.carryOn && !m.carryOn.done), "the revoked pickup did not leave a Continue");
    assert.match(offered.text, /access on Telegram was taken back/);
    assert.equal(pickup(), undefined, "the revoked delegate's work reached the engine");
    const waiting = inFlight(f.root).find((turn) => turn.laneId === f.bot.threadId)?.waiting;
    assert.equal(waiting?.noticeId, offered.id);
    await f.reboot();
    await sleep(500);
    assert.equal(pickup(), undefined, "a restart replayed work after its delegate was revoked");
    assert.equal(inFlight(f.root).find((turn) => turn.laneId === f.bot.threadId)?.waiting?.noticeId, offered.id);
  }
});
