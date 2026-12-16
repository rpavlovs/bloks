// Hearing set up with a key file (server/hearing-setup.ts), without a
// server: which paths and files may be shown and read, that what Approve
// reads is the file the owner was shown, the card's words, the one check
// with OpenAI, the offers in memory, and that an approved file is used
// only while it leads to the approved file, only the server user can
// change it and it holds the approved key (server/speech.ts).
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../server/config.ts";
import {
  checkSourcePath, checkWithOpenAI, endedText, fileId, fileRefusal, hearingBasis, HearingOffers, keyHash, lookAtKeyFile, MAX_OFFERS, NOT_HERE,
  OFFER_TTL_MS, OPENAI_ORIGIN, offerText, pathRefusal, readKeyFile, sameFile, WHERE_TO_APPROVE, type FileIdentity, type FileLook, type HearingOffer,
  type KeyRead,
} from "../server/hearing-setup.ts";
import { keysFileSupported } from "../server/keys-file.ts";
import { hear, hearer, hearingKeyStatus, nobodyHears, pathGrantKey, speak, speechConfigured } from "../server/speech.ts";

const linux = { skip: process.platform !== "linux" };
/** Long enough for a file's change time to move on any filesystem. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

function folder(t: { after: (fn: () => void) => void }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hearing-setup-unit-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** What was opened and read under `dir` while `run` ran, and each path
 * opened. */
async function watching<T>(dir: string, run: () => T | Promise<T>): Promise<{ result: T; opened: number; reads: number; resolved: number; paths: string[] }> {
  const real = { openSync: fs.openSync, readSync: fs.readSync, realpathSync: fs.realpathSync };
  const mine = new Set<number>();
  const paths: string[] = [];
  let opened = 0, reads = 0, resolved = 0;
  const patched = fs as unknown as Record<string, unknown>;
  patched.openSync = (path: fs.PathLike, ...rest: unknown[]) => {
    const fd = (real.openSync as (...a: unknown[]) => number)(path, ...rest);
    if (String(path).startsWith(dir)) { opened++; mine.add(fd); paths.push(String(path)); }
    return fd;
  };
  patched.readSync = (fd: number, ...rest: unknown[]) => {
    if (mine.has(fd)) reads++;
    return (real.readSync as (...a: unknown[]) => number)(fd, ...rest);
  };
  const realpath = (path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path).startsWith(dir)) resolved++;
    return (real.realpathSync as (...a: unknown[]) => string)(path, ...rest);
  };
  realpath.native = real.realpathSync.native;
  patched.realpathSync = realpath;
  syncBuiltinESMExports();
  try {
    return { result: await run(), opened, reads, resolved, paths };
  } finally {
    Object.assign(patched, real);
    syncBuiltinESMExports();
  }
}

test("a key file path is shown exactly as it is, or refused", () => {
  for (const value of [
    "relative/key.env", "./key.env", "/tmp/../key.env", "/tmp/./key.env", "/tmp//key.env", "/tmp/keys/",
    "/tmp/key\nother", "/tmp/key\u0001", "/tmp/key\tenv", "/tmp/‮key.env", "/tmp/⁦key", "/tmp/‎key", "/tmp/​key",
    "/tmp/ key", "/tmp/ key", "/tmp/ key", "/tmp/﻿key", "/tmp/　key", " /tmp/key", "/tmp/key ", "/" + "a".repeat(512),
  ]) {
    assert.notEqual(pathRefusal(value), null, JSON.stringify(value));
    assert.equal(checkSourcePath(value).ok, false, JSON.stringify(value));
  }
  for (const value of [undefined, null, 5, "", {}]) assert.equal(checkSourcePath(value).ok, false);
  assert.deepEqual(checkSourcePath("/tmp/key file.env"), { ok: true, path: "/tmp/key file.env" });
  assert.equal(pathRefusal("/" + "a".repeat(511)), null, "512 characters is the longest shown");
});

