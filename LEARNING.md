# QuantStream Gateway — Learning Notes

## Checkpoint 1: WebSocket Frames

### 1. What was built
We added `frames.js` to decode and encode raw RFC 6455 WebSocket frames using only Node built-ins (`Buffer`).
In `server.js`, each upgraded TCP socket now keeps a per-socket `frameBuffer` so split or joined TCP chunks decode into complete frames.
The server echoes text frames (`0x1`), answers ping (`0x9`) with pong (`0xA`), replies close (`0x8`) and ends the socket, and rejects unmasked client frames with close code `1002`.
The existing HTTP/1.1 handshake in `server.js` was kept intact, and `GATEWAY_PORT` now defaults to `8080`.
Unit tests in `test/frames.test.js` verify the accept key, masked decoding, 126+ byte payloads, and chunked/joined frames.

### 2. Byte-by-byte walkthrough: masked `"Hello"` frame (RFC 6455 §5.7)
Raw bytes on the wire (11 bytes total):

```text
81 85 37 fa 21 3d 7f 9f 4d 51 58
```

- **Byte 0 (`0x81` = `1000 0001`)**:
  - Top bit (`0x80` mask): `1` → `FIN = true` (complete message, not fragmented).
  - Bottom 4 bits (`0x0f` mask): `0x1` → text frame opcode.
- **Byte 1 (`0x85` = `1000 0101`)**:
  - Top bit (`0x80` mask): `1` → `MASK = true` (client frame is masked).
  - Bottom 7 bits (`0x7f` mask): `5` → payload length is 5 bytes (fits directly in 7 bits because `5 < 126`).
- **Bytes 2–5 (`37 fa 21 3d`)**: the 4-byte masking key.
- **Bytes 6–10 (`7f 9f 4d 51 58`)**: the masked payload. Unmask each byte with `payload[i] ^ maskKey[i % 4]`:
  - `i = 0`: `0x7f ^ 0x37 = 0x48` (`'H'`)
  - `i = 1`: `0x9f ^ 0xfa = 0x65` (`'e'`)
  - `i = 2`: `0x4d ^ 0x21 = 0x6c` (`'l'`)
  - `i = 3`: `0x51 ^ 0x3d = 0x6c` (`'l'`)
  - `i = 4`: `0x58 ^ 0x37 = 0x6f` (`'o'`) — key wraps back to index `0` because `4 % 4 === 0`.
- **Result**: `{ fin: true, opcode: 1, masked: true, payload: <Buffer "Hello">, bytesConsumed: 11 }`.

### 3. What breaks if I remove or change X?
1. **What if I skip `frameBuffer` and decode each `'data'` chunk directly?**
   TCP is a byte stream, not a message protocol. A single WebSocket frame can arrive split across two `'data'` events, or two frames can arrive stuck together in one chunk. Without buffering and slicing off `bytesConsumed`, split frames throw or return garbage, and trailing frames get dropped.
2. **What if I remove the `if (!frame.masked)` check?**
   RFC 6455 §5.1 requires clients to mask every frame to prevent cache-poisoning attacks on broken HTTP proxies. Accepting unmasked client frames violates the spec and lets non-compliant clients speak on the socket.
3. **What if I XOR the incoming buffer in place instead of copying?**
   Mutating the caller's buffer corrupts it if anything else holds a slice/reference to the same slab (or if a frame were ever re-read). Copying into a fresh `Buffer.allocUnsafe(payloadLength)` keeps `decodeFrame` pure and safe.

### 4. Interview questions & model answers
1. **Why isn't WebSocket framing just "split on `\n`"?**
   WebSocket carries arbitrary binary and UTF-8 payloads that may contain newlines. Length-prefixed binary headers (7-bit / 16-bit / 64-bit) tell the receiver the exact byte count without escaping payload bytes, and carry flags (`FIN`, `opcode`, `MASK`) in just 2–14 bytes of overhead.
2. **Why do WebSocket clients mask frames, while servers do not?**
   RFC 6455 requires client-to-server masking with a fresh 4-byte random key so a malicious script inside a browser cannot craft predictable raw HTTP-looking bytes on the wire that poison intermediate proxies. Servers are trusted not to be controlled that way, so server frames keep `MASK = 0` to save CPU and bandwidth.

### 5. Known limitations & production next steps
- **Known limitations**: Fragmented frames (`FIN = 0` and continuation opcode `0x0`), WebSocket extensions (`RSV1–RSV3`, e.g. `permessage-deflate`), binary frames (`0x2`), and maximum payload size enforcement are ignored/not implemented.
- **In production**: Enforce a max frame/message size to prevent memory exhaustion DoS, validate UTF-8 strictly on text frames, implement heartbeat timeouts (ping/pong) to reap half-open connections, validate `Upgrade` / `Connection` header tokens properly (comma-separated lists), and handle fragmentation and backpressure (`socket.write` return value + `'drain'`).
