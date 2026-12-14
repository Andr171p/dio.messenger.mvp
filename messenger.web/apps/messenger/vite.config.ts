import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, transformWithEsbuild } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ command, mode }) => {
  if (command === "build" && mode === "production") {
    const env = loadEnv(mode, rootDir, "VITE_");
    for (const key of env.VITE_RUNTIME_CONFIG === "1"
      ? []
      : ["VITE_MESSENGER_API_URL", "VITE_DIODESK_API_URL", "VITE_DIODESK_WEB_URL"]) {
      const url = URL.canParse(env[key] ?? "") ? new URL(env[key]!) : null;
      if (
        !url ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(url.hostname)
      ) {
        throw new Error(
          `${key} must be a non-local HTTPS origin for production builds`,
        );
      }
    }
    if (
      env.VITE_TELEMETRY_URL &&
      (!URL.canParse(env.VITE_TELEMETRY_URL) ||
        new URL(env.VITE_TELEMETRY_URL).protocol !== "https:")
    ) {
      throw new Error("VITE_TELEMETRY_URL must use HTTPS");
    }
  }

  return {
    plugins: [
      react(),
      {
        name: "messenger-notification-worker",
        async buildStart() {
          if (command !== "build") return;
          const file = path.resolve(rootDir, "src/notifications-sw.ts");
          this.addWatchFile(file);
          const script = await transformWithEsbuild(readFileSync(file, "utf8"), file, {
            format: "iife",
            target: "es2022",
          });
          this.emitFile({
            type: "asset",
            fileName: "notifications-sw.js",
            source: script.code,
          });
        },
        async configureServer(server) {
          const file = path.resolve(rootDir, "src/notifications-sw.ts");
          server.middlewares.use("/notifications-sw.js", async (_request, response) => {
            const script = await transformWithEsbuild(
              readFileSync(file, "utf8"),
              file,
              { format: "iife" },
            );
            response.setHeader("Content-Type", "application/javascript");
            response.end(script.code);
          });
        },
      },
      VitePWA({
        registerType: "prompt",
        injectRegister: false,
        includeAssets: ["favicon.svg"],
        manifest: {
          name: "DIO Messenger",
          short_name: "Messenger",
          theme_color: "#222222",
          background_color: "#222222",
          display: "standalone",
          start_url: "/",
          icons: [
            {
              src: "/brand/dios-mark.png",
              sizes: "1024x1024",
              type: "image/png",
            },
          ],
        },
        workbox: {
          clientsClaim: true,
          importScripts: ["/notifications-sw.js"],
          globPatterns: ["**/*.{js,css,html,ico,png,svg,jpg}"],
          navigateFallback: "/index.html",
          navigateFallbackDenylist: [
            /^\/api(?:\/|$)/,
            /^\/v1(?:\/|$)/,
            /^\/messenger-media(?:\/|$)/,
            /\/messenger-runtime\.json$/,
          ],
        },
      }),
    ],
    resolve: {
      alias: [
        {
          find: "@dio/messenger-ui/tokens.css",
          replacement: path.resolve(
            rootDir,
            "../../packages/messenger-ui/src/tokens/tokens.css",
          ),
        },
        {
          find: "@dio/messenger-core",
          replacement: path.resolve(
            rootDir,
            "../../packages/messenger-core/src/index.ts",
          ),
        },
        {
          find: "@dio/messenger-ui",
          replacement: path.resolve(
            rootDir,
            "../../packages/messenger-ui/src/index.ts",
          ),
        },
      ],
    },
    server: {
      port: 5173,
    },
  };
});
