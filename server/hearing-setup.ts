// Hearing set up with a key file, on an agent's request and the owner's
// Approve (server/index.ts, setupHearing).
//
// The owner asks an agent, in their own conversation with it, to set up
// voice transcription, and the agent runs `bloks hearing setup --file`.
// The server reads none of the owner's words: the agent writes what the
// owner answers, so it could coach any sentence. It looks at the file's
// metadata, and shows the owner a card of its own: the file, what it is
// used for, where the key goes and who pays. Only Approve on that card,
// from the owner's paired phone or a browser signed in as them, lets
// Bloks read the file and send its key, and then only to OpenAI's own
// HTTPS endpoint.
//
// What the owner approves is one file, one key and one destination.
// Bloks reads OPENAI_API_KEY from that file each time it hears, and sends
// it only while the path still leads to the approved file, the file is
// still the server user's alone to change, and it holds the approved key
// (server/speech.ts). A changed key is another key: a path says nothing
// about its project, access or billing, so it waits for a new Approve.
//
// Here: the file checks and the one bounded read, the card's words, the
// check with OpenAI and the offers, which live in memory and end with
// the process. Settings, the conversation and the card are
// server/index.ts's.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { keyIn, keysFileSupported, KEYS_FILE_MAX_BYTES } from "./keys-file.ts";

/** The only place an approved key is ever sent. Not configurable: a key
 * approved under OpenAI's billing goes to OpenAI and nowhere else. */
export const OPENAI_ORIGIN = "https://api.openai.com";

/** How long a card waits for the owner. Long enough to see it on a
 * phone later; short enough that an old card is not a standing yes. */
export const OFFER_TTL_MS = 30 * 60_000;

/** Offers kept at once, across all conversations. */
export const MAX_OFFERS = 50;

/** The longest key file path shown, as named or as it resolves. Longer is
 * refused, never cut. */
export const MAX_PATH_CHARS = 512;

/** How long OpenAI has to answer the one check before the key is used. */
export const CHECK_TIMEOUT_MS = 10_000;

/** What setup answers where Bloks cannot read a key file at all. */
export const NOT_HERE = "Not available on this platform: Bloks reads a key file only on Linux. Nothing was read.";

/** Where the owner can approve, said on the card and to the agent. */
export const WHERE_TO_APPROVE = "Approve it in Bloks on a paired phone, or in a browser signed in to Bloks. The Bloks window on the computer Bloks runs on cannot approve it.";

export const keyHash = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

/** The approved file, as settings keep it: its resolved path, hashed. */
export const fileId = (resolved: string) => createHash("sha256").update("file\0").update(resolved).digest("hex");

// ── which file ─────────────────────────────────────────────────────────

/** Why a path cannot be shown to the owner as it is, or null when it can:
 * one plain absolute path, nothing invisible in it. Nothing is cut,
 * stripped or rewritten into another path. */
export function pathRefusal(path: string): string | null {
  if (path.length > MAX_PATH_CHARS) return `it is longer than ${MAX_PATH_CHARS} characters`;
  // control and format characters (bidirectional marks included), any
  // space but a plain one, line and paragraph separators, and a plain
  // space at either end
  if (/\p{C}/u.test(path) || /\p{Z}/u.test(path.replace(/ /g, "")) || path.startsWith(" ") || path.endsWith(" ")) {
    return "it has invisible, control or unusual space characters";
  }
  if (!isAbsolute(path)) return "it is not absolute";
  if (normalize(path) !== path || (path.length > 1 && path.endsWith("/"))) return "it has . or .. parts, or a doubled or trailing slash";
  return null;
}

/** The key file as the agent proposed it, refused unless it is a path
 * the owner can be shown exactly. Nothing is read. */
export function checkSourcePath(raw: unknown): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw) {
    return { ok: false, error: "Name the file that holds OPENAI_API_KEY with --file, as an absolute path. Nothing was read." };
  }
  const why = pathRefusal(raw);
  return why ? { ok: false, error: `That path cannot be shown for approval: ${why}. Nothing was read.` } : { ok: true, path: raw };
}

/** What a file must be for its key to be approved or used: a regular
 * file of at most 64 KiB, owned by the user Bloks runs as, which no
 * group or other user can change. Null when it is that, else why not. */
