// Turns cut off by Bloks stopping, as the list on disk keeps them, and
// what each one gets when Bloks starts again (server/cut-off.ts; GitHub
// 160). The whole round trip, through a real restart, is in
// restart-recovery.test.ts.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  carryOnTarget,
  carryOnText,
  cutOffAgainNotice,
  cutOffNotice,
  notPickedUpNotice,
  recoveryFor,
  RESTART_TEXT,
  SLEPT_TEXT,
  TurnsInFlight,
  type TurnInFlight,
} from "../server/cut-off.ts";
import { MAX_QUEUED_RECOVERY_MS, MAX_TURNS_IN_FLIGHT } from "../server/limits.ts";

const scratch = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), "bloks-cutoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "turns-in-flight.json");
};

const turn = (over: Partial<TurnInFlight> = {}): TurnInFlight => ({
  laneId: "lane1",
  botId: "bot1",
  startedAt: 1_000,
  seenAt: 1_000,
  ...over,
});

test("a turn is on disk from its start to its end, and nothing else ever takes it off", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", requester: "owner", instanceId: "claude", session: "sess-1", startedAt: 5 }, 5);
  list.tool("lane1", "Bash: npm publish", 6);
  // a crash here: a fresh read of the file is all the next start has
  const after = new TurnsInFlight(file).get("lane1");
  assert.equal(after?.tool, "Bash: npm publish");
  assert.equal(after?.session, "sess-1");
  assert.equal(after?.seenAt, 6);

  list.tool("lane1", null);
  assert.equal(new TurnsInFlight(file).get("lane1")?.tool, undefined, "a call that reported back is not the one in flight");
  list.end("lane1");
  assert.deepEqual(new TurnsInFlight(file).all(), []);
});

test("a stop on the way out is not the turn ending", (t) => {
  // Engines shut down on SIGTERM end their turns as they go. Reading
  // those endings as the turns finishing would make a clean quit the one
  // stop that loses them.
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.close();
  list.end("lane1");
  assert.equal(new TurnsInFlight(file).all().length, 1);
});

test("Stop is remembered until the turn ends, so a stop Bloks did not live to finish stays a stop", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.stop("lane1");
  const left = new TurnsInFlight(file).get("lane1")!;
  assert.equal(left.stopped, true);
  assert.equal(recoveryFor(left, 2, { agent: {}, lane: true }), "drop");
});

test("a turn being picked up stays on the list, whole, for a start that never gets to its turn", (t) => {
  const file = scratch(t);
  const started = () => new TurnsInFlight(file);
  const first = started();
  first.begin({ laneId: "lane1", botId: "bot1", roomId: "room1", requester: "p_sam", instanceId: "claude", session: "sess-1", startedAt: 1 }, 1);
  first.tool("lane1", "Bash: npm publish", 2);
  const cut = started().get("lane1")!;

  // every start that gets no further sets out on it again, its engine
  // having heard nothing of it
  for (let start = 0; start < 3; start++) {
    assert.deepEqual(started().pickUp("lane1"), { ...cut, picking: true });
    const left = started().get("lane1")!;
    assert.deepEqual(left, { ...cut, picking: true });
    assert.equal(recoveryFor(left, 3, { agent: {}, lane: true }), "continue");
  }
  assert.equal(started().pickUp("lane2"), null, "nothing there to pick up");
});

test("the turn that goes on with a pickup takes its place, written first, and has yet to check its last step", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.tool("lane1", "Bash: npm publish", 2);
  const pickup = list.pickUp("lane1")!;
  assert.equal(list.holds(pickup), true);
  list.begin({ laneId: "lane1", botId: "bot1", carriedOn: true, startedAt: 3 }, 3, pickup);
  const going = new TurnsInFlight(file).get("lane1")!;
  assert.equal(going.picking, undefined, "its turn began, so it is not waiting for one");
  assert.equal(going.tool, "Bash: npm publish");
  // cut off from here on, it may have done something: the person decides
  assert.equal(recoveryFor(going, 4, { agent: {}, lane: true }), "ask");
  assert.equal(list.holds(pickup), false);
  // what the turn does itself is what it was last doing
  list.tool("lane1", "Read: package.json", 4);
  list.tool("lane1", null, 5);
  assert.equal(new TurnsInFlight(file).get("lane1")?.tool, undefined);

  // a turn that is not a pickup has nothing to check
  list.tool("lane1", "Bash: npm publish", 6);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 7 }, 7);
  assert.equal(list.get("lane1")?.tool, undefined);
});