test("only a small regular file that the server user alone can change may hold a key", () => {
  const stat = (over: Partial<{ file: boolean; size: bigint; uid: bigint; mode: bigint }> = {}) => {
    const s = { file: true, size: 100n, uid: 1000n, mode: 0o100600n, ...over };
    return { isFile: () => s.file, size: s.size, uid: s.uid, mode: s.mode };
  };
  assert.equal(fileRefusal(stat(), 1000), null);
  assert.equal(fileRefusal(stat({ mode: 0o100644n }), 1000), null, "others may read it; the card says Bloks does not control who reads it");
  assert.match(fileRefusal(stat({ file: false }), 1000)!, /not a regular file/);
  assert.equal(fileRefusal(stat({ size: 64n * 1024n }), 1000), null);
  assert.match(fileRefusal(stat({ size: 64n * 1024n + 1n }), 1000)!, /larger than 64 KiB/);
  assert.match(fileRefusal(stat({ uid: 0n }), 1000)!, /another user/);
  assert.match(fileRefusal(stat({ mode: 0o100620n }), 1000)!, /group or other users can change it/);
  assert.match(fileRefusal(stat({ mode: 0o100602n }), 1000)!, /group or other users can change it/);
});

test("a file is judged by its metadata alone, and nothing of a refused one is opened", linux, async (t) => {
  const dir = folder(t);
  const ok = join(dir, "key.env");
  writeFileSync(ok, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  const cases: Array<[string, () => string, RegExp]> = [
    ["group-writable", () => { const p = join(dir, "group.env"); writeFileSync(p, "OPENAI_API_KEY=x\n"); chmodSync(p, 0o620); return p; }, /group or other users can change it/],
    ["world-writable", () => { const p = join(dir, "world.env"); writeFileSync(p, "OPENAI_API_KEY=x\n"); chmodSync(p, 0o602); return p; }, /group or other users can change it/],
    ["a directory", () => { const p = join(dir, "folder"); mkdirSync(p); return p; }, /not a regular file/],
    ["a FIFO", () => { const p = join(dir, "pipe"); execFileSync("mkfifo", ["-m", "600", p]); return p; }, /not a regular file/],
    ["over 64 KiB", () => { const p = join(dir, "big.env"); writeFileSync(p, `OPENAI_API_KEY=x\n${"#".repeat(64 * 1024)}`, { mode: 0o600 }); return p; }, /larger than 64 KiB/],
    ["missing", () => join(dir, "nothing.env"), /does not lead to a file/],
    ["a link to an unshowable name", () => {
      const target = join(dir, "key‮.env");
      writeFileSync(target, "OPENAI_API_KEY=x\n", { mode: 0o600 });
      const link = join(dir, "plain-name.env");
      symlinkSync(target, link);
      return link;
    }, /cannot be shown for approval/],
  ];
  for (const [name, make, why] of cases) {
    const path = make();
    const seen = await watching(dir, () => lookAtKeyFile(path));
    assert.equal(seen.result.ok, false, name);
    if (!seen.result.ok) assert.match(seen.result.error, why, name);
    assert.equal(seen.opened, 0, `${name}: nothing opened`);
    // and Approve, had it come to that, opens nothing of it either
    const read = await watching(dir, () => readKeyFile(path, { id: fileId(path) }));
    assert.equal(read.result.state === "ok", false, name);
    assert.equal(read.result.read, false, name);
    assert.equal(read.opened, 0, `${name}: nothing opened at Approve`);
  }
  const link = join(dir, "link.env");
  symlinkSync(ok, link);
  const look = lookAtKeyFile(link);
  assert.ok(look.ok);
  assert.equal(look.identity.resolved, ok, "the card shows the file the link leads to");
});

test("Approve reads only the file shown, and nothing of one that changed after it was shown", linux, async (t) => {
  const dir = folder(t);
  const swaps: Array<[string, (path: string, other: string) => void, "changed" | "moved" | "unsafe" | "missing"]> = [
    ["rewritten in place", (p) => writeFileSync(p, "OPENAI_API_KEY=fixture-longer-key\n"), "changed"],
    ["rewritten in place at the same size", (p) => writeFileSync(p, "OPENAI_API_KEY=fixture-two\n"), "changed"],
    ["touched", (p) => utimesSync(p, new Date(), new Date(Date.now() + 60_000)), "changed"],
    ["made group-writable and back", (p) => { chmodSync(p, 0o620); chmodSync(p, 0o600); }, "changed"],
    ["replaced with the same key", (p) => { const next = `${p}.next`; writeFileSync(next, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 }); renameSync(next, p); }, "changed"],
    ["left group-writable", (p) => chmodSync(p, 0o620), "unsafe"],
    ["removed", (p) => rmSync(p), "missing"],
  ];
  for (const [name, swap, expected] of swaps) {
    const path = join(dir, `${name.replace(/\W+/g, "-")}.env`);
    writeFileSync(path, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
    const look = lookAtKeyFile(path);
    assert.ok(look.ok, name);
    await tick();
    swap(path, "");
    const seen = await watching(dir, () => readKeyFile(path, { identity: look.identity }));
    assert.equal(seen.result.state, expected, name);
    assert.equal(seen.result.read, false, `${name}: nothing read`);
    assert.equal(seen.opened, 0, `${name}: nothing opened`);
  }
  // a link the card showed, pointed at another file holding the same key
  const one = join(dir, "one.env");
  const two = join(dir, "two.env");
  const link = join(dir, "named.env");
  writeFileSync(one, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  writeFileSync(two, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  symlinkSync(one, link);
  const shown = lookAtKeyFile(link);
  assert.ok(shown.ok);
  rmSync(link);
  symlinkSync(two, link);
  const retargeted = await watching(dir, () => readKeyFile(link, { identity: shown.identity }));
  assert.equal(retargeted.result.state, "moved");
  assert.equal(retargeted.opened, 0);
  // and unchanged, it is read once
  rmSync(link);
  symlinkSync(one, link);
  const again = await watching(dir, () => readKeyFile(link, { identity: shown.identity }));
  assert.equal(again.result.state, "ok");
  assert.equal(again.opened, 1);
  if (again.result.state === "ok") {
    assert.equal(again.result.key, "fixture-one");
    assert.ok(sameFile(again.result.identity, shown.identity));
  }
});

test("a file that changes, or a link pointed elsewhere, while it is read is not used", linux, async (t) => {
  const dir = folder(t);
  const path = join(dir, "key.env");
  writeFileSync(path, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  const look = lookAtKeyFile(path);
  assert.ok(look.ok);
  const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "path", id: fileId(path), label: "key.env", at: 1, path, keyHash: keyHash("fixture-one"), origin: OPENAI_ORIGIN } } };
  const real = fs.readSync;
  /** Runs `run`, doing `change` in the middle of the first read. */
  const during = async <T>(change: () => void, run: () => T | Promise<T>) => {
    let once = true;
    (fs as unknown as Record<string, unknown>).readSync = (fd: number, ...rest: unknown[]) => {
      const n = (real as (...a: unknown[]) => number)(fd, ...rest);
      if (once) {
        once = false;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
        change();
      }
      return n;
    };
    syncBuiltinESMExports();
    try { return await run(); }
    finally { (fs as unknown as Record<string, unknown>).readSync = real; syncBuiltinESMExports(); }
  };
  const append = () => fs.appendFileSync(path, "# changed\n");
  // at Approve: read, then dropped, and said so
  const atApprove = await during(append, () => readKeyFile(path, { identity: look.identity }));
  assert.equal(atApprove.state, "changed");
  assert.equal(atApprove.read, true);
  // in use: nothing is sent
  writeFileSync(path, "OPENAI_API_KEY=fixture-one\n");
  const originalFetch = globalThis.fetch;
  const sent: Array<string | null> = [];
  globalThis.fetch = async (_url, init) => { sent.push(new Headers(init?.headers).get("authorization")); return Response.json({ text: "fixture" }); };
  t.after(() => { globalThis.fetch = originalFetch; });
  await during(append, () => assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg")));
  assert.equal(sent.length, 0, "a key read while its file changed is never sent");
  await hear(cfg, new Uint8Array([1]), "audio/ogg");
  assert.equal(sent.length, 1, "once it stands still, the same approved key works");

  // the path is a link, pointed at another file with the same key during
  // the read; the file it led to stays as it was
  const one = join(dir, "one.env");
  const two = join(dir, "two.env");
  const link = join(dir, "named.env");
  writeFileSync(one, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  writeFileSync(two, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  symlinkSync(one, link);
  const shown = lookAtKeyFile(link);
  assert.ok(shown.ok);
  const retarget = () => { rmSync(link); symlinkSync(two, link); };
  const restore = () => { rmSync(link); symlinkSync(one, link); };
  const linked: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "path", id: fileId(one), label: "named.env", at: 1, path: link, keyHash: keyHash("fixture-one"), origin: OPENAI_ORIGIN } } };
  // at Approve: dropped, so nothing goes to OpenAI to check it
  const atApproveLinked = await during(retarget, () => readKeyFile(link, { identity: shown.identity }));
  assert.equal(atApproveLinked.state, "changed");
  assert.equal(atApproveLinked.read, true);
  restore();
  assert.equal(lookAtKeyFile(link).ok, true);
  // in use: dropped, and nothing is sent
  const before = sent.length;
  const inUse = await during(retarget, () => pathGrantKey(linked));
  assert.equal(inUse?.state, "missing", "a file read as it changed holds no usable key");
  restore();
  await during(retarget, () => assert.rejects(hear(linked, new Uint8Array([1]), "audio/ogg")));
  assert.equal(sent.length, before, "a key read while its link moved is never sent");
  restore();
  // pointed back between uses, the approved file is used again
  await hear(linked, new Uint8Array([1]), "audio/ogg");
  assert.deepEqual(sent.slice(before), ["Bearer fixture-one"]);
  assert.equal(readFileSync(one, "utf8"), "OPENAI_API_KEY=fixture-one\n", "the file the link led to was never changed");
});

test("an approved file is used only while it leads to the approved file, only its user can change it, and it holds the approved key", linux, async (t) => {
  const dir = folder(t);
  const source = join(dir, "one.env");
  const other = join(dir, "two.env");
  const link = join(dir, "selected.env");
  writeFileSync(source, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  writeFileSync(other, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  symlinkSync(source, link);
  const look = lookAtKeyFile(link);
  assert.ok(look.ok);
  const label = "~/owner-only/hearing.env";
  const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "path", id: fileId(look.identity.resolved), label, at: 1, path: link, keyHash: keyHash("fixture-one"), origin: OPENAI_ORIGIN } } };
  // said to whoever sent a recording, and to agents: never the file
  const unnamed = (error: Error) => !error.message.includes(label) && !error.message.includes(dir);
  const sent: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
  const originalFetch = globalThis.fetch;
  const answer = (res: () => Response) => {
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      return res();
    };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  // a speech address set for the server does not move where this key goes
  const override = process.env.BLOKS_OPENAI_SPEECH_URL;
  process.env.BLOKS_OPENAI_SPEECH_URL = "http://127.0.0.1:9";
  t.after(() => { if (override === undefined) delete process.env.BLOKS_OPENAI_SPEECH_URL; else process.env.BLOKS_OPENAI_SPEECH_URL = override; });
  answer(() => Response.json({ text: "fixture" }));
  const used = async () => {
    const before = sent.length;
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.deepEqual(sent.slice(before), [{ url: `${OPENAI_ORIGIN}/v1/audio/transcriptions`, authorization: "Bearer fixture-one", redirect: "error" }]);
  };
  const unused = async (state: string, words: RegExp) => {
    const before = sent.length;
    assert.equal(pathGrantKey(cfg)?.state, state);
    assert.equal(hearer(cfg), null);
    assert.match(nobodyHears(cfg), words);
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), unnamed);
    assert.equal(sent.length, before, `${state}: nothing sent`);
  };
  await used();
  // others can change it now: not used, and Settings says why
  chmodSync(source, 0o620);
  await unused("unsafe", /can now be changed by someone other than the user Bloks runs as/);
  assert.equal(hearingKeyStatus(cfg).hearingKey?.unsafe, true);
  chmodSync(source, 0o602);
  await unused("unsafe", /someone other than the user Bloks runs as/);
  // safe again, with the approved key: used again
  chmodSync(source, 0o600);
  await used();
  // replaced whole, safely, with the same key: still the approved key
  writeFileSync(`${source}.next`, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  renameSync(`${source}.next`, source);
  await used();
  // another key: never sent, and never another key in its place
  writeFileSync(`${source}.next`, "OPENAI_API_KEY=fixture-two\n", { mode: 0o600 });
  renameSync(`${source}.next`, source);
  await unused("changed", /^The approved OpenAI key or its source changed, so Bloks is not using it\./);
  writeFileSync(`${source}.next`, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  renameSync(`${source}.next`, source);
  await used();
  // the same path, pointed at another file with the identical key
  rmSync(link);
  symlinkSync(other, link);
  await unused("changed", /^The approved OpenAI key or its source changed/);
  rmSync(link);
  await unused("missing", /^The approved transcription key is unavailable\. Check its source in Settings, Voices\.$/);
  symlinkSync(source, link);
  await used();
  // the only place it goes, and a refusal says nothing of the file
  answer(() => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/elsewhere" } }));
  await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"));
  answer(() => new Response(null, { status: 403 }));
  await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), (error: Error) => {
    assert.match(error.message, /^OpenAI did not accept the key from the approved key file\. Put a working key in that file, then ask an agent to set up hearing again\.$/);
    return unnamed(error);
  });
  assert.equal(pathGrantKey(cfg)?.state, "ok", "a refused recording does not end the approval");
  // hearing only: no voices, no speech, with this key alone
  const configured = speechConfigured(cfg);
  assert.equal(configured.openai, false, "OpenAI voices are not offered on a hearing key");
  assert.equal(configured.hearing.engine, "openai");
  const before = sent.length;
  await assert.rejects(speak(cfg, { provider: "openai", id: "alloy" }, "Hello"), /no OpenAI speech key/);
  assert.equal(sent.length, before, "speaking never sends it");
});

