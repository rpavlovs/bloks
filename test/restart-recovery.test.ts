// A turn cut off by Bloks stopping, picked up when it starts again
// (server/cut-off.ts, and recoverCutOff in server/index.ts; GitHub 160).
//
// The rules worth a real restart: a crash counts as much as a quit; a
// turn is picked up once, in its own lane, and never on a second start;
// what was queued behind it goes in the same turn; a card the old engine
// raised can never be answered into the new one; a stop, or an agent put
// away, stays that way; and after too long away the person decides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { spendMonth } from "../server/bloks.ts";
import { JoinClient } from "../server/join-client.ts";
import { startHarness, type Harness } from "./helpers/server.ts";
import { teamPlan } from "./helpers/team-plan.ts";
import { agentOn, fakeProvider, idle, inFlight, messagesOf, PICKUP, waitFor } from "./helpers/turns.ts";

test("a turn cut off by a crash is picked up once, in its own lane, with what was queued behind it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  // One hook, the last server stopped before its home goes: node:test runs
  // after hooks in the order they were added, and a removal that fails on
  // a server still writing skips every hook after it, the stop included.
  let third!: Harness;
  t.after(async () => {
    await third?.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const fake = await fakeProvider(t);

  const first = await startHarness({ HOME: home });
  const bot = await agentOn(first, fake.port, "Ivy");
  await first.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-REPORT" }) });
  await waitFor(() => fake.state.calls.length >= 1);
  const queued = await first.json(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "NEWER-WORDS" }) });
  assert.equal(queued.queued, true);
  // on disk while it runs, before anything has gone wrong
  const recorded = inFlight(home);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].laneId, bot.threadId);
  assert.equal(recorded[0].requester, "owner");
  assert.equal(recorded[0].instanceId, "grok");
  // no SIGTERM, no chance to tidy up
  await first.crash();

  fake.state.answerAtOnce = true;
  const second = await startHarness({ HOME: home });
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "the cut-off turn was never picked up");
  await idle(second, bot);
  // give a second pickup, or a separate turn for the queue, time to happen
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(fake.sent(PICKUP), 1, "picked up more than once");
  const pickup = fake.state.calls.find((c) => c.includes(PICKUP))!;
  // the newer words went in the same turn, which is the only turn after
  // the restart: nothing raced it
  assert.ok(pickup.includes("NEWER-WORDS"), "what was queued did not join the pickup");
  assert.equal(fake.state.calls.length, 2, "a turn of its own started beside the pickup");

  const messages = await messagesOf(second, bot);
  const notices = messages.filter((m) => m.kind === "notice" && /cut off when Bloks stopped/.test(m.text ?? ""));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, "Ivy was cut off when Bloks stopped, and is picking up where it left off.");
  // a notice, never words put in the person's mouth, and the request is
  // not asked again
  assert.equal(messages.filter((m) => m.role === "user" && /stopped in the middle/.test(m.text ?? "")).length, 0);
  assert.equal(messages.filter((m) => m.role === "user" && m.text === "WRITE-THE-REPORT").length, 1);
  const newer = messages.find((m) => m.text === "NEWER-WORDS");
  assert.equal(newer.queued, false);
  assert.equal(typeof newer.deliveredAt, "number");
  // It joins the conversation where the pickup took it: under the notice
  // and above the answer, not back where it was written, above the
  // notice it never saw (GitHub 170).
  const at = (m: any) => messages.indexOf(m);
  const answer = messages.find((m) => m.role === "bot" && m.text === "Done.");
  assert.ok(at(notices[0]) < at(newer) && at(newer) < at(answer), "the queued words did not join the pickup in its place");
  assert.equal(newer.at, newer.deliveredAt);
  assert.deepEqual(inFlight(home), [], "the pickup ended and left nothing behind");
  await second.stop();

  // and a later start finds nothing to pick up
  third = await startHarness({ HOME: home });
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(fake.sent(PICKUP), 1, "a second start picked the same turn up again");
  const after = await messagesOf(third, bot);
  assert.equal(after.filter((m) => m.kind === "notice" && /cut off when Bloks stopped/.test(m.text ?? "")).length, 1);
});

test("a turn somebody stopped, or one whose agent was put away, stays stopped", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);

  const first = await startHarness({ HOME: home });
  const stopped = await agentOn(first, fake.port, "Stopped");
  const shelved = await agentOn(first, fake.port, "Shelved");
  await first.fetch(`/api/bots/${stopped.id}/messages`, { method: "POST", body: JSON.stringify({ text: "STOP-ME" }) });
  await first.fetch(`/api/bots/${shelved.id}/messages`, { method: "POST", body: JSON.stringify({ text: "SHELVE-ME" }) });
  await waitFor(() => fake.sent("STOP-ME") >= 1 && fake.sent("SHELVE-ME") >= 1);
  await first.fetch(`/api/bots/${stopped.id}/interrupt`, { method: "POST", body: JSON.stringify({}) });
  await first.crash();

  // put away while Bloks was not running
  const botsFile = join(home, ".bloks", "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  bots.find((b: any) => b.id === shelved.id).archivedAt = Date.now();
  writeFileSync(botsFile, JSON.stringify(bots, null, 2));

  fake.state.answerAtOnce = true;
  const second = await startHarness({ HOME: home });
  t.after(() => second.stop());
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal(fake.sent(PICKUP), 0, "a turn that should have stayed stopped was picked up");
  for (const bot of [stopped, shelved]) {
    const messages = await messagesOf(second, bot);
    assert.equal(messages.filter((m) => m.kind === "notice" && /cut off when Bloks stopped/.test(m.text ?? "")).length, 0);
  }
  assert.deepEqual(inFlight(home), [], "dropped, so no later start considers them either");
});

test("after too long away the person decides, an old card answers nothing, and stale queued words stay unsent", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  fake.state.askOn = "DECIDE-SHIP";

  const first = await startHarness({ HOME: home });
  const bot = await agentOn(first, fake.port, "Kat");
  await first.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "DECIDE-SHIP" }) });
  const card = await waitFor(async () => (await messagesOf(first, bot)).find((m) => m.kind === "options" && m.card?.requestId)?.card);
  assert.ok(card, "no question card appeared");
  await first.json(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "LATE-WORDS" }) });
  await first.crash();

  // and the machine stayed off overnight
  const away = Date.now() - 13 * 60 * 60_000;
  const turnsFile = join(home, ".bloks", "turns-in-flight.json");
  writeFileSync(turnsFile, JSON.stringify(inFlight(home).map((turn) => ({ ...turn, seenAt: away }))));
  const laneFile = join(home, ".bloks", `messages-${bot.threadId}.json`);
  const list = JSON.parse(readFileSync(laneFile, "utf8"));
  for (const m of list) if (m.queued) m.queuedAt = away;
  writeFileSync(laneFile, JSON.stringify(list, null, 2));

  fake.state.answerAtOnce = true;
  const callsBefore = fake.state.calls.length;
  const second = await startHarness({ HOME: home });
  t.after(() => second.stop());
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const offered = await waitFor(async () => (await messagesOf(second, bot)).find((m) => m.kind === "notice" && m.carryOn));
  assert.ok(offered, "no Continue was offered");
  assert.match(offered.text, /^Kat was cut off when Bloks stopped, more than 12 hours ago/);
  assert.equal(offered.carryOn.laneId, bot.threadId);
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(fake.state.calls.length, callsBefore, "picked up on its own after too long away");

  let messages = await messagesOf(second, bot);
  assert.equal(messages.find((m) => m.text === "LATE-WORDS").unsent, true, "stale queued words were not set aside");
  const old = messages.find((m) => m.kind === "options" && m.card?.requestId === card.requestId);
  assert.equal(old.card.cutOff, true);
  assert.ok(old.card.answered, "the old card still reads as open");
  // answering it anyway goes nowhere: no engine hears it as permission
  const answered = await second.json(`/api/bots/${bot.id}/respond`, {
    method: "POST",
    body: JSON.stringify({ requestId: card.requestId, behavior: "answer", message: "Yes" }),
  });
  assert.equal(answered.outcome, "unavailable");
  assert.equal(fake.state.calls.length, callsBefore);

  // Continue is the same pickup, once
  const pressed = await second.fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST" });
  assert.equal(pressed.status, 200);
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "Continue did not pick the turn up");
  await idle(second, bot);
  const again = await second.fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST" });
  assert.equal(again.status, 409);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fake.sent(PICKUP), 1);
  const pickup = fake.state.calls.find((c) => c.includes(PICKUP))!;
  assert.ok(!pickup.includes("Said to you since"), "words set aside as unsent went in anyway");
  messages = await messagesOf(second, bot);
  assert.equal(messages.find((m) => m.id === offered.id).carryOn.done, true, "the button stayed after it was used");
});

// ── Bloks stopping again, while it is picking a turn up ────────────────

/** A turn cut off by a crash in a conversation too long for its model to
 * read, so whatever picks it up has it summarised first. The provider
 * holds that summary: the pickup is on its way, its engine has not heard
 * a word of it, and a test can stop Bloks right there. */
