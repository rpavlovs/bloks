// What ends an Approve or a card for hearing set up with a key file: the
// owner's device unpaired or paired anew, a browser signed out or its
// session running out, while the Approve arrives or its key is checked;
// an OpenAI key saved in Settings, Voices; Remove; a restore; a restart
// and a crash; and a Decline sent the old way, with a body, which is not
// Remove. Each refusal is followed by an Approve that still works, so a
// refusal here is the boundary's and not a broken path. Every case counts
// what reached OpenAI, how often the key file was opened, and reads the
// grant back from config.json.
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { cutShort, hearingWorld, KEY, linux, LOST_CARD, LOST_LOOKUP, NO_LONGER_SIGNED_IN, SENDING, SENT, type HearingWorld } from "./helpers/hearing-world.ts";
import { waitFor } from "./helpers/telegram-native.ts";

const DURING_CHECK = `The device or browser that approved this stopped being signed in to Bloks as you while the key was checked. ${SENT}`;
const held = (w: { checkHeld: () => boolean }) => waitFor(() => w.checkHeld() || null, "the key check did not start");

test("an Approve whose device is unpaired, or paired anew, while its body arrives reads and sends nothing", linux, async (t) => {
  const w = await hearingWorld(t);
  const id = await w.offer();
  const unpaired = await w.halfApprove(id, { token: w.tokens.phone });
  assert.equal(await w.unpair("phone"), 200);
  const one = await unpaired.finish();
  assert.equal(one.status, 403, JSON.stringify(one.body));
  assert.equal(one.body.error, NO_LONGER_SIGNED_IN);
  // paired anew: a new pairing is a new device, and the old token is nobody
  const repaired = await w.halfApprove(id, { token: w.tokens.laptop });
  assert.equal(await w.unpair("laptop"), 200);
  const fresh = await w.pair("Owner laptop");
  const two = await repaired.finish();
  assert.equal(two.status, 403, JSON.stringify(two.body));
  assert.equal(two.body.error, NO_LONGER_SIGNED_IN);
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal(await w.cardState(id), "pending", "the card is still the owner's to answer");
  const approved = await w.approve(id, fresh);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(w.checks(), 1);
  assert.equal(w.grant()?.path, w.file);
});

test("an app Approve whose device is unpaired while the key is checked saves nothing, and another device's Approve grants", linux, async (t) => {
  const w = await hearingWorld(t);
  const offer = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(offer, w.tokens.phone);
  await held(w);
  assert.equal(await w.unpair("phone"), 200);
  w.releaseCheck();
  const refused = await pending;
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.error, DURING_CHECK);
  assert.equal(w.checks(), 1);
  assert.equal(w.grant(), undefined);
  assert.notEqual(w.saved().hearing, "openai", "nothing selected either");
  assert.equal(await w.cardState(offer), "failed");
  // paired anew while the key is checked: the same
  const again = await w.offer();
  w.holdNextCheck();
  const pending2 = w.approve(again, w.tokens.laptop);
  await held(w);
  assert.equal(await w.unpair("laptop"), 200);
  const fresh = await w.pair("Owner laptop");
  w.releaseCheck();
  const refused2 = await pending2;
  assert.equal(refused2.status, 403, JSON.stringify(refused2.body));
  assert.equal(refused2.body.error, DURING_CHECK);
  assert.equal(w.grant(), undefined);
  // a device that is still the owner's
  const last = await w.offer();
  const approved = await w.approve(last, fresh);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(w.checks(), 3);
  assert.equal(w.saved().hearing, "openai");
  assert.equal(w.grant()?.path, w.file);
});

