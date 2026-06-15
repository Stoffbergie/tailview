import { devices, webkit } from "playwright";

const viewerUrl =
	process.env.TAILVIEW_VIEWER_URL ?? "https://main.tail0f70a4.ts.net/";
const metricsUrl =
	process.env.TAILVIEW_METRICS_URL ?? "http://100.119.45.63:4177/metrics";
const timeoutMs = Number.parseInt(
	process.env.TAILVIEW_WEB_SMOKE_TIMEOUT_MS ?? "20000",
	10,
);

async function readInputCount() {
	const response = await fetch(metricsUrl);
	if (!response.ok) throw new Error(`Metrics returned ${response.status}`);
	const body = await response.json();
	const summaries = Array.isArray(body.summaries) ? body.summaries : [];
	const injected =
		summaries.find((summary) => summary.name === "input.injected")?.count ?? 0;
	const received =
		summaries.find((summary) => summary.name === "input.received")?.count ?? 0;
	return Math.max(injected, received, body.control?.received ?? 0);
}

const before = await readInputCount();
const browser = await webkit.launch();
try {
	const context = await browser.newContext({
		...devices["iPhone 15"],
		ignoreHTTPSErrors: true,
	});
	const page = await context.newPage();
	page.setDefaultTimeout(timeoutMs);
	await page.goto(viewerUrl, { waitUntil: "domcontentloaded" });
	await page.waitForSelector("#hit-layer", { state: "visible" });
	await page.waitForTimeout(2500);
	const box = await page.locator("#hit-layer").boundingBox();
	if (!box) throw new Error("Control surface is not visible");
	await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
	await page.waitForTimeout(1200);
	const after = await readInputCount();
	if (after <= before) {
		throw new Error(
			`Tap did not reach host input metrics (${before} -> ${after})`,
		);
	}
	const focusedAfterTap = await page.evaluate(() => document.activeElement?.id);
	if (focusedAfterTap === "keyboard") {
		throw new Error("Screen tap focused the mobile keyboard");
	}
	await page.locator("#keyboard-toggle").tap();
	const focusedAfterToggle = await page.evaluate(
		() => document.activeElement?.id,
	);
	if (focusedAfterToggle !== "keyboard") {
		throw new Error("Keyboard toggle did not focus the mobile keyboard");
	}
	console.info(
		JSON.stringify({
			ok: true,
			viewerUrl,
			metricsUrl,
			before,
			after,
			focusedAfterTap,
			focusedAfterToggle,
		}),
	);
} finally {
	await browser.close();
}