async function cutOffInALongTalk(t: { after: (fn: () => unknown) => void }, newerWords = true) {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  // the last server first, then its home (see the first test)
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const start = async () => (h = await startHarness({ HOME: home }));

  await start();
  const bot = await agentOn(h, fake.port, "Ivy");
  // a name the table of models does not know gets a small window
  await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "grok", model: "small-model" } }) });
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-REPORT" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-THE-REPORT") === 1), "the turn never started");
  if (newerWords) {
    const queued = await h.json(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "NEWER-WORDS" }) });
    assert.equal(queued.queued, true);
  }
  await h.crash();
  const file = join(home, ".bloks", `messages-${bot.threadId}.json`);
  const list = JSON.parse(readFileSync(file, "utf8"));
  const before = ["x".repeat(99_000), "two", "three", "four", "five", "six", "seven", "eight"].map((text, i) => ({
    id: `long-ago-${i}`, role: i % 2 ? "bot" : "user", kind: "text", text, at: list[0].at - 100 + i,
  }));
  writeFileSync(file, JSON.stringify([...before, ...list]));

  return {
    home,
    bot,
    fake,
    start,
    server: () => h,
    /** Bloks started again, up to where the pickup waits for its summary. */
    startPickingUp: async () => {
      fake.state.folding = "hold";
      const asked = fake.state.folds.length;
      await start();
      assert.ok(await waitFor(() => fake.state.folds.length > asked), "nothing was being picked up, so this proves nothing");
      assert.equal(fake.sent(PICKUP), 0, "the engine heard the pickup before it was ready");
    },
    /** What waits for a summary goes on without one. */
    letGo: () => {
      fake.state.folding = "fail";
      fake.state.folds.splice(0).forEach((release) => release());
    },
    offers: async () => (await messagesOf(h, bot)).filter((m) => m.kind === "notice" && m.carryOn),
  };
}
/** Long enough for a pickup nobody expects to have happened. */
const quiet = () => new Promise((r) => setTimeout(r, 1_500));
const inFlightFile = (home: string) => join(home, ".bloks", "turns-in-flight.json");
/** As though Bloks had been away overnight: too long to pick up unasked. */
const awayOvernight = (home: string) =>
  writeFileSync(inFlightFile(home), JSON.stringify(inFlight(home).map((turn) => ({ ...turn, seenAt: Date.now() - 13 * 60 * 60_000 }))));
/** The list of turns in flight takes no more writes, as on a full disk,
 * and keeps what it last had. What this returns puts it back. */
const jam = (home: string) => {
  const file = inFlightFile(home);
  renameSync(file, `${file}.kept`);
  mkdirSync(file);
  return () => {
    rmSync(file, { recursive: true, force: true });
    renameSync(`${file}.kept`, file);
  };
};

for (const how of ["crash", "stop"] as const) test(`a pickup cut off before its turn starts is made at the next start, once (${how})`, async (t) => {
  const { home, bot, fake, start, startPickingUp, letGo, offers, server } = await cutOffInALongTalk(t);
  await startPickingUp();
  // what the next start finds: the same turn, for the same person, being picked up
  assert.deepEqual(inFlight(home).map(({ laneId, requester, picking }) => ({ laneId, requester, picking })), [{ laneId: bot.threadId, requester: "owner", picking: true }]);
  await server()[how]();
  letGo();
  await quiet();
  assert.equal(fake.sent(PICKUP), 0, "the pickup went on without Bloks");

  fake.state.answerAtOnce = true;
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "the turn was lost with the pickup that never started");
  await idle(server(), bot);
  await quiet();
  assert.equal(fake.sent(PICKUP), 1, "picked up more than once");
  // the same pickup the first start would have made
  const pickup = fake.state.calls.find((c) => c.includes(PICKUP))!;
  assert.ok(pickup.includes("NEWER-WORDS"), "what was queued did not join the pickup");
  assert.equal(fake.state.calls.length, 2, "a turn of its own started beside the pickup");
  const messages = await messagesOf(server(), bot);
  assert.equal(messages.filter((m) => m.role === "user" && m.text === "WRITE-THE-REPORT").length, 1);
  assert.equal(messages.filter((m) => m.role === "bot" && m.text === "Done.").length, 1);
  assert.equal((await offers()).length, 0, "asked about a pickup it could make");
  assert.deepEqual(inFlight(home), [], "the pickup ended and left nothing behind");

  await server().crash();
  await start();
  await quiet();
  assert.equal(fake.sent(PICKUP), 1, "a later start picked the same turn up again");
});

test("a pickup Bloks keeps stopping before it starts is made, once, by the first start that gets that far", async (t) => {
  const { home, bot, fake, start, startPickingUp, letGo, offers, server } = await cutOffInALongTalk(t);
  for (let stops = 0; stops < 2; stops++) {
    await startPickingUp();
    await server().crash();
  }
  // a summary was asked for each time; the engine was handed nothing
  assert.equal(fake.state.folds.length, 2);
  assert.equal(fake.sent(PICKUP), 0);

  letGo();
  fake.state.answerAtOnce = true;
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "the turn was lost");
  await idle(server(), bot);
  await quiet();
  assert.equal(fake.sent(PICKUP), 1, "picked up more than once");
  assert.ok(fake.state.calls.find((c) => c.includes(PICKUP))!.includes("NEWER-WORDS"), "what was queued did not join the pickup");
  assert.equal((await offers()).length, 0, "asked about a pickup it could make");
  assert.deepEqual(inFlight(home), []);
});

test("Continue waits through a restart, is one pickup however often it is pressed, and is not lost to Bloks stopping before it starts", async (t) => {
  const { home, bot, fake, start, letGo, offers, server } = await cutOffInALongTalk(t, false);
  awayOvernight(home);
  await start();
  const offered = await waitFor(async () => (await offers())[0]);
  assert.ok(offered, "the turn was lost");
  assert.match(offered.text, /more than 12 hours ago/);
  await server().crash();

  // it waits through another restart, the same one, and starts nothing
  await start();
  await quiet();
  assert.deepEqual((await offers()).map((m) => [m.id, m.carryOn.done]), [[offered.id, undefined]]);
  assert.equal(fake.sent(PICKUP), 0);
  assert.equal(fake.state.folds.length, 0, "set out on a pickup nobody asked for");

  // pressed twice at once, it is one pickup
  fake.state.folding = "hold";
  const press = () => server().fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) });
  const pressed = await Promise.all([press(), press()]);
  assert.deepEqual(pressed.map((r) => r.status).sort(), [200, 409]);
  assert.ok(await waitFor(() => fake.state.folds.length > 0), "Continue did not set out on a pickup");
  // and Bloks stopping before it starts leaves what the person asked for to be done
  await server().crash();

  letGo();
  fake.state.answerAtOnce = true;
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "Continue was lost with the pickup that never started");
  await idle(server(), bot);
  await quiet();
  assert.equal(fake.sent(PICKUP), 1);
  assert.deepEqual((await offers()).map((m) => [m.id, m.carryOn.done]), [[offered.id, true]]);
  assert.equal((await press()).status, 409, "a used Continue started something");
  assert.deepEqual(inFlight(home), []);
});

test("a pickup does not begin on Bloks' way out, where nothing would remember it", { skip: process.platform === "win32" }, async (t) => {
  const { home, bot, fake, start, startPickingUp, letGo, server } = await cutOffInALongTalk(t);
  // an engine deaf to SIGTERM, which Bloks gives a moment before it kills it
  writeFileSync(
    join(home, "deaf-claude.mjs"),
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
process.on("SIGTERM", () => {});
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-deaf", model: "claude-sonnet-5" }));
writeFileSync(${JSON.stringify(join(home, "deaf.txt"))}, "here");
setTimeout(() => process.exit(0), 20_000);
`,
    { mode: 0o755 },
  );
  const config = join(home, ".bloks", "config.json");
  const saved = JSON.parse(readFileSync(config, "utf8"));
  saved.instances = { ...saved.instances, claude: { driver: "claudeAgent", config: { cli: join(home, "deaf-claude.mjs") } } };
  writeFileSync(config, JSON.stringify(saved));

  await startPickingUp();
  const { bot: deaf } = await server().json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Deaf" }) });
  await server().fetch(`/api/bots/${deaf.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }) });
  await server().fetch(`/api/bots/${deaf.id}/messages`, { method: "POST", body: JSON.stringify({ text: "take your time" }) });
  assert.ok(await waitFor(() => existsSync(join(home, "deaf.txt"))), "the engine that keeps Bloks waiting never started");
  const stopping = server().stop();
  // the summary comes back with Bloks still on its way out
  letGo();
  await stopping;
  await quiet();
  assert.equal(fake.sent(PICKUP), 0, "a pickup began that no start would know of");

  fake.state.answerAtOnce = true;
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "the turn was lost on the way out");
  await idle(server(), bot);
  await quiet();
  assert.equal(fake.sent(PICKUP), 1, "picked up more than once");
  assert.ok(fake.state.calls.find((c) => c.includes(PICKUP))!.includes("NEWER-WORDS"), "what was queued was used up on the way out");
});

