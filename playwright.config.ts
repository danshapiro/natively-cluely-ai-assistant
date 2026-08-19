import { defineConfig, devices } from '@playwright/test';

/**
 * Two projects:
 *  - electron-chrome: legacy renderer-in-Chrome smoke tests against the Vite
 *    dev server (webServer below applies and self-skip without ELECTRON_APP_PORT).
 *  - electron-app: launches the real Electron app with Playwright's _electron
 *    API. No dev server, no ELECTRON_APP_PORT dependency: the spec launches the
 *    app with an isolated, temporary IAGO_E2E_USER_DATA. Runs on Windows only
 *    (repo AGENTS.md: the app is built/run on Windows).
 *
 * The Vite webServer is scoped away from the electron-app run: when the caller
 * selects --project=electron-app (or sets PW_ELECTRON_ONLY=1), no dev server
 * is started at all.
 */
const electronOnly =
  process.env.PW_ELECTRON_ONLY === '1' ||
  process.argv.some(a => a.includes('--project') && a.includes('electron-app')) ||
  process.argv.some((a, i) => a === '--project' && process.argv[i + 1] === 'electron-app');

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'electron-chrome',
      testIgnore: ['**/electron/*'],
      use: {
        ...devices['Desktop Chrome'],
        channel: undefined,
      },
    },
    {
      name: 'electron-app',
      use: {
        // No browser channel: specs drive _electron.launch themselves.
      },
    },
  ],
  ...(electronOnly
    ? {}
    : {
        webServer: {
          command: 'npm run dev',
          url: 'http://localhost:5173',
          reuseExistingServer: true,
          timeout: 60_000,
        },
      }),
});