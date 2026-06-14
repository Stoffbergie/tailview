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
	Activity,
	AppWindow,
	Badge,
	Button,
	CircleStop,
	Copy,
	Gauge,
	Monitor,
	MousePointer2,
	Panel,
	Play,
	Radio,
	RefreshCw,
	Settings,
	ShieldCheck,
	ShieldOff,
	Wifi,
	Zap,
} from "@tailview/ui";
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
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

type CaptureMode = "screen" | "window" | "synthetic";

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

function sourceMode(source: Source): Exclude<CaptureMode, "synthetic"> {
	return source.id.startsWith("window:") ? "window" : "screen";
}

function captureLabel(mode: CaptureMode): string {
	if (mode === "synthetic") return "Synthetic";
	if (mode === "window") return "Window";
	return "Screen";
}

function formatBytes(value = 0): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)} MB`;
	if (value >= 1_000) return `${Math.round(value / 1_000)} KB`;
	return `${Math.round(value)} B`;
}

function metricValue(
	metrics: HostState["metrics"] | undefined,
	name: string,
): number {
	return metrics?.find((metric) => metric.name === name)?.latest ?? 0;
}

function metricAverage(
	metrics: HostState["metrics"] | undefined,
	name: string,
): number {
	return metrics?.find((metric) => metric.name === name)?.avg ?? 0;
}

function App() {
	const [host, setHost] = useState<HostState | null>(null);
	const [sources, setSources] = useState<Source[]>([]);
	const [sourceId, setSourceId] = useState("");
	const [captureMode, setCaptureMode] = useState<CaptureMode>("screen");
	const [previewEnabled, setPreviewEnabled] = useState(true);
	const [running, setRunning] = useState(false);
	const [status, setStatus] = useState("warming preview");
	const [latencySamples, setLatencySamples] = useState<
		Array<{ id: number; value: number }>
	>([]);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const syntheticRef = useRef<HTMLCanvasElement | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const syntheticStopRef = useRef<(() => void) | null>(null);
	const peersRef = useRef(new Map<string, PeerRecord>());
	const frameIdRef = useRef(0);

	const sessionUrl = useMemo(
		() =>
			host?.hostUrl ? `${host.hostUrl.replace(/^http/, "ws")}/session` : "",
		[host?.hostUrl],
	);

	const selectedSource = useMemo(
		() => sources.find((source) => source.id === sourceId) ?? null,
		[sources, sourceId],
	);

	const modeSources = useMemo(() => {
		if (captureMode === "synthetic") return sources;
		return sources.filter((source) => sourceMode(source) === captureMode);
	}, [captureMode, sources]);

	const stageStyle = useMemo(
		() =>
			selectedSource?.thumbnail
				? ({
						"--source-preview": `url(${selectedSource.thumbnail})`,
					} as CSSProperties)
				: undefined,
		[selectedSource?.thumbnail],
	);

	const refresh = useCallback(async () => {
		const state = await window.tailview.getHostState();
		setHost(state as HostState);
		try {
			const nextSources = (await window.tailview.listSources()) as Source[];
			setSources(nextSources);
			if (nextSources.length === 0) {
				setCaptureMode("synthetic");
				return;
			}
			const firstSource = nextSources[0];
			if (!firstSource) return;
			setSourceId((current) =>
				nextSources.some((source) => source.id === current)
					? current
					: firstSource.id,
			);
		} catch {
			setSources([]);
			setCaptureMode("synthetic");
			emitMetric("capture", "source_list_errors", 1, "count");
		}
	}, []);

	useEffect(() => {
		refresh();
		const offState = window.tailview.onHostState((state) =>
			setHost(state as HostState),
		);
		return () => offState();
	}, [refresh]);

	useEffect(() => {
		if (captureMode === "synthetic" || modeSources.length === 0) return;
		const firstSource = modeSources[0];
		if (!firstSource) return;
		if (!modeSources.some((source) => source.id === sourceId))
			setSourceId(firstSource.id);
	}, [captureMode, modeSources, sourceId]);

	const startSynthetic = useCallback(() => {
		const canvas = syntheticRef.current;
		if (!canvas) throw new Error("Synthetic canvas missing");
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Synthetic context missing");
		canvas.width = 1920;
		canvas.height = 1080;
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
			gradient.addColorStop(0, "#161616");
			gradient.addColorStop(0.5, "#1d2f36");
			gradient.addColorStop(1, "#5a5233");
			ctx.fillStyle = gradient;
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.strokeStyle = "rgba(255,255,255,0.72)";
			ctx.lineWidth = 3;
			ctx.strokeRect(210, 150, 1500, 780);
			ctx.fillStyle = "rgba(255,255,255,0.92)";
			ctx.font = "700 70px system-ui";
			ctx.fillText("Tailview preview", 290, 280);
			ctx.font = "500 36px ui-monospace, SFMono-Regular, Menlo, monospace";
			ctx.fillText(new Date().toLocaleTimeString(), 292, 342);
			for (let i = 0; i < 14; i += 1) {
				const x = 360 + i * 86 + Math.sin(t * 1.7 + i) * 44;
				const y = 620 + Math.cos(t * 1.1 + i * 0.35) * 90;
				ctx.fillStyle = `hsla(${(i * 25 + t * 42) % 360}, 76%, 62%, 0.88)`;
				ctx.fillRect(x, y, 54, 54);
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

	const stopStream = useCallback(() => {
		syntheticStopRef.current?.();
		syntheticStopRef.current = null;
		for (const track of streamRef.current?.getTracks() ?? []) track.stop();
		streamRef.current = null;
		if (videoRef.current) {
			videoRef.current.pause();
			videoRef.current.srcObject = null;
		}
	}, []);

	const ensureStream = useCallback(async () => {
		if (streamRef.current) return streamRef.current;
		setStatus("starting capture");
		let stream: MediaStream;
		if (captureMode === "synthetic") {
			const synthetic = startSynthetic();
			stream = synthetic.stream;
			syntheticStopRef.current = synthetic.stop;
		} else {
			if (!sourceId) throw new Error("Pick a source");
			stream = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: {
					mandatory: {
						chromeMediaSource: "desktop",
						chromeMediaSourceId: sourceId,
						maxFrameRate: 60,
					},
				},
			} as MediaStreamConstraints);
		}
		streamRef.current = stream;
		if (videoRef.current) {
			videoRef.current.srcObject = stream;
			await videoRef.current.play().catch(() => undefined);
		}
		setStatus(`${captureLabel(captureMode)} preview active`);
		return stream;
	}, [captureMode, sourceId, startSynthetic]);

	useEffect(() => {
		if (!previewEnabled) return;
		if (captureMode !== "synthetic" && !sourceId) {
			setStatus("pick a source");
			return;
		}
		let alive = true;
		stopStream();
		const run = async () => {
			try {
				await ensureStream();
				if (videoRef.current) await waitForVideoFrame(videoRef.current);
				if (alive) setStatus(`${captureLabel(captureMode)} preview active`);
			} catch (error) {
				if (!alive) return;
				setStatus(error instanceof Error ? error.message : "preview failed");
				emitMetric("capture", "preview_errors", 1, "count");
			}
		};
		run();
		return () => {
			alive = false;
			stopStream();
		};
	}, [captureMode, ensureStream, previewEnabled, sourceId, stopStream]);

	const stopPeers = useCallback(() => {
		for (const record of peersRef.current.values()) {
			record.stop?.();
			record.pc?.close();
		}
		peersRef.current.clear();
		setRunning(false);
	}, []);

	const endSession = useCallback(() => {
		stopPeers();
		setStatus(`${captureLabel(captureMode)} preview active`);
	}, [captureMode, stopPeers]);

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
					setPreviewEnabled(true);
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
					setStatus(
						peersRef.current.size > 0
							? "client disconnected"
							: `${captureLabel(captureMode)} preview active`,
					);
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
		[captureMode, startFrameLoop, startWebRtc],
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

	const togglePreview = useCallback(() => {
		if (previewEnabled) {
			stopStream();
			setPreviewEnabled(false);
			setStatus("preview paused");
			return;
		}
		setPreviewEnabled(true);
		setStatus("warming preview");
	}, [previewEnabled, stopStream]);

	const copySessionUrl = useCallback(async () => {
		if (!sessionUrl) return;
		await navigator.clipboard?.writeText(sessionUrl);
		setStatus("session URL copied");
	}, [sessionUrl]);

	const chooseMode = useCallback((mode: CaptureMode) => {
		setCaptureMode(mode);
		setPreviewEnabled(true);
		setStatus("warming preview");
	}, []);

	const chooseSource = useCallback((source: Source) => {
		setSourceId(source.id);
		setCaptureMode(sourceMode(source));
		setPreviewEnabled(true);
		setStatus("switching source");
	}, []);

	const clients = host?.clients ?? [];
	const encodeMs = metricValue(host?.metrics, "capture.encode_ms");
	const encodeAvg = metricAverage(host?.metrics, "capture.encode_ms");
	const frameBytes = metricValue(host?.metrics, "transport.frame_bytes");
	const sourceCount = sources.length;
	const hasLatencySamples = latencySamples.some((sample) => sample.value > 0);
	const graphSamples = hasLatencySamples
		? latencySamples
		: [3, 5, 4, 7, 6, 8, 5, 9, 6, 5, 7, 10, 8, 6, 9, 7, 11, 8, 6, 7].map(
				(value, index) => ({ id: -index - 1, value }),
			);
	const graphPeak = Math.max(12, ...graphSamples.map((sample) => sample.value));

	useEffect(() => {
		setLatencySamples((samples) => [
			...samples.slice(-31),
			{ id: performance.now(), value: encodeMs },
		]);
	}, [encodeMs]);

	return (
		<main className="host-shell">
			<section className="chrome-bar">
				<div className="brand-block">
					<div className="brand-glyph" aria-hidden="true">
						<Monitor size={15} />
					</div>
					<div>
						<h1>Tailview</h1>
						<p>{sessionUrl || "Starting private host server"}</p>
					</div>
				</div>
				<div className="chrome-actions">
					<Badge
						variant={previewEnabled ? "default" : "muted"}
						size="chip"
						className="live-chip"
					>
						<Radio size={12} />
						{previewEnabled ? "Live" : "Paused"}
					</Badge>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="icon-action"
						onClick={refresh}
						aria-label="Refresh sources"
						title="Refresh sources"
					>
						<RefreshCw size={15} />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="icon-action"
						onClick={copySessionUrl}
						aria-label="Copy session URL"
						title="Copy session URL"
					>
						<Copy size={15} />
					</Button>
					<Button
						type="button"
						variant={host?.control.enabled ? "danger" : "ghost"}
						size="icon"
						className="icon-action"
						onClick={toggleControl}
						aria-pressed={Boolean(host?.control.enabled)}
						aria-label={
							host?.control.enabled
								? "Disarm remote control"
								: "Arm remote control"
						}
						title={
							host?.control.enabled
								? "Remote control armed"
								: "Remote control locked"
						}
					>
						{host?.control.enabled ? (
							<ShieldOff size={15} />
						) : (
							<ShieldCheck size={15} />
						)}
					</Button>
					<Button
						type="button"
						variant="danger"
						size="icon"
						className="icon-action end-action"
						onClick={endSession}
						disabled={clients.length === 0}
						aria-label="End session"
						title="End session"
					>
						<CircleStop size={15} />
					</Button>
				</div>
			</section>

			<section className="studio">
				<aside className="source-rail">
					<div className="rail-head">
						<span>Sources</span>
						<Badge variant="muted" size="chip">
							{sourceCount}
						</Badge>
					</div>
					<div
						className="mode-segment"
						role="tablist"
						aria-label="Capture mode"
					>
						<Button
							type="button"
							variant={captureMode === "screen" ? "default" : "toolbar"}
							size="segment"
							role="tab"
							aria-selected={captureMode === "screen"}
							aria-label="Screen capture"
							title="Screen"
							onClick={() => chooseMode("screen")}
						>
							<Monitor size={14} />
							<span>Screen</span>
						</Button>
						<Button
							type="button"
							variant={captureMode === "window" ? "default" : "toolbar"}
							size="segment"
							role="tab"
							aria-selected={captureMode === "window"}
							aria-label="Window capture"
							title="Window"
							onClick={() => chooseMode("window")}
						>
							<AppWindow size={14} />
							<span>Window</span>
						</Button>
						<Button
							type="button"
							variant={captureMode === "synthetic" ? "default" : "toolbar"}
							size="segment"
							role="tab"
							aria-selected={captureMode === "synthetic"}
							aria-label="Test pattern"
							title="Test"
							onClick={() => chooseMode("synthetic")}
						>
							<Zap size={14} />
							<span>Test</span>
						</Button>
					</div>
					<div className="source-list">
						{captureMode === "synthetic" ? (
							<button type="button" className="source active">
								<div className="source-thumb synthetic-thumb">
									<Zap size={18} />
								</div>
								<span className="source-label">Synthetic motion</span>
								<Badge variant="warning" size="chip">
									Test
								</Badge>
							</button>
						) : null}
						{captureMode !== "synthetic" && modeSources.length === 0 ? (
							<div className="empty-sources">
								<Settings size={15} />
								<span>Grant Screen Recording, then refresh.</span>
							</div>
						) : null}
						{captureMode !== "synthetic"
							? modeSources.map((source) => (
									<button
										className={
											source.id === sourceId ? "source active" : "source"
										}
										key={source.id}
										type="button"
										title={source.name}
										onClick={() => chooseSource(source)}
									>
										<img
											className="source-thumb"
											src={source.thumbnail}
											alt=""
										/>
										<span className="source-label">{source.name}</span>
										<Badge variant="muted" size="chip">
											{captureLabel(sourceMode(source))}
										</Badge>
									</button>
								))
							: null}
					</div>
					<div className="rail-foot">
						<span className="rail-foot-label">
							<Wifi size={12} />
							Viewers
						</span>
						<div className="viewer-list">
							{clients.length === 0 ? (
								<span>Waiting for phone</span>
							) : (
								clients.map((client) => (
									<span key={client.clientId}>{client.transport}</span>
								))
							)}
						</div>
					</div>
				</aside>

				<Panel className="stage-panel" style={stageStyle}>
					<div className="stage-glow" />
					<div className="stage-topline">
						<Badge variant={running ? "warning" : "default"}>
							<Activity size={13} />
							{running ? "Streaming" : "Ready"}
						</Badge>
						<span>{selectedSource?.name ?? captureLabel(captureMode)}</span>
					</div>

					<div className="preview-frame">
						<video ref={videoRef} autoPlay muted playsInline />
						{!previewEnabled ? (
							<div className="preview-empty">
								<Play size={30} />
								<span>Preview paused</span>
							</div>
						) : null}
						{previewEnabled &&
						captureMode !== "synthetic" &&
						!selectedSource ? (
							<div className="preview-empty">
								<Monitor size={30} />
								<span>Pick a source</span>
							</div>
						) : null}
					</div>

					<div className="session-control">
						<div className="session-actions">
							<Button
								type="button"
								size="sm"
								variant={previewEnabled ? "toolbar" : "default"}
								onClick={togglePreview}
								aria-label={previewEnabled ? "Pause preview" : "Start preview"}
								title={previewEnabled ? "Pause preview" : "Start preview"}
							>
								{previewEnabled ? <CircleStop size={16} /> : <Play size={16} />}
								<span>{previewEnabled ? "Pause" : "Start"}</span>
							</Button>
							<Button
								type="button"
								size="sm"
								variant={host?.control.enabled ? "danger" : "toolbar"}
								onClick={toggleControl}
								aria-pressed={Boolean(host?.control.enabled)}
								aria-label={
									host?.control.enabled
										? "Disable remote control"
										: "Enable remote control"
								}
								title={
									host?.control.enabled
										? "Remote control enabled"
										: "Remote control disabled"
								}
							>
								<MousePointer2 size={16} />
								<span>
									{host?.control.enabled ? "Control armed" : "Control locked"}
								</span>
							</Button>
							<Button
								type="button"
								size="sm"
								variant="toolbar"
								onClick={copySessionUrl}
								aria-label="Copy session URL"
								title="Copy session URL"
							>
								<Copy size={15} />
								<span>Copy link</span>
							</Button>
						</div>
						<span className="tool-divider" aria-hidden="true" />
						<div className="telemetry-dock">
							<div
								className="mini-graph"
								role="img"
								aria-label="Encode latency graph"
							>
								{graphSamples.slice(-18).map((sample) => (
									<span
										className="latency-bar"
										key={sample.id}
										style={
											{
												"--bar-height": `${Math.max(
													12,
													Math.round((sample.value / graphPeak) * 100),
												)}%`,
											} as CSSProperties
										}
									/>
								))}
							</div>
							<Badge variant={running ? "warning" : "default"} size="chip">
								{running ? "Streaming" : "Ready"}
							</Badge>
							<span className="telemetry-status" title={status}>
								{status}
							</span>
							<span>
								<Gauge size={12} />
								{encodeMs ? `${encodeMs.toFixed(1)}ms` : "idle"}
							</span>
							<span>
								{encodeAvg ? `${encodeAvg.toFixed(1)} avg` : "no avg"}
							</span>
							<span>
								<Wifi size={12} />
								{clients.length}
							</span>
							<span>{formatBytes(frameBytes)}</span>
						</div>
						<Button
							type="button"
							variant="danger"
							size="sm"
							onClick={endSession}
							disabled={clients.length === 0}
						>
							<CircleStop size={15} />
							<span>End session</span>
						</Button>
					</div>
					<canvas ref={canvasRef} hidden />
					<canvas ref={syntheticRef} hidden />
				</Panel>
			</section>
		</main>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
