# SDK 来源记录

本站使用 `framework/` 打包的 `dou-bot@2.3.0` 候选包，锁定到 `vendor/dou-bot-source.tgz`。运行 `npm ci` 即可按锁文件安装。

`sdk.json` 记录版本号、安装包 SHA-256 / integrity 与 `dist` 内容指纹。运行 `npm run verify:sdk` 可核对安装包、锁文件与实际安装内容。正式发布后按[发布流程](../../framework/docs/npm-release.md#发布后同步)切换到 npm 版本。
