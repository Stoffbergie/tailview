import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

export default defineConfig({
	integrations: [react()],
	server: {
		host: "0.0.0.0",
		port: 4321,
	},
	vite: {
		plugins: [tailwindcss()],
		server: {
			allowedHosts: ["main.tail0f70a4.ts.net"],
			strictPort: true,
		},
	},
});
