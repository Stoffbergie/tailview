import {
	createClientId,
	type KeyboardFocus,
	type InputEvent as RemoteInputEvent,
	type WebRtcSignal,
} from "@tailview/protocol";
import { clockMs, createMetric } from "@tailview/telemetry";
import "./styles/app.css";

type Status = "idle" | "connecting" | "connected" | "streaming" | "error";
type PointerInputEvent = Extract<RemoteInputEvent, { type: "pointer" }>;
type TouchMode = "none" | "pointer" | "gesture" | "scroll" | "zoom" | "pan";
type TouchPoint = {
	identifier: number;
	clientX: number;
	clientY: number;
};
type Rect = { left: number; top: number; width: number; height: number };
type GestureState = {
	ids: [number, number];
	startCenter: { clientX: number; clientY: number };
	lastCenter: { clientX: number; clientY: number };
	startDistance: number;
	lastDistance: number;
	startScale: number;
	startPanX: number;
	startPanY: number;
	focusX: number;
	focusY: number;
};

const localHosts = new Set(["localhost", "127.0.0.1"]);
const keyboardSeed = " ".repeat(96);
const keyboardLowWatermark = 48;
const keyboardHighWatermark = 192;
const maxTransientInputBuffer = 16_384;

function byId<T extends HTMLElement>(id: string): T {
	const node = document.getElementById(id);
	if (!node) throw new Error(`Missing #${id}`);
	return node as T;
}

function json(ws: WebSocket | null, value: unknown): void {
	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}

function isTransientInput(event: RemoteInputEvent): boolean {
	return (
		event.type === "pointer" &&
		(event.action === "move" || event.action === "scroll")
	);
}

function defaultHost(): string {
	const fromQuery = new URLSearchParams(location.search).get("host");
	if (fromQuery) return fromQuery;
	if (location.protocol === "https:") return `wss://${location.host}/session`;
	if (!localHosts.has(location.hostname)) {
		return `ws://${location.hostname}:4177/session`;
	}
	return "ws://127.0.0.1:4177/session";
}

function shouldAutoConnect(): boolean {
	return (
		new URLSearchParams(location.search).has("host") ||
		location.protocol === "https:" ||
		!localHosts.has(location.hostname)
	);
}

function shouldShowHostInput(): boolean {
	return (
		new URLSearchParams(location.search).has("host") ||
		localHosts.has(location.hostname)
	);
}

