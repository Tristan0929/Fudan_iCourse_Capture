# iCourse Capture

基于复旦大学 iCourse 智慧教学平台的个人课程笔记抓取、阅读与导出工具箱。

本项目在开源项目 **Fudan_iCourse_Subscriber (V2)** 的基础上进行了深度个人化重构：摒弃不可控的定时全自动模式，转向**手动精准控制、每节实时落盘、单节失败重试、纯前端讲义级 PDF/Markdown 导出**的稳定个人工作流。

> [!NOTE]
> 本项目严禁大规模传播（例如，不准分享到树洞、班级群、大群等地），否则信息办可能随时封禁相关接口。仅限个人日常学习与复习使用。

---

## 核心特性

1. **手动精准控制（Single Run）**：在前端网页直接按课程 ID 或指定课次（`sub_ids`）触发抓取，不再依赖后台 `COURSE_IDS` Secret；课程卡片直接展示 `#课程编号`，方便核对。
2. **每节实时落盘（Checkpoint）**：GitHub Actions 每处理完 1 节课，立刻将最新数据库加密分片推送到 `data` 分支。中途手动 Cancel 或超时，已完成课次不会丢失。
3. **失败课次一键重试**：状态为 `Failed` 的课次卡片右侧自带 **「重试本节」** 按钮，点击即可只重跑该节课。
4. **本地课程跟踪**：跟踪列表保存在浏览器本地（`localStorage`），自动识别存在未完结课次（日期 `>= 今天`）的课程并归入跟踪。
5. **DeepSeek 主力 + Gemini 自动兜底**：默认优先使用 DeepSeek 生成详细笔记；遇到风控拦截（如 `400 Content Exists Risk`）或接口异常时，自动切换至 Gemini 完成总结。前后端均内置 Markdown 标题清洗，自动修复排版瑕疵。
6. **纯前端讲义级导出**：
   - **Markdown**：一键复制或下载 `.md` 文件（无冗余目录），适合直接拖入 Obsidian。
   - **PDF**：纯浏览器端生成，支持 **A4 竖版 7:3 / 横版 6.5:3.5 康奈尔手写栏**、**点阵 / 横线 / 纯白底纹**、双栏「本节知识脉络」目录、`【课程事项提醒】` 高亮卡片、KaTeX 公式渲染及居中页码。

---

## 快速部署（5 步上手）

### 第 1 步：Fork 本仓库

1. 点击本仓库页面右上角的 **Fork** 按钮，将仓库复制到你的 GitHub 账号下。
2. **重要**：请务必保持默认勾选 **`Copy the main branch only`**，不要复制源仓库的 `data` 分支，否则后续会因为密钥不匹配导致解密失败。

---

### 第 2 步：配置 GitHub Secrets

进入你 Fork 后的仓库，点击 **Settings → Secrets and variables → Actions → New repository secret**，逐个添加以下 Secret：

