import { defineConfig, loadEnv, normalizePath } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const web = mode === "web";
  const webRoot = path.resolve(__dirname, "src/platform/web");
  const origin = web && loadEnv(mode, __dirname, "PIC_AGENT_").PIC_AGENT_ORIGIN;
  return {
    plugins: [react(), web && {
      name: "studio-title",
      transformIndexHtml: html => html.replace("<title>Lumina</title>", "<title>画布</title>"),
    }, !web && {
      name: "desktop-module-boundary",
      apply: "build",
      moduleParsed({ id }) {
        if (normalizePath(id).startsWith(normalizePath(webRoot) + "/")) {
          this.error("Desktop build imported a web module: " + id);
        }
      },
    }],
    ...(web && { base: "/studio/", build: { outDir: "dist-web" } }),

    // Let the DOM test environment own localStorage, including on Node 26.
    test: {
      setupFiles: ["./tests/setupDom.ts"],
      execArgv: ["--no-experimental-webstorage"],
    },

    resolve: {
      alias: {
        ...(web && {
          "@/App": path.join(webRoot, "Studio.tsx"),
          "@/platform/support": path.join(webRoot, "commands.ts"),
          "@tauri-apps/api": webRoot,
          "@tauri-apps/plugin-dialog": path.join(webRoot, "plugin-dialog.ts"),
          "@tauri-apps/plugin-opener": path.join(webRoot, "plugin-opener.ts"),
        }),
        "@": path.resolve(__dirname, "./src"),
      },
    },

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent Vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    server: web ? {
      port: 55630,
      strictPort: true,
      proxy: origin ? { "/api": { target: origin, changeOrigin: true } } : undefined,
    } : {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        // 3. tell Vite to ignore watching `src-tauri`
        ignored: ["**/src-tauri/**"],
      },
    },
  };
});
