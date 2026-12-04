import { defineConfig, devices } from '@playwright/test'

const externalBaseURL = process.env.PLAYWRIGHT_BASE_URL?.trim()

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: externalBaseURL || 'http://127.0.0.1:5190',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 45_000,
    reducedMotion: 'reduce',
  },
  projects: [
    {
      name: 'desktop-edge',
      use: {
        ...devices['Desktop Chrome'],
        channel: 'msedge',
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: 'mobile-edge',
      use: {
        ...devices['Pixel 7'],
        channel: 'msedge',
        viewport: { width: 390, height: 844 },
      },
    },
  ],
  // 显式指定外部预览时不接管服务，便于复用已运行的 dev server。
  webServer: externalBaseURL ? undefined : {
    command: 'pnpm exec vite --port 5190 --strictPort --bypass-lock',
    url: 'http://127.0.0.1:5190',
    reuseExistingServer: false,
    timeout: 120_000,
    env: { BROWSER: 'none' },
  },
})