test("each request reads an approved file once, failed reads included, and none reuses another's read", linux, async (t) => {
  const dir = folder(t);
  const path = join(dir, "key.env");
  writeFileSync(path, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "path", id: fileId(path), label: "key.env", at: 1, path, keyHash: keyHash("fixture-one"), origin: OPENAI_ORIGIN } } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ text: "fixture" });
  t.after(() => { globalThis.fetch = originalFetch; });
  const states: Array<[string, () => void]> = [
    ["usable", () => {}],
    ["unsafe", () => chmodSync(path, 0o620)],
    ["holding another key", () => { chmodSync(path, 0o600); writeFileSync(path, "OPENAI_API_KEY=fixture-two\n"); }],
    ["gone", () => rmSync(path)],
  ];
  for (const [name, make] of states) {
    make();
    for (const [what, run] of [
      ["status", () => speechConfigured(cfg)],
      ["a recording", () => hear(cfg, new Uint8Array([1]), "audio/ogg").catch(() => null)],
      ["why nothing hears", () => nobodyHears(cfg)],
    ] as const) {
      const seen = await watching(dir, run as () => unknown);
      // one look resolves the path, and resolves it again after opening
      // and after reading the file
      assert.ok(seen.opened <= 1, `${name}, ${what}: at most one open`);
      assert.equal(seen.resolved, 1 + 2 * seen.opened, `${name}, ${what}: one look at the file`);
    }
  }
});

test("a status read opens the approved key file once, also when the keys file named at launch is that file or leads to it", linux, async (t) => {
  const dir = folder(t);
  const approved = join(dir, "approved.env");
  const alias = join(dir, "alias.env");
  const other = join(dir, "keys.env");
  writeFileSync(approved, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  writeFileSync(other, "OPENAI_API_KEY=fixture-keys\n", { mode: 0o600 });
  symlinkSync(approved, alias);
  const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "path", id: fileId(approved), label: "approved.env", at: 1, path: approved, keyHash: keyHash("fixture-one"), origin: OPENAI_ORIGIN } } };
  const env = { file: process.env.BLOKS_KEYS_FILE, atomic: process.env.BLOKS_KEYS_FILE_ATOMIC };
  t.after(() => {
    if (env.file === undefined) delete process.env.BLOKS_KEYS_FILE; else process.env.BLOKS_KEYS_FILE = env.file;
    if (env.atomic === undefined) delete process.env.BLOKS_KEYS_FILE_ATOMIC; else process.env.BLOKS_KEYS_FILE_ATOMIC = env.atomic;
  });
  const launchedWith = (file?: string) => {
    if (file) { process.env.BLOKS_KEYS_FILE = file; process.env.BLOKS_KEYS_FILE_ATOMIC = "1"; }
    else { delete process.env.BLOKS_KEYS_FILE; delete process.env.BLOKS_KEYS_FILE_ATOMIC; }
  };
  const opens = (seen: { paths: string[] }, file: string) => seen.paths.filter((path) => path === file).length;
  for (const [name, file] of [["no keys file", undefined], ["the approved file", approved], ["a link to it", alias]] as const) {
    launchedWith(file);
    const status = await watching(dir, () => speechConfigured(cfg));
    assert.deepEqual(status.paths, [approved], `${name}: the approved file, opened once`);
    assert.equal(status.result.hearingKey?.found, true, name);
    assert.equal(status.result.hearingKeyOffer, undefined, `${name}: nothing offered twice`);
    // with the request's own read of it, nothing is opened again
    const read = pathGrantKey(cfg);
    assert.equal((await watching(dir, () => speechConfigured(cfg, read))).opened, 0, `${name}: a read given is the only one`);
  }
  // others can change it: not opened at all, under either name
  chmodSync(approved, 0o620);
  for (const file of [approved, alias]) {
    launchedWith(file);
    const unsafe = await watching(dir, () => speechConfigured(cfg));
    assert.equal(unsafe.opened, 0, "an unsafe approved file is never opened");
    assert.equal(unsafe.result.hearingKey?.unsafe, true);
    assert.equal(unsafe.result.hearingKeyOffer, undefined);
  }
  chmodSync(approved, 0o600);
  // a keys file that is another file: each read once, and still offered
  // on its own, as before
  launchedWith(other);
  const distinct = await watching(dir, () => speechConfigured(cfg));
  assert.equal(opens(distinct, approved), 1);
  assert.equal(opens(distinct, other), 1);
  assert.equal(distinct.opened, 2);
  assert.equal(distinct.result.hearingKey?.source, "path");
  assert.deepEqual(distinct.result.hearingKeyOffer, { source: "file", label: other, id: fileId(other) });
});

