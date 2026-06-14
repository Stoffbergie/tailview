import type {
	ClientHello,
	ControlMessage,
	FrameAck,
	TransportKind,
	WebRtcSignal,
} from "@tailview/protocol";
import { createMetric } from "@tailview/telemetry";
import { AdaptiveFrameScheduler, encodeBinaryFrame } from "@tailview/transport";
import {
	Badge,
	Button,
	Panel,
	RefreshCw,
	Select,
	ShieldCheck,
	ShieldOff,
	Square,
} from "@tailview/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

type Source = {
	id: string;
	name: string;
	thumbnail: string;
};

type ClientState = {
	clientId: string;
	transport: TransportKind;
	connectedAt: number;
};

type HostState = {
	hostUrl: string;
	clients: ClientState[];
	control: {
		enabled: boolean;
		live: boolean;
		helperPath: string;
	};
	metrics: Array<{ name: string; latest: number; avg: number; unit: string }>;
};

type PeerRecord = {
	pc?: RTCPeerConnection;
	scheduler?: AdaptiveFrameScheduler;
	stop?: () => void;
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function blobFromCanvas(
	canvas: HTMLCanvasElement,
	quality: number,
): Promise<Blob> {
	if ("convertToBlob" in canvas) {
		return (
			canvas as HTMLCanvasElement & {
				convertToBlob: (options: {
					type: string;
					quality: number;
				}) => Promise<Blob>;
			}
		).convertToBlob({
			type: "image/webp",
			quality,
		});
	}
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (blob) resolve(blob);
				else reject(new Error("Canvas encode failed"));
			},
			"image/webp",
			quality,
		);
	});
}

function emitMetric(
	scope: "host" | "viewer" | "transport" | "capture" | "input",
	name: string,
	value: number,
	unit: "count" | "ms" | "bytes" | "fps" | "ratio",
	tags?: Record<string, string>,
): void {
	window.tailview.sendMetric(createMetric(scope, name, value, unit, tags));
}

function waitForVideoFrame(video: HTMLVideoElement): Promise<void> {
	if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			video.removeEventListener("loadeddata", onReady);
			video.removeEventListener("canplay", onReady);
			video.removeEventListener("error", onError);
		};
		const onReady = () => {
			cleanup();
			resolve();
		};
		const onError = () => {
			cleanup();
			reject(new Error("Video stream failed to load"));
		};
		video.addEventListener("loadeddata", onReady, { once: true });
		video.addEventListener("canplay", onReady, { once: true });
		video.addEventListener("error", onError, { once: true });
	});
}