test("a pickup cut off once it is written down, before its engine hears a word, is left to the person", { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  // A git that knows no repository, and that holds the look at the folder
  // a turn takes once it is written down and before its engine hears a
  // word, while it is asked to (Bloks gives that look five seconds).
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncase "$*" in *ls-files*) if [ -e "${join(home, "hold")}" ]; then : > "${join(home, "held")}"; exec /bin/sleep 8; fi;; esac\nexit 128\n`,
    { mode: 0o755 },
  );
  const start = async () => (h = await startHarness({ HOME: home, PATH: bin }));
  const offers = async () => (await messagesOf(h, bot)).filter((m) => m.kind === "notice" && m.carryOn);

  await start();
  const bot = await agentOn(h, fake.port, "Ivy");
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-REPORT" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-THE-REPORT") === 1), "the turn never started");
  await h.crash();

  writeFileSync(join(home, "hold"), "");
  await start();
  assert.ok(await waitFor(() => existsSync(join(home, "held"))), "the pickup never got as far as its look at the folder");
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(fake.sent(PICKUP), 0, "the engine heard the pickup before Bloks could be stopped");
  assert.deepEqual(inFlight(home).map(({ carriedOn, picking }) => ({ carriedOn, picking })), [{ carriedOn: true, picking: undefined }], "not yet written down");
  await h.crash();

  rmSync(join(home, "hold"));
  await start();
  const offered = await waitFor(async () => (await offers())[0]);
  assert.ok(offered, "the turn was lost");
  assert.match(offered.text, /^Ivy was cut off again when Bloks stopped/);
  await quiet();
  assert.equal(fake.sent(PICKUP), 0, "picked up again without anybody asking");
});

test("a pickup cut off in its turn is one Continue, which names the step nobody saw finish", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  fake.state.askOn = "DECIDE-SHIP";
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Kat");
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "DECIDE-SHIP" }) });
  const card = await waitFor(async () => (await messagesOf(h, bot)).find((m) => m.kind === "options" && m.card?.requestId)?.card);
  assert.ok(card, "no question card appeared");
  await h.crash();

  // picked up, and cut off before it did anything of its own
  h = await startHarness({ HOME: home });
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), "the cut-off turn was never picked up");
  await h.crash();

  h = await startHarness({ HOME: home });
  const offers = async () => (await messagesOf(h, bot)).filter((m) => m.kind === "notice" && m.carryOn);
  const offered = await waitFor(async () => (await offers())[0]);
  assert.ok(offered, "no Continue was offered");
  assert.equal(
    offered.text,
    "Kat was cut off again when Bloks stopped, while picking up from the last time, so it has not picked up on its own. " +
      "The step running when it stopped was: ask_user. Whether it finished is not known.",
  );
  await quiet();
  await h.crash();

  h = await startHarness({ HOME: home });
  await quiet();
  assert.deepEqual((await offers()).map((m) => [m.id, m.carryOn.done]), [[offered.id, undefined]], "the Continue did not wait through a restart as it was");
  assert.equal(fake.sent(PICKUP), 1, "picked up again without anybody asking");
  // the question the first turn asked is nobody's to answer now
  const answered = await h.json(`/api/bots/${bot.id}/respond`, {
    method: "POST",
    body: JSON.stringify({ requestId: card.requestId, behavior: "answer", message: "Yes" }),
  });
  assert.equal(answered.outcome, "unavailable");

  fake.state.answerAtOnce = true;
  assert.equal((await h.fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 200);
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 2), "Continue did not pick the turn up");
  assert.ok(fake.state.calls.at(-1)!.includes("The step running when it stopped was: ask_user."), "the agent was not told which step to check");
  await idle(h, bot);
  assert.deepEqual(inFlight(home), []);
});

test("only the owner's own conversation is told which step a cut-off pickup was on", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const own = await agentOn(h, fake.port, "Ivy");
  const member = await agentOn(h, fake.port, "Kat");
  const team = await agentOn(h, fake.port, "Lea");
  // a room holds two agents at least; only the one named is woken
  const other = await agentOn(h, fake.port, "Max");
  const { blok: room } = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Launch", memberIds: [member.id, other.id] }) });
  await h.fetch(`/api/bots/${own.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-REPORT" }) });
  await h.fetch(`/api/bloks/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Kat WRITE-THE-NOTES" }) });
  await h.fetch(`/api/bots/${team.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-PLAN" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-THE-REPORT") === 1 && fake.sent("WRITE-THE-NOTES") === 1 && fake.sent("WRITE-THE-PLAN") === 1), "a turn never started");
  await h.crash();
  // each a pickup cut off in its turn while a step ran
  writeFileSync(inFlightFile(home), JSON.stringify(inFlight(home).map((turn) => ({ ...turn, carriedOn: true, tool: "Bash: npm publish" }))));
  // and Lea's conversation is its team's, which others read
  const botsFile = join(home, ".bloks", "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  bots.find((b: any) => b.id === team.id).tasks.find((lane: any) => lane.id === team.threadId).team = true;
  writeFileSync(botsFile, JSON.stringify(bots, null, 2));

  h = await startHarness({ HOME: home });
  const offer = async (thread: string) =>
    (await h.json(thread === room.id ? `/api/bloks/${room.id}/messages?limit=50` : `/api/bots/${bots.find((b: any) => b.tasks.some((lane: any) => lane.id === thread)).id}/messages?thread=${thread}&limit=50`))
      .messages.find((m: any) => m.kind === "notice" && m.carryOn)?.text;
  const step = " The step running when it stopped was: Bash: npm publish. Whether it finished is not known.";
  const again = (name: string) => `${name} was cut off again when Bloks stopped, while picking up from the last time, so it has not picked up on its own.`;
  assert.equal(await waitFor(() => offer(own.threadId)), again("Ivy") + step);
  assert.equal(await waitFor(() => offer(room.id)), again("Kat"), "the room was told the step");
  assert.equal(await waitFor(() => offer(team.threadId)), again("Lea"), "the team's conversation was told the step");
  assert.equal(fake.sent(PICKUP), 0);
});

