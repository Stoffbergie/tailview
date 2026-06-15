import { type ChildProcess, spawn } from "node:child_process";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	type ClientHello,
	type ControlMessage,
	ControlMessageSchema,
	type HostHello,
	InputEventSchema,
	PatchFrameSchema,
} from "@tailview/protocol";
import { MetricBuffer } from "@tailview/telemetry";
import { app, BrowserWindow, desktopCapturer, ipcMain, shell } from "electron";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { InputInjector } from "./input";

type ClientRecord = {
	clientId: string;
	transport: "webrtc" | "ws-binary" | "ws-json";
	ws: WebSocket;
	connectedAt: number;
	userAgent?: string;
};

const mainDir = dirname(fileURLToPath(import.meta.url));
const metrics = new MetricBuffer(1200);
const input = new InputInjector(metrics);
const clients = new Map<string, ClientRecord>();
let mainWindow: BrowserWindow | null = null;
let hostUrl = "";
let rendererReady = false;
let nativeCapture: ChildProcess | null = null;

function tailnetAddress(): string | null {
	for (const addresses of Object.values(networkInterfaces())) {
		for (const address of addresses ?? []) {
			if (address.family === "IPv4" && address.address.startsWith("100."))
				return address.address;
			if (
				address.family === "IPv6" &&
				address.address.startsWith("fd7a:115c:a1e0")
			)
				return `[${address.address}]`;
		}
	}
	return null;
}

function bindAddress(): string {
	if (process.env.TAILVIEW_BIND) return process.env.TAILVIEW_BIND;
	return tailnetAddress() ?? "127.0.0.1";
}

function sendJson(ws: WebSocket, value: unknown): void {
	if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value));
}

function hostHello(): HostHello {
	return {
		type: "host-hello",
		hostId: app.getName(),
		name: "Tailview Mac",
		transports: ["webrtc", "ws-binary", "ws-json"],
		captureModes: ["screen", "window", "synthetic"],
		controlEnabled: input.state().enabled,
		metricsUrl: `${hostUrl}/metrics`,
	};
}

function clientHelloFromRecord(client: ClientRecord): ClientHello {
	return {
		type: "client-hello",
		clientId: client.clientId,
		transport: client.transport,
		userAgent: client.userAgent,
	};
}

function json(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
	});
	res.end(payload);
}

function handleHttp(req: IncomingMessage, res: ServerResponse): void {
	if (req.url === "/health") {
		json(res, 200, {
			ok: true,
			hostUrl,
			clients: clients.size,
			control: input.state(),
			metrics: metrics.summaries(),
		});
		return;
	}
	if (req.url === "/metrics") {
		json(res, 200, {
			samples: metrics.snapshot(),
			summaries: metrics.summaries(),
		});
		return;
	}
	res.writeHead(302, { location: "/health" });
	res.end();
}

function parseRaw(data: RawData): ControlMessage | null {
	try {
		const buffer =
			typeof data === "string"
				? Buffer.from(data)
				: Array.isArray(data)
					? Buffer.concat(
							data.map((chunk) =>
								Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
							),
						)
					: Buffer.isBuffer(data)
						? data
						: Buffer.from(data);
		const raw = buffer.toString("utf8");
		return ControlMessageSchema.parse(JSON.parse(raw));
	} catch {
		metrics.push({
			scope: "transport",
			name: "bad_messages",
			value: 1,
			unit: "count",
		});
		return null;
	}
}

function forwardToRenderer(message: ControlMessage): void {
	if (!rendererReady) return;
	mainWindow?.webContents.send("client-message", message);
}

function replayClientsToRenderer(): void {
	if (!rendererReady || !mainWindow) return;
	for (const client of clients.values()) {
		mainWindow.webContents.send(
			"client-message",
			clientHelloFromRecord(client),
		);
	}
}

