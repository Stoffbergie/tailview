import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
	main: {
		plugins: [externalizeDepsPlugin()],
		build: {
			rollupOptions: {
				external: ["electron"],
				input: "src/main/index.ts",
			},
		},
	},
	preload: {
		plugins: [externalizeDepsPlugin()],
		build: {
			rollupOptions: {
				external: ["electron"],
				input: "src/preload/index.ts",
				output: {
					format: "cjs",
				},
			},
		},
	},
	renderer: {
		root: "src/renderer",
		plugins: [tailwindcss(), react()],
		build: {
			rollupOptions: {
				input: "src/renderer/index.html",
			},
		},
	},
});
