# 贡献指南

## 环境

- Node `>=26.13.1`，npm `>=11`（`package.json` 的 `engines` 为准）。
- Windows / Linux / macOS 均可开发；CI 在 linux + windows 双平台跑门禁。

## 常用命令

```powershell
npm install              # 完整安装（原生二进制需要 lifecycle 脚本）
npm run dev              # 桌面开发（electron-vite dev）
npm test                 # 全量单测
npm run test:watch       # 单测监听
npm run check            # 静态门禁（格式 + 专项检查 + lint + 类型检查）
npm run verify           # 完整门禁（check + 单测）
npm run build            # electron-vite build + check-bundle
```

`npm run format` / `npm run lint` / `npm run typecheck` 仍可单独执行；只跑某个专项检查时直接用 `node scripts/check-<name>.ts`。

## 约定

- 提交信息遵循 Conventional Commits，版本号口径见 `AGENTS.md` 与 `.agents/skills/commit/`。
- 代码风格由 prettier 强制（4 空格、单引号、无分号、尾逗号）；注释与 JSDoc 用中文。
- UI 只用 `src/renderer/design-system` 的 `--px-*` Token，裸色值/裸层级会被门禁拦截。
- 公共导出必须带「紧邻且含中文」的 JSDoc（`npm run check` 的 `jsdoc` 项强制）。
- 数据层（`src/main/engine/data`）改动前先读 `.agents/skills/album-data/SKILL.md`。

## 提交前

```powershell
npm run verify
```

全部通过再提 PR；CI 会重复执行相同门禁（linux + windows）。

## 签名与发布

推送 `v*` 标签会触发 `release.yml`：先跑完整 `verify`，再由 electron-builder 按平台出包并验签。

- **本地不保存任何签名证书**：工作区（含被忽略目录）不落 PFX/p12/证书私钥。
- **本地打包始终不签名**：`scripts/desktop-builder.ts` 在非 GitHub Actions 环境会清除全部签名/公证环境变量（`CSC_*` / `WIN_CSC_*` / `MAC_CSC_*` / `APPLE_*`），本地出包仅用于开发验证。
- **签名只在 GitHub Actions 中进行**，证书只存放在仓库的加密 Secrets 中，由 `release.yml` 按平台注入。

### GitHub Actions secrets

- Windows 自签证书（或正式证书）：`WIN_CSC_LINK` 为 PFX 文件的 Base64 字符串，`WIN_CSC_KEY_PASSWORD` 为私钥密码。
- macOS 正式证书：`MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`；公证另需 `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`。
- 未配置对应平台签名 secrets 时自动跳过签名与验签；Windows 自签证书无需把证书装进系统信任库，更新端由 `src/main/util/update-signature.ts` 固定到当前应用签名证书完成私有信任。

在仓库 `Settings → Secrets and variables → Actions` 添加上述 secrets（或使用 `gh secret set`）；PFX 需先在受控机器上转为单行 Base64 后再写入 `WIN_CSC_LINK`，不要把证书文件提交到仓库。