test("the card says what is approved, where the key goes, who pays and where to approve, in the server's words", () => {
  const identity: FileIdentity = { resolved: "/home/me/secrets/openai.env", dev: "1", ino: "2", size: "40", mtimeNs: "0", ctimeNs: "0" };
  const at = Date.UTC(2026, 11, 16, 10, 20, 30);
  const plain = offerText({ path: "/home/me/secrets/openai.env", identity, changedAt: at });
  const lines = plain.split("\n");
  assert.ok(lines.includes("/home/me/secrets/openai.env"), "the path on a line of its own");
  assert.ok(lines.includes("An agent proposes the OpenAI API key in this file for hearing:"), "proposed, not claimed as the owner's words");
  assert.ok(!plain.includes("That path leads to"));
  assert.ok(lines.includes("Last changed 2026-12-16 10:20 UTC."));
  assert.ok(plain.includes(OPENAI_ORIGIN));
  assert.match(plain, /calls, meeting notes, dictation and voice messages/);
  assert.match(plain, /OpenAI bills the project that owns this key/);
  assert.match(plain, /Bloks has not verified which project that is/);
  assert.match(plain, /Agents never get the key, and voices, speech and models never use it/);
  assert.match(plain, /Approve also selects OpenAI for hearing/);
  assert.ok(lines.includes(WHERE_TO_APPROVE));
  assert.match(WHERE_TO_APPROVE, /paired phone/);
  assert.match(WHERE_TO_APPROVE, /The Bloks window on the computer Bloks runs on cannot approve it/);
  const linked = offerText({ path: "/home/me/project/.env", identity, changedAt: at, changedSince: Date.UTC(2026, 11, 1, 8, 0) });
  const parts = linked.split("\n");
  assert.equal(parts[0], "The OpenAI key in this file changed since you approved it on 2026-12-01 08:00 UTC, so Bloks stopped using it.");
  assert.deepEqual(parts.slice(2, 5), ["/home/me/project/.env", "That path leads to this file:", "/home/me/secrets/openai.env"]);
  assert.doesNotMatch(plain + linked, /[—–]/);
});

