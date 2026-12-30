import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// React Compiler runs in the build too, so shipped code is compiled.
export default defineConfig({
  plugins: [react({ compiler: true })],
});
