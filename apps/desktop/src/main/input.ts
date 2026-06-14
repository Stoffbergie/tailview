import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InputEvent } from "@tailview/protocol";
import type { MetricBuffer } from "@tailview/telemetry";
import { app } from "electron";

export type InputInjectorState = {
	enabled: boolean;
	live: boolean;
	helperPath: string;
};

export class InputInjector {
	#enabled = false;
	#live = process.env.TAILVIEW_INPUT_MODE === "live";
	#child: ChildProcessWithoutNullStreams | null = null;
	#metrics: MetricBuffer;

	constructor(metrics: MetricBuffer) {
		this.#metrics = metrics;
	}

	state(): InputInjectorState {
		return {
			enabled: this.#enabled,
			live: this.#live,
			helperPath: this.#helperPath(),
		};
	}

	setEnabled(enabled: boolean): InputInjectorState {
		this.#enabled = enabled;
		if (!enabled) this.#stop();
		return this.state();
	}

	inject(event: InputEvent): void {
		this.#metrics.push({
			scope: "input",
			name: "events",
			value: 1,
			unit: "count",
			tags: { type: event.type },
		});
		if (!this.#enabled) return;
		if (!this.#live) return;
		const child = this.#ensureChild();
		if (!child) return;
		child.stdin.write(`${JSON.stringify(event)}\n`);
	}

	#ensureChild(): ChildProcessWithoutNullStreams | null {
		if (this.#child && !this.#child.killed) return this.#child;
		const helperPath = this.#helperPath();
		if (!existsSync(helperPath)) {
			this.#metrics.push({
				scope: "input",
				name: "helper_missing",
				value: 1,
				unit: "count",
			});
			return null;
		}
		const child = spawn(helperPath, [], { stdio: "pipe" });
		child.on("exit", () => {
			this.#child = null;
		});
		child.stderr.on("data", () => {
			this.#metrics.push({
				scope: "input",
				name: "helper_stderr",
				value: 1,
				unit: "count",
			});
		});
		this.#child = child;
		return child;
	}

	#stop(): void {
		this.#child?.kill();
		this.#child = null;
	}

	#helperPath(): string {
		if (app.isPackaged) return join(process.resourcesPath, "macos-control");
		return join(process.cwd(), "native", "macos-control");
	}
}