| Secret 名称 | 必填 | 说明 | 获取方式 / 示例 |
|---|---|---|---|
| `STUID` | ✅ | 复旦学号（同时用于加密数据库） | `22307110000` |
| `UISPSW` | ✅ | UIS 统一身份认证密码 | `your_password` |
| `UIS_TOTP_SECRET` | ✅ | UIS 二次验证动态口令密钥（OTP） | 在复旦信息办绑定动态口令页面选择「无法扫码 / 手动输入」获取的 Base32 密钥字符串 |
| `DEEPSEEK_API_KEY` | ✅ | 主力 AI 摘要模型（DeepSeek） | 前往 [DeepSeek 开放平台](https://platform.deepseek.com/) 创建 API Key |
| `GEMINI_API_KEY` | ⬜ | 备用兜底模型（强烈建议配置） | 前往 [Google AI Studio](https://aistudio.google.com/apikey) 免费创建 `AIza...` 密钥；当 DeepSeek 触发风控时自动接管 |
| `DASHSCOPE_API_KEY` | ⬜ | 可选：ModelScope / DashScope API Key | 仅在你需要使用魔搭社区模型时填写 |

> 注：本版本已移除对 `COURSE_IDS` 和邮件推送 Secret 的强依赖，无需配置邮箱即可完整使用。

---

### 第 3 步：启用 GitHub Pages 前端

1. 进入你仓库的 **Settings → Pages**。
2. 在 **Build and deployment → Source** 下拉菜单中，选择 **GitHub Actions**。
3. 切换到仓库顶部的 **Actions** 标签页，在左侧找到 **Deploy Frontend**，点击右侧 **Run workflow** 手动触发一次部署。
4. 等待约 1 分钟变绿后，回到 **Settings → Pages** 即可看到你的专属前端访问链接（如 `https://<你的用户名>.github.io/<仓库名>/`）。

---

### 第 4 步：创建 GitHub PAT 并登录网页

网页前端需要通过 GitHub API 触发抓课任务并读取你的加密数据库，因此需要创建一个个人访问令牌（PAT）：

1. 打开 GitHub 右上角头像 → **Settings → Developer settings → Personal access tokens → Tokens (classic)** → **Generate new token (classic)**。
2. 勾选权限：**`repo`**（读写仓库）和 **`workflow`**（触发 Actions 工作流），生成后复制 `ghp_...` 开头的令牌。
3. 打开第 3 步生成的网页链接，依次填入：
   - **GitHub PAT**：刚才复制的 `ghp_...` 令牌
   - **学号 / UIS 密码**：与第 2 步 Secrets 中一致（仅保存在你当前浏览器本地，用于解密 `data` 分支的数据库）
4. 点击登录即可进入主界面。

---

### 第 5 步：日常使用流程

1. **抓取课程（单次运行）**：
   - 在网页内打开「课程列表 / 单次运行」面板，将需要抓取的课程加入单次运行列表（也可手动指定特定课次的 `sub_ids`），点击触发即可在后台运行 `single_run.yml`。
   - **注意**：如需同时抓取多门课，请将它们放在**同一次**单次运行中串行处理，**不要同时并发启动多个 `single_run` 任务**，以免后完成的任务覆盖先完成的 `data` 分支数据。
2. **失败课次重试**：
   - 若某节课因网络波动或转写中断显示 `Failed`，直接点开该课程，点击失败卡片右侧的 **「重试本节」**，即可只重跑这一节。
3. **导出笔记（Markdown / PDF）**：
   - 进入课程详情页，点击右上角 **「导出」**，勾选需要导出的课次：
   - 点 **「复制 Markdown」** 或 **「下载 .md」** 可直接导入 Obsidian。
   - 选择手写栏比例（如 `A4 竖版 7:3 手写栏`）与底纹（如 `浅色点阵`），点 **「导出 PDF（带目录）」**，在浏览器打印预览中勾选 **「背景图形」** 并选择 **「存储为 PDF」** 即可。

---

## 常见问题（FAQ）

- **Q：Actions 运行完后出现黄色 Annotation（提示 Node.js 20 is deprecated）是报错了吗？**
  - 不是报错。这是 GitHub 官方插件正在从 Node.js 20 过渡到 Node.js 24 的例行提醒，完全不影响抓课、转写和存库，直接忽略即可。
- **Q：中途觉得跑太久，点 Cancel 会丢失前面跑完的课吗？**
  - 不会。后端每跑完 1 节课就会自动执行一次 Checkpoint 推送到 `data` 分支，强制刷新网页（`Cmd/Ctrl + Shift + R`）即可看到已完成的课次。
- **Q：部分人文社科课程在 DeepSeek 总结时报错 `400 Content Exists Risk` 怎么办？**
  - 这是 DeepSeek 接口触发了内容风控。只要在第 2 步配置了 `GEMINI_API_KEY`，程序会自动无缝切换至 Gemini 完成该节总结，然后在前端点「重试本节」即可补全。

---

## 致谢与版本说明 (Credits)

- 本项目基于开源项目 **Fudan_iCourse_Subscriber (V2)** 二次开发，感谢原作者及所有 V2 贡献者在 WebVPN 登录、SenseVoice / FireRed / Zipformer 插件化 ASR、PPT OCR 流水线、分片加密数据库及 GitHub Pages 前端架构上的出色工作。
- **iCourse Capture** 在此基础上完成了个人化工具箱改造（手动单节控制、每节实时 Checkpoint、本地跟踪、康奈尔手写栏 PDF 导出、DeepSeek + Gemini 自动兜底与 Markdown 清洗）。

---

> [!CAUTION]
> ⚠️ 合规使用声明
>
> 本项目的设计初衷仅为辅助本校学生进行个人的日常学习与复习及技术交流。程序采用「封闭容器、流式处理、阅后即焚」的架构，默认不保存任何视频文件。任何人在部署和使用本项目时，必须严格遵守《复旦大学智慧教学资源平台使用规范》及相关校纪校规。严禁使用者利用本程序进行以下违规操作，一切因滥用导致的账号封禁或纪律处分（如通报批评、限制平台权限等），均由使用者自行承担，与本仓库及作者无关：
>
> - **严禁二次分发与传播**：平台教学资源属于职务作品，未经许可不得传播。禁止将生成的课程摘要、转录文本或笔记转发给他人，或发布到任何公共网络平台。
> - **严禁修改代码非法下载视频**：本项目不留存视频，严禁修改源代码将受版权保护的课程录播下载、保存到本地或云端存储介质。
> - **严禁解密或泄露数据库**：仓库 `data` 分支中的加密数据库仅用于个人课次进度追踪与本地阅读，严禁公开或向他人泄露。
> - **注意账号环境安全**：云端自动化登录存在触发异地登录风控的可能，请妥善保管个人 Secret，并自行评估相关风险。
>
> 当你 Fork 并配置 Secret 运行本项目时，即代表你已知晓上述风险，并承诺仅在授权范围内为个人学习目的使用本工具，遵守相关校纪校规。
