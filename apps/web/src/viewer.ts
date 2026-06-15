import {
	createClientId,
	type InputEvent as RemoteInputEvent,
	type WebRtcQualityPreference,
	type WebRtcSignal,
} from "@tailview/protocol";
import { clockMs, createMetric } from "@tailview/telemetry";
import "./styles/app.css";

type Status = "idle" | "connecting" | "connected" | "streaming" | "error";
type PointerInputEvent = Extract<RemoteInputEvent, { type: "pointer" }>;
type TouchMode = "none" | "pointer" | "scroll";
type TouchPoint = {
	identifier: number;
	clientX: number;
	clientY: number;
};

const localHosts = new Set(["localhost", "127.0.0.1"]);

function byId<T extends HTMLElement>(id: string): T {
	const node = document.getElementById(id);
	if (!node) throw new Error(`Missing #${id}`);
	return node as T;
}

function json(ws: WebSocket | null, value: unknown): void {
	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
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

function defaultQualityMode(): WebRtcQualityPreference {
	try {
		const stored = localStorage.getItem("tailview.qualityMode");
		if (stored === "quality" || stored === "performance") return stored;
	} catch {
		return "performance";
	}
	return "performance";
}

function containedVideoRect(
	bounds: DOMRect,
	video: HTMLVideoElement,
): { left: number; top: number; width: number; height: number } {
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

class Viewer {
	readonly clientId = createClientId("web");
	readonly surface = byId<HTMLElement>("surface");
	readonly video = byId<HTMLVideoElement>("screen");
	readonly hitLayer = byId<HTMLDivElement>("hit-layer");
	readonly keyboard = byId<HTMLTextAreaElement>("keyboard");
	readonly keyboardToggle = byId<HTMLButtonElement>("keyboard-toggle");
	readonly cursor = byId<HTMLDivElement>("cursor");
	readonly topControls = byId<HTMLElement>("top-controls");
	readonly quality = byId<HTMLFieldSetElement>("quality");
	readonly speedButton = byId<HTMLButtonElement>("speed");
	readonly qualityButton = byId<HTMLButtonElement>("quality-mode");
	readonly panel = byId<HTMLElement>("connect-panel");
	readonly title = byId<HTMLElement>("status-title");
	readonly detail = byId<HTMLElement>("status-detail");
	readonly hostRow = byId<HTMLElement>("host-row");
	readonly hostInput = byId<HTMLInputElement>("host-url");
	readonly connectButton = byId<HTMLButtonElement>("connect");
	hostUrl = defaultHost();
	status: Status = "idle";
	qualityMode = defaultQualityMode();
	ws: WebSocket | null = null;
	pc: RTCPeerConnection | null = null;
	controlChannel: RTCDataChannel | null = null;
	activeTouchId: number | null = null;
	pendingTouch: TouchPoint | null = null;
	touchMode: TouchMode = "none";
	scrollTouchIds: [number, number] | null = null;
	lastScrollPoint: { clientX: number; clientY: number } | null = null;
	touchStartTimer = 0;
	lastTouchAt = 0;
	cursorTimer = 0;
	autoConnected = false;

	constructor() {
		this.hostInput.value = this.hostUrl;
		this.hostRow.hidden = !shouldShowHostInput();
		this.connectButton.addEventListener("click", () => this.connect());
		this.hostInput.addEventListener("change", () => {
			this.hostUrl = this.hostInput.value;
		});
		this.speedButton.addEventListener("click", () =>
			this.setQualityMode("performance"),
		);
		this.qualityButton.addEventListener("click", () =>
			this.setQualityMode("quality"),
		);
		this.keyboardToggle.addEventListener("click", () => this.toggleKeyboard());
		this.keyboard.addEventListener("input", () => {
			this.sendText(this.keyboard.value);
			this.keyboard.value = "";
		});
		this.keyboard.addEventListener("focus", () => this.renderKeyboard());
		this.keyboard.addEventListener("blur", () => this.renderKeyboard());
		this.keyboard.addEventListener("keydown", (event) =>
			this.handleKeyDown(event),
		);
		this.keyboard.addEventListener("paste", (event) => {
			this.sendText(event.clipboardData?.getData("text") ?? "");
			event.preventDefault();
		});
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
		const ws = new WebSocket(this.hostUrl);
		this.ws = ws;
		ws.addEventListener("open", () => {
			this.setStatus("connected");
			this.metric("ws_open");
			json(ws, {
				type: "client-hello",
				clientId: this.clientId,
				transport: "webrtc",
				userAgent: navigator.userAgent,
				qualityPreference: this.qualityMode,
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
		if (raw.type === "host-hello") {
			this.sendQualityPreference();
			return;
		}
		if (raw.type === "webrtc-signal")
			await this.handleSignal(raw as WebRtcSignal);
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
			this.metric("datachannel_open");
			this.sendQualityPreference();
		});
		channel.addEventListener("close", () => this.metric("datachannel_close"));
		channel.addEventListener("error", () => this.metric("datachannel_error"));
		if (channel.readyState === "open") this.sendQualityPreference();
	}

	sendInput(event: RemoteInputEvent): void {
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
			this.controlChannel.send(JSON.stringify(message));
			return;
		}
		json(this.ws, message);
	}

	sendText(text: string): void {
		if (!text) return;
		this.sendInput({ type: "text", text });
	}

	sendQualityPreference(): void {
		const message = {
			type: "quality-preference",
			clientId: this.clientId,
			mode: this.qualityMode,
			sentAt: clockMs(),
		};
		if (this.controlChannel?.readyState === "open") {
			this.controlChannel.send(JSON.stringify(message));
			return;
		}
		json(this.ws, message);
	}

	setQualityMode(mode: WebRtcQualityPreference): void {
		this.qualityMode = mode;
		try {
			localStorage.setItem("tailview.qualityMode", mode);
		} catch {
			undefined;
		}
		this.sendQualityPreference();
		this.renderQuality();
	}

	pointEvent(
		clientX: number,
		clientY: number,
		button: number,
		action: "move" | "down" | "up" | "scroll",
	): PointerInputEvent {
		const bounds = this.hitLayer.getBoundingClientRect();
		const rect = containedVideoRect(bounds, this.video);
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
		this.touchMode = "scroll";
		this.activeTouchId = null;
		const [first, second] = touches;
		if (!first || !second) return;
		this.scrollTouchIds = [first.identifier, second.identifier];
		this.lastScrollPoint = this.touchCenter(touches);
		this.metric("touch_scroll_start");
		event.preventDefault();
	}

	scrollTouches(event: TouchEvent): Touch[] {
		const ids = this.scrollTouchIds;
		if (!ids) return [...event.touches].slice(0, 2);
		return ids
			.map((id) => [...event.touches].find((touch) => touch.identifier === id))
			.filter((touch): touch is Touch => Boolean(touch));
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
		if (event.touches.length >= 2 || this.touchMode === "scroll") {
			if (this.touchMode !== "scroll") this.startScrollTouch(event);
			const touches = this.scrollTouches(event);
			if (touches.length < 2) return;
			const center = this.touchCenter(touches);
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
			this.showCursor(input);
			this.sendInput(input);
			this.metric("touch_scroll");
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
		if (this.touchMode === "scroll") {
			if (event.touches.length < 2) {
				this.touchMode = "none";
				this.scrollTouchIds = null;
				this.lastScrollPoint = null;
				this.metric("touch_scroll_end");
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
		this.showCursor(input);
		this.sendInput(input);
		event.preventDefault();
	}

	handleKeyDown(event: KeyboardEvent): void {
		const key =
			event.key === "Backspace"
				? "delete"
				: event.key === "Enter"
					? "return"
					: event.key === "Tab"
						? "tab"
						: "";
		if (!key) return;
		this.sendInput({ type: "key", action: "press", key, modifiers: [] });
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
		this.cursor.hidden = false;
		this.cursor.style.left = `${input.x * 100}%`;
		this.cursor.style.top = `${input.y * 100}%`;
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
		this.topControls.hidden = this.status !== "streaming";
		this.renderQuality();
		this.renderKeyboard();
	}

	renderQuality(): void {
		this.speedButton.classList.toggle(
			"active",
			this.qualityMode === "performance",
		);
		this.qualityButton.classList.toggle(
			"active",
			this.qualityMode === "quality",
		);
	}
}

new Viewer();
