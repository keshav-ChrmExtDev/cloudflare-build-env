import { defineConfig } from "wxt";

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
	srcDir: "src",
	modules: ["@wxt-dev/module-svelte"],
	manifest: {
		name: "Workers env",
		description:
			"Paste a .env file and sync build or runtime variables and secrets to Cloudflare Workers.",
		permissions: ["storage"],
		host_permissions: ["https://dash.cloudflare.com/*"],
		action: {
			default_title: "Workers env",
		},
	},
});