test("a pickup overtaken by anything else touches nothing of it", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane1")!;
  // a newer turn began in the lane meanwhile
  list.begin({ laneId: "lane1", botId: "bot1", requester: "owner", startedAt: 2 }, 2);
  const newer = list.get("lane1");
  assert.equal(list.holds(pickup), false);
  list.letGo(pickup);
  assert.throws(() => list.begin({ laneId: "lane1", botId: "bot1", carriedOn: true, startedAt: 3 }, 3, pickup), /stopped before it could pick up/);
  assert.equal(list.get("lane1"), newer);
  assert.deepEqual(new TurnsInFlight(file).get("lane1"), newer);
  // and so does an earlier pickup of the same turn, set out on again
  const again = list.pickUp("lane1")!;
  assert.equal(list.holds(pickup), false);
  assert.equal(list.holds(again), true);
});

test("a pickup that comes to nothing is let go of, but not on Bloks' way out", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.letGo(list.pickUp("lane1")!);
  assert.deepEqual(new TurnsInFlight(file).all(), []);

  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane1")!;
  assert.equal(list.closed, false);
  list.close();
  assert.equal(list.closed, true);
  list.letGo(pickup);
  // and nothing of it begins, since nothing of that would be written
  assert.throws(() => list.begin({ laneId: "lane1", botId: "bot1", carriedOn: true, startedAt: 2 }, 2, pickup), /Bloks is stopping/);
  assert.equal(new TurnsInFlight(file).get("lane1")?.picking, true);
});

test("a Stop before the pickup's turn begins is a stop like any other", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane1")!;
  list.stop("lane1");
  assert.equal(list.holds(pickup), false);
  assert.equal(recoveryFor(new TurnsInFlight(file).get("lane1")!, 2, { agent: {}, lane: true }), "drop");
});

test("Continue counts from when it is pressed, and changes nothing else of the turn", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", requester: "p_sam", instanceId: "claude", session: "sess-1", serviceMessages: ["m1"], carriedOn: true, startedAt: 1 }, 1);
  list.tool("lane1", "Bash: npm publish", 1);
  list.offer(list.get("lane1")!, { noticeId: "n1", threadId: "lane1" }, 2);
  const now = 5 * MAX_QUEUED_RECOVERY_MS;
  const { waiting: _waiting, ...cut } = list.get("lane1")!;
  const pressed = list.press("lane1", now)!;
  assert.deepEqual(pressed, { ...cut, byYou: true, picking: true, seenAt: now });
  assert.equal(list.press("lane1", now), null, "a second press found it waiting");
  // Bloks stopping before it starts does not ask the person twice
  const left = new TurnsInFlight(file).get("lane1")!;
  assert.deepEqual(left, pressed);
  assert.equal(recoveryFor(left, now + 1, { agent: {}, lane: true }), "continue");
  // turned away, it waits for them again, and for nothing else
  list.offer(pressed, { noticeId: "n2", threadId: "lane1" }, now);
  assert.equal(new TurnsInFlight(file).get("lane1")?.picking, undefined);
  list.letGo(pressed);
  assert.equal(new TurnsInFlight(file).get("lane1")?.waiting?.noticeId, "n2");
});

