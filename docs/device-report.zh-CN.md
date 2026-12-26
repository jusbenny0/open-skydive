# 设备测试报告模板

[English](testing.md#sharing-a-device-report) · [第一次使用 Open Skydive](getting-started.zh-CN.md)

只测一个步骤，或者测试失败，也值得提交报告。请尽量回复到已在跟踪该平台或语言的 issue，例如 [Windows 10 和 11](https://github.com/Valen-Team/open-skydive/issues/144)、[孟加拉语和印地语](https://github.com/Valen-Team/open-skydive/issues/145)、[X11 上的 Linux 安装包](https://github.com/Valen-Team/open-skydive/issues/195)、[原生 Wayland](https://github.com/Valen-Team/open-skydive/issues/196) 或[实时会话打断](https://github.com/Valen-Team/open-skydive/issues/226)。把下面的模板复制到评论里，填写适用的项目。

## 先分清测试模式

每份报告只写一种测试模式。三种模式验证的内容不同，请分开记录结果。

| 测试模式 | 含义 | 能说明什么 |
| --- | --- | --- |
| 真实设备 | 真人对着真实麦克风说话，应用连接真实服务或使用本机语音包 | 这台设备上的实际体验 |
| 模拟输入 | 用合成语音、录音回放或脚本代替真人说话和操作 | 识别和流程能否重复通过，不代表真实麦克风的效果 |
| 模拟服务 | 用本机模拟接口代替语音或模型服务商，不发送真实请求 | 应用如何处理预设的响应，不代表线上服务的表现 |

## 提交前先检查

请删除以下内容，并用文字描述屏幕上的情况：

- API 密钥、账号和其他凭据
- 麦克风录音和其他私人音频
- 私人屏幕内容、截图和姓名

## 模板

```markdown
### 设备测试报告

- **操作系统和版本：**
- **设备：** <!-- 型号、CPU、内存 -->
- **应用版本或提交：**
- **构建方式：** <!-- 安装包或源码 -->
- **测试模式：** <!-- 真实设备、模拟输入或模拟服务 -->

**操作步骤**

1.
2.
3.

**预期结果：**

**实际结果：**

**跳过的检查和原因：**

<details>
<summary>可选信息</summary>

- **显示缩放：** <!-- 例如主显示器 150% -->
- **显示服务器：** <!-- X11、原生 Wayland 或 XWayland -->
- **语音语言和输入方式：** <!-- 例如普通话加按住说话，或键入指令 -->

</details>
```

## [v0.7.0 路线图](https://github.com/Valen-Team/open-skydive/issues/78)的真机复测

选择一项即可。用临时配置和虚构内容，写清实测的安装包版本或源码提交。保留失败次数，未测的项目注明原因。

| 设备 | 操作 | 请记录 |
| --- | --- | --- |
| [Windows UIA](https://github.com/Valen-Team/open-skydive/issues/144) | 单视觉模式下开启本地控件读取和每次询问。让保存操作停在审批页，把窗口从 150% 缩放的屏幕移到 200% 的屏幕后再批准。 | 系统版本、两屏缩放、旧点击是否作废、另一个同名按钮是否被点。 |
| [X11](https://github.com/Valen-Team/open-skydive/issues/195) | 使用包含 [#347](https://github.com/Valen-Team/open-skydive/pull/347) 的安装包。在 AT-SPI 不可用时试视觉指导，恢复后在同一进程重试本地读取。 | 包格式、桌面环境、回退提示、是否要重启、结束控制后读取进程是否退出。 |
| [原生 Wayland](https://github.com/Valen-Team/open-skydive/issues/196) | 在 GNOME 或 KDE 上启用 AT-SPI，用 ScreenCast 分享原生 GTK 或 Qt 窗口。选择仅引导，保持指针权限关闭，最后结束分享。 | Portal 后端、面板显示和隐藏时的控件可见性、是否只读、停止分享后是否停止动作、构建是否包含 [#352](https://github.com/Valen-Team/open-skydive/pull/352)。 |
| [真人语音](https://github.com/Valen-Team/open-skydive/issues/226) | 对麦克风重复“把配色改成日落，算了取消”和“把配色改成日落，别改了”。另测原单中的中英文打断和续写。 | 语音包、语言、成功数与总次数、前后配色、过期点击、重复输入和恢复耗时。分开记录 v0.6.5 和包含 [#356](https://github.com/Valen-Team/open-skydive/pull/356) 的构建。 |
| [安装升级](https://github.com/Valen-Team/open-skydive/issues/224) | 复测原生 Linux 桌面从 v0.6.3 升级 deb 包。Windows 有签名版时，核对 Authenticode、签名任务和清单中的 EXE 摘要。 | 版本、包格式、快捷键和工作流是否保留、语音包与离线任务结果。[已有 Mac 报告](https://github.com/Valen-Team/open-skydive/issues/224#issuecomment-8089897878)覆盖 DMG、PKG 启动和 DMG 升级。该设备未验证 Gatekeeper 首次启动检查。 |

## 示例

以下内容纯属虚构，仅演示填写方式，不是真实的测试结果：

```markdown
### 设备测试报告

- **操作系统和版本：** Windows 11 23H2
- **设备：** 示例笔记本，16 GB 内存
- **应用版本或提交：** v0.6.5
- **构建方式：** 安装包
- **测试模式：** 真实设备（真人对着笔记本麦克风说话，没有使用合成语音或模拟服务）

**操作步骤**

1. 打开练习画布，开始按住说话。
2. 说“打开筛选，选择已完成”，在点击前打断。
3. 说“改用进行中，继续”。

**预期结果：** 只批准并点击一次“进行中”，不点击“已完成”。

**实际结果：** 点击前停下了，但说完“继续”后仍显示“已暂停”，没有出现新的审批。重试两次，结果相同。

**跳过的检查和原因：** 没有测试 Windows 10，因为手边没有设备。

<details>
<summary>可选信息</summary>

- **显示缩放：** 125%
- **显示服务器：** 不适用
- **语音语言和输入方式：** 普通话，按住说话

</details>
```
