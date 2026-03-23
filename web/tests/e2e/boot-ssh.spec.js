/**
 * boot-ssh.spec.js — SSH host-key TOFU and authentication workflow tests.
 *
 * All tests use a fully-mocked VFS (window.__wfs) so no real Tor or WASM is
 * needed.  The VFS mock drives the SSH cap state machine:
 *
 *   cap/N/ctl ← 'connect-arti ...'
 *     → after 50 ms sets cap/N/hostkey + state = 'verifying_hostkey'
 *   cap/N/hostkey_ctl ← 'accept\n'
 *     → after 30 ms state = 'connected', after 1500 ms state = 'disconnected'
 *   cap/N/hostkey_ctl ← 'reject\n'
 *     → after 30 ms state = 'error: rejected'
 *
 * Tests that need a realistic host-key fingerprint use the `sshServer` fixture
 * (a real local ssh2 server).  The actual SSH session is still mocked — the
 * fixture provides only the fingerprint.
 */
import { test as _base, expect } from '@playwright/test';
import { test as fixtureTest } from './fixtures.js';
import {
    addBaseMocks,
    routeTorBridgeStub,
    routeWanixHandleStub,
    addMockWFS,
    waitForShellPrompt,
    waitForTermText,
    termLines,
} from './fixtures/page-mocks.js';

// ── Shared boot-up setup ──────────────────────────────────────────────────────

async function setupMockPage(page, { hostKeyFile = '' } = {}) {
    await addBaseMocks(page);
    await routeTorBridgeStub(page);
    await routeWanixHandleStub(page);
    await addMockWFS(page, { hostKeyFile });
}

async function bootAndPrompt(page) {
    await page.goto('/');
    const ready = await waitForShellPrompt(page, 20_000);
    expect(ready, 'Shell prompt never appeared').toBeTruthy();
}

async function typeSSHCommand(page, host = 'testhost', user = 'user') {
    await page.locator('.xterm-helper-textarea').click();
    await page.keyboard.type(`ssh ${user}@${host}`);
    await page.keyboard.press('Enter');
}

// ── Helper: hash hostname the same way boot.js does (P4) ─────────────────────

async function hashHost(page, host) {
    return page.evaluate(async h => {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(h));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }, host);
}

// ── Tests using a synthetic host key ─────────────────────────────────────────

const FAKE_FP   = 'AAAAAAAABBBBBBBBCCCCCCCCDDDDDDDDEEEEEEEEFFFFFFFF00000000';
const FAKE_FP2  = 'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const FAKE_KEYFILE  = `hostname=testhost\ntype=ed25519\nmd5=\nsha256=${FAKE_FP}\n`;
const FAKE_KEYFILE2 = `hostname=testhost\ntype=ed25519\nmd5=\nsha256=${FAKE_FP2}\n`;

