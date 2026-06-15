import {
	createClientId,
	FrameHeaderSchema,
	type InputEvent,
	JsonFrameSchema,
	type PatchFrame,
	PatchFrameSchema,
	type WebRtcSignal,
} from "@tailview/protocol";
import { clockMs } from "@tailview/telemetry";
import { decodeBinaryFrame } from "@tailview/transport";
import {
	Button,
	Gauge,
	Input,
	Monitor,
	PlugZap,
	ShieldCheck,
	ShieldOff,
	Wifi,
} from "@tailview/ui";
import { useCallback, useMemo, useRef, useState } from "react";

type Status = "idle" | "connecting" | "connected" | "streaming" | "error";
type PointerInputEvent = Extract<InputEvent, { type: "pointer" }>;

function defaultHost(): string {
	const fromQuery = new URLSearchParams(window.location.search).get("host");
	if (fromQuery) return fromQuery;
	return "ws://127.0.0.1:4177/session";
}

function json(ws: WebSocket | null, value: unknown): void {
	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}

function payloadBuffer(payload: ArrayBuffer | Uint8Array): ArrayBuffer {
	if (payload instanceof ArrayBuffer) return payload;
	return payload.buffer.slice(
		payload.byteOffset,
		payload.byteOffset + payload.byteLength,
	) as ArrayBuffer;
}