test("a browser signed out, or whose session runs out, while its Approve arrives or its key is checked saves nothing", { ...linux, timeout: 360_000 }, async (t) => {
  const w = await hearingWorld(t, { web: { out: 3_600_000, outLater: 3_600_000, runsOut: 45_000, runsOutLater: 100_000, stays: 3_600_000 } });
  const id = await w.offer();
  // signed out while the body arrives
  const half = await w.halfApprove(id, { session: "out" });
  assert.equal((await w.browser("out")("/auth/logout", { method: "POST", body: "{}" })).status, 200);
  const one = await half.finish();
  assert.equal(one.status, 403, JSON.stringify(one.body));
  assert.equal(one.body.error, NO_LONGER_SIGNED_IN);
  // runs out while the body arrives
  assert.ok(Date.now() < w.expires("runsOut") - 2_000, "the session ran out before the test could use it");
  const late = await w.halfApprove(id, { session: "runsOut" });
  await waitFor(() => Date.now() > w.expires("runsOut") + 200 || null, "the session did not run out", 60_000);
  const two = await late.finish();
  assert.equal(two.status, 403, JSON.stringify(two.body));
  assert.equal(two.body.error, NO_LONGER_SIGNED_IN);
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal(await w.cardState(id), "pending");
  // signed out while the key is checked
  w.holdNextCheck();
  const checking = w.browser("outLater")("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id }) });
  await held(w);
  assert.equal((await w.browser("outLater")("/auth/logout", { method: "POST", body: "{}" })).status, 200);
  w.releaseCheck();
  const three = await checking;
  assert.equal(three.status, 403);
  assert.equal((await three.json()).error, DURING_CHECK);
  assert.equal(w.grant(), undefined);
  // runs out while the key is checked, within the check's 10 second
  // limit: approved 5 seconds before the session runs out
  const id2 = await w.offer();
  assert.ok(Date.now() < w.expires("runsOutLater") - 6_000, "the session ran out before the test could use it");
  await waitFor(() => Date.now() > w.expires("runsOutLater") - 5_000 || null, "the session's last seconds did not come", 120_000);
  w.holdNextCheck();
  const checking2 = w.browser("runsOutLater")("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id: id2 }) });
  await held(w);
  await waitFor(() => Date.now() > w.expires("runsOutLater") + 200 || null, "the session did not run out", 10_000);
  w.releaseCheck();
  const four = await checking2;
  assert.equal(four.status, 403);
  assert.equal((await four.json()).error, DURING_CHECK);
  assert.equal(w.grant(), undefined);
  assert.notEqual(w.saved().hearing, "openai");
  // a browser still signed in approves
  const id3 = await w.offer();
  const five = await w.browser("stays")("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id: id3 }) });
  assert.equal(five.status, 200, await five.clone().text());
  assert.equal(w.grant()?.path, w.file);
  assert.equal(w.checks(), 3);
});

test("an OpenAI key saved in Settings, Voices ends every card, before a tap and while one is checked, and removing it brings none back", linux, async (t) => {
  const w = await hearingWorld(t);
  const here = await w.offer();
  const other = await w.f.hire("Other agent");
  const turn = await w.f.begin(other, "Set up voice transcription with my key file");
  const there = (await w.setup(turn)).body.offer.id as string;
  await w.f.finish(turn, other);
  assert.equal((await w.save({ openaiKey: "synthetic-pasted-key" })).status, 200);
  const replaced = "An OpenAI key saved in Settings, Voices replaced this request. Nothing was read or changed.";
  for (const [id, of] of [[here, w.bot], [there, other]] as const) {
    assert.equal(await w.cardState(id, of), "revoked");
    const refused = await w.approve(id, w.tokens.phone);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, replaced);
  }
  // removed again: nothing comes back
  assert.equal((await w.save({ openaiKey: "" })).status, 200);
  assert.equal((await w.approve(here, w.tokens.phone)).status, 409);
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  // saved and removed while a key is checked: nothing saved, and the card
  // says the key was sent
  const id = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(id, w.tokens.phone);
  await held(w);
  assert.equal((await w.save({ openaiKey: "synthetic-pasted-key" })).status, 200);
  assert.equal((await w.save({ openaiKey: "" })).status, 200);
  w.releaseCheck();
  const answer = await pending;
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.error, `An OpenAI key saved in Settings, Voices replaced this request. ${SENDING}`);
  assert.equal(await w.cardState(id), "revoked");
  assert.equal(w.grant(), undefined);
  assert.notEqual(w.saved().hearing, "openai");
  // a card asked for after it works
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(w.grant()?.path, w.file);
});

test("an OpenAI key saved in Settings, Voices retires an approved key file, the same key or one OpenAI refuses included, and nothing falls back to the file", linux, async (t) => {
  const w = await hearingWorld(t);
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(w.grant()?.source, "path");
  // the same key, pasted: the approval of the file goes in the same write
  assert.equal((await w.save({ openaiKey: KEY })).status, 200);
  assert.equal(w.grant(), undefined);
  assert.equal((await w.status()).hearing.openaiSource, "pasted");
  assert.equal(await w.transcribe(), 200);
  // a key OpenAI refuses: refused, and never the file's key in its place
  assert.equal((await w.save({ openaiKey: "synthetic-invalid-key" })).status, 200);
  const before = w.heard().length;
  assert.notEqual(await w.transcribe(), 200);
  assert.deepEqual(w.heard().slice(before), ["Bearer synthetic-invalid-key"]);
  // removed: the file is not used again
  assert.equal((await w.save({ openaiKey: "" })).status, 200);
  assert.equal(w.grant(), undefined);
  const after = w.heard().length;
  assert.notEqual(await w.transcribe(), 200);
  assert.equal(w.heard().length, after, "nothing sent with the file's key");
  // nor after a restart
  await w.f.restart();
  assert.equal(w.grant(), undefined);
  assert.notEqual((await w.status()).hearing.engine, "openai");
  assert.notEqual(await w.transcribe(), 200);
  assert.equal(w.heard().length, after);
  // a fresh card and Approve set it up again
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(w.grant()?.path, w.file);
  assert.equal(w.checks(), 2);
});

test("a key that fails to save changes nothing: a waiting card and an approval stay", linux, async (t) => {
  const w = await hearingWorld(t, { writeFault: "synthetic-unsaved-key" });
  const id = await w.offer();
  w.arm();
  const failed = await w.save({ openaiKey: "synthetic-unsaved-key" });
  assert.ok(failed.status >= 500, `${failed.status} ${await failed.text()}`);
  assert.equal(w.armed(), false, "the write failed as arranged");
  assert.equal(w.saved().openaiKey, undefined);
  assert.equal(await w.cardState(id), "pending");
  assert.equal((await w.approve(id, w.tokens.phone)).status, 200);
  w.arm();
  const again = await w.save({ openaiKey: "synthetic-unsaved-key" });
  assert.ok(again.status >= 500, `${again.status}`);
  assert.equal(w.armed(), false);
  assert.equal(w.grant()?.path, w.file);
  assert.equal((await w.status()).hearing.engine, "openai");
  assert.equal(await w.transcribe(), 200);
  assert.deepEqual(w.heard(), [`Bearer ${KEY}`]);
});

test("other settings, and consent to a key found on the computer, leave a waiting card and an approval alone", linux, async (t) => {
  const w = await hearingWorld(t);
  const id = await w.offer();
  // the patches Settings, Voices sends: consent on, on again unchanged,
  // off, and other rows
  for (const speech of [{ useDiscoveredOpenAI: true }, { useDiscoveredOpenAI: true }, { useDiscoveredOpenAI: false }, { dictation: "hearer" }, { elevenlabsKey: "synthetic-eleven-key" }, { elevenlabsKey: "" }]) {
    const res = await w.save(speech);
    assert.equal(res.status, 200, `${JSON.stringify(speech)}: ${await res.text()}`);
  }
  assert.equal(await w.cardState(id), "pending");
  assert.equal((await w.approve(id, w.tokens.phone)).status, 200);
  for (const speech of [{ useDiscoveredOpenAI: true }, { useDiscoveredOpenAI: true }, { dictation: "mac" }, { fishKey: "synthetic-fish-key" }]) {
    assert.equal((await w.save(speech)).status, 200, JSON.stringify(speech));
  }
  assert.equal(w.grant()?.path, w.file);
  assert.equal(w.saved().hearing, "openai");
  assert.equal(await w.transcribe(), 200);
  assert.deepEqual(w.heard(), [`Bearer ${KEY}`]);
});

test("Remove ends every card, and an approval being checked writes nothing", linux, async (t) => {
  const w = await hearingWorld(t);
  const removed = "The key for hearing was removed in Settings, so this request closed.";
  const id = await w.offer();
  assert.equal((await w.remove(w.tokens.phone)).status, 200);
  const refused = await w.approve(id, w.tokens.phone);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, `${removed} Nothing was read or changed.`);
  const id2 = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(id2, w.tokens.phone);
  await held(w);
  assert.equal((await w.remove(w.tokens.laptop)).status, 200);
  w.releaseCheck();
  const answer = await pending;
  assert.equal(answer.status, 409);
  assert.equal(answer.body.error, `${removed} ${SENDING}`);
  assert.equal(w.grant(), undefined);
  // an approval, removed: no longer used
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(await w.transcribe(), 200);
  assert.equal((await w.remove(w.tokens.phone)).status, 200);
  assert.equal(w.grant(), undefined);
  const heard = w.heard().length;
  assert.notEqual(await w.transcribe(), 200);
  assert.equal(w.heard().length, heard);
});

