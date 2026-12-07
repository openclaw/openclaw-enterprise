import { randomUUID } from "node:crypto";

// Bound both the framing allocation and buffered writes; a slow peer closes its
// channel instead of growing the revision's memory without limit.
export const MAX_FRAME = 96 * 1024;
export const MAX_BUFFER = 1024 * 1024;
export const MAX_CHANNELS = 16;
export const PROBE_CHANNELS = 2;
export const CHUNK = 32 * 1024;
const CHANNEL_ID = /^[a-f0-9-]{36}$/u;

export function channelId() {
  return randomUUID();
}

export function write(stream, data) {
  if (stream.destroyed || stream.writableLength + data.length > MAX_BUFFER) {
    throw new Error("Transport unavailable or congested");
  }
  return stream.write(data);
}

export function framed(reader, writer, receive, failed, preamble = undefined) {
  let pending = Buffer.alloc(0);
  let stopped = false;
  const drainWaiters = new Set();
  const terminals = new Map();
  const fail = () => {
    if (!stopped) {
      stopped = true;
      pending = Buffer.alloc(0);
      drainWaiters.clear();
      for (const deadline of terminals.values()) clearTimeout(deadline);
      terminals.clear();
      failed();
    }
  };
  const send = (message) => {
    if (stopped) throw new Error("Transport stopped");
    const { id, type } = message;
    if (type === "close" || type === "abort") {
      // A full data queue still needs one terminal per live channel. Admit
      // only these fixed-size frames beyond MAX_BUFFER, in the same FIFO.
      if (
        !writer.writable ||
        typeof id !== "string" ||
        !CHANNEL_ID.test(id) ||
        terminals.has(id) ||
        terminals.size >= MAX_CHANNELS + PROBE_CHANNELS
      ) {
        fail();
        return false;
      }
      const deadline = setTimeout(fail, 30000);
      deadline.unref();
      terminals.set(id, deadline);
      const release = (error) => {
        if (terminals.get(id) === deadline) {
          clearTimeout(deadline);
          terminals.delete(id);
        }
        if (error) fail();
      };
      try {
        const ready = writer.write(Buffer.from(JSON.stringify({ id, type }) + "\n"), release);
        // Synchronous writes defer their callbacks to the next tick.
        if (!writer.writableLength) release();
        return ready;
      } catch {
        fail();
        return false;
      }
    }
    if (terminals.has(id)) {
      fail();
      throw new Error("Channel closing");
    }
    const frame = Buffer.from(JSON.stringify(message) + "\n");
    if (frame.length > MAX_FRAME) {
      throw new Error("Oversized transport frame");
    }
    return write(writer, frame);
  };
  send.onDrain = (resume) => {
    drainWaiters.add(resume);
    return () => drainWaiters.delete(resume);
  };
  writer.on("drain", () => {
    const ready = [...drainWaiters];
    drainWaiters.clear();
    for (const resume of ready) resume();
  });
  reader.on("data", (chunk) => {
    if (stopped) return;
    try {
      pending = Buffer.concat([pending, chunk]);
      let end;
      while ((end = pending.indexOf(10)) >= 0) {
        if (end + 1 > MAX_FRAME) {
          throw new Error("Oversized transport frame");
        }
        const message = JSON.parse(pending.subarray(0, end).toString());
        pending = pending.subarray(end + 1);
        if (preamble?.(message)) continue;
        if (
          !message ||
          typeof message !== "object" ||
          typeof message.id !== "string" ||
          !CHANNEL_ID.test(message.id) ||
          (terminals.has(message.id) && (message.type === "open" || message.type === "probe")) ||
          !["open", "opened", "probe", "data", "close", "abort"].includes(message.type)
        ) {
          throw new Error("Invalid transport frame");
        }
        receive(message);
      }
      if (pending.length > MAX_FRAME) {
        throw new Error("Oversized transport frame");
      }
    } catch {
      fail();
    }
  });
  reader.on("end", fail);
  reader.on("close", fail);
  reader.on("error", fail);
  writer.on("close", fail);
  writer.on("error", fail);
  writer.on("finish", fail);
  return send;
}

export function relay(socket, id, send, closed) {
  let cancelDrain;
  socket.on("data", (data) => {
    let offset = 0;
    const pump = () => {
      cancelDrain = undefined;
      if (socket.destroyed) return;
      try {
        while (offset < data.length) {
          const chunk = data.subarray(offset, offset + CHUNK);
          offset += chunk.length;
          if (!send({ id, type: "data", data: chunk.toString("base64") })) {
            // The frame was accepted. Keep only the remainder of this one
            // read and let TCP backpressure bound the upstream producer.
            socket.pause();
            cancelDrain = send.onDrain(pump);
            return;
          }
        }
        socket.resume();
      } catch {
        socket.destroy();
      }
    };
    pump();
  });
  socket.on("error", () => socket.destroy());
  socket.once("close", (hadError) => {
    cancelDrain?.();
    closed();
    try {
      send({ id, type: hadError || !socket.readableEnded ? "abort" : "close" });
    } catch {
      /* The whole Box may already be stopping. */
    }
  });
}

export function deliver(message, socket) {
  if (message.type === "close") {
    // Flush bytes already queued for this peer before releasing the channel.
    socket.setTimeout(30000, () => socket.destroy());
    socket.end(() => socket.destroy());
    return;
  }
  if (message.type === "abort") {
    socket.destroy();
    return;
  }
  if (message.type !== "data" || typeof message.data !== "string") {
    throw new Error("Unexpected channel message");
  }
  const data = Buffer.from(message.data, "base64");
  if (data.length > CHUNK || data.toString("base64") !== message.data) {
    throw new Error("Invalid channel data");
  }
  try {
    write(socket, data);
  } catch {
    // Valid data for a stalled or disconnected client is a channel failure,
    // not malformed shared framing. Other channels must remain available.
    socket.destroy();
  }
}

// The peer may acknowledge the open after the local client has gone away.
export function openGatewayChannel(socket, id, send, plainGateway, bytes) {
  if (socket.destroyed) {
    return;
  }
  try {
    if (!plainGateway) {
      write(socket, Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
    }
    const head = plainGateway ?? bytes.subarray(bytes.indexOf("\r\n\r\n") + 4);
    for (let offset = 0; offset < head.length; offset += CHUNK) {
      send({ id, type: "data", data: head.subarray(offset, offset + CHUNK).toString("base64") });
    }
    socket.resume();
  } catch {
    socket.destroy();
  }
}

export function pipePolicyChannel(socket, upstream, bytes) {
  if (socket.destroyed) {
    upstream.destroy();
    return;
  }
  try {
    write(upstream, bytes);
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.resume();
  } catch {
    upstream.destroy();
    socket.destroy();
  }
}

export function firstHeader(socket, accept) {
  let bytes = Buffer.alloc(0);
  const timer = setTimeout(() => socket.destroy(), 5000);
  const cleanup = () => clearTimeout(timer);
  socket.once("close", cleanup);
  socket.on("error", () => socket.destroy());
  const read = (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
    const end = bytes.indexOf("\r\n\r\n");
    if ((end < 0 && bytes.length > 16384) || end > 16384) {
      socket.destroy();
      return;
    }
    if (end < 0) {
      return;
    }
    socket.pause();
    socket.removeListener("data", read);
    cleanup();
    const lines = bytes.subarray(0, end).toString("latin1").split("\r\n");
    try {
      accept(lines, bytes);
    } catch {
      socket.destroy();
    }
  };
  socket.on("data", read);
}