function startHostServer(): void {
	const server = createServer(handleHttp);
	const wss = new WebSocketServer({ server, path: "/session" });
	const bind = bindAddress();
	const port = Number.parseInt(process.env.TAILVIEW_PORT ?? "4177", 10);

	wss.on("connection", (ws) => {
		let clientId = "";
		ws.on("message", (data) => {
			const message = parseRaw(data);
			if (!message) return;

			if (message.type === "client-hello") {
				clientId = message.clientId;
				clients.set(clientId, {
					clientId,
					transport: message.transport,
					ws,
					connectedAt: Date.now(),
					userAgent: message.userAgent,
				});
				metrics.push({
					scope: "host",
					name: "clients",
					value: clients.size,
					unit: "count",
				});
				sendJson(ws, hostHello());
				forwardToRenderer(message);
				return;
			}

			if (message.type === "input") {
				input.inject(message.event);
				return;
			}

			if (message.type === "frame-ack") {
				forwardToRenderer(message);
				return;
			}

			if (message.type === "telemetry") {
				metrics.push({
					scope: message.scope,
					name: message.name,
					value: message.value,
					unit: message.unit as "count",
					tags: message.tags,
				});
				return;
			}

			forwardToRenderer(message);
		});
		ws.on("close", () => {
			if (clientId) {
				clients.delete(clientId);
				forwardToRenderer({ type: "client-disconnected", clientId });
			}
			metrics.push({
				scope: "host",
				name: "clients",
				value: clients.size,
				unit: "count",
			});
		});
	});

	server.listen(port, bind, () => {
		hostUrl = `http://${bind}:${port}`;
		metrics.push({
			scope: "host",
			name: "started",
			value: 1,
			unit: "count",
			tags: { bind },
		});
		mainWindow?.webContents.send("host-state", currentState());
	});
}

function startNativeCapture(): void {
	if (process.platform !== "darwin" || nativeCapture) return;
	const helperPath = join(mainDir, "../../native/macos-capture");
	const child = spawn(helperPath, [], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	nativeCapture = child;
	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
		try {
			const parsed = PatchFrameSchema.safeParse(JSON.parse(line));
			if (!parsed.success) return;
			metrics.push({
				scope: "capture",
				name: "native_patch_frames",
				value: 1,
				unit: "count",
			});
			mainWindow?.webContents.send("native-patch-frame", parsed.data);
		} catch {
			metrics.push({
				scope: "capture",
				name: "native_patch_parse_errors",
				value: 1,
				unit: "count",
			});
		}
	});
	child.stderr.on("data", (chunk) => {
		console.error(`[native-capture] ${String(chunk).trim()}`);
	});
	child.on("exit", (code) => {
		nativeCapture = null;
		metrics.push({
			scope: "capture",
			name: "native_capture_exits",
			value: 1,
			unit: "count",
			tags: { code: String(code ?? "signal") },
		});
	});
}

function currentState() {
	return {
		hostUrl,
		clients: [...clients.values()].map(
			({ clientId, transport, connectedAt }) => ({
				clientId,
				transport,
				connectedAt,
			}),
		),
		control: input.state(),
		metrics: metrics.summaries(),
	};
}

