// Fork-only QA-027 picture harness for CI. Copied to qa027/visual.test.ts
// on a temporary CI branch whose test script runs only this file and then
// prints qa027-out/images.txt. Never shipped upstream. Pictures go to that
// file as base64, not through the test runner, and every step is logged.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright-core";
import { controlledChain } from "../test/helpers/agent-chain.ts";

const OUT = resolve("qa027-out/images.txt");
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, "");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (text: string) => console.log(`QA027_STEP ${new Date().toISOString()} ${text}`);
function emit(name: string, png: Buffer) {
  const encoded = png.toString("base64");
  let text = `QA027_IMAGE_BEGIN ${name} ${encoded.length}\n`;
  for (let i = 0; i < encoded.length; i += 3000) text += `QA027_IMAGE ${encoded.slice(i, i + 3000)}\n`;
  appendFileSync(OUT, `${text}QA027_IMAGE_END ${name}\n`);
  step(`image ${name} ${encoded.length}`);
}
// A stuck run still ends, with a picture of where it was.
let current: Page | undefined;
setTimeout(async () => {
  step("watchdog: stopping");
  try { if (current) emit("stuck-watchdog", await current.screenshot({ timeout: 5_000 })); } catch { /* nothing to show */ }
  process.exit(3);
}, 240_000).unref();
/** The first drawn control whose name or words match, anywhere on the page. */
async function press(page: Page, match: RegExp, why: string) {
  const found = await page.evaluate(({ source, flags }) => {
    const re = new RegExp(source, flags);
    const all = [...document.querySelectorAll("button, a, [role=button], [role=tab], [role=radio], [role=menuitem], [role=option]")] as HTMLElement[];
    const drawn = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const hit = all.filter((el) => re.test((el.getAttribute("aria-label") || "").trim()) || re.test((el.textContent || "").trim())).find(drawn);
    if (!hit) return false;
    hit.scrollIntoView({ block: "nearest" });
    hit.click();
    return true;
  }, { source: match.source, flags: match.flags });
  if (!found) {
    emit(`stuck-${why}`, await page.screenshot());
    throw new Error(`nothing to press for ${why}`);
  }
  await wait(900);
}

test("QA-027: Changes in one turn in the built app, as the owner sees and uses it", { timeout: 300_000 }, async (t) => {
  const candidates = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const executablePath = candidates.find((file) => existsSync(file));
  if (!executablePath) { console.log("QA027_BLOCKER: no preinstalled browser"); t.skip("No preinstalled browser"); return; }
  step("build");
  execFileSync("pnpm", ["build"], { stdio: "inherit" });
  step("launch");
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, args: [
    "--disable-background-networking", "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=localhost;127.0.0.1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ] });
  t.after(() => browser.close());
  step("server");
  const f = await controlledChain(t, { setupDoneAt: 1, brief: { enabled: false } }, { BLOKS_STATIC_DIR: resolve("dist"), PATH: `${dirname(process.execPath)}:/usr/bin:/bin` });
  await f.hire("Researcher");
  await f.hire("Planner");
  step("hired");
  assert.equal((await f.h.json("/api/config")).agents.turnChanges, 12);
  const variants = [
    { name: "desktop-light", viewport: { width: 1440, height: 900 }, colorScheme: "light" as const, pick: 24, phone: false },
    { name: "phone-dark", viewport: { width: 390, height: 844 }, colorScheme: "dark" as const, pick: 12, phone: true },
  ];
  for (const v of variants) {
    const context = await browser.newContext({ viewport: v.viewport, colorScheme: v.colorScheme, serviceWorkers: "block", deviceScaleFactor: 2 });
    let blocked = 0;
    const allowed = (raw: string) => { const url = new URL(raw); return ["127.0.0.1", "localhost"].includes(url.hostname) && url.port === new URL(f.h.url).port; };
    await context.route("**/*", (route) => allowed(route.request().url()) ? route.continue() : (blocked++, route.abort()));
    await context.routeWebSocket("**/*", (socket) => allowed(socket.url()) ? socket.connectToServer() : (blocked++, socket.close()));
    await context.addInitScript(() => { localStorage.setItem("bloks-setup-done", "done"); localStorage.setItem("bloks-intro-v1", "seen"); });
    const page = await context.newPage();
    current = page;
    step(`${v.name}: open`);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
    await page.goto(f.h.url, { waitUntil: "domcontentloaded" });
    // a phone opens on a chat, with the agents behind the menu button
    const ready = page.getByText("Researcher", { exact: true }).or(page.getByRole("button", { name: /^Open sidebar/ }));
    await ready.first().waitFor({ state: "attached", timeout: 30_000 }).catch(async () => {
      emit(`stuck-${v.name}-load`, await page.screenshot());
      throw new Error(`${v.name}: the workspace never loaded`);
    });
    await wait(1500);
    step(`${v.name}: loaded`);
    if (v.phone) await press(page, /^Open sidebar/, `${v.name}-menu`);
    await press(page, /^Settings/, `${v.name}-settings`);
    await press(page, /^Behaviour($|\d)/, `${v.name}-behaviour`);
    step(`${v.name}: behaviour`);
    const label = page.getByText("Changes in one turn", { exact: true }).first();
    await label.waitFor({ state: "visible", timeout: 15_000 });
    const group = page.getByRole("radiogroup", { name: "Changes in one turn" });
    await group.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    await page.mouse.move(2, 2);
    await wait(500);
    const before = await group.getByRole("radio", { checked: true }).first().textContent().catch(() => null);
    console.log(`QA027_STATE: ${v.name} before: ${before}`);
    emit(`${v.name}-before`, await page.screenshot());
    step(`${v.name}: pick ${v.pick}`);
    // the person's choice, made where they make it, read back from the server
    await group.getByText(`${v.pick} changes`, { exact: true }).click();
    const saved = await (async () => {
      for (let i = 0; i < 50; i++) { const now = (await f.h.json("/api/config")).agents.turnChanges; if (now === v.pick) return now; await wait(100); }
      return (await f.h.json("/api/config")).agents.turnChanges;
    })();
    assert.equal(saved, v.pick, `${v.name}: picking ${v.pick} saved ${saved}`);
    await page.mouse.move(2, 2);
    await wait(700);
    emit(`${v.name}-after`, await page.screenshot());
    // the row on its own: label, the words under it, the two choices
    const row = page.locator("div", { has: label }).filter({ has: group }).last();
    emit(`${v.name}-row`, await row.screenshot());
    console.log(`QA027_ROW_TEXT: ${v.name}: ${JSON.stringify(await row.innerText())}`);
    // the help behind the question mark, as a pointer shows it
    if (!v.phone) {
      try {
        await row.getByRole("button", { name: /^More about/ }).first().hover();
        const tip = page.getByRole("tooltip").first();
        await tip.waitFor({ state: "visible", timeout: 5_000 });
        await wait(500);
        emit(`${v.name}-help`, await page.screenshot());
        console.log(`QA027_HELP_TEXT: ${v.name}: ${JSON.stringify(await tip.innerText())}`);
        await page.mouse.move(2, 2);
      } catch (error) {
        step(`${v.name}: no help picture: ${String(error).slice(0, 200)}`);
      }
    }
    console.log(`QA027_RENDERED: ${v.name}; blocked requests ${blocked}; page errors ${errors.length}${errors.length ? ": " + errors.join(" | ") : ""}`);
    await context.close();
    current = undefined;
    step(`${v.name}: done`);
  }
});
