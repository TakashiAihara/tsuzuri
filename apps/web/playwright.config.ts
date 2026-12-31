import { defineConfig, devices } from "@playwright/test";

import { DAEMON_PORT, FEEDS_PORT } from "./e2e/ports.ts";

/**
 * The UI in a real browser against the real daemon: what a DOM without a
 * layout cannot tell, which is where the page scrolls to and whether it fits.
 *
 * Uses the Chrome that is installed, so nothing is downloaded for it. One
 * worker, because the tests read from one daemon.
 */
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  outputDir: "e2e/results",
  workers: 1,
  timeout: 20_000,
  // On GitHub a failure also shows on the check itself.
  reporter: process.env.GITHUB_ACTIONS ? [["list"], ["github"]] : [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    channel: "chrome",
    baseURL: `http://127.0.0.1:${DAEMON_PORT}/ui/`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "bun e2e/serve.ts",
    url: `http://127.0.0.1:${FEEDS_PORT}/ready`,
    timeout: 30_000,
    stdout: "pipe",
  },
});
