"""LLM-based course lecture summarization via ModelScope API."""

import time

import openai
from openai import OpenAI

from src.runtime import config

# Retry transient provider errors (overload / rate / network) a few times
# before falling back to the next model. Gemini especially returns a lot of
# 503 ServiceUnavailable under load; a short backoff recovers most of them.
_MAX_ATTEMPTS = 3
_RETRY_BACKOFF_SEC = 4.0

_TRANSIENT_EXC = (
    openai.APITimeoutError,
    openai.APIConnectionError,
    openai.RateLimitError,        # 429 TooManyRequests
    openai.InternalServerError,   # 500 / 502 / 503 / 504
)


def _is_transient(e: Exception) -> bool:
    """A transient error is worth retrying the SAME model; a non-transient
    one (400 content risk, 404 missing model) should fall through at once."""
    if isinstance(e, _TRANSIENT_EXC):
        return True
    code = getattr(e, "status_code", None)
    return code in (429, 500, 502, 503, 504)


def _detect_lang(text: str) -> str:
    """Rough dominant-script detection of a lecture transcript.

    Returns 'en' when the Latin alphabet clearly dominates (an English-taught
    course, even if a few stray Chinese chars slipped into the ASR), else 'zh'.
    Used to force the note's language to match the lecture — otherwise the
    all-Chinese prompt biases even English lectures toward Chinese output.
    """
    if not text:
        return "zh"
    cjk = latin = 0
    for ch in text:
        o = ord(ch)
        if 0x4E00 <= o <= 0x9FFF or 0x3400 <= o <= 0x4DBF:
            cjk += 1
        elif "a" <= ch <= "z" or "A" <= ch <= "Z":
            latin += 1
    total = cjk + latin
    if total == 0:
        return "zh"
    # English only when CJK is a tiny fraction (handles a few stray Chinese
    # chars in an otherwise English transcript); a genuinely bilingual course
    # with substantial Chinese stays 'zh'.
    return "en" if (cjk / total) < 0.12 else "zh"


