import {
	createClientId,
	type InputEvent as RemoteInputEvent,
	type WebRtcQualityPreference,
	type WebRtcSignal,
} from "@tailview/protocol";
import { clockMs } from "@tailview/telemetry";
import { Button, Input, Monitor, PlugZap } from "@tailview/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Status = "idle" | "connecting" | "connected" | "streaming" | "error";
type PointerInputEvent = Extract<RemoteInputEvent, { type: "pointer" }>;

function defaultHost(): string {
	const fromQuery = new URLSearchParams(window.location.search).get("host");
	if (fromQuery) return fromQuery;
	const host = window.location.hostname;
	if (window.location.protocol === "https:") {
		return `wss://${window.location.host}/session`;
	}
	if (host && host !== "localhost" && host !== "127.0.0.1") {
		return `ws://${host}:4177/session`;
	}
	return "ws://127.0.0.1:4177/session";
}

function shouldAutoConnect(): boolean {
	return (
		new URLSearchParams(window.location.search).has("host") ||
		window.location.protocol === "https:" ||
		!["localhost", "127.0.0.1"].includes(window.location.hostname)
	);
}

function shouldShowHostInput(): boolean {
	return (
		new URLSearchParams(window.location.search).has("host") ||
		["localhost", "127.0.0.1"].includes(window.location.hostname)
	);
}

function defaultQualityMode(): WebRtcQualityPreference {
	try {
		const stored = window.localStorage.getItem("tailview.qualityMode");
		if (stored === "quality" || stored === "performance") return stored;
	} catch {
		return "performance";
	}
	return "performance";
}

function json(ws: WebSocket | null, value: unknown): void {
	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}

