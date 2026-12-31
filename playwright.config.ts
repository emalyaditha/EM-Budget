import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4317',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }],
  webServer: {
    command: 'npm run build && npm run dev',
    url: 'http://localhost:4317',
    reuseExistingServer: false,
    timeout: 240000,
    env: {
      // Run against the in-memory backend unless a dedicated test project is supplied.
      PORT: '4317',
      NODE_ENV: 'development',
      VITE_API_URL: '',
      SUPABASE_URL: process.env.E2E_SUPABASE_URL || '',
      VITE_SUPABASE_URL: process.env.E2E_SUPABASE_URL || '',
      SUPABASE_SERVICE_ROLE_KEY: process.env.E2E_SUPABASE_SERVICE_ROLE_KEY || '',
      SUPABASE_ANON_KEY: process.env.E2E_SUPABASE_ANON_KEY || '',
      VITE_SUPABASE_ANON_KEY: process.env.E2E_SUPABASE_ANON_KEY || '',
      RESEND_API_KEY: '',
      SMTP_HOST: '',
      DEV_OTP_RESPONSE: 'true',
    },
  },
});