test("the steps a pickup takes are on disk before they count, or do not happen", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.offer(list.get("lane1")!, { noticeId: "n1", threadId: "lane1" }, 2);
  list.begin({ laneId: "lane2", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane2")!;
  const written = readFileSync(file, "utf8");
  // the disk takes nothing new
  chmodSync(dirname(file), 0o500);
  try {
    assert.throws(() => list.press("lane1", 3), /could not save/);
    assert.ok(list.get("lane1")?.waiting, "pressed, as far as this run knows, with nothing written");
    assert.throws(() => list.begin({ laneId: "lane2", botId: "bot1", carriedOn: true, startedAt: 3 }, 3, pickup), /could not save/);
    assert.equal(list.holds(pickup), true, "begun, as far as this run knows, with nothing written");
    // what the next start reads is the last of it that was written
    assert.equal(readFileSync(file, "utf8"), written);
  } finally {
    chmodSync(dirname(file), 0o700);
  }
  assert.ok(list.press("lane1", 3));
  list.begin({ laneId: "lane2", botId: "bot1", carriedOn: true, startedAt: 3 }, 3, pickup);
  const read = new TurnsInFlight(file);
  assert.equal(read.get("lane1")?.picking, true);
  assert.equal(read.get("lane2")?.carriedOn, true);
});

test("a strict write replaces the list only by renaming over it, or leaves it as it was", { skip: process.platform === "win32" }, (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.offer(list.get("lane1")!, { noticeId: "n1", threadId: "lane1" }, 2);
  list.begin({ laneId: "lane2", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane2")!;
  const written = readFileSync(file, "utf8");
  const before = list.all();
  // a rename that stays busy, as it can while a scanner holds the file:
  // other saves write over the file in the end, these never do
  const rename = mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => list.press("lane1", 3), /could not save/);
    assert.throws(() => list.begin({ laneId: "lane2", botId: "bot1", carriedOn: true, startedAt: 3 }, 3, pickup), /could not save/);
    assert.throws(() => list.decide(pickup), /could not save/);
    assert.throws(() => list.offer(pickup, { noticeId: "n2", threadId: "lane2" }, 3), /could not save/);
    assert.throws(() => list.stop("lane2"), /could not save/);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(rename.mock.callCount() >= 4);
  assert.equal(readFileSync(file, "utf8"), written, "the list was written over in place");
  assert.deepEqual(list.all(), before, "this run went on as though something had been written");
  assert.equal(list.holds(pickup), true);
  assert.ok(list.press("lane1", 3));
  list.stop("lane2");
  assert.equal(list.owns(pickup), true, "a successful stop lost its claim identity");
  assert.equal(list.holds(pickup), false);
  assert.equal(new TurnsInFlight(file).get("lane2")?.stopped, true);
});

test("a pickup that will not be made is decided on disk before anybody hears of it", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", requester: "owner", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane1")!;
  const refused = { noticeId: "n-1", threadId: "lane1", text: "Shared has used its $5.00 for this month.", event: true };
  const settled = list.decide(pickup, refused);
  assert.equal(list.owns(pickup), false, "the decided pickup could still be acted on");
  const read = new TurnsInFlight(file).get("lane1")!;
  assert.deepEqual(read, settled);
  assert.deepEqual(read.refused, refused);
  assert.equal(read.stopped, true);
  // never picked up again, by any start, and never running
  assert.equal(recoveryFor(read, 2, { agent: {}, lane: true }), "drop");
  assert.deepEqual(list.running(), []);
  // let go of only as it was decided: a newer turn in the lane is left be
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 3 }, 3);
  const newer = list.get("lane1")!;
  list.clear(settled);
  assert.equal(list.get("lane1"), newer);
  list.clear(newer);
  assert.deepEqual(new TurnsInFlight(file).all(), []);
});

