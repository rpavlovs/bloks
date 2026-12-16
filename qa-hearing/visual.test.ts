// Fork-only check of the built hearing card, PR 586 r4b. Copy to
// qa-hearing/visual.test.ts on a temporary CI branch and run it before the
// hearing suites. Never ship upstream. Synthetic key only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright-core";
import { WHERE_TO_APPROVE } from "../server/hearing-setup.ts";
import { controlledChain } from "../test/helpers/agent-chain.ts";

const TITLE = "Set up OpenAI transcription with a key file?";

function emit(label: string, png: Buffer) {
  const encoded = png.toString("base64");
  console.log(`QAH_IMAGE_BEGIN ${label} ${encoded.length}`);
  for (let i = 0; i < encoded.length; i += 3000) console.log(`QAH_IMAGE ${encoded.slice(i, i + 3000)}`);
  console.log(`QAH_IMAGE_END ${label}`);
}

async function report(page: Page, name: string, problems: string[]) {
  const text = await page.evaluate(() => document.body.innerText).catch((error) => `unreadable: ${String(error).slice(0, 200)}`);
  console.log(`QAH_FAIL: ${name}; url ${page.url()}`);
  console.log(`QAH_FAIL_TEXT: ${JSON.stringify(String(text).slice(0, 6000))}`);
  for (const problem of problems.slice(0, 30)) console.log(`QAH_CONSOLE: ${JSON.stringify(problem)}`);
  const shot = await page.screenshot({ fullPage: false }).catch(() => null);
  if (shot) emit(`${name}-failure`, shot);
}

