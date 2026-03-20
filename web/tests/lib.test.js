import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPortConn, waitFor } from '../js/lib.js';

// --- createPortConn ---

function createMockPort() {
    let messageHandler = null;
    const sent = [];
    const port = {
        get onmessage() { return messageHandler; },
        set onmessage(fn) { messageHandler = fn; },
        start: vi.fn(),
        close: vi.fn(),
        postMessage: vi.fn((data, transfer) => sent.push({ data, transfer })),
        _sent: sent,
        _deliver(data) {
            if (messageHandler) messageHandler({ data });
        },
    };
    return port;
}

describe('createPortConn', () => {
    it('calls port.start() on creation', () => {
        const port = createMockPort();
        createPortConn(port);
        expect(port.start).toHaveBeenCalledOnce();
    });

    it('read resolves with buffered data when available', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        port._deliver(new Uint8Array([1, 2, 3]));

        const buf = new Uint8Array(10);
        const n = await conn.read(buf);
        expect(n).toBe(3);
        expect(buf[0]).toBe(1);
        expect(buf[1]).toBe(2);
        expect(buf[2]).toBe(3);
    });

    it('read waits when no data is available', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        const buf = new Uint8Array(10);
        const readPromise = conn.read(buf);

        // Deliver data after the read is pending
        port._deliver(new Uint8Array([42]));

        const n = await readPromise;
        expect(n).toBe(1);
        expect(buf[0]).toBe(42);
    });

    it('read handles partial copy and buffers remainder', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        port._deliver(new Uint8Array([1, 2, 3, 4, 5]));

        // Read only 3 bytes
        const buf1 = new Uint8Array(3);
        const n1 = await conn.read(buf1);
        expect(n1).toBe(3);

        // Remaining 2 bytes should be buffered for next read
        const buf2 = new Uint8Array(10);
        const n2 = await conn.read(buf2);
        expect(n2).toBe(2);
        expect(buf2[0]).toBe(4);
        expect(buf2[1]).toBe(5);
    });

    it('read handles ArrayBuffer messages', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        const ab = new ArrayBuffer(3);
        new Uint8Array(ab).set([10, 20, 30]);
        port._deliver(ab);

        const buf = new Uint8Array(10);
        const n = await conn.read(buf);
        expect(n).toBe(3);
        expect(buf[0]).toBe(10);
    });

    it('read returns null (EOF) when closed', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);
        conn.close();

        const buf = new Uint8Array(10);
        const result = await conn.read(buf);
        expect(result).toBeNull();
    });

    it('read resolves pending waiters with null on close', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        const buf = new Uint8Array(10);
        const readPromise = conn.read(buf);

        conn.close();

        const result = await readPromise;
        expect(result).toBeNull();
    });

    it('write sends a copy of the buffer via postMessage', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        const buf = new Uint8Array([7, 8, 9]);
        await conn.write(buf);

        expect(port.postMessage).toHaveBeenCalledOnce();
        const { data } = port._sent[0];
        expect(data).toBeInstanceOf(ArrayBuffer);
        expect(new Uint8Array(data)).toEqual(new Uint8Array([7, 8, 9]));
    });

    it('write returns the number of bytes written', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        const n = await conn.write(new Uint8Array([1, 2, 3, 4]));
        expect(n).toBe(4);
    });

    it('write rejects when closed', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);
        conn.close();

        await expect(conn.write(new Uint8Array([1]))).rejects.toThrow('connection closed');
    });

    it('write sends a copy (mutation after write does not affect sent data)', async () => {
        const port = createMockPort();
        const conn = createPortConn(port);

        const buf = new Uint8Array([1, 2, 3]);
        await conn.write(buf);

        // Mutate original after write
        buf[0] = 99;

        const { data } = port._sent[0];
        expect(new Uint8Array(data)[0]).toBe(1); // sent copy is unchanged
    });

    it('close calls port.close()', () => {
        const port = createMockPort();
        const conn = createPortConn(port);
        conn.close();
        expect(port.close).toHaveBeenCalledOnce();
    });
});

// --- waitFor ---

describe('waitFor', () => {
    let target;

    beforeEach(() => {
        target = new EventTarget();
    });

    it('resolves true immediately when check already returns true', async () => {
        const result = await waitFor(() => true, 'test-event', 0, target);
        expect(result).toBe(true);
    });

    it('resolves true when event fires and check passes', async () => {
        let flag = false;
        const p = waitFor(() => flag, 'flag-event', 0, target);

        // Deliver event in next microtask
        setTimeout(() => {
            flag = true;
            target.dispatchEvent(new Event('flag-event'));
        }, 10);

        const result = await p;
        expect(result).toBe(true);
    });

    it('resolves false on timeout when check never passes', async () => {
        const result = await waitFor(() => false, 'never-event', 50, target);
        expect(result).toBe(false);
    });

    it('does not resolve twice when event fires multiple times', async () => {
        let count = 0;
        let flag = false;

        const p = waitFor(() => flag, 'multi-event', 0, target).then(v => {
            count++;
            return v;
        });

        flag = true;
        target.dispatchEvent(new Event('multi-event'));
        target.dispatchEvent(new Event('multi-event'));

        await p;
        // Give time for any spurious resolutions
        await new Promise(r => setTimeout(r, 20));

        expect(count).toBe(1);
    });

    it('cleans up event listener after resolving', async () => {
        let flag = false;
        const addSpy = vi.spyOn(target, 'removeEventListener');

        const p = waitFor(() => flag, 'cleanup-event', 0, target);
        flag = true;
        target.dispatchEvent(new Event('cleanup-event'));
        await p;

        expect(addSpy).toHaveBeenCalledWith('cleanup-event', expect.any(Function));
    });
});
