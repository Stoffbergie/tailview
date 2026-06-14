export type MetricUnit = "count" | "ms" | "bytes" | "fps" | "ratio";

export type MetricSample = {
	scope: "host" | "viewer" | "transport" | "capture" | "input";
	name: string;
	value: number;
	unit: MetricUnit;
	at: number;
	tags?: Record<string, string>;
};

export type MetricSummary = {
	name: string;
	count: number;
	min: number;
	max: number;
	avg: number;
	latest: number;
	unit: MetricUnit;
};

export function clockMs(): number {
	if (typeof performance !== "undefined")
		return Math.round(performance.timeOrigin + performance.now());
	return Date.now();
}

export class MetricBuffer {
	readonly limit: number;
	#samples: MetricSample[] = [];

	constructor(limit = 600) {
		this.limit = limit;
	}

	push(sample: Omit<MetricSample, "at"> & { at?: number }): MetricSample {
		const next = { ...sample, at: sample.at ?? clockMs() };
		this.#samples.push(next);
		if (this.#samples.length > this.limit)
			this.#samples.splice(0, this.#samples.length - this.limit);
		return next;
	}

	snapshot(): MetricSample[] {
		return [...this.#samples];
	}

	summaries(): MetricSummary[] {
		const groups = new Map<string, MetricSample[]>();
		for (const sample of this.#samples) {
			const key = `${sample.scope}.${sample.name}.${sample.unit}`;
			groups.set(key, [...(groups.get(key) ?? []), sample]);
		}

		return [...groups.entries()].map(([key, samples]) => {
			const values = samples.map((sample) => sample.value);
			const [scope, name, unit] = key.split(".");
			return {
				name: `${scope}.${name}`,
				count: values.length,
				min: Math.min(...values),
				max: Math.max(...values),
				avg: values.reduce((sum, value) => sum + value, 0) / values.length,
				latest: values.at(-1) ?? 0,
				unit: unit as MetricUnit,
			};
		});
	}
}

export function createMetric(
	scope: MetricSample["scope"],
	name: string,
	value: number,
	unit: MetricUnit,
	tags?: Record<string, string>,
): MetricSample {
	return { scope, name, value, unit, tags, at: clockMs() };
}
