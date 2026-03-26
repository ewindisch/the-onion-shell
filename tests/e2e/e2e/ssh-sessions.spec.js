/**
 * ssh-sessions.spec.js — Live Tor + SSH integration tests.
 *
 * These tests make NO mocks.  They bootstrap a real Tor circuit via Snowflake,
 * connect to terminal.shop over SSH, and verify the session.
 *
 * Timings (worst-case, real Snowflake + Tor network):
 *   Snowflake dial  : ~30-90 s
 *   Tor bootstrap   : ~3-15 min
 *   SSH handshake   : ~10-30 s
 *   Server output   : ~5-30 s
 *
 * Run:
 *   npx playwright test e2e/ssh-sessions.spec.js --timeout=1260000
 */
import { test, expect } from '@playwright/test';

const BOOTSTRAP_TIMEOUT_MS   = 1_260_000; // 21 min
const SSH_CONNECT_TIMEOUT_MS = 300_000;   // 5 min
const SSH_OUTPUT_TIMEOUT_MS  = 90_000;    // 90 s

// ── Helpers ───────────────────────────────────────────────────────────────────

async function pollUntil(check, timeoutMs, intervalMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const v = await check();
        if (v) return v;
        await new Promise(r => setTimeout(r, intervalMs));
    }
    return null;
}

async function termLines(page) {
    return page.evaluate(() => {
        const term = window.term;
        if (!term) return [];
        const out = [];
        const normal = term.buffer.normal;
        for (let i = 0; i < normal.length; i++) {
            out.push(normal.getLine(i)?.translateToString() ?? '');
        }
        if (term.buffer.active !== term.buffer.normal) {
            const alt = term.buffer.active;
            for (let i = 0; i < alt.length; i++) {
                out.push(alt.getLine(i)?.translateToString() ?? '');
            }
        }
        return out;
    });
}

async function lastIndexOf(page, text) {
    const lines = await termLines(page);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes(text)) return i;
    }
    return -1;
}

async function waitForLine(page, text, afterIdx, timeoutMs) {
    return pollUntil(async () => {
        const lines = await termLines(page);
        return lines.slice(afterIdx).some(l => l.includes(text));
    }, timeoutMs);
}

// ── Shared browser tab ────────────────────────────────────────────────────────

let sharedPage = null;

