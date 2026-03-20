# Arti Bridge

Rust/WASM module that provides Tor protocol routing using Arti, designed to work with Go Snowflake transport.

## Architecture

```
┌─────────────────────────────────────────────────┐
│ Browser                                         │
│  ┌──────────────┐  ┌──────────┐  ┌───────────┐│
│  │ Go torterm   │  │JavaScript│  │Rust/Arti  ││
│  │ • SSH        │←─┤  Bridge  │←─┤• Tor      ││
│  │ • Snowflake  │  └──────────┘  │  Protocol ││
│  └──────┬───────┘                └─────┬─────┘│
│         │                              │      │
│         └──────→ (pipes data) ←────────┘      │
└─────────────────────────────────────────────────┘
         ↓ WebRTC
    Tor Relay/Bridge
         ↓
    Tor Network
         ↓
   .onion Service
```

## Purpose

This bridge solves the problem that:
- **Go** has excellent Snowflake implementation (connects to Tor relay)
- **Go** has NO Tor protocol implementation (can't route to .onion addresses)
- **Rust** has Arti (Tor protocol implementation)
- **Rust** SSH libraries don't work well in WASM

The solution: Let each language do what it does best, bridge them via JavaScript.

## Building

### Prerequisites

```bash
# Install Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Add WASM target
rustup target add wasm32-unknown-unknown

# Install wasm-pack
cargo install wasm-pack
```

### Build

```bash
cd arti-bridge
./build.sh
```

This generates WASM files in `../web/arti-pkg/`:
- `arti_bridge.js` - JavaScript bindings
- `arti_bridge_bg.wasm` - Compiled WASM binary
- `arti_bridge.d.ts` - TypeScript definitions

## Usage

### 1. Load in HTML

```html
<!-- Load Arti WASM -->
<script type="module">
  import init, { ArtiBridge } from './arti-pkg/arti_bridge.js';

  await init();
  window.arti = { ArtiBridge };

  console.log('Arti bridge loaded');
</script>

<!-- Load bridge coordination -->
<script src="js/tor-bridge.js"></script>
```

### 2. Use in JavaScript

```javascript
// Initialize the bridge
const bridge = new TorBridge();
await bridge.init();

// Connect to onion service
const connId = await bridge.connectToOnion('xyz.onion:22');

// Read/write
const data = await bridge.read(connId, 4096);
await bridge.write(connId, new Uint8Array([...]));

// Close
await bridge.close(connId);
```

## Development

### Current Status

**Phase 1: Skeleton Implementation** ✅
- [x] Project structure
- [x] WASM bindings
- [x] JavaScript bridge
- [x] Build system

**Phase 2: Arti Integration** (TODO)
- [ ] Initialize Arti TorClient over JS stream
- [ ] Build Tor circuits
- [ ] Route to .onion addresses
- [ ] Handle Tor cells and crypto

**Phase 3: Production Ready** (TODO)
- [ ] Error handling
- [ ] Connection pooling
- [ ] Performance optimization
- [ ] Testing

### Testing

```bash
# Run Rust tests
cargo test

# Test WASM build
./build.sh

# Test in browser
cd ../web && python3 -m http.server 8080
# Open http://localhost:8080
```

## How It Works

### 1. Snowflake Establishes Base Connection

```go
// Go side (torterm.wasm)
conn, _ := snowflake.Dial() // Connects to Tor relay
// Expose this connection to JS
```

### 2. JavaScript Wraps Connection

```javascript
// JS side
const jsConn = {
  read: async (size) => {
    return await goWasm.readConnection(connId, size);
  },
  write: async (data) => {
    return await goWasm.writeConnection(connId, data);
  }
};
```

### 3. Rust Arti Routes Through Tor

```rust
// Rust side
let stream = JsStream::new(js_conn); // Wraps JS object
let tor_client = TorClient::create_over_stream(stream).await;
let onion_conn = tor_client.connect("xyz.onion:22").await;
```

### 4. SSH Runs Over Onion Connection

```go
// Go side
ssh_conn, _ := ssh.Dial("tcp", "", config, onion_conn)
// Normal SSH session
```

## Dependencies

### Rust
- `wasm-bindgen` - JS/WASM bindings
- `arti-client` - Tor protocol implementation
- `tokio` - Async runtime (WASM-compatible subset)
- `futures` - Async utilities
- `web-sys` - Browser APIs

### JavaScript
- None! Pure JS bridge

### Go
- Existing torterm.wasm (Snowflake + SSH)

## Size

- **arti_bridge.wasm**: ~1-2MB (uncompressed)
- **With gzip**: ~400-600KB
- **Total (Go + Rust)**: ~27MB uncompressed, ~7-8MB compressed

## Troubleshooting

### Build Fails

```bash
# Update Rust
rustup update

# Clean and rebuild
cargo clean
./build.sh
```

### WASM Won't Load

- Check browser console for errors
- Verify MIME types (must serve over HTTP/HTTPS)
- Check network tab for 404s

### Connection Fails

- Verify Go Snowflake connection works
- Check browser console for Arti errors
- Verify onion address format

## Future Work

1. **Full Arti Integration**
   - Currently skeleton, needs real Tor implementation
   - Bootstrap consensus
   - Build circuits
   - Route streams

2. **Performance**
   - Connection pooling
   - Circuit caching
   - Reduce WASM size

3. **Features**
   - Multiple simultaneous onion connections
   - Custom Tor exit selection
   - Hidden service creation

## References

- [Arti Documentation](https://docs.rs/arti-client/)
- [WASM Bindgen Guide](https://rustwasm.github.io/wasm-bindgen/)
- [Tor Specifications](https://spec.torproject.org/)

## License

Same as main torterm project.