test("a pickup's own stop is its own to settle; one that something else replaced settles nothing", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  const stopped = list.pickUp("lane1")!;
  list.stop("lane1");
  assert.equal(list.owns(stopped), true);
  assert.equal(list.holds(stopped), false);
  assert.throws(() => list.offer(stopped, { noticeId: "n1", threadId: "lane1" }, 2), /not this pickup's/);
  assert.equal(list.decide(stopped).stopped, true);
  assert.equal(new TurnsInFlight(file).get("lane1")?.stopped, true);

  for (const by of ["a newer turn", "another pickup"] as const) {
    list.begin({ laneId: "lane2", botId: "bot1", startedAt: 1 }, 1);
    const stale = list.pickUp("lane2")!;
    if (by === "a newer turn") list.begin({ laneId: "lane2", botId: "bot1", startedAt: 2 }, 2);
    else list.pickUp("lane2");
    const current = list.get("lane2")!;
    const written = readFileSync(file, "utf8");
    assert.equal(list.owns(stale), false, by);
    assert.throws(() => list.decide(stale, { noticeId: "n2", threadId: "lane2", text: "No." }), /not this pickup's/, by);
    assert.throws(() => list.offer(stale, { noticeId: "n2", threadId: "lane2" }, 3), /not this pickup's/, by);
    list.park(stale);
    list.clear(stale);
    list.letGo(stale);
    assert.equal(list.get("lane2"), current, by);
    assert.equal(list.owns(current), by === "another pickup");
    assert.equal(readFileSync(file, "utf8"), written, by);
    list.drop("lane2");
  }
});

test("what ended a pickup that cannot be written down changes nothing, and the pickup is parked", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane1")!;
  const written = readFileSync(file, "utf8");
  chmodSync(dirname(file), 0o500);
  try {
    assert.throws(() => list.decide(pickup, { noticeId: "n1", threadId: "lane1", text: "No." }), /could not save/);
    assert.throws(() => list.offer(pickup, { noticeId: "n1", threadId: "lane1" }, 2), /could not save/);
    assert.equal(readFileSync(file, "utf8"), written);
    assert.equal(list.get("lane1"), pickup);
  } finally {
    chmodSync(dirname(file), 0o700);
  }
  // over in this run, kept as it was for the next start
  list.park(pickup);
  assert.equal(list.owns(pickup), false);
  assert.equal(list.holds(pickup), false);
  assert.deepEqual(list.running(), [], "a drain would wait for a pickup that is over");
  assert.equal(new TurnsInFlight(file).get("lane1")?.picking, true);
  // and a new turn in the lane takes its place as usual
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 3 }, 3);
  assert.deepEqual(list.running().map((turn) => turn.startedAt), [3]);

  // on Bloks' way out nothing is decided or offered either
  list.begin({ laneId: "lane2", botId: "bot1", startedAt: 1 }, 1);
  const leaving = list.pickUp("lane2")!;
  list.close();
  assert.throws(() => list.decide(leaving), /Bloks is stopping/);
  assert.throws(() => list.offer(leaving, { noticeId: "n2", threadId: "lane2" }, 2), /Bloks is stopping/);
  list.clear(leaving);
  list.drop("lane2");
  assert.equal(new TurnsInFlight(file).get("lane2")?.picking, true);
});

test("a Continue is on the list before its notice, and only drop takes a waiting turn off", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  const pickup = list.pickUp("lane1")!;
  const offered = list.offer(pickup, { noticeId: "n1", threadId: "lane1" }, 2);
  assert.deepEqual(offered.waiting, { noticeId: "n1", threadId: "lane1", since: 2 });
  assert.equal(offered.picking, undefined);
  const read = new TurnsInFlight(file).get("lane1")!;
  assert.deepEqual(read, offered);
  // a start finds it waiting for the person, never to make on its own
  assert.equal(recoveryFor(read, 3, { agent: {}, lane: true }), "ask");
  list.end("lane1");
  assert.ok(list.get("lane1")?.waiting);
  list.drop("lane1");
  assert.deepEqual(new TurnsInFlight(file).all(), []);
});

