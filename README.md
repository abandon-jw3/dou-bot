# dou-bot

面向 QQ 官方群聊和私聊的轻量 TypeScript 机器人框架，支持 WebSocket 与 Webhook。

> **dou-bot 2.9.0** 支持[原账号核验群身份、记录退群和恢复在群状态](https://abandon-jw3.github.io/dou-bot/guide/identity.html#group-lifecycle)，也可以与应用共用 PostgreSQL 事务。运行 `npm install --save-exact dou-bot@2.9.0` 安装。

## 开始使用

- [在线用户文档](https://abandon-jw3.github.io/dou-bot/)：安装、功能指南和 API。
- [SDK 安装与使用](framework/README.md)：功能总览与离线测试入口。
- [dou-bot 技能](framework/skills/dou-bot/SKILL.md)：辅助编写机器人业务。

## 项目目录

| 目录                              | 用途                           |
| --------------------------------- | ------------------------------ |
| [framework/](framework/README.md) | SDK、测试和配套技能            |
| [website/](website/README.md)     | VitePress 用户文档与可运行教程 |

- 两个工程独立安装依赖，没有 workspaces 或源码链接。
- 根 package.json 仅提供跨工程命令，无需在根目录执行 npm install。

## 在仓库中运行

环境：Node.js **24.21.0**（[.nvmrc](.nvmrc)）、npm **11.19.0**、TypeScript **5.9.3**。

```sh
npm run install:all
npm run check:all
```

- `install:all` 分别按两个锁文件安装。
- `check:all` 检查两个工程，不连接 QQ。

| 根目录命令                | 作用                      |
| ------------------------- | ------------------------- |
| npm run docs:dev          | 预览文档                  |
| npm run docs:build        | 构建文档                  |
| npm run docs:check        | 检查文档、API、示例和链接 |
| npm run docs:test:browser | 桌面和手机浏览器检查      |

SDK 命令在 `framework/` 中执行：

```sh
cd framework
npm run check
npm run build
```

## 参与开发

- [开发、仓库与发布指南](CONTRIBUTING.md)
- [文档站维护](website/README.md)

SDK、网站和技能均采用 [MIT](LICENSE)，上游声明见 [NOTICE](NOTICE)。
