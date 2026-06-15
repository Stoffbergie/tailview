import { access, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const root = process.cwd();
const required = [
	".github/workflows/ci.yml",
	".gitattributes",
	".gitignore",
	"apps/desktop/electron.vite.config.ts",
	"apps/desktop/native/macos-capture.swift",
	"apps/desktop/native/macos-control.swift",
	"apps/mobile/app.json",
	"apps/web/astro.config.mjs",
	"packages/protocol/src/index.ts",
	"packages/transport/src/adaptive.ts",
	"packages/telemetry/src/index.ts",
	"pnpm-workspace.yaml",
	"scripts/build-native.mjs",
	"scripts/benchmark.mjs",
	"scripts/ios-simulator-smoke.mjs",
	"turbo.json",
];
const forbidden = [
	{ name: "todo marker", pattern: new RegExp(`\\b${"TO"}${"DO"}\\b`) },
	{ name: "fixme marker", pattern: new RegExp(`\\b${"FIX"}${"ME"}\\b`) },
	{
		name: "debug console log",
		pattern: new RegExp(`console\\.log\\(["']${"debug"}`),
	},
	{ name: `${"npm"} ${"install"}`, pattern: /\bnpm\s+install\b/ },
	{ name: `${"yarn"} ${"add"}`, pattern: /\byarn\s+add\b/ },
];
const ignored = new Set([
	".git",
	"node_modules",
	"dist",
	"out",
	".turbo",
	".astro",
	".expo",
]);
const files = [];

async function exists(path) {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

async function walk(dir) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignored.has(entry.name)) await walk(join(dir, entry.name));
			continue;
		}
		if (entry.isFile()) files.push(join(dir, entry.name));
	}
}

const failures = [];
for (const file of required) {
	if (!(await exists(join(root, file)))) failures.push(`Missing ${file}`);
}

await walk(root);

for (const file of files) {
	const rel = relative(root, file);
	if (rel === "pnpm-lock.yaml" || rel.endsWith(".png") || rel.endsWith(".ico"))
		continue;
	const text = await readFile(file, "utf8").catch(() => "");
	for (const value of forbidden) {
		if (value.pattern.test(text))
			failures.push(`${rel} contains ${value.name}`);
	}
}

const workspace = await readFile(join(root, "pnpm-workspace.yaml"), "utf8");
for (const key of ["electron", "esbuild", "sharp"]) {
	if (!workspace.includes(`  - ${key}`))
		failures.push(`pnpm-workspace.yaml must approve ${key}`);
}

if (failures.length > 0) {
	console.error(failures.join("\n"));
	process.exit(1);
}

console.info("repo audit passed");