test("a restore ends every card, one being checked included, and one asked for after it works", { ...linux, timeout: 300_000 }, async (t) => {
  const w = await hearingWorld(t);
  // running work, so each restore waits for it and can be called off
  const other = await w.f.hire("Busy agent");
  const busy = await w.f.begin(other, "Keep working");
  const backup = (await w.f.h.json("/api/backups", { method: "POST", body: "{}" })).backup;
  const restore = async () => {
    const started = await w.f.h.fetch(`/api/backups/${backup.name}/restore`, { method: "POST", body: JSON.stringify({ drainSeconds: 120 }) });
    assert.equal(started.status, 202, await started.clone().text());
  };
  const cancel = async () => assert.equal((await w.f.h.fetch("/api/backups/restore", { method: "DELETE" })).status, 200);
  const id = await w.offer();
  await restore();
  const refused = await w.approve(id, w.tokens.phone);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "A restore began, so this request closed. Nothing was read or changed.");
  await cancel();
  const id2 = await w.offer();
  w.holdNextCheck();
  const pending = w.approve(id2, w.tokens.phone);
  await held(w);
  await restore();
  w.releaseCheck();
  const answer = await pending;
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.error, `A restore began, so this request closed. ${SENDING}`);
  assert.equal(w.grant(), undefined);
  await cancel();
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(w.checks(), 2);
  await w.f.finish(busy, other);
});

