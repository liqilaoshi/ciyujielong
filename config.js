// 游戏运行时配置（部署后可直接改这个文件，不用重新构建）
// 主推组合：GitHub Pages 前端 + Supabase 后端。
//   supabaseUrl      Supabase 项目地址，如 "https://abcdefgh.supabase.co"
//   supabaseAnonKey  Supabase 的 anon / publishable key（公开钥匙，可以放进仓库）
// 两项都填好即进入 Supabase 模式：双人在线、教师后台（Supabase Auth 教师账号登录）。
// 绝不要把 service_role key、教师密码或任何密钥写进这个文件或 GitHub 仓库！
//
// 可选：Node 后端模式时改填 apiBase（后端完整地址，必须 https），supabase 两项留空。
// 三项全留空 = 纯静态降级模式：只能单人练习对电脑，教师数据存在浏览器本地。
window.__WORDCHAIN_CONFIG__ = {
  supabaseUrl: "https://yakbptfbhrconkcrutbm.supabase.co",
  supabaseAnonKey: "sb_publishable_fiq38TFv-XGU9Q4nEZyKRQ_Zbyc5WRG",
  apiBase: "",
};
