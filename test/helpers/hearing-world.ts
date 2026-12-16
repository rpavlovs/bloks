// A Bloks server with a fake OpenAI and three of the owner's paired
// devices, for the hearing setup tests (test/hearing-setup.test.ts and
// test/hearing-boundaries.test.ts). It counts what reaches OpenAI and
// what the server does with the key file, and can hold the one check with
// OpenAI, send an Approve's body in two parts, and add a Telegram stub,
// browser sessions at a web door, a crash right after the grant is saved,
// a failing settings write or another platform.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { startRemoteProxy } from "../../electron/remote.mjs";
import { controlledChain, type ChainTurn } from "./agent-chain.ts";
import { fakeOidc } from "./fake-oidc.ts";
import { sealedRelay } from "./sealed-relay.ts";
import { telegramStub, waitFor } from "./telegram-native.ts";

export const linux = { skip: process.platform !== "linux", timeout: 240_000 };
export const KEY = "synthetic-hearing-key";
export const BOT_TOKEN = "12345:TEST_ONLY_TOKEN";
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const helper = (name: string) => new URL(`./${name}`, import.meta.url).href;

export interface WorldOptions {
  telegram?: boolean;
  /** Browser sessions signed in as the owner at a web door: each one's
   * name, and how many milliseconds it lasts from the start. */
  web?: Record<string, number>;
  /** The server dies right after a grant is saved, while armed. */
  crashAfterGrant?: boolean;
  /** A settings write holding this text fails once, while armed. */
  writeFault?: string;
  /** What process.platform says in the server. */
  platform?: string;
  /** Bloks Cloud between the owner's devices and the server. */
  relay?: boolean;
  /** A member of a shared room with a device of their own. */
  member?: boolean;
  /** Retarget named.env while key.env is read, when armed. */
  retargetDuringRead?: boolean;
}

export type Answer = { status: number; body: any };

