/**
 * tls-relay.js — Test helper that creates a real TLS server in the Playwright
 * Node process and relays bytes to/from the browser-side mock jsConn.
 *
 * The WASM OpenSSL client performs a real TLS handshake against this server —
 * no crypto is mocked.
 *
 * Architecture:
 *   WASM OpenSSL ←→ mock jsConn.read/write ←→ page.exposeFunction relay ←→ Node TCP → TLS server
 *
 * Usage in a test:
 *   const relay = await createTlsRelay(page, { hostname, httpResponse });
 *   // In page.evaluate, inject test CA into Emscripten FS:
 *   //   Module.FS.writeFile('/res/cacert.pem', existingPem + relay.caCertPem);
 *   // Create mock torBridge that wires jsConn via createTlsRelayConn()
 *   await relay.close();
 */

import tls from 'node:tls';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Generate a test CA + server certificate for the given hostname using openssl CLI.
 * All inputs are hardcoded — no user-supplied data reaches the shell.
 */
function generateTestCerts(hostname) {
    const dir = mkdtempSync(join(tmpdir(), 'tls-relay-'));

    // CA key + self-signed cert
    execFileSync('openssl', [
        'ecparam', '-genkey', '-name', 'prime256v1', '-out', join(dir, 'ca.key'),
    ], { stdio: 'ignore' });
    execFileSync('openssl', [
        'req', '-new', '-x509', '-key', join(dir, 'ca.key'),
        '-out', join(dir, 'ca.crt'), '-days', '1', '-subj', '/CN=Test CA',
    ], { stdio: 'ignore' });

    // Server key + CSR + cert signed by CA (with SAN for hostname verification)
    execFileSync('openssl', [
        'ecparam', '-genkey', '-name', 'prime256v1', '-out', join(dir, 'server.key'),
    ], { stdio: 'ignore' });

    const sanConf = [
        '[req]', 'req_extensions = v3_req', 'distinguished_name = dn',
        '[dn]', '[v3_req]', `subjectAltName = DNS:${hostname}`,
    ].join('\n');
    writeFileSync(join(dir, 'san.cnf'), sanConf);

    execFileSync('openssl', [
        'req', '-new', '-key', join(dir, 'server.key'),
        '-out', join(dir, 'server.csr'), '-subj', `/CN=${hostname}`,
        '-config', join(dir, 'san.cnf'),
    ], { stdio: 'ignore' });
    execFileSync('openssl', [
        'x509', '-req', '-in', join(dir, 'server.csr'),
        '-CA', join(dir, 'ca.crt'), '-CAkey', join(dir, 'ca.key'), '-CAcreateserial',
        '-out', join(dir, 'server.crt'), '-days', '1',
        '-extensions', 'v3_req', '-extfile', join(dir, 'san.cnf'),
    ], { stdio: 'ignore' });

    return {
        caCertPem: readFileSync(join(dir, 'ca.crt'), 'utf8'),
        serverCertPem: readFileSync(join(dir, 'server.crt'), 'utf8'),
        serverKeyPem: readFileSync(join(dir, 'server.key'), 'utf8'),
    };
}

/**
 * Create a TLS relay for a Playwright test.
 *
 * Starts a local TLS server that serves `httpResponse` after the TLS handshake.
 * Exposes `__tlsRelaySend` and `__tlsRelayRecv` to the browser page so the
 * mock jsConn can relay raw TCP bytes to/from the TLS server.
 *
 * @param {import('@playwright/test').Page} page
 * @param {object} opts
 * @param {string} opts.hostname - Hostname for the TLS cert SAN
 * @param {string} opts.httpResponse - Raw HTTP response string to serve after handshake
 * @returns {Promise<{ caCertPem: string, injectScript: string, close: () => Promise<void> }>}
 */
export async function createTlsRelay(page, { hostname, httpResponse }) {
    const certs = generateTestCerts(hostname);

    let toBrowserQueue = [];
    let toBrowserResolve = null;
    let closed = false;

    // TLS server that serves the HTTP response after handshake.
    const tlsServer = tls.createServer({
        key: certs.serverKeyPem,
        cert: certs.serverCertPem,
    }, (socket) => {
        socket.write(httpResponse);
        socket.end();
    });

    await new Promise((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const port = tlsServer.address().port;

    // Raw TCP socket that relays bytes between the browser and the TLS server.
    const relay = net.createConnection({ host: '127.0.0.1', port });
    await new Promise((resolve, reject) => {
        relay.on('connect', resolve);
        relay.on('error', reject);
    });

    relay.on('data', (chunk) => {
        const arr = Array.from(new Uint8Array(chunk));
        if (toBrowserResolve) {
            const resolve = toBrowserResolve;
            toBrowserResolve = null;
            resolve(arr);
        } else {
            toBrowserQueue.push(arr);
        }
    });

    relay.on('end', () => {
        closed = true;
        if (toBrowserResolve) {
            toBrowserResolve(null);
            toBrowserResolve = null;
        }
    });

    // Expose relay functions to the browser page.
    await page.exposeFunction('__tlsRelaySend', (bytes) => {
        if (!relay.destroyed) {
            relay.write(Buffer.from(bytes));
        }
    });

    await page.exposeFunction('__tlsRelayRecv', () => {
        if (toBrowserQueue.length > 0) {
            // Concatenate all queued chunks into one response.
            const all = toBrowserQueue.flat();
            toBrowserQueue = [];
            return Promise.resolve(all);
        }
        if (closed) return Promise.resolve(null);
        return new Promise((resolve) => { toBrowserResolve = resolve; });
    });

    // JS code to eval inside the browser that creates a relay-wired jsConn.
    const injectScript = `
        function createTlsRelayConn() {
            return {
                async read(_size) {
                    const bytes = await window.__tlsRelayRecv();
                    if (!bytes) return null;
                    return { data: new Uint8Array(bytes) };
                },
                async write(data) {
                    const arr = Array.from(data instanceof Uint8Array ? data : new Uint8Array(data));
                    await window.__tlsRelaySend(arr);
                    return arr.length;
                },
                close() {},
            };
        }
    `;

    return {
        caCertPem: certs.caCertPem,
        injectScript,
        async close() {
            relay.destroy();
            await new Promise((resolve) => tlsServer.close(resolve));
        },
    };
}
