// Hearing set up with a key file, through a real server: an agent asks in
// a turn answering the owner, the server shows its own card, and only the
// owner's Approve, from a paired phone or a signed-in browser, reads the
// file the card showed, checks its key once with OpenAI and saves it.
// Every case counts what reached OpenAI and how often the server opened
// the key file. Boundaries (revocation, Remove, saved keys, restore,
// restart, crash) are in test/hearing-boundaries.test.ts.
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileId, keyHash, NOT_HERE, WHERE_TO_APPROVE } from "../server/hearing-setup.ts";
import { hearingWorld, KEY, linux, pause, SENDING, SENT } from "./helpers/hearing-world.ts";
import { waitFor } from "./helpers/telegram-native.ts";

test("an agent's request puts the server's own card here, and only the owner's Approve reads the file, checks the key once and saves it", linux, async (t) => {
  const w = await hearingWorld(t);
  const turn = await w.f.begin(w.bot, "Set up voice transcription with my key file");
  const asked = await w.setup(turn);
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.ok, false);
  assert.equal(asked.body.waiting, true);
  assert.ok(asked.body.note.includes(WHERE_TO_APPROVE), "the agent is told where the owner approves it");
  assert.match(asked.body.note, /no reply in words sets it up/);
  assert.deepEqual(asked.body.offer, { id: asked.body.offer.id, state: "pending", file: w.file });
  const id = asked.body.offer.id as string;
  assert.equal(w.opens(), 0, "nothing of the file is read for a card");
  assert.equal(w.checks(), 0);
  // the card, every word the server's
  const card = await w.card(id);
  const shown = card.card.hearingOffer;
  assert.equal(shown.state, "pending");
  assert.equal(shown.path, w.file);
  assert.equal(shown.resolved, undefined);
  assert.equal(shown.agentName, "Test agent");
  const lines = shown.text.split("\n");
  assert.equal(lines[0], "An agent proposes the OpenAI API key in this file for hearing:");
  assert.equal(lines[1], w.file);
  assert.match(lines[2], /^Last changed \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
  assert.ok(shown.text.includes("https://api.openai.com"));
  assert.match(shown.text, /OpenAI bills the project that owns this key/);
  assert.match(shown.text, /voices, speech and models never use it/);
  assert.equal(lines.at(-1), WHERE_TO_APPROVE);
  assert.ok(!JSON.stringify(card).includes(KEY));
  // nobody else approves it: the agent, the computer's own window, a
  // request carrying the window's header
  assert.equal((await w.f.agent(turn, "/api/speech/hearing-key", { source: "path", id }, "PUT")).status, 403);
  const desk = await w.f.h.fetch("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id }) });
  assert.equal(desk.status, 403);
  assert.match((await desk.json()).error, /The Bloks window on this computer cannot\.$/);
  assert.equal((await w.approve(id, w.tokens.phone, { "x-bloks-local": "1" })).status, 403);
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal(await w.cardState(id), "pending");
  // the owner's phone
  const approved = await w.approve(id, w.tokens.phone);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.offer.state, "approved");
  assert.deepEqual(w.checked(), [`Bearer ${KEY}`]);
  assert.equal(w.opens(), 1, "read once, at Approve");
  const grant = w.grant();
  assert.deepEqual(
    { source: grant?.source, path: grant?.path, id: grant?.id, keyHash: grant?.keyHash, origin: grant?.origin, by: grant?.by },
    { source: "path", path: w.file, id: fileId(w.file), keyHash: keyHash(KEY), origin: "https://api.openai.com", by: "Test agent" },
  );
  assert.equal(w.saved().hearing, "openai");
  assert.equal(await w.cardState(id), "approved");
  // the key is nowhere Bloks keeps or says things
  assert.ok(!readFileSync(join(w.f.home, ".bloks", "config.json"), "utf8").includes(KEY));
  assert.ok(!w.f.h.logs().includes(KEY));
  const agentView = await (await w.f.agent(turn, "/api/agent/settings?category=workspace.voices", undefined, "GET")).text();
  assert.ok(!agentView.includes(KEY) && !agentView.includes(w.file) && !agentView.includes(keyHash(KEY)));
  const backup = (await w.f.h.json("/api/backups", { method: "POST", body: "{}" })).backup;
  const contents = execFileSync("/usr/bin/tar", ["-xOzf", join(w.f.home, ".bloks-backups", backup.name)], { maxBuffer: 20_000_000 });
  assert.ok(!contents.includes(Buffer.from(KEY)), "a backup does not hold the key");
  // a second tap does nothing
  assert.equal((await w.approve(id, w.tokens.laptop)).status, 409);
  assert.equal(w.checks(), 1);
  // and a recording goes to OpenAI with it
  assert.equal(await w.transcribe(), 200);
  assert.deepEqual(w.heard(), [`Bearer ${KEY}`]);
  await w.f.finish(turn, w.bot);
});