test("a card from before a restart closes when it is pressed, and nothing is read", linux, async (t) => {
  const w = await hearingWorld(t);
  const approveId = await w.offer();
  const approveCard = await w.card(approveId);
  const otherAgent = await w.f.hire("Other agent");
  const turn = await w.f.begin(otherAgent, "Set up voice transcription with my key file");
  const declineId = (await w.setup(turn)).body.offer.id as string;
  await w.f.finish(turn, otherAgent);
  const declineCard = await w.card(declineId, otherAgent);
  await w.f.restart();
  const pressed = await w.f.h.fetchRemote("/api/speech/hearing-key", {
    method: "PUT", token: w.tokens.phone,
    body: JSON.stringify({ source: "path", id: approveId, lane: approveCard.card.hearingOffer.laneId, message: approveCard.id }),
  });
  assert.equal(pressed.status, 410, JSON.stringify(pressed.body));
  assert.equal(pressed.body.error, LOST_CARD);
  assert.equal(await w.cardState(approveId), "expired");
  assert.equal((await w.card(approveId)).card.hearingOffer.outcome, LOST_CARD);
  const declined = await w.decline(declineId, w.tokens.phone, { lane: declineCard.card.hearingOffer.laneId, message: declineCard.id });
  assert.equal(declined.status, 410, JSON.stringify(declined.body));
  assert.equal(declined.body.error, LOST_CARD);
  assert.equal(await w.cardState(declineId, otherAgent), "expired");
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal(w.grant(), undefined);
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
});

