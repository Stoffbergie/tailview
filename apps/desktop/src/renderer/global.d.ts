import type { TailviewDesktopApi } from "../preload";

declare global {
	interface Window {
		tailview: TailviewDesktopApi;
	}
}
