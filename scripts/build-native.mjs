import { spawnSync } from "node:child_process";

const [source, output] = process.argv.slice(2);

if (!source || !output) {
	console.error("Usage: build-native.mjs <source.swift> <output>");
	process.exit(1);
}

if (process.platform !== "darwin") {
	console.info("Skipping macOS native helper build on non-darwin host");
	process.exit(0);
}

const result = spawnSync("swiftc", [source, "-o", output], {
	stdio: "inherit",
});

process.exit(result.status ?? 1);