test("a refusal is read back only as its own notice, in its own place", (t) => {
  const file = scratch(t);
  const good = { noticeId: "n-1", threadId: "lane1", text: "x".repeat(5_000) };
  writeFileSync(file, JSON.stringify([
    { ...turn({ laneId: "lane1", stopped: true }), refused: good },
    { ...turn({ laneId: "lane2" }), refused: { ...good, threadId: "lane1" } },
    { ...turn({ laneId: "lane3", roomId: "room1" }), refused: { ...good, threadId: "lane3" } },
    { ...turn({ laneId: "lane4" }), refused: { ...good, threadId: "lane4", noticeId: "../x" } },
    { ...turn({ laneId: "lane5" }), refused: { ...good, threadId: "lane5", text: "" } },
    { ...turn({ laneId: "lane6" }), refused: null },
    { ...turn({ laneId: "lane7", roomId: "room1" }), refused: { ...good, threadId: "room1", event: "yes" } },
  ]));
  const list = new TurnsInFlight(file);
  assert.deepEqual(list.all().map((one) => one.laneId), ["lane1", "lane7"]);
  assert.equal(list.get("lane1")!.refused!.text.length, 1_000);
  assert.equal(list.get("lane7")!.refused!.event, undefined);
  assert.deepEqual(list.running(), []);
});

test("a new turn in the lane retires a Continue still waiting there", (t) => {
  const list = new TurnsInFlight(scratch(t));
  list.begin({ laneId: "lane1", botId: "bot1", startedAt: 1 }, 1);
  list.offer(list.get("lane1")!, { noticeId: "n1", threadId: "lane1" }, 2);
  // a waiting one is not running, and its turn ending is not this
  assert.deepEqual(list.running(), []);
  list.end("lane1");
  assert.ok(list.get("lane1")?.waiting);
  const replaced = list.begin({ laneId: "lane1", botId: "bot1", startedAt: 3 }, 3);
  assert.equal(replaced?.waiting?.noticeId, "n1");
  assert.equal(list.get("lane1")?.waiting, undefined);
});

test("what reaches the disk is capped, and junk in the file is dropped", (t) => {
  const file = scratch(t);
  const list = new TurnsInFlight(file);
  list.begin(
    { laneId: "lane1", botId: "bot1", session: "s".repeat(5_000), tool: "t".repeat(5_000), startedAt: 1 } as never,
    1,
  );
  list.tool("lane1", "x".repeat(5_000));
  const kept = JSON.parse(readFileSync(file, "utf8"))[0];
  assert.ok(kept.session.length <= 200);
  assert.ok(kept.tool.length <= 160);
  for (let i = 0; i < MAX_TURNS_IN_FLIGHT + 20; i++) list.begin({ laneId: `l${i}`, botId: "b", startedAt: i }, i);
  assert.equal(new TurnsInFlight(file).all().length, MAX_TURNS_IN_FLIGHT);

  writeFileSync(file, JSON.stringify([null, 7, { laneId: "x" }, { laneId: "ok", botId: "b", startedAt: 1, seenAt: 1, stopped: "yes" }]));
  const read = new TurnsInFlight(file).all();
  assert.equal(read.length, 1);
  assert.equal(read[0].stopped, undefined, "only true is a stop");

  writeFileSync(file, JSON.stringify([1, "yes", 0, null, true].map((picking, i) => ({ laneId: `l${i}`, botId: "b", startedAt: 1, seenAt: 1, picking }))));
  assert.deepEqual(new TurnsInFlight(file).all().map((left) => left.picking), [undefined, undefined, undefined, undefined, true], "only true is being picked up");
});

