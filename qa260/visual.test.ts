// Fork-only QA-260 harness. Copy to qa260/visual.test.ts on a temporary
// CI branch, and invoke after the regular test suite. Never ship upstream.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { controlledChain } from "../test/helpers/agent-chain.ts";

test("QA-260: sandboxed browser and the built owner card", { timeout: 240_000 }, async (t) => {
  const candidates = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const executablePath = candidates.find((file) => existsSync(file));
  if (!executablePath) { console.log("QA260_BLOCKER: no compatible preinstalled browser"); t.skip("No preinstalled browser"); return; }
  let font: string;
  try { font = execFileSync("fc-match", ["sans-serif"], { encoding: "utf8" }).trim(); }
  catch (error) { console.log(`QA260_BLOCKER: font lookup failed: ${String(error).slice(0, 400)}`); t.skip("No usable font lookup"); return; }
  if (!font) { console.log("QA260_BLOCKER: font lookup returned no font"); t.skip("No usable system font"); return; }
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, args: [
      "--disable-background-networking", "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=localhost;127.0.0.1",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ] });
  } catch (error) {
    console.log(`QA260_BLOCKER: sandboxed browser launch failed: ${String(error).slice(0, 800)}`);
    t.skip("Preinstalled browser could not launch sandboxed");
    return;
  }
  t.after(() => browser.close());
  const probe = await browser.newPage();
  await probe.setContent("<!doctype html><p style='font:16px sans-serif'>Font rendering check</p>");
  const width = await probe.locator("p").evaluate((element) => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d")!;
    context.font = getComputedStyle(element).font;
    return context.measureText(element.textContent ?? "").width;
  });
  if (!(width > 30)) { console.log(`QA260_BLOCKER: browser font probe measured ${width}`); t.skip("Browser font probe did not render"); return; }
  await probe.close();
  console.log(`QA260_BROWSER: ${executablePath}; sandbox requested; font ${font}; probe width ${width}`);

  // The CI job builds a second time after tests; this one is the actual UI
  // presented here, before its normal later build step.
  execFileSync("pnpm", ["build"], { stdio: "inherit" });
  const preload = new URL("../test/helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { setupDoneAt: 1, brief: { enabled: false } }, { BLOKS_STATIC_DIR: resolve("dist"), NODE_OPTIONS: `--import=${preload}`, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` });
  const file = join(f.home, "fixture.env");
  writeFileSync(file, "OPENAI_API_KEY=fixture-only\n");
  const bot = await f.hire("Fixture agent");
  const turn = await f.begin(bot, "Set up voice transcription");
  const offer = await f.agent(turn, "/api/agent/hearing/setup", { file });
  assert.equal(offer.status, 200);
  assert.equal((await offer.json()).waiting, true);

  for (const [name, viewport, scheme] of [["desktop", { width: 1440, height: 900 }, "light"], ["phone", { width: 390, height: 844 }, "dark"]] as const) {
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
    await page.goto(f.h.url, { waitUntil: "domcontentloaded" });
    const agent = page.getByText("Fixture agent", { exact: true }).first();
    await agent.waitFor({ state: "visible", timeout: 25_000 });
    await agent.click();
    const path = page.getByText(file, { exact: true }).last();
    await path.waitFor({ state: "visible", timeout: 15_000 });
    const card = path.locator("xpath=../..");
    assert.ok(await card.getByText("https://api.openai.com", { exact: false }).count(), "destination is missing");
    assert.ok(await card.getByRole("button", { name: "Approve" }).count(), "Approve is missing");
    assert.ok(await card.getByRole("button", { name: "Decline" }).count(), "Decline is missing");
    await page.evaluate(() => document.fonts.ready);
    const loaded = await page.evaluate(() => [...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family));
    assert.ok(loaded.length, "no web font loaded in the built app");
    await card.scrollIntoViewIfNeeded();
    const shots = { viewport: await page.screenshot(), card: await card.screenshot() };
    for (const [part, png] of Object.entries(shots)) {
      const encoded = png.toString("base64");
      console.log(`QA260_IMAGE_BEGIN ${name}-${part} ${encoded.length}`);
      for (let i = 0; i < encoded.length; i += 3000) console.log(`QA260_IMAGE ${encoded.slice(i, i + 3000)}`);
      console.log(`QA260_IMAGE_END ${name}-${part}`);
    }
    console.log(`QA260_RENDERED: ${name}; loaded fonts ${loaded.join(", ")}; blocked requests ${blocked}`);
    await context.close();
  }
});
