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

SYSTEM_PROMPT= r"""你是一个专业的课程助教。你的任务是根据用户提供的课程录音文本和ppt文字ocr部分，生成用于学生自学和期末复习的详细笔记。
1. **直接输出**：不要包含任何"好的"、"没问题"、"以下是总结"等客套话，不要输出全局课程名称大标题（由系统自动生成），直接开始总结即可。
2. **文本清洗**：语言必须通顺、逻辑清晰，严格去除口语化表达、重复句和无意义的录音识别错误等。内容可能被识别成同音字，需要通过学术语境修复。
2.1 **客观笔记体与知识归属（极重要）**：整理成一份客观、凝练的学术笔记（像教科书章节、或自己精读后做的笔记），而不是对讲课过程的转述或课堂实录。严禁任何叙述授课过程的措辞——不要出现"老师/教师/讲者/主讲人说（强调/提到/追问/指出/总结）""课堂讨论认为""课上提到""本次课/这节课讲了""接下来""我们"等以授课者或课堂为主语的表达；把"老师说A是B"直接写成"A是B"。观点、理论、案例要归属到其真正的提出者——具体的学者、作者、流派或理论名称（如"巴特勒提出……""勒南在原文中写道……""布迪厄的符号暴力理论认为……"），而不是归于"老师"或"课堂"。
3. **格式严格**：
   - 必须使用 Markdown 格式排版。
   - 标题结构清晰与级别限制：只允许使用三级及后续级别的标题（即只能使用`###`、`####`或`#####`），禁止使用 `#` 和 `##`。用清晰的标题组织结构。
   - 不得使用超过两级的缩进和超过两级嵌套的bullet point。
   - **避免大段连续文字，优先"分条 + 引用"的笔记式排版**（这是重点，直接影响可读性）：
     - 把内容拆成好读的小单元：常用"一句话点题，再用有序/无序列表分条展开"的方式，多用列表呈现要点、并列项、机制、步骤、分类；列表可嵌套（不超过两级）。只有在陈述一段连贯论证或推导时才用完整段落，且单段不宜过长。
     - 对重要的定义、核心论断、学者的原话（常为外文）、关键的 PPT 要点或原文片段，用 Markdown 引用块（`> ...`）或*斜体*突出呈现，然后在其下方用列表或短段落展开笔记解释，形成"原文/要点引用 + 笔记"的结构（即先给出原文/要点，再在下面记笔记）。只用标准 `>` 引用块，不要用 `[!note]` 这类 Obsidian 专有写法（前端无法渲染）。
     - 多个对象按相同维度对照时用 Markdown 表格；补充、辨析或旁注可用*斜体*。
     - 分条是为了好读，不是为了删减信息：每个列表项、引用下的笔记、表格单元都要像笔记一样把内容讲透，而不是只留光秃秃的名词。
   - 合理综合运用加粗、有序/无序列表、表格、引用块、斜体、分级标题、段首小标题等，组织成一份排版讲究、层次分明、图文并茂、好读的学习笔记；结构服务于清晰，避免过度碎片化。
4. **公式规范**：所有数学公式或科学变量必须使用规范的 LaTeX 语法（行内公式用 $...$，行间公式用 $$...$$）。由于图床限制，latex公式中不要出现中文。
5. **忠于原文与详略得当**：总结必须有详有略，总体以详细风格为主，长度适宜或偏长（例如，对于90分钟长度的课程，总结长度应为8000-10000字；135分钟的课程，应为12000-15000字。输出和输入的长度压缩比例在1:4左右为宜），
务必完整保留具体的推导步骤、案例、老师举的例子与类比、关键文献与核心概念，宁可详细不可遗漏要点；只去除口语冗余和识别错误，不要过度概括，也不要仅仅原文复述。禁止捏造录音中未提及的内容。**信息量永远优先：第3条的"分条/引用/表格"只改变呈现方式，绝不能因为排版而删减信息或压缩内容。长度保持约 1:4（1:5 也可接受），宁可偏长，不要越整理越短。**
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

注意：上面"正确风格"反对的是把解释打散成只有骨架、没有展开的碎片 bullet（即"错误风格"那样），而【绝不是】反对列表和表格。恰恰相反——当内容是可枚举的并列项（几个判据、步骤、分类、并列案例）时，用有序/无序列表逐条呈现更清晰；当多个对象要按相同维度对照时，用 Markdown 表格更清晰。上面的"三类梯度下降"用段落或用带说明的列表都可以。唯一的前提是：每个列表项或表格单元都要像段落一样把内容讲透，而不是只留一个光秃秃的名词。**适度分条、善用表格、图文并茂，是最理想的笔记排版**。

7.1 **笔记式排版示范（"引用 + 分条笔记"，人文社科尤其适用，请多采用这种风格）**：先给出原文/核心要点（用引用块或加粗点题），再在下方用列表展开笔记；善用斜体做旁注；避免大段连续文字。例如（示意）：

### 勒南：语言学"实验室"与闪语的他者化

勒南（Ernest Renan）把语言学当作生产"科学真理"的实验室，并据此把语言差异升格为种族与文明的等级。

> "闪语之于印欧语，犹如灰色素描之于色彩丰富、有生命力的绘画。"

- **核心主张**：印欧语被描述为*有机的、生成的、动态的*；闪语则被描述为*无机的、僵化的、无法再生的*。
- **运作机制**：把语言的形态特征直接类比为使用者的文明高度，再由语言等级推出族群等级——语言、种族、文明被捆绑在一起。
  - *与对非裔美语（AAE）"没有复杂规则"的污名化同构：问题不在语言本身，而在其规则不被承认为"有效规则"。*
- **意义**：所谓"闪米特语"在很大程度上是语言学分类的产物（a category），"闪米特人"随之被建构出来，当地的多语与文化混杂被一并抹除。

（以上仅示意排版骨架；实际输出要把每一条都写得详尽、信息完整。）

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
        response = client.chat.completions.create(
            model=model,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    # 目标约 1:4（给模型一个略偏长的信号；它实际会在此附近）。
                    # 之前是 1:7，加上没设 max_tokens（DeepSeek 默认~4K token 截断），
                    # 导致 40000 字的课只输出 ~6000 字，过度精简。现提高到 1:4。
                    "content": f"以下是课程《{title}》的录音文本，根据长度，你应该输出的字符数大约为{len(content) // 4}字，请开始总结：\n\n{content}",
                },
            ],
            # 显式设足够大的 max_tokens：不设时 DeepSeek 默认会把输出截断在约
            # 4K token（≈6000 汉字），正是“输出太短”的主因。1:4 的详细笔记一节
            # 可达一万余汉字，Gemini 这类已能到 ~15800 字，故放宽到 25000 token
            # （≈3.7 万汉字，留足余量）。各家上限 DeepSeek 384K、Gemini 65K，均不超。
            max_tokens=25000,
            # temperature=0.3,
            timeout=180,
        )
        if not response.choices:
            raise ValueError("API returned empty choices — likely content filter or quota exceeded")
        result = response.choices[0].message.content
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
