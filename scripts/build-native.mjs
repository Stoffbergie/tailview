import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const [source, output] = process.argv.slice(2);

if (!source || !output) {
	console.error("Usage: build-native.mjs <source.swift> <output>");
	process.exit(1);
}

if (process.platform !== "darwin") {
	console.info("Skipping macOS native helper build on non-darwin host");
	process.exit(0);
}

function commandLineToolsSwift() {
	const developerDir = "/Library/Developer/CommandLineTools";
	const swiftc = join(developerDir, "usr/bin/swiftc");
	const sdkDir = join(developerDir, "SDKs");
	if (!existsSync(swiftc) || !existsSync(sdkDir)) return null;
	const sdk = readdirSync(sdkDir)
		.filter((name) => /^MacOSX\d+(?:\.\d+)?\.sdk$/.test(name))
		.sort((first, second) =>
			first.localeCompare(second, undefined, { numeric: true }),
		)
		.at(-1);
	if (!sdk) return null;
	const version = sdk.match(/^MacOSX(.+)\.sdk$/)?.[1];
	if (!version) return null;
	return {
		swiftc,
		args: [
			"-target",
			`${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx${version}`,
			"-sdk",
			join(sdkDir, sdk),
		],
	};
}

const toolchain = commandLineToolsSwift();
const result = spawnSync(
	toolchain?.swiftc ?? "swiftc",
	[...(toolchain?.args ?? []), source, "-o", output],
	{
		stdio: "inherit",
	},
);

process.exit(result.status ?? 1);