test("asking again changes nothing: the same message, an approved file in use, one approved but not selected, and one unsafe now", linux, async (t) => {
  const w = await hearingWorld(t);
  const turn = await w.f.begin(w.bot, "Set up voice transcription with my key file");
  const first = await w.setup(turn);
  const id = first.body.offer.id as string;
  // the same message again: its first answer, and where its card is
  const repeat = await w.setup(turn, { file: w.file, message: first.body.message });
  assert.equal(repeat.body.again, true);
  assert.equal(repeat.body.offer.state, "pending");
  assert.equal((await w.f.messages(w.bot)).filter((m: any) => m.card?.hearingOffer).length, 1, "no second card");
  await w.f.finish(turn, w.bot);
  assert.equal((await w.approve(id, w.tokens.phone)).status, 200);
  // in use: no card, nothing changes, nothing sent, and the approved file
  // read once to check it, as the answer says
  const asking = await w.f.begin(w.bot, "Set up voice transcription with my key file");
  const opened = w.opens();
  const inUse = await w.setup(asking);
  assert.equal(w.opens(), opened + 1);
  await w.f.finish(asking, w.bot);
  assert.equal(inUse.body.configured, true, JSON.stringify(inUse.body));
  assert.match(inUse.body.note, /^Nothing changed: hearing already uses OpenAI with the key in .+\. Bloks read that file only to check it still holds the approved key, sent nothing and showed no new card\. Tell them\.$/);
  assert.equal(inUse.body.pays, "an OpenAI key file the owner approved");
  assert.equal(w.checks(), 1);
  // approved but another service selected: still no card, and the choice stays
  assert.equal((await w.save({ hearing: "whisper", whisperUrl: "http://127.0.0.1:9000" })).status, 200);
  const notSelected = await w.ask();
  assert.equal(notSelected.body.approved, true, JSON.stringify(notSelected.body));
  assert.equal(notSelected.body.ok, false);
  assert.match(notSelected.body.note, /select OpenAI for hearing in Settings, Voices/);
  assert.equal(w.saved().hearing, "whisper", "the answer selects nothing");
  assert.equal(w.grant()?.path, w.file);
  // others can change it now: refused as any such file is, with no card
  // and nothing read
  assert.equal((await w.save({ hearing: "openai" })).status, 200);
  chmodSync(w.file, 0o620);
  const before = w.opens();
  const unsafe = await w.ask();
  assert.equal(unsafe.status, 422, JSON.stringify(unsafe.body));
  assert.match(unsafe.body.error, /its group or other users can change it\. Nothing was read\.$/);
  assert.equal(w.opens(), before);
  chmodSync(w.file, 0o600);
  // another key in it: a fresh card that says so
  writeFileSync(w.file, "OPENAI_API_KEY=synthetic-other-key\n");
  const changed = await w.ask();
  assert.equal(changed.body.waiting, true, JSON.stringify(changed.body));
  const text = (await w.card(changed.body.offer.id)).card.hearingOffer.text as string;
  assert.match(text.split("\n")[0], /^The OpenAI key in this file changed since you approved it on \d{4}-\d\d-\d\d \d\d:\d\d UTC, so Bloks stopped using it\.$/);
  assert.equal((await w.f.messages(w.bot)).filter((m: any) => m.card?.hearingOffer).length, 2);
  assert.equal(w.checks(), 1, "nothing of this was checked with OpenAI");
});

test("a status request reads an approved key file once, and a recording once to take it and once to send it, whatever state it is in", linux, async (t) => {
  const w = await hearingWorld(t);
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  const states: Array<[string, () => void, boolean]> = [
    ["usable", () => {}, true],
    ["changeable by others", () => chmodSync(w.file, 0o620), false],
    ["holding another key", () => { chmodSync(w.file, 0o600); writeFileSync(w.file, "OPENAI_API_KEY=synthetic-other-key\n"); }, false],
    ["gone", () => rmSync(w.file), false],
  ];
  // a look resolves the path, and when it opens the file, resolves it
  // again after opening it and after reading it
  const looked = () => w.looks() - 2 * w.opens();
  for (const [name, make, usable] of states) {
    make();
    let before = looked();
    const status = await w.status();
    assert.equal(looked() - before, 1, `${name}: one look for Settings`);
    assert.equal(status.hearing.engine === "openai", usable, name);
    assert.equal(status.hearingKey.found, usable, name);
    before = looked();
    const heard = w.heard().length;
    assert.equal(await w.transcribe(), usable ? 200 : 409, name);
    assert.equal(looked() - before, usable ? 2 : 1, `${name}: one look before the recording is taken, one to send it`);
    assert.equal(w.heard().length - heard, usable ? 1 : 0, name);
  }
  assert.equal(w.checks(), 1);
});

