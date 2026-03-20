import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TorBridge } from '../js/tor-bridge-module.js';

function makeMockArti() {
    return {
        ArtiBridge: class {
            constructor() {}
            async connect_onion(jsConn, address) { return 1; }
            async read(connId, size) { return new Uint8Array([1, 2, 3]); }
            async write(connId, data) { return data.length; }
            async close(connId) {}
        },
    };
}

function makeMockSnowflakeConn() {
    return {
        read: (size) => ({ data: new Uint8Array([1, 2, 3]) }),
        write: (data) => ({ written: data.length }),
        close: () => ({}),
    };
}

describe('TorBridge', () => {
    let bridge;

    beforeEach(() => {
        bridge = new TorBridge();
    });

    // --- init ---

    it('starts uninitialized', () => {
        expect(bridge.artiBridge).toBeNull();
    });

    it('init() throws when arti module is missing', async () => {
        await expect(bridge.init(undefined)).rejects.toThrow('Arti WASM module not loaded');
    });

    it('init() sets artiBridge from provided module', async () => {
        await bridge.init(makeMockArti());
        expect(bridge.artiBridge).not.toBeNull();
    });

    // --- getStatus ---

    it('getStatus() initial state', () => {
        const s = bridge.getStatus();
        expect(s.initialized).toBe(false);
        expect(s.snowflakeConnected).toBe(false);
        expect(s.activeConnections).toBe(0);
    });

    it('getStatus() after init', async () => {
        await bridge.init(makeMockArti());
        expect(bridge.getStatus().initialized).toBe(true);
    });

    it('getStatus() counts active connections', async () => {
        await bridge.init(makeMockArti());
        bridge.snowflakeConn = makeMockSnowflakeConn();

        await bridge.connectToOnion('test.onion:80');
        expect(bridge.getStatus().activeConnections).toBe(1);
    });

    it('getStatus() decrements after close', async () => {
        await bridge.init(makeMockArti());
        bridge.snowflakeConn = makeMockSnowflakeConn();

        const id = await bridge.connectToOnion('test.onion:80');
        await bridge.close(id);
        expect(bridge.getStatus().activeConnections).toBe(0);
    });

    it('getStatus() reflects snowflakeConnected', () => {
        bridge.snowflakeConn = makeMockSnowflakeConn();
        expect(bridge.getStatus().snowflakeConnected).toBe(true);
    });

    // --- connectToOnion ---

    it('connectToOnion() throws without snowflakeConn', async () => {
        await bridge.init(makeMockArti());
        await expect(bridge.connectToOnion('test.onion:22'))
            .rejects.toThrow('Snowflake connection not established');
    });

    it('connectToOnion() returns connection ID', async () => {
        await bridge.init(makeMockArti());
        bridge.snowflakeConn = makeMockSnowflakeConn();

        const id = await bridge.connectToOnion('test.onion:22');
        expect(typeof id).toBe('number');
    });

    it('connectToOnion() stores connection in torConnections', async () => {
        await bridge.init(makeMockArti());
        bridge.snowflakeConn = makeMockSnowflakeConn();

        const id = await bridge.connectToOnion('test.onion:22');
        expect(bridge.torConnections.has(id)).toBe(true);
        expect(bridge.torConnections.get(id).onionAddress).toBe('test.onion:22');
    });

    it('connectToOnion() propagates artiBridge errors', async () => {
        const arti = makeMockArti();
        arti.ArtiBridge = class {
            constructor() {}
            async connect_onion() { throw new Error('circuit build failed'); }
        };
        await bridge.init(arti);
        bridge.snowflakeConn = makeMockSnowflakeConn();

        await expect(bridge.connectToOnion('test.onion:22')).rejects.toThrow('circuit build failed');
    });

    // --- createJsConnectionWrapper ---

    it('wrapper read() returns data from conn', () => {
        const conn = { read: () => ({ data: new Uint8Array([5, 6]) }) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        const result = wrapper.read(2);
        expect(result).toEqual(new Uint8Array([5, 6]));
    });

    it('wrapper read() throws on error', () => {
        const conn = { read: () => ({ error: 'broken pipe' }) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        expect(() => wrapper.read(10)).toThrow('broken pipe');
    });

    it('wrapper read() throws on EOF', () => {
        const conn = { read: () => ({ eof: true }) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        expect(() => wrapper.read(10)).toThrow('Connection closed (EOF)');
    });

    it('wrapper write() returns bytes written', () => {
        const conn = { write: (data) => ({ written: data.length }) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        expect(wrapper.write(new Uint8Array([1, 2, 3]))).toBe(3);
    });

    it('wrapper write() throws on error', () => {
        const conn = { write: () => ({ error: 'write failed' }) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        expect(() => wrapper.write(new Uint8Array([1]))).toThrow('write failed');
    });

    it('wrapper close() succeeds without error field', () => {
        const conn = { close: () => ({}) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        expect(() => wrapper.close()).not.toThrow();
    });

    it('wrapper close() throws on error', () => {
        const conn = { close: () => ({ error: 'close failed' }) };
        const wrapper = bridge.createJsConnectionWrapper(conn);
        expect(() => wrapper.close()).toThrow('close failed');
    });

    // --- read / write (delegates to artiBridge) ---

    it('read() throws when not initialized', async () => {
        await expect(bridge.read(1)).rejects.toThrow('Arti bridge not initialized');
    });

    it('write() throws when not initialized', async () => {
        await expect(bridge.write(1, new Uint8Array([1]))).rejects.toThrow('Arti bridge not initialized');
    });

    it('close() throws when not initialized', async () => {
        await expect(bridge.close(1)).rejects.toThrow('Arti bridge not initialized');
    });

    it('read() delegates to artiBridge.read', async () => {
        const arti = makeMockArti();
        const readMock = vi.fn().mockResolvedValue(new Uint8Array([9]));
        arti.ArtiBridge = class {
            constructor() {}
            read = readMock;
            async write() {}
            async close() {}
            async connect_onion() { return 1; }
        };
        await bridge.init(arti);
        await bridge.read(42, 128);
        expect(readMock).toHaveBeenCalledWith(42, 128);
    });

    it('write() delegates to artiBridge.write', async () => {
        const arti = makeMockArti();
        const writeMock = vi.fn().mockResolvedValue(3);
        arti.ArtiBridge = class {
            constructor() {}
            write = writeMock;
            async read() {}
            async close() {}
            async connect_onion() { return 1; }
        };
        await bridge.init(arti);
        const data = new Uint8Array([1, 2, 3]);
        await bridge.write(42, data);
        expect(writeMock).toHaveBeenCalledWith(42, data);
    });
});
