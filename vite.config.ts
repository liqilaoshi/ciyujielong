import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// base 用相对路径：构建产物可部署到任意子路径，
// 包括 GitHub Pages 的 https://用户名.github.io/仓库名/，邀请链接 ?room= 也正常。
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist" },
});
