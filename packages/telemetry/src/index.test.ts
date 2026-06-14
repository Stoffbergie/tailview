import { describe, expect, it } from "vitest";
import { MetricBuffer } from "./index";

describe("MetricBuffer", () => {
	it("keeps a bounded ring", () => {
		const metrics = new MetricBuffer(2);
		metrics.push({ scope: "host", name: "clients", value: 1, unit: "count" });
		metrics.push({ scope: "host", name: "clients", value: 2, unit: "count" });
		metrics.push({ scope: "host", name: "clients", value: 3, unit: "count" });

		expect(metrics.snapshot()).toHaveLength(2);
		expect(metrics.summaries()[0]?.latest).toBe(3);
	});
});
