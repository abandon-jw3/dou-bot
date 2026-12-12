# npm 发布流程

仅从仓库的 `framework/` 目录构建、校验并发布 `dou-bot`。CI 只做验证，不自动发布 npm。

## 发布前检查与打包

在 `framework/` 目录下，用同一个 shell 完成打包、验收和预览。版本号取自当前 `package.json`。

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

- 以上三项检查覆盖 `npm run check` 的全部步骤，测试只运行一次并生成覆盖率。独立消费者检查会比对候选包与本次构建，并验证文件白名单、包内链接、本地密钥排除和技能示例。
- 若公开 API 有意变更，发布前单独评审 [主入口](public-api.d.ts) 和 [测试入口](testing-api.d.ts) 的契约差异。日常检查始终与已提交的独立契约比较。
- 打包产物只包含 `dist/`、`README.md`、`LICENSE`、`NOTICE` 与白名单使用指南，不包含测试、脚本、本地凭证或维护记录。

## 预览与上传

先用同一份已验收 tarball 执行预览：

```sh
npm publish "$tarball" --dry-run --ignore-scripts --access public --registry=https://registry.npmjs.org/
```

确认文件清单、版本号和完整性校验值无误，完成 `npm login` 并用 `npm whoami` 确认账号后正式发布：

```sh
npm publish "$tarball" --ignore-scripts --access public --registry=https://registry.npmjs.org/
```

## 发布后同步

1. 核对 npm registry 上的版本、tarball 下载地址、SHA-256 与 SHA-512 integrity 与验收产物一致。
2. 将 `website/` 切换为精确 registry 版本（移除本地 `vendor/dou-bot-source.tgz` 快照），同步 `vendor/sdk.json` 与锁文件。
3. 在 `website/` 运行 `npm run api:generate` 并核对 API 索引与版本文案，在仓库根目录运行 `npm run check:all` 和 `npm run docs:test:browser`。
4. 打上对应版本标签（`v` 加已发布的版本号）并推送。
