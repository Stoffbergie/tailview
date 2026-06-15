import { defineConfig } from "vite";

const extraAllowedHosts =
	process.env.TAILVIEW_ALLOWED_HOSTS?.split(",")
		.map((host) => host.trim())
		.filter(Boolean) ?? [];

export default defineConfig({
	server: {
		allowedHosts: ["main.tail0f70a4.ts.net", ...extraAllowedHosts],
	},
});