test("a server that cannot read a key file safely says so first, before anything else is looked at", linux, async (t) => {
  const w = await hearingWorld(t, { platform: "freebsd" });
  const turn = await w.f.begin(w.bot, "Set up voice transcription with my key file");
  for (const body of [{ file: w.file }, {}, { file: "relative", message: "not a real id!" }]) {
    const answer = await w.setup(turn, body);
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.error, NOT_HERE);
  }
  assert.equal(w.looks() + w.opens(), 0, "the file was not even looked up");
  assert.equal((await w.f.messages(w.bot)).filter((m: any) => m.card?.hearingOffer).length, 0);
  assert.equal(w.checks(), 0);
  await w.f.finish(turn, w.bot);
});

test("a file that cannot be shown or used gets no card, and nothing of it is read or sent", linux, async (t) => {
  const w = await hearingWorld(t);
  const dir = join(w.keys, "refused");
  mkdirSync(dir);
  const make = {
    groupWritable: () => { chmodSync(w.file, 0o620); return w.file; },
    worldWritable: () => { chmodSync(w.file, 0o602); return w.file; },
    tooLarge: () => { writeFileSync(w.file, `OPENAI_API_KEY=${KEY}\n${"#".repeat(64 * 1024)}`); return w.file; },
    directory: () => dir,
    fifo: () => { const p = join(w.keys, "pipe"); execFileSync("mkfifo", ["-m", "600", p]); return p; },
    missing: () => join(w.keys, "nothing.env"),
    relative: () => "keys/key.env",
    dotted: () => `${w.keys}/../${w.keys.split("/").pop()}/key.env`,
    control: () => `${w.keys}/key\u0001.env`,
    bidi: () => `${w.keys}/key\u202e.env`,
    long: () => `/${"a".repeat(600)}`,
    unshowableTarget: () => {
      const target = join(w.keys, "key\u202e.env");
      writeFileSync(target, `OPENAI_API_KEY=${KEY}\n`, { mode: 0o600 });
      const link = join(w.keys, "plain.env");
      symlinkSync(target, link);
      return link;
    },
    // a file of another user's, where the runner has one to name
    anotherUser: () => "/etc/hostname",
  };
  for (const [name, path] of Object.entries(make)) {
    const named = path();
    const asked = await w.ask(named);
    assert.ok([400, 422].includes(asked.status), `${name}: ${asked.status} ${JSON.stringify(asked.body)}`);
    assert.match(asked.body.error, /Nothing was read\.$/, name);
    writeFileSync(w.file, `OPENAI_API_KEY=${KEY}\n`);
    chmodSync(w.file, 0o600);
  }
  assert.equal((await w.f.messages(w.bot)).filter((m: any) => m.card?.hearingOffer).length, 0, "no card for any of them");
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal(w.grant(), undefined);
});