function containedVideoRect(bounds: DOMRect, video: HTMLVideoElement): Rect {
	if (video.videoWidth <= 0 || video.videoHeight <= 0) return bounds;
	const boundsRatio = bounds.width / bounds.height;
	const videoRatio = video.videoWidth / video.videoHeight;
	if (videoRatio > boundsRatio) {
		const height = bounds.width / videoRatio;
		return {
			left: bounds.left,
			top: bounds.top + (bounds.height - height) / 2,
			width: bounds.width,
			height,
		};
	}
	const width = bounds.height * videoRatio;
	return {
		left: bounds.left + (bounds.width - width) / 2,
		top: bounds.top,
		width,
		height: bounds.height,
	};
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function distance(
	first: { clientX: number; clientY: number },
	second: { clientX: number; clientY: number },
): number {
	return Math.hypot(
		first.clientX - second.clientX,
		first.clientY - second.clientY,
	);
}

function textChange(
	before: string,
	after: string,
): { inserted: string; removed: number } {
	let start = 0;
	while (
		start < before.length &&
		start < after.length &&
		before[start] === after[start]
	) {
		start += 1;
	}
	let beforeEnd = before.length;
	let afterEnd = after.length;
	while (
		beforeEnd > start &&
		afterEnd > start &&
		before[beforeEnd - 1] === after[afterEnd - 1]
	) {
		beforeEnd -= 1;
		afterEnd -= 1;
	}
	return {
		inserted: after.slice(start, afterEnd),
		removed: beforeEnd - start,
	};
}

class Viewer {
	readonly clientId = createClientId("web");
	readonly surface = byId<HTMLElement>("surface");
	readonly video = byId<HTMLVideoElement>("screen");
	readonly hitLayer = byId<HTMLDivElement>("hit-layer");
	readonly keyboard = byId<HTMLTextAreaElement>("keyboard");
	readonly keyboardToggle = byId<HTMLButtonElement>("keyboard-toggle");
	readonly cursor = byId<HTMLDivElement>("cursor");
	readonly topControls = byId<HTMLElement>("top-controls");
	readonly panel = byId<HTMLElement>("connect-panel");
	readonly title = byId<HTMLElement>("status-title");
	readonly detail = byId<HTMLElement>("status-detail");
	readonly hostRow = byId<HTMLElement>("host-row");
	readonly hostInput = byId<HTMLInputElement>("host-url");
	readonly connectButton = byId<HTMLButtonElement>("connect");
	hostUrl = defaultHost();
	status: Status = "idle";
	ws: WebSocket | null = null;
	pc: RTCPeerConnection | null = null;
	controlChannel: RTCDataChannel | null = null;
	activeTouchId: number | null = null;
	pendingTouch: TouchPoint | null = null;
	touchMode: TouchMode = "none";
	scrollTouchIds: [number, number] | null = null;
	gesture: GestureState | null = null;
	lastScrollPoint: { clientX: number; clientY: number } | null = null;
	touchStartTimer = 0;
	zoom = 1;
	panX = 0;
	panY = 0;
	lastTouchAt = 0;
	cursorTimer = 0;
	inputFrame = 0;
	pendingTransientInput: RemoteInputEvent | null = null;
	autoConnected = false;
	keyboardBuffer = keyboardSeed;

	constructor() {
		this.hostInput.value = this.hostUrl;
		this.resetKeyboardBuffer();
		this.connectButton.addEventListener("click", () => this.connect());
		this.hostInput.addEventListener("change", () => {
			this.hostUrl = this.hostInput.value;
		});
		this.keyboardToggle.addEventListener("click", () => this.toggleKeyboard());
		this.keyboard.addEventListener("input", (event) =>
			this.handleKeyboardInput(event),
		);
		this.keyboard.addEventListener("focus", () => {
			this.resetKeyboardBuffer();
			this.renderKeyboard();
		});
		this.keyboard.addEventListener("blur", () => this.renderKeyboard());
		this.keyboard.addEventListener("keydown", (event) =>
			this.handleKeyDown(event),
		);
		this.keyboard.addEventListener("paste", (event) => {
			this.sendText(event.clipboardData?.getData("text") ?? "");
			this.resetKeyboardBuffer();
			event.preventDefault();
		});
		this.video.addEventListener("loadedmetadata", () => this.applyViewport());
		this.video.addEventListener("resize", () => this.applyViewport());
		window.addEventListener("resize", () => this.applyViewport());
		window.visualViewport?.addEventListener("resize", () =>
			this.applyViewport(),
		);
		this.hitLayer.addEventListener("pointerdown", (event) =>
			this.handlePointer("down", event),
		);
		this.hitLayer.addEventListener("pointermove", (event) =>
			this.handlePointer("move", event),
		);
		this.hitLayer.addEventListener("pointerup", (event) =>
			this.handlePointer("up", event),
		);
		this.hitLayer.addEventListener("touchstart", this.handleTouchStart, {
			passive: false,
		});
		this.hitLayer.addEventListener("touchmove", this.handleTouchMove, {
			passive: false,
		});
		this.hitLayer.addEventListener("touchend", this.handleTouchEnd, {
			passive: false,
		});
		this.hitLayer.addEventListener("touchcancel", () => {
			this.lastTouchAt = performance.now();
			this.cancelPendingTouch();
			this.activeTouchId = null;
			this.touchMode = "none";
			this.scrollTouchIds = null;
			this.lastScrollPoint = null;
			this.metric("touch_cancel");
		});
		this.hitLayer.addEventListener("wheel", (event) => this.handleWheel(event));
		this.hitLayer.addEventListener("contextmenu", (event) =>
			event.preventDefault(),
		);
		this.render();
		if (shouldAutoConnect()) this.connect();
	}

	disconnect(): void {
		this.ws?.close();
		this.pc?.close();
		this.ws = null;
		this.pc = null;
		this.controlChannel = null;
	}

	connect(): void {
		this.disconnect();
		this.hostUrl = this.hostInput.value || defaultHost();
		this.setStatus("connecting");
		let ws: WebSocket;
		try {
			ws = new WebSocket(this.hostUrl);
		} catch {
			this.setStatus("error");
			return;
		}
		this.ws = ws;
		ws.addEventListener("open", () => {
			this.setStatus("connected");
			this.metric("ws_open");
			json(ws, {
				type: "client-hello",
				clientId: this.clientId,
				transport: "webrtc",
				userAgent: navigator.userAgent,
			});
		});
		ws.addEventListener("message", (event) => {
			void this.handleMessage(event.data).catch((error: unknown) => {
				console.error(error);
				this.metric("message_error");
				this.setStatus("error");
			});
		});
		ws.addEventListener("error", () => {
			this.metric("ws_error");
			this.setStatus("error");
		});
		ws.addEventListener("close", () => {
			this.metric("ws_close");
			this.setStatus(this.status === "error" ? "error" : "idle");
		});
	}

	async handleMessage(data: unknown): Promise<void> {
		if (typeof data !== "string") return;
		const raw = JSON.parse(data);
		if (raw.type === "keyboard-focus") {
			this.handleKeyboardFocus(raw as KeyboardFocus);
			return;
		}
		if (raw.type === "webrtc-signal")
			await this.handleSignal(raw as WebRtcSignal);
	}

	handleKeyboardFocus(message: KeyboardFocus): void {
		if (message.clientId !== this.clientId || !message.focused) return;
		this.focusKeyboard();
		this.metric("keyboard_auto_open", { role: message.role ?? "" });
	}

	async handleSignal(signal: WebRtcSignal): Promise<void> {
		let pc = this.pc;
		if (!pc) {
			pc = new RTCPeerConnection({ iceServers: [] });
			this.pc = pc;
			pc.addEventListener("datachannel", (event) =>
				this.setupDataChannel(event.channel),
			);
			pc.addEventListener("track", (event) => {
				this.video.srcObject =
					event.streams[0] ?? new MediaStream([event.track]);
				void this.video.play().catch(() => undefined);
				this.zoom = 1;
				this.panX = 0;
				this.panY = 0;
				this.applyViewport();
				this.metric("track");
				this.setStatus("streaming");
			});
			const peer = pc;
			pc.addEventListener("connectionstatechange", () => {
				this.metric("pc_state", { state: peer.connectionState });
			});
			pc.addEventListener("icecandidate", (event) => {
				if (!event.candidate) return;
				json(this.ws, {
					type: "webrtc-signal",
					clientId: this.clientId,
					payload: { kind: "ice", data: event.candidate.toJSON() },
				});
			});
		}
		if (signal.payload.kind === "offer") {
			const answer = await pc
				.setRemoteDescription(signal.payload.data as RTCSessionDescriptionInit)
				.then(() => pc.createAnswer())
				.then(async (nextAnswer) => {
					await pc.setLocalDescription(nextAnswer);
					return nextAnswer;
				});
			json(this.ws, {
				type: "webrtc-signal",
				clientId: this.clientId,
				payload: { kind: "answer", data: answer },
			});
			return;
		}
		if (signal.payload.kind === "ice") {
			await pc.addIceCandidate(signal.payload.data as RTCIceCandidateInit);
		}
	}

	setupDataChannel(channel: RTCDataChannel): void {
		if (channel.label !== "tailview-control") return;
		this.controlChannel = channel;
		channel.addEventListener("open", () => {
			channel.bufferedAmountLowThreshold = maxTransientInputBuffer / 2;
			this.metric("datachannel_open");
		});
		channel.addEventListener("close", () => this.metric("datachannel_close"));
		channel.addEventListener("error", () => this.metric("datachannel_error"));
	}

	sendInput(event: RemoteInputEvent): void {
		if (isTransientInput(event)) {
			this.pendingTransientInput = event;
			if (!this.inputFrame) {
				this.inputFrame = window.setTimeout(() => {
					this.inputFrame = 0;
					const next = this.pendingTransientInput;
					this.pendingTransientInput = null;
					if (next) this.sendInputNow(next);
				}, 16);
			}
			return;
		}
		this.sendInputNow(event);
	}

	sendInputNow(event: RemoteInputEvent): void {
		this.metric("input_sent", {
			type: event.type,
			action: "action" in event ? event.action : "",
		});
		const message = {
			type: "input",
			clientId: this.clientId,
			event,
			sentAt: clockMs(),
		};
		if (this.controlChannel?.readyState === "open") {
			if (
				isTransientInput(event) &&
				this.controlChannel.bufferedAmount > maxTransientInputBuffer
			) {
				this.metric("input_drop", { reason: "buffer" });
				return;
			}
			this.controlChannel.send(JSON.stringify(message));
			return;
		}
		json(this.ws, message);
	}

	sendText(text: string): void {
		if (!text) return;
		this.sendInput({ type: "text", text });
	}

	sendKey(key: string, count = 1): void {
		for (let index = 0; index < count; index += 1) {
			this.sendInput({ type: "key", action: "press", key, modifiers: [] });
		}
	}

	baseVideoRect(): Rect {
		const bounds = this.hitLayer.getBoundingClientRect();
		return containedVideoRect(bounds, this.video);
	}

	displayVideoRect(): Rect {
		const base = this.baseVideoRect();
		return {
			left: base.left + this.panX,
			top: base.top + this.panY,
			width: base.width * this.zoom,
			height: base.height * this.zoom,
		};
	}

	clampViewport(): void {
		const bounds = this.hitLayer.getBoundingClientRect();
		const base = this.baseVideoRect();
		const width = base.width * this.zoom;
		const height = base.height * this.zoom;
		const minLeft =
			width > bounds.width
				? bounds.right - width
				: bounds.left + (bounds.width - width) / 2;
		const maxLeft = width > bounds.width ? bounds.left : minLeft;
		const minTop =
			height > bounds.height
				? bounds.bottom - height
				: bounds.top + (bounds.height - height) / 2;
		const maxTop = height > bounds.height ? bounds.top : minTop;
		this.panX = clamp(base.left + this.panX, minLeft, maxLeft) - base.left;
		this.panY = clamp(base.top + this.panY, minTop, maxTop) - base.top;
	}

	applyViewport(): void {
		this.clampViewport();
		const bounds = this.hitLayer.getBoundingClientRect();
		const rect = this.displayVideoRect();
		this.video.style.left = `${rect.left - bounds.left}px`;
		this.video.style.top = `${rect.top - bounds.top}px`;
		this.video.style.width = `${rect.width}px`;
		this.video.style.height = `${rect.height}px`;
	}

	zoomAt(clientX: number, clientY: number, nextZoom: number): void {
		const rect = this.displayVideoRect();
		const focusX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
		const focusY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
		const base = this.baseVideoRect();
		this.zoom = clamp(nextZoom, 1, 4);
		this.panX = clientX - base.left - focusX * base.width * this.zoom;
		this.panY = clientY - base.top - focusY * base.height * this.zoom;
		this.applyViewport();
	}

	pointEvent(
		clientX: number,
		clientY: number,
		button: number,
		action: "move" | "down" | "up" | "scroll",
	): PointerInputEvent {
		const rect = this.displayVideoRect();
		return {
			type: "pointer",
			action,
			x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
			y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
			button: button === 2 ? "right" : button === 1 ? "middle" : "left",
			deltaX: 0,
			deltaY: 0,
			modifiers: [],
		};
	}

	touchPoint(touch: Touch): TouchPoint {
		return {
			identifier: touch.identifier,
			clientX: touch.clientX,
			clientY: touch.clientY,
		};
	}

	touchCenter(touches: Touch[]): { clientX: number; clientY: number } {
		const [first, second] = touches;
		if (!first || !second) return { clientX: 0, clientY: 0 };
		return {
			clientX: (first.clientX + second.clientX) / 2,
			clientY: (first.clientY + second.clientY) / 2,
		};
	}

	flushPendingTouch(): void {
		if (!this.pendingTouch) return;
		window.clearTimeout(this.touchStartTimer);
		const touch = this.pendingTouch;
		this.pendingTouch = null;
		this.activeTouchId = touch.identifier;
		this.touchMode = "pointer";
		const input = this.pointEvent(touch.clientX, touch.clientY, 0, "down");
		this.showCursor(input);
		this.sendInput(input);
	}

	cancelPendingTouch(): void {
		window.clearTimeout(this.touchStartTimer);
		this.pendingTouch = null;
	}

	endPointerTouch(clientX: number, clientY: number): void {
		this.cancelPendingTouch();
		const input = this.pointEvent(clientX, clientY, 0, "up");
		this.showCursor(input);
		this.sendInput(input);
		this.activeTouchId = null;
		this.touchMode = "none";
	}

	startScrollTouch(event: TouchEvent): void {
		const touches = [...event.touches].slice(0, 2);
		if (touches.length < 2) return;
		if (this.touchMode === "pointer") {
			const active = [...event.touches].find(
				(touch) => touch.identifier === this.activeTouchId,
			);
			if (active) this.endPointerTouch(active.clientX, active.clientY);
		}
		this.cancelPendingTouch();
		this.touchMode = "gesture";
		this.activeTouchId = null;
		const [first, second] = touches;
		if (!first || !second) return;
		this.scrollTouchIds = [first.identifier, second.identifier];
		const center = this.touchCenter(touches);
		const rect = this.displayVideoRect();
		const focusX =
			rect.width > 0 ? (center.clientX - rect.left) / rect.width : 0.5;
		const focusY =
			rect.height > 0 ? (center.clientY - rect.top) / rect.height : 0.5;
		this.gesture = {
			ids: [first.identifier, second.identifier],
			startCenter: center,
			lastCenter: center,
			startDistance: distance(first, second),
			lastDistance: distance(first, second),
			startScale: this.zoom,
			startPanX: this.panX,
			startPanY: this.panY,
			focusX,
			focusY,
		};
		this.lastScrollPoint = center;
		this.metric("touch_gesture_start");
		event.preventDefault();
	}

	scrollTouches(event: TouchEvent): Touch[] {
		const ids = this.scrollTouchIds;
		if (!ids) return [...event.touches].slice(0, 2);
		return ids
			.map((id) => [...event.touches].find((touch) => touch.identifier === id))
			.filter((touch): touch is Touch => Boolean(touch));
	}

	updateZoomGesture(touches: Touch[]): void {
		const [first, second] = touches;
		const gesture = this.gesture;
		if (!first || !second || !gesture) return;
		const center = this.touchCenter(touches);
		const base = this.baseVideoRect();
		const nextDistance = distance(first, second);
		const nextZoom = clamp(
			gesture.startScale * (nextDistance / gesture.startDistance),
			1,
			4,
		);
		this.zoom = nextZoom;
		this.panX =
			center.clientX - base.left - gesture.focusX * base.width * this.zoom;
		this.panY =
			center.clientY - base.top - gesture.focusY * base.height * this.zoom;
		this.applyViewport();
		gesture.lastCenter = center;
		gesture.lastDistance = nextDistance;
		this.metric("touch_zoom");
	}

	handlePointer(action: "move" | "down" | "up", event: PointerEvent): void {
		if (event.pointerType === "touch") return;
		if (
			event.pointerType === "mouse" &&
			performance.now() - this.lastTouchAt < 700
		) {
			return;
		}
		if (action === "down") {
			this.hitLayer.setPointerCapture(event.pointerId);
		}
		const input = this.pointEvent(
			event.clientX,
			event.clientY,
			event.button,
			action,
		);
		this.showCursor(input);
		this.sendInput(input);
	}

	handleTouchStart = (event: TouchEvent): void => {
		if (event.touches.length >= 2) {
			this.startScrollTouch(event);
			return;
		}
		const touch = event.changedTouches[0];
		if (!touch) return;
		this.lastTouchAt = performance.now();
		this.pendingTouch = this.touchPoint(touch);
		this.activeTouchId = touch.identifier;
		this.touchMode = "none";
		window.clearTimeout(this.touchStartTimer);
		this.touchStartTimer = window.setTimeout(() => {
			this.flushPendingTouch();
		}, 70);
		this.metric("touch_start");
		event.preventDefault();
	};

	handleTouchMove = (event: TouchEvent): void => {
		this.lastTouchAt = performance.now();
		if (
			event.touches.length >= 2 ||
			this.touchMode === "gesture" ||
			this.touchMode === "scroll" ||
			this.touchMode === "zoom" ||
			this.touchMode === "pan"
		) {
			if (
				this.touchMode !== "gesture" &&
				this.touchMode !== "scroll" &&
				this.touchMode !== "zoom" &&
				this.touchMode !== "pan"
			) {
				this.startScrollTouch(event);
			}
			const touches = this.scrollTouches(event);
			if (touches.length < 2) return;
			const center = this.touchCenter(touches);
			const gesture = this.gesture;
			const [first, second] = touches;
			if (!first || !second || !gesture) return;
			const nextDistance = distance(first, second);
			const distanceDelta =
				Math.abs(nextDistance - gesture.startDistance) /
				Math.max(gesture.startDistance, 1);
			const centerDelta = distance(center, gesture.startCenter);
			if (this.touchMode === "gesture") {
				if (distanceDelta > 0.07) {
					this.touchMode = "zoom";
					this.metric("touch_zoom_start");
				} else if (centerDelta > 7) {
					if (this.zoom > 1.01) {
						this.touchMode = "pan";
						this.metric("touch_pan_start");
					} else {
						this.touchMode = "scroll";
						this.metric("touch_scroll_start");
					}
				}
			}
			if (this.touchMode === "zoom") {
				this.updateZoomGesture(touches);
			} else if (this.touchMode === "pan") {
				this.panX =
					gesture.startPanX + center.clientX - gesture.startCenter.clientX;
				this.panY =
					gesture.startPanY + center.clientY - gesture.startCenter.clientY;
				this.applyViewport();
				gesture.lastCenter = center;
				this.metric("touch_pan");
			} else if (this.touchMode === "scroll") {
				const last = this.lastScrollPoint ?? center;
				this.lastScrollPoint = center;
				const input = this.pointEvent(
					center.clientX,
					center.clientY,
					0,
					"scroll",
				);
				input.deltaX = last.clientX - center.clientX;
				input.deltaY = last.clientY - center.clientY;
				this.sendInput(input);
				this.metric("touch_scroll");
			}
			event.preventDefault();
			return;
		}
		const touch = [...event.changedTouches].find(
			(item) => item.identifier === this.activeTouchId,
		);
		if (!touch) return;
		this.flushPendingTouch();
		this.metric("touch_move");
		const input = this.pointEvent(touch.clientX, touch.clientY, 0, "move");
		this.showCursor(input);
		this.sendInput(input);
		event.preventDefault();
	};

	handleTouchEnd = (event: TouchEvent): void => {
		this.lastTouchAt = performance.now();
		if (
			this.touchMode === "gesture" ||
			this.touchMode === "scroll" ||
			this.touchMode === "zoom" ||
			this.touchMode === "pan"
		) {
			if (event.touches.length < 2) {
				const endedMode = this.touchMode;
				this.touchMode = "none";
				this.scrollTouchIds = null;
				this.lastScrollPoint = null;
				this.gesture = null;
				this.metric(
					endedMode === "zoom"
						? "touch_zoom_end"
						: endedMode === "pan"
							? "touch_pan_end"
							: "touch_scroll_end",
				);
			}
			event.preventDefault();
			return;
		}
		const touch = [...event.changedTouches].find(
			(item) => item.identifier === this.activeTouchId,
		);
		if (!touch) return;
		if (this.pendingTouch) this.flushPendingTouch();
		this.metric("touch_end");
		this.endPointerTouch(touch.clientX, touch.clientY);
		event.preventDefault();
	};

	handleWheel(event: WheelEvent): void {
		const input = this.pointEvent(event.clientX, event.clientY, 0, "scroll");
		input.deltaX = event.deltaX;
		input.deltaY = event.deltaY;
		this.sendInput(input);
		event.preventDefault();
	}

	resetKeyboardBuffer(): void {
		this.keyboard.value = keyboardSeed;
		this.keyboardBuffer = keyboardSeed;
		this.keyboard.setSelectionRange(keyboardSeed.length, keyboardSeed.length);
	}

	steadyKeyboardBuffer(): void {
		if (
			this.keyboard.value.length < keyboardLowWatermark ||
			this.keyboard.value.length > keyboardHighWatermark
		) {
			this.resetKeyboardBuffer();
			return;
		}
		this.keyboardBuffer = this.keyboard.value;
		this.keyboard.setSelectionRange(
			this.keyboard.value.length,
			this.keyboard.value.length,
		);
	}

	handleKeyboardInput(event: Event): void {
		const input = event as InputEvent;
		const inputType = input.inputType ?? "";
		const next = this.keyboard.value;
		const change = textChange(this.keyboardBuffer, next);
		if (inputType === "insertLineBreak") {
			this.sendKey("return");
			this.steadyKeyboardBuffer();
			return;
		}
		if (inputType.startsWith("delete")) {
			this.sendKey("delete", Math.max(1, change.removed));
			this.steadyKeyboardBuffer();
			return;
		}
		const inserted = input.data ?? change.inserted;
		if (inserted) this.sendText(inserted);
		this.steadyKeyboardBuffer();
	}

	handleKeyDown(event: KeyboardEvent): void {
		const key =
			event.key === "Enter" ? "return" : event.key === "Tab" ? "tab" : "";
		if (!key) return;
		this.sendKey(key);
		event.preventDefault();
	}

	focusKeyboard(): void {
		try {
			this.keyboard.focus({ preventScroll: true });
		} catch {
			this.keyboard.focus();
		}
		this.renderKeyboard();
	}

	toggleKeyboard(): void {
		if (document.activeElement === this.keyboard) {
			this.keyboard.blur();
			this.metric("keyboard_close");
			return;
		}
		this.focusKeyboard();
		this.metric("keyboard_open");
	}

	renderKeyboard(): void {
		this.keyboardToggle.classList.toggle(
			"active",
			document.activeElement === this.keyboard,
		);
	}

	showCursor(input: PointerInputEvent): void {
		const bounds = this.hitLayer.getBoundingClientRect();
		const rect = this.displayVideoRect();
		this.cursor.hidden = false;
		this.cursor.style.left = `${rect.left - bounds.left + input.x * rect.width}px`;
		this.cursor.style.top = `${rect.top - bounds.top + input.y * rect.height}px`;
		window.clearTimeout(this.cursorTimer);
		this.cursorTimer = window.setTimeout(() => {
			this.cursor.hidden = true;
		}, 420);
	}

	metric(name: string, tags?: Record<string, string>): void {
		json(this.ws, createMetric("viewer", name, 1, "count", tags));
	}

	setStatus(status: Status): void {
		this.status = status;
		this.render();
	}

	render(): void {
		this.surface.classList.toggle("streaming", this.status === "streaming");
		const detail =
			this.status === "error"
				? "Check the host URL or tailnet connection."
				: "";
		this.title.textContent =
			this.status === "connected"
				? "Waiting for video"
				: this.status === "connecting"
					? "Connecting"
					: this.status === "error"
						? "Connection failed"
						: "Connect to screen";
		this.detail.textContent = detail;
		const canReconnect = this.status === "idle" || this.status === "error";
		this.hostRow.hidden = !shouldShowHostInput() && !canReconnect;
		this.topControls.hidden = this.status !== "streaming";
		this.applyViewport();
		this.renderKeyboard();
	}
}

new Viewer();
