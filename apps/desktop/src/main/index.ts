import { execFile } from "node:child_process";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ClientHello,
	type ControlMessage,
	ControlMessageSchema,
	type HostHello,
	InputEventSchema,
	type KeyboardFocus,
} from "@tailview/protocol";
import { MetricBuffer, type MetricUnit } from "@tailview/telemetry";
import {
	app,
	BrowserWindow,
	clipboard,
	desktopCapturer,
	ipcMain,
	Menu,
	type MenuItemConstructorOptions,
	nativeImage,
	shell,
	Tray,
} from "electron";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { InputInjector } from "./input";

type ClientRecord = {
	clientId: string;
	transport: ClientHello["transport"];
	ws: WebSocket;
	connectedAt: number;
	userAgent?: string;
};

const mainDir = dirname(fileURLToPath(import.meta.url));
const metrics = new MetricBuffer(1200);
const clients = new Map<string, ClientRecord>();
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let hostUrl = "";
let rendererReady = false;
let keyboardFocusTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleTrayUpdate(): void {
	if (trayUpdateTimer) return;
	trayUpdateTimer = setTimeout(() => {
		trayUpdateTimer = null;
		updateTray();
	}, 250);
}

const input = new InputInjector(metrics, scheduleTrayUpdate);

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
	return process.env.TAILVIEW_BIND || "0.0.0.0";
}

function advertisedAddress(bind: string): string {
	if (bind === "0.0.0.0" || bind === "::" || bind === "") {
		return tailnetAddress() ?? "127.0.0.1";
	}
	return bind;
}

