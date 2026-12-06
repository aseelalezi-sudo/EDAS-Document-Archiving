import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";

const ENTRY_KB = 180;

function modulePreloads(): string[] {
  const html = readFileSync(new URL("../../dist/index.html", import.meta.url), "utf8");
  return [...html.matchAll(/<link rel="modulepreload"[^>]*href="\/assets\/([^"]+)"/g)].map((match) => match[1]);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("edas.v1.lang", JSON.stringify("en"));
  });
});

test("index.html preloads only the React vendor chunk", () => {
  const preloaded = modulePreloads();
  expect(preloaded.filter((asset) => /vendor-charts|charts-|^pdf|pdf\.worker|dxf/.test(asset))).toEqual([]);
});

test("the login shell never pulls the chart engine, even after the dashboard route loads", async ({ page }) => {
  const requested: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") requested.push(request.url());
  });

  await page.goto("/#/login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => requested.some((url) => /\/assets\/index-.*\.js$/.test(url)), { timeout: 15_000 }).toBe(true);

  const beforeDashboard = [...requested];
  expect(
    beforeDashboard.filter((url) => /charts-/.test(url)),
    "charts must not load on the login route",
  ).toEqual([]);

  await page.locator('input[autocomplete="username"]').fill("admin");
  await page.locator('input[autocomplete="current-password"]').fill("admin");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Uploaded & archived documents").first()).toBeVisible({ timeout: 20_000 });

  expect(
    requested.some((url) => /charts-/.test(url)),
    "the dashboard must pull the chart engine on demand",
  ).toBe(true);
});

test("no script the login route transfers exceeds the gzip budget", async ({ page }) => {
  const gzipped = new Map<string, number>();
  page.on("response", async (response) => {
    const url = response.url();
    if (!/\.js$/.test(url)) return;
    try {
      gzipped.set(url, gzipSync(await response.body()).length);
    } catch {
      gzipped.set(url, -1);
    }
  });

  await page.goto("/#/login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => gzipped.size, { timeout: 15_000 }).toBeGreaterThan(0);
  await page.waitForLoadState("networkidle");

  const heavy = [...gzipped.entries()].filter(([, bytes]) => bytes > ENTRY_KB * 1024);
  expect(heavy, `scripts over ${ENTRY_KB} kB gzip on login: ${JSON.stringify(heavy)}`).toEqual([]);
});
