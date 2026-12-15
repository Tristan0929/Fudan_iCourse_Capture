# iCourse Capture

基于复旦大学 iCourse 智慧教学平台的个人课程笔记抓取、阅读与导出工具箱。

> [!IMPORTANT]
> **致谢与 Star 说明**：本项目在开源项目 [**LeafCreeper/Fudan_iCourse_Subscriber (V2)**](https://github.com/LeafCreeper/Fudan_iCourse_Subscriber) 的基础上进行了深度个人化重构。非常感谢原作者及所有 V2 贡献者在 WebVPN 登录、插件化 ASR、PPT OCR、分片加密数据库及 GitHub Pages 架构上的出色工作！
> - 如果在基础配置（如 UIS 动态口令 `UIS_TOTP_SECRET`、QQ 邮箱授权码等）中遇到不清楚的地方，欢迎先查阅[原作者的详细教程](https://github.com/LeafCreeper/Fudan_iCourse_Subscriber)。
> - 如果本项目对你的学习有帮助，非常感谢能点一个 **Star ⭐** 作为更新的小小支持；同时，如果还没有给原作者点过 Star，**也请务必前往[原作者仓库](https://github.com/LeafCreeper/Fudan_iCourse_Subscriber)点一个 Star 支持**！

> [!NOTE]
> 本项目严禁大规模传播（例如，不准分享到树洞、班级群、大群等地），否则信息办可能随时封禁相关接口。仅限个人日常学习与复习使用。

---

## 核心特性

1. **手动精准控制（Single Run）**：在前端网页直接按课程触发抓取，不再强依赖后台 `COURSE_IDS` Secret；课程卡片直接展示 `#课程编号`，方便核对。
2. **可选每日自动追踪（自定义时间 + 即刻开关）**：可在前端登录页或 Settings 中随时开启/关闭每日自动检查，支持自定义北京时间（默认 `21:15`，错开原作者 `19:36` 高峰）。关闭后即刻生效；跟踪课表保存在独立的 `data` 分支中，不污染 `main` 分支。
3. **每节实时落盘（Checkpoint）**：GitHub Actions 每处理完 1 节课，立刻将最新数据库加密分片推送到 `data` 分支。中途手动 Cancel 或超时，已完成课次不会丢失。
4. **失败课次一键重试**：如果某节课运行失败（显示 `Failed`），点击卡片右侧的 **「重试本节」** 即可单独重跑这一节，不需要整门课全部重新跑。
5. **DeepSeek 主力 + Gemini 自动兜底**：默认优先使用 DeepSeek 生成详细笔记；遇到风控拦截（如 `400 Content Exists Risk`）或接口异常时，自动切换至 Gemini 完成总结。前后端均内置 Markdown 标题清洗，自动修复排版瑕疵。
6. **纯前端讲义级导出**：
   - **Markdown**：一键复制或下载 `.md` 文件（无冗余目录），适合直接拖入 Obsidian。
   - **PDF**：纯浏览器端生成，支持 **A4 竖版 7:3 / 横版 6.5:3.5 康奈尔手写栏**、**点阵 / 横线 / 纯白底纹**、双栏「本节知识脉络」目录、`【课程事项提醒】` 高亮卡片、KaTeX 公式渲染及居中页码。

---

## 快速部署（5 步上手）

### 第 1 步：Fork 本仓库

1. 点击本仓库页面右上角的 **Fork** 按钮，将仓库复制到你的 GitHub 账号下。
2. **重要**：请**不要取消勾选**默认的 **`Copy the main branch only`** 选项（切勿复制源仓库的 `data` 分支），否则后续会因密钥不匹配导致解密失败、运行报错。

---

### 第 2 步：配置 GitHub Secrets

进入你 Fork 后的仓库，点击 **Settings → Secrets and variables → Actions → New repository secret**，逐个添加以下 Secret：

| Secret 名称 | 必填 | 说明 | 获取方式 / 示例 |
|---|---|---|---|
| `STUID` | ✅ | 复旦学号（同时用于加密数据库） | `22307110000` |
| `UISPSW` | ✅ | UIS 统一身份认证密码 | `your_password` |
| `UIS_TOTP_SECRET` | ✅ | UIS 二次验证动态口令密钥（OTP） | 详见[原作者教程](https://github.com/LeafCreeper/Fudan_iCourse_Subscriber) |
| `DEEPSEEK_API_KEY` | ✅ | 主力 AI 摘要模型（DeepSeek） | 前往 [DeepSeek 开放平台](https://platform.deepseek.com/) 创建 |
| `GEMINI_API_KEY` | ⬜ | 备用兜底模型（强烈建议配置） | 前往 [Google AI Studio](https://aistudio.google.com/apikey) 免费创建 `AIza...` 密钥；DeepSeek 触发风控时自动接管 |
| `SMTP_EMAIL` | ⬜ | 可选：发件人邮箱（QQ 邮箱） | 仅在开启「每日自动追踪」且希望收邮件时填写，例如 `123456@qq.com` |
| `SMTP_PASSWORD` | ⬜ | 可选：QQ 邮箱 SMTP 授权码 | 在 QQ 邮箱「设置 → 账户 → POP3/IMAP/SMTP」中开启并生成的 16 位授权码（非登录密码） |
| `RECEIVER_EMAIL` | ⬜ | 可选：收件人邮箱 | 接收课程笔记推送的邮箱，可与发件邮箱相同；三项均不填则静默跳过发邮件，网页照常更新 |

> 注：GitHub Secrets 名称**不区分大小写**（例如 `STUID` 与 `StuId` 完全等效）。

---

### 第 3 步：初始化数据分支并启用 GitHub Pages 前端

1. **初始化课程目录（创建 `data` 分支）**：切换到仓库顶部的 **Actions** 标签页，先手动运行一次 **iCourse Check**（或 **Single Run**）。首次运行会自动爬取当前学期课程目录并为你创建独立的加密 `data` 分支。
2. **开启 GitHub Pages**：进入仓库 **Settings → Pages**，在 **Build and deployment → Source** 下拉菜单中选择 **GitHub Actions**。
3. **部署前端**：回到 **Actions** 标签页，在左侧找到 **Deploy Frontend**，点击右侧 **Run workflow** 手动触发一次部署。
4. 等待约 1 分钟变绿后，回到 **Settings → Pages** 即可看到你的专属前端访问链接（如 `https://<你的用户名>.github.io/<仓库名>/`）。

---

### 第 4 步：创建 GitHub PAT 并登录网页

1. 打开 GitHub 右上角头像 → **Settings → Developer settings → Personal access tokens → Tokens (classic)** → **Generate new token (classic)**。
2. 勾选权限：**`repo`**（读写仓库）和 **`workflow`**（触发与启停 Actions 工作流），生成后复制 `ghp_...` 开头的令牌。
3. 打开第 3 步生成的网页链接，填入 GitHub PAT、学号与 UIS 密码即可登录（凭证仅保存在你当前浏览器本地）。

---

### 第 5 步：日常使用流程

1. **手动抓取（单次运行）**：
   - 在网页内打开「课程列表 / 单次运行」面板，勾选需要抓取的课程加入单次运行列表，点击触发即可在后台运行。
   - **注意**：如需同时抓取多门课，请放在**同一次**单次运行中串行处理，**不要同时并发启动多个任务**，以免后完成的任务覆盖先完成的 `data` 分支数据。
2. **可选每日自动追踪**：
   - 在网页 **Settings** 中打开 **「启用每日自动检查」**，自定义北京时间（默认 `21:15`，已错开原作者 `19:36` 高峰），点击保存即可同步跟踪课表到 `data` 分支并生效。
   - 不需要时随时关闭开关，**即刻停用**，不会再自动触发。
3. **失败课次重试**：
   - 若某节课运行失败（显示 `Failed`），进入该课程点击失败卡片右侧的 **「重试本节」**，即可单独重试这一节，不需要整门课全部重新跑。
4. **导出笔记（Markdown / PDF）**：
   - 进入课程详情页点击右上角 **「导出」**，可一键复制/下载 Obsidian `.md` 文件，或选择手写栏比例与底纹导出讲义级 PDF（打印预览中请勾选 **「背景图形」**）。

---

## 常见问题（FAQ）

- **Q：Actions 运行完后出现黄色 Annotation（提示 Node.js 20 is deprecated）是报错了吗？**
  - 不是报错。这是 GitHub 官方插件正在向 Node.js 24 过渡的例行提醒，不影响抓课、转写和存库，直接忽略即可。
- **Q：中途觉得跑太久，点 Cancel 会丢失前面跑完的课吗？**
  - 不会。后端每跑完 1 节课就会自动推送一次 Checkpoint 到 `data` 分支，强制刷新网页（`Cmd/Ctrl + Shift + R`）即可看到已完成课次。
- **Q：部分人文社科课程在 DeepSeek 总结时报错 `400 Content Exists Risk` 怎么办？**
  - 这是 DeepSeek 触发了内容风控。只要配置了 `GEMINI_API_KEY`，程序会自动无缝切换至 Gemini 完成总结，在前端点「重试本节」即可补全。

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
