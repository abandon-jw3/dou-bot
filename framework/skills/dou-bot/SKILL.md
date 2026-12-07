---
name: dou-bot
description: '使用 dou-bot 开发 QQ 官方群聊和私聊机器人。在应用项目中添加命令、附件处理、多轮对话、权限与群禁言、多账号通知和业务数据查询，并测试、排查这些功能。'
---

# 用 dou-bot 开发 QQ 机器人

使用 dou-bot 最新 API 编写机器人业务，沿用应用已有的模块、权限和命令习惯。

## 开始工作

1. 查看应用的 `package.json`、启动入口和模块注册位置。
2. 按用户的输入方式、期望回复和目标账号选择功能；在应用目录修改业务代码。
3. 业务从 `dou-bot` 导入，测试从 `dou-bot/testing` 导入。技能可单独复制使用，无需框架源码仓库。
4. 运行应用已有的构建与相关测试；真实 QQ、数据库和外部服务联调按本次任务范围执行。

## 按需求读取

| 要做的事                             | 参考                                             |
| ------------------------------------ | ------------------------------------------------ |
| 启动机器人、组织模块和服务           | [项目与服务](references/project.md)              |
| 添加命令、处理参数和别名             | [命令与参数](references/commands.md)             |
| 限制权限、群禁言、回复图片、添加按钮 | [权限与交互](references/runtime.md)              |
| 等待下一条回答或附件                 | [多轮对话](references/prompts.md)                |
| 接收图片或文档、读取用户和群信息     | [附件与身份](references/attachments-identity.md) |
| 预先查询或懒加载本次请求的数据       | [上下文中间件](references/context.md)            |
| 选择发送账号、接入后台通知           | [多机器人](references/multi-bot.md)              |
| 使用数据库或 ORM、部署和排查延迟     | [数据与运行](references/operations.md)           |
| 测试命令和交互、定位收发问题         | [测试与排错](references/testing.md)              |

只读取当前任务相关的参考页。可复制的业务模块和测试位于 `assets/`，从对应参考页进入。

## 编写业务时

- 用传统装饰器和构造元数据；注入类保留值导入。新项目的编译配置见项目指南。
- Provider 在多个账号和请求之间共享；当前账号、用户、群和 Context 通过方法参数传递。
- 命令、附件和按钮回复优先直接返回消息或调用 `ctx.reply()`（按钮使用 `event_id` 被动回复）；后台通知保存完整 `ctx.target`，通过 `MessageSender` 发送。
- 全局基础设施模块使用 `@Module({ global: true })`，应用级配置、全局中间件和统一异常回复使用 `AppOptions.providers` / `middlewares` / `onHandlerError`，避免静态配置单例和逐方法 `try/catch`。
- 同一真实群在不同机器人下的 OpenID 不能互换；业务记录按账号、场景和 OpenID 区分。
- 数据库支持 **SQLite**（Node 24 内置 `node:sqlite`，单机零运维，注入 `SqliteDatabase`）与 **PostgreSQL**（多实例共享，首次/升级显式 `migrateDatabase`，注入 `Database`）；框架默认持久化近 30 天群活跃成员（注入只读 `GroupMembers` 查询 `list` / `get` / `count`；开通群成员事件权限且 WS 显式包含 `1 << 24` intents 或使用 Webhook 时，收到 `GROUP_MEMBER_REMOVE` 自动删除），业务表和任务持久化由应用管理。
- `Slot.match/normalize` 只做同步转换；异步查询放 Service 或 `prepare/provide`。
- 异步工作明确等待并传递取消信号；外部 WS/定时器在应用就绪后启动、停止时清理。
- Context 只用于本次处理；后台任务保存业务数据，不保存旧 Context。

## 完成后说明

用简短条目给出使用指令、配置或运行方式、实际验证结果。分别说明离线测试、真实接口和 QQ 客户端确认的范围；未实测的行为直接说明。
