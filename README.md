# iCourse Capture

基于复旦大学 iCourse 智慧教学平台的个人课程笔记抓取与阅读工具箱。

本项目在开源项目 **Fudan_iCourse_Subscriber (V2)** 的基础上进行了深度个人化重构：摒弃不可控的定时全自动模式，转向**手动精准控制、每节实时落盘、单节失败重试、纯前端讲义级 PDF/Markdown 导出**的稳定个人工作流。

> [!NOTE]
> 本项目严禁大规模传播（例如，不准分享到树洞、班级群、大群等地），否则信息办可能随时封禁相关接口。仅限个人日常学习与复习使用。

---

## 核心特性

1. **手动精准控制（Single Run）**
   - 在前端页面直接按课程或指定课次（`sub_ids`）触发抓取，不再依赖后台 `COURSE_IDS` Secret。
   - 课程卡片直接展示 `#课程编号`，方便核对与检索。
2. **本地课程跟踪**
   - 跟踪列表纯本地保存（`localStorage`），自动识别存在未完结课次（日期 `>= 今天`）的课程并归入跟踪。
3. **每节实时落盘（Checkpoint）**
   - GitHub Actions 每完成一节课的转写与总结，立刻将最新数据库加密分片并推送到 `data` 分支。中途手动 Cancel 或超时均不会丢失已完成课次。
4. **失败课次一键单节重试**
   - 课程页内状态为 `Failed` 的课次卡片右侧提供 **「重试本节」** 按钮，点击即可只重跑该节课次。
5. **多模型自动兜底 + Markdown 格式清洗**
   - 默认优先调用 **DeepSeek** 生成详细课程笔记；遇到风控拦截（如 `400 Content Exists Risk`）或接口异常时，自动无缝切换至 **Gemini** 兜底。
   - 前后端内置 Markdown 标题清洗规则，自动修复全角空格、行首缩进、误转义 `\#` 等排版瑕疵。
6. **纯前端导出（Obsidian Markdown & 康奈尔手写栏 PDF）**
   - **Markdown 导出**：支持一键复制或直接下载 `.md` 文件，无冗余目录，适合直接导入 Obsidian。
   - **PDF 导出**：纯浏览器端生成讲义级排版，支持 **A4 竖版 7:3 / 横版 6.5:3.5 手写栏**、**点阵 / 横线 / 留白底纹**、双栏「本节知识脉络」目录、`【课程事项提醒】` 高亮卡片、KaTeX 数学公式渲染及居中页码。

---

## 如何自用（Template / Fork）

> [!TIP]
> 本仓库的个人课程数据均加密保存在独立的 `data` 分支中，与 `main` 分支代码完全隔离。克隆或使用模板不会包含任何个人数据或密钥。

### 第 1 步：创建你的独立仓库

- **方式 A（推荐）**：点击页面右上角绿色的 **Use this template** → **Create a new repository**（自动只复制干净的 `main` 分支）。
- **方式 B**：点击 **Fork**，**务必保持默认勾选 `Copy the main branch only`**。

### 第 2 步：配置 GitHub Secrets

进入你自己的仓库：**Settings → Secrets and variables → Actions → New repository secret**，按需添加：

| Secret 名称 | 必填 | 说明 |
|---|---|---|
| `STUID` | ✅ | 复旦学号（同时用于数据库加密密钥派生） |
| `UISPSW` | ✅ | UIS 统一身份认证密码 |
| `UIS_TOTP_SECRET` | ✅ | UIS 二次验证动态口令密钥（OTP） |
| `DEEPSEEK_API_KEY` | ✅ | 主力摘要模型 DeepSeek API Key |
| `GEMINI_API_KEY` | ⬜ | 备用兜底模型 Gemini API Key（DeepSeek 触发风控或失败时自动接管） |
| `DASHSCOPE_API_KEY` | ⬜ | 可选：ModelScope / DashScope API Key |

> 注：本版本已移除对 `COURSE_IDS` Secret 和邮件推送 Secret 的强依赖，所有抓课与导出均可在前端网页直接完成。

### 第 3 步：启用 GitHub Pages 前端

1. 进入仓库 **Settings → Pages**，将 Source 设为 **GitHub Actions**。
2. 在 **Actions** 页面手动运行一次 **Deploy Frontend** 工作流。
3. 打开生成的 Pages 链接，输入你的 GitHub PAT（需开启 `repo` 与 `workflow` 权限）及学号/密码即可连接自己的加密数据库。

---

## 致谢与版本说明 (Credits)

- 本项目基于开源项目 **Fudan_iCourse_Subscriber (V2)** 重构，感谢原作者及所有 V2 贡献者在 WebVPN 登录、SenseVoice / FireRed / Zipformer 插件化 ASR、PPT OCR 流水线、分片加密数据库及 GitHub Pages 前端架构上的出色工作。
- **iCourse Capture** 在此基础上完成了个人化工具箱改造（手动单节控制、实时 Checkpoint、本地跟踪、康奈尔手写栏 PDF 导出、DeepSeek + Gemini 自动兜底与 Markdown 清洗）。

---

> [!CAUTION]
> ⚠️ 合规使用声明
>
> 本项目的设计初衷仅为辅助本校学生进行个人的日常学习与复习及技术交流。程序采用「封闭容器、流式处理、阅后即焚」的架构，默认不保存任何视频文件。任何人在部署和使用本项目时，必须严格遵守《复旦大学智慧教学资源平台使用规范》及相关校纪校规。严禁使用者利用本程序进行以下违规操作，一切因滥用导致的账号封禁或纪律处分，均由使用者自行承担，与本仓库及作者无关：
>
> - **严禁二次分发与传播**：平台教学资源属于职务作品，未经许可不得传播。禁止将生成的课程摘要、转录文本或笔记转发给他人，或发布到任何公共网络平台。
> - **严禁修改代码非法下载视频**：本项目不留存视频，严禁修改源代码将受版权保护的课程录播下载、保存到本地或云端存储介质。
> - **严禁解密或泄露数据库**：仓库 `data` 分支中的加密数据库仅用于个人课次进度追踪与本地阅读，严禁公开或向他人泄露。
> - **注意账号环境安全**：云端自动化登录存在触发异地登录风控的可能，请妥善保管个人 Secret，并自行评估相关风险。
>
> 当你使用或部署本项目时，即代表你已知晓上述风险，并承诺仅在授权范围内为个人学习目的使用本工具。
