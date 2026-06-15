import { devices, webkit } from "playwright";

const viewerUrl =
	process.env.TAILVIEW_VIEWER_URL ?? "https://main.tail0f70a4.ts.net/";
const metricsUrl =
	process.env.TAILVIEW_METRICS_URL ?? "http://100.119.45.63:4177/metrics";
const timeoutMs = Number.parseInt(
	process.env.TAILVIEW_WEB_SMOKE_TIMEOUT_MS ?? "20000",
	10,
);

async function readInputState() {
	const response = await fetch(metricsUrl);
	if (!response.ok) throw new Error(`Metrics returned ${response.status}`);
	const body = await response.json();
	const summaries = Array.isArray(body.summaries) ? body.summaries : [];
	const injected =
		summaries.find((summary) => summary.name === "input.injected")?.count ?? 0;
	const received =
		summaries.find((summary) => summary.name === "input.received")?.count ?? 0;
	return {
		count: Math.max(injected, received, body.control?.received ?? 0),
		lastEvent: body.control?.lastEvent,
	};
}

async function twoFingerScroll(page, box) {
	await page.evaluate(
		({ x, y }) => {
			const target = document.getElementById("hit-layer");
			if (!target) throw new Error("Missing hit layer");
			const makeTouch = (identifier, clientX, clientY) => ({
				identifier,
				target,
				clientX,
				clientY,
				pageX: clientX,
				pageY: clientY,
				screenX: clientX,
				screenY: clientY,
			});
			const dispatchTouch = (type, touches, changedTouches) => {
				const event = new Event(type, { bubbles: true, cancelable: true });
				Object.defineProperty(event, "touches", { value: touches });
				Object.defineProperty(event, "targetTouches", { value: touches });
				Object.defineProperty(event, "changedTouches", {
					value: changedTouches,
				});
				target.dispatchEvent(event);
			};
			const start = [makeTouch(1, x - 24, y), makeTouch(2, x + 24, y)];
			const move = [makeTouch(1, x - 24, y - 96), makeTouch(2, x + 24, y - 96)];
			dispatchTouch("touchstart", start, start);
			dispatchTouch("touchmove", move, move);
			dispatchTouch("touchend", [], move);
		},
		{ x: box.x + box.width / 2, y: box.y + box.height / 2 },
	);
}

async function pinchZoom(page, box) {
	const before = await page.locator("#screen").boundingBox();
	if (!before) throw new Error("Screen is not visible before pinch");
	await page.evaluate(
		({ x, y }) => {
			const target = document.getElementById("hit-layer");
			if (!target) throw new Error("Missing hit layer");
			const makeTouch = (identifier, clientX, clientY) => ({
				identifier,
				target,
				clientX,
				clientY,
				pageX: clientX,
				pageY: clientY,
				screenX: clientX,
				screenY: clientY,
			});
			const dispatchTouch = (type, touches, changedTouches) => {
				const event = new Event(type, { bubbles: true, cancelable: true });
				Object.defineProperty(event, "touches", { value: touches });
				Object.defineProperty(event, "targetTouches", { value: touches });
				Object.defineProperty(event, "changedTouches", {
					value: changedTouches,
				});
				target.dispatchEvent(event);
			};
			const start = [makeTouch(1, x - 28, y), makeTouch(2, x + 28, y)];
			const move = [makeTouch(1, x - 120, y), makeTouch(2, x + 120, y)];
			dispatchTouch("touchstart", start, start);
			dispatchTouch("touchmove", move, move);
			dispatchTouch("touchend", [], move);
		},
		{ x: box.x + box.width / 2, y: box.y + box.height / 2 },
	);
	await page.waitForTimeout(300);
	const after = await page.locator("#screen").boundingBox();
	if (!after) throw new Error("Screen is not visible after pinch");
	if (after.width * after.height <= before.width * before.height * 1.2) {
		throw new Error("Pinch did not zoom the video");
	}
	return {
		before: { width: before.width, height: before.height },
		after: { width: after.width, height: after.height },
	};
}

const before = await readInputState();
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
	const afterTap = await readInputState();
	if (afterTap.count <= before.count) {
		throw new Error(
			`Tap did not reach host input metrics (${before.count} -> ${afterTap.count})`,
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
	await twoFingerScroll(page, { ...box, y: box.y - box.height / 2 + 16 });
	await page.waitForTimeout(1200);
	const afterScroll = await readInputState();
	if (afterScroll.count <= afterTap.count) {
		throw new Error(
			`Scroll did not reach host input metrics (${afterTap.count} -> ${afterScroll.count})`,
		);
	}
	if (afterScroll.lastEvent?.action !== "scroll") {
		throw new Error(
			`Expected last input to be scroll, got ${afterScroll.lastEvent?.action}`,
		);
	}
	const zoom = await pinchZoom(page, box);
	console.info(
		JSON.stringify({
			ok: true,
			viewerUrl,
			metricsUrl,
			before: before.count,
			afterTap: afterTap.count,
			afterScroll: afterScroll.count,
			lastEvent: afterScroll.lastEvent,
			zoom,
			focusedAfterTap,
			focusedAfterToggle,
		}),
	);
} finally {
	await browser.close();
}