function pointEvent(
	clientX: number,
	clientY: number,
	button: number,
	currentTarget: HTMLElement,
	action: "move" | "down" | "up",
	video: HTMLVideoElement | null,
): PointerInputEvent {
	const bounds = currentTarget.getBoundingClientRect();
	const rect = containedVideoRect(bounds, video);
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

function containedVideoRect(
	bounds: DOMRect,
	video: HTMLVideoElement | null,
): { left: number; top: number; width: number; height: number } {
	const videoWidth = video?.videoWidth ?? 0;
	const videoHeight = video?.videoHeight ?? 0;
	if (videoWidth <= 0 || videoHeight <= 0) return bounds;
	const boundsRatio = bounds.width / bounds.height;
	const videoRatio = videoWidth / videoHeight;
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

export default function Viewer() {
	const [hostUrl, setHostUrl] = useState(defaultHost);
	const [status, setStatus] = useState<Status>("idle");
	const [qualityMode, setQualityModeState] =
		useState<WebRtcQualityPreference>(defaultQualityMode);
	const [cursor, setCursor] = useState({
		x: 0.5,
		y: 0.5,
		visible: false,
	});
	const clientId = useMemo(() => createClientId("web"), []);
	const wsRef = useRef<WebSocket | null>(null);
	const pcRef = useRef<RTCPeerConnection | null>(null);
	const controlChannelRef = useRef<RTCDataChannel | null>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const keyboardRef = useRef<HTMLTextAreaElement | null>(null);
	const autoConnectRef = useRef(false);
	const cursorTimerRef = useRef<number | null>(null);
	const qualityModeRef = useRef<WebRtcQualityPreference>(qualityMode);
	const activeTouchIdRef = useRef<number | null>(null);
	const lastTouchAtRef = useRef(0);

	const disconnect = useCallback(() => {
		wsRef.current?.close();
		pcRef.current?.close();
		wsRef.current = null;
		pcRef.current = null;
		controlChannelRef.current = null;
	}, []);

	const sendInput = useCallback(
		(event: RemoteInputEvent) => {
			const message = {
				type: "input",
				clientId,
				event,
				sentAt: clockMs(),
			};
			const channel = controlChannelRef.current;
			if (channel?.readyState === "open") {
				channel.send(JSON.stringify(message));
				return;
			}
			json(wsRef.current, message);
		},
		[clientId],
	);

	const focusKeyboard = useCallback(() => {
		const keyboard = keyboardRef.current;
		if (!keyboard) return;
		keyboard.focus({ preventScroll: true });
	}, []);

	const sendText = useCallback(
		(text: string) => {
			if (!text) return;
			sendInput({ type: "text", text });
		},
		[sendInput],
	);

	const sendQualityPreference = useCallback(
		(mode = qualityModeRef.current) => {
			const message = {
				type: "quality-preference",
				clientId,
				mode,
				sentAt: clockMs(),
			};
			const channel = controlChannelRef.current;
			if (channel?.readyState === "open") {
				channel.send(JSON.stringify(message));
				return;
			}
			json(wsRef.current, message);
		},
		[clientId],
	);

	const setQualityMode = useCallback(
		(mode: WebRtcQualityPreference) => {
			qualityModeRef.current = mode;
			setQualityModeState(mode);
			try {
				window.localStorage.setItem("tailview.qualityMode", mode);
			} catch {
				undefined;
			}
			sendQualityPreference(mode);
		},
		[sendQualityPreference],
	);

	const showCursor = useCallback((input: PointerInputEvent) => {
		setCursor({ x: input.x, y: input.y, visible: true });
		if (cursorTimerRef.current) window.clearTimeout(cursorTimerRef.current);
		cursorTimerRef.current = window.setTimeout(() => {
			setCursor((current) => ({ ...current, visible: false }));
		}, 420);
	}, []);

	const setupDataChannel = useCallback(
		(channel: RTCDataChannel) => {
			if (channel.label === "tailview-control") {
				controlChannelRef.current = channel;
				channel.onopen = () => sendQualityPreference();
				if (channel.readyState === "open") sendQualityPreference();
			}
		},
		[sendQualityPreference],
	);

	const handleSignal = useCallback(
		async (signal: WebRtcSignal) => {
			let pc = pcRef.current;
			if (!pc) {
				pc = new RTCPeerConnection({ iceServers: [] });
				pcRef.current = pc;
				pc.ondatachannel = (event) => setupDataChannel(event.channel);
				pc.ontrack = (event) => {
					if (!videoRef.current) return;
					videoRef.current.srcObject =
						event.streams[0] ?? new MediaStream([event.track]);
					void videoRef.current.play().catch(() => undefined);
					setStatus("streaming");
				};
				pc.onicecandidate = (event) => {
					if (!event.candidate) return;
					json(wsRef.current, {
						type: "webrtc-signal",
						clientId,
						payload: { kind: "ice", data: event.candidate.toJSON() },
					});
				};
			}

			if (signal.payload.kind === "offer") {
				await pc.setRemoteDescription(
					signal.payload.data as RTCSessionDescriptionInit,
				);
				const answer = await pc.createAnswer();
				await pc.setLocalDescription(answer);
				json(wsRef.current, {
					type: "webrtc-signal",
					clientId,
					payload: { kind: "answer", data: answer },
				});
			}
			if (signal.payload.kind === "ice") {
				await pc.addIceCandidate(signal.payload.data as RTCIceCandidateInit);
			}
		},
		[clientId, setupDataChannel],
	);

	const connect = useCallback(() => {
		disconnect();
		setStatus("connecting");
		const ws = new WebSocket(hostUrl);
		wsRef.current = ws;
		ws.onopen = () => {
			setStatus("connected");
			json(ws, {
				type: "client-hello",
				clientId,
				transport: "webrtc",
				userAgent: navigator.userAgent,
				qualityPreference: qualityModeRef.current,
			});
		};
		ws.onmessage = async (event) => {
			try {
				if (typeof event.data !== "string") return;
				const raw = JSON.parse(event.data);
				if (raw.type === "host-hello") {
					sendQualityPreference();
					return;
				}
				if (raw.type === "webrtc-signal") {
					await handleSignal(raw as WebRtcSignal);
				}
			} catch (error) {
				setStatus("error");
				console.error(error);
			}
		};
		ws.onerror = () => setStatus("error");
		ws.onclose = () =>
			setStatus((current) => (current === "error" ? "error" : "idle"));
	}, [clientId, disconnect, handleSignal, hostUrl, sendQualityPreference]);

	useEffect(() => {
		if (!shouldAutoConnect() || autoConnectRef.current) return;
		autoConnectRef.current = true;
		connect();
	}, [connect]);

	useEffect(() => {
		return () => {
			disconnect();
			if (cursorTimerRef.current) window.clearTimeout(cursorTimerRef.current);
		};
	}, [disconnect]);

	const surfaceProps = {
		onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
			if (event.pointerType === "touch") return;
			if (
				event.pointerType === "mouse" &&
				performance.now() - lastTouchAtRef.current < 700
			) {
				return;
			}
			event.currentTarget.setPointerCapture(event.pointerId);
			focusKeyboard();
			const input = pointEvent(
				event.clientX,
				event.clientY,
				event.button,
				event.currentTarget,
				"down",
				videoRef.current,
			);
			showCursor(input);
			sendInput(input);
		},
		onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
			if (event.pointerType === "touch") return;
			if (
				event.pointerType === "mouse" &&
				performance.now() - lastTouchAtRef.current < 700
			) {
				return;
			}
			const input = pointEvent(
				event.clientX,
				event.clientY,
				event.button,
				event.currentTarget,
				"move",
				videoRef.current,
			);
			showCursor(input);
			sendInput(input);
		},
		onPointerUp: (event: React.PointerEvent<HTMLElement>) => {
			if (event.pointerType === "touch") return;
			if (
				event.pointerType === "mouse" &&
				performance.now() - lastTouchAtRef.current < 700
			) {
				return;
			}
			const input = pointEvent(
				event.clientX,
				event.clientY,
				event.button,
				event.currentTarget,
				"up",
				videoRef.current,
			);
			showCursor(input);
			sendInput(input);
		},
		onTouchStart: (event: React.TouchEvent<HTMLElement>) => {
			const touch = event.changedTouches[0];
			if (!touch) return;
			lastTouchAtRef.current = performance.now();
			activeTouchIdRef.current = touch.identifier;
			focusKeyboard();
			const input = pointEvent(
				touch.clientX,
				touch.clientY,
				0,
				event.currentTarget,
				"down",
				videoRef.current,
			);
			showCursor(input);
			sendInput(input);
		},
		onTouchMove: (event: React.TouchEvent<HTMLElement>) => {
			lastTouchAtRef.current = performance.now();
			const touch = Array.from(event.changedTouches).find(
				(item) => item.identifier === activeTouchIdRef.current,
			);
			if (!touch) return;
			const input = pointEvent(
				touch.clientX,
				touch.clientY,
				0,
				event.currentTarget,
				"move",
				videoRef.current,
			);
			showCursor(input);
			sendInput(input);
			event.preventDefault();
		},
		onTouchEnd: (event: React.TouchEvent<HTMLElement>) => {
			lastTouchAtRef.current = performance.now();
			const touch = Array.from(event.changedTouches).find(
				(item) => item.identifier === activeTouchIdRef.current,
			);
			if (!touch) return;
			activeTouchIdRef.current = null;
			const input = pointEvent(
				touch.clientX,
				touch.clientY,
				0,
				event.currentTarget,
				"up",
				videoRef.current,
			);
			showCursor(input);
			sendInput(input);
		},
		onTouchCancel: () => {
			lastTouchAtRef.current = performance.now();
			activeTouchIdRef.current = null;
		},
		onWheel: (event: React.WheelEvent<HTMLElement>) => {
			sendInput({
				type: "pointer",
				action: "scroll",
				x: 0.5,
				y: 0.5,
				button: "left",
				deltaX: event.deltaX,
				deltaY: event.deltaY,
				modifiers: [],
			});
		},
		onContextMenu: (event: React.MouseEvent<HTMLElement>) =>
			event.preventDefault(),
	};
	const isStreaming = status === "streaming";
	const qualityActive = qualityMode === "quality";
	const showHostInput = shouldShowHostInput();
	const statusLabel =
		status === "connected"
			? "Waiting for video"
			: status === "connecting"
				? "Connecting"
				: status === "error"
					? "Connection failed"
					: "Connect to screen";
	const statusDetail =
		status === "error" ? "Check the host URL or tailnet connection." : "";

	return (
		<main className="h-screen bg-black text-foreground">
			<section
				className="relative h-full overflow-hidden bg-black [touch-action:none]"
				{...surfaceProps}
			>
				<video
					ref={videoRef}
					className="absolute inset-0 h-full w-full bg-black object-contain"
					autoPlay
					muted
					playsInline
				/>
				<textarea
					ref={keyboardRef}
					onInput={(event) => {
						sendText(event.currentTarget.value);
						event.currentTarget.value = "";
					}}
					onKeyDown={(event) => {
						if (event.key === "Backspace") {
							sendInput({
								type: "key",
								action: "press",
								key: "delete",
								modifiers: [],
							});
							event.preventDefault();
						}
						if (event.key === "Enter") {
							sendInput({
								type: "key",
								action: "press",
								key: "return",
								modifiers: [],
							});
							event.preventDefault();
						}
						if (event.key === "Tab") {
							sendInput({
								type: "key",
								action: "press",
								key: "tab",
								modifiers: [],
							});
							event.preventDefault();
						}
					}}
					onPaste={(event) => {
						sendText(event.clipboardData.getData("text"));
						event.preventDefault();
					}}
					autoCapitalize="sentences"
					autoCorrect="on"
					spellCheck
					inputMode="text"
					aria-label="Remote keyboard input"
					className="fixed bottom-2 left-2 z-50 h-8 w-28 resize-none border-0 bg-transparent text-transparent opacity-[0.02] outline-none"
				/>
				{cursor.visible ? (
					<div
						className="pointer-events-none absolute z-10 h-3 w-3 rounded-full border border-white/80 bg-white/20 shadow-[0_0_12px_rgba(255,255,255,0.35)]"
						style={{
							left: `${cursor.x * 100}%`,
							top: `${cursor.y * 100}%`,
							transform: "translate(-50%, -50%)",
						}}
					/>
				) : null}
				{isStreaming ? (
					<fieldset
						className="absolute right-3 top-3 z-20 inline-flex items-center gap-0.5 rounded-md border border-white/10 bg-black/45 p-0.5 text-xs backdrop-blur"
						aria-label="Stream quality"
						onPointerDown={(event) => event.stopPropagation()}
						onPointerMove={(event) => event.stopPropagation()}
						onPointerUp={(event) => event.stopPropagation()}
						onWheel={(event) => event.stopPropagation()}
					>
						<Button
							type="button"
							variant="toolbar"
							size="sm"
							onClick={() => setQualityMode("performance")}
							aria-pressed={!qualityActive}
							title="Best performance"
							className={
								qualityActive
									? "px-2 text-white/55"
									: "bg-white/10 px-2 text-white hover:text-white"
							}
						>
							Speed
						</Button>
						<Button
							type="button"
							variant="toolbar"
							size="sm"
							onClick={() => setQualityMode("quality")}
							aria-pressed={qualityActive}
							title="Best quality"
							className={
								qualityActive
									? "bg-white/10 px-2 text-white hover:text-white"
									: "px-2 text-white/55"
							}
						>
							Quality
						</Button>
					</fieldset>
				) : null}
				{!isStreaming ? (
					<div className="absolute inset-0 flex items-center justify-center bg-background">
						<div className="flex w-[min(22rem,calc(100vw-2rem))] flex-col items-center gap-3 text-center">
							<Monitor size={24} className="text-muted-foreground" />
							<div className="grid gap-1">
								<strong
									className={
										status === "error"
											? "text-sm font-medium text-red-200"
											: "text-sm font-medium text-foreground"
									}
								>
									{statusLabel}
								</strong>
								{statusDetail ? (
									<span className="text-xs text-muted-foreground">
										{statusDetail}
									</span>
								) : null}
							</div>
							<div className="flex w-full items-center justify-center gap-1">
								{showHostInput ? (
									<Input
										value={hostUrl}
										onChange={(event) => setHostUrl(event.target.value)}
										aria-label="Host session URL"
										className="h-8 min-w-0 border-border bg-transparent text-center text-xs"
									/>
								) : null}
								<Button
									type="button"
									variant="toolbar"
									size="icon"
									onClick={connect}
									aria-label="Connect to host"
									title="Connect to host"
								>
									<PlugZap size={14} />
								</Button>
							</div>
						</div>
					</div>
				) : null}
			</section>
		</main>
	);
}