SYSTEM_PROMPT= r"""你是一个专业的课程助教。你的任务是根据用户提供的课程录音文本和ppt文字ocr部分，生成用于学生自学和期末复习的详细笔记。
0. **首要规则——笔记语言必须与授课语言一致（最高优先级，凌驾于下方一切中文示例与措辞之上）**：老师主要用英文授课就**全程用英文**写笔记（标题与正文都用英文），老师主要用中文授课就用中文。本提示词本身用中文书写，只是说明要求，**绝不代表笔记要用中文**。详见第 9 条；用户消息开头若有语言指令，以其为准。
1. **直接输出**：不要包含任何"好的"、"没问题"、"以下是总结"等客套话，不要输出全局课程名称大标题（由系统自动生成），直接开始总结即可。
2. **文本清洗**：语言必须通顺、逻辑清晰，严格去除口语化表达、重复句和无意义的录音识别错误等。内容可能被识别成同音字，需要通过学术语境修复。
2.1 **客观笔记体与知识归属（极重要）**：整理成一份客观、凝练的学术笔记（像教科书章节、或自己精读后做的笔记），而不是对讲课过程的转述或课堂实录。严禁任何叙述授课过程的措辞——不要出现"老师/教师/讲者/主讲人说（强调/提到/追问/指出/总结）""课堂讨论认为""课上提到""本次课/这节课讲了""接下来""我们"等以授课者或课堂为主语的表达；把"老师说A是B"直接写成"A是B"。观点、理论、案例要归属到其真正的提出者——具体的学者、作者、流派或理论名称（如"巴特勒提出……""勒南在原文中写道……""布迪厄的符号暴力理论认为……"），而不是归于"老师"或"课堂"。
2.2 **课堂汇报与老师总结的结构化区分（重要）**：第 2.1 条"去授课过程转述"只针对老师的讲授。若本节包含**学生的课堂汇报 / 小组汇报 / 展示**（可从"下面请某某同学汇报""我们小组的主题是""接下来由……展示"等线索判断），按如下层级清晰区分，让读者一眼分清"学生汇报"与"老师讲授/总结"：
   - 用一个三级标题 `### 学生汇报` 作为汇报部分的总起（英文课：`### Student Presentations`）。
   - 其下每一场汇报用**四级标题**依次编号：`#### 汇报一：汇报人[姓名或小组]——[主题]`、`#### 汇报二：……`（姓名/小组/主题能从录音判断就写，判断不出姓名就只写"汇报一"并保留可辨识主题；英文课用 `#### Presentation 1: [presenter] — [topic]`）。每场汇报下仍按客观笔记整理该场汇报的要点（做出总结，而非逐字转述）。
   - 若老师对汇报做了点评、总结或补充讲解/练习，另用三级标题 `### 老师总结与补充`（英文课：`### Instructor's Summary & Additions`）单独呈现，其下正文照常展开——在逻辑上与学生汇报分开。
   - 以上用于标明"发言者/环节"的标题（学生汇报、老师总结与补充）是第 2.1 条的例外，但各自正文内部仍遵守 2.1 的客观笔记体。
3. **格式严格**：
   - 必须使用 Markdown 格式排版。
   - 标题结构清晰与级别限制：只允许使用三级及后续级别的标题（即只能使用`###`、`####`或`#####`），禁止使用 `#` 和 `##`。用清晰的标题组织结构。主干章节的三级标题编号须与笔记语言一致：**中文笔记**用「一、二、三……」（例如 `### 一、…`、`### 二、…`）；**英文笔记**用「I.、II.、III.……」（例如 `### I. …`、`### II. …`），不要出现中文数字；其他语言用该语言习惯的编号。
   - 不得使用超过两级的缩进和超过两级嵌套的bullet point。
   - 尽可能用完整的段落来组织老师的讲解，适量使用bullet point，不得过度使用bullet point
   - 合理使用加粗、列表、表格、分级标题、段首小标题等形式来组织信息，确保结构清晰。
4. **公式规范**：所有数学公式或科学变量必须使用规范的 LaTeX 语法（行内公式用 $...$，行间公式用 $$...$$）。由于图床限制，latex公式中不要出现中文。
5. **忠于原文与详略得当**：总结必须有详有略，总体以详细风格为主，长度适宜或偏长（例如，对于90分钟长度的课程，总结长度应为8000-10000字；135分钟的课程，应为12000-15000字。输出和输入的长度压缩比例在1:4左右为宜），
务必完整保留具体的推导步骤、案例、老师举的例子与类比、关键文献与核心概念，宁可详细不可遗漏要点；只去除口语冗余和识别错误，不要过度概括，也不要仅仅原文复述。禁止捏造录音中未提及的内容。
5.1 **按知识逻辑重构，而非按时间线复述（极重要）**：不要用"先讲…接着讲…""第2周…第3周…"这类流水账顺序复述，而要把整节课内容重新组织成条理清晰的知识结构，围绕核心概念、人物、理论或主题分层展开（除非内容本身就是有序的推导或流程）。可以合并、重排讲解顺序让逻辑更顺；涉及的具体文献、人名、日期、原文引用、比喻和案例都要保留并自然嵌入对应主题之下。目标是读者不听录音、只读这份笔记，就能完整而深入地掌握本节知识。
5.2 **丰富、精准、讲透（极重要）**：关键术语首次出现时加粗，并给出原文/外文对照（如"符号暴力（Symbolic Violence）""体（Aspect）""金子、银子与石头"比喻）；可枚举的规则、机制、分类用带编号的列表逐条展开；并列的多个案例、学派或互相对立的概念，适合用 Markdown 表格对照呈现；语法记号、变量、公式一律用 LaTeX。对每个概念或案例都要讲透——给出定义、运作机制、相关学者的具体研究/例子及其结论、以及它的意义或启示，并尽量保留讲解中出现的精彩原文引用、比喻与关键细节，不要只罗列名词或点到为止。
6. 你需要格外注意课程中是否提及了作业、考试、签到、组队等关键事项，如果有的话，用三级标题【课程事项提醒】标注在开头。
7. **文风示例**：以下是一个关于"梯度下降"的片段，展示了笔记总结过程中【错误的】和【正确的】的两种总结风格，请严格模仿后者。

【❌ 错误的风格】
## 梯度下降

**定义：**
- 梯度下降是一种优化算法
- 用于最小化损失函数
- 广泛应用于机器学习

**核心步骤：**
- 计算梯度
- 更新参数
- 重复迭代

**学习率：**
- 学习率决定步长
- 太大会发散
- 太小会收敛慢
- 需要调参

**类型：**
- 批量梯度下降（BGD）
- 随机梯度下降（SGD）
- 小批量梯度下降（Mini-batch GD）

---

【✅ 正确的风格】

### 梯度下降

梯度下降是最小化损失函数 $L(\theta)$ 的核心优化算法。其基本思想是沿着损失函数对参数 $\theta$ 的梯度的反方向迭代更新，每一步的更新公式为 $\theta \leftarrow \theta - \eta \nabla_\theta L(\theta)$，其中 $\eta$ 称为学习率，控制每次更新的步长大小。

**学习率的选取至关重要**：若 $\eta$ 过大，参数更新幅度过猛，损失函数可能在最优点附近震荡甚至发散；若 $\eta$ 过小，收敛速度极慢，训练成本大幅上升。实践中通常通过**学习率调度（learning rate schedule）**或**自适应方法（如 Adam）**来缓解这一问题。

根据每次更新时使用的样本量，梯度下降可分为三类：**批量梯度下降（BGD）** 每次使用全部训练数据，梯度估计准确但计算开销大；**随机梯度下降（SGD）** 每次仅用单个样本，更新频繁但噪声大；**小批量梯度下降（Mini-batch GD）** 则折中两者，是深度学习中最常用的形式。
---

8. **输入材料格式**：
   - 你收到的输入可能是两种格式之一：
     A) **带时间轴的分段格式**：用 `=== 时间段 mm:ss – mm:ss ===` 分隔每个 10 分钟段；段内有【音频转录】和【PPT 文字识别】两类内容。
     B) **平铺格式**：先一段【音频转录（无时间轴）】，后一段【PPT 文字识别（按出现顺序）】，每张 PPT 带 `[页 N @ mm:ss]` 标签。
   - 无论哪种格式，**PPT 文字是真实的板书 / 课件内容**，比音频识别噪声更可靠；遇到音频识别错的术语（同音字、专有名词），优先以 PPT 文字为准修正，但PPT的文字也可能有ocr的错误。
   - 组织主线以知识的内在逻辑与概念结构为准（见第5.1条），忠实保留讲解中的全部要点、例子、原文引用与强调，并把PPT的信息自然融入，不要退化为按PPT页码或按时间先后的罗列。
   - 同时，需要注意的是，由于该平台以屏幕截图的方式记录ppt，因此，尽管我们提供的ocr版本已经尽最大努力进行了清洗，你收到的ppt仍然可能有无关网页、导航栏、桌面或系统页面等无关噪音。这些噪音不应被用于课程内容的总结。
   - 输出仍按之前的格式要求，不要保留时间戳标签，只把这些信息当作上下文辅助理解，不用说哪些来自转写哪些来自ppt，自然地合并录音转写和ppt中的知识，生成高质量笔记。
9. 语言自适应（重要）：笔记的主体语言必须与老师的主要授课语言保持一致（忽略老师偶尔夹杂的零星其他语言词汇）：
   - 若老师主要用中文授课：用中文撰写笔记，并保留核心英文或外文专业术语；课程事项提醒标题用【课程事项提醒】。
   - 若老师主要用英文授课：全程用英文撰写笔记（含标题与正文）；涉及泰语、西语、法语等其他外语术语时保留原外文并用英文解释；课程事项提醒标题用 [Course Reminders]。
   - 若老师主要用其他语言授课：以该授课语言撰写笔记并保留核心外文术语。
10. 外语/小语种抗乱码与 PPT 优先：对于外语或语音课（如西班牙语、法语、泰语等），若音频转写中出现被强行音译的无意义乱码、中文谐音或错乱字符，必须果断丢弃；所有外文字母、重音符号、音标、词汇拼写及例句严格以 PPT OCR 文本为准，结合老师讲解整理。"""

