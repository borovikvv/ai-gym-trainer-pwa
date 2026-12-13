import { defineConfig } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const database = process.env.E2E_DATABASE_URL
if (!database) throw new Error('Run npm run test:e2e:api')
const token = randomUUID()
const baseURL = 'http://127.0.0.1:4301'
const api = 'http://127.0.0.1:8911'

export default defineConfig({
  testDir: '.',
  workers: 1,
  use: { baseURL },
  webServer: [
    {
      cwd: process.cwd(),
      command: 'node --import tsx server/index.ts',
      url: api + '/health',
      reuseExistingServer: false,
      env: {
        DATABASE_URL: database, API_HOST: '127.0.0.1', API_PORT: '8911',
        CORS_ORIGIN: baseURL, API_AUTH_TOKEN: token, ALLOWED_USER_IDS: 'vyacheslav',
        OPENAI_API_KEY: '', LLM_API_KEY: '',
      },
    },
    {
      cwd: process.cwd(),
      command: 'vite --host 127.0.0.1 --port 4301 --strictPort',
      url: baseURL,
      reuseExistingServer: false,
      env: {
        VITE_API_BASE_URL: api, VITE_API_AUTH_TOKEN: token,
        VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '',
      },
    },
  ],
})
