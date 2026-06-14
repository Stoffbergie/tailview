export type AdaptiveFrameSchedulerOptions = {
	minFps?: number;
	maxFps?: number;
	startFps?: number;
	minQuality?: number;
	maxQuality?: number;
};

export type FrameObservation = {
	encodeMs: number;
	bytes: number;
	motionScore: number;
};

export type AckObservation = {
	rttMs: number;
	droppedFrames: number;
};

export type AdaptiveState = {
	targetFps: number;
	quality: number;
	scale: number;
	avgEncodeMs: number;
	avgRttMs: number;
	avgMotion: number;
	droppedFrames: number;
};

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function ema(current: number, next: number, weight = 0.18): number {
	if (!Number.isFinite(current) || current === 0) return next;
	return current * (1 - weight) + next * weight;
}

export class AdaptiveFrameScheduler {
	readonly minFps: number;
	readonly maxFps: number;
	readonly minQuality: number;
	readonly maxQuality: number;
	#state: AdaptiveState;

	constructor(options: AdaptiveFrameSchedulerOptions = {}) {
		this.minFps = options.minFps ?? 5;
		this.maxFps = options.maxFps ?? 60;
		this.minQuality = options.minQuality ?? 0.38;
		this.maxQuality = options.maxQuality ?? 0.88;
		this.#state = {
			targetFps: clamp(options.startFps ?? 30, this.minFps, this.maxFps),
			quality: this.maxQuality,
			scale: 1,
			avgEncodeMs: 0,
			avgRttMs: 0,
			avgMotion: 0,
			droppedFrames: 0,
		};
	}

	recordFrame(observation: FrameObservation): AdaptiveState {
		this.#state.avgEncodeMs = ema(
			this.#state.avgEncodeMs,
			observation.encodeMs,
		);
		this.#state.avgMotion = ema(
			this.#state.avgMotion,
			observation.motionScore,
			0.28,
		);
		this.#retune();
		return this.snapshot();
	}

	recordAck(observation: AckObservation): AdaptiveState {
		this.#state.avgRttMs = ema(this.#state.avgRttMs, observation.rttMs);
		this.#state.droppedFrames = Math.max(
			0,
			Math.round(
				ema(this.#state.droppedFrames, observation.droppedFrames, 0.35),
			),
		);
		this.#retune();
		return this.snapshot();
	}

	nextDelayMs(): number {
		return Math.round(1000 / this.#state.targetFps);
	}

	snapshot(): AdaptiveState {
		return { ...this.#state };
	}

	#retune(): void {
		const encodeBudget = 1000 / this.#state.targetFps;
		const overloaded =
			this.#state.avgEncodeMs > encodeBudget * 0.65 ||
			this.#state.avgRttMs > 70 ||
			this.#state.droppedFrames > 0;
		const idle = this.#state.avgMotion < 0.12 && this.#state.avgRttMs < 40;
		const active = this.#state.avgMotion > 0.55;

		if (overloaded) {
			this.#state.targetFps = clamp(
				this.#state.targetFps - 5,
				this.minFps,
				this.maxFps,
			);
			this.#state.quality = clamp(
				this.#state.quality - 0.05,
				this.minQuality,
				this.maxQuality,
			);
			this.#state.scale = clamp(this.#state.scale - 0.05, 0.55, 1);
			return;
		}

		if (idle) {
			this.#state.targetFps = clamp(
				this.#state.targetFps - 3,
				this.minFps,
				this.maxFps,
			);
			this.#state.quality = clamp(
				this.#state.quality + 0.02,
				this.minQuality,
				this.maxQuality,
			);
			this.#state.scale = clamp(this.#state.scale + 0.02, 0.55, 1);
			return;
		}

		if (active) {
			this.#state.targetFps = clamp(
				this.#state.targetFps + 4,
				this.minFps,
				this.maxFps,
			);
			this.#state.quality = clamp(
				this.#state.quality + 0.015,
				this.minQuality,
				this.maxQuality,
			);
			this.#state.scale = clamp(this.#state.scale + 0.015, 0.55, 1);
		}
	}
}
