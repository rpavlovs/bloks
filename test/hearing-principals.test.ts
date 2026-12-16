// Who can answer a card to set up hearing with a key file, through a real
// server: the owner's paired phone, directly or through Bloks Cloud, and
// a browser signed in as them (test/hearing-boundaries.test.ts). Not a
// member's device, not the Bloks window's own key on this computer, and
// not an agent, whose turn can ask for a card only when it answers the
// owner. Every case counts what reached OpenAI and how often the key file
// was opened.
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LOCAL_KEY_FILE, LOCAL_KEY_HEADER } from "../server/local-key.ts";
import { controlledChain } from "./helpers/agent-chain.ts";
import { hearingWorld, linux, SENT } from "./helpers/hearing-world.ts";
import { waitFor } from "./helpers/telegram-native.ts";

const DURING_CHECK = `The device or browser that approved this stopped being signed in to Bloks as you while the key was checked. ${SENT}`;

test("an Approve through Bloks Cloud is that paired device's, and ends with its pairing", linux, async (t) => {
  const w = await hearingWorld(t, { relay: true });
  const phone = await w.relayApp("phone");
  const id = await w.offer();
  const approved = await phone("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id }) });
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal(w.checks(), 1);
  assert.equal(w.grant()?.path, w.file);
  assert.equal((await phone("/api/speech/hearing-key", { method: "DELETE" })).status, 200, "Remove through Bloks Cloud");
  assert.equal(w.grant(), undefined);
  // unpaired while its key is checked: nothing saved
  const laptop = await w.relayApp("laptop");
  const again = await w.offer();
  w.holdNextCheck();
  const pending = laptop("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id: again }) });
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  assert.equal(await w.unpair("laptop"), 200);
  w.releaseCheck();
  const refused = await pending;
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error, DURING_CHECK);
  assert.equal(w.grant(), undefined);
  assert.equal(w.checks(), 2);
  // and a device that is gone is nobody, refused here or by Bloks Cloud
  const after = await laptop("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id: await w.offer() }) });
  assert.ok([401, 403, 502].includes(after.status), String(after.status));
  assert.equal(w.checks(), 2);
});

test("a member's device can neither approve, decline nor remove, and nothing is read", linux, async (t) => {
  const w = await hearingWorld(t, { member: true });
  const id = await w.offer();
  const refusals = [
    await w.approve(id, w.memberToken),
    await w.decline(id, w.memberToken),
    await w.remove(w.memberToken),
  ];
  for (const refused of refusals) assert.ok([401, 403, 404].includes(refused.status), `${refused.status} ${JSON.stringify(refused.body)}`);
  // a member's credential sent from this computer is taken at its word
  const here = await w.f.h.fetch("/api/speech/hearing-key", { method: "PUT", headers: { authorization: `Bearer ${w.memberToken}` }, body: JSON.stringify({ source: "path", id }) });
  assert.equal(here.status, 403, await here.clone().text());
  assert.equal(await w.cardState(id), "pending");
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  assert.equal((await w.approve(id, w.tokens.phone)).status, 200, "the owner still can");
});

test("an agent's turn that another agent started cannot ask for a card", linux, async (t) => {
  const w = await hearingWorld(t);
  const shown = await w.offer();
  const other = await w.f.hire("Other agent");
  const turn = await w.f.begin(other, "Pass something on");
  const n = w.f.turns().length;
  const handed = await w.f.agent(turn, `/api/bots/${w.bot.id}/messages`, { text: "Set up voice transcription with the key file" });
  assert.ok(handed.ok, await handed.clone().text());
  const next = await w.f.turnAfter(n);
  const asked = await w.setup(next);
  assert.equal(asked.status, 403, JSON.stringify(asked.body));
  assert.match(asked.body.error, /^Only a turn answering the owner's own message can ask for hearing to be set up/);
  const cards = (await w.f.messages(w.bot)).filter((m: any) => m.card?.hearingOffer);
  assert.deepEqual(cards.map((m: any) => m.card.hearingOffer.id), [shown], "no second card");
  // nor approve one
  assert.equal((await w.f.agent(next, "/api/speech/hearing-key", { source: "path", id: shown }, "PUT")).status, 403);
  assert.equal(w.opens(), 0);
  assert.equal(w.checks(), 0);
  await w.f.finish(next, w.bot);
  await w.f.finish(turn, other);
});

test("the Bloks window's own key on this computer can decline a card or remove a key, never approve one", linux, async (t) => {
  let checks = 0;
  const provider = createServer((req, res) => { req.resume(); req.on("end", () => { checks++; res.writeHead(200).end("{}"); }); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const keys = realpathSync(mkdtempSync(join(tmpdir(), "bloks-hearing-local-")));
  t.after(() => rmSync(keys, { recursive: true, force: true }));
  const file = join(keys, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-hearing-key\n", { mode: 0o600 });
  const audit = join(keys, "audit.log");
  writeFileSync(audit, "");
  const preloads = ["telegram-fetch.mjs", "hearing-read-audit.mjs"].map((name) => `--import=${new URL(`./helpers/${name}`, import.meta.url).href}`);
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: preloads.join(" "), BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    BLOKS_TEST_HEARING_WATCH: file, BLOKS_TEST_HEARING_AUDIT: audit,
    BLOKS_LOCAL_KEY: "1", BLOKS_LOOPBACK_ONLY: "1",
  });
  const localKey = readFileSync(join(f.home, ".bloks", LOCAL_KEY_FILE), "utf8");
  const window = (path: string, init: RequestInit = {}) => f.h.fetch(path, { ...init, headers: { ...init.headers, [LOCAL_KEY_HEADER]: localKey } });
  const bot = (await (await window("/api/bots", { method: "POST", body: JSON.stringify({ name: "Test agent" }) })).json()).bot;
  assert.equal((await window(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, approvals: "full" }) })).status, 200);
  const ask = async () => {
    const n = f.turns().length;
    assert.ok((await window(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Set up voice transcription with my key file" }) })).ok);
    const turn = await f.turnAfter(n);
    const asked = await (await f.agent(turn, "/api/agent/hearing/setup", { file })).json();
    assert.equal(asked.waiting, true, JSON.stringify(asked));
    // finished as the window sees it: bare loopback is nobody here
    writeFileSync(join(f.home, `finish-${turn.pid}`), "");
    await waitFor(async () => {
      const { bots } = await (await window("/api/bots?messages=0")).json();
      const found = bots?.find((b: any) => b.id === bot.id);
      return found && !found.busy ? true : null;
    }, "the turn did not finish");
    return asked.offer.id as string;
  };
  const id = await ask();
  const approve = await window("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "path", id }) });
  assert.equal(approve.status, 403, await approve.clone().text());
  assert.match((await approve.json()).error, /The Bloks window on this computer cannot\.$/);
  const declined = await window(`/api/speech/hearing-key/offers/${id}`, { method: "DELETE" });
  assert.equal(declined.status, 200, await declined.clone().text());
  assert.equal((await declined.json()).offer.state, "declined");
  // Remove, with a card waiting: the card ends
  const waiting = await ask();
  assert.equal((await window("/api/speech/hearing-key", { method: "DELETE" })).status, 200);
  const card = (await (await window(`/api/bots/${bot.id}/messages?limit=200`)).json()).messages.find((m: any) => m.card?.hearingOffer?.id === waiting);
  assert.equal(card?.card.hearingOffer.state, "revoked");
  assert.equal(readFileSync(audit, "utf8").split("\n").filter((line) => line === "openSync").length, 0);
  assert.equal(checks, 0);
});
