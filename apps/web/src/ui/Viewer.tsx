import {
	createClientId,
	FrameHeaderSchema,
	type HostHello,
	type InputEvent,
	JsonFrameSchema,
	type TransportKind,
	type WebRtcSignal,
} from "@tailview/protocol";
import { clockMs } from "@tailview/telemetry";
import { decodeBinaryFrame } from "@tailview/transport";
import {
	Badge,
	Button,
	Input,
	PlugZap,
	Select,
	ShieldCheck,
	ShieldOff,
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
	const [transport, setTransport] = useState<TransportKind>("ws-binary");
	const [host, setHost] = useState<HostHello | null>(null);
	const [metrics, setMetrics] = useState({
		frames: 0,
		bytes: 0,
		decodeMs: 0,
		input: 0,
	});
	const [controlEnabled, setControlEnabled] = useState(false);
	const clientId = useMemo(() => createClientId("web"), []);
	const wsRef = useRef<WebSocket | null>(null);
	const pcRef = useRef<RTCPeerConnection | null>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	const sendInput = useCallback(
		(event: InputEvent) => {
			if (!controlEnabled) return;
			setMetrics((current) => ({ ...current, input: current.input + 1 }));
			json(wsRef.current, {
				type: "input",
				clientId,
				event,
				sentAt: clockMs(),
			});
		},
		[clientId, controlEnabled],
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
			setMetrics((current) => ({
				frames: current.frames + 1,
				bytes: current.bytes + buffer.byteLength,
				decodeMs,
				input: current.input,
			}));
			sendAck(header.frameId, decodedAt);
			setStatus("streaming");
		},
		[sendAck],
	);

	const handleSignal = useCallback(
		async (signal: WebRtcSignal) => {
			let pc = pcRef.current;
			if (!pc) {
				pc = new RTCPeerConnection({ iceServers: [] });
				pc.ontrack = (event) => {
					if (videoRef.current)
						videoRef.current.srcObject =
							event.streams[0] ?? new MediaStream([event.track]);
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
				pcRef.current = pc;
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
			if (signal.payload.kind === "ice")
				await pc.addIceCandidate(signal.payload.data as RTCIceCandidateInit);
		},
		[clientId],
	);

	const connect = useCallback(() => {
		wsRef.current?.close();
		pcRef.current?.close();
		setStatus("connecting");
		const ws = new WebSocket(hostUrl);
		ws.binaryType = "arraybuffer";
		wsRef.current = ws;
		ws.onopen = () => {
			setStatus("connected");
			json(ws, {
				type: "client-hello",
				clientId,
				transport,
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
					setHost(raw as HostHello);
					setControlEnabled(Boolean(raw.controlEnabled));
					return;
				}
				if (raw.type === "webrtc-signal") {
					await handleSignal(raw as WebRtcSignal);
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
	}, [clientId, drawBlob, handleSignal, hostUrl, transport]);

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

	return (
		<main>
			<header>
				<div>
					<h1>Tailview</h1>
					<p>{host?.name ?? "Private tailnet viewer"}</p>
				</div>
				<div className="controls">
					<Input
						value={hostUrl}
						onChange={(event) => setHostUrl(event.target.value)}
						aria-label="Host session URL"
					/>
					<Select
						value={transport}
						onChange={(event) =>
							setTransport(event.target.value as TransportKind)
						}
						aria-label="Transport"
					>
						<option value="webrtc">WebRTC</option>
						<option value="ws-binary">WS binary</option>
						<option value="ws-json">WS JSON</option>
					</Select>
					<Button type="button" onClick={connect}>
						<PlugZap size={16} />
						Connect
					</Button>
					<Button
						type="button"
						variant={controlEnabled ? "secondary" : "ghost"}
						onClick={() => setControlEnabled((value) => !value)}
					>
						{controlEnabled ? (
							<ShieldCheck size={16} />
						) : (
							<ShieldOff size={16} />
						)}
						{controlEnabled ? "Control On" : "View Only"}
					</Button>
				</div>
			</header>

			<section className="stage" {...surfaceProps}>
				<video
					ref={videoRef}
					autoPlay
					playsInline
					muted={false}
					className={transport === "webrtc" ? "active" : ""}
				/>
				<canvas
					ref={canvasRef}
					className={transport === "webrtc" ? "" : "active"}
				/>
				<Badge
					className={`status-badge ${status}`}
					variant={
						status === "error"
							? "danger"
							: status === "idle"
								? "muted"
								: "warning"
					}
				>
					{status}
				</Badge>
			</section>

			<footer>
				<span>Frames {metrics.frames}</span>
				<span>Bytes {metrics.bytes.toLocaleString()}</span>
				<span>Decode {metrics.decodeMs.toFixed(1)} ms</span>
				<span>Inputs {metrics.input}</span>
			</footer>
		</main>
	);
}