_base.describe('SSH host-key TOFU', () => {
    _base.beforeEach(async ({ page }) => {
        await setupMockPage(page, { hostKeyFile: FAKE_KEYFILE });
    });

    _base.test('first connect: fingerprint shown, accept saves key and connects', async ({ page }) => {
        await bootAndPrompt(page);
        await typeSSHCommand(page);

        // Should show fingerprint prompt
        const promptSeen = await waitForTermText(page, 'Accept and save?', 10_000);
        expect(promptSeen, 'Accept and save? prompt never appeared').toBeTruthy();

        // Fingerprint should be displayed
        const fpSeen = await waitForTermText(page, FAKE_FP, 10_000);
        expect(fpSeen, 'Fingerprint not displayed').toBeTruthy();

        // Accept
        await page.keyboard.type('y');

        // Should proceed to connected
        const connSeen = await waitForTermText(page, 'SSH connected', 10_000);
        expect(connSeen, 'SSH connected message not seen after accept').toBeTruthy();

        // Key should be saved in localStorage (under hashed hostname)
        const hashedKey = await hashHost(page, 'testhost');
        const stored = await page.evaluate(
            ([hk, fp]) => JSON.parse(localStorage.getItem('osh-hostkeys') || '{}')[hk] === fp,
            [hashedKey, FAKE_FP],
        );
        expect(stored, 'Fingerprint not saved in localStorage').toBe(true);
    });

    _base.test('first connect: fingerprint shown, reject aborts connection', async ({ page }) => {
        await bootAndPrompt(page);
        await typeSSHCommand(page);

        const promptSeen = await waitForTermText(page, 'Accept and save?', 10_000);
        expect(promptSeen).toBeTruthy();

        // Reject
        await page.keyboard.type('n');

        const rejectedSeen = await waitForTermText(page, 'Host key rejected', 10_000);
        expect(rejectedSeen, 'Host key rejected message not seen').toBeTruthy();

        // SSH connected must NOT appear
        const lines = await termLines(page);
        expect(lines.some(l => l.includes('SSH connected'))).toBe(false);

        // Nothing saved in localStorage
        const hashedKey = await hashHost(page, 'testhost');
        const stored = await page.evaluate(hk =>
            JSON.parse(localStorage.getItem('osh-hostkeys') || '{}')[hk],
            hashedKey,
        );
        expect(stored).toBeUndefined();
    });

    _base.test('known key: auto-accepted, no prompt', async ({ page }) => {
        // Pre-seed localStorage with the correct fingerprint (hashed hostname)
        await page.addInitScript(async (fp) => {
            const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('testhost'));
            const hk = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
            localStorage.setItem('osh-hostkeys', JSON.stringify({ [hk]: fp }));
        }, FAKE_FP);

        await bootAndPrompt(page);
        await typeSSHCommand(page);

        // Should see "Host key verified." immediately
        const verifiedSeen = await waitForTermText(page, 'Host key verified', 10_000);
        expect(verifiedSeen, 'Host key verified message not seen').toBeTruthy();

        // Prompt must NOT appear
        const lines = await termLines(page);
        expect(lines.some(l => l.includes('Accept and save?'))).toBe(false);

        // Connection should proceed
        const connSeen = await waitForTermText(page, 'SSH connected', 10_000);
        expect(connSeen, 'SSH connected message not seen').toBeTruthy();
    });

    _base.test('changed key: MITM warning shown, reject aborts connection', async ({ page }) => {
        // localStorage has OLD fingerprint; server presents FAKE_FP (different)
        await page.addInitScript(async ([host, oldFp]) => {
            const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(host));
            const hk = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
            localStorage.setItem('osh-hostkeys', JSON.stringify({ [hk]: oldFp }));
        }, ['testhost', FAKE_FP2]);

        // WFS returns FAKE_FP (looks like MITM — different from stored FAKE_FP2)
        // (hostKeyFile is already set to FAKE_KEYFILE which uses FAKE_FP)

        await bootAndPrompt(page);
        await typeSSHCommand(page);

        // Should show MITM warning
        const warnSeen = await waitForTermText(page, 'Host key has CHANGED', 10_000);
        expect(warnSeen, 'MITM warning not shown').toBeTruthy();

        // Old and new fingerprints should both be visible
        const oldSeen = await waitForTermText(page, FAKE_FP2, 5_000);
        expect(oldSeen, 'Old fingerprint not shown').toBeTruthy();
        const newSeen = await waitForTermText(page, FAKE_FP, 5_000);
        expect(newSeen, 'New fingerprint not shown').toBeTruthy();

        // Prompt should appear
        const promptSeen = await waitForTermText(page, 'Accept and save?', 5_000);
        expect(promptSeen).toBeTruthy();

        // Reject
        await page.keyboard.type('n');

        const rejectedSeen = await waitForTermText(page, 'Host key rejected', 10_000);
        expect(rejectedSeen).toBeTruthy();

        // Stored key must not have changed
        const hashedKey = await hashHost(page, 'testhost');
        const stillOld = await page.evaluate(([hk, fp]) =>
            JSON.parse(localStorage.getItem('osh-hostkeys') || '{}')[hk] === fp,
            [hashedKey, FAKE_FP2]
        );
        expect(stillOld, 'Old key was overwritten despite rejection').toBe(true);
    });

    _base.test('changed key: accept updates stored fingerprint', async ({ page }) => {
        await page.addInitScript(async ([host, oldFp]) => {
            const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(host));
            const hk = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
            localStorage.setItem('osh-hostkeys', JSON.stringify({ [hk]: oldFp }));
        }, ['testhost', FAKE_FP2]);

        await bootAndPrompt(page);
        await typeSSHCommand(page);

        await waitForTermText(page, 'Accept and save?', 10_000);
        await page.keyboard.type('y');

        const connSeen = await waitForTermText(page, 'SSH connected', 10_000);
        expect(connSeen, 'SSH connected not seen after accepting new key').toBeTruthy();

        // Stored fingerprint must be the NEW one
        const hashedKey = await hashHost(page, 'testhost');
        const updatedFp = await page.evaluate(hk =>
            JSON.parse(localStorage.getItem('osh-hostkeys') || '{}')[hk],
            hashedKey,
        );
        expect(updatedFp).toBe(FAKE_FP);
    });
});

