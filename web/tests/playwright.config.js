import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
    testDir: './e2e',
    timeout: 30000,
    retries: 0,
    use: {
        baseURL: 'http://localhost:8080',
        headless: true,
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
    ],
    // Start the dev server before running tests
    webServer: {
        command: 'python3 -m http.server 8080 --directory ../.',
        url: 'http://localhost:8080',
        reuseExistingServer: true,
        timeout: 10000,
    },
});