export async function hearingWorld(t: TestContext, opts: WorldOptions = {}) {
  // ── OpenAI, as far as Bloks reaches it ──
  const checks: string[] = [];
  const heard: string[] = [];
  let holdNext = false;
  const held: ServerResponse[] = [];
  const provider = createServer((req, res) => {
    const auth = String(req.headers.authorization ?? "");
    req.resume();
    req.on("end", () => {
      if (req.url === "/v1/models") {
        checks.push(auth);
        if (holdNext) { holdNext = false; held.push(res); return; }
        return void res.writeHead(auth.includes("invalid") ? 401 : 200).end("{}");
      }
      if (req.url === "/v1/audio/transcriptions") {
        heard.push(auth);
        if (auth.includes("invalid")) return void res.writeHead(401).end("{}");
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "synthetic transcript" }));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const res of held.splice(0)) res.destroy(); provider.closeAllConnections(); provider.close(); });
  const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

  // ── the key file, outside the workspace, every look at it written down ──
  const keys = realpathSync(mkdtempSync(join(tmpdir(), "bloks-hearing-keys-")));
  t.after(() => rmSync(keys, { recursive: true, force: true }));
  const file = join(keys, "key.env");
  writeFileSync(file, `OPENAI_API_KEY=${KEY}\n`, { mode: 0o600 });
  const audit = join(keys, "audit.log");
  writeFileSync(audit, "");
  const arm = join(keys, "armed");

  const tg = opts.telegram ? await telegramStub(t) : undefined;
  const tokens = { phone: randomBytes(24).toString("hex"), laptop: randomBytes(24).toString("hex"), tablet: randomBytes(24).toString("hex") };
  const devices = Object.entries(tokens).map(([id, token]) => ({ id, name: `Owner ${id}`, hash: sha(token), pairedAt: 1 }));
  const memberToken = randomBytes(24).toString("hex");
  const memberDevices = opts.member ? [{ id: "member-device", name: "Member", hash: sha(memberToken), pairedAt: 1, personId: "p_member" }] : [];
  const relay = opts.relay ? await sealedRelay() : undefined;
  if (relay) t.after(() => relay.stop());
  let door = "";
  let webEnv: Record<string, string> = {};
  let idp: Awaited<ReturnType<typeof fakeOidc>> | undefined;
  if (opts.web) {
    idp = await fakeOidc();
    t.after(() => idp!.close());
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    door = `http://127.0.0.1:${port}`;
    webEnv = {
      BLOKS_WEB_URL: door, BLOKS_WEB_LISTEN: `127.0.0.1:${port}`, BLOKS_OIDC_ISSUER: idp.issuer,
      BLOKS_OIDC_CLIENT_ID: idp.clientId, BLOKS_OIDC_CLIENT_SECRET: idp.clientSecret, BLOKS_OIDC_OWNER: "owner-sub",
    };
  }
  const preloads = [
    "telegram-fetch.mjs", "hearing-read-audit.mjs",
    ...(opts.crashAfterGrant ? ["crash-after-grant.mjs"] : []),
    ...(opts.writeFault ? ["config-write-fault.mjs"] : []),
    ...(opts.platform ? ["platform.mjs"] : []),
    ...(opts.retargetDuringRead ? ["hearing-retarget-read.mjs"] : []),
  ];
  const f = await controlledChain(t, {
    brief: { enabled: false },
    remote: { enabled: true, devices, ...(memberDevices.length ? { memberDevices } : {}) },
    ...(relay ? { relay: { enabled: true, url: relay.url, agentToken: "fixture-relay-agent", clientToken: "fixture-relay-client" } } : {}),
  }, {
    NODE_OPTIONS: preloads.map((name) => `--import=${helper(name)}`).join(" "),
    // a key file's key goes to api.openai.com, which telegram-fetch.mjs
    // sends here; a pasted key goes to the speech address
    BLOKS_TEST_SPEECH_URL: providerUrl,
    BLOKS_OPENAI_SPEECH_URL: providerUrl,
    BLOKS_TEST_HEARING_WATCH: file,
    BLOKS_TEST_HEARING_AUDIT: audit,
    ...(tg ? { BLOKS_TEST_TELEGRAM_URL: tg.url } : {}),
    ...(opts.crashAfterGrant ? { BLOKS_TEST_CRASH_AFTER_GRANT: arm } : {}),
    ...(opts.writeFault ? { BLOKS_TEST_CONFIG_FAULT: arm, BLOKS_TEST_CONFIG_FAULT_MARKER: opts.writeFault } : {}),
    ...(opts.platform ? { BLOKS_TEST_AS_PLATFORM: opts.platform } : {}),
    ...(opts.retargetDuringRead ? {
      BLOKS_TEST_HEARING_ARM: arm, BLOKS_TEST_HEARING_LINK: join(keys, "named.env"),
      BLOKS_TEST_HEARING_OTHER: join(keys, "other.env"),
    } : {}),
    ...webEnv,
  });
  // browser sessions, read when the server starts
  const web: Record<string, string> = {};
  const lasts: Record<string, number> = {};
  if (opts.web) {
    const now = Date.now();
    const sessions = Object.entries(opts.web).map(([name, ms]) => {
      web[name] = randomBytes(32).toString("base64url");
      lasts[name] = now + ms;
      return { hash: sha(web[name]), personId: "owner", issuer: idp!.issuer, subject: "owner-sub", createdAt: now, expiresAt: now + ms };
    });
    writeFileSync(join(f.home, ".bloks", "web-sign-in.json"), JSON.stringify({ links: [], sessions }));
  }
  if (opts.member) {
    writeFileSync(join(f.home, ".bloks", "people.json"), JSON.stringify({
      people: [{ id: "p_member", name: "Member", createdAt: 1, relayTokenHash: sha(memberToken) }], memberships: [], invites: [], knocks: [],
    }));
  }
  if (opts.web || opts.member) await f.restart();
  if (relay) await relay.connection;
  const bot = await f.hire("Test agent");
  if (tg) {
    const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: BOT_TOKEN, enabled: true, botId: bot.id, pair: true }) });
    tg.say(pair.pairing);
    await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
    await pause(100);
  }
  const lines = () => readFileSync(audit, "utf8").split("\n").filter(Boolean);

  const w = {
    f, bot, file, keys, tokens, memberToken, door, web, tg: tg!,
    /** When each browser session runs out. */
    expires: (session: string) => lasts[session],
    /** The one check with OpenAI: each key it was asked about. */
    checks: () => checks.length,
    checked: () => [...checks],
    /** Recordings sent to OpenAI: each key that sent one. */
    heard: () => [...heard],
    holdNextCheck: () => { holdNext = true; },
    checkHeld: () => held.length > 0,
    releaseCheck: (status = 200) => { for (const res of held.splice(0)) res.writeHead(status).end("{}"); },
    /** The held check's connection drops with no answer. */
    dropCheck: () => { for (const res of held.splice(0)) res.destroy(); },
    /** Times the server opened the key file, and looked up where it leads. */
    opens: () => lines().filter((line) => line === "openSync").length,
    looks: () => lines().filter((line) => line === "realpathSync").length,
    arm: () => writeFileSync(arm, ""),
    armed: () => existsSync(arm),
    /** Hearing as saved in config.json. */
    saved: () => (JSON.parse(readFileSync(join(f.home, ".bloks/config.json"), "utf8"))?.speech ?? {}) as Record<string, any>,
    grant: () => w.saved().hearingKey as Record<string, any> | undefined,
    status: async () => (await f.h.json("/api/config")).speech as Record<string, any>,
    async setup(turn: ChainTurn, body: Record<string, unknown> = { file }): Promise<Answer> {
      const res = await f.agent(turn, "/api/agent/hearing/setup", body);
      return { status: res.status, body: await res.json().catch(() => ({})) };
    },
    /** The owner asks here, and the agent asks for a card with `path`. */
    async ask(path = file, words = "Set up voice transcription with my key file") {
      const turn = await f.begin(bot, words);
      const asked = await w.setup(turn, { file: path });
      await f.finish(turn, bot);
      return asked;
    },
    /** The same, when a card is what it must come to: the card's id. */
    async offer(path = file) {
      const asked = await w.ask(path);
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
      return asked.body.offer.id as string;
    },
    /** A card as its conversation shows it: the agent's, or `of`. */
    async card(id: string, of: { id: string } = bot) {
      return (await f.messages(of)).find((m: any) => m.card?.hearingOffer?.id === id) as any;
    },
    async cardState(id: string, of: { id: string } = bot) {
      return (await w.card(id, of))?.card.hearingOffer.state as string | undefined;
    },
    approve: (id: string, token: string, headers: Record<string, string> = {}) =>
      f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, headers, body: JSON.stringify({ source: "path", id }) }),
    /** Decline, at the card's own address, with no body. */
    decline: (id: string, token: string, where?: { lane: string; message: string }) =>
      f.h.fetchRemote(`/api/speech/hearing-key/offers/${id}${where ? `?${new URLSearchParams(where)}` : ""}`, { method: "DELETE", token }),
    remove: (token: string) => f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token }),
    unpair: async (id: string) => (await f.h.fetch(`/api/pair/devices/${id}`, { method: "DELETE" })).status,
    /** A device paired the ordinary way, by a code: its token. */
    async pair(name: string) {
      await f.h.fetch("/api/pair", { method: "PUT", body: JSON.stringify({ enabled: true }) });
      const started = await f.h.json("/api/pair/start", { method: "POST" });
      const claimed = await f.h.fetchRemote("/api/pair/claim", { method: "POST", body: JSON.stringify({ code: started.code, device: name }) });
      assert.ok(claimed.body?.token, JSON.stringify(claimed.body));
      return claimed.body.token as string;
    },
    /** A recording from the computer: the status it answered. */
    transcribe: async () => (await f.h.fetch("/api/speech/transcribe", { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1]) })).status,
    /** Settings, Voices, as the app saves it. */
    save: (speech: Record<string, unknown>) => f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech }) }),
    /** The Bloks app on one of the owner's devices, reaching the server
     * through Bloks Cloud. */
    async relayApp(device: keyof typeof tokens) {
      const files = mkdtempSync(join(tmpdir(), "bloks-hearing-relay-ui-"));
      t.after(() => rmSync(files, { recursive: true, force: true }));
      writeFileSync(join(files, "index.html"), "<!doctype html><title>Fixture</title>");
      const app = await startRemoteProxy({ relayUrl: relay!.url, relayToken: "fixture-relay-client", deviceId: device, deviceToken: tokens[device] }, { staticDir: files });
      t.after(() => app.stop());
      const url = `http://127.0.0.1:${app.port}`;
      return Object.assign((path: string, init: RequestInit = {}) => fetch(`${url}${path}`, { ...init, headers: { "content-type": "application/json" } }), { url });
    },
    /** A browser signed in as the owner at the web door. */
    browser(session: string) {
      return (path: string, init: RequestInit = {}) =>
        fetch(`${door}${path}`, { ...init, headers: { "content-type": "application/json", origin: door, cookie: `bloks_session=${web[session]}` } });
    },
    /** An Approve whose body arrives in two parts. Once its first part is
     * in and the server is waiting for the rest, `finish` sends the rest. */
    async halfApprove(id: string, from: { token: string } | { session: string }) {
      const body = JSON.stringify({ source: "path", id });
      const viaDoor = "session" in from;
      const port = Number(new URL(viaDoor ? door : f.h.url).port);
      const headers: Record<string, string> = { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
      if ("session" in from) {
        headers.origin = door;
        headers.cookie = `bloks_session=${web[from.session]}`;
      } else {
        headers.host = `192.168.1.20:${port}`;
        headers.authorization = `Bearer ${from.token}`;
      }
      const req = httpRequest({ host: "127.0.0.1", port, path: "/api/speech/hearing-key", method: "PUT", headers });
      let answered = false;
      const answer = new Promise<Answer>((resolve, reject) => {
        req.on("response", (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            answered = true;
            let parsed: unknown = data;
            try { parsed = JSON.parse(data); } catch { /* not JSON */ }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        });
        req.on("error", reject);
      });
      const half = Math.floor(body.length / 2);
      req.write(body.slice(0, half));
      await pause(400);
      // still waiting: the request was let in, and its body is awaited
      assert.equal(answered, false, "the server answered before the whole Approve arrived");
      return { finish: () => { req.end(body.slice(half)); return answer; } };
    },
  };
  return w;
}