test("what a turn left behind gets at the next start", () => {
  const now = 10 * MAX_QUEUED_RECOVERY_MS;
  const here = { agent: {}, lane: true };
  assert.equal(recoveryFor(turn({ seenAt: now - 60_000 }), now, here), "continue");
  // gone too long: the person decides, as with a queued message
  assert.equal(recoveryFor(turn({ seenAt: now - MAX_QUEUED_RECOVERY_MS - 1 }), now, here), "ask");
  // a pickup cut off in its turn would otherwise go round every restart
  assert.equal(recoveryFor(turn({ seenAt: now - 60_000, carriedOn: true }), now, here), "ask");
  // one whose turn never began is made again, a continuation or not,
  // though not after a stop or too long away
  assert.equal(recoveryFor(turn({ seenAt: now - 60_000, picking: true }), now, here), "continue");
  assert.equal(recoveryFor(turn({ seenAt: now - 60_000, carriedOn: true, picking: true }), now, here), "continue");
  assert.equal(recoveryFor(turn({ seenAt: now - MAX_QUEUED_RECOVERY_MS - 1, picking: true }), now, here), "ask");
  assert.equal(recoveryFor(turn({ seenAt: now, picking: true, stopped: true }), now, here), "drop");
  // left to the person, it stays theirs
  assert.equal(recoveryFor(turn({ seenAt: now - 60_000, waiting: { noticeId: "n1", threadId: "lane1", since: now } }), now, here), "ask");
  // never revived: a stop, an archived agent, a lane or agent gone, a
  // workflow step (its run is settled on its own)
  assert.equal(recoveryFor(turn({ seenAt: now, stopped: true }), now, here), "drop");
  assert.equal(recoveryFor(turn({ seenAt: now }), now, { agent: { archivedAt: 5 }, lane: true }), "drop");
  assert.equal(recoveryFor(turn({ seenAt: now }), now, { agent: null, lane: true }), "drop");
  assert.equal(recoveryFor(turn({ seenAt: now }), now, { agent: {}, lane: false }), "drop");
  assert.equal(recoveryFor(turn({ seenAt: now, workflow: true }), now, here), "drop");
});

test("a pickup in a shared room runs for whoever asked, never as the owner by default", () => {
  const target = carryOnTarget(turn({ roomId: "room1", requester: "p_sam" }));
  assert.equal(target.taskId, "lane1");
  assert.equal(target.roomId, "room1");
  assert.equal(target.requester, "p_sam");
  assert.equal(carryOnTarget(turn()).requester, undefined);
});

test("the person reads a notice; the agent is told to check before repeating", () => {
  assert.equal(cutOffNotice("Ivy", "restart"), "Ivy was cut off when Bloks stopped, and is picking up where it left off.");
  assert.equal(cutOffNotice("Ivy", "sleep"), "Ivy was cut off when this computer slept, and is picking up where it left off.");

  const told = carryOnText("restart", { tool: "Bash: npm publish", said: "Actually, do not publish." });
  assert.ok(told.startsWith(RESTART_TEXT));
  assert.match(told, /check what already happened before repeating anything/);
  assert.match(told, /not a new request/);
  // the call whose result nobody saw, by name
  assert.match(told, /Bash: npm publish/);
  assert.match(told, /not known/);
  // and newer words, to read before going on with the older plan
  assert.match(told, /Actually, do not publish\./);
  assert.equal(carryOnText("sleep"), SLEPT_TEXT, "sleep says what it always said");
  // an engine rebuilt under the turn is picked up the same way
  assert.equal(cutOffNotice("Ivy", "reload"), "Ivy was cut off when its engine restarted, and is picking up where it left off.");
  assert.match(carryOnText("reload"), /not a new request/);

  // one left to the person says why, and the step nobody saw finish
  const again = "Ivy was cut off again when Bloks stopped, while picking up from the last time, so it has not picked up on its own.";
  assert.equal(cutOffAgainNotice("Ivy"), again);
  assert.equal(cutOffAgainNotice("Ivy", "Bash: npm publish"), `${again} The step running when it stopped was: Bash: npm publish. Whether it finished is not known.`);
  assert.equal(notPickedUpNotice("Ivy", "Grok is paused."), "Ivy could not pick up where it left off: Grok is paused.");
  assert.equal(notPickedUpNotice("Ivy"), "Ivy could not pick up where it left off.");
});
