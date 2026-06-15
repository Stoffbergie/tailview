import type { ControlMessage, InputEvent } from "@tailview/protocol";
import { contextBridge, ipcRenderer } from "electron";

const api = {
	getHostState: () => ipcRenderer.invoke("host-state"),
	listSources: () => ipcRenderer.invoke("list-sources"),
	sendHostMessage: (message: ControlMessage) =>
		ipcRenderer.send("host-message", message),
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
};

contextBridge.exposeInMainWorld("tailview", api);

export type TailviewDesktopApi = typeof api;
