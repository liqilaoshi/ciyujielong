// 配置示例：复制内容到 public/config.js（源码部署）或 dist/config.js（静态部署）后填写。
// 主推：GitHub Pages 前端 + Supabase 后端，只需下面两项：
//   supabaseUrl      Supabase 控制台 → Project Settings → API → Project URL
//   supabaseAnonKey  同页的 anon public / publishable key（公开钥匙，可进 GitHub 仓库）
// 警告：service_role key 是最高权限密钥，绝不能放进前端或 GitHub，只能留在服务器/控制台。
window.__WORDCHAIN_CONFIG__ = {
  supabaseUrl: "https://你的项目编号.supabase.co",
  supabaseAnonKey: "填 anon public / publishable key",
  // 可选 Node 后端模式才填（Supabase 模式留空）：
  apiBase: "",
};
