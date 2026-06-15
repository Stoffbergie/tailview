import {
	type ClientHello,
	type ControlMessage,
	type InputEvent,
	type WebRtcQualityPreference,
	WebRtcQualityPreferenceMessageSchema,
	type WebRtcSignal,
} from "@tailview/protocol";
import { createMetric } from "@tailview/telemetry";

type Source = {
	id: string;
	name: string;
	thumbnail: string;
};

type PeerRecord = {
	pc?: RTCPeerConnection;
	controlChannel?: RTCDataChannel;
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

const profiles: WebRtcQualityProfile[] = [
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
const defaultProfileIndex = 1;
const manualProfileIndex: Record<WebRtcQualityPreference, number> = {
	quality: 0,
	performance: 2,
};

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
		{ ...currentEncoding, ...encodingForProfile(profile) },
	];
	await sender.setParameters(parameters);
}

function profileIndexForPreference(mode: WebRtcQualityPreference): number {
	return manualProfileIndex[mode] ?? defaultProfileIndex;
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
	const ordered = codecs.toSorted(
		(a, b) =>
			codecScore(a, h264HardwareFriendly) - codecScore(b, h264HardwareFriendly),
	);
	try {
		transceiver.setCodecPreferences(ordered);
		emitMetric("transport", "webrtc_codec_preferences", 1, "count", {
			primary: ordered[0]?.mimeType ?? "unknown",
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
		if (stats.type === "outbound-rtp" && stats.kind === "video")
			outbound = stats;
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
			index: Math.min(profiles.length - 1, currentIndex + step),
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
						profile: profiles[profileIndex]?.name ?? "unknown",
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
						const profile = profiles[profileIndex];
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
					const profile = profiles[profileIndex];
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

class CaptureHost {
	readonly video = document.querySelector<HTMLVideoElement>("#preview");
	readonly peers = new Map<string, PeerRecord>();
	stream: MediaStream | null = null;
	sourceId = "";

	async start(): Promise<void> {
		await this.refreshSource();
		window.tailview.onClientMessage((message) => {
			void this.handleClient(message);
		});
		window.tailview.rendererReady();
		window.setInterval(() => {
			if (!this.sourceId) void this.refreshSource();
		}, 5000);
	}

	async refreshSource(): Promise<void> {
		try {
			const sources = (
				(await window.tailview.listSources()) as Source[]
			).filter((source) => !source.id.startsWith("window:"));
			this.sourceId = sources[0]?.id ?? "";
			if (!this.sourceId) {
				emitMetric("capture", "source_missing", 1, "count");
				return;
			}
			await this.ensureStream();
		} catch {
			this.sourceId = "";
			emitMetric("capture", "source_list_errors", 1, "count");
		}
	}

	async ensureStream(): Promise<MediaStream> {
		if (this.stream) return this.stream;
		if (!this.video) throw new Error("Preview video missing");
		if (!this.sourceId) throw new Error("Screen source missing");
		const stream = await navigator.mediaDevices.getUserMedia({
			audio: false,
			video: {
				mandatory: {
					chromeMediaSource: "desktop",
					chromeMediaSourceId: this.sourceId,
					maxFrameRate: 60,
				},
			},
		} as MediaStreamConstraints);
		for (const track of stream.getVideoTracks()) track.contentHint = "detail";
		this.video.srcObject = stream;
		await this.video.play().catch(() => undefined);
		await waitForVideoFrame(this.video);
		this.stream = stream;
		emitMetric("capture", "ready", 1, "count");
		return stream;
	}

	async startWebRtc(hello: ClientHello): Promise<void> {
		const stream = await this.ensureStream();
		const [videoTrack] = stream.getVideoTracks();
		if (!videoTrack) throw new Error("Screen video track missing");
		const h264HardwareFriendly =
			!this.video ||
			((this.video.videoWidth || 0) % 2 === 0 &&
				(this.video.videoHeight || 0) % 2 === 0);
		const pc = new RTCPeerConnection({ iceServers: [] });
		const initialProfileIndex = hello.qualityPreference
			? profileIndexForPreference(hello.qualityPreference)
			: defaultProfileIndex;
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
		controlChannel.addEventListener("open", () => {
			emitMetric("transport", "datachannel_open", 1, "count", {
				clientId: hello.clientId,
			});
		});
		controlChannel.addEventListener("message", (event) => {
			try {
				const raw = JSON.parse(String(event.data));
				const qualityPreference =
					WebRtcQualityPreferenceMessageSchema.safeParse(raw);
				if (qualityPreference.success) {
					setQualityPreference(qualityPreference.data.mode);
					return;
				}
				const message = raw as { type: "input"; event: InputEvent };
				if (message.type === "input")
					window.tailview.injectInput(message.event);
			} catch {
				emitMetric("transport", "bad_data_channel_messages", 1, "count", {
					clientId: hello.clientId,
				});
			}
		});
		const initialProfile = profiles[initialProfileIndex];
		const transceiver = pc.addTransceiver(videoTrack, {
			direction: "sendonly",
			streams: [stream],
			sendEncodings: initialProfile
				? [encodingForProfile(initialProfile)]
				: undefined,
		});
		preferLowLatencyCodecs(transceiver, h264HardwareFriendly);
		if (initialProfile)
			await applyWebRtcProfile(transceiver.sender, initialProfile);
		const stopQualityLoop = startWebRtcQualityLoop(
			hello.clientId,
			transceiver.sender,
			preferenceState,
		);
		pc.addEventListener("connectionstatechange", () => {
			emitMetric("transport", "pc_state", 1, "count", {
				clientId: hello.clientId,
				state: pc.connectionState,
			});
		});
		pc.addEventListener("icecandidate", (event) => {
			if (!event.candidate) return;
			window.tailview.sendHostMessage({
				type: "webrtc-signal",
				clientId: hello.clientId,
				payload: { kind: "ice", data: event.candidate.toJSON() },
			});
		});
		const offer = await pc.createOffer({
			offerToReceiveAudio: false,
			offerToReceiveVideo: false,
		});
		await pc.setLocalDescription(offer);
		this.peers.set(hello.clientId, {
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
	}

	async handleClient(message: ControlMessage): Promise<void> {
		try {
			if (message.type === "client-hello") {
				if (this.peers.has(message.clientId)) return;
				if (message.transport !== "webrtc") {
					emitMetric("transport", "unsupported_client", 1, "count", {
						transport: message.transport,
					});
					return;
				}
				await this.startWebRtc(message);
				return;
			}
			if (message.type === "client-disconnected") {
				const record = this.peers.get(message.clientId);
				record?.stop?.();
				record?.pc?.close();
				this.peers.delete(message.clientId);
				return;
			}
			if (message.type === "webrtc-signal") {
				const signal = message as WebRtcSignal;
				const pc = this.peers.get(signal.clientId)?.pc;
				if (!pc) return;
				if (signal.payload.kind === "answer") {
					await pc.setRemoteDescription(
						signal.payload.data as RTCSessionDescriptionInit,
					);
				}
				if (signal.payload.kind === "ice") {
					await pc.addIceCandidate(signal.payload.data as RTCIceCandidateInit);
				}
				return;
			}
			if (message.type === "quality-preference") {
				this.peers.get(message.clientId)?.setQualityPreference?.(message.mode);
			}
		} catch (error) {
			emitMetric("host", "errors", 1, "count", {
				message:
					error instanceof Error ? error.message : "client handling failed",
			});
		}
	}
}

void new CaptureHost().start();
