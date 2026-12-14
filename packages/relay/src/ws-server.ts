import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface WsConnection {
  send(text: string): void;
  close(): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: () => void): void;
}

/**
 * Minimal RFC 6455 server-side WebSocket upgrade handler (zero external deps).
 * Supports text frames (short, 16-bit, and 64-bit length), ping/pong, and close.
 */
export function upgradeWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): WsConnection | null {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key) {
    socket.destroy();
    return null;
  }

  const accept = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );

  const msgListeners: Array<(t: string) => void> = [];
  const closeListeners: Array<() => void> = [];
  let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;

  const writeFrame = (opcode: number, payload: Buffer): void => {
    if (closed || socket.destroyed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };

  const pump = (): void => {
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        offset += 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = buf[offset + i]! ^ mask[i & 3]!;
        }
      } else {
        buf.copy(payload, 0, offset, offset + payloadLen);
      }
      buf = buf.subarray(offset + payloadLen);

      if (opcode === 0x08) {
        // Close
        writeFrame(0x08, Buffer.alloc(0));
        socket.end();
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        writeFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x01) {
        const text = payload.toString("utf8");
        for (const cb of msgListeners) cb(text);
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });

  const handleClose = (): void => {
    if (closed) return;
    closed = true;
    for (const cb of closeListeners) cb();
  };
  socket.on("close", handleClose);
  socket.on("error", handleClose);

  if (buf.length > 0) pump();

  return {
    send(text: string): void {
      writeFrame(0x01, Buffer.from(text, "utf8"));
    },
    close(): void {
      if (!closed) {
        writeFrame(0x08, Buffer.alloc(0));
        socket.end();
      }
    },
    onMessage(cb: (text: string) => void): void {
      msgListeners.push(cb);
    },
    onClose(cb: () => void): void {
      closeListeners.push(cb);
    },
  };
}
