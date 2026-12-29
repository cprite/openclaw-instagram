import { describe, expect, it } from "vitest";
import { decodeGatewayDeltas, decodeGatewayFrames, encodeGatewayFrame, protobufByteFields } from "./realtime.js";

function lengthDelimited(field: number, payload: Buffer): Buffer {
  const length: number[] = [];
  let rest = payload.length;
  do {
    length.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest >>= 7;
  } while (rest > 0);
  return Buffer.concat([Buffer.from([(field << 3) | 2, ...length]), payload]);
}

describe("instagram realtime gateway framing", () => {
  it("round-trips data frames and reads single-byte pings", () => {
    const frame = encodeGatewayFrame(0x0d, Buffer.from("hello"));
    expect([...frame.subarray(0, 6)]).toEqual([0x0d, 0, 0, 5, 0, 0]);
    const decoded = decodeGatewayFrames(Buffer.concat([frame, encodeGatewayFrame(0x0f, Buffer.from("{}")), Buffer.from([0x0a])]));
    expect(decoded.map((entry) => [entry.type, entry.payload.toString()])).toEqual([
      [0x0d, "hello"],
      [0x0f, "{}"],
      [0x0a, ""],
    ]);
  });

  it("finds nested length-delimited protobuf fields and skips other wire types", () => {
    const inner = lengthDelimited(2, Buffer.from("inner"));
    const outer = Buffer.concat([Buffer.from([0x08, 0x96, 0x01]), lengthDelimited(1, inner)]);
    expect(protobufByteFields(outer).map((field) => field.toString())).toContain("inner");
  });

  it("extracts new-message deltas from a data frame", () => {
    const response = JSON.stringify([
      { data: { slide_delta_processor: [{ __typename: "SlideUQPPNewMessage", message: { message_id: "mid.1" } }] } },
    ]);
    const padded = Buffer.from(response.padEnd(200, " "));
    const protobuf = lengthDelimited(1, lengthDelimited(3, padded));
    const envelope = JSON.stringify({ request_id: 4, payload: protobuf.toString("base64") });
    const payload = Buffer.concat([Buffer.from([0x05, 0x80]), Buffer.from(envelope)]);
    expect(decodeGatewayDeltas(payload)).toEqual([
      { __typename: "SlideUQPPNewMessage", message: { message_id: "mid.1" } },
    ]);
  });
});
