import {
	type ClientHello,
	type ControlMessage,
	type FrameAck,
	type InputEvent,
	type TransportKind,
	type WebRtcQualityPreference,
	WebRtcQualityPreferenceMessageSchema,
	type WebRtcSignal,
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
	scheduler?: AdaptiveFrameScheduler;
	setQualityPreference?: (mode: WebRtcQualityPreference) => void;
	stop?: () => void;
};

type WebRtcPreferenceState = {
	current: WebRtcQualityPreference | null;
	appliedProfileIndex: number;
};

type WebRtcQualityProfile = {
	name: string;
	maxBitrate: number;
	maxFramerate: number;
	scaleResolutionDownBy: number;
};

type SenderStatsSnapshot = {
	at: number;
	bytesSent: number;
	framesEncoded: number;
	packetsSent: number;
	packetsLost: number;
	totalEncodeTime: number;
	roundTripTime: number;
	qualityLimitationReason: string;
};

type SenderStatsSample = {
	bitrate: number;
	encodeMs: number;
	framesEncoded: number;
	lossRatio: number;
	rttMs: number;
	qualityLimitationReason: string;
};

const WEBRTC_QUALITY_PROFILES: WebRtcQualityProfile[] = [
	{
		name: "native",
		maxBitrate: 14_000_000,
		maxFramerate: 60,
		scaleResolutionDownBy: 1,
	},
	{
		name: "balanced",
		maxBitrate: 8_000_000,
		maxFramerate: 60,
		scaleResolutionDownBy: 1,
	},
	{
		name: "quick",
		maxBitrate: 4_500_000,
		maxFramerate: 50,
		scaleResolutionDownBy: 1,
	},
	{
		name: "rescue",
		maxBitrate: 2_200_000,
		maxFramerate: 30,
		scaleResolutionDownBy: 1,
	},
];

