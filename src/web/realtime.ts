import WebSocket from "ws";
import { normalizeInstagramMessage, type InstagramDirect, type InstagramMessage } from "./dm.js";
import { INSTAGRAM_APP_ID } from "./session.js";

const GATEWAY_URL = "wss://gateway.instagram.com/ws/lightspeed";
const SYNC_DOC_ID = "28290309580642466";
const PING_INTERVAL_MS = 10_000;
const SILENCE_LIMIT_MS = 45_000;

const FRAME_PING = 0x09;
const FRAME_PONG = 0x0a;
const FRAME_ACK = 0x0c;
const FRAME_DATA = 0x0d;
const FRAME_OPEN = 0x0f;

export function encodeGatewayFrame(type: number, payload: Uint8Array): Buffer {
  const header = Buffer.from([type, 0, 0, payload.length & 0xff, (payload.length >> 8) & 0xff, 0]);
  return Buffer.concat([header, payload]);
}

export function decodeGatewayFrames(buffer: Uint8Array): Array<{ type: number; payload: Buffer }> {
  const frames: Array<{ type: number; payload: Buffer }> = [];
  const bytes = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let offset = 0;
  while (offset < bytes.length) {
    const type = bytes[offset] as number;
    if ((type === FRAME_PING || type === FRAME_PONG) && bytes.length - offset < 6) {
      frames.push({ type, payload: Buffer.alloc(0) });
      offset += 1;
      continue;
    }
    const length = bytes.readUInt16LE(offset + 3);
    frames.push({ type, payload: bytes.subarray(offset + 6, offset + 6 + length) });
    offset += 6 + length;
  }
  return frames;
}

/** Walks protobuf wire data and returns every length-delimited field, nested ones included. */
export function protobufByteFields(bytes: Buffer, depth = 0, out: Buffer[] = []): Buffer[] {
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    let shift = 0;
    while (offset < bytes.length) {
      const byte = bytes[offset++] as number;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (byte < 0x80) {
        break;
      }
    }
    return value;
  };
  while (offset < bytes.length && depth < 6) {
    const wireType = varint() & 7;
    if (wireType === 0) {
      varint();
    } else if (wireType === 2) {
      const length = varint();
      const chunk = bytes.subarray(offset, offset + length);
      offset += length;
      out.push(chunk);
      protobufByteFields(chunk, depth + 1, out);
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return out;
}

function gatewayFields(dataPayload: Buffer): Buffer[] {
  const start = dataPayload.indexOf(0x7b);
  if (start < 0) {
    return [];
  }
  const envelope = JSON.parse(dataPayload.subarray(start).toString("utf8")) as { payload?: string };
  return protobufByteFields(Buffer.from(envelope.payload ?? "", "base64"));
}

/** Extracts the realtime deltas (new messages and other thread changes) carried by one gateway data frame. */
export function decodeGatewayDeltas(dataPayload: Buffer): Array<Record<string, unknown>> {
  const deltas: Array<Record<string, unknown>> = [];
  for (const field of gatewayFields(dataPayload)) {
    if (field[0] !== 0x5b && field[0] !== 0x7b) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(field.toString("utf8"));
    } catch {
      continue;
    }
    for (const response of Array.isArray(parsed) ? parsed : [parsed]) {
      const list = (response as { data?: { slide_delta_processor?: unknown } } | null)?.data?.slide_delta_processor;
      if (Array.isArray(list)) {
        deltas.push(...(list as Array<Record<string, unknown>>));
      }
    }
  }
  return deltas;
}

function gatewayErrorName(dataPayload: Buffer): string | undefined {
  for (const field of gatewayFields(dataPayload)) {
    const text = field.toString("latin1");
    if (text.endsWith("Exception") && /^[\x20-\x7e]+$/.test(text)) {
      return text;
    }
  }
  return undefined;
}

export type InstagramRealtimeHandlers = {
  onOpen?: () => void;
  onMessage: (message: InstagramMessage) => Promise<void> | void;
};

/**
 * Holds one connection to Instagram's realtime gateway until it closes or the signal aborts.
 * Resolves on a clean stop and rejects when the connection is lost, so the caller decides when to reconnect.
 */
