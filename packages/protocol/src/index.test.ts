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

	it("validates keyboard focus messages", () => {
		const message = ControlMessageSchema.parse({
			type: "keyboard-focus",
			clientId: "web-test",
			focused: true,
			role: "AXTextField",
		});

		expect(message.type).toBe("keyboard-focus");
	});

	it("rejects malformed control messages", () => {
		expect(() =>
			ControlMessageSchema.parse({ type: "input", clientId: "x" }),
		).toThrow();
	});

	it("creates stable-enough client ids", () => {
		expect(createClientId("web")).toMatch(/^web-/);
	});
});
