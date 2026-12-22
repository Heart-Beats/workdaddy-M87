# WorkDaddy-M87

**WorkDaddy-M87** 是 WorkDaddy / CodeDaddy 桌面端增强工具的社区维护版，基于本机安装版 1.2.23 源码重建，原上游已停止维护。一套面板为 WorkBuddy、WorkBuddy AI、WorkBuddy Code CN、WorkBuddy Code 四种客户端提供多账号切换、账号池互通、会话同步、自动化任务、主题外观与会话指标。

**非官方开源项目**：与 WorkBuddy / WorkBuddy Code 官方无隶属关系。工具通过本机回环 CDP 注入面板，不修改官方安装包；账号、会话与配置全部保存在本机。

- **仓库**：[M87shaonv/workdaddy-M87](https://github.com/M87shaonv/workdaddy-M87)
- **镜像**：[M87monster/workdaddy-M87](https://gitee.com/M87monster/workdaddy-M87)
- 当前版本：`5.2.0.15`，`DAEMON_BUILD_ID = release-5.2.0.15-official-space-groups`
- **产品**：WorkDaddy、WorkDaddy AI、CodeDaddy CN、CodeDaddy，对应 `workbuddy-cn`、`workbuddy-ai`、`codebuddy-cn`、`codebuddy-intl`
- **适配客户端**：WorkBuddy Code CN，IDE 1.122.1 / genie 5.1.0；WorkBuddy Code
- **平台**：Windows 10/11、macOS 11+、Linux amd64 / arm64
- **源码**：`scripts/` 为唯一运行时，后台与面板逻辑使用 Node.js 和浏览器端 JavaScript

## 功能简介

- **多账号管理**：直接切换、账号总览、扫码登录、加密备份、积分不足自动切换、账号池互通
- **会话同步**：关闭、同步会话、共享会话池三种方式，支持连接图、定时任务同步、删除即同步与跨账号复制
- **自动化**：内置静默签到、连续登录奖励、派猫猫旅行、关闭首页弹窗四个模板，支持自建任务
- **增强功能**：免打扰、会话续写与暂存、消息索引、快捷短语、自定义图标与悬浮机器人
- **主题与界面**：主题接管、壁纸、六套主题样式、低负载模式、中英文切换
- **指标与模型**：daddy 小窗液面计、本轮与会话指标、额度灯与重置倒计时、模型额度估算、模型配置导入
- **运维能力**：电脑睡眠策略、存储占用清理、GitHub 与 Gitee 双源自动更新

## 下载与安装

- **GitHub Releases**：[下载安装包](https://github.com/M87shaonv/workdaddy-M87/releases)
- **Gitee 发行版**：[下载安装包](https://gitee.com/M87monster/workdaddy-M87/releases)

| 平台 | 安装包 |
| --- | --- |
| Windows 10/11 | Setup 安装版、Portable 便携版 |
| macOS 11+ | dmg |
| Linux amd64 / arm64 | deb，仅 GitHub 发布 |

发布页附带 `SHA256SUMS.txt`，下载后可先校验完整性。**Windows 与 macOS 安装包未签名**，首次运行可能被 SmartScreen 或系统拦截，确认文件来自发布页并核对摘要后继续即可。macOS 若提示应用已损坏，可执行 `xattr -dr com.apple.quarantine /Applications/WorkDaddy.app`。

数据目录按产品独立保存，位于系统应用数据根目录下：WorkDaddy 为 `WorkDaddy/`，WorkDaddy AI 为 `WorkDaddy/profiles/workbuddy-ai/`，CodeDaddy CN 为 `WorkDaddy/profiles/codebuddy-cn/`，CodeDaddy 为 `WorkDaddy/profiles/codebuddy-intl/`。守护进程支持通过环境变量 `WBSWITCH_DATA_DIR` 指定自定义数据目录。

## 快速上手

1. **安装并启动**：安装并启动 WorkDaddy，同时确保对应官方客户端已安装
2. **登录账号**：首次使用在官方客户端内正常登录
3. **添加账号**：需要更多账号时，在面板账号页通过系统浏览器扫码添加，授权成功后自动切换
4. **打开面板**：页面加载完成后面板自动注入，daddy 小窗入口位于输入工具栏的机器人图标

## 官方 CodeBuddy CLI 插件

官方独立命令行 `codebuddy` 支持插件扩展。本工具随包提供插件与桥接脚本，安装后可在 `codebuddy` 交互界面使用以下命令，并**自带每日自动签到**，无需打开 CodeDaddy 客户端。**仅支持国内版官方 CLI**。

| 命令 | 说明 |
| --- | --- |
| `/check` | 为全部账号一键签到，或只签指定账号，输出签到报告与汇总，含今日消耗与限流状态 |
| `/switch` | 列出账号并切换，也可直接指定账号 |
| `/limits` | 查看各账号限流模型、解除时间与剩余倒计时 |
| `/history` | 查看近 7、30、90 天积分消耗图表 |
| `/wdd` | 查看插件命令用法 |

命令输出中的积分使用四芒星标记 `✦ 积分`。

无需克隆仓库，下载 Release 安装包或便携包即可**一键安装**。需要 Node.js 18+，并已安装且登录过 WorkDaddy 或 CodeDaddy CN。

**Windows PowerShell**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/M87shaonv/workdaddy-M87/master/scripts/install-codebuddy-cli-plugin.ps1 | iex"
```

**macOS / Linux**：

```bash
curl -fsSL https://raw.githubusercontent.com/M87shaonv/workdaddy-M87/master/scripts/install-codebuddy-cli-plugin.sh | bash
```

GitHub 访问不畅时，可把上述地址中的 `raw.githubusercontent.com` 换成 `gitee.com/M87monster/workdaddy-M87/raw/master` 镜像源。

在便携包或客户端安装目录内运行命令时，会自动使用包内桥接脚本；也可以设置环境变量 `WDD_BRIDGE` 指定 `scripts/codebuddy-cli-bridge.js` 路径。卸载时设置 `WDD_UNINSTALL=1` 后重新执行安装命令，或运行 `bash scripts/install-codebuddy-cli-plugin.sh --uninstall`。

源码用户可双击根目录 `Install-CodeBuddy-Plugin.cmd`，或执行 `node scripts/codebuddy-cli-plugin-install.js`。插件随客户端更新**自动升级**，设置 `WDD_AUTO_UPDATE=0` 可关闭自动更新。

## WorkBuddy Code 升级说明

官方已将 CodeBuddy CN 升级更名为 **WorkBuddy Code CN**，国际版更名为 **WorkBuddy Code**。升级只调整品牌与产品名，安装目录、可执行文件名与本工具的包名保持不变。本版本已适配新版客户端的登录文件、刷新请求头、版本识别与页面归属，账号切换、备份与识别均可正常使用。

## 界面预览

深色外观下的 daddy 小窗与六套主题样式：

![深色外观下的 daddy 小窗与六套主题样式](docs/screenshots/daddy-window-dark.png)

浅色外观：

![浅色外观下的 daddy 小窗与六套主题样式](docs/screenshots/daddy-window-light.png)

深色外观下的会话指标：

![深色外观下的会话指标与六套主题样式](docs/screenshots/metrics-dark.png)

浅色外观：

![浅色外观下的会话指标与六套主题样式](docs/screenshots/metrics-light.png)

## 功能说明

| 模块 | 简要说明 |
| --- | --- |
| **多账号管理** | 已保存账号直接切换；账号页展示积分、签到状态与健康状态；支持扫码登录、加密备份、积分不足自动切换与同区域账号池互通 |
| **会话同步** | 关闭、同步会话、共享会话池三种方式；支持连接图、同步定时任务、会话搜索迁移、删除即同步与跨账号复制 |
| **自动化** | 内置静默签到、连续登录奖励、派猫猫旅行、关闭首页弹窗四个模板；国际版提供静默签到；任务中心支持自建任务、元素拾取与中断恢复 |
| **增强功能** | 免打扰五开关；会话续写、灵感暂存、消息索引、快捷短语；自定义图标与悬浮机器人 |
| **主题与界面** | WorkDaddy 支持主题接管、壁纸、六套主题样式与低负载模式；CodeDaddy 跟随宿主主题；支持中英文切换 |
| **会话指标与 daddy 小窗** | 展示本轮 Token、积分、速度与耗时，展开可看会话汇总与模型明细；液面计展示上下文占用；滑条调节与模型选择 |
| **模型额度估算** | 免费模型展示官方百分比与重置时间；命中限额的模型按近 24 小时用量反推估算，仅供参考 |
| **模型管理** | 支持手动导入模型配置、从 CC Switch 读取导入与批量管理，导入模型可在模型选择处使用 |
| **电脑睡眠与存储** | 支持允许睡眠、持续禁止睡眠、会话结束后自动睡眠；存储占用统计临时文件、日志、备份与客户端数据，清理前先预览确认 |
| **自动更新** | GitHub 与 Gitee 双源检查更新，安装包校验 SHA-256，启动时自动检查并可在关于页手动检查 |

## 安全与隐私

- **本机通信**：面板通过本机回环地址与客户端通信，不修改官方安装包
- **本地存储**：账号、会话、配置与备份仅保存在本机数据目录，不上传云端
- **加密备份**：账号备份为加密文件；界面不显示账户积分，限额后的额度为估算值
- **使用风险**：免打扰、自动签到、自动切换账号等能力会代替用户执行部分操作，请自行评估使用风险并遵守相关服务条款

## 常见问题

- **Windows 提示已保护你的电脑或安全软件报毒**：安装包未签名，确认来自发布页并核对 `SHA256SUMS.txt` 后继续运行，或自行构建
- **macOS 提示应用已损坏**：按上方安装说明执行 `xattr` 命令
- **出现 401 Authentication required 错误 3004**：当前账号凭据过期或被吊销，在账号页切换到其它有效账号，或点击登录新账号重新授权；同一账号避免在两个同区产品同时登录
- **账号显示身份过期**：在账号页点击登录新账号，用该账号重新授权一次
- **换电脑怎么迁移**：退出客户端与 WorkDaddy 后复制对应产品数据目录，或导出并导入加密账号备份
- **四个产品可以同时安装吗**：可以，数据目录相互独立；国内版与国际版登录互不通用，账号池互通仅在同类区域之间可用
- **WorkBuddy AI 国际版能自动领每日积分吗**：可以。国际版已上线每日签到领积分，更新后会自动安装并启用「循环账号静默签到」任务，逐账号静默领取、不切换当前账号；连续登录奖励、派猫猫旅行、关闭首页弹窗三个模板仍只在国内版提供
- **会与其它注入插件冲突吗**：agy-capsule 面向 Antigravity，可以同时安装；不建议与 wb-capsule 同装，它会接管 `.cr-model-selector` 导致自动选模型失效
- **为什么界面看不到账户积分**：界面不显示账户积分；模型剩余额度未耗尽时展示官方百分比与重置时间，命中限额后按用量反推估算，仅供参考
- **命令行如何使用账号积分**：全局安装的 `codebuddy` 可直接运行；复用 CodeDaddy 登录态时，设置 `CODEBUDDY_AUTH_FILE_PATH=%APPDATA%\WorkDaddy\profiles\codebuddy-cn\native-current.info` 后再启动 `codebuddy`；需要长期并行使用时请在 CLI 内执行 `/login` 独立登录

## 反馈与贡献

- **问题反馈**：[GitHub Issues](https://github.com/M87shaonv/workdaddy-M87/issues) 或 [Gitee Issues](https://gitee.com/M87monster/workdaddy-M87/issues)
- **问题信息**：请附版本号、系统版本、问题现象与复现步骤，日志与截图请先去除账号、token、cookie 等敏感信息
- **参与贡献**：欢迎提交 Pull Request

## 许可与声明

项目沿用 **GNU Affero General Public License v3.0 or later** 许可，原始许可与版权声明见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)，AGPL 全文见 [LICENSE.AGPL-3.0.txt](LICENSE.AGPL-3.0.txt)。界面指标参考 agy-capsule、wb-capsule 等开源项目，详情见 [NOTICE](NOTICE)。

本项目为非商业开源项目，安装包与源码免费提供，不销售安装包或商业授权。与官方无隶属关系，相关商标与资源归其权利人所有，请自行评估使用风险并遵守服务条款。

## 开发与构建

要求 **Node.js 22 或更高版本**。

**语法与门禁检查**：

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js
node scripts/check-release-config.js
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1
```

**运行测试**：

```bash
node --test --test-timeout=120000 scripts/test/*.test.js
```

**构建 Windows 发布包**：

```powershell
powershell -File scripts/build-windows-native.ps1
powershell -File scripts/build-win-release.ps1 -Version 5.2.0.15
```

**单产品与其它平台构建**：

```bash
WORKDADDY_BUILD_PROFILE=codebuddy-cn bash scripts/build-win-zip.sh
bash scripts/build-linux-deb.sh
bash scripts/build-mac-dmg.sh
```

发布说明写在 `docs/releases/v<版本>.md`，包含更新与修复两节。双击 `Publish-Gitee.cmd` 可本地构建并发布 Gitee 发行版。
