import react from "@astrojs/react";
import { defineConfig } from "astro/config";

export default defineConfig({
	integrations: [react()],
	server: {
		host: "0.0.0.0",
		port: 4321,
	},
	vite: {
		server: {
			strictPort: true,
		},
	},
});
