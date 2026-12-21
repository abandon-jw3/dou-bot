---
name: dou-bot
description: '使用 dou-bot 开发、测试和排查 QQ 官方群聊与私聊机器人业务，涵盖命令、提及与引用、附件、多轮对话、按钮授权、群禁言、群设置、机器人权限与角色变更、多账号通知和数据查询。'
---

# 用 dou-bot 开发 QQ 机器人

按应用实际安装的 dou-bot 版本编写业务，沿用已有的模块、权限和命令习惯。

## 开始工作

1. 查看应用的 `package.json`、锁文件、启动入口和模块注册位置。版本有疑问时运行 `npm ls dou-bot`，对照已安装包的公开声明。
2. 按用户的输入方式、期望回复和目标账号选择功能；在应用目录修改业务代码。
3. 业务从 `dou-bot` 导入，测试从 `dou-bot/testing` 导入。技能可单独复制使用，无需框架源码仓库。
4. 运行应用已有的构建与相关测试；真实 QQ、数据库和外部服务联调按本次任务范围执行。

## 按需求读取

| 要做的事                             | 参考                                             |
| ------------------------------------ | ------------------------------------------------ |
| 启动机器人、组织模块和服务           | [项目与服务](references/project.md)              |
| 添加命令、处理参数和别名             | [命令与参数](references/commands.md)             |
| 权限、禁言、图片、按钮、原始事件监听 | [权限与交互](references/runtime.md)              |
| 等待下一条回答或附件                 | [多轮对话](references/prompts.md)                |
| 接收附件、识别提及和引用、读取身份   | [附件与身份](references/attachments-identity.md) |
| 预先查询或懒加载本次请求的数据       | [上下文中间件](references/context.md)            |
| 群设置、权限与角色变更、多账号通知   | [多机器人](references/multi-bot.md)              |
| 使用数据库或 ORM、部署和排查延迟     | [数据与运行](references/operations.md)           |
| 测试命令和交互、定位收发问题         | [测试与排错](references/testing.md)              |

只读取当前任务相关的参考页。可复制的业务模块和测试位于 `assets/`，从对应参考页进入。

## 编写业务时

- 用传统装饰器和构造元数据；注入类保留值导入。新项目的编译配置见项目指南。
- Provider 在多个账号和请求之间共享；当前账号、用户、群和 Context 通过方法参数传递。
- 命令与附件处理器可返回消息或调用 `ctx.reply()`。按钮被动回复需要 `ctx.eventId`，确认点击用 `ctx.ack()`。后台通知保存完整 `ctx.target`，通过 `MessageSender` 发送。需要主动发送时显式设置 `passive: 'never'`。
- 群管理要分清操作者和操作目标。从结构化提及或已核实的同群消息记录取得目标 OpenID。目标不明时先请用户明确 @ 一位成员。
- 全局基础设施模块使用 `@Module({ global: true })`，应用级配置、全局中间件和统一异常回复使用 `AppOptions.providers` / `middlewares` / `onHandlerError`，避免静态配置单例和逐方法 `try/catch`。
- 同一真实群在不同机器人下的 OpenID 不能互换；业务记录按账号、场景和 OpenID 区分。
- 按数据库后端注入 `SqliteDatabase` 或 `Database`。只读的 `GroupMembers` 提供近期群活跃记录。业务表、订阅和任务持久化由应用管理。
- `Slot.match/normalize` 只做同步转换；异步查询放 Service 或 `prepare/provide`。
- 异步工作明确等待并传递取消信号；外部 WS/定时器在应用就绪后启动、停止时清理。
- Context 只用于本次处理。日志与测试使用脱敏样本，排除凭证、`message_scene.ext` 中的 `auth_token`、真实身份和附件链接。

## 完成后说明

用简短条目给出使用指令、配置或运行方式、实际验证结果。分别说明离线测试、真实接口和 QQ 客户端确认的范围；未实测的行为直接说明。

2.5 统一身份见[身份参考](references/attachments-identity.md)，按钮能力见[权限与交互](references/runtime.md)。开启统一身份前确保框架库已到 v3（SQLite 默认 `autoMigrate: true` 自动升级；PostgreSQL 或关闭自动迁移的 SQLite 先执行 `migrateDatabase`），使用原生 `IdentityService` 和只读上下文，保留发送地址与权限检查。