const DEFAULT_WEBRTC_PROFILE_INDEX = 1;
const WEBRTC_MANUAL_PROFILE_INDEX: Record<WebRtcQualityPreference, number> = {
	quality: 0,
	performance: 2,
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

function numberStat(
	stats: Record<string, unknown> | null,
	key: string,
	fallback = 0,
): number {
	const value = stats?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringStat(
	stats: Record<string, unknown> | null,
	key: string,
	fallback = "",
): string {
	const value = stats?.[key];
	return typeof value === "string" ? value : fallback;
}

function encodingForProfile(
	profile: WebRtcQualityProfile,
): RTCRtpEncodingParameters {
	return {
		maxBitrate: profile.maxBitrate,
		maxFramerate: profile.maxFramerate,
		scaleResolutionDownBy: profile.scaleResolutionDownBy,
	};
}

async function applyWebRtcProfile(
	sender: RTCRtpSender,
	profile: WebRtcQualityProfile,
): Promise<void> {
	const parameters = sender.getParameters();
	parameters.degradationPreference = "maintain-framerate";
	const [currentEncoding] = parameters.encodings ?? [];
	parameters.encodings = [
		{
			...currentEncoding,
			...encodingForProfile(profile),
		},
	];
	await sender.setParameters(parameters);
}

function profileIndexForPreference(mode: WebRtcQualityPreference): number {
	return WEBRTC_MANUAL_PROFILE_INDEX[mode] ?? DEFAULT_WEBRTC_PROFILE_INDEX;
}

function codecScore(
	codec: { mimeType: string },
	h264HardwareFriendly: boolean,
): number {
	const mime = codec.mimeType.toLowerCase();
	if (mime === "video/vp8") return 0;
	if (mime === "video/h264") return h264HardwareFriendly ? 1 : 3;
	if (mime === "video/vp9") return 2;
	if (mime === "video/av1") return 3;
	return 4;
}

function preferLowLatencyCodecs(
	transceiver: RTCRtpTransceiver,
	h264HardwareFriendly: boolean,
): void {
	const codecs = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
	if (codecs.length === 0) return;
	const ordered = [...codecs].sort(
		(a, b) =>
			codecScore(a, h264HardwareFriendly) - codecScore(b, h264HardwareFriendly),
	);
	try {
		transceiver.setCodecPreferences(ordered);
		emitMetric("transport", "webrtc_codec_preferences", 1, "count", {
			primary: ordered[0]?.mimeType ?? "unknown",
			h264HardwareFriendly: String(h264HardwareFriendly),
		});
	} catch {
		emitMetric("transport", "webrtc_codec_preference_errors", 1, "count");
	}
}

function senderStatsFromReport(
	report: RTCStatsReport,
): SenderStatsSnapshot | null {
	let outbound: Record<string, unknown> | null = null;
	let remoteInbound: Record<string, unknown> | null = null;

	report.forEach((entry) => {
		const stats = entry as unknown as Record<string, unknown>;
		if (stats.type === "outbound-rtp" && stats.kind === "video") {
			outbound = stats;
		}
		if (stats.type === "remote-inbound-rtp" && stats.kind === "video") {
			remoteInbound = stats;
		}
	});

	if (!outbound) return null;
	return {
		at: performance.now(),
		bytesSent: numberStat(outbound, "bytesSent"),
		framesEncoded: numberStat(outbound, "framesEncoded"),
		packetsSent: numberStat(outbound, "packetsSent"),
		packetsLost: numberStat(remoteInbound, "packetsLost"),
		totalEncodeTime: numberStat(outbound, "totalEncodeTime"),
		roundTripTime: numberStat(remoteInbound, "roundTripTime"),
		qualityLimitationReason: stringStat(
			outbound,
			"qualityLimitationReason",
			"none",
		),
	};
}

function sampleSenderStats(
	previous: SenderStatsSnapshot,
	current: SenderStatsSnapshot,
): SenderStatsSample {
	const elapsedSeconds = Math.max(0.001, (current.at - previous.at) / 1000);
	const bytesDelta = Math.max(0, current.bytesSent - previous.bytesSent);
	const framesDelta = Math.max(
		0,
		current.framesEncoded - previous.framesEncoded,
	);
	const packetsDelta = Math.max(0, current.packetsSent - previous.packetsSent);
	const lostDelta = Math.max(0, current.packetsLost - previous.packetsLost);
	const encodeSecondsDelta = Math.max(
		0,
		current.totalEncodeTime - previous.totalEncodeTime,
	);
	return {
		bitrate: (bytesDelta * 8) / elapsedSeconds,
		encodeMs: framesDelta > 0 ? (encodeSecondsDelta / framesDelta) * 1000 : 0,
		framesEncoded: framesDelta,
		lossRatio: packetsDelta > 0 ? lostDelta / packetsDelta : 0,
		rttMs: current.roundTripTime * 1000,
		qualityLimitationReason: current.qualityLimitationReason,
	};
}

function nextProfileIndex(
	currentIndex: number,
	goodSamples: number,
	badSamples: number,
	sample: SenderStatsSample,
): { index: number; goodSamples: number; badSamples: number } {
	if (sample.framesEncoded === 0 || sample.bitrate < 40_000) {
		return { index: currentIndex, goodSamples, badSamples: 0 };
	}

	const constrained =
		sample.rttMs > 170 ||
		sample.encodeMs > 26 ||
		sample.lossRatio > 0.045 ||
		sample.qualityLimitationReason === "bandwidth" ||
		sample.qualityLimitationReason === "cpu";
	if (constrained) {
		const nextBadSamples = badSamples + 1;
		if (nextBadSamples < 2) {
			return {
				index: currentIndex,
				goodSamples: 0,
				badSamples: nextBadSamples,
			};
		}
		const step =
			sample.rttMs > 300 || sample.encodeMs > 42 || sample.lossRatio > 0.1
				? 2
				: 1;
		return {
			index: Math.min(WEBRTC_QUALITY_PROFILES.length - 1, currentIndex + step),
			goodSamples: 0,
			badSamples: 0,
		};
	}

	const clean =
		sample.rttMs > 0 &&
		sample.rttMs < 75 &&
		sample.encodeMs < 15 &&
		sample.lossRatio < 0.01 &&
		sample.qualityLimitationReason !== "bandwidth" &&
		sample.qualityLimitationReason !== "cpu";
	const nextGoodSamples = clean ? goodSamples + 1 : 0;
	if (nextGoodSamples >= 4) {
		return {
			index: Math.max(0, currentIndex - 1),
			goodSamples: 0,
			badSamples: 0,
		};
	}
	return { index: currentIndex, goodSamples: nextGoodSamples, badSamples: 0 };
}

function startWebRtcQualityLoop(
	clientId: string,
	sender: RTCRtpSender,
	preferenceState: WebRtcPreferenceState,
): () => void {
	let alive = true;
	let previous: SenderStatsSnapshot | null = null;
	let profileIndex = preferenceState.appliedProfileIndex;
	let goodSamples = 0;
	let badSamples = 0;

	const loop = async () => {
		if (!alive) return;
		try {
			const stats = senderStatsFromReport(await sender.getStats());
			if (stats && previous) {
				const sample = sampleSenderStats(previous, stats);
				emitMetric(
					"transport",
					"webrtc_byte_rate",
					sample.bitrate / 8,
					"bytes",
					{
						clientId,
						profile: WEBRTC_QUALITY_PROFILES[profileIndex]?.name ?? "unknown",
					},
				);
				emitMetric("transport", "webrtc_rtt_ms", sample.rttMs, "ms", {
					clientId,
				});
				emitMetric("capture", "webrtc_encode_ms", sample.encodeMs, "ms", {
					clientId,
				});
				if (preferenceState.current) {
					const manualIndex = profileIndexForPreference(
						preferenceState.current,
					);
					if (manualIndex !== profileIndex) {
						profileIndex = manualIndex;
						preferenceState.appliedProfileIndex = manualIndex;
						const profile = WEBRTC_QUALITY_PROFILES[profileIndex];
						if (profile) {
							await applyWebRtcProfile(sender, profile);
							emitMetric("transport", "webrtc_profile_changes", 1, "count", {
								clientId,
								profile: profile.name,
								mode: preferenceState.current,
							});
						}
					}
					previous = stats;
					window.setTimeout(loop, 1000);
					return;
				}
				const next = nextProfileIndex(
					profileIndex,
					goodSamples,
					badSamples,
					sample,
				);
				goodSamples = next.goodSamples;
				badSamples = next.badSamples;
				if (next.index !== profileIndex) {
					profileIndex = next.index;
					preferenceState.appliedProfileIndex = profileIndex;
					const profile = WEBRTC_QUALITY_PROFILES[profileIndex];
					if (profile) {
						await applyWebRtcProfile(sender, profile);
						emitMetric("transport", "webrtc_profile_changes", 1, "count", {
							clientId,
							profile: profile.name,
						});
					}
				}
			}
			previous = stats;
		} catch {
			emitMetric("transport", "webrtc_adaptation_errors", 1, "count", {
				clientId,
			});
		}
		window.setTimeout(loop, 1000);
	};

	window.setTimeout(loop, 1000);
	return () => {
		alive = false;
	};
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
	const frameIdRef = useRef(0);

	const viewerUrl = useMemo(() => {
		if (!host?.hostUrl) return "";
		try {
			const url = new URL(host.hostUrl);
			url.port = "4321";
			url.pathname = "/";
			url.search = "";
			url.hash = "";
			return url.toString();
		} catch {
			return "";
		}
	}, [host?.hostUrl]);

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
		for (const track of stream.getVideoTracks()) track.contentHint = "detail";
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

	const startWebRtc = useCallback(
		async (hello: ClientHello) => {
			const stream = await ensureStream();
			const [videoTrack] = stream.getVideoTracks();
			if (!videoTrack) throw new Error("Screen video track missing");
			const preview = videoRef.current;
			if (preview) await waitForVideoFrame(preview);
			const h264HardwareFriendly =
				!preview ||
				((preview.videoWidth || 0) % 2 === 0 &&
					(preview.videoHeight || 0) % 2 === 0);
			const pc = new RTCPeerConnection({ iceServers: [] });
			const initialProfileIndex = hello.qualityPreference
				? profileIndexForPreference(hello.qualityPreference)
				: DEFAULT_WEBRTC_PROFILE_INDEX;
			const preferenceState: WebRtcPreferenceState = {
				current: hello.qualityPreference ?? null,
				appliedProfileIndex: initialProfileIndex,
			};
			const setQualityPreference = (mode: WebRtcQualityPreference) => {
				preferenceState.current = mode;
				emitMetric("transport", "webrtc_manual_profile", 1, "count", {
					clientId: hello.clientId,
					mode,
				});
			};
			const controlChannel = pc.createDataChannel("tailview-control", {
				ordered: true,
			});
			controlChannel.onmessage = (event) => {
				try {
					const raw = JSON.parse(String(event.data));
					const qualityPreference =
						WebRtcQualityPreferenceMessageSchema.safeParse(raw);
					if (qualityPreference.success) {
						setQualityPreference(qualityPreference.data.mode);
						return;
					}
					const message = raw as {
						type: "input";
						event: InputEvent;
					};
					if (message.type === "input") {
						window.tailview.injectInput(message.event);
					}
				} catch {
					emitMetric("transport", "bad_data_channel_messages", 1, "count", {
						clientId: hello.clientId,
					});
				}
			};
			const initialProfile = WEBRTC_QUALITY_PROFILES[initialProfileIndex];
			const transceiver = pc.addTransceiver(videoTrack, {
				direction: "sendonly",
				streams: [stream],
				sendEncodings: initialProfile
					? [encodingForProfile(initialProfile)]
					: undefined,
			});
			preferLowLatencyCodecs(transceiver, h264HardwareFriendly);
			if (initialProfile) {
				await applyWebRtcProfile(transceiver.sender, initialProfile);
			}
			const stopQualityLoop = startWebRtcQualityLoop(
				hello.clientId,
				transceiver.sender,
				preferenceState,
			);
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
				setQualityPreference,
				stop: stopQualityLoop,
			});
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
				if (message.type === "quality-preference") {
					const record = peersRef.current.get(message.clientId);
					record?.setQualityPreference?.(message.mode);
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
		if (!viewerUrl) return;
		await navigator.clipboard?.writeText(viewerUrl);
		setStatus("viewer URL copied");
	}, [viewerUrl]);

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
						disabled={!viewerUrl}
						aria-label="Copy viewer link"
						title="Copy viewer link"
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