function createWindow(): void {
	rendererReady = false;
	mainWindow = new BrowserWindow({
		width: 1160,
		height: 780,
		minWidth: 940,
		minHeight: 620,
		title: "Tailview Host",
		webPreferences: {
			preload: join(mainDir, "../preload/index.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
		},
	});

	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		shell.openExternal(url);
		return { action: "deny" };
	});

	mainWindow.webContents.on("did-finish-load", () => {
		console.log("[renderer] did-finish-load");
		metrics.push({
			scope: "host",
			name: "renderer_loaded",
			value: 1,
			unit: "count",
		});
	});
	mainWindow.webContents.on(
		"console-message",
		(_event, level, message, line, sourceId) => {
			console.log(`[renderer:${level}] ${message} ${sourceId}:${line}`);
			metrics.push({
				scope: "host",
				name: "renderer_console",
				value: 1,
				unit: "count",
			});
		},
	);
	mainWindow.webContents.on("render-process-gone", (_event, details) => {
		console.error(`[renderer:gone] ${details.reason}`);
		metrics.push({
			scope: "host",
			name: "renderer_gone",
			value: 1,
			unit: "count",
			tags: { reason: details.reason },
		});
	});
	mainWindow.webContents.on(
		"did-fail-load",
		(_event, errorCode, errorDescription, validatedUrl) => {
			console.error(
				`[renderer:load-failed] ${errorCode} ${errorDescription} ${validatedUrl}`,
			);
			metrics.push({
				scope: "host",
				name: "renderer_load_failed",
				value: 1,
				unit: "count",
				tags: { errorCode: String(errorCode) },
			});
		},
	);

	if (process.env.ELECTRON_RENDERER_URL) {
		mainWindow
			.loadURL(process.env.ELECTRON_RENDERER_URL)
			.then(() => {
				console.log(`[renderer] loaded ${process.env.ELECTRON_RENDERER_URL}`);
			})
			.catch((error: unknown) => {
				console.error(
					error instanceof Error ? error.message : "Renderer load failed",
				);
			});
	} else {
		const rendererPath = join(mainDir, "../renderer/index.html");
		mainWindow
			.loadFile(rendererPath)
			.then(() => {
				console.log(`[renderer] loaded ${rendererPath}`);
			})
			.catch((error: unknown) => {
				console.error(
					error instanceof Error ? error.message : "Renderer load failed",
				);
			});
	}
}

app.whenReady().then(() => {
	app.setName("Tailview");
	createWindow();
	startHostServer();
	startNativeCapture();

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on("window-all-closed", () => {
	nativeCapture?.kill();
	if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("host-state", () => currentState());
ipcMain.handle("list-sources", async () => {
	try {
		const sources = await desktopCapturer.getSources({
			types: ["screen", "window"],
			thumbnailSize: { width: 360, height: 220 },
		});
		return sources.map((source) => ({
			id: source.id,
			name: source.name,
			thumbnail: source.thumbnail.toDataURL(),
		}));
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "Failed to list capture sources",
		);
		metrics.push({
			scope: "capture",
			name: "source_list_errors",
			value: 1,
			unit: "count",
		});
		return [];
	}
});
ipcMain.handle("set-control-enabled", (_event, enabled: boolean) => {
	input.setEnabled(Boolean(enabled));
	const state = currentState();
	for (const client of clients.values()) sendJson(client.ws, hostHello());
	return state;
});
ipcMain.on("renderer-ready", () => {
	rendererReady = true;
	metrics.push({
		scope: "host",
		name: "renderer_ready",
		value: 1,
		unit: "count",
	});
	replayClientsToRenderer();
});
ipcMain.on(
	"host-message",
	(
		_event,
		message:
			| (ControlMessage & { clientId?: string })
			| ({ type: "frame"; clientId?: string } & Record<string, unknown>),
	) => {
		const target = message.clientId ? clients.get(message.clientId) : null;
		if (target) {
			sendJson(target.ws, message);
			return;
		}
		for (const client of clients.values()) sendJson(client.ws, message);
	},
);
ipcMain.on("host-binary", (_event, clientId: string, packet: Uint8Array) => {
	const target = clients.get(clientId);
	if (!target || target.ws.readyState !== target.ws.OPEN) return;
	target.ws.send(Buffer.from(packet));
	metrics.push({
		scope: "transport",
		name: "egress_bytes",
		value: packet.byteLength,
		unit: "bytes",
		tags: { transport: target.transport },
	});
});
ipcMain.on("host-input", (_event, rawEvent) => {
	const parsed = InputEventSchema.safeParse(rawEvent);
	if (!parsed.success) return;
	input.inject(parsed.data);
});
ipcMain.on("host-metric", (_event, sample) => {
	metrics.push(sample);
});