/** The owner asks, and the agent's turn, left running, gets a card: what
 * a crash cuts off and a restart picks up. */
async function askAndStay(w: HearingWorld) {
  const turn = await w.f.begin(w.bot, "Set up voice transcription with my key file");
  const asked = await w.setup(turn);
  assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
  const id = asked.body.offer.id as string;
  return { id, message: asked.body.message as string, card: await w.card(id) };
}

/** After a crash, neither the agent asking about its message again nor
 * the old card pressed says more than this process knows: not what an
 * Approve before the crash did, only where to see it. */
async function lostAfterCrash(w: HearingWorld, was: Awaited<ReturnType<typeof askAndStay>> & { turns: number }) {
  // the agent's turn, cut off, picked up again
  const pickup = await w.f.turnAfter(was.turns);
  const again = await w.setup(pickup, { message: was.message });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.again, true);
  assert.deepEqual(again.body.offer, { id: was.id, state: "ended", outcome: LOST_LOOKUP });
  assert.match(again.body.note, /^Bloks answered this message already, at \S+, and did nothing again now\. What it said then: Nothing changed yet, and nothing was sent\. /);
  assert.equal((await w.f.messages(w.bot)).filter((m: any) => m.card?.hearingOffer).length, 1, "no second card");
  await w.f.finish(pickup, w.bot);
  // the owner presses the old card
  const pressed = await w.f.h.fetchRemote("/api/speech/hearing-key", {
    method: "PUT", token: w.tokens.phone,
    body: JSON.stringify({ source: "path", id: was.id, lane: was.card.card.hearingOffer.laneId, message: was.card.id }),
  });
  assert.equal(pressed.status, 410, JSON.stringify(pressed.body));
  assert.equal(pressed.body.error, LOST_CARD);
  const card = (await w.card(was.id)).card.hearingOffer;
  assert.equal(card.state, "expired");
  assert.equal(card.outcome, LOST_CARD);
}

test("a crash after the key check began and before the grant was saved leaves no grant, and the old card and the agent say only what is known", linux, async (t) => {
  const w = await hearingWorld(t);
  const was = await askAndStay(w);
  w.holdNextCheck();
  const pending = w.approve(was.id, w.tokens.phone).then(() => "answered", () => "dropped");
  await held(w);
  const turns = w.f.turns().length;
  await w.f.h.crash();
  await w.f.restart();
  assert.equal(await pending, "dropped");
  assert.equal(w.grant(), undefined);
  assert.notEqual(w.saved().hearing, "openai");
  await lostAfterCrash(w, { ...was, turns });
  assert.equal(w.checks(), 1, "nothing checked again");
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  assert.equal(w.checks(), 2);
});

test("a crash right after the grant was saved keeps one grant, checked once, and the old card and the agent say only what is known", linux, async (t) => {
  const w = await hearingWorld(t, { crashAfterGrant: true });
  const was = await askAndStay(w);
  w.arm();
  const turns = w.f.turns().length;
  assert.equal(await w.approve(was.id, w.tokens.phone).then(() => "answered", () => "dropped"), "dropped");
  assert.equal(w.armed(), false, "the server did not die at the save");
  await w.f.restart();
  const grant = w.grant();
  assert.equal(grant?.source, "path");
  assert.equal(grant?.path, w.file);
  assert.equal(w.saved().hearing, "openai");
  assert.equal(w.checks(), 1);
  await lostAfterCrash(w, { ...was, turns });
  assert.deepEqual(w.grant(), grant, "pressing the old card changed nothing");
  // what Settings shows: the approval is in use
  const shown = await w.status();
  assert.equal(shown.hearing.engine, "openai");
  assert.equal(shown.hearingKey?.source, "path");
  assert.equal(shown.hearingKey?.found, true);
  // asked again: in use, no card, no second check
  const again = await w.ask();
  assert.equal(again.body.configured, true, JSON.stringify(again.body));
  assert.equal(w.checks(), 1);
  assert.deepEqual(w.grant(), grant);
  assert.equal(await w.transcribe(), 200);
});

