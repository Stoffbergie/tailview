import { type FrameHeader, FrameHeaderSchema } from "@tailview/protocol";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type BinaryFrame = {
	header: FrameHeader;
	payload: Uint8Array;
};

export function encodeBinaryFrame(
	header: FrameHeader,
	payload: ArrayBuffer | Uint8Array,
): Uint8Array {
	const parsed = FrameHeaderSchema.parse(header);
	const body =
		payload instanceof Uint8Array ? payload : new Uint8Array(payload);
	const headerBytes = textEncoder.encode(JSON.stringify(parsed));
	const out = new Uint8Array(4 + headerBytes.byteLength + body.byteLength);
	new DataView(out.buffer).setUint32(0, headerBytes.byteLength, false);
	out.set(headerBytes, 4);
	out.set(body, 4 + headerBytes.byteLength);
	return out;
}

export function decodeBinaryFrame(
	packet: ArrayBuffer | Uint8Array,
): BinaryFrame {
	const bytes = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
	if (bytes.byteLength < 5) throw new Error("Frame packet is too small");
	const headerLength = new DataView(
		bytes.buffer,
		bytes.byteOffset,
		bytes.byteLength,
	).getUint32(0, false);
	const bodyOffset = 4 + headerLength;
	if (headerLength < 2 || bodyOffset > bytes.byteLength)
		throw new Error("Frame packet header is invalid");
	const header = FrameHeaderSchema.parse(
		JSON.parse(textDecoder.decode(bytes.slice(4, bodyOffset))),
	);
	return {
		header,
		payload: bytes.slice(bodyOffset),
	};
}