test("a link's card shows the path proposed and the file it leads to, and the approval keeps both", linux, async (t) => {
  const w = await hearingWorld(t);
  const link = join(w.keys, "named.env");
  symlinkSync(w.file, link);
  const asked = await w.ask(link);
  assert.equal(asked.body.offer.file, link);
  assert.equal(asked.body.offer.leadsTo, w.file);
  assert.match(asked.body.note, new RegExp(`\\(which leads to ${w.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
  const shown = (await w.card(asked.body.offer.id)).card.hearingOffer;
  assert.equal(shown.path, link);
  assert.equal(shown.resolved, w.file);
  assert.deepEqual(shown.text.split("\n").slice(0, 4), ["An agent proposes the OpenAI API key in this file for hearing:", link, "That path leads to this file:", w.file]);
  assert.equal((await w.approve(asked.body.offer.id, w.tokens.phone)).status, 200);
  assert.equal(w.grant()?.path, link);
  assert.equal(w.grant()?.id, fileId(w.file));
});

test("a file changed after its card was shown is not read at Approve, however it changed", linux, async (t) => {
  const w = await hearingWorld(t);
  const other = join(w.keys, "other.env");
  const link = join(w.keys, "named.env");
  const swaps: Array<[string, () => void, boolean]> = [
    ["rewritten in place", () => writeFileSync(w.file, `OPENAI_API_KEY=${KEY}-longer\n`), false],
    ["rewritten in place at the same size", () => writeFileSync(w.file, `OPENAI_API_KEY=${KEY.replace("key", "kez")}\n`), false],
    ["touched", () => utimesSync(w.file, new Date(), new Date(Date.now() + 60_000)), false],
    ["made group-writable and back", () => { chmodSync(w.file, 0o620); chmodSync(w.file, 0o600); }, false],
    ["replaced whole with the same key", () => { writeFileSync(`${w.file}.next`, `OPENAI_API_KEY=${KEY}\n`, { mode: 0o600 }); renameSync(`${w.file}.next`, w.file); }, false],
    ["pointed at another file with the same key", () => { rmSync(link); symlinkSync(other, link); }, true],
  ];
  for (const [name, swap, viaLink] of swaps) {
    writeFileSync(w.file, `OPENAI_API_KEY=${KEY}\n`, { mode: 0o600 });
    writeFileSync(other, `OPENAI_API_KEY=${KEY}\n`, { mode: 0o600 });
    rmSync(link, { force: true });
    symlinkSync(w.file, link);
    const id = await w.offer(viaLink ? link : w.file);
    // a change time that can move on any filesystem
    await pause(30);
    swap();
    const refused = await w.approve(id, w.tokens.phone);
    assert.equal(refused.status, 409, `${name}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, "The file changed after this request was shown, so Bloks did not use it. Ask the agent for a new one. Nothing was read or changed.", name);
    assert.equal(await w.cardState(id), "failed", name);
    assert.equal(w.opens(), 0, `${name}: nothing read`);
    assert.equal(w.checks(), 0, `${name}: nothing sent`);
    assert.equal(w.grant(), undefined, name);
  }
});

test("a link retargeted during Approve sends no validation request", linux, async (t) => {
  const w = await hearingWorld(t, { retargetDuringRead: true });
  const link = join(w.keys, "named.env");
  const other = join(w.keys, "other.env");
  writeFileSync(other, `OPENAI_API_KEY=${KEY}\n`, { mode: 0o600 });
  symlinkSync(w.file, link);
  const id = await w.offer(link);
  w.arm();
  const refused = await w.approve(id, w.tokens.phone);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(w.armed(), false, "the fixture retargeted the link during the read");
  assert.equal(w.opens(), 1);
  assert.equal(w.checks(), 0, "nothing was sent to validate the key");
  assert.equal(w.grant(), undefined);
  assert.equal(readFileSync(w.file, "utf8"), `OPENAI_API_KEY=${KEY}\n`, "the original file is unchanged");
  rmSync(link);
  symlinkSync(w.file, link);
  assert.equal((await w.approve(await w.offer(link), w.tokens.phone)).status, 200);
  assert.equal(w.checks(), 1, "the same file works when the link stays put");
});

test("a file changed while its key is checked is not approved, and the card says the key was sent once", linux, async (t) => {
  const w = await hearingWorld(t);
  const id = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(id, w.tokens.phone);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  utimesSync(w.file, new Date(), new Date(Date.now() + 60_000));
  w.releaseCheck();
  const refused = await pending;
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, `The file changed while the key was checked, so it was not approved. Ask the agent for a new one. ${SENT}`);
  assert.equal(await w.cardState(id), "failed");
  assert.equal(w.grant(), undefined);
  assert.notEqual(w.saved().hearing, "openai", "nothing selected either");
  assert.equal(w.opens(), 1);
  assert.equal(w.checks(), 1);
});