test("a Decline sent with a body, whole, garbled or cut short, directly or through Bloks Cloud, removes nothing, and Decline and Remove each do only their own", linux, async (t) => {
  const w = await hearingWorld(t, { relay: true });
  const phone = await w.relayApp("phone");
  // an approval, kept while its key file holds another key, and two cards
  // waiting in two conversations
  assert.equal((await w.approve(await w.offer(), w.tokens.phone)).status, 200);
  writeFileSync(w.file, "OPENAI_API_KEY=synthetic-other-key\n");
  const grant = w.grant();
  assert.equal(grant?.path, w.file);
  const one = await w.offer();
  const oneCard = await w.card(one);
  const other = await w.f.hire("Other agent");
  const turn = await w.f.begin(other, "Set up voice transcription with my key file");
  const asked = await w.setup(turn);
  assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
  const two = asked.body.offer.id as string;
  await w.f.finish(turn, other);
  const untouched = async (what: string) => {
    assert.deepEqual(w.grant(), grant, `${what}: the approval stays`);
    assert.equal(await w.cardState(one), "pending", `${what}: the first card waits`);
    assert.equal(await w.cardState(two, other), "pending", `${what}: the second card waits`);
  };
  const old = JSON.stringify({ offer: one, lane: oneCard.card.hearingOffer.laneId, message: oneCard.id });
  const garbled = old.slice(0, 12);
  // directly from the phone
  for (const [what, body] of [["whole", old], ["garbled", garbled]] as const) {
    const sent = await w.f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token: w.tokens.phone, body, headers: { "content-length": String(Buffer.byteLength(body)) } });
    assert.equal(sent.status, 400, `${what}: ${JSON.stringify(sent.body)}`);
    assert.match(sent.body.error, /^Remove takes no body, so nothing changed\./);
    await untouched(`directly, ${what}`);
  }
  await cutShort(w.f.h.url, "/api/speech/hearing-key", { host: `192.168.1.20:${new URL(w.f.h.url).port}`, authorization: `Bearer ${w.tokens.phone}` }, old);
  await untouched("directly, cut short");
  await cutShort(w.f.h.url, "/api/speech/hearing-key", { host: `192.168.1.20:${new URL(w.f.h.url).port}`, authorization: `Bearer ${w.tokens.phone}` }, old, 0);
  await untouched("directly, no body arrived");
  // through Bloks Cloud
  for (const [what, body] of [["whole", old], ["garbled", garbled]] as const) {
    const sent = await phone("/api/speech/hearing-key", { method: "DELETE", body });
    assert.equal(sent.status, 400, `${what}: ${await sent.clone().text()}`);
    await untouched(`through Bloks Cloud, ${what}`);
  }
  await cutShort(phone.url, "/api/speech/hearing-key", {}, old);
  await untouched("through Bloks Cloud, cut short");
  await cutShort(phone.url, "/api/speech/hearing-key", {}, old, 0);
  await untouched("through Bloks Cloud, no body arrived");
  // a Decline at an address that names no card
  assert.equal((await w.f.h.fetchRemote("/api/speech/hearing-key/offers/not%20a%20card", { method: "DELETE", token: w.tokens.phone })).status, 400);
  await untouched("no card named");
  // Decline at the card's own address, directly and through Bloks Cloud:
  // that card alone
  const declined = await w.decline(one, w.tokens.phone);
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.offer.state, "declined");
  assert.equal(await w.cardState(two, other), "pending");
  assert.deepEqual(w.grant(), grant);
  const relayed = await phone(`/api/speech/hearing-key/offers/${two}`, { method: "DELETE" });
  assert.equal(relayed.status, 200, await relayed.clone().text());
  assert.equal(await w.cardState(two, other), "declined");
  assert.deepEqual(w.grant(), grant);
  // and Remove, with no body: the approval goes
  assert.equal((await w.remove(w.tokens.phone)).status, 200);
  assert.equal(w.grant(), undefined);
  assert.equal(w.checks(), 1, "the key was checked once, at the first Approve");
});
