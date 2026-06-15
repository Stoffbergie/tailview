import type {
	ClientHello,
	ControlMessage,
	FrameAck,
	InputEvent,
	PatchAck,
	PatchFrame,
	PatchRect,
	TransportKind,
	WebRtcSignal,
} from "@tailview/protocol";
import { createMetric } from "@tailview/telemetry";
import { AdaptiveFrameScheduler, encodeBinaryFrame } from "@tailview/transport";
import { Button, CircleStop, Copy, Monitor, RefreshCw } from "@tailview/ui";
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
	controlChannel?: RTCDataChannel;
	patchChannel?: RTCDataChannel;
	patchState?: PatchState;
	scheduler?: AdaptiveFrameScheduler;
	stop?: () => void;
};

type PatchState = {
	frameId: number;
	inFlight: number;
	previous?: ImageData;
};

const PATCH_TILE_SIZE = 192;
const PATCH_MAX_WIDTH = 1280;
const PATCH_MAX_BUFFERED_BYTES = 768_000;
const PATCH_MAX_IN_FLIGHT = 2;
const PATCH_KEYFRAME_INTERVAL = 90;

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

async function base64FromCanvas(
	canvas: HTMLCanvasElement,
	quality: number,
): Promise<string> {
	const blob = await blobFromCanvas(canvas, quality);
	return arrayBufferToBase64(await blob.arrayBuffer());
}

function frameSize(video: HTMLVideoElement): { width: number; height: number } {
	const sourceWidth = video.videoWidth || 1440;
	const sourceHeight = video.videoHeight || 900;
	const scale = Math.min(1, PATCH_MAX_WIDTH / sourceWidth);
	return {
		width: Math.max(320, Math.round(sourceWidth * scale)),
		height: Math.max(200, Math.round(sourceHeight * scale)),
	};
}

function tileChanged(
	current: ImageData,
	previous: ImageData | undefined,
	x: number,
	y: number,
	width: number,
	height: number,
): boolean {
	if (!previous) return true;
	if (
		previous.width !== current.width ||
		previous.height !== current.height ||
		previous.data.length !== current.data.length
	) {
		return true;
	}

	const stride = current.width * 4;
	const sampleStep = 12;
	let changedSamples = 0;
	let samples = 0;
	for (let row = y; row < y + height; row += sampleStep) {
		for (let column = x; column < x + width; column += sampleStep) {
			const index = row * stride + column * 4;
			const delta =
				Math.abs((current.data[index] ?? 0) - (previous.data[index] ?? 0)) +
				Math.abs(
					(current.data[index + 1] ?? 0) - (previous.data[index + 1] ?? 0),
				) +
				Math.abs(
					(current.data[index + 2] ?? 0) - (previous.data[index + 2] ?? 0),
				);
			samples += 1;
			if (delta > 42) changedSamples += 1;
			if (changedSamples >= 3) return true;
		}
	}
	return samples > 0 && changedSamples / samples > 0.08;
}

async function encodePatchRects(
	source: HTMLCanvasElement,
	rects: Array<{ x: number; y: number; width: number; height: number }>,
): Promise<PatchRect[]> {
	const tile = document.createElement("canvas");
	const ctx = tile.getContext("2d", { alpha: false });
	if (!ctx) return [];
	const encoded: PatchRect[] = [];
	for (const rect of rects) {
		tile.width = rect.width;
		tile.height = rect.height;
		ctx.drawImage(
			source,
			rect.x,
			rect.y,
			rect.width,
			rect.height,
			0,
			0,
			rect.width,
			rect.height,
		);
		encoded.push({
			...rect,
			mime: "image/webp",
			data: await base64FromCanvas(tile, 0.74),
		});
	}
	return encoded;
}

