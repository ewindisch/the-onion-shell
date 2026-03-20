/**
 * fixtures.js — Playwright test fixture extensions.
 *
 * Provides an `sshServer` fixture that starts a local ssh2 test server
 * before each test and shuts it down after.
 *
 * Usage:
 *   import { test, expect } from './fixtures.js';
 *   test('...', async ({ page, sshServer }) => { ... });
 */
import { test as base, expect } from '@playwright/test';
import { createSshServer } from './fixtures/ssh-server.js';

export { expect };

export const test = base.extend({
    /**
     * Local ssh2 server with no-auth mode.
     * Provides: { port, fingerprint, hostKeyType, hostKeyFile, stop }
     */
    sshServer: async ({}, use) => {
        const server = await createSshServer({ authMode: 'none' });
        await use(server);
        server.stop();
    },

    /**
     * Local ssh2 server with password auth.
     * Provides: { port, fingerprint, hostKeyType, hostKeyFile, username, password, stop }
     */
    sshServerPassword: async ({}, use) => {
        const server = await createSshServer({
            authMode: 'password',
            username: 'testuser',
            password: 'testpass',
        });
        await use({ ...server, username: 'testuser', password: 'testpass' });
        server.stop();
    },
});
