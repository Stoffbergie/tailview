import { z } from "zod";

export const transportKinds = ["webrtc", "ws-binary", "ws-json"] as const;
export const captureModes = ["screen", "window", "synthetic"] as const;

export const TransportKindSchema = z.enum(transportKinds);
export const CaptureModeSchema = z.enum(captureModes);

export const ClientHelloSchema = z.object({
	type: z.literal("client-hello"),
	clientId: z.string().min(4).max(80),
	transport: TransportKindSchema,
	userAgent: z.string().max(320).optional(),
});

export const HostHelloSchema = z.object({
	type: z.literal("host-hello"),
	hostId: z.string().min(4).max(80),
	name: z.string().min(1).max(120),
	transports: z.array(TransportKindSchema).min(1),
	captureModes: z.array(CaptureModeSchema).min(1),
	controlEnabled: z.boolean(),
	metricsUrl: z.string().optional(),
});

export const ClientDisconnectedSchema = z.object({
	type: z.literal("client-disconnected"),
	clientId: z.string().min(4).max(80),
});

export const WebRtcSignalSchema = z.object({
	type: z.literal("webrtc-signal"),
	clientId: z.string().min(4).max(80),
	payload: z.object({
		kind: z.enum(["offer", "answer", "ice"]),
		data: z.unknown(),
	}),
});

export const PointerInputSchema = z.object({
	type: z.literal("pointer"),
	action: z.enum(["move", "down", "up", "scroll"]),
	x: z.number().min(0).max(1),
	y: z.number().min(0).max(1),
	button: z.enum(["left", "right", "middle"]).default("left"),
	deltaX: z.number().default(0),
	deltaY: z.number().default(0),
	modifiers: z
		.array(z.enum(["shift", "control", "option", "command"]))
		.default([]),
});

export const KeyInputSchema = z.object({
	type: z.literal("key"),
	action: z.enum(["down", "up", "press"]),
	key: z.string().min(1).max(80),
	code: z.string().min(1).max(80).optional(),
	modifiers: z
		.array(z.enum(["shift", "control", "option", "command"]))
		.default([]),
});

export const ClipboardInputSchema = z.object({
	type: z.literal("clipboard"),
	text: z.string().max(65_536),
});

export const InputEventSchema = z.discriminatedUnion("type", [
	PointerInputSchema,
	KeyInputSchema,
	ClipboardInputSchema,
]);

export const InputMessageSchema = z.object({
	type: z.literal("input"),
	clientId: z.string().min(4).max(80),
	event: InputEventSchema,
	sentAt: z.number().int().positive(),
});

export const FrameHeaderSchema = z.object({
	type: z.literal("frame"),
	frameId: z.number().int().nonnegative(),
	transport: TransportKindSchema,
	mime: z.enum(["image/webp", "image/jpeg", "image/png"]),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	capturedAt: z.number().int().positive(),
	encodedAt: z.number().int().positive(),
	quality: z.number().min(0).max(1),
	scale: z.number().min(0.1).max(1),
	motionScore: z.number().min(0).max(1),
});

export const JsonFrameSchema = FrameHeaderSchema.extend({
	data: z.string().min(1),
});

export const FrameAckSchema = z.object({
	type: z.literal("frame-ack"),
	clientId: z.string().min(4).max(80),
	frameId: z.number().int().nonnegative(),
	decodedAt: z.number().int().positive(),
	renderedAt: z.number().int().positive(),
});

export const PatchRectSchema = z.object({
	x: z.number().int().nonnegative(),
	y: z.number().int().nonnegative(),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	mime: z.enum(["image/webp", "image/jpeg", "image/png"]),
	data: z.string().min(1),
});

export const CursorStateSchema = z.object({
	x: z.number().min(0).max(1),
	y: z.number().min(0).max(1),
	visible: z.boolean().default(true),
});

export const PatchFrameSchema = z.object({
	type: z.literal("patch-frame"),
	frameId: z.number().int().nonnegative(),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	capturedAt: z.number().int().positive(),
	keyframe: z.boolean(),
	rects: z.array(PatchRectSchema).min(1),
	cursor: CursorStateSchema.optional(),
});

export const PatchAckSchema = z.object({
	type: z.literal("patch-ack"),
	clientId: z.string().min(4).max(80),
	frameId: z.number().int().nonnegative(),
	renderedAt: z.number().int().positive(),
});

export const TelemetrySampleSchema = z.object({
	type: z.literal("telemetry"),
	scope: z.enum(["host", "viewer", "transport", "capture", "input"]),
	name: z.string().min(1).max(120),
	value: z.number(),
	unit: z.string().min(1).max(24),
	at: z.number().int().positive(),
	tags: z.record(z.string(), z.string()).default({}),
});

export const ControlMessageSchema = z.discriminatedUnion("type", [
	ClientHelloSchema,
	ClientDisconnectedSchema,
	HostHelloSchema,
	WebRtcSignalSchema,
	InputMessageSchema,
	FrameAckSchema,
	TelemetrySampleSchema,
]);

export type TransportKind = z.infer<typeof TransportKindSchema>;
export type CaptureMode = z.infer<typeof CaptureModeSchema>;
export type ClientHello = z.infer<typeof ClientHelloSchema>;
export type ClientDisconnected = z.infer<typeof ClientDisconnectedSchema>;
export type HostHello = z.infer<typeof HostHelloSchema>;
export type WebRtcSignal = z.infer<typeof WebRtcSignalSchema>;
export type InputEvent = z.infer<typeof InputEventSchema>;
export type InputMessage = z.infer<typeof InputMessageSchema>;
export type FrameHeader = z.infer<typeof FrameHeaderSchema>;
export type JsonFrame = z.infer<typeof JsonFrameSchema>;
export type FrameAck = z.infer<typeof FrameAckSchema>;
export type PatchRect = z.infer<typeof PatchRectSchema>;
export type CursorState = z.infer<typeof CursorStateSchema>;
export type PatchFrame = z.infer<typeof PatchFrameSchema>;
export type PatchAck = z.infer<typeof PatchAckSchema>;
export type TelemetrySample = z.infer<typeof TelemetrySampleSchema>;
export type ControlMessage = z.infer<typeof ControlMessageSchema>;

export function parseControlMessage(value: unknown): ControlMessage {
	return ControlMessageSchema.parse(value);
}

export function createClientId(prefix = "client"): string {
	const random = Math.random().toString(36).slice(2, 10);
	return `${prefix}-${Date.now().toString(36)}-${random}`;
}
