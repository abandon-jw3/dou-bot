# SDK 来源记录

当前文档站安装由 `framework/` 打包的 `dou-bot@2.2.1`，锁定到 `vendor/dou-bot-source.tgz`。运行 `npm ci` 可复现安装。

`sdk.json` 记录版本、依赖路径、SHA-256、SHA-512 integrity 与 `dist` 内容指纹。运行 `npm run verify:sdk` 核对安装包、锁文件和实际安装内容。发布到 npm 后按[发布流程](../../framework/docs/npm-release.md#发布后同步)切换到相同版本的 registry 包。
