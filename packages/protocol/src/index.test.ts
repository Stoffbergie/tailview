import { describe, expect, it } from "vitest";
import {
	ControlMessageSchema,
	createClientId,
	InputEventSchema,
} from "./index";

describe("protocol", () => {
	it("validates normalized pointer input", () => {
		const event = InputEventSchema.parse({
			type: "pointer",
			action: "move",
			x: 0.4,
			y: 0.2,
		});

		expect(event.button).toBe("left");
		expect(event.deltaY).toBe(0);
	});

	it("validates text input", () => {
		const event = InputEventSchema.parse({
			type: "text",
			text: "hello",
		});

		expect(event.text).toBe("hello");
	});

	it("rejects malformed control messages", () => {
		expect(() =>
			ControlMessageSchema.parse({ type: "frame-ack", frameId: "x" }),
		).toThrow();
	});

	it("creates stable-enough client ids", () => {
		expect(createClientId("web")).toMatch(/^web-/);
	});
});
