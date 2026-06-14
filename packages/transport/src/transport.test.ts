import { describe, expect, it } from "vitest";
import { AdaptiveFrameScheduler } from "./adaptive";
import { decodeBinaryFrame, encodeBinaryFrame } from "./binary-frame";

describe("binary frame codec", () => {
	it("round trips headers and payloads", () => {
		const packet = encodeBinaryFrame(
			{
				type: "frame",
				frameId: 7,
				transport: "ws-binary",
				mime: "image/webp",
				width: 1280,
				height: 720,
				capturedAt: Date.now(),
				encodedAt: Date.now(),
				quality: 0.8,
				scale: 1,
				motionScore: 0.3,
			},
			new Uint8Array([1, 2, 3, 4]),
		);
		const decoded = decodeBinaryFrame(packet);

		expect(decoded.header.frameId).toBe(7);
		expect([...decoded.payload]).toEqual([1, 2, 3, 4]);
	});
});

describe("AdaptiveFrameScheduler", () => {
	it("backs off under slow acknowledgements", () => {
		const scheduler = new AdaptiveFrameScheduler({ startFps: 60 });

		for (let i = 0; i < 10; i += 1)
			scheduler.recordAck({ rttMs: 120, droppedFrames: 2 });

		expect(scheduler.snapshot().targetFps).toBeLessThan(60);
		expect(scheduler.snapshot().quality).toBeLessThan(0.88);
	});

	it("slows down idle screens", () => {
		const scheduler = new AdaptiveFrameScheduler({ startFps: 30 });

		for (let i = 0; i < 12; i += 1) {
			scheduler.recordFrame({ encodeMs: 2, bytes: 1000, motionScore: 0.01 });
			scheduler.recordAck({ rttMs: 18, droppedFrames: 0 });
		}

		expect(scheduler.snapshot().targetFps).toBeLessThan(30);
	});
});
