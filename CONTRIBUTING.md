# 开发、仓库与发布指南

`dou-bot` SDK 与在线文档站统一在 [abandon-jw3/dou-bot](https://github.com/abandon-jw3/dou-bot) 维护。面向使用者的全部指南、API 参考与可运行示例统一维护在 `website/` 并发布到 [在线用户文档](https://abandon-jw3.github.io/dou-bot/)；本文件只记录仓库维护与发版流程。

## 仓库边界

| 路径         | 职责                                       | 依赖与产物                                                          |
| ------------ | ------------------------------------------ | ------------------------------------------------------------------- |
| `framework/` | `dou-bot` SDK、测试与配套技能              | 独立锁文件和 `node_modules`；`dist/` 为 SDK 产物；唯一 npm 发行目录 |
| `website/`   | VitePress 用户文档、可运行教程与浏览器验证 | 独立安装 `dou-bot` 包；产物位于 `docs/.vitepress/dist/`             |

- `website/` 安装独立的打包产物，不使用 npm workspaces、跨工程 `node_modules` 共享或源码路径链接。
- 根 `package.json` 名为 `dou-bot-repository`（`private: true`），仅提供跨工程命令，根目录无需 `npm install`。

## 环境与全量检查

统一使用 Node.js **24.21.0**（[.nvmrc](.nvmrc)）、npm **11.19.0** 和 TypeScript **5.9.3**（SDK 支持 `>=24.0.0 <25`）。

在仓库根目录执行：

```sh
npm run install:all
npm run check:all
npm --prefix website exec -- playwright install chromium
npm run docs:test:browser
```

在 `framework/` 目录执行 SDK 检查：

```sh
cd framework
npm ci --ignore-scripts
npm run check
npm run coverage
```

- `check` 依次执行 ESLint、格式检查、链接检查、构建、本地 API 检查、单元测试与 tarball 独立消费者检查。
- `framework/` 的 `npm run check:api` 将本地 `dist/` 两个入口的导出名和声明与 [公开 API 索引](website/docs/api/types.md) 对照。`website/` 的 `npm run api:check` 独立校验文档站安装的 SDK。计划变更公开 API 时，先用待发布的 SDK 生成并审阅索引。
- PostgreSQL 集成测试通过 `TEST_DATABASE_*` 环境变量运行 `npm run test:database`。
- 配套技能位于 [framework/skills/dou-bot/SKILL.md](framework/skills/dou-bot/SKILL.md)。

## CI 与文档部署

唯一工作流为 [.github/workflows/ci.yml](.github/workflows/ci.yml)：

- SDK 在 Windows/Linux 与 Node 24.0.0 / `.nvmrc` 矩阵运行 `check:build`、`coverage` 与 `test:package`。
- PostgreSQL 集成测试在独立 PostgreSQL 17 服务上运行（`npm run test:database`）。
- 文档站在双平台运行 `npm run check`、`npm audit --audit-level=moderate` 及 Linux Chromium 浏览器测试；`main` 非 PR 全部通过后自动部署 GitHub Pages（`base: '/dou-bot/'`）。

### 文档工具依赖维护

- `website/` 使用 VitePress **1.6.4**，在 `website/package.json` 的 `overrides` 中显式固定 `vite` 为 **6.4.6** 以消除上游安全告警，保持 `npm audit --audit-level=moderate` 为 0 告警；文档工具依赖严格隔离在 `website/` 内。

## npm 发布流程

仅从 `framework/` 构建、验收并发布 `dou-bot`（CI 不自动发布 npm）。

1. **打包与验收**（`framework/` 下同一 shell）：

   ```sh
   npm ci --ignore-scripts
   npm run check:build
   npm run coverage
   version=$(node -p "require('./package.json').version")
   release_dir="work/release/$version"
   tarball="./$release_dir/dou-bot-$version.tgz"
   mkdir -p "$release_dir"
   npm pack --ignore-scripts --pack-destination "$release_dir"
   npm run test:package -- "--tarball=$tarball"
   ```

   - 打包产物仅包含 `dist/`、`README.md`、`LICENSE`、`NOTICE`。

2. **预览与发布**：

   ```sh
   case "$version" in
     *-*) tag=next ;;
     *) tag=latest ;;
   esac
   npm publish "$tarball" --dry-run --ignore-scripts --tag "$tag" --access public --registry=https://registry.npmjs.org/
   npm publish "$tarball" --ignore-scripts --tag "$tag" --access public --registry=https://registry.npmjs.org/
   ```

3. **同步文档站与打标签**：
   - 未发布前如需本地联调文档站：在 `framework/` 运行 `node scripts/prepare-user-sdk.mjs`，再在 `website/` 安装 `./vendor/dou-bot-source.tgz` 并运行 `npm run api:generate`。
   - 正式发布后：核对 registry 版本与 SHA-256 / SHA-512 integrity，将 `website/` 切换回精确 registry 版本并同步 `vendor/sdk.json`、锁文件与 API 索引（详见 [website/README.md](website/README.md)），在根目录跑通 `npm run check:all` 与 `npm run docs:test:browser`，最后打 `v<version>` 标签并推送。