function App() {
	const [host, setHost] = useState<HostState | null>(null);
	const [sources, setSources] = useState<Source[]>([]);
	const [sourceId, setSourceId] = useState("");
	const [captureMode, setCaptureMode] = useState<
		"screen" | "window" | "synthetic"
	>("synthetic");
	const [running, setRunning] = useState(false);
	const [status, setStatus] = useState("idle");
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const syntheticRef = useRef<HTMLCanvasElement | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const peersRef = useRef(new Map<string, PeerRecord>());
	const frameIdRef = useRef(0);

	const sessionUrl = useMemo(
		() =>
			host?.hostUrl ? `${host.hostUrl.replace(/^http/, "ws")}/session` : "",
		[host?.hostUrl],
	);

	const refresh = useCallback(async () => {
		const state = await window.tailview.getHostState();
		setHost(state as HostState);
		try {
			const nextSources = await window.tailview.listSources();
			setSources(nextSources as Source[]);
			if (!sourceId && Array.isArray(nextSources) && nextSources[0])
				setSourceId(nextSources[0].id);
		} catch {
			setSources([]);
			emitMetric("capture", "source_list_errors", 1, "count");
		}
	}, [sourceId]);

	useEffect(() => {
		refresh();
		const offState = window.tailview.onHostState((state) =>
			setHost(state as HostState),
		);
		return () => offState();
	}, [refresh]);

	const startSynthetic = useCallback(() => {
		const canvas = syntheticRef.current;
		if (!canvas) throw new Error("Synthetic canvas missing");
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Synthetic context missing");
		canvas.width = 1440;
		canvas.height = 900;
		let alive = true;
		const draw = () => {
			if (!alive) return;
			const t = performance.now() / 1000;
			const gradient = ctx.createLinearGradient(
				0,
				0,
				canvas.width,
				canvas.height,
			);
			gradient.addColorStop(0, "#101820");
			gradient.addColorStop(0.48, "#1f6f68");
			gradient.addColorStop(1, "#f2aa4c");
			ctx.fillStyle = gradient;
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.fillStyle = "rgba(255,255,255,0.88)";
			ctx.font = "700 54px system-ui";
			ctx.fillText("Tailview synthetic capture", 72, 120);
			ctx.font = "500 30px ui-monospace, SFMono-Regular, Menlo, monospace";
			ctx.fillText(new Date().toLocaleTimeString(), 72, 176);
			for (let i = 0; i < 12; i += 1) {
				const x = 110 + i * 104 + Math.sin(t * 1.7 + i) * 38;
				const y = 320 + Math.cos(t * 1.3 + i * 0.4) * 96;
				ctx.fillStyle = `hsla(${(i * 27 + t * 48) % 360}, 78%, 62%, 0.86)`;
				ctx.fillRect(x, y, 74, 74);
			}
			requestAnimationFrame(draw);
		};
		draw();
		const stream = canvas.captureStream(60);
		return {
			stream,
			stop: () => {
				alive = false;
				for (const track of stream.getTracks()) track.stop();
			},
		};
	}, []);

	const ensureStream = useCallback(async () => {
		if (streamRef.current) return streamRef.current;
		setStatus("starting capture");
		if (captureMode === "synthetic") {
			const synthetic = startSynthetic();
			streamRef.current = synthetic.stream;
			if (videoRef.current) videoRef.current.srcObject = synthetic.stream;
			setStatus("synthetic capture active");
			return synthetic.stream;
		}

		const stream = await navigator.mediaDevices.getUserMedia({
			audio: false,
			video: {
				mandatory: {
					chromeMediaSource: "desktop",
					chromeMediaSourceId: sourceId,
					maxFrameRate: 60,
				},
			},
		} as MediaStreamConstraints);
		streamRef.current = stream;
		if (videoRef.current) videoRef.current.srcObject = stream;
		setStatus("screen capture active");
		return stream;
	}, [captureMode, sourceId, startSynthetic]);

	const stopAll = useCallback(() => {
		for (const record of peersRef.current.values()) {
			record.stop?.();
			record.pc?.close();
		}
		peersRef.current.clear();
		for (const track of streamRef.current?.getTracks() ?? []) track.stop();
		streamRef.current = null;
		setRunning(false);
		setStatus("stopped");
	}, []);

	const startWebRtc = useCallback(
		async (hello: ClientHello) => {
			const stream = await ensureStream();
			const pc = new RTCPeerConnection({ iceServers: [] });
			for (const track of stream.getTracks()) pc.addTrack(track, stream);
			pc.onicecandidate = (event) => {
				if (!event.candidate) return;
				window.tailview.sendHostMessage({
					type: "webrtc-signal",
					clientId: hello.clientId,
					payload: { kind: "ice", data: event.candidate.toJSON() },
				});
			};
			const offer = await pc.createOffer({
				offerToReceiveAudio: false,
				offerToReceiveVideo: false,
			});
			await pc.setLocalDescription(offer);
			peersRef.current.set(hello.clientId, { pc });
			window.tailview.sendHostMessage({
				type: "webrtc-signal",
				clientId: hello.clientId,
				payload: { kind: "offer", data: offer },
			});
		},
		[ensureStream],
	);

	const startFrameLoop = useCallback(
		async (hello: ClientHello) => {
			const stream = await ensureStream();
			const video = videoRef.current;
			const canvas = canvasRef.current;
			if (!video || !canvas) throw new Error("Frame loop surfaces missing");
			if (video.srcObject !== stream) video.srcObject = stream;
			await video.play().catch(() => undefined);
			await waitForVideoFrame(video);
			const ctx = canvas.getContext("2d", { alpha: false });
			if (!ctx) throw new Error("Canvas context missing");
			const scheduler = new AdaptiveFrameScheduler({
				startFps: 30,
				maxFps: 60,
			});
			let alive = true;
			let lastBytes = 0;

			const loop = async () => {
				if (!alive) return;
				const state = scheduler.snapshot();
				const width = Math.max(
					320,
					Math.round((video.videoWidth || 1440) * state.scale),
				);
				const height = Math.max(
					200,
					Math.round((video.videoHeight || 900) * state.scale),
				);
				canvas.width = width;
				canvas.height = height;
				const before = performance.now();
				ctx.drawImage(video, 0, 0, width, height);
				const blob = await blobFromCanvas(canvas, state.quality);
				const encodedAt = Date.now();
				const buffer = await blob.arrayBuffer();
				const encodeMs = performance.now() - before;
				const motionScore =
					lastBytes === 0
						? 0.5
						: Math.min(
								1,
								Math.abs(buffer.byteLength - lastBytes) /
									Math.max(buffer.byteLength, lastBytes),
							);
				lastBytes = buffer.byteLength;
				const frameId = frameIdRef.current;
				frameIdRef.current += 1;
				scheduler.recordFrame({
					encodeMs,
					bytes: buffer.byteLength,
					motionScore,
				});
				const header = {
					type: "frame" as const,
					frameId,
					transport: hello.transport,
					mime: "image/webp" as const,
					width,
					height,
					capturedAt: Math.round(performance.timeOrigin + before),
					encodedAt,
					quality: state.quality,
					scale: state.scale,
					motionScore,
				};
				if (hello.transport === "ws-binary") {
					window.tailview.sendHostBinary(
						hello.clientId,
						encodeBinaryFrame(header, buffer),
					);
				} else {
					window.tailview.sendHostMessage({
						...header,
						data: arrayBufferToBase64(buffer),
					});
				}
				emitMetric("capture", "encode_ms", encodeMs, "ms", {
					transport: hello.transport,
				});
				emitMetric("transport", "frame_bytes", buffer.byteLength, "bytes", {
					transport: hello.transport,
				});
				window.setTimeout(loop, scheduler.nextDelayMs());
			};

			peersRef.current.set(hello.clientId, {
				scheduler,
				stop: () => {
					alive = false;
				},
			});
			loop();
		},
		[ensureStream],
	);

	const handleClient = useCallback(
		async (message: ControlMessage) => {
			try {
				if (message.type === "client-hello") {
					if (peersRef.current.has(message.clientId)) return;
					setRunning(true);
					if (message.transport === "webrtc") await startWebRtc(message);
					else await startFrameLoop(message);
					setStatus(`${message.transport} client connected`);
					return;
				}
				if (message.type === "client-disconnected") {
					const record = peersRef.current.get(message.clientId);
					record?.stop?.();
					record?.pc?.close();
					peersRef.current.delete(message.clientId);
					setRunning(peersRef.current.size > 0);
					setStatus(peersRef.current.size > 0 ? "client disconnected" : "idle");
					return;
				}
				if (message.type === "webrtc-signal") {
					const signal = message as WebRtcSignal;
					const pc = peersRef.current.get(signal.clientId)?.pc;
					if (!pc) return;
					if (signal.payload.kind === "answer")
						await pc.setRemoteDescription(
							signal.payload.data as RTCSessionDescriptionInit,
						);
					if (signal.payload.kind === "ice")
						await pc.addIceCandidate(
							signal.payload.data as RTCIceCandidateInit,
						);
					return;
				}
				if (message.type === "frame-ack") {
					const ack = message as FrameAck;
					const record = peersRef.current.get(ack.clientId);
					record?.scheduler?.recordAck({
						rttMs: Math.max(0, Date.now() - ack.renderedAt),
						droppedFrames: 0,
					});
				}
			} catch (error) {
				setStatus(
					error instanceof Error ? error.message : "client handling failed",
				);
				emitMetric("host", "errors", 1, "count");
			}
		},
		[startFrameLoop, startWebRtc],
	);

	useEffect(() => {
		const offClientMessage = window.tailview.onClientMessage((message) => {
			handleClient(message);
		});
		window.tailview.rendererReady();
		return () => offClientMessage();
	}, [handleClient]);

	const toggleControl = useCallback(async () => {
		const state = await window.tailview.setControlEnabled(
			!host?.control.enabled,
		);
		setHost(state as HostState);
	}, [host?.control.enabled]);

	return (
		<main>
			<section className="topbar">
				<div>
					<h1>Tailview Host</h1>
					<p>{sessionUrl || "Starting private host server"}</p>
				</div>
				<div className="actions">
					<Button type="button" variant="secondary" onClick={refresh}>
						<RefreshCw size={16} />
						Refresh
					</Button>
					<Button type="button" onClick={toggleControl}>
						{host?.control.enabled ? (
							<ShieldOff size={16} />
						) : (
							<ShieldCheck size={16} />
						)}
						{host?.control.enabled ? "Disable Control" : "Enable Control"}
					</Button>
					<Button
						type="button"
						variant="danger"
						onClick={stopAll}
						disabled={!running}
					>
						<Square size={16} />
						Stop
					</Button>
				</div>
			</section>

			<section className="layout">
				<aside>
					<label htmlFor="capture-mode">
						Capture
						<Select
							id="capture-mode"
							value={captureMode}
							onChange={(event) =>
								setCaptureMode(
									event.target.value as "screen" | "window" | "synthetic",
								)
							}
						>
							<option value="synthetic">Synthetic</option>
							<option value="screen">Screen</option>
							<option value="window">Window</option>
						</Select>
					</label>

					<div className="source-list">
						{sources.map((source) => (
							<Button
								className={source.id === sourceId ? "source active" : "source"}
								key={source.id}
								type="button"
								variant="ghost"
								onClick={() => setSourceId(source.id)}
							>
								<img src={source.thumbnail} alt="" />
								<span>{source.name}</span>
							</Button>
						))}
					</div>
				</aside>

				<Panel className="preview">
					<video ref={videoRef} autoPlay muted playsInline />
					<canvas ref={canvasRef} hidden />
					<canvas ref={syntheticRef} hidden />
					<Badge
						className="status"
						variant={status === "stopped" ? "muted" : "warning"}
					>
						{status}
					</Badge>
				</Panel>

				<aside>
					<h2>Clients</h2>
					<ul className="clients">
						{(host?.clients ?? []).map((client) => (
							<li key={client.clientId}>
								<Badge>{client.transport}</Badge>
								<span>{client.clientId}</span>
							</li>
						))}
					</ul>
					<h2>Metrics</h2>
					<div className="metrics">
						{(host?.metrics ?? []).slice(0, 12).map((metric) => (
							<div className="metric" key={metric.name}>
								<span>{metric.name}</span>
								<strong>
									{Math.round(metric.latest * 100) / 100} {metric.unit}
								</strong>
							</div>
						))}
					</div>
				</aside>
			</section>
		</main>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
