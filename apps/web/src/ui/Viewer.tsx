import {
	createClientId,
	FrameHeaderSchema,
	type InputEvent,
	JsonFrameSchema,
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

function pointEvent(
	event: React.PointerEvent<HTMLElement>,
	action: "move" | "down" | "up",
): InputEvent {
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
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	const sendInput = useCallback(
		(event: InputEvent) => {
			if (!hostControlAllowed || !controlEnabled) return;
			json(wsRef.current, {
				type: "input",
				clientId,
				event,
				sentAt: clockMs(),
			});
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

	const connect = useCallback(() => {
		wsRef.current?.close();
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
				transport: "ws-binary",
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
				if (raw.type === "frame") {
					const frame = JsonFrameSchema.parse(raw);
					const bytes = Uint8Array.from(atob(frame.data), (char) =>
						char.charCodeAt(0),
					);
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
	}, [clientId, drawBlob, hostUrl]);

	const surfaceProps = {
		onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
			event.currentTarget.setPointerCapture(event.pointerId);
			sendInput(pointEvent(event, "down"));
		},
		onPointerMove: (event: React.PointerEvent<HTMLElement>) =>
			sendInput(pointEvent(event, "move")),
		onPointerUp: (event: React.PointerEvent<HTMLElement>) =>
			sendInput(pointEvent(event, "up")),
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
				<canvas ref={canvasRef} className="h-full w-full object-contain" />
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
