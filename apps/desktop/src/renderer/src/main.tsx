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
	CircleStop,
	Copy,
	Gauge,
	Monitor,
	Panel,
	Radio,
	RefreshCw,
	Wifi,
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
	const [running, setRunning] = useState(false);
	const [status, setStatus] = useState("warming preview");
	const [latencySamples, setLatencySamples] = useState<
		Array<{ id: number; value: number }>
	>([]);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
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

	const refresh = useCallback(async () => {
		const state = await window.tailview.getHostState();
		setHost(state as HostState);
		try {
			const allSources = (await window.tailview.listSources()) as Source[];
			const nextSources = allSources.filter(
				(source) => !source.id.startsWith("window:"),
			);
			setSources(nextSources);
			if (nextSources.length === 0) {
				setSourceId("");
				setStatus("grant Screen Recording, then refresh");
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
			setSourceId("");
			setStatus("screen source lookup failed");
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

	const stopStream = useCallback(() => {
		for (const track of streamRef.current?.getTracks() ?? []) track.stop();
		streamRef.current = null;
		if (videoRef.current) {
			videoRef.current.pause();
			videoRef.current.srcObject = null;
		}
	}, []);

	const ensureStream = useCallback(async () => {
		if (streamRef.current) return streamRef.current;
		if (!selectedSource)
			throw new Error("Grant Screen Recording, then refresh");
		setStatus("starting screen capture");
		const stream = await navigator.mediaDevices.getUserMedia({
			audio: false,
			video: {
				mandatory: {
					chromeMediaSource: "desktop",
					chromeMediaSourceId: selectedSource.id,
					maxFrameRate: 60,
				},
			},
		} as MediaStreamConstraints);
		streamRef.current = stream;
		if (videoRef.current) {
			videoRef.current.srcObject = stream;
			await videoRef.current.play().catch(() => undefined);
		}
		setStatus("screen preview active");
		return stream;
	}, [selectedSource]);

	useEffect(() => {
		if (!selectedSource) {
			setStatus("grant Screen Recording, then refresh");
			return;
		}
		let alive = true;
		stopStream();
		const run = async () => {
			try {
				await ensureStream();
				if (videoRef.current) await waitForVideoFrame(videoRef.current);
				if (alive) setStatus("screen preview active");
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
	}, [ensureStream, selectedSource, stopStream]);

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
		setStatus(
			selectedSource ? "screen preview active" : "screen source missing",
		);
	}, [selectedSource, stopPeers]);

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
					setStatus(
						peersRef.current.size > 0
							? "client disconnected"
							: "screen preview active",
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
		[startFrameLoop, startWebRtc],
	);

	useEffect(() => {
		const offClientMessage = window.tailview.onClientMessage((message) => {
			handleClient(message);
		});
		window.tailview.rendererReady();
		return () => offClientMessage();
	}, [handleClient]);

	const copySessionUrl = useCallback(async () => {
		if (!sessionUrl) return;
		await navigator.clipboard?.writeText(sessionUrl);
		setStatus("session URL copied");
	}, [sessionUrl]);

	const clients = host?.clients ?? [];
	const encodeMs = metricValue(host?.metrics, "capture.encode_ms");
	const encodeAvg = metricAverage(host?.metrics, "capture.encode_ms");
	const frameBytes = metricValue(host?.metrics, "transport.frame_bytes");
	const hasLatencySamples = latencySamples.some((sample) => sample.value > 0);
	const graphSamples = hasLatencySamples
		? latencySamples
		: [3, 5, 4, 7, 6, 8, 5, 9, 6, 5, 7, 10, 8, 6, 9, 7, 11, 8, 6, 7].map(
				(value, index) => ({ id: -index - 1, value }),
			);
	const graphPeak = Math.max(12, ...graphSamples.map((sample) => sample.value));
	const graphPoints = graphSamples
		.slice(-18)
		.map((sample, index, samples) => {
			const x = samples.length === 1 ? 72 : (index / (samples.length - 1)) * 72;
			const y = 24 - Math.max(3, (sample.value / graphPeak) * 21);
			return `${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(" ");

	useEffect(() => {
		setLatencySamples((samples) => [
			...samples.slice(-31),
			{ id: performance.now(), value: encodeMs },
		]);
	}, [encodeMs]);

	return (
		<main className="h-screen bg-background p-3 text-foreground">
			<Panel className="grid h-full grid-rows-[48px_minmax(0,1fr)_44px] overflow-hidden rounded-lg border border-border bg-background shadow-[0_26px_90px_rgba(0,0,0,0.54)]">
				<header className="relative z-10 flex items-center justify-center border-b border-border bg-background/95 px-3">
					<div className="inline-flex h-8 max-w-full items-center gap-1 rounded-md border border-border bg-card/95 p-1 shadow-[0_16px_40px_rgba(0,0,0,0.42)]">
						<Badge variant={running ? "warning" : "default"} size="chip">
							<Radio size={12} />
							{running ? "Streaming" : "Ready"}
						</Badge>
						<Button
							type="button"
							variant="toolbar"
							size="icon"
							onClick={refresh}
							aria-label="Refresh screen source"
							title="Refresh screen source"
						>
							<RefreshCw size={14} />
						</Button>
						<Button
							type="button"
							variant="secondary"
							size="sm"
							onClick={copySessionUrl}
							disabled={!sessionUrl}
						>
							<Copy size={13} />
							Link
						</Button>
						<Button
							type="button"
							variant="danger"
							size="sm"
							onClick={endSession}
							disabled={clients.length === 0}
						>
							<CircleStop size={13} />
							End
						</Button>
					</div>
				</header>

				<section className="relative min-h-0 bg-background">
					<div className="absolute inset-0 flex items-center justify-center p-4 sm:p-6">
						<div className="relative h-full w-full max-w-[calc(100vh*1.78)] overflow-hidden rounded-sm border border-white/15 bg-black shadow-[0_22px_80px_rgba(0,0,0,0.52)]">
							<video
								ref={videoRef}
								className="h-full w-full bg-black object-contain"
								autoPlay
								muted
								playsInline
							/>
							{!selectedSource ? (
								<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background/92 text-center">
									<div className="flex size-12 items-center justify-center rounded-full border border-border bg-card text-muted-foreground">
										<Monitor size={22} />
									</div>
									<div className="grid gap-1">
										<strong className="text-sm font-medium text-foreground">
											Screen access needed
										</strong>
										<span className="max-w-72 text-xs text-muted-foreground">
											Grant Screen Recording, then refresh.
										</span>
									</div>
								</div>
							) : null}
						</div>
					</div>
				</section>

				<footer className="relative z-10 flex min-w-0 items-center justify-between gap-3 border-t border-border bg-background/95 px-3 text-xs text-muted-foreground">
					<div className="flex min-w-0 items-center gap-3">
						<span className="font-medium text-foreground">Screen</span>
						<span>Auto</span>
						<span>60 FPS</span>
						<span className="hidden truncate sm:inline">{status}</span>
					</div>
					<div className="flex shrink-0 items-center gap-3">
						<svg
							className="h-6 w-20 text-emerald-300"
							viewBox="0 0 72 24"
							role="img"
							aria-label="Encode latency graph"
						>
							<polyline
								points={graphPoints}
								fill="none"
								stroke="currentColor"
								strokeLinecap="round"
								strokeLinejoin="round"
								strokeWidth="2"
							/>
						</svg>
						<span className="hidden items-center gap-1 sm:inline-flex">
							<Gauge size={12} />
							{encodeMs ? `${encodeMs.toFixed(1)}ms` : "idle"}
						</span>
						<span className="hidden sm:inline">
							{encodeAvg ? `${encodeAvg.toFixed(1)} avg` : "no avg"}
						</span>
						<span className="inline-flex items-center gap-1">
							<Wifi size={12} />
							{clients.length}
						</span>
						<span>{formatBytes(frameBytes)}</span>
					</div>
				</footer>

				<canvas ref={canvasRef} hidden />
			</Panel>
		</main>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
