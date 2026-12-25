# 贡献指南

## 环境

- Node `>=26.13.1`，npm `>=11`（`package.json` 的 `engines` 为准）。
- CI 在 Linux 上运行门禁与构建；仅推送标签时构建 Windows 与 Linux 发行包。

## 常用命令

```powershell
npm install              # 完整安装（原生二进制需要 lifecycle 脚本）
npm run dev              # 桌面开发（electron-vite dev）
npm test                 # 全量单测
npm run test:watch       # 单测监听
npm run check            # 静态门禁（格式 + 专项检查 + lint + 类型检查）
npm run verify           # 完整门禁（check + 单测）
npm run build            # electron-vite build
```

`npm run format` / `npm run lint` / `npm run typecheck` 仍可单独执行；只跑某个专项检查时直接用 `node scripts/check-<name>.ts`。

## 约定

- 提交信息由 `scripts/check-commit.ts` 与 CI 校验，日常格式为 `<type>(<scope>): <X.Y.Z+N> <中文摘要>`，scope 词表见该脚本。正式发版只保留一条 `<type>(scope): <X.Y.Z>`，例如 `chore(release): 0.3.0`；应用版本与正式发行标签也使用纯 `0.3.0` / `v0.3.0`，尾部的 `+N` 不作为正式版本号。
- 代码风格由 prettier 强制（4 空格、单引号、无分号、尾逗号）；注释与 JSDoc 用中文。
- UI 只用 `src/renderer/design-system` 的 `--px-*` Token，裸色值/裸层级会被门禁拦截。
- 公共导出必须带「紧邻且含中文」的 JSDoc（`npm run check` 的 `jsdoc` 项强制）。
- 数据层（`src/main/data`）改动前先读 `.agents/skills/feature/SKILL.md` 与对应 `test/main/` 契约单测。

## 提交前

```powershell
npm run verify
```

全部通过再提 PR；CI 会执行相同的 `npm run check`、`npm test` 与 `npm run build`（ubuntu-latest 单 job）。

## 签名与发布

推送 `v*` 标签会触发 `release.yml`：先跑完整 `verify` 与版本/标签一致性检查，再由 electron-builder 构建 Windows、Linux 发行包，并在验签后发布。更新说明在 `docs/releases/<版本>.md` 随标签维护。

- **本地不保存任何签名证书**：工作区（含被忽略目录）不落 PFX/p12/证书私钥。
- **本地打包始终不签名**：`scripts/desktop-builder.ts` 在非 GitHub Actions 环境会清除签名环境变量，本地出包仅用于开发验证。
- **签名只在 GitHub Actions 中进行**，证书只存放在仓库的加密 Secrets 中，由 `release.yml` 按平台注入。

### GitHub Actions secrets

- Windows 自签证书（或正式证书）：`WIN_CSC_LINK` 为 PFX 文件的 Base64 字符串，`WIN_CSC_KEY_PASSWORD` 为私钥密码。
- 正式版不再发布 macOS 构建；不再为 MAC 或 Apple 凭据配置发布 secrets。
- 未配置 Windows 签名 secrets 时自动跳过签名与验签；Windows 自签证书无需把证书装进系统信任库，更新端由 `src/main/util/update-signature.ts` 固定到当前应用签名证书完成私有信任。

在仓库 `Settings → Secrets and variables → Actions` 添加上述 secrets（或使用 `gh secret set`）；PFX 需先在受控机器上转为单行 Base64 后再写入 `WIN_CSC_LINK`，不要把证书文件提交到仓库。