function bytesFromBase64(value: string): Uint8Array {
	return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function pointEvent(
	event: React.PointerEvent<HTMLElement>,
	action: "move" | "down" | "up",
): PointerInputEvent {
	const rect = event.currentTarget.getBoundingClientRect();
	return {
		type: "pointer",
		action,
		x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
		y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
		button:
			event.button === 2 ? "right" : event.button === 1 ? "middle" : "left",
		deltaX: 0,
		deltaY: 0,
		modifiers: [],
	};
}

export default function Viewer() {
	const [hostUrl, setHostUrl] = useState(defaultHost);
	const [status, setStatus] = useState<Status>("idle");
	const [metrics, setMetrics] = useState({
		decodeMs: 0,
	});
	const [hostControlAllowed, setHostControlAllowed] = useState(false);
	const [controlEnabled, setControlEnabled] = useState(false);
	const clientId = useMemo(() => createClientId("web"), []);
	const wsRef = useRef<WebSocket | null>(null);
	const pcRef = useRef<RTCPeerConnection | null>(null);
	const controlChannelRef = useRef<RTCDataChannel | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const pendingPatchRef = useRef<PatchFrame | null>(null);
	const renderingPatchRef = useRef(false);
	const lastPatchFrameRef = useRef(-1);
	const [cursor, setCursor] = useState({
		x: 0.5,
		y: 0.5,
		visible: false,
	});

	const sendInput = useCallback(
		(event: InputEvent) => {
			if (!hostControlAllowed || !controlEnabled) return;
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
		[clientId, controlEnabled, hostControlAllowed],
	);

	const sendAck = useCallback(
		(frameId: number, decodedAt: number) => {
			json(wsRef.current, {
				type: "frame-ack",
				clientId,
				frameId,
				decodedAt,
				renderedAt: clockMs(),
			});
		},
		[clientId],
	);

	const drawBlob = useCallback(
		async (
			header: { frameId: number; mime: string; width: number; height: number },
			payload: ArrayBuffer | Uint8Array,
		) => {
			const canvas = canvasRef.current;
			const ctx = canvas?.getContext("2d", { alpha: false });
			if (!canvas || !ctx) return;
			const start = performance.now();
			const buffer = payloadBuffer(payload);
			const bitmap = await createImageBitmap(
				new Blob([buffer], { type: header.mime }),
			);
			canvas.width = header.width;
			canvas.height = header.height;
			ctx.drawImage(bitmap, 0, 0, header.width, header.height);
			bitmap.close();
			const decodedAt = clockMs();
			const decodeMs = performance.now() - start;
			setMetrics({
				decodeMs,
			});
			sendAck(header.frameId, decodedAt);
			setStatus("streaming");
		},
		[sendAck],
	);

	const sendPatchAck = useCallback(
		(frameId: number) => {
			const channel = controlChannelRef.current;
			if (channel?.readyState !== "open") return;
			channel.send(
				JSON.stringify({
					type: "patch-ack",
					clientId,
					frameId,
					renderedAt: clockMs(),
				}),
			);
		},
		[clientId],
	);

	const renderPatch = useCallback(
		async (frame: PatchFrame) => {
			if (frame.frameId <= lastPatchFrameRef.current) return;
			const canvas = canvasRef.current;
			const ctx = canvas?.getContext("2d");
			if (!canvas || !ctx) return;
			const start = performance.now();
			if (
				frame.keyframe ||
				canvas.width !== frame.width ||
				canvas.height !== frame.height
			) {
				canvas.width = frame.width;
				canvas.height = frame.height;
			}
			for (const rect of frame.rects) {
				const bytes = bytesFromBase64(rect.data);
				const bitmap = await createImageBitmap(
					new Blob([payloadBuffer(bytes)], { type: rect.mime }),
				);
				ctx.drawImage(bitmap, rect.x, rect.y, rect.width, rect.height);
				bitmap.close();
			}
			lastPatchFrameRef.current = frame.frameId;
			setMetrics({ decodeMs: performance.now() - start });
			setStatus("streaming");
			sendPatchAck(frame.frameId);
		},
		[sendPatchAck],
	);

	const drainLatestPatch = useCallback(async () => {
		if (renderingPatchRef.current) return;
		renderingPatchRef.current = true;
		try {
			while (pendingPatchRef.current) {
				const frame = pendingPatchRef.current;
				pendingPatchRef.current = null;
				await renderPatch(frame);
			}
		} finally {
			renderingPatchRef.current = false;
		}
	}, [renderPatch]);

	const enqueuePatch = useCallback(
		(frame: PatchFrame) => {
			if (frame.frameId <= lastPatchFrameRef.current) return;
			pendingPatchRef.current = frame;
			void drainLatestPatch();
		},
		[drainLatestPatch],
	);

	const setupDataChannel = useCallback(
		(channel: RTCDataChannel) => {
			if (channel.label === "tailview-control") {
				controlChannelRef.current = channel;
				return;
			}
			if (channel.label !== "tailview-patches") return;
			channel.binaryType = "arraybuffer";
			channel.onmessage = (event) => {
				try {
					if (typeof event.data !== "string") return;
					const frame = PatchFrameSchema.parse(JSON.parse(event.data));
					enqueuePatch(frame);
				} catch (error) {
					setStatus("error");
					console.error(error);
				}
			};
		},
		[enqueuePatch],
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
		wsRef.current?.close();
		pcRef.current?.close();
		pcRef.current = null;
		controlChannelRef.current = null;
		pendingPatchRef.current = null;
		renderingPatchRef.current = false;
		lastPatchFrameRef.current = -1;
		setStatus("connecting");
		setMetrics({ decodeMs: 0 });
		setHostControlAllowed(false);
		setControlEnabled(false);
		const ws = new WebSocket(hostUrl);
		ws.binaryType = "arraybuffer";
		wsRef.current = ws;
		ws.onopen = () => {
			setStatus("connected");
			json(ws, {
				type: "client-hello",
				clientId,
				transport: "webrtc",
				userAgent: navigator.userAgent,
			});
		};
		ws.onmessage = async (event) => {
			try {
				if (event.data instanceof ArrayBuffer) {
					const frame = decodeBinaryFrame(event.data);
					await drawBlob(frame.header, frame.payload);
					return;
				}

				const raw = JSON.parse(String(event.data));
				if (raw.type === "host-hello") {
					const allowed = Boolean(raw.controlEnabled);
					setHostControlAllowed(allowed);
					setControlEnabled(allowed);
					return;
				}
				if (raw.type === "webrtc-signal") {
					await handleSignal(raw as WebRtcSignal);
					return;
				}
				if (raw.type === "frame") {
					const frame = JsonFrameSchema.parse(raw);
					const bytes = bytesFromBase64(frame.data);
					await drawBlob(FrameHeaderSchema.parse(frame), bytes);
				}
			} catch (error) {
				setStatus("error");
				console.error(error);
			}
		};
		ws.onerror = () => setStatus("error");
		ws.onclose = () =>
			setStatus((current) => (current === "error" ? "error" : "idle"));
	}, [clientId, drawBlob, handleSignal, hostUrl]);

	const surfaceProps = {
		onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
			event.currentTarget.setPointerCapture(event.pointerId);
			const input = pointEvent(event, "down");
			setCursor({ x: input.x, y: input.y, visible: true });
			sendInput(input);
		},
		onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
			const input = pointEvent(event, "move");
			setCursor({ x: input.x, y: input.y, visible: true });
			sendInput(input);
		},
		onPointerUp: (event: React.PointerEvent<HTMLElement>) => {
			const input = pointEvent(event, "up");
			setCursor({ x: input.x, y: input.y, visible: true });
			sendInput(input);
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
	const statusLabel =
		status === "streaming"
			? "Screen live"
			: status === "connected"
				? "Waiting for screen"
				: status === "connecting"
					? "Connecting"
					: status === "error"
						? "Connection failed"
						: "Not connected";
	const statusDetail =
		status === "idle"
			? "Paste a host URL and connect"
			: status === "error"
				? "Check the host URL or tailnet"
				: "";
	const controlActive = hostControlAllowed && controlEnabled;
	const controlLabel = controlActive ? "Control on" : "View only";

	return (
		<main className="grid h-screen grid-rows-[48px_minmax(0,1fr)_44px] bg-background text-foreground">
			<header className="relative z-10 flex items-center justify-center border-b border-border bg-background px-3">
				<div className="flex w-full max-w-2xl items-center justify-center gap-1">
					<Input
						value={hostUrl}
						onChange={(event) => setHostUrl(event.target.value)}
						aria-label="Host session URL"
						className="h-8 min-w-0 border-border bg-transparent text-center text-xs sm:text-left"
					/>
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
					<Button
						type="button"
						variant="toolbar"
						size="icon"
						disabled={!hostControlAllowed}
						onClick={() => setControlEnabled((value) => !value)}
						aria-label={controlActive ? "Disable control" : "Enable control"}
						title={controlActive ? "Control on" : "View only"}
						className={controlActive ? "text-emerald-200" : undefined}
					>
						{controlEnabled ? (
							<ShieldCheck size={14} />
						) : (
							<ShieldOff size={14} />
						)}
					</Button>
				</div>
			</header>

			<section
				className="relative min-h-0 overflow-hidden bg-black [touch-action:none]"
				{...surfaceProps}
			>
				<video
					ref={videoRef}
					className="absolute inset-0 h-full w-full bg-black object-contain"
					autoPlay
					muted
					playsInline
				/>
				<canvas
					ref={canvasRef}
					className="absolute inset-0 h-full w-full object-contain"
				/>
				{cursor.visible ? (
					<div
						className="pointer-events-none absolute z-10 h-5 w-5 rounded-full border border-white/80 bg-white/20 shadow-[0_0_16px_rgba(255,255,255,0.35)]"
						style={{
							left: `${cursor.x * 100}%`,
							top: `${cursor.y * 100}%`,
							transform: "translate(-50%, -50%)",
						}}
					/>
				) : null}
				{!isStreaming ? (
					<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background text-center">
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
								<span className="max-w-72 text-xs text-muted-foreground">
									{statusDetail}
								</span>
							) : null}
						</div>
					</div>
				) : null}
			</section>

			<footer className="relative z-10 flex min-w-0 items-center justify-between gap-3 border-t border-border bg-background px-3 text-xs text-muted-foreground">
				<div className="flex min-w-0 items-center gap-3">
					<span
						className={
							status === "error"
								? "font-medium text-red-200"
								: isStreaming
									? "font-medium text-foreground"
									: "font-medium text-muted-foreground"
						}
					>
						{statusLabel}
					</span>
					{statusDetail ? (
						<span className="hidden truncate sm:inline">{statusDetail}</span>
					) : null}
				</div>
				<div className="flex shrink-0 items-center gap-3">
					<span className="inline-flex items-center gap-1">
						<Wifi size={12} />
						{controlLabel}
					</span>
					{isStreaming ? (
						<span className="hidden items-center gap-1 sm:inline-flex">
							<Gauge size={12} />
							Decode {metrics.decodeMs.toFixed(1)}ms
						</span>
					) : null}
				</div>
			</footer>
		</main>
	);
}
