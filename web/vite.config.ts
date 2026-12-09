import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (id.includes("react-router") || id.includes("react-dom") || id.includes("/react/")) return "vendor-react";
          if (id.includes("@xterm/")) return "vendor-xterm";
          if (id.includes("@codemirror/") || id.includes("@lezer/") || id.includes("@uiw/react-codemirror")) return "vendor-codemirror";
          if (id.includes("lucide-react")) return "vendor-icons";
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3001",
      "/ws": {
        target: "http://localhost:3001",
        ws: true,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("error", (err: any) => {
            if (err?.code === "ECONNRESET" || err?.code === "EPIPE") return;
            // eslint-disable-next-line no-console
            console.error("[vite ws proxy] error", err);
          });
        },
      },
      "/health": "http://localhost:3001",
    },
  },
});