test("the built hearing card on a phone in dark mode and a desktop in light mode", { timeout: 300_000 }, async (t) => {
  const candidates = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const executablePath = candidates.find((file) => existsSync(file));
  if (!executablePath) { console.log("QAH_BLOCKER: no compatible preinstalled browser"); t.skip("No preinstalled browser"); return; }
  const font = execFileSync("fc-match", ["sans-serif"], { encoding: "utf8" }).trim();
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, args: [
    "--disable-background-networking", "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=localhost;127.0.0.1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ] });
  t.after(() => browser.close());
  console.log(`QAH_BROWSER: ${executablePath}; sandbox requested; font ${font}`);

  // the UI as built, which the job's own build step builds again later
  execFileSync("pnpm", ["build"], { stdio: "inherit" });
  const preload = new URL("../test/helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { setupDoneAt: 1, brief: { enabled: false } }, { BLOKS_STATIC_DIR: resolve("dist"), NODE_OPTIONS: `--import=${preload}`, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` });
  // a named path that leads to another file, so the card shows both, each
  // with doubled spaces and long enough to wrap on a phone
  const keys = realpathSync(mkdtempSync(join(tmpdir(), "qa-hearing-")));
  t.after(() => rmSync(keys, { recursive: true, force: true }));
  mkdirSync(join(keys, "shared  secrets  for  the  team"), { recursive: true });
  mkdirSync(join(keys, "my  project  with  doubled  spaces"), { recursive: true });
  const resolved = join(keys, "shared  secrets  for  the  team", "openai  transcription  key.env");
  const named = join(keys, "my  project  with  doubled  spaces", ".env");
  writeFileSync(resolved, "OPENAI_API_KEY=fixture-only\n", { mode: 0o600 });
  symlinkSync(resolved, named);
  const bot = await f.hire("Fixture agent");
  const turn = await f.begin(bot, "Set up voice transcription with my key file");
  const offer = await f.agent(turn, "/api/agent/hearing/setup", { file: named });
  assert.equal(offer.status, 200);
  assert.equal((await offer.json()).waiting, true);
  await f.finish(turn, bot);

  for (const [name, viewport, scheme] of [["phone", { width: 390, height: 844 }, "dark"], ["desktop", { width: 1440, height: 900 }, "light"]] as const) {
    const context = await browser.newContext({ viewport, colorScheme: scheme, serviceWorkers: "block" });
    let blocked = 0;
    const allowed = (raw: string) => {
      const url = new URL(raw);
      return ["127.0.0.1", "localhost"].includes(url.hostname) && url.port === new URL(f.h.url).port;
    };
    await context.route("**/*", (route) => allowed(route.request().url()) ? route.continue() : (blocked++, route.abort()));
    await context.routeWebSocket("**/*", (socket) => allowed(socket.url()) ? socket.connectToServer() : (blocked++, socket.close()));
    await context.addInitScript(() => localStorage.setItem("bloks-setup-done", "done"));
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("console", (message) => { if (message.type() === "error") problems.push(`${message.type()}: ${message.text().slice(0, 300)}`); });
    page.on("pageerror", (error) => problems.push(`pageerror: ${String(error).slice(0, 300)}`));
    try {
      await page.goto(f.h.url, { waitUntil: "domcontentloaded" });
      const agent = page.getByText("Fixture agent", { exact: true }).first();
      await agent.waitFor({ state: "visible", timeout: 25_000 });
      await agent.click();
      const openChat = page.getByRole("button", { name: /^(Open chat|Back to the chat with Fixture agent)$/ }).first();
      if (await openChat.waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false)) await openChat.click();
      await page.getByText(TITLE, { exact: true }).last().waitFor({ state: "visible", timeout: 20_000 });
      const path = page.getByText(named, { exact: true }).last();
      await path.waitFor({ state: "visible", timeout: 5_000 });
      const card = path.locator("xpath=../..");
      const has = async (text: string | RegExp) => (await card.getByText(text).count()) > 0;
      // every term, whole
      for (const term of [
        "An agent proposes the OpenAI API key in this file for hearing:", "That path leads to this file:", resolved,
        /^Last changed \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/, /https:\/\/api\.openai\.com/, /calls, meeting notes, dictation and voice messages/,
        /OpenAI bills the project that owns this key/, /Bloks has not verified which project that is/, /voices, speech and models never use it/,
        /Approve also selects OpenAI for hearing/, WHERE_TO_APPROVE,
      ]) assert.ok(await has(term), `${name}: missing ${String(term)}`);
      assert.ok(await card.getByRole("button", { name: "Approve" }).count(), "Approve is missing");
      assert.ok(await card.getByRole("button", { name: "Decline" }).count(), "Decline is missing");
      // nothing cut off or wider than the screen
      const box = (await card.boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= viewport.width + 0.5, `${name}: card is ${box.x}+${box.width} on ${viewport.width}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 0, `${name}: the page scrolls sideways by ${overflow}`);
      // each path exactly as it is, every doubled space kept, on any line
      // it wraps to: text matching folds spaces, so compare what is shown
      const codes = card.locator("code");
      assert.deepEqual(await codes.allInnerTexts(), [named, resolved], `${name}: the paths as they are`);
      for (let i = 0; i < 2; i++) {
        const code = codes.nth(i);
        const fits = await code.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
        assert.ok(fits, `${name}: path ${i + 1} does not fit its line`);
        const lines = await code.evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects().length; });
        console.log(`QAH_PATH_LINES ${name}: path ${i + 1} on ${lines} line(s)`);
        if (name === "phone") assert.ok(lines > 1, `${name}: path ${i + 1} should wrap here, and is on ${lines} line(s)`);
        // every space takes room, at the end of a wrapped line too
        const unseen = await code.evaluate((element) => {
          const text = element.firstChild as Text;
          let none = 0;
          for (let at = 0; at < text.data.length; at++) {
            if (text.data[at] !== " ") continue;
            const range = document.createRange();
            range.setStart(text, at);
            range.setEnd(text, at + 1);
            if (range.getBoundingClientRect().width < 1) none++;
          }
          return none;
        });
        assert.equal(unseen, 0, `${name}: path ${i + 1} has ${unseen} space(s) shown with no width`);
      }
      await page.evaluate(() => document.fonts.ready);
      await card.scrollIntoViewIfNeeded();
      console.log(`QAH_CARD_TEXT ${name}: ${JSON.stringify(await card.innerText())}`);
      emit(`${name}-viewport`, await page.screenshot());
      emit(`${name}-card`, await card.screenshot());
      if (name === "phone") {
        // the card's top, below the conversation's header, which the
        // shots above can cover on a screen this small
        await card.evaluate((element) => {
          element.scrollIntoView({ block: "start" });
          let box = element.parentElement;
          while (box && !(box.scrollHeight > box.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
          (box ?? document.scrollingElement)?.scrollBy(0, -140);
        });
        await page.waitForTimeout(300);
        emit(`${name}-top`, await page.screenshot());
      }
      if (name === "desktop") {
        // the window on the computer Bloks runs on cannot approve: it says so
        await card.getByRole("button", { name: "Approve" }).click();
        await card.getByText(/The Bloks window on this computer cannot\./).waitFor({ state: "visible", timeout: 10_000 });
        assert.ok(await card.getByRole("button", { name: "Approve" }).count(), "the card is still open");
        emit(`${name}-refused`, await card.screenshot());
      }
      // said, not judged: a refused request is a console error too
      for (const problem of problems.slice(0, 30)) console.log(`QAH_CONSOLE ${name}: ${JSON.stringify(problem)}`);
      console.log(`QAH_RENDERED: ${name}; blocked requests ${blocked}`);
    } catch (error) {
      await report(page, name, problems);
      throw error;
    }
    await context.close();
  }
  const state = (await f.messages(bot)).find((m: any) => m.card?.hearingOffer)?.card.hearingOffer.state;
  assert.equal(state, "pending", "nothing here approved it");
});