test("a pickup goes on in the engine session it was cut off in, made by the next start or pressed", { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  // A Claude Code that writes down which session each call was in, and
  // keeps a turn running when it is told to (HOLD-ON).
  const calls = join(home, "calls.jsonl");
  const cli = join(home, "claude.mjs");
  writeFileSync(
    cli,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const session = value("--resume") ?? value("--session-id");
const out = (frame) => console.log(JSON.stringify(frame));
let input = "";
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (const line of input.split(String.fromCharCode(10)).slice(0, -1)) {
    const frame = JSON.parse(line);
    if (frame.type !== "user") continue;
    process.stdin.removeAllListeners("data");
    const text = JSON.stringify(frame.message.content);
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ resumed: args.includes("--resume"), session, text }) + String.fromCharCode(10));
    out({ type: "system", subtype: "init", session_id: session, model: "claude-sonnet-5" });
    if (text.includes("HOLD-ON")) return void setTimeout(() => process.exit(0), 20_000);
    out({ type: "assistant", session_id: session, message: { id: "m1", model: "claude-sonnet-5", role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 1, output_tokens: 1 } } });
    return out({ type: "result", subtype: "success", is_error: false, num_turns: 1, duration_api_ms: 1, total_cost_usd: 0, session_id: session, result: "Done." });
  }
});
`,
    { mode: 0o755 },
  );
  mkdirSync(join(home, ".bloks"), { recursive: true });
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli, permissionMode: "bypassPermissions" } } } }));
  const said = (): Array<{ resumed: boolean; session?: string; text: string }> =>
    existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const asked = (words: string) => said().filter((call) => call.text.includes(words));
  const start = async () => (h = await startHarness({ HOME: home }));

  await start();
  const { bot } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Ivy" }) });
  await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }) });
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "HOLD-ON while you write the report" }) });
  assert.ok(await waitFor(() => asked("HOLD-ON").length === 1), "the turn never started");
  const session = asked("HOLD-ON")[0].session;
  assert.ok(session, "the engine was given no session");
  await h.crash();

  // left as a start that got no further than setting out on it leaves it
  writeFileSync(inFlightFile(home), JSON.stringify(inFlight(home).map((turn) => ({ ...turn, picking: true }))));
  await start();
  assert.ok(await waitFor(() => asked(PICKUP).length === 1), "the pickup was not made");
  await idle(h, bot);
  assert.deepEqual(asked(PICKUP).map(({ resumed, session }) => ({ resumed, session })), [{ resumed: true, session }], "picked up in another session");

  // and pressed, after too long away
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "HOLD-ON while you write more" }) });
  assert.ok(await waitFor(() => asked("HOLD-ON").length === 2), "the turn never started");
  await h.crash();
  awayOvernight(home);
  await start();
  const offered = await waitFor(async () => (await messagesOf(h, bot)).find((m) => m.kind === "notice" && m.carryOn && !m.carryOn.done));
  assert.ok(offered, "no Continue was offered");
  assert.equal((await h.fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 200);
  assert.ok(await waitFor(() => asked(PICKUP).length === 2), "Continue did not pick the turn up");
  await idle(h, bot);
  assert.deepEqual(said().map((call) => call.session), said().map(() => session), "a turn of this conversation went on in another session");
  assert.deepEqual(inFlight(home), []);
});

for (const by of ["Stop", "the wheel", "an archive"] as const) for (const then of ["goes on", "crashes"] as const) {
  test(`a pickup stopped before its turn starts stays stopped (${by}, and Bloks ${then})`, async (t) => {
    const { home, bot, fake, start, startPickingUp, letGo, offers, server } = await cutOffInALongTalk(t);
    await startPickingUp();
    const said =
      by === "an archive"
        ? await server().fetch(`/api/bots/${bot.id}`, { method: "DELETE" })
        : await server().fetch(`/api/bots/${bot.id}/${by === "Stop" ? "interrupt" : "wheel"}`, { method: "POST", body: JSON.stringify({}) });
    assert.equal(said.status, 200);
    fake.state.answerAtOnce = true;
    if (then === "crashes") await server().crash();
    letGo();
    if (then === "crashes") await start();
    await quiet();
    assert.equal(fake.sent(PICKUP), 0, "a pickup somebody stopped went on");
    assert.equal((await offers()).length, 0);
    assert.equal(inFlight(home).filter((turn) => turn.carriedOn || turn.picking).length, 0, "still waiting to be picked up");
    // turned away by the wheel or the archive, it says so where it was cut off
    if (by !== "Stop" && then === "goes on") {
      const why = by === "the wheel" ? /Hand the wheel back to let it work/ : /is archived\. Restore it to give it work/;
      assert.ok((await messagesOf(server(), bot)).some((m) => m.kind === "notice" && why.test(m.text)), "nobody was told why it did not pick up");
    }
  });
}

test("taking the wheel cannot succeed while a pending pickup's stop cannot be saved", async (t) => {
  const { home, bot, fake, start, startPickingUp, letGo, server } = await cutOffInALongTalk(t, false);
  await startPickingUp();
  const unjam = jam(home);
  const wheel = `/api/bots/${bot.id}/wheel`;
  assert.equal((await server().fetch(wheel, { method: "POST", body: "{}" })).status, 500);
  assert.equal((await server().json(wheel)).hold, null, "a failed stop left the wheel held and made a retry look successful");
  unjam();
  assert.equal((await server().fetch(wheel, { method: "POST", body: "{}" })).status, 200);
  assert.equal(inFlight(home)[0].stopped, true);
  await server().crash();
  letGo();
  fake.state.answerAtOnce = true;
  await start();
  await quiet();
  assert.equal(fake.sent(PICKUP), 0, "the acknowledged stop was picked up after restart");
  assert.deepEqual(inFlight(home), []);
});

/** An agent cut off by a crash, with its engine paused for an hour, which
 * a restart does not end. */
async function cutOffWhilePaused(t: { after: (fn: () => unknown) => void }, newerWords = false) {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-REPORT" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-THE-REPORT") === 1), "the turn never started");
  if (newerWords) assert.equal((await h.json(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "NEWER-WORDS" }) })).queued, true);
  // what runs goes on through a pause
  const { pause } = await h.json("/api/engine-pauses", { method: "POST", body: JSON.stringify({ what: { instanceId: "grok" }, agents: [bot.id], minutes: 60 }) });
  await h.crash();

  fake.state.answerAtOnce = true;
  h = await startHarness({ HOME: home });
  const offers = async () => (await messagesOf(h, bot)).filter((m) => m.kind === "notice" && m.carryOn);
  const offered = await waitFor(async () => (await offers())[0]);
  assert.ok(offered, "the turn was turned away and nobody was told");
  assert.match(offered.text, /^Ivy could not pick up where it left off: .*paused/);
  assert.equal(fake.sent(PICKUP), 0);
  return { home, bot, fake, offers, server: () => h, unpause: () => h.fetch(`/api/engine-pauses/${pause.id}`, { method: "DELETE" }) };
}

test("a pickup whose engine is paused says so and waits for the person", async (t) => {
  const { home, bot, fake, offers, server, unpause } = await cutOffWhilePaused(t);
  // nothing of it holds up a restart
  assert.equal((await server().json("/api/maintenance/drain", { method: "POST", body: JSON.stringify({ seconds: 60 }) })).idle, true);
  await server().fetch("/api/maintenance/drain", { method: "DELETE" });

  // pressed too early, it is offered again, and the first one is used up
  const press = async () => server().fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: (await offers()).at(-1).id }) });
  assert.equal((await press()).status, 200);
  assert.ok(await waitFor(async () => (await offers()).length === 2), "Continue was used up by a pause");
  assert.deepEqual((await offers()).map((m) => Boolean(m.carryOn.done)), [true, false]);
  const first = (await offers())[0];
  assert.equal((await server().fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: first.id }) })).status, 409, "an old Continue took up the new one");

  await unpause();
  assert.equal((await press()).status, 200);
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), "Continue did not pick the turn up");
  await idle(server(), bot);
  assert.deepEqual((await offers()).map((m) => Boolean(m.carryOn.done)), [true, true]);
  assert.deepEqual(inFlight(home), []);
});

test("malformed and stale Continue presses do not consume the offered pickup", async (t) => {
  const { home, bot, fake, offers, server, unpause } = await cutOffWhilePaused(t);
  const offered = (await offers())[0];
  const route = `/api/threads/${bot.threadId}/carry-on`;
  for (const body of ["{", "null", "[]", "42", '"x"', '{"noticeId":null}', '{"noticeId":3}', '{"noticeId":[]}', '{"noticeId":{}}']) {
    const response = await server().fetch(route, { method: "POST", body });
    assert.equal(response.status, 400, `accepted malformed body ${body}`);
    assert.equal(inFlight(home)[0].waiting.noticeId, offered.id);
    assert.equal((await offers())[0].carryOn.done, undefined);
  }
  assert.equal((await server().fetch(route, { method: "POST", body: JSON.stringify({ noticeId: "older-notice" }) })).status, 409);
  assert.equal(inFlight(home)[0].waiting.noticeId, offered.id);
  assert.equal(fake.sent(PICKUP), 0);
  await unpause();
  // Older clients send an empty request, which must continue to work.
  assert.equal((await server().fetch(route, { method: "POST" })).status, 200);
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1));
  await idle(server(), bot);
  assert.equal((await server().fetch(route, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 409);
});

test("a closed conversation cannot continue in a sibling lane, before or after restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const { bot: withLane } = await h.json(`/api/bots/${bot.id}/tasks`, { method: "POST", body: JSON.stringify({ title: "Other conversation" }) });
  const laneId = withLane.tasks.find((lane: any) => lane.title === "Other conversation").id as string;
  const lane = { id: bot.id, threadId: laneId };
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ taskId: laneId, text: "WRITE-IN-OTHER" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-IN-OTHER") === 1));
  await h.crash();
  awayOvernight(home);
  h = await startHarness({ HOME: home });
  const offered = await waitFor(async () => (await messagesOf(h, lane)).find((m) => m.carryOn && !m.carryOn.done));
  assert.ok(offered);
  const siblingBefore = await messagesOf(h, bot);
  assert.equal((await h.fetch(`/api/bots/${bot.id}/tasks/${laneId}`, { method: "DELETE" })).status, 200);
  const press = () => h.fetch(`/api/threads/${laneId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) });
  assert.equal((await press()).status, 409);
  await h.crash();
  fake.state.answerAtOnce = true;
  h = await startHarness({ HOME: home });
  assert.equal((await press()).status, 409);
  await quiet();
  assert.equal(fake.sent(PICKUP), 0);
  assert.deepEqual(await messagesOf(h, bot), siblingBefore, "the pickup changed a sibling conversation");
});

