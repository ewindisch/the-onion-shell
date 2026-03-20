/**
 * ssh-server.js — Local ssh2 test server fixture.
 *
 * Starts a real SSH server on a random port using the `ssh2` npm package.
 * Generates a fresh Ed25519 host key on each call and computes the SHA256
 * fingerprint in SSH-wire format (identical to what Go's crypto/ssh produces).
 *
 * Usage:
 *   const srv = await createSshServer({ authMode: 'none' });
 *   // srv.port, srv.fingerprint, srv.hostKeyType, srv.hostKeyFile, srv.stop()
 */
import ssh2pkg from 'ssh2';
const { Server, utils: sshUtils } = ssh2pkg;
import { createHash } from 'crypto';
import net from 'net';

/**
 * Compute the SSH SHA256 fingerprint from an ssh2-parsed key.
 * Uses getPublicSSH() which returns the SSH wire-format public key blob —
 * the same bytes Go's crypto/ssh uses when displaying fingerprints.
 */
function sshFingerprint(parsedKey) {
    const pubSSH = parsedKey.getPublicSSH();
    return createHash('sha256').update(pubSSH).digest('base64').replace(/=+$/, '');
}

/**
 * Find a free TCP port.
 */
function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });
}

/**
 * Create and start a local SSH test server.
 *
 * @param {object} opts
 * @param {'none'|'password'} [opts.authMode='none'] - Authentication mode.
 * @param {string} [opts.password='testpass'] - Required password when authMode='password'.
 * @param {string} [opts.username='testuser'] - Accepted username.
 * @param {string} [opts.welcomeBanner='\r\nWelcome to mock SSH\r\n'] - PTY welcome text.
 * @returns {Promise<{port: number, fingerprint: string, hostKeyType: string, hostKeyFile: string, stop: () => void}>}
 */
export async function createSshServer({
    authMode = 'none',
    password = 'testpass',
    username = 'testuser',
    welcomeBanner = '\r\nWelcome to mock SSH\r\n$ ',
} = {}) {
    const port = await getFreePort();

    // Generate Ed25519 host key using ssh2's own generator (accepts its own format).
    const { private: privateKeyStr } = sshUtils.generateKeyPairSync('ed25519');
    const parsedKey = sshUtils.parseKey(privateKeyStr);
    if (parsedKey instanceof Error) throw new Error(`Key parse failed: ${parsedKey.message}`);

    const fingerprint = sshFingerprint(parsedKey);

    // Build the hostkey file content that Go's ssh.go writes to cap/N/hostkey.
    // MD5 is omitted — boot.js only uses sha256.
    const hostKeyFile = `hostname=testhost\ntype=ed25519\nmd5=\nsha256=${fingerprint}\n`;

    const server = new Server({ hostKeys: [privateKeyStr] }, (client) => {
        client.on('authentication', (ctx) => {
            if (authMode === 'none') {
                ctx.accept();
                return;
            }
            if (authMode === 'password' && ctx.method === 'password') {
                if (ctx.username === username && ctx.credentials.password === password) {
                    ctx.accept();
                } else {
                    ctx.reject(['password']);
                }
                return;
            }
            ctx.reject(['password']);
        });

        client.on('ready', () => {
            client.on('session', (accept) => {
                const session = accept();
                session.once('pty', (accept) => { accept(); });
                session.once('shell', (accept) => {
                    const stream = accept();
                    stream.write(welcomeBanner);
                    stream.on('data', (data) => {
                        // Simple echo
                        stream.write(data);
                    });
                });
            });
        });

        client.on('error', () => {}); // suppress test noise
    });

    await new Promise((resolve, reject) => {
        server.listen(port, '127.0.0.1', () => resolve());
        server.on('error', reject);
    });

    return {
        port,
        fingerprint,
        hostKeyType: 'ed25519',
        hostKeyFile,
        stop() { server.close(); },
    };
}