export async function runInstagramRealtime(
  direct: InstagramDirect,
  handlers: InstagramRealtimeHandlers,
  signal: AbortSignal,
): Promise<void> {
  const session = direct.session;
  await session.bootstrap();
  const { sequenceId } = await direct.inbox();
  const query = new URLSearchParams({
    "x-dgw-appid": INSTAGRAM_APP_ID,
    "x-dgw-appversion": "0",
    "x-dgw-authtype": "6:0",
    "x-dgw-version": "5",
    "x-dgw-uuid": session.actorId,
    "x-dgw-tier": "prod",
    "x-dgw-deviceid": session.deviceId,
  });
  const socket = new WebSocket(`${GATEWAY_URL}?${query.toString().replaceAll("%3A", ":")}`, {
    headers: { Cookie: session.cookieHeader(), Origin: "https://www.instagram.com", "User-Agent": session.userAgent },
    handshakeTimeout: 20_000,
  });
  const subscribe = (): Buffer => {
    const payload = {
      database: 223,
      epoch_id: 0,
      failure_count: 0,
      last_applied_cursor: JSON.stringify({ seq_id: sequenceId }),
      sync_params: JSON.stringify({ user_agent: "WMI Web", snapshot_at_ms: Date.now(), prevalidated_graphql_doc_id: SYNC_DOC_ID }),
      version: -3,
    };
    const body = { app_id: INSTAGRAM_APP_ID, device_id: session.deviceId, payload: JSON.stringify(payload), request_id: 4, type: 2 };
    return Buffer.concat([
      encodeGatewayFrame(FRAME_OPEN, Buffer.from("{}")),
      encodeGatewayFrame(FRAME_DATA, Buffer.concat([Buffer.from([0x00, 0x80]), Buffer.from(JSON.stringify(body))])),
    ]);
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let lastFrameAt = Date.now();
    let work: Promise<void> = Promise.resolve();
    const finish = (error?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearInterval(timer);
      signal.removeEventListener("abort", onAbort);
      socket.terminate();
      void work.finally(() => (error === undefined ? resolve() : reject(error)));
    };
    const onAbort = () => finish();
    const timer = setInterval(() => {
      if (Date.now() - lastFrameAt > SILENCE_LIMIT_MS) {
        finish(new Error("Instagram realtime gateway went silent."));
      } else if (socket.readyState === WebSocket.OPEN) {
        socket.send(Buffer.from([FRAME_PING]));
      }
    }, PING_INTERVAL_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    socket.on("open", () => {
      socket.send(subscribe());
      handlers.onOpen?.();
    });
    socket.on("message", (data: WebSocket.RawData) => {
      lastFrameAt = Date.now();
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      for (const frame of decodeGatewayFrames(bytes)) {
        if (frame.type === FRAME_OPEN && frame.payload.includes('"code"') && !frame.payload.includes("200")) {
          finish(new Error(`Instagram realtime gateway refused the subscription: ${frame.payload.toString("utf8").slice(0, 120)}`));
          return;
        }
        if (frame.type !== FRAME_DATA || frame.payload.length === 0) {
          continue;
        }
        socket.send(encodeGatewayFrame(FRAME_ACK, Buffer.from([frame.payload[0] as number, 0])));
        if (frame.payload.subarray(0, 400).includes("Exception")) {
          const name = gatewayErrorName(frame.payload);
          if (name) {
            finish(new Error(`Instagram realtime gateway error: ${name}`));
            return;
          }
        }
        for (const delta of decodeGatewayDeltas(frame.payload)) {
          if (delta.__typename !== "SlideUQPPNewMessage") {
            continue;
          }
          const node = (delta.message ?? delta.slide_message ?? delta) as Record<string, unknown>;
          const threadId = typeof delta.thread_fbid === "string" ? delta.thread_fbid : undefined;
          const message = normalizeInstagramMessage(node, session.viewerFbid, threadId);
          work = work.then(() => handlers.onMessage(message)).catch(() => undefined);
        }
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", (code) => finish(new Error(`Instagram realtime gateway closed the connection (${code}).`)));
  });
}