test("the one check with OpenAI goes to its own endpoint, and only a 200 counts", async () => {
  for (const status of [200, 401, 403, 429, 500]) {
    const seen: { url?: string; init?: RequestInit; cancelled?: boolean } = {};
    const result = await checkWithOpenAI("fixture-key", async (url, init) => {
      seen.url = String(url);
      seen.init = init;
      const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("fixture-key was not accepted")); }, cancel() { seen.cancelled = true; } });
      return new Response(body, { status });
    });
    assert.equal(seen.url, `${OPENAI_ORIGIN}/v1/models`);
    assert.equal(seen.init?.redirect, "error");
    assert.ok(seen.init?.signal, "it has a time limit");
    assert.equal(new Headers(seen.init?.headers).get("authorization"), "Bearer fixture-key");
    assert.equal(seen.cancelled, true, "the provider's words are never read");
    assert.equal(result.ok, status === 200);
    if (!result.ok) {
      assert.equal(result.rejected, status === 401);
      assert.ok(!result.why.includes("fixture-key"));
    }
  }
  const failed = await checkWithOpenAI("fixture-key", async () => { throw new Error("redirect or network failure"); });
  assert.deepEqual(failed, { ok: false, rejected: false, why: "OpenAI could not be reached to check the key" });
});

test("offers end by replacement, time, the bound and revocation, and say how far an approval got", () => {
  let now = 1_000;
  const registry = new HearingOffers(() => now);
  const offer = (id: string, laneId: string): HearingOffer => ({
    id, botId: "bot", laneId, instructionId: id, createdAt: now, expiresAt: now + OFFER_TTL_MS, epoch: registry.epoch, state: "pending", progress: "none",
    path: "/tmp/key", identity: { resolved: "/tmp/key", dev: "1", ino: "1", size: "1", mtimeNs: "1", ctimeNs: "1" }, changedAt: 1,
  });
  const first = offer("one", "lane");
  const elsewhere = offer("other", "lane-2");
  registry.add(first);
  registry.add(elsewhere);
  const second = offer("two", "lane");
  assert.deepEqual(registry.add(second), [first], "a newer card replaces the one waiting in its own conversation only");
  assert.equal(first.outcome, "A newer request replaced this one. Nothing was read or changed.");
  assert.equal(elsewhere.state, "pending");
  second.state = "applying";
  assert.deepEqual(registry.add(offer("three", "lane")), [], "one being checked is not replaced");
  assert.equal(second.state, "applying");
  // the bound: the oldest waiting ones go, one being checked stays
  for (let i = 0; i < MAX_OFFERS + 5; i++) registry.add(offer(`many-${i}`, `lane-many-${i}`));
  assert.equal(registry.get("two")?.state, "applying");
  assert.equal(registry.get("other"), undefined);
  assert.equal(elsewhere.state, "expired");
  // time
  now += OFFER_TTL_MS + 1;
  const late = registry.get(`many-${MAX_OFFERS + 4}`);
  assert.equal(late?.state, "expired");
  assert.equal(late?.outcome, "This request expired. Nothing was read or changed.");
  assert.equal(registry.get("two")?.state, "applying", "an approval being checked does not expire under it");
  // revocation ends one being checked too, and says what it had done
  const epoch = registry.epoch;
  second.progress = "sent";
  const fresh = offer("fresh", "lane-fresh");
  registry.add(fresh);
  fresh.progress = "read";
  assert.deepEqual(registry.revokeAll("Removed.").map((o) => o.id).sort(), ["fresh", "two"]);
  assert.equal(registry.epoch, epoch + 1);
  assert.equal(second.outcome, "Removed. The key had already been sent to OpenAI once to check it, and nothing was saved.");
  assert.equal(fresh.outcome, "Removed. The file had been read, but nothing was sent and nothing was saved.");
  assert.equal(endedText({ progress: "none" }, "Declined."), "Declined. Nothing was read or changed.");
  assert.equal(
    endedText({ progress: "sending" }, "Declined."),
    "Declined. Bloks had begun sending the key to OpenAI once to check it, so OpenAI may have received it, and nothing was saved.",
    "a request with no answer may or may not have reached OpenAI",
  );
});