for (const when of ["pending", "waiting", "unshared"] as const) test(`a replaced shared-room lane cannot receive its old pickup (${when})`, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const other = await agentOn(h, fake.port, "Ari");
  const { bot: withLane } = await h.json(`/api/bots/${bot.id}/tasks`, { method: "POST", body: JSON.stringify({ title: "Replacement" }) });
  const sibling = { id: bot.id, threadId: withLane.tasks.find((lane: any) => lane.title === "Replacement").id as string };
  const before = await messagesOf(h, sibling);
  const { blok } = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Launch", memberIds: [bot.id, other.id] }) });
  await h.stop();
  const roomsFile = join(home, ".bloks", "bloks.json");
  const rooms = JSON.parse(readFileSync(roomsFile, "utf8"));
  rooms.find((r: any) => r.id === blok.id).sharing = { since: 0, history: "all", tools: "conversation", spendCap: 10, collaboratorsInvite: false, activityDetail: false };
  writeFileSync(roomsFile, JSON.stringify(rooms));
  h = await startHarness({ HOME: home });
  await h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Ivy ORIGINAL-WORK" }) });
  assert.ok(await waitFor(() => fake.sent("ORIGINAL-WORK") === 1), h.logs());
  await h.crash();
  const original = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.ok(original && original.roomId === blok.id && original.laneId !== sibling.threadId);
  let offered: any;
  if (when === "waiting") {
    awayOvernight(home);
    h = await startHarness({ HOME: home });
    offered = await waitFor(async () => (await h.json(`/api/bloks/${blok.id}/messages?limit=500`)).messages.find((m: any) => m.carryOn && !m.carryOn.done));
    assert.ok(offered);
    await h.crash();
  }
  // The room now names another lane for this agent, without deleting the
  // old lane. It must not inherit the old lane's session or choice.
  const changed = JSON.parse(readFileSync(roomsFile, "utf8"));
  if (when === "unshared") delete changed.find((r: any) => r.id === blok.id).sharing;
  else changed.find((r: any) => r.id === blok.id).lanes[bot.id] = sibling.threadId;
  writeFileSync(roomsFile, JSON.stringify(changed));
  fake.state.answerAtOnce = true;
  h = await startHarness({ HOME: home });
  if (offered) assert.equal((await h.fetch(`/api/threads/${original.laneId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 409);
  await quiet();
  assert.equal(fake.sent(PICKUP), 0);
  assert.deepEqual(await messagesOf(h, sibling), before);
  assert.deepEqual(inFlight(home), []);
  await h.crash();
  h = await startHarness({ HOME: home });
  if (offered) assert.equal((await h.fetch(`/api/threads/${original.laneId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 409);
  assert.equal(fake.sent(PICKUP), 0);
});

test("a shared pickup whose room is unshared during preparation does not start", { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(join(home, ".bloks"), { recursive: true });
  const cli = join(home, "claude.mjs");
  const calls = join(home, "calls.jsonl");
  writeFileSync(cli, `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
process.stdin.once("data", chunk => {
  appendFileSync(${JSON.stringify(calls)}, String(chunk) + "\\n");
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "room-session", model: "claude-sonnet-5" }));
  setTimeout(() => process.exit(0), 20_000);
});\n`, { mode: 0o755 });
  const configFile = join(home, ".bloks", "config.json");
  writeFileSync(configFile, JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli } } } }));
  h = await startHarness({ HOME: home });
  const { bot } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Ivy" }) });
  const { bot: other } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Ari" }) });
  await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }) });
  const { blok } = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Launch", memberIds: [bot.id, other.id] }) });
  await h.stop();
  const roomsFile = join(home, ".bloks", "bloks.json");
  const rooms = JSON.parse(readFileSync(roomsFile, "utf8"));
  rooms.find((r: any) => r.id === blok.id).sharing = { since: 0, history: "all", tools: "conversation", spendCap: 10, collaboratorsInvite: false, activityDetail: false };
  writeFileSync(roomsFile, JSON.stringify(rooms));
  h = await startHarness({ HOME: home });
  await h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Ivy ORIGINAL-WORK" }) });
  assert.ok(await waitFor(() => existsSync(calls) && readFileSync(calls, "utf8").includes("ORIGINAL-WORK")), h.logs());
  await h.crash();
  const original = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.ok(original?.roomId === blok.id);
  // Shared room turns do not fold a lane transcript. Hold the real plan
  // lookup they make when the owner's tools are enabled instead.
  const changed = JSON.parse(readFileSync(roomsFile, "utf8"));
  changed.find((r: any) => r.id === blok.id).sharing.ownerTools = { browser: true };
  writeFileSync(roomsFile, JSON.stringify(changed));
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.relay = { enabled: true, url: "http://127.0.0.1:9", agentToken: "fixture-relay" };
  writeFileSync(configFile, JSON.stringify(config));
  const hold = join(home, "hold-plan.mjs");
  const reached = join(home, "plan-held");
  const release = join(home, "plan-release");
  const relay = new URL("../server/relay-link.ts", import.meta.url).href;
  writeFileSync(hold, `import fs from "node:fs"; import { RelayLink } from ${JSON.stringify(relay)};
RelayLink.prototype.planDetail = async function () {
  fs.writeFileSync(${JSON.stringify(reached)}, "yes");
  while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(r => setTimeout(r, 25));
  return { plan: "team", sharedRoom: true };
};\n`);
  h = await startHarness({ HOME: home, NODE_OPTIONS: `--import=${pathToFileURL(hold).href}` });
  assert.ok(await waitFor(() => existsSync(reached)), "the pickup did not wait on the plan lookup");
  assert.ok(inFlight(home).some((turn) => turn.laneId === original.laneId && turn.picking));
  assert.equal((await h.fetch(`/api/bloks/${blok.id}/share`, { method: "DELETE" })).status, 200);
  writeFileSync(release, "yes");
  assert.ok(await waitFor(() => !inFlight(home).some((turn) => turn.laneId === original.laneId)), "the invalid pickup was not settled");
  assert.ok(!readFileSync(calls, "utf8").includes(PICKUP), "the old shared lane started after its room changed");
  await h.crash();
  h = await startHarness({ HOME: home });
  await quiet();
  assert.ok(!readFileSync(calls, "utf8").includes(PICKUP));
});

