import type {
	ControlMessage,
	InputEvent,
	JsonFrame,
	PatchFrame,
} from "@tailview/protocol";
import { contextBridge, ipcRenderer } from "electron";

type HostOutboundMessage = ControlMessage | JsonFrame;

const api = {
	getHostState: () => ipcRenderer.invoke("host-state"),
	listSources: () => ipcRenderer.invoke("list-sources"),
	setControlEnabled: (enabled: boolean) =>
		ipcRenderer.invoke("set-control-enabled", enabled),
	sendHostMessage: (message: HostOutboundMessage) =>
		ipcRenderer.send("host-message", message),
	sendHostBinary: (clientId: string, packet: Uint8Array) =>
		ipcRenderer.send("host-binary", clientId, packet),
	injectInput: (event: InputEvent) => ipcRenderer.send("host-input", event),
	sendMetric: (sample: unknown) => ipcRenderer.send("host-metric", sample),
	rendererReady: () => ipcRenderer.send("renderer-ready"),
	onClientMessage: (callback: (message: ControlMessage) => void) => {
		const handler = (
			_event: Electron.IpcRendererEvent,
			message: ControlMessage,
		) => callback(message);
		ipcRenderer.on("client-message", handler);
		return () => {
			ipcRenderer.off("client-message", handler);
		};
	},
	onHostState: (callback: (state: unknown) => void) => {
		const handler = (_event: Electron.IpcRendererEvent, state: unknown) =>
			callback(state);
		ipcRenderer.on("host-state", handler);
		return () => {
			ipcRenderer.off("host-state", handler);
		};
	},
	onNativePatchFrame: (callback: (frame: PatchFrame) => void) => {
		const handler = (_event: Electron.IpcRendererEvent, frame: PatchFrame) =>
			callback(frame);
		ipcRenderer.on("native-patch-frame", handler);
		return () => {
			ipcRenderer.off("native-patch-frame", handler);
		};
	},
};

contextBridge.exposeInMainWorld("tailview", api);

export type TailviewDesktopApi = typeof api;