// ── Tests using a realistic ssh2 server fingerprint ──────────────────────────

fixtureTest.describe('SSH auth workflows (ssh2 fixture)', () => {
    fixtureTest('no-auth: realistic fingerprint prompt, accept connects', async ({ page, sshServer }) => {
        // Use the real ssh2 server fingerprint in the mock WFS
        await setupMockPage(page, { hostKeyFile: sshServer.hostKeyFile });

        await bootAndPrompt(page);
        await typeSSHCommand(page, 'testhost');

        const promptSeen = await waitForTermText(page, 'Accept and save?', 10_000);
        expect(promptSeen, 'Accept and save? prompt not seen').toBeTruthy();

        // Real fingerprint should appear
        const fpSeen = await waitForTermText(page, sshServer.fingerprint, 10_000);
        expect(fpSeen, `Fingerprint ${sshServer.fingerprint} not shown`).toBeTruthy();

        await page.keyboard.type('y');

        const connSeen = await waitForTermText(page, 'SSH connected', 10_000);
        expect(connSeen, 'SSH connected not seen').toBeTruthy();

        // Fingerprint stored correctly (under hashed hostname)
        const hashedKey = await hashHost(page, 'testhost');
        const stored = await page.evaluate(
            ([hk, fp]) => JSON.parse(localStorage.getItem('osh-hostkeys') || '{}')[hk] === fp,
            [hashedKey, sshServer.fingerprint],
        );
        expect(stored).toBe(true);
    });

    fixtureTest('auth failure: error message displayed', async ({ page, sshServer }) => {
        // Set mock WFS to transition to auth error state after hostkey accept
        await addBaseMocks(page);
        await routeTorBridgeStub(page);
        await routeWanixHandleStub(page);

        // Override the standard mock WFS with one that returns auth error after accept
        await page.addInitScript(({ hostKeyFile }) => {
            window.__mockHostkeyFile = hostKeyFile;
            window.__sfConns = {
                sf1: {
                    read:  (_size) => Promise.resolve({ data: new Uint8Array([1]) }),
                    write: (data)  => Promise.resolve({ written: data.length }),
                    close: ()      => Promise.resolve({}),
                },
            };

            const caps = {};
            let counter = 0;

            window.__wfs = {
                async readText(path) {
                    if (path === 'cap/new/snowflake') {
                        counter++;
                        caps[counter] = { type: 'snowflake', state: 'idle' };
                        return String(counter);
                    }
                    if (path === 'cap/new/ssh') {
                        counter++;
                        caps[counter] = { type: 'ssh', state: 'connecting' };
                        return String(counter);
                    }
                    const m = path.match(/^cap\/(\d+)\/(.+)$/);
                    if (!m) return '';
                    const [, n, field] = m;
                    const cap = caps[n];
                    if (!cap) return 'error: unknown cap';
                    if (field === 'id')     return `sf${n}`;
                    if (field === 'status') return cap.state;
                    if (field === 'hostkey') return cap.hostkey || '';
                    return '';
                },
                async writeFile(path, data) {
                    const text = new TextDecoder().decode(data);
                    const m = path.match(/^cap\/(\d+)\/(.+)$/);
                    if (!m) return;
                    const [, n, field] = m;
                    const cap = caps[n];
                    if (!cap) return;
                    if (field === 'ctl' && cap.type === 'snowflake' && text.startsWith('dial')) {
                        setTimeout(() => { cap.state = 'connected'; }, 30);
                    }
                    if (field === 'ctl' && cap.type === 'ssh' && text.startsWith('connect-arti')) {
                        setTimeout(() => {
                            cap.hostkey = window.__mockHostkeyFile;
                            cap.state = 'verifying_hostkey';
                        }, 50);
                    }
                    if (field === 'hostkey_ctl') {
                        if (text.trim() === 'accept') {
                            // Simulate authentication failure after host key accepted
                            setTimeout(() => { cap.state = 'error: authentication failed'; }, 30);
                        } else {
                            setTimeout(() => { cap.state = 'error: rejected'; }, 30);
                        }
                    }
                },
                async openReadable(_path) {
                    return new ReadableStream({ start(c) { c.close(); } });
                },
            };
        }, { hostKeyFile: sshServer.hostKeyFile });

        await bootAndPrompt(page);
        await typeSSHCommand(page, 'testhost');

        await waitForTermText(page, 'Accept and save?', 10_000);
        await page.keyboard.type('y');

        const errSeen = await waitForTermText(page, 'SSH error', 15_000);
        expect(errSeen, 'SSH error message not displayed after auth failure').toBeTruthy();
    });
});