for (const failure of ["notice", "cleanup"] as const) test(`a room cap refusal survives a failed ${failure} write without replay`, { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const other = await agentOn(h, fake.port, "Ari");
  const { blok } = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Launch", memberIds: [bot.id, other.id] }) });
  await h.stop();
  const roomsFile = join(home, ".bloks", "bloks.json");
  const rooms = JSON.parse(readFileSync(roomsFile, "utf8"));
  const room = rooms.find((r: any) => r.id === blok.id);
  room.sharing = { since: 0, history: "all", tools: "conversation", spendCap: 10, collaboratorsInvite: false, activityDetail: false };
  writeFileSync(roomsFile, JSON.stringify(rooms));
  h = await startHarness({ HOME: home });
  await h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Ivy WRITE-THE-REPORT" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-THE-REPORT") === 1), h.logs());
  await h.crash();
  const pending = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.ok(pending?.roomId === blok.id);

  // The next pickup is refused by the actual room cap. Fail the second
  // list rename first (the decision), then the third (cleanup after the
  // decision). In each run the pickup is the first list rename.
  const changed = JSON.parse(readFileSync(roomsFile, "utf8"));
  changed.find((r: any) => r.id === blok.id).sharing.spend = { month: spendMonth(), total: 10, byPerson: { owner: 10 } };
  writeFileSync(roomsFile, JSON.stringify(changed));
  const fault = join(home, "fail-cleanup.mjs");
  const hit = join(home, "cleanup-failed");
  writeFileSync(fault, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const real = fs.renameSync; let count = 0; const failAt = Number(process.env.QA100_FAIL_RENAME);
fs.renameSync = (from, to) => {
  const list = String(to).endsWith("turns-in-flight.json");
  if ((list && ++count >= failAt) || (process.env.QA100_FAIL_NOTICE === "1" && count >= 2 && String(to).endsWith(${JSON.stringify(`messages-${blok.id}.json`)}))) {
    fs.writeFileSync(${JSON.stringify(hit)}, "hit"); throw Object.assign(new Error("synthetic failure"), { code: "EIO" });
  }
  return real(from, to);
};
syncBuiltinESMExports();\n`);
  h = await startHarness({ HOME: home, NODE_OPTIONS: `--import=${fault}`, QA100_FAIL_RENAME: "2" });
  const readRoom = async () => (await h.json(`/api/bloks/${blok.id}/messages?limit=500`)).messages as any[];
  assert.ok(await waitFor(() => existsSync(hit)), "the decision fault was not reached");
  assert.ok(await waitFor(() => h.logs().includes("a pickup that did not begin was left for the next start")), h.logs());
  assert.equal((await readRoom()).filter((m) => /has used its .* for this month/.test(m.text ?? "")).length, 0, "a refusal was shown before it was saved");
  assert.equal(inFlight(home).find((turn) => turn.botId === bot.id).refused, undefined);
  assert.equal(fake.sent(PICKUP), 0);
  await h.crash();
  rmSync(hit, { force: true });

  // Now the decision succeeds. Fail either its durable notice or the
  // list cleanup that follows the visible notice.
  h = await startHarness({ HOME: home, NODE_OPTIONS: `--import=${fault}`, QA100_FAIL_RENAME: failure === "cleanup" ? "3" : "999", QA100_FAIL_NOTICE: failure === "notice" ? "1" : "0" });
  assert.ok(await waitFor(() => existsSync(hit)), `the ${failure} fault was not reached`);
  const decided = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.ok(decided?.refused);
  const notices = (await readRoom()).filter((m) => m.id === decided.refused.noticeId);
  assert.equal(notices.length, failure === "notice" ? 0 : 1);
  const refusal = notices[0] ?? { id: decided.refused.noticeId, role: "bot", kind: "notice", text: decided.refused.text, at: Date.now() };
  assert.equal(fake.sent(PICKUP), 0);
  await h.crash();

  // Simulate losing that row after the phone could have heard it. An
  // unrelated identical notice is not evidence of this claim's notice.
  const file = join(home, ".bloks", `messages-${blok.id}.json`);
  const messages = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify([...messages.filter((m: any) => m.id !== refusal.id), { ...refusal, id: "unrelated-identical" }]));
  const cleared = JSON.parse(readFileSync(roomsFile, "utf8"));
  cleared.find((r: any) => r.id === blok.id).sharing.spend.total = 0;
  writeFileSync(roomsFile, JSON.stringify(cleared));
  fake.state.answerAtOnce = true;
  h = await startHarness({ HOME: home });
  assert.ok(await waitFor(async () => (await readRoom()).some((m) => m.id === refusal.id)), h.logs());
  const restored = (await readRoom()).filter((m) => m.text === refusal.text);
  assert.deepEqual(restored.map((m) => m.id).sort(), [refusal.id, "unrelated-identical"].sort());
  assert.equal(restored.find((m) => m.id === refusal.id).event, undefined, "recovery repeated the linked-channel event");
  assert.equal(fake.sent(PICKUP), 0, "the refused work ran after its cap was cleared");
  await h.crash();
  h = await startHarness({ HOME: home });
  await quiet();
  assert.equal(fake.sent(PICKUP), 0);
  assert.equal((await readRoom()).filter((m) => m.id === refusal.id).length, 1);
  assert.deepEqual(inFlight(home), []);
});

test("a terminal room refusal is fenced before the phone callback and is never sent twice", { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  const calls: Array<{ text: string; journal: any[] }> = [];
  const telegram = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const method = req.url?.split("/").pop();
      res.setHeader("content-type", "application/json");
      const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
      if (method === "getUpdates") return void setTimeout(() => reply([]), 50);
      if (method === "getMe") return reply({ id: 12345, is_bot: true, username: "PlanningBot" });
      if (method === "sendMessage") {
        calls.push({ text: String(body.text ?? ""), journal: inFlight(home) });
        return reply({ message_id: calls.length });
      }
      reply(true);
    });
  });
  await new Promise<void>((resolve) => telegram.listen(0, "127.0.0.1", resolve));
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    telegram.closeAllConnections();
    telegram.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const other = await agentOn(h, fake.port, "Ari");
  const { blok } = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Launch", memberIds: [bot.id, other.id] }) });
  await h.stop();
  const roomsFile = join(home, ".bloks", "bloks.json");
  const rooms = JSON.parse(readFileSync(roomsFile, "utf8"));
  rooms.find((r: any) => r.id === blok.id).sharing = { since: 0, history: "all", tools: "conversation", spendCap: 10, collaboratorsInvite: false, activityDetail: false };
  writeFileSync(roomsFile, JSON.stringify(rooms));
  h = await startHarness({ HOME: home });
  await h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Ivy ORIGINAL-WORK" }) });
  assert.ok(await waitFor(() => fake.sent("ORIGINAL-WORK") === 1), h.logs());
  await h.crash();
  const pending = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.ok(pending?.roomId === blok.id);
  const capped = JSON.parse(readFileSync(roomsFile, "utf8"));
  capped.find((r: any) => r.id === blok.id).sharing.spend = { month: spendMonth(), total: 10, byPerson: { owner: 10 } };
  writeFileSync(roomsFile, JSON.stringify(capped));
  // A retained bound return, as a queued phone request has after its
  // consuming turn began. All ids and the Telegram token are synthetic.
  const configFile = join(home, ".bloks", "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.telegram = { version: 2, bots: { [bot.id]: { token: "12345:TEST_ONLY_TOKEN", enabled: true, generation: "fixture-generation", ownerUserId: 10101, ownerChatId: 10101, chatIds: [10101], offset: 0, people: {} } } };
  writeFileSync(configFile, JSON.stringify(config));
  const laneFile = join(home, ".bloks", `messages-${pending.laneId}.json`);
  const lane = existsSync(laneFile) ? JSON.parse(readFileSync(laneFile, "utf8")) : [];
  lane.push({ id: "phone-fixture", at: Date.now(), role: "user", kind: "text", text: "A queued phone request", telegramReply: { chatId: 10101, botId: bot.id, generation: "fixture-generation", state: "bound" } });
  writeFileSync(laneFile, JSON.stringify(lane));
  const fault = join(home, "phone-fault.mjs");
  const hit = join(home, "phone-fault-hit");
  writeFileSync(fault, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const real = fs.renameSync; let count = 0; const failAt = Number(process.env.QA100_FAIL_RENAME);
fs.renameSync = (from, to) => {
  if (String(to).endsWith("turns-in-flight.json") && ++count >= failAt) {
    fs.writeFileSync(${JSON.stringify(hit)}, "hit"); throw Object.assign(new Error("synthetic failure"), { code: "EIO" });
  }
  return real(from, to);
}; syncBuiltinESMExports();\n`);
  const telegramFetch = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const stub = `http://127.0.0.1:${(telegram.address() as { port: number }).port}`;
  const env = { HOME: home, BLOKS_TEST_TELEGRAM_URL: stub, NODE_OPTIONS: `--import=${telegramFetch} --import=${pathToFileURL(fault).href}` };
  const failureCalls = () => calls.filter((call) => call.text.startsWith("Could not answer:"));
  h = await startHarness({ ...env, QA100_FAIL_RENAME: "2" });
  assert.ok(await waitFor(() => existsSync(hit)), "the first decision write did not fail");
  assert.ok(await waitFor(() => h.logs().includes("a pickup that did not begin was left for the next start")));
  await quiet();
  assert.equal(failureCalls().length, 0, "the phone was told a refusal that was not fenced");
  await h.crash();
  rmSync(hit, { force: true });

  // Let the terminal decision and notice reach disk, then fail cleanup.
  h = await startHarness({ ...env, QA100_FAIL_RENAME: "3" });
  assert.ok(await waitFor(() => failureCalls().length === 1), "the bound phone return did not receive the refusal");
  const sent = failureCalls()[0];
  assert.ok(sent.journal.some((turn) => turn.laneId === pending.laneId && turn.refused), "the phone callback ran before the decision was durable");
  assert.ok(await waitFor(() => JSON.parse(readFileSync(laneFile, "utf8")).find((m: any) => m.id === "phone-fixture")?.telegramReply?.state === "sent"), "the phone receipt was not recorded");
  assert.ok(await waitFor(() => existsSync(hit)), "the cleanup failure was not reached");
  const refused = inFlight(home).find((turn) => turn.laneId === pending.laneId).refused;
  await h.crash();
  const roomFile = join(home, ".bloks", `messages-${blok.id}.json`);
  const roomMessages = JSON.parse(readFileSync(roomFile, "utf8"));
  writeFileSync(roomFile, JSON.stringify(roomMessages.filter((m: any) => m.id !== refused.noticeId)));
  const clear = JSON.parse(readFileSync(roomsFile, "utf8"));
  clear.find((r: any) => r.id === blok.id).sharing.spend.total = 0;
  writeFileSync(roomsFile, JSON.stringify(clear));
  fake.state.answerAtOnce = true;
  h = await startHarness({ HOME: home, BLOKS_TEST_TELEGRAM_URL: stub, NODE_OPTIONS: `--import=${telegramFetch}` });
  const messages = async () => (await h.json(`/api/bloks/${blok.id}/messages?limit=500`)).messages as any[];
  assert.ok(await waitFor(async () => (await messages()).some((m) => m.id === refused.noticeId)), "the missing local refusal was not restored");
  await quiet();
  assert.equal(failureCalls().length, 1, "recovering the missing notice sent the phone refusal twice");
  assert.equal(fake.sent(PICKUP), 0, "the refused work ran after the cap was cleared");
});

test("an interrupted turn can finish on its original engine after its spending limit, while fresh work is refused", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const other = await agentOn(h, fake.port, "Ari");
  assert.equal((await h.fetch("/api/spend-limits/grok", { method: "PUT", body: JSON.stringify({ usd: 1 }) })).status, 200);
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "ORIGINAL-WORK" }) });
  assert.ok(await waitFor(() => fake.sent("ORIGINAL-WORK") === 1));
  await h.crash();
  const date = new Date();
  const day = `${spendMonth(date)}-${String(date.getDate()).padStart(2, "0")}`;
  // A retained, priced fixture bucket crosses the limit while the work
  // is interrupted. There is no alternate provider configured.
  writeFileSync(join(home, ".bloks", "usage.json"), JSON.stringify([{ date: day, botId: bot.id, provider: "grok", turns: 1, input: 100, output: 20, cost: 1.5, costKnown: true }]));
  fake.state.answerAtOnce = true;
  h = await startHarness({ HOME: home });
  const row = (await h.json("/api/spend-limits")).limits.find((limit: any) => limit.instanceId === "grok");
  assert.equal(row.reached, true, "the fixture did not actually reach the engine limit");
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), "the interrupted work did not retain its exemption");
  await idle(h, bot);
  const fresh = await h.fetch(`/api/bots/${other.id}/messages`, { method: "POST", body: JSON.stringify({ text: "NEW-WORK" }) });
  assert.equal(fresh.status, 409);
  assert.match((await fresh.json()).error, /spending limit/);
  assert.equal(fake.sent("NEW-WORK"), 0, "the control was admitted despite the same limit");
  await h.crash();
  h = await startHarness({ HOME: home });
  await quiet();
  assert.equal(fake.sent(PICKUP), 1);
});