test("two taps at once read, check and save once, and another card waits", linux, async (t) => {
  const w = await hearingWorld(t);
  const id = await w.offer();
  // a card in another agent's conversation, for the same file
  const other = await w.f.hire("Other agent");
  const turn = await w.f.begin(other, "Set up voice transcription with my key file");
  const elsewhere = (await w.setup(turn)).body.offer.id as string;
  await w.f.finish(turn, other);
  w.holdNextCheck();
  const [first, second] = [w.approve(id, w.tokens.phone), w.approve(id, w.tokens.laptop)];
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  // whichever came second found the first being checked
  const early = await Promise.race([first.then((a) => ["first", a] as const), second.then((a) => ["second", a] as const)]);
  assert.equal(early[1].status, 409, JSON.stringify(early[1].body));
  assert.equal(early[1].body.error, "This request is being checked with OpenAI now.");
  const waits = await w.approve(elsewhere, w.tokens.tablet);
  assert.equal(waits.status, 409, JSON.stringify(waits.body));
  assert.match(waits.body.error, /^Another hearing setup is being checked with OpenAI at this moment, so nothing was read\./);
  assert.equal(waits.body.offer.state, "pending", "the other card stays open");
  assert.equal(w.opens(), 1);
  w.releaseCheck();
  const late = await (early[0] === "first" ? second : first);
  assert.equal(late.status, 200, JSON.stringify(late.body));
  assert.equal(w.opens(), 1);
  assert.equal(w.checks(), 1);
  assert.equal(w.grant()?.path, w.file);
});

test("Decline while the key is checked saves nothing and says what had been sent", linux, async (t) => {
  const w = await hearingWorld(t);
  const waiting = await w.offer();
  const declined = await w.decline(waiting, w.tokens.laptop);
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.offer.outcome, "Declined. Nothing was read or changed.");
  assert.equal((await w.approve(waiting, w.tokens.phone)).status, 409, "a declined card cannot be approved");
  const id = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(id, w.tokens.phone);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  const cancelled = await w.decline(id, w.tokens.laptop);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  // declined before OpenAI answered: the key may or may not have reached it
  const said = `You declined it while the key was being checked. ${SENDING}`;
  assert.equal(cancelled.body.offer.outcome, said);
  w.releaseCheck();
  const answer = await pending;
  assert.equal(answer.status, 409);
  assert.equal(answer.body.error, said);
  assert.equal(await w.cardState(id), "declined");
  assert.equal(w.grant(), undefined);
  assert.equal(w.checks(), 1);
});

test("a check OpenAI never answers says the key may have reached it, and one it answers says it did", linux, async (t) => {
  const w = await hearingWorld(t);
  const dropped = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(dropped, w.tokens.phone);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  w.dropCheck();
  const unanswered = await pending;
  assert.equal(unanswered.status, 502, JSON.stringify(unanswered.body));
  assert.equal(unanswered.body.error, `Not set up: OpenAI could not be reached to check the key. ${SENDING}`);
  assert.equal(await w.cardState(dropped), "failed");
  const answered = await w.offer();
  w.holdNextCheck();
  const next = w.approve(answered, w.tokens.phone);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  w.releaseCheck(500);
  const refused = await next;
  assert.equal(refused.status, 502, JSON.stringify(refused.body));
  assert.equal(refused.body.error, `Not set up: OpenAI answered 500, which does not show that this key works. ${SENT}`);
  assert.equal(w.grant(), undefined);
  assert.equal(w.checks(), 2);
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(w.grant()?.path, w.file);
});

test("from Telegram, words only ask: no card goes there, a reply approves nothing, and an old button does nothing", linux, async (t) => {
  const w = await hearingWorld(t, { telegram: true });
  const seen = w.tg.sent().length;
  let n = w.f.turns().length;
  w.tg.say(`Set up voice transcription with ${w.file}`);
  const turn = await w.f.turnAfter(n);
  const asked = await w.setup(turn);
  assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
  assert.ok(asked.body.note.includes(WHERE_TO_APPROVE), "the agent can tell them where to approve");
  const id = asked.body.offer.id as string;
  await w.f.finish(turn, w.bot);
  // the owner answers in words, as an agent could coach them to
  for (const words of ["Approve", "yes, approve it"]) {
    n = w.f.turns().length;
    w.tg.say(words);
    const reply = await w.f.turnAfter(n);
    await w.f.finish(reply, w.bot);
  }
  // and presses a button an older Bloks sent
  w.tg.press(seen + 101, `hs:${id}:a`);
  w.tg.press(seen + 101, "hs:0123456789abcdef:a");
  await pause(1_500);
  const sent = w.tg.sent().slice(seen);
  assert.ok(!sent.some((m) => String(m.body.text ?? "").includes("Set up OpenAI transcription with a key file?")), "the card is not sent to Telegram");
  assert.ok(!sent.some((m) => JSON.stringify(m.body.reply_markup ?? {}).includes("hs:")), "no Approve button on Telegram");
  assert.equal(await w.cardState(id), "pending");
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal(w.grant(), undefined);
  // the card itself still works, from the owner's phone
  assert.equal((await w.approve(id, w.tokens.phone)).status, 200);
  assert.equal(w.checks(), 1);
});