export function fileRefusal(stat: Pick<BigIntStats, "size" | "uid" | "mode"> & { isFile(): boolean }, euid: number): string | null {
  if (!stat.isFile()) return "it is not a regular file";
  if (stat.size > BigInt(KEYS_FILE_MAX_BYTES)) return `it is larger than ${KEYS_FILE_MAX_BYTES / 1024} KiB`;
  if (stat.uid !== BigInt(euid)) return "it belongs to another user than the one Bloks runs as";
  if ((stat.mode & 0o022n) !== 0n) return "its group or other users can change it";
  return null;
}

/** The file as the owner was shown it. Any change to the file, its
 * permissions or its owner moves the change time. */
export interface FileIdentity {
  resolved: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

const identityOf = (resolved: string, s: BigIntStats): FileIdentity => ({
  resolved, dev: String(s.dev), ino: String(s.ino), size: String(s.size), mtimeNs: String(s.mtimeNs), ctimeNs: String(s.ctimeNs),
});

export const sameFile = (a: FileIdentity, b: FileIdentity) =>
  a.resolved === b.resolved && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const euid = () => process.geteuid?.() ?? -1;

export type FileLook =
  | { ok: true; identity: FileIdentity; changedAt: number }
  | { ok: false; error: string };

/** The file a path leads to, by its metadata alone: nothing in it is
 * read. What the card shows, and what Approve must find again. */
export function lookAtKeyFile(path: string): FileLook {
  if (!keysFileSupported()) return { ok: false, error: NOT_HERE };
  let resolved: string;
  let stat: BigIntStats;
  try {
    resolved = realpathSync(path);
  } catch {
    return { ok: false, error: `${path} does not lead to a file Bloks can open. Nothing was read.` };
  }
  const unshown = pathRefusal(resolved);
  if (unshown) return { ok: false, error: `${path} leads to a file whose path cannot be shown for approval: ${unshown}. Nothing was read.` };
  try {
    stat = statSync(resolved, { bigint: true });
  } catch {
    return { ok: false, error: `${path} does not lead to a file Bloks can open. Nothing was read.` };
  }
  const refused = fileRefusal(stat, euid());
  if (refused) return { ok: false, error: `${path} cannot hold a key for hearing: ${refused}. Nothing was read.` };
  return { ok: true, identity: identityOf(resolved, stat), changedAt: Number(stat.mtimeMs) };
}

/** One bounded read of a key file, and what came of it. `read` says
 * whether any of its bytes were read; the key is only ever in `key`. */
export type KeyRead =
  | { state: "ok"; key: string; identity: FileIdentity; read: true }
  /** Nothing of it could be found or opened, or it holds no key. */
  | { state: "missing"; read: boolean }
  /** The path leads elsewhere than the approved file. */
  | { state: "moved"; read: false }
  /** Its owner, permissions, type or size are not ones a key may be in. */
  | { state: "unsafe"; read: false; why: string }
  /** It is not the file the owner was shown, or it changed while read. */
  | { state: "changed"; read: boolean };

/** Whether `path` still leads to `resolved`: a link pointed elsewhere, or
 * gone, while the file was opened or read, does not. */
function leadsTo(path: string, resolved: string): boolean {
  try {
    return realpathSync(path) === resolved;
  } catch {
    return false;
  }
}

/**
 * Reads OPENAI_API_KEY from the file `path` leads to, once and bounded,
 * only if it leads to the expected file (by its hashed resolved path in
 * use, or exactly the file shown on the card at Approve), checked before
 * anything of it is opened. The file must still pass fileRefusal, and its
 * descriptor, its resolved path and `path` itself, resolved again, must
 * show the same file before and after the read; otherwise what was read
 * is dropped. Linux only, as the procfs check of the opened path is
 * (server/keys-file.ts).
 */
export function readKeyFile(path: string, expect: { id: string } | { identity: FileIdentity }): KeyRead {
  if (!keysFileSupported()) return { state: "missing", read: false };
  let fd: number | undefined;
  let read = false;
  try {
    const resolved = realpathSync(path);
    if ("id" in expect ? fileId(resolved) !== expect.id : resolved !== expect.identity.resolved) return { state: "moved", read: false };
    const before = statSync(resolved, { bigint: true });
    const refused = fileRefusal(before, euid());
    if (refused) return { state: "unsafe", read: false, why: refused };
    const shown = identityOf(resolved, before);
    if ("identity" in expect && !sameFile(shown, expect.identity)) return { state: "changed", read: false };
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(identityOf(resolved, opened), shown) || readlinkSync(`/proc/self/fd/${fd}`) !== resolved || !leadsTo(path, resolved)) {
      return { state: "changed", read: false };
    }
    const buf = Buffer.alloc(KEYS_FILE_MAX_BYTES + 1);
    let got = 0;
    read = true;
    for (;;) {
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (!n) break;
      got += n;
      if (got > KEYS_FILE_MAX_BYTES) return { state: "changed", read };
    }
    const after = statSync(resolved, { bigint: true });
    if (
      !sameFile(identityOf(resolved, fstatSync(fd, { bigint: true })), shown) || !sameFile(identityOf(resolved, after), shown) || fileRefusal(after, euid()) ||
      !leadsTo(path, resolved)
    ) {
      return { state: "changed", read };
    }
    const key = keyIn(buf.subarray(0, got).toString("utf8"), "OPENAI_API_KEY");
    buf.fill(0);
    return key ? { state: "ok", key, identity: shown, read } : { state: "missing", read };
  } catch {
    return { state: "missing", read };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// ── what the owner is shown ───────────────────────────────────────────

export interface OfferWords {
  /** The path as the agent proposed it. */
  path: string;
  /** The file it led to when the card was made. */
  identity: FileIdentity;
  /** That file's last change, in milliseconds. */
  changedAt: number;
  /** When the owner approved the key this one replaces, if it does. */
  changedSince?: number;
}

export const OFFER_TITLE = "Set up OpenAI transcription with a key file?";

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The card, every word of it the server's, never the key. Each path is
 * on a line of its own, exactly as it is. */
export function offerText(o: OfferWords): string {
  return [
    ...(o.changedSince ? [`The OpenAI key in this file changed since you approved it on ${utc(o.changedSince)}, so Bloks stopped using it.`] : []),
    "An agent proposes the OpenAI API key in this file for hearing:",
    o.path,
    ...(o.identity.resolved !== o.path ? ["That path leads to this file:", o.identity.resolved] : []),
    `Last changed ${utc(o.changedAt)}.`,
    `Approve lets Bloks read OPENAI_API_KEY from that file now and send it to OpenAI (${OPENAI_ORIGIN}) once to check it. ` +
      "After that Bloks reads it there each time it hears, and sends it only to OpenAI, to turn your calls, meeting notes, dictation and voice messages into text. Approve also selects OpenAI for hearing.",
    "OpenAI bills the project that owns this key for each recording it transcribes. Bloks has not verified which project that is.",
    "Agents never get the key, and voices, speech and models never use it, though Bloks does not control who else can read the file. " +
      "Bloks stops using it if the key in the file changes, or if anyone but the user Bloks runs as can change the file.",
    WHERE_TO_APPROVE,
  ].join("\n");
}

// ── the one check before any recording ─────────────────────────────────

export type KeyCheck = { ok: true } | { ok: false; rejected: boolean; status?: number; why: string };

/**
 * Whether OpenAI lists models for this key: the one request made before
 * the owner's first recording, to OpenAI's own endpoint, with no
 * redirect followed. Only a 200 counts, and it shows only that the key
 * lists models; whether it may transcribe shows on the first recording.
 * Any other answer, a 403 included, proves nothing about the key and
 * leaves it unused. Never the provider's words: they can echo the key.
 */
export async function checkWithOpenAI(key: string, request: typeof fetch = fetch): Promise<KeyCheck> {
  let res: Response;
  try {
    res = await request(`${OPENAI_ORIGIN}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, rejected: false, why: "OpenAI could not be reached to check the key" };
  }
  await res.body?.cancel().catch(() => {});
  if (res.status === 200) return { ok: true };
  if (res.status === 401) return { ok: false, rejected: true, status: 401, why: "OpenAI did not accept this key (401)" };
  return { ok: false, rejected: false, status: res.status, why: `OpenAI answered ${res.status}, which does not show that this key works` };
}

// ── what an approval writes over ───────────────────────────────────────

/** The two settings an approval writes, which hear and which key file:
 * an approval writes only if neither moved while its key was checked. */
export function hearingBasis(speech: Record<string, unknown> | undefined): string {
  const s = speech ?? {};
  return createHash("sha256").update(JSON.stringify([s.hearing ?? null, s.hearingKey ?? null])).digest("hex");
}

// ── the cards waiting on the owner ─────────────────────────────────────

export type OfferState = "pending" | "applying" | "approved" | "declined" | "replaced" | "expired" | "failed" | "revoked";

export interface HearingOffer extends OfferWords {
  id: string;
  botId: string;
  laneId: string;
  /** The owner's message the agent's turn answered. */
  instructionId: string;
  createdAt: number;
  expiresAt: number;
  /** The registry's epoch when it was made: Remove, a restore and a key
   * saved in Settings move it. */
  epoch: number;
  state: OfferState;
  /** How far an approval got: what an ending says was read or sent.
   * "sending": the check with OpenAI began and has no answer, so the key
   * may or may not have reached it. "sent": OpenAI answered. */
  progress: "none" | "read" | "sending" | "sent";
  /** What happened, in words for the owner and the agent. */
  outcome?: string;
  /** The card in the conversation. */
  cardMessageId?: string;
}

/** Why an offer ended, and how far its approval got: nothing read, read
 * and not sent, on its way to OpenAI to check, or sent once to OpenAI and
 * answered. */
export function endedText(offer: Pick<HearingOffer, "progress">, why: string): string {
  return `${why} ${
    offer.progress === "sent" ? "The key had already been sent to OpenAI once to check it, and nothing was saved."
      : offer.progress === "sending" ? "Bloks had begun sending the key to OpenAI once to check it, so OpenAI may have received it, and nothing was saved."
        : offer.progress === "read" ? "The file had been read, but nothing was sent and nothing was saved."
          : "Nothing was read or changed."
  }`;
}

/** Offers in memory: a restart ends every one, which is what the owner
 * then sees on a button that is pressed. One per conversation. */
export class HearingOffers {
  private readonly offers = new Map<string, HearingOffer>();
  /** Moved by Remove, a restore and a key saved in Settings. An approval
   * begun before any of them writes nothing. */
  epoch = 0;

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Keeps a new offer; any other still waiting in its conversation is
   * replaced. Returns the ones it replaced or pushed out. */
  add(offer: HearingOffer): HearingOffer[] {
    this.expire();
    const ended: HearingOffer[] = [];
    for (const o of this.offers.values()) {
      if (o.laneId === offer.laneId && o.state === "pending") {
        o.state = "replaced";
        o.outcome = endedText(o, "A newer request replaced this one.");
        ended.push(o);
      }
    }
    this.offers.set(offer.id, offer);
    for (const [id, o] of this.offers) {
      if (this.offers.size <= MAX_OFFERS) break;
      // one being checked stays until it settles
      if (o.state === "applying") continue;
      if (o.state === "pending") {
        o.state = "expired";
        o.outcome = endedText(o, "This request expired.");
        ended.push(o);
      }
      this.offers.delete(id);
    }
    return ended;
  }

  get(id: string): HearingOffer | undefined {
    this.expire();
    return this.offers.get(id);
  }

  /** The card still open in a conversation, if any. */
  openIn(laneId: string): HearingOffer | undefined {
    this.expire();
    return [...this.offers.values()].find((o) => o.laneId === laneId && (o.state === "pending" || o.state === "applying"));
  }

  settle(offer: HearingOffer, state: OfferState, outcome: string): void {
    offer.state = state;
    offer.outcome = outcome;
  }

  /** Every waiting offer ends, and an approval being checked writes
   * nothing. Returns the ones it ended. */
  revokeAll(why: string): HearingOffer[] {
    this.epoch++;
    const ended: HearingOffer[] = [];
    for (const o of this.offers.values()) {
      if (o.state === "pending" || o.state === "applying") {
        o.state = "revoked";
        o.outcome = endedText(o, why);
        ended.push(o);
      }
    }
    return ended;
  }

  private expire(): void {
    const now = this.now();
    for (const o of this.offers.values()) {
      if (o.state === "pending" && now > o.expiresAt) {
        o.state = "expired";
        o.outcome = endedText(o, "This request expired.");
      }
    }
  }
}