test("a member's interrupted turn keeps its requester and exemption, and its Continue does not expose the step", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  mkdirSync(join(home, ".bloks"), { recursive: true });
  const licence = await teamPlan();
  const fake = await fakeProvider(t);
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ remote: { enabled: true }, profile: { name: "Casey" }, ...licence.config }));
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    licence.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const start = async () => (h = await startHarness({ HOME: home, ...licence.env }));
  await start();
  const bot = await agentOn(h, fake.port, "Ivy");
  const made = await h.json("/api/workspace/invites", { method: "POST", body: JSON.stringify({ role: "member", name: "Sam" }) });
  assert.ok(made.invite, JSON.stringify(made));
  const client = new JoinClient(() => "http://127.0.0.1:9");
  const found = await client.lookup(`${made.invite.link}~${new URL(h.url).host}`) as any;
  assert.ok(found.ok);
  assert.equal((await client.claim(found.session, { name: "Sam" }) as any).status, "waiting");
  assert.equal((await h.fetch(`/api/workspace/requests/${made.invite.id}/approve`, { method: "POST" })).status, 200);
  const joined = await client.status(found.session) as any;
  assert.equal(joined.status, "approved");
  const member = joined.credentials as { deviceToken: string; personId: string };
  const path = `/api/member/agents/${bot.id}/private/messages`;
  const asMember = (method = "GET", body?: unknown) => h.fetchRemote(path, { method, token: member.deviceToken, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await asMember("POST", { text: "MEMBER-ORIGINAL" })).status, 202);
  assert.ok(await waitFor(() => fake.sent("MEMBER-ORIGINAL") === 1), h.logs());
  const original = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.equal(original.requester, member.personId);
  assert.equal((await h.fetch(`/api/workspace/members/${member.personId}`, { method: "PATCH", body: JSON.stringify({ limits: { monthlyUsd: 0 } }) })).status, 200);
  await h.crash();
  const turns = inFlight(home);
  turns.find((turn) => turn.botId === bot.id).tool = "PRIVATE-STEP-FIXTURE";
  writeFileSync(inFlightFile(home), JSON.stringify(turns));
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), "the member's interrupted work did not retain its exemption");
  const continued = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.equal(continued.requester, member.personId);
  assert.equal(continued.laneId, original.laneId);
  const fresh = await asMember("POST", { text: "MEMBER-NEW" });
  assert.equal(fresh.status, 402);
  assert.match(fresh.body.error, /monthly limit/);
  assert.equal(fake.sent("MEMBER-NEW"), 0);
  // A second interruption asks in the member's lane without naming the
  // owner's private tool detail. The original requester remains recorded.
  await h.crash();
  await start();
  const offered = await waitFor(async () => (await asMember()).body.messages.find((m: any) => /was cut off again when Bloks stopped/.test(m.text ?? "")));
  assert.ok(offered);
  assert.ok(!String(offered.text).includes("PRIVATE-STEP-FIXTURE"));
  assert.equal(offered.carryOn, undefined, "the existing member view does not expose the owner's Continue control");
  assert.equal((await h.fetch(`/api/bots/${bot.id}/messages?thread=${original.laneId}`)).status, 404, "the owner's ordinary view unexpectedly exposes the private lane");
  assert.equal(inFlight(home).find((turn) => turn.botId === bot.id).requester, member.personId);
  const waiting = inFlight(home).find((turn) => turn.botId === bot.id).waiting;
  assert.ok(waiting);
  await h.crash();
  await start();
  assert.equal(inFlight(home).find((turn) => turn.botId === bot.id).waiting.noticeId, waiting.noticeId);
  assert.equal((await asMember()).body.messages.filter((m: any) => m.id === offered.id).length, 1);
  assert.equal((await h.fetch(`/api/bots/${bot.id}/messages?thread=${original.laneId}`)).status, 404);
  assert.equal(fake.sent(PICKUP), 1);
});

test("a team member's pickup keeps another member's queued words in their own turn", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  mkdirSync(join(home, ".bloks"), { recursive: true });
  const licence = await teamPlan();
  const fake = await fakeProvider(t);
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ remote: { enabled: true }, profile: { name: "Casey" }, ...licence.config }));
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    licence.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const start = async () => (h = await startHarness({ HOME: home, ...licence.env }));
  await start();
  const bot = await agentOn(h, fake.port, "Ivy");
  const joinAs = async (name: string) => {
    const made = await h.json("/api/workspace/invites", { method: "POST", body: JSON.stringify({ role: "member", name }) });
    assert.ok(made.invite, JSON.stringify(made));
    const client = new JoinClient(() => "http://127.0.0.1:9");
    const found = await client.lookup(`${made.invite.link}~${new URL(h.url).host}`) as any;
    assert.ok(found.ok);
    assert.equal((await client.claim(found.session, { name }) as any).status, "waiting");
    assert.equal((await h.fetch(`/api/workspace/requests/${made.invite.id}/approve`, { method: "POST" })).status, 200);
    return (await client.status(found.session) as any).credentials as { deviceToken: string; personId: string };
  };
  const sam = await joinAs("Sam");
  const ana = await joinAs("Ana");
  const path = `/api/member/agents/${bot.id}/team/messages`;
  const as = (who: typeof sam, method = "GET", body?: unknown) => h.fetchRemote(path, { method, token: who.deviceToken, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await as(sam, "POST", { text: "SAM-ORIGINAL" })).status, 202);
  assert.ok(await waitFor(() => fake.sent("SAM-ORIGINAL") === 1), h.logs());
  assert.equal((await as(ana, "POST", { text: "ANA-WAITS" })).status, 202);
  assert.ok(await waitFor(async () => (await as(ana)).body.messages.some((m: any) => m.text === "ANA-WAITS" && m.queued)));
  const original = inFlight(home).find((turn) => turn.botId === bot.id);
  assert.equal(original.requester, sam.personId);
  await h.crash();
  const turns = inFlight(home);
  turns.find((turn) => turn.botId === bot.id).tool = "PRIVATE-STEP-FIXTURE";
  writeFileSync(inFlightFile(home), JSON.stringify(turns));
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), h.logs());
  const pickup = fake.state.calls.find((call) => call.includes(PICKUP))!;
  assert.ok(!pickup.includes("ANA-WAITS"), "another member's words entered Sam's pickup");
  assert.equal(inFlight(home).find((turn) => turn.botId === bot.id).requester, sam.personId);
  const memberView = (await as(ana)).body.messages as any[];
  assert.ok(memberView.filter((m) => m.kind === "notice").every((m) => !String(m.text).includes("PRIVATE-STEP-FIXTURE")));
  fake.state.held.splice(0).forEach((release) => release());
  assert.ok(await waitFor(() => fake.sent("ANA-WAITS") === 1), "Ana's words did not get their own turn");
  assert.equal(inFlight(home).find((turn) => turn.botId === bot.id).requester, ana.personId);
  fake.state.answerAtOnce = true;
  fake.state.held.splice(0).forEach((release) => release());
  await idle(h, bot);
  assert.equal(fake.sent("ANA-WAITS"), 1);
});