async function buildPatchFrame(
	video: HTMLVideoElement,
	canvas: HTMLCanvasElement,
	state: PatchState,
	forceKeyframe: boolean,
): Promise<{ frame: PatchFrame | null; snapshot: ImageData }> {
	const ctx = canvas.getContext("2d", { alpha: false });
	if (!ctx) throw new Error("Patch canvas context missing");
	const size = frameSize(video);
	canvas.width = size.width;
	canvas.height = size.height;
	ctx.drawImage(video, 0, 0, size.width, size.height);
	const snapshot = ctx.getImageData(0, 0, size.width, size.height);
	const rects =
		forceKeyframe || !state.previous
			? [{ x: 0, y: 0, width: size.width, height: size.height }]
			: [];

	if (rects.length === 0) {
		for (let y = 0; y < size.height; y += PATCH_TILE_SIZE) {
			for (let x = 0; x < size.width; x += PATCH_TILE_SIZE) {
				const width = Math.min(PATCH_TILE_SIZE, size.width - x);
				const height = Math.min(PATCH_TILE_SIZE, size.height - y);
				if (tileChanged(snapshot, state.previous, x, y, width, height)) {
					rects.push({ x, y, width, height });
				}
			}
		}
	}

	if (rects.length === 0) return { frame: null, snapshot };
	const encoded = await encodePatchRects(canvas, rects);
	if (encoded.length === 0) return { frame: null, snapshot };
	return {
		frame: {
			type: "patch-frame",
			frameId: state.frameId,
			width: size.width,
			height: size.height,
			capturedAt: Date.now(),
			keyframe: forceKeyframe,
			rects: encoded,
		},
		snapshot,
	};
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
	const [, setStatus] = useState("warming preview");
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const peersRef = useRef(new Map<string, PeerRecord>());
	const nativeCaptureActiveRef = useRef(false);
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
	}, []);

	const endSession = useCallback(() => {
		stopPeers();
		setStatus(
			selectedSource ? "screen preview active" : "screen source missing",
		);
	}, [selectedSource, stopPeers]);

	const startPatchLoop = useCallback(
		(clientId: string, channel: RTCDataChannel, patchState: PatchState) => {
			let alive = true;

			const loop = async () => {
				if (!alive) return;
				const video = videoRef.current;
				const canvas = canvasRef.current;
				if (nativeCaptureActiveRef.current) {
					window.setTimeout(loop, 100);
					return;
				}
				if (!video || !canvas || channel.readyState !== "open") {
					window.setTimeout(loop, 50);
					return;
				}
				if (
					channel.bufferedAmount > PATCH_MAX_BUFFERED_BYTES ||
					patchState.inFlight >= PATCH_MAX_IN_FLIGHT
				) {
					emitMetric("transport", "patch_backpressure_skips", 1, "count", {
						clientId,
					});
					window.setTimeout(loop, 24);
					return;
				}

				try {
					await waitForVideoFrame(video);
					const forceKeyframe =
						!patchState.previous ||
						patchState.frameId % PATCH_KEYFRAME_INTERVAL === 0;
					const { frame, snapshot } = await buildPatchFrame(
						video,
						canvas,
						patchState,
						forceKeyframe,
					);
					if (
						frame &&
						channel.readyState === "open" &&
						channel.bufferedAmount <= PATCH_MAX_BUFFERED_BYTES
					) {
						channel.send(JSON.stringify(frame));
						patchState.previous = snapshot;
						patchState.frameId += 1;
						patchState.inFlight += 1;
						window.setTimeout(() => {
							patchState.inFlight = Math.max(0, patchState.inFlight - 1);
						}, 700);
						emitMetric(
							"transport",
							"patch_rects",
							frame.rects.length,
							"count",
							{
								clientId,
								keyframe: String(frame.keyframe),
							},
						);
					} else if (!frame) {
						patchState.previous = snapshot;
					}
				} catch (error) {
					setStatus(
						error instanceof Error ? error.message : "patch loop failed",
					);
					emitMetric("capture", "patch_errors", 1, "count", { clientId });
				}
				window.setTimeout(loop, 24);
			};

			loop();
			return () => {
				alive = false;
			};
		},
		[],
	);

	const sendPatchFrame = useCallback(
		(
			clientId: string,
			channel: RTCDataChannel,
			patchState: PatchState,
			frame: PatchFrame,
		) => {
			if (channel.readyState !== "open") return;
			if (
				channel.bufferedAmount > PATCH_MAX_BUFFERED_BYTES ||
				patchState.inFlight >= PATCH_MAX_IN_FLIGHT
			) {
				emitMetric("transport", "patch_backpressure_skips", 1, "count", {
					clientId,
				});
				return;
			}
			channel.send(JSON.stringify(frame));
			patchState.frameId = Math.max(patchState.frameId, frame.frameId + 1);
			patchState.inFlight += 1;
			window.setTimeout(() => {
				patchState.inFlight = Math.max(0, patchState.inFlight - 1);
			}, 700);
		},
		[],
	);

	useEffect(() => {
		return window.tailview.onNativePatchFrame((frame) => {
			nativeCaptureActiveRef.current = true;
			for (const [clientId, record] of peersRef.current) {
				if (!record.patchChannel || !record.patchState) continue;
				sendPatchFrame(clientId, record.patchChannel, record.patchState, frame);
			}
		});
	}, [sendPatchFrame]);

	const startWebRtc = useCallback(
		async (hello: ClientHello) => {
			const stream = await ensureStream();
			const pc = new RTCPeerConnection({ iceServers: [] });
			const patchState: PatchState = {
				frameId: 0,
				inFlight: 0,
			};
			const controlChannel = pc.createDataChannel("tailview-control", {
				ordered: true,
			});
			const patchChannel = pc.createDataChannel("tailview-patches", {
				ordered: false,
				maxRetransmits: 0,
			});
			controlChannel.onmessage = (event) => {
				try {
					const message = JSON.parse(String(event.data)) as
						| PatchAck
						| { type: "input"; event: InputEvent };
					if (message.type === "patch-ack") {
						patchState.inFlight = Math.max(0, patchState.inFlight - 1);
						return;
					}
					if (message.type === "input") {
						window.tailview.injectInput(message.event);
					}
				} catch {
					emitMetric("transport", "bad_data_channel_messages", 1, "count", {
						clientId: hello.clientId,
					});
				}
			};
			patchChannel.onopen = () => {
				const stop = startPatchLoop(hello.clientId, patchChannel, patchState);
				const current = peersRef.current.get(hello.clientId);
				if (current) current.stop = stop;
			};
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
			peersRef.current.set(hello.clientId, {
				pc,
				controlChannel,
				patchChannel,
				patchState,
			});
			window.tailview.sendHostMessage({
				type: "webrtc-signal",
				clientId: hello.clientId,
				payload: { kind: "offer", data: offer },
			});
		},
		[ensureStream, startPatchLoop],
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

	return (
		<main className="h-screen bg-background text-foreground">
			<section className="relative h-full overflow-hidden bg-black">
				<video
					ref={videoRef}
					className="h-full w-full bg-black object-contain"
					autoPlay
					muted
					playsInline
				/>
				<div
					className="absolute right-3 top-3 z-20 inline-flex items-center gap-1 rounded-md border border-border bg-background/75 p-1 backdrop-blur"
					role="toolbar"
					aria-label="Stream controls"
				>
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
						variant="toolbar"
						size="icon"
						onClick={copySessionUrl}
						disabled={!sessionUrl}
						aria-label="Copy session link"
						title="Copy session link"
					>
						<Copy size={14} />
					</Button>
					<Button
						type="button"
						variant="toolbar"
						size="icon"
						onClick={endSession}
						disabled={clients.length === 0}
						aria-label="End stream"
						title="End stream"
						className="text-red-300 hover:text-red-200"
					>
						<CircleStop size={14} />
					</Button>
				</div>
				{!selectedSource ? (
					<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background text-center">
						<Monitor size={24} className="text-muted-foreground" />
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
			</section>

			<canvas ref={canvasRef} hidden />
		</main>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