function sendControlMessage(ws: WebSocket, message: ControlMessage): void {
	if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function focusedTextRole(): Promise<string | null> {
	const script = `
tell application "System Events"
	set frontProcess to first process whose frontmost is true
	set focusedElement to value of attribute "AXFocusedUIElement" of frontProcess
	if focusedElement is missing value then return ""
	set roleValue to ""
	set subroleValue to ""
	try
		set roleValue to value of attribute "AXRole" of focusedElement
	end try
	try
		set subroleValue to value of attribute "AXSubrole" of focusedElement
	end try
	return roleValue & "|" & subroleValue
end tell
`;
	return new Promise((resolve) => {
		execFile("osascript", ["-e", script], { timeout: 800 }, (error, stdout) => {
			if (error) {
				resolve(null);
				return;
			}
			const value = stdout.trim();
			if (!value) {
				resolve(null);
				return;
			}
			const [role = "", subrole = ""] = value.split("|");
			const textRoles = new Set([
				"AXTextArea",
				"AXTextField",
				"AXComboBox",
				"AXSearchField",
			]);
			const textSubroles = new Set(["AXSearchField"]);
			resolve(
				textRoles.has(role) || textSubroles.has(subrole)
					? [role, subrole].filter(Boolean).join("/")
					: null,
			);
		});
	});
}

function scheduleKeyboardFocusProbe(clientId: string): void {
	if (keyboardFocusTimer) clearTimeout(keyboardFocusTimer);
	keyboardFocusTimer = setTimeout(() => {
		keyboardFocusTimer = null;
		void focusedTextRole().then((role) => {
			if (!role) return;
			const client = clients.get(clientId);
			if (!client) return;
			const message: KeyboardFocus = {
				type: "keyboard-focus",
				clientId,
				focused: true,
				role,
			};
			sendControlMessage(client.ws, message);
			metrics.push({
				scope: "input",
				name: "keyboard_focus_detected",
				value: 1,
				unit: "count",
				tags: { role },
			});
		});
	}, 120);
}

function hostHello(): HostHello {
	return {
		type: "host-hello",
		hostId: app.getName(),
		name: "Tailview Mac",
		transports: ["webrtc"],
		captureModes: ["screen"],
		controlEnabled: true,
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

function viewerUrl(): string {
	if (process.env.TAILVIEW_VIEWER_URL) return process.env.TAILVIEW_VIEWER_URL;
	if (!hostUrl) return "http://127.0.0.1:4321/";
	try {
		const url = new URL(hostUrl);
		url.port = process.env.TAILVIEW_WEB_PORT ?? "4321";
		url.pathname = "/";
		url.search = "";
		url.hash = "";
		return url.toString();
	} catch {
		return hostUrl;
	}
}

function allowedSessionOrigin(origin: string | undefined): boolean {
	if (!origin) return true;
	try {
		const candidate = new URL(origin);
		const viewer = new URL(viewerUrl());
		const host = new URL(hostUrl || "http://127.0.0.1:4177");
		return (
			candidate.origin === viewer.origin ||
			candidate.origin === host.origin ||
			candidate.hostname === "localhost" ||
			candidate.hostname === "127.0.0.1"
		);
	} catch {
		return false;
	}
}

function handleHttp(req: IncomingMessage, res: ServerResponse): void {
	if (req.url === "/" || req.url === "") {
		res.writeHead(302, { location: viewerUrl() });
		res.end();
		return;
	}
	if (req.url === "/health") {
		json(res, 200, {
			ok: true,
			hostUrl,
			viewerUrl: viewerUrl(),
			clients: [...clients.values()].map(
				({ clientId, transport, connectedAt, userAgent }) => ({
					clientId,
					transport,
					connectedAt,
					userAgent,
				}),
			),
			control: input.state(),
			metrics: metrics.summaries(),
		});
		return;
	}
	if (req.url === "/metrics") {
		json(res, 200, {
			samples: metrics.snapshot(),
			summaries: metrics.summaries(),
			control: input.state(),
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
		return ControlMessageSchema.parse(JSON.parse(buffer.toString("utf8")));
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

	wss.on("connection", (ws, req) => {
		let clientId = "";
		if (!allowedSessionOrigin(req.headers.origin)) {
			ws.close(1008, "Origin not allowed");
			return;
		}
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
				sendControlMessage(ws, hostHello());
				forwardToRenderer(message);
				updateTray();
				return;
			}

			if (message.type === "input") {
				input.inject(message.event);
				if (message.event.type === "pointer" && message.event.action === "up") {
					scheduleKeyboardFocusProbe(message.clientId);
				}
				return;
			}

			if (message.type === "telemetry") {
				metrics.push({
					scope: message.scope,
					name: message.name,
					value: message.value,
					unit: message.unit as MetricUnit,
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
			updateTray();
		});
	});

	server.listen(port, bind, () => {
		hostUrl = `http://${advertisedAddress(bind)}:${port}`;
		metrics.push({
			scope: "host",
			name: "started",
			value: 1,
			unit: "count",
			tags: { bind },
		});
		mainWindow?.webContents.send("host-state", currentState());
		updateTray();
	});
}

function currentState() {
	return {
		hostUrl,
		viewerUrl: viewerUrl(),
		clients: [...clients.values()].map(
			({ clientId, transport, connectedAt, userAgent }) => ({
				clientId,
				transport,
				connectedAt,
				userAgent,
			}),
		),
		control: input.state(),
		metrics: metrics.summaries(),
	};
}

function createTray(): void {
	tray = new Tray(nativeImage.createEmpty());
	tray.setTitle("Tailview");
	tray.setToolTip("Tailview active");
	tray.on("click", () => tray?.popUpContextMenu());
	updateTray();
}

function updateTray(): void {
	if (!tray) return;
	const control = input.state();
	const last = control.lastEvent
		? `${control.lastEvent.type}${control.lastEvent.action ? `:${control.lastEvent.action}` : ""}`
		: "none";
	const template: MenuItemConstructorOptions[] = [
		{ label: "Tailview active", enabled: false },
		{ label: `Viewer: ${viewerUrl()}`, enabled: false },
		{ type: "separator" },
		{
			label: "Open Viewer",
			click: () => void shell.openExternal(viewerUrl()),
		},
		{
			label: "Copy Viewer URL",
			click: () => clipboard.writeText(viewerUrl()),
		},
		{
			label: "Open Diagnostics",
			click: () =>
				void shell.openExternal(`${hostUrl || "http://127.0.0.1:4177"}/health`),
		},
		{ type: "separator" },
		{ label: `Clients: ${clients.size}`, enabled: false },
		{
			label: `Input: ${control.injected}/${control.received} injected`,
			enabled: false,
		},
		{ label: `Last input: ${last}`, enabled: false },
		{ type: "separator" },
		{ label: "Quit", click: () => app.quit() },
	];
	tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createWindow(): void {
	rendererReady = false;
	mainWindow = new BrowserWindow({
		width: 640,
		height: 360,
		show: false,
		skipTaskbar: true,
		title: "Tailview Host",
		webPreferences: {
			preload: join(mainDir, "../preload/index.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			backgroundThrottling: false,
		},
	});

	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		shell.openExternal(url);
		return { action: "deny" };
	});

	mainWindow.webContents.on("did-finish-load", () => {
		metrics.push({
			scope: "host",
			name: "renderer_loaded",
			value: 1,
			unit: "count",
		});
	});
	mainWindow.webContents.on(
		"console-message",
		(_event, _level, _message, _line, _sourceId) => {
			metrics.push({
				scope: "host",
				name: "renderer_console",
				value: 1,
				unit: "count",
			});
		},
	);
	mainWindow.webContents.on("render-process-gone", (_event, details) => {
		metrics.push({
			scope: "host",
			name: "renderer_gone",
			value: 1,
			unit: "count",
			tags: { reason: details.reason },
		});
	});
	mainWindow.webContents.on("did-fail-load", (_event, errorCode) => {
		metrics.push({
			scope: "host",
			name: "renderer_load_failed",
			value: 1,
			unit: "count",
			tags: { errorCode: String(errorCode) },
		});
	});

	if (process.env.ELECTRON_RENDERER_URL) {
		mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL).catch(() => {
			metrics.push({
				scope: "host",
				name: "renderer_load_failed",
				value: 1,
				unit: "count",
			});
		});
		return;
	}
	mainWindow.loadFile(join(mainDir, "../renderer/index.html")).catch(() => {
		metrics.push({
			scope: "host",
			name: "renderer_load_failed",
			value: 1,
			unit: "count",
		});
	});
}

app.whenReady().then(() => {
	app.setName("Tailview");
	createTray();
	createWindow();
	startHostServer();

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("host-state", () => currentState());
ipcMain.handle("list-sources", async () => {
	try {
		const sources = await desktopCapturer.getSources({
			types: ["screen"],
			thumbnailSize: { width: 1, height: 1 },
		});
		return sources.map((source) => ({
			id: source.id,
			name: source.name,
			thumbnail: source.thumbnail.toDataURL(),
		}));
	} catch {
		metrics.push({
			scope: "capture",
			name: "source_list_errors",
			value: 1,
			unit: "count",
		});
		return [];
	}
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
ipcMain.on("host-message", (_event, message: ControlMessage) => {
	const clientId = "clientId" in message ? message.clientId : "";
	const target = clientId ? clients.get(clientId) : null;
	if (target) {
		sendControlMessage(target.ws, message);
		return;
	}
	for (const client of clients.values()) sendControlMessage(client.ws, message);
});
ipcMain.on("host-input", (_event, rawEvent) => {
	const parsed = InputEventSchema.safeParse(rawEvent);
	if (!parsed.success) return;
	input.inject(parsed.data);
});
ipcMain.on("host-metric", (_event, sample) => {
	metrics.push(sample);
});