for (const fault of ["none", "decision", "notice", "cleanup"] as const) test(`a room rate refusal settles safely across restart (${fault})`, { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const other = await agentOn(h, fake.port, "Ari");
  const { blok } = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Launch", memberIds: [bot.id, other.id] }) });
  await h.stop();
  const roomsFile = join(home, ".bloks", "bloks.json");
  const rooms = JSON.parse(readFileSync(roomsFile, "utf8"));
  rooms.find((r: any) => r.id === blok.id).sharing = { since: 0, history: "all", tools: "conversation", spendCap: 10, collaboratorsInvite: false, activityDetail: false };
  writeFileSync(roomsFile, JSON.stringify(rooms));
  h = await startHarness({ HOME: home });
  await h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Ivy ORIGINAL-WORK" }) });
  assert.ok(await waitFor(() => fake.sent("ORIGINAL-WORK") === 1), h.logs());
  await h.crash();
  awayOvernight(home);
  fake.state.answerAtOnce = true;
  const preload = join(home, "rate-fault.mjs");
  const armed = join(home, "rate-fault-armed");
  const hit = join(home, "rate-fault-hit");
  writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const real = fs.renameSync; let count = 0;
fs.renameSync = (from, to) => {
  if (fs.existsSync(${JSON.stringify(armed)})) {
    const list = String(to).endsWith("turns-in-flight.json");
    if (list) count++;
    const failAt = ${fault === "decision" ? 2 : fault === "cleanup" ? 3 : 999};
    if ((list && count >= failAt) || (${fault === "notice"} && count >= 2 && String(to).endsWith(${JSON.stringify(`messages-${blok.id}.json`)}))) {
      fs.writeFileSync(${JSON.stringify(hit)}, "hit"); throw Object.assign(new Error("synthetic failure"), { code: "EIO" });
    }
  }
  return real(from, to);
};
syncBuiltinESMExports();\n`);
  h = await startHarness({ HOME: home, NODE_OPTIONS: `--import=${preload}` });
  const readRoom = async () => (await h.json(`/api/bloks/${blok.id}/messages?limit=500`)).messages as any[];
  const offered = await waitFor(async () => (await readRoom()).find((m) => m.carryOn && !m.carryOn.done));
  assert.ok(offered, h.logs());
  // Fill the real per-room brake through a different member's lane.
  for (let i = 0; i < 12; i++) {
    const word = `RATE-FIXTURE-${i}-END`;
    await h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: `@Ari ${word}` }) });
    assert.ok(await waitFor(() => fake.sent(word) === 1), `turn ${i} was not admitted: ${h.logs()}`);
    assert.ok(await idle(h, other));
  }
  const route = `/api/threads/${offered.carryOn.laneId}/carry-on`;
  if (fault !== "none") writeFileSync(armed, "yes");
  assert.equal((await h.fetch(route, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 200);
  if (fault !== "none") assert.ok(await waitFor(() => existsSync(hit)), `the ${fault} fault was not reached`);
  if (fault === "decision") {
    assert.ok(await waitFor(() => h.logs().includes("a pickup that did not begin was left for the next start")), h.logs());
    assert.ok(!(await readRoom()).some((m) => /taking a breath\. Try again in a minute/.test(m.text ?? "")), "a refusal was shown before its decision was saved");
  } else if (fault === "notice") {
    assert.ok(inFlight(home).some((turn) => turn.refused), "the refusal was not fenced before the failed notice");
  } else {
    assert.ok(await waitFor(async () => (await readRoom()).find((m) => /taking a breath\. Try again in a minute/.test(m.text ?? ""))), h.logs());
  }
  assert.equal(fake.sent(PICKUP), 0);
  await h.crash();
  rmSync(armed, { force: true });
  h = await startHarness({ HOME: home });
  if (fault === "decision") {
    assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), "the unsurfaced pickup did not remain recoverable");
    await idle(h, bot);
  } else if (fault === "notice") {
    assert.ok(await waitFor(async () => (await readRoom()).find((m) => /taking a breath\. Try again in a minute/.test(m.text ?? ""))), "the missing refusal was not restored");
  }
  await quiet();
  assert.equal(fake.sent(PICKUP), fault === "decision" ? 1 : 0, "a settled refusal ran when the in-memory brake cleared");
  assert.equal((await h.fetch(route, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) })).status, 409);
  assert.deepEqual(inFlight(home), []);
});

test("a pickup turned away keeps the words that waited for it, and they go once", async (t) => {
  const { bot, fake, server, unpause } = await cutOffWhilePaused(t, true);
  const newer = async () => (await messagesOf(server(), bot)).find((m) => m.text === "NEWER-WORDS");
  await quiet();
  assert.equal((await newer()).queued, true, "the words that waited were used up by a pickup that never began");
  assert.equal(fake.sent("NEWER-WORDS"), 0);

  await unpause();
  assert.ok(await waitFor(() => fake.sent("NEWER-WORDS") >= 1), "the words that waited never went");
  await idle(server(), bot);
  await quiet();
  assert.equal(fake.sent("NEWER-WORDS"), 1, "the words that waited went twice");
  assert.equal((await newer()).queued, false);
});

test("one Continue is offered, whatever Bloks stopped between, and pressing an old one takes up nothing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  const fake = await fakeProvider(t);
  let h!: Harness;
  t.after(async () => {
    await h?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  h = await startHarness({ HOME: home });
  const bot = await agentOn(h, fake.port, "Ivy");
  const offers = async () => (await messagesOf(h, bot)).filter((m) => m.kind === "notice" && m.carryOn);
  const open = async () => (await offers()).filter((m) => !m.carryOn.done);
  await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-THE-REPORT" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-THE-REPORT") === 1), "the turn never started");
  await h.crash();
  // picked up, and cut off in its turn
  h = await startHarness({ HOME: home });
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 1), "the cut-off turn was never picked up");
  await h.crash();

  // its Continue written, and Bloks gone before the list said so
  h = await startHarness({ HOME: home });
  const orphan = await waitFor(async () => (await offers())[0]);
  assert.ok(orphan, "no Continue was offered");
  await h.crash();
  writeFileSync(inFlightFile(home), JSON.stringify(inFlight(home).map(({ waiting: _waiting, ...turn }) => turn)));
  h = await startHarness({ HOME: home });
  assert.ok(await waitFor(async () => (await offers()).length === 2), "the Continue went missing");
  assert.deepEqual((await open()).length, 1, "more than one Continue for one turn");
  const offered = (await open())[0];
  assert.notEqual(offered.id, orphan.id);
  await h.crash();

  // the list says so, and Bloks gone before the notice was kept
  const file = join(home, ".bloks", `messages-${bot.threadId}.json`);
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8")).filter((m: any) => m.id !== offered.id)));
  h = await startHarness({ HOME: home });
  assert.ok(await waitFor(async () => (await open()).length === 1), "the Continue was lost with its notice");
  const last = (await open())[0];
  assert.equal(fake.sent(PICKUP), 1, "picked up again without anybody asking");

  // the one pressed is the one that counts
  fake.state.answerAtOnce = true;
  const press = (noticeId: string) => h.fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId }) });
  assert.equal((await press(orphan.id)).status, 409, "an old Continue took up the new one");
  assert.equal((await open()).length, 1);
  assert.equal((await press(last.id)).status, 200);
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 2), "Continue did not pick the turn up");
  await idle(h, bot);
  assert.equal((await open()).length, 0);
  assert.deepEqual(inFlight(home), []);
});

test("a pickup, and a press of Continue, count only once they are written down", async (t) => {
  const { home, bot, fake, start, startPickingUp, letGo, offers, server } = await cutOffInALongTalk(t, false);
  const open = async () => (await offers()).filter((m) => !m.carryOn.done);
  // set out on, and its turn not written when it begins
  await startPickingUp();
  const unjam = jam(home);
  letGo();
  assert.ok(await waitFor(() => server().logs().includes("a pickup that did not begin was left for the next start")), "the failed settlement was not reported in the server log");
  await quiet();
  assert.equal((await open()).length, 0, "an unfenced Continue was shown while the pickup remained runnable");
  assert.equal(fake.sent(PICKUP), 0, "the engine was handed a pickup no start would know of");
  await server().crash();
  unjam();

  // what the next start finds is the pickup, still to be made, and made once
  fake.state.answerAtOnce = true;
  await start();
  assert.ok(await waitFor(() => fake.sent(PICKUP) >= 1), "the turn was lost");
  await idle(server(), bot);
  await quiet();
  assert.equal(fake.sent(PICKUP), 1, "picked up more than once");
  assert.equal((await open()).length, 0, "a Continue was left for a pickup that was made");

  // and a Continue pressed, the press not written
  fake.state.answerAtOnce = false;
  await server().fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "WRITE-MORE" }) });
  assert.ok(await waitFor(() => fake.sent("WRITE-MORE") === 1), "the turn never started");
  await server().crash();
  awayOvernight(home);
  await start();
  const offered = await waitFor(async () => (await open())[0]);
  assert.ok(offered, "the turn was lost");
  const again = jam(home);
  const press = () => server().fetch(`/api/threads/${bot.threadId}/carry-on`, { method: "POST", body: JSON.stringify({ noticeId: offered.id }) });
  const refused = await press();
  assert.equal(refused.status, 500);
  assert.match((await refused.json()).error, /could not save/);
  await quiet();
  assert.equal((await press()).status, 500, "a press that was not written used the Continue up");
  assert.equal(fake.sent(PICKUP), 1, "a press that was not written started a pickup");
  assert.deepEqual((await open()).map((m) => m.id), [offered.id], "the Continue was used up");
  // what the next start finds is the same Continue, waiting for the person
  await server().crash();
  again();
  await start();
  await quiet();
  assert.equal(fake.sent(PICKUP), 1, "a press that was not written was made by the next start");
  assert.deepEqual((await open()).map((m) => m.id), [offered.id], "the Continue did not wait through the restart");

  fake.state.answerAtOnce = true;
  assert.equal((await press()).status, 200);
  assert.ok(await waitFor(() => fake.sent(PICKUP) === 2), "Continue did not pick the turn up");
  await idle(server(), bot);
  assert.deepEqual(inFlight(home), []);
});
