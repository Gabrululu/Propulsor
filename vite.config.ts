/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
  },
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
  },
  plugins: [
    react(),
    // Installable app + push notifications. The service worker (src/sw.ts)
    // only caches the app's own files, never balances or API responses.
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      registerType: "autoUpdate",
      // Registered by src/lib/pwa.ts, which skips the Lovable editor preview
      injectRegister: false,
      devOptions: { enabled: false },
      injectManifest: {
        // The ZK proving files are large and only some users need them
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        globIgnores: ["**/zk/**", "**/og-image.png", "**/propulsor.png", "**/snarkjs-*.js"],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
      },
      manifest: {
        name: "Propulsor",
        short_name: "Propulsor",
        description: "Separa y protege tu dinero automáticamente.",
        lang: "es",
        start_url: "/dashboard",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        background_color: "#1e1a1b",
        theme_color: "#1e1a1b",
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
          { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@/integrations/supabase/client": path.resolve(__dirname, "./src/lib/supabase/client.ts"),
      "@": path.resolve(__dirname, "./src"),
    },
  },
  optimizeDeps: {
    include: ["snarkjs"],
    esbuildOptions: {
      // snarkjs uses globalThis.crypto — available in modern browsers and Node 20+
      target: "es2022",
    },
  },
  build: {
    rollupOptions: {
      // snarkjs is large (~2MB) — split it into its own chunk so it only loads on ZK pages
      output: {
        manualChunks: {
          snarkjs: ["snarkjs"],
        },
      },
    },
  },
});
