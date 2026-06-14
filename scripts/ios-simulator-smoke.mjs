import { spawn, spawnSync } from "node:child_process";

const args = new Set(process.argv.slice(2));
const doctorOnly = args.has("--doctor-only");
const port = process.env.TAILVIEW_EXPO_PORT ?? "19001";
const timeoutMs = Number.parseInt(
	process.env.TAILVIEW_IOS_SMOKE_TIMEOUT_MS ?? "90000",
	10,
);

function run(command, commandArgs, options = {}) {
	const result = spawnSync(command, commandArgs, {
		encoding: "utf8",
		stdio: options.stdio ?? "pipe",
	});
	if (result.error) {
		return {
			status: 1,
			stdout: "",
			stderr: result.error.message,
		};
	}
	return result;
}

function fail(message, details = []) {
	console.error(message);
	for (const detail of details.filter(Boolean)) console.error(detail);
	process.exit(1);
}

const selectedDeveloperDir = run("xcode-select", ["-p"]);
const simctlPath = run("xcrun", ["--find", "simctl"]);

if (simctlPath.status !== 0) {
	fail("iOS simulator unavailable: xcrun cannot find simctl.", [
		`xcode-select -p: ${selectedDeveloperDir.stdout.trim() || "unavailable"}`,
		simctlPath.stderr.trim(),
		"Install full Xcode, then select it with: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer",
	]);
}

const devicesResult = run("xcrun", [
	"simctl",
	"list",
	"devices",
	"available",
	"--json",
]);

if (devicesResult.status !== 0) {
	fail("iOS simulator unavailable: simctl could not list devices.", [
		devicesResult.stderr.trim(),
	]);
}

const deviceData = JSON.parse(devicesResult.stdout);
const devices = Object.entries(deviceData.devices ?? {})
	.flatMap(([runtime, entries]) =>
		entries.map((entry) => ({
			...entry,
			runtime,
		})),
	)
	.filter((device) => device.isAvailable && device.name.includes("iPhone"));

const requestedDevice = process.env.TAILVIEW_IOS_DEVICE;
const device =
	(requestedDevice
		? devices.find(
				(entry) =>
					entry.udid === requestedDevice ||
					entry.name.toLowerCase().includes(requestedDevice.toLowerCase()),
			)
		: null) ??
	devices.find((entry) => entry.state === "Booted") ??
	devices[0];

if (!device) {
	fail(
		"iOS simulator unavailable: no available iPhone simulator device found.",
	);
}

if (device.state !== "Booted") {
	const boot = run("xcrun", ["simctl", "boot", device.udid]);
	if (
		boot.status !== 0 &&
		!boot.stderr.includes("Unable to boot device in current state")
	) {
		fail(`Failed to boot iOS simulator ${device.name}.`, [boot.stderr.trim()]);
	}
	const bootStatus = run("xcrun", ["simctl", "bootstatus", device.udid, "-b"], {
		stdio: "inherit",
	});
	if (bootStatus.status !== 0) {
		process.exit(bootStatus.status ?? 1);
	}
}

if (doctorOnly) {
	console.info(
		JSON.stringify({
			ok: true,
			device: device.name,
			udid: device.udid,
			runtime: device.runtime,
			simctl: simctlPath.stdout.trim(),
		}),
	);
	process.exit(0);
}

const child = spawn(
	"pnpm",
	[
		"--filter",
		"@tailview/mobile",
		"exec",
		"expo",
		"start",
		"--ios",
		"--localhost",
		"--port",
		port,
	],
	{
		cwd: process.cwd(),
		detached: true,
		env: {
			...process.env,
			EXPO_NO_TELEMETRY: "1",
			FORCE_COLOR: "0",
		},
		stdio: ["ignore", "pipe", "pipe"],
	},
);

let output = "";
let finished = false;

function stop(signal = "SIGTERM") {
	if (!child.pid) return;
	try {
		process.kill(-child.pid, signal);
	} catch {}
}

function finish(code, message) {
	if (finished) return;
	finished = true;
	clearTimeout(timer);
	stop();
	if (message) {
		if (code === 0) console.info(message);
		else console.error(message);
	}
	process.exit(code);
}

function watch(chunk) {
	const text = chunk.toString();
	output += text;
	process.stdout.write(text);
	if (
		/Xcode must be fully installed|Input is required|CommandError/i.test(output)
	) {
		finish(1, "Expo iOS simulator launch failed.");
	}
	if (
		/iOS Bundled|Opening.*iOS|Logs for your project will appear below/i.test(
			output,
		)
	) {
		setTimeout(() => {
			finish(
				0,
				JSON.stringify({
					ok: true,
					device: device.name,
					udid: device.udid,
					port,
				}),
			);
		}, 2500);
	}
}

const timer = setTimeout(() => {
	finish(
		1,
		`Timed out waiting for Expo iOS simulator launch after ${timeoutMs}ms.`,
	);
}, timeoutMs);

child.stdout.on("data", watch);
child.stderr.on("data", watch);
child.on("error", (error) => finish(1, error.message));
child.on("exit", (code) => {
	if (!finished) finish(code ?? 1, "Expo iOS simulator process exited early.");
});
