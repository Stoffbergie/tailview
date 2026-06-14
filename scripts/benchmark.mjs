import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AdaptiveFrameScheduler } from "../packages/transport/dist/adaptive.js";

const started = Math.floor(Date.now() / 1000);
const outDir = join(process.cwd(), "benchmarks");
const outPath = join(outDir, `bench-${started}.jsonl`);
const scheduler = new AdaptiveFrameScheduler({
	minFps: 5,
	maxFps: 60,
	startFps: 30,
	minQuality: 0.42,
	maxQuality: 0.86,
});
const rows = [];

for (let i = 0; i < 240; i += 1) {
	const motion = i % 48 < 22 ? 0.85 : 0.08;
	const encodeMs = motion > 0.5 ? 7 + Math.sin(i / 4) * 2 : 3 + Math.sin(i / 7);
	const ackMs =
		motion > 0.5 ? 34 + Math.sin(i / 9) * 14 : 18 + Math.sin(i / 13) * 7;
	const bytes = Math.round(
		(motion > 0.5 ? 92_000 : 18_000) * scheduler.snapshot().quality,
	);
	const t0 = performance.now();
	scheduler.recordFrame({ encodeMs, bytes, motionScore: motion });
	scheduler.recordAck({ rttMs: ackMs, droppedFrames: ackMs > 50 ? 1 : 0 });
	const state = scheduler.snapshot();
	rows.push(
		JSON.stringify({
			frame: i,
			adaptiveOverheadMs: Number((performance.now() - t0).toFixed(4)),
			targetFps: state.targetFps,
			quality: state.quality,
			scale: state.scale,
			encodeMs,
			ackMs,
			bytes,
		}),
	);
}

await mkdir(outDir, { recursive: true });
await writeFile(outPath, `${rows.join("\n")}\n`);
console.info(outPath);
