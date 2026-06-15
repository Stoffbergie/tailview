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

async function panZoomedVideo(page, box) {
	const before = await page.locator("#screen").boundingBox();
	if (!before) throw new Error("Screen is not visible before pan");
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
			const start = [makeTouch(1, x - 48, y), makeTouch(2, x + 48, y)];
			const move = [
				makeTouch(1, x + 12, y + 72),
				makeTouch(2, x + 108, y + 72),
			];
			dispatchTouch("touchstart", start, start);
			dispatchTouch("touchmove", move, move);
			dispatchTouch("touchend", [], move);
		},
		{ x: box.x + box.width / 2, y: box.y + box.height / 2 },
	);
	await page.waitForTimeout(300);
	const after = await page.locator("#screen").boundingBox();
	if (!after) throw new Error("Screen is not visible after pan");
	if (Math.abs(after.x - before.x) < 24 && Math.abs(after.y - before.y) < 24) {
		throw new Error("Two-finger pan did not move the zoomed video");
	}
	return {
		before: { x: before.x, y: before.y },
		after: { x: after.x, y: after.y },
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
	const keyboardButton = await page.locator("#keyboard-toggle").boundingBox();
	const keyboardLabel = await page.locator("#keyboard-toggle").textContent();
	const qualityControls = await page.locator("#quality").count();
	if (!keyboardButton || keyboardLabel?.trim() !== "Keyboard") {
		throw new Error("Keyboard control is not labeled correctly");
	}
	if (
		keyboardButton.x < box.x + box.width * 0.65 ||
		keyboardButton.y < box.y + box.height * 0.75
	) {
		throw new Error("Keyboard control is not in the bottom-right corner");
	}
	if (qualityControls !== 0) {
		throw new Error("Manual quality controls should not be visible");
	}
	const keyboardConfig = await page.evaluate(() => {
		const keyboard = document.getElementById("keyboard");
		return {
			autocapitalize: keyboard?.getAttribute("autocapitalize"),
			autocorrect: keyboard?.getAttribute("autocorrect"),
			spellcheck: keyboard?.getAttribute("spellcheck"),
			valueLength:
				keyboard instanceof HTMLTextAreaElement ? keyboard.value.length : 0,
		};
	});
	if (
		keyboardConfig.autocapitalize !== "none" ||
		keyboardConfig.autocorrect !== "off" ||
		keyboardConfig.spellcheck !== "false" ||
		keyboardConfig.valueLength < 40
	) {
		throw new Error("Keyboard input is not configured for remote typing");
	}
	await page.keyboard.type("ab");
	await page.waitForTimeout(600);
	const afterTyping = await readInputState();
	if (afterTyping.count <= afterTap.count) {
		throw new Error("Typing did not reach host input metrics");
	}
	await page.keyboard.press("Backspace");
	await page.keyboard.press("Backspace");
	await page.waitForTimeout(600);
	const afterDelete = await readInputState();
	if (afterDelete.count <= afterTyping.count) {
		throw new Error("Backspace did not reach host input metrics");
	}
	if (
		afterDelete.lastEvent?.type !== "key" ||
		afterDelete.lastEvent?.key !== "delete"
	) {
		throw new Error("Expected repeated backspace to send delete keys");
	}
	await twoFingerScroll(page, { ...box, y: box.y - box.height / 2 + 16 });
	await page.waitForTimeout(1200);
	const afterScroll = await readInputState();
	if (afterScroll.count <= afterDelete.count) {
		throw new Error(
			`Scroll did not reach host input metrics (${afterDelete.count} -> ${afterScroll.count})`,
		);
	}
	if (afterScroll.lastEvent?.action !== "scroll") {
		throw new Error(
			`Expected last input to be scroll, got ${afterScroll.lastEvent?.action}`,
		);
	}
	if (typeof afterScroll.lastEvent?.deltaY !== "number") {
		throw new Error("Scroll event did not include a delta");
	}
	const cursorHiddenAfterScroll = await page
		.locator("#cursor")
		.evaluate((cursor) => cursor.hasAttribute("hidden"));
	if (!cursorHiddenAfterScroll) {
		throw new Error("Scroll should not move the cursor overlay");
	}
	const zoom = await pinchZoom(page, box);
	const pan = await panZoomedVideo(page, box);
	console.info(
		JSON.stringify({
			ok: true,
			viewerUrl,
			metricsUrl,
			before: before.count,
			afterTap: afterTap.count,
			afterTyping: afterTyping.count,
			afterDelete: afterDelete.count,
			afterScroll: afterScroll.count,
			lastEvent: afterScroll.lastEvent,
			zoom,
			pan,
			focusedAfterTap,
			focusedAfterToggle,
			keyboardConfig,
		}),
	);
} finally {
	await browser.close();
}
