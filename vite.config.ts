import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  // signalsmith-stretch serialises its AudioWorklet processor from function
  // source; esbuild's class-field lowering would inject a `__publicField`
  // helper that does not exist inside the worklet. Serve it untouched, and
  // build for a target with native class fields (Electron 30 = Chromium 124).
  optimizeDeps: { exclude: ['signalsmith-stretch'] },
  build: { target: 'es2022' },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring tauri errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
