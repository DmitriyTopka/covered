import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Static site: public/network.json is served as is. base "./" so it works on
// GitHub Pages under a sub-path.
export default defineConfig({ plugins: [react()], base: "./" });