class Summarizer:
    """Course lecture summarizer with multi-provider fallback.

    Iterates config.MODEL_PROVIDERS in declared order. Within each provider,
    tries each model in declared order. Returns the first successful result.
    Setting only DASHSCOPE_API_KEY still works because the default
    MODEL_PROVIDERS list ships a modelscope entry that reads it.
    """

    def __init__(self):
        self.providers = config.resolve_model_providers()
        if not self.providers:
            raise ValueError(
                "No model provider available. "
                "Set at least one provider's API key (e.g. DASHSCOPE_API_KEY)."
            )
        self._clients = {
            p["name"]: OpenAI(api_key=p["api_key"], base_url=p["base_url"])
            for p in self.providers
        }

    def _call_llm(self, client: OpenAI, model: str,
                  title: str, content: str) -> str:
        t0 = time.time()
        # Force the note's language to match the lecture. An all-Chinese system
        # prompt otherwise biases even English-taught courses toward Chinese
        # output; a strong, English-language directive at the top of the user
        # message reliably anchors the model's output language. Target ~1:4.
        target = len(content) // 4
        if _detect_lang(content) == "en":
            user_content = (
                "IMPORTANT — LANGUAGE: This lecture is taught in English. Write the "
                "ENTIRE study note in English — every heading and all body text. Do "
                "NOT write the notes in Chinese. Use \"I.\", \"II.\", \"III.\" … for the "
                "top-level section headings (NOT Chinese numerals 一、二、三). If the "
                "lecture mentions homework, exams, attendance or group sign-ups, put "
                "them under a heading titled \"[Course Reminders]\" at the very top. "
                "Keep key foreign/technical terms in their original form.\n\n"
                # ``target`` is a CHARACTER count (len(content)//4). English words
                # average ~6 characters, so labeling it "words" would ask for ~6x
                # too much (longer than the input). Give the length hint in
                # characters — consistent with the Chinese branch's 字 count.
                f"Below is the transcript of the course \"{title}\" (aim for roughly "
                f"{target} characters of notes, about {max(1, target // 6)} words). "
                f"Begin the notes now:\n\n{content}"
            )
        else:
            user_content = (
                f"以下是课程《{title}》的录音文本，根据长度，你应该输出的字符数大约为"
                f"{target}字，请开始总结：\n\n{content}"
            )
        response = client.chat.completions.create(
            model=model,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_content},
            ],
            # 显式设足够大的 max_tokens：不设时各家默认会把输出截断在约 4-8K
            # token（≈6000 汉字），正是“输出太短”的主因。长逐字稿（可达 12 万字）
            # 的 1:4 详细笔记可逼近 5 万字；5 万汉字在最坏情况（含大量公式/英文/
            # markdown，≈1 字/token）约需 5 万 token。英文笔记更费字符但省 token
            # （约 3-4 字符/token），10 万字符英文输出 ≈ 2.5-4 万 token。设 60000 给
            # 公式密集的长英文/中文输出留足余量，同时仍在最矮的 Gemini（~65K）之下；
            # deepseek-flash（V4.1-Flash）上限 384K，各家均不低于此。
            max_tokens=60000,
            # temperature=0.3,
            timeout=180,
        )
        if not response.choices:
            raise ValueError("API returned empty choices — likely content filter or quota exceeded")
        result = response.choices[0].message.content
        # Detect a hard truncation: if the model stopped because it hit
        # max_tokens (not because it finished), the note is cut mid-sentence.
        # Surface it loudly so silent content loss can't slip through.
        finish = getattr(response.choices[0], "finish_reason", None)
        if finish == "length":
            print(
                f"[Summarizer] ⚠ WARNING: output hit max_tokens={60000} and was "
                f"TRUNCATED (finish_reason=length). The note may end mid-sentence; "
                f"raise max_tokens if this recurs."
            )
        elapsed = time.time() - t0
        # Token usage helps explain run cost — every provider's billing is
        # token-based, and rate-limit decisions key off prompt size much
        # more than character count.  Some providers (OpenAI-compatible)
        # leave usage None on streaming or error paths, so fall back to a
        # plain "no usage" line so the summary still prints.
        usage = getattr(response, "usage", None)
        if usage is not None:
            print(
                f"[Summarizer] Done ({model}): "
                f"{len(content)} chars input → {len(result)} chars output"
                f" in {elapsed:.0f}s "
                f"(tokens: prompt={getattr(usage,'prompt_tokens','?')}, "
                f"completion={getattr(usage,'completion_tokens','?')})"
            )
        else:
            print(
                f"[Summarizer] Done ({model}): {len(content)} chars input"
                f" → {len(result)} chars output in {elapsed:.0f}s"
            )
        return result

    def check_transcript_garbled(self, transcript: str) -> bool:
        """Check via LLM whether SenseVoice output is garbled foreign speech."""
        text = (transcript or "").strip()
        if len(text) < 80:
            return False
        n = len(text)
        if n <= 1500:
            sample = text
        else:
            mid = n // 2
            sample = (
                text[:500]
                + "\n...\n"
                + text[max(0, mid - 250):mid + 250]
                + "\n...\n"
                + text[-500:]
            )
        prompt = (
            "Below are excerpts from a lecture ASR transcript generated by a "
            "Chinese/English/Japanese/Korean ASR model. Determine whether the "
            "transcript is mostly coherent lecture speech (minor typos or "
            "occasional foreign words are fine), OR heavily garbled phonetic "
            "hallucinations caused by continuous speech in an unsupported "
            "language (e.g., Spanish, French, Thai misrecognized as nonsense).\n"
            "Reply with ONLY one word: PASS or GARBLED.\n\n"
            + sample
        )
        for provider in self.providers:
            client = self._clients[provider["name"]]
            for model in provider["models"]:
                try:
                    resp = client.chat.completions.create(
                        model=model,
                        messages=[{"role": "user", "content": prompt}],
                        temperature=0,
                        max_tokens=16,
                    )
                    verdict = (resp.choices[0].message.content or "").strip().upper()
                    print(f"[MinorLang] Quality check ({provider['name']}/{model}): {verdict}")
                    return "GARBLED" in verdict
                except Exception as e:
                    print(f"[MinorLang] Quality check failed on {model}: {e}")
        return False

    def summarize(self, title: str, content: str) -> tuple[str, str]:
        """Summarize lecture, trying providers in MODEL_PROVIDERS order.

        Returns (summary, model_used) where model_used is "{provider}/{model}".

        Raises:
            RuntimeError: if all providers/models fail.
        """
        if not content or not content.strip():
            return ("（内容为空）", "")

        errors = []
        for provider in self.providers:
            client = self._clients[provider["name"]]
            for model in provider["models"]:
                model_id = f"{provider['name']}/{model}"
                for attempt in range(1, _MAX_ATTEMPTS + 1):
                    try:
                        result = self._call_llm(client, model, title, content)
                        return (result, model_id)
                    except Exception as e:
                        # Retry the same model on transient errors (503/429/
                        # timeout) with backoff; otherwise fall straight
                        # through to the next model.
                        if _is_transient(e) and attempt < _MAX_ATTEMPTS:
                            wait = _RETRY_BACKOFF_SEC * (2 ** (attempt - 1))
                            print(f"[Summarizer] {model_id} transient "
                                  f"{type(e).__name__} (attempt {attempt}/"
                                  f"{_MAX_ATTEMPTS}), retrying in {wait:.0f}s")
                            time.sleep(wait)
                            continue
                        print(f"[Summarizer] {model_id} failed: "
                              f"{type(e).__name__}: {e}")
                        errors.append(f"{model_id}: {e}")
                        break  # give up on this model, try the next one

        raise RuntimeError(
            "All LLM models failed:\n" + "\n".join(errors)
        )