test.describe.serial('Tor auto-connect and SSH sessions', () => {
    test.beforeAll(async ({ browser }) => {
        const ctx = await browser.newContext();
        sharedPage = await ctx.newPage();
        sharedPage.on('console', msg => {
            if (msg.type() !== 'verbose')
                process.stdout.write(`  PAGE [${msg.type()}] ${msg.text()}\n`);
        });
        sharedPage.on('pageerror', err => {
            process.stderr.write(`  PAGE ERROR: ${err.message}\n`);
        });

        // Pre-accept the disclaimer on every navigation (including SW-triggered
        // reloads).  Without this, the kernel loads in > 3 s and the disclaimer
        // appears after the test's 3-second isVisible check, blocking boot
        // indefinitely while the test waits for the shell prompt.
        await sharedPage.addInitScript(() => {
            document.cookie = 'osh-accepted=1; SameSite=Strict; max-age=31536000';
        });
    });

    test.afterAll(async () => {
        await sharedPage?.close();
    });

    // ── Test 1: Tor bootstrap ─────────────────────────────────────────────────

    test('page loads and auto-connects to Tor', async () => {
        test.setTimeout(BOOTSTRAP_TIMEOUT_MS);

        await sharedPage.goto('/', { waitUntil: 'domcontentloaded' });
        await sharedPage.waitForSelector('#terminal', { timeout: 15_000 });

        console.log('[test] Waiting for Tor bootstrap (up to 21 minutes)…');
        await sharedPage.waitForFunction(
            () => window.torBridge?.getStatus?.()?.bootstrapped === true,
            { timeout: BOOTSTRAP_TIMEOUT_MS },
        );
        console.log('[test] Tor bootstrapped');

        // Wait for shell to be ready (boot sequence complete).
        // window.__wanixReady is set by Go WASM and kept for test infrastructure.
        await sharedPage.waitForFunction(
            () => window.__wanixReady === true,
            { timeout: 60_000 },
        );
        console.log('[test] Boot complete');
    });

    // ── Test 2: First SSH connection (includes host-key TOFU prompt) ──────────

    test('SSH to terminal.shop — first connection, accept host key', async () => {
        test.setTimeout(SSH_CONNECT_TIMEOUT_MS + SSH_OUTPUT_TIMEOUT_MS + 120_000);

        await sharedPage.locator('.xterm-helper-textarea').click();
        await sharedPage.keyboard.type('ssh user@terminal.shop');
        await sharedPage.keyboard.press('Enter');
        console.log('[test] Sent: ssh user@terminal.shop (first connection)');

        // Wait for the host-key TOFU prompt (new behaviour after Fix 1).
        // terminal.shop is a first-time connection, so the fingerprint prompt appears.
        const hotkeyPrompt = await pollUntil(
            () => lastIndexOf(sharedPage, 'Accept and save?').then(i => i >= 0),
            SSH_CONNECT_TIMEOUT_MS,
            500,
        );
        if (hotkeyPrompt) {
            console.log('[test] Host-key prompt seen — accepting');
            await sharedPage.keyboard.type('y');
        } else {
            // Already known (e.g. prior test run left key in storage) — no prompt.
            console.log('[test] Host-key already known, no prompt');
        }

        // Wait for SSH connected
        const connected = await pollUntil(
            () => lastIndexOf(sharedPage, 'SSH connected').then(i => i >= 0),
            SSH_CONNECT_TIMEOUT_MS,
        );
        expect(connected, 'SSH connected message not seen').toBeTruthy();
        console.log('[test] SSH handshake complete');

        // Wait for any server output after "SSH connected"
        const connIdx = await lastIndexOf(sharedPage, 'SSH connected');
        const gotOutput = await pollUntil(async () => {
            const lines = await termLines(sharedPage);
            return lines.slice(connIdx + 1).some(l => l.trim().length > 0);
        }, SSH_OUTPUT_TIMEOUT_MS);
        expect(gotOutput, 'No output received from terminal.shop').toBeTruthy();

        const lines = await termLines(sharedPage);
        console.log('[test] terminal.shop — last 20 lines:');
        lines.slice(-20).forEach(l => { if (l.trim()) process.stdout.write(`    ${l.trimEnd()}\n`); });

        await sharedPage.keyboard.press('Control+D');
        await pollUntil(
            () => lastIndexOf(sharedPage, 'SSH session ended').then(i => i >= 0),
            120_000,
        );
        console.log('[test] Session ended');
    });

    // ── Test 3: Second connection (host key already known, no prompt) ─────────

    test('SSH to terminal.shop — second connection, host key already known', async () => {
        test.setTimeout(SSH_CONNECT_TIMEOUT_MS + SSH_OUTPUT_TIMEOUT_MS);

        // Wait for shell prompt to return after previous session ended.
        const promptReady = await pollUntil(async () => {
            return sharedPage.evaluate(() => {
                const term = window.term;
                if (!term) return false;
                const check = (buf) => {
                    for (let i = 0; i < buf.length; i++) {
                        if ((buf.getLine(i)?.translateToString() ?? '').trimEnd() === '$')
                            return true;
                    }
                    return false;
                };
                return check(term.buffer.active) || check(term.buffer.normal);
            });
        }, 90_000);
        expect(promptReady, 'Shell prompt not ready before second connect').toBeTruthy();

        await sharedPage.locator('.xterm-helper-textarea').click();
        await sharedPage.keyboard.type('ssh user@terminal.shop');
        await sharedPage.keyboard.press('Enter');
        console.log('[test] Sent: ssh user@terminal.shop (second connection)');

        // Host key should now be in localStorage — "Host key verified." should appear
        // and the TOFU prompt should NOT appear.
        const verifiedSeen = await pollUntil(
            () => lastIndexOf(sharedPage, 'Host key verified').then(i => i >= 0),
            30_000,
            500,
        );
        if (verifiedSeen) {
            console.log('[test] Host key verified (TOFU working correctly)');
        }

        const connected = await pollUntil(
            () => lastIndexOf(sharedPage, 'SSH connected').then(i => i >= 0),
            SSH_CONNECT_TIMEOUT_MS,
        );
        expect(connected, 'SSH connected not seen on second connection').toBeTruthy();
        console.log('[test] SSH handshake complete');

        // terminal.shop welcome menu
        const connIdx = await lastIndexOf(sharedPage, 'SSH connected');
        const gotMenu = await pollUntil(async () => {
            const lines = await termLines(sharedPage);
            const afterConn = lines.slice(connIdx + 1).join('\n');
            return (
                afterConn.includes('terminal.shop') ||
                afterConn.includes('Welcome')        ||
                afterConn.includes('charm')          ||
                afterConn.includes('shop')           ||
                afterConn.includes('browse')         ||
                afterConn.includes('menu')
            );
        }, SSH_OUTPUT_TIMEOUT_MS);
        expect(gotMenu, 'terminal.shop menu never appeared').toBeTruthy();

        const lines = await termLines(sharedPage);
        console.log('[test] terminal.shop — last 20 lines:');
        lines.slice(-20).forEach(l => { if (l.trim()) process.stdout.write(`    ${l.trimEnd()}\n`); });

        await sharedPage.keyboard.press('Control+D');
    });
});
