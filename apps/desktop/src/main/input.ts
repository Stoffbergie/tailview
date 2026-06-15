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
	received: number;
	injected: number;
	dropped: number;
	lastReceivedAt?: number;
	lastInjectedAt?: number;
	lastEvent?: {
		type: InputEvent["type"];
		action?: string;
		key?: string;
		x?: number;
		y?: number;
		deltaX?: number;
		deltaY?: number;
		at: number;
	};
};

export class InputInjector {
	#enabled = true;
	#live = true;
	#child: ChildProcessWithoutNullStreams | null = null;
	#metrics: MetricBuffer;
	#received = 0;
	#injected = 0;
	#dropped = 0;
	#lastReceivedAt: number | undefined;
	#lastInjectedAt: number | undefined;
	#lastEvent: InputInjectorState["lastEvent"];
	#onChange: (() => void) | undefined;

	constructor(metrics: MetricBuffer, onChange?: () => void) {
		this.#metrics = metrics;
		this.#onChange = onChange;
	}

	state(): InputInjectorState {
		return {
			enabled: this.#enabled,
			live: this.#live,
			helperPath: this.#helperPath(),
			received: this.#received,
			injected: this.#injected,
			dropped: this.#dropped,
			lastReceivedAt: this.#lastReceivedAt,
			lastInjectedAt: this.#lastInjectedAt,
			lastEvent: this.#lastEvent,
		};
	}

	setEnabled(_enabled: boolean): InputInjectorState {
		this.#enabled = true;
		return this.state();
	}

	inject(event: InputEvent): void {
		const at = Date.now();
		this.#received += 1;
		this.#lastReceivedAt = at;
		this.#lastEvent = {
			type: event.type,
			action: "action" in event ? event.action : undefined,
			key: "key" in event ? event.key : undefined,
			x: "x" in event ? event.x : undefined,
			y: "y" in event ? event.y : undefined,
			deltaX: "deltaX" in event ? event.deltaX : undefined,
			deltaY: "deltaY" in event ? event.deltaY : undefined,
			at,
		};
		this.#metrics.push({
			scope: "input",
			name: "received",
			value: 1,
			unit: "count",
			tags: { type: event.type },
		});
		this.#onChange?.();
		if (!this.#enabled || !this.#live) {
			this.#drop(event.type);
			return;
		}
		const child = this.#ensureChild();
		if (!child) {
			this.#drop(event.type);
			return;
		}
		child.stdin.write(`${JSON.stringify(event)}\n`, (error) => {
			if (error) {
				this.#drop(event.type);
				return;
			}
			this.#injected += 1;
			this.#lastInjectedAt = Date.now();
			this.#metrics.push({
				scope: "input",
				name: "injected",
				value: 1,
				unit: "count",
				tags: { type: event.type },
			});
			this.#onChange?.();
		});
	}

	#drop(type: InputEvent["type"]): void {
		this.#dropped += 1;
		this.#metrics.push({
			scope: "input",
			name: "dropped",
			value: 1,
			unit: "count",
			tags: { type },
		});
		this.#onChange?.();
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

	#helperPath(): string {
		if (app.isPackaged) return join(process.resourcesPath, "macos-control");
		return join(process.cwd(), "native", "macos-control");
	}
}