test("an approval writes over only which service hears and which key file it uses", () => {
  const base = { hearing: "auto", openaiKey: "one", useDiscoveredOpenAI: false, voice: "a" };
  assert.notEqual(hearingBasis(base), hearingBasis({ ...base, hearing: "openai" }));
  assert.notEqual(hearingBasis(base), hearingBasis({ ...base, hearingKey: { source: "path", id: "x" } }));
  assert.equal(hearingBasis(base), hearingBasis({ ...base, openaiKey: "two", useDiscoveredOpenAI: true, voice: "b" }));
  assert.equal(hearingBasis(undefined), hearingBasis({}));
});

test("where a key file cannot be read safely, nothing is looked at or read", linux, async (t) => {
  const dir = folder(t);
  const path = join(dir, "key.env");
  writeFileSync(path, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
  const look = lookAtKeyFile(path);
  assert.ok(look.ok);
  const identity = look.identity;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  for (const elsewhere of ["darwin", "win32"]) {
    Object.defineProperty(process, "platform", { ...platform, value: elsewhere });
    try {
      assert.equal(keysFileSupported(), false);
      const seen = await watching(dir, (): [FileLook, KeyRead] => [lookAtKeyFile(path), readKeyFile(path, { identity })]);
      assert.deepEqual(seen.result[0], { ok: false, error: NOT_HERE });
      assert.deepEqual(seen.result[1], { state: "missing", read: false });
      assert.equal(seen.resolved + seen.opened, 0, elsewhere);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  }
  assert.equal(keysFileSupported(), true);
});

test("the command and the guide offer hearing setup only where Bloks can read a key file", (t) => {
  const dir = folder(t);
  const preload = `--import=${new URL("./helpers/platform.mjs", import.meta.url).href}`;
  const cli = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));
  const skills = new URL("../server/skills.ts", import.meta.url).href;
  for (const platform of ["linux", "darwin", "win32"]) {
    const env = { HOME: dir, PATH: process.env.PATH ?? "", BLOKS_DATA_DIR: join(dir, platform), BLOKS_TEST_AS_PLATFORM: platform };
    const help = spawnSync(process.execPath, [preload, cli, "help"], { encoding: "utf8", env });
    assert.equal(help.status, 0, help.stderr);
    const commands: Array<{ name: string; about: string }> = JSON.parse(help.stdout).commands;
    const hearing = commands.find((c) => c.name === "hearing");
    assert.equal(Boolean(hearing), platform === "linux", platform);
    const guide = spawnSync(process.execPath, [preload, "--input-type=module", "-e",
      `const { builtinSkill, BLOKS_GUIDE } = await import(${JSON.stringify(skills)}); process.stdout.write(builtinSkill(BLOKS_GUIDE).body);`], { encoding: "utf8", env });
    assert.equal(guide.status, 0, guide.stderr);
    assert.equal(guide.stdout.includes("`hearing setup"), platform === "linux", platform);
    if (platform === "linux") {
      // what the agent is told: it asks, the owner decides on the card, where
      assert.match(hearing!.about, /Bloks reads none of their words, so nothing they say or type sets it up/);
      assert.match(hearing!.about, /on a paired phone or in a browser signed in to Bloks; the Bloks window on this computer cannot approve it/);
      const from = guide.stdout.indexOf("When the owner asks here to set up voice transcription");
      const end = "not in the Bloks window on this computer.";
      const said = guide.stdout.slice(from, guide.stdout.indexOf(end, from) + end.length);
      assert.ok(from >= 0 && said.length > 200, said);
      assert.match(said, /Pass exactly the file they named, or tell them which one you chose/);
      assert.match(said, /nothing they say or type sets it up/);
      assert.match(said, /they approve it on a paired phone or in a browser signed in to Bloks/);
      assert.doesNotMatch(hearing!.about + said, /Telegram|reads their words|[\u2014\u2013]/);
    }
  }
});