export type HearingWorld = Awaited<ReturnType<typeof hearingWorld>>;

/** A DELETE's body for fetchRemote: Node sends one only with its length. */
export function deleteBody(value: unknown): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(value);
  return { body, headers: { "content-length": String(Buffer.byteLength(body)) } };
}

/** How an ending says how far the key got: a check with OpenAI begun and
 * not answered, and one OpenAI answered. */
export const SENDING = "Bloks had begun sending the key to OpenAI once to check it, so OpenAI may have received it, and nothing was saved.";
export const SENT = "The key had already been sent to OpenAI once to check it, and nothing was saved.";

/** What a card this process does not hold says when it is pressed, and
 * what the agent is told of it when it asks about the message again. */
export const LOST_CARD = "This request is no longer open: it expired, or Bloks restarted. This press read and changed nothing. Whether an Approve before that got further is not known here: Settings, Voices shows what hearing uses now.";
export const LOST_LOOKUP = "This request is no longer open: it expired, or Bloks restarted. Whether an Approve before that got further is not known here: Settings, Voices shows what hearing uses now.";

/** A request whose body stops halfway, from a sender that then hangs up. */
export async function cutShort(url: string, path: string, headers: Record<string, string>, body: string, bytes = Math.floor(body.length / 2)): Promise<void> {
  const { hostname, port } = new URL(url);
  const req = httpRequest({
    host: hostname, port, path, method: "DELETE",
    headers: { "content-type": "application/json", ...headers, "content-length": String(Buffer.byteLength(body)) },
  });
  req.on("error", () => {});
  req.flushHeaders();
  req.write(body.slice(0, bytes));
  await pause(300);
  req.destroy();
  await pause(300);
}

/** What the server says to an Approve from a device or browser that is no
 * longer signed in as the owner once the request has arrived. */
export const NO_LONGER_SIGNED_IN = "This device or browser is no longer signed in to Bloks as you, so nothing was read or changed.";
