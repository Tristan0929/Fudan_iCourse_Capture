import os

STUDENT_ID = os.environ.get("StuId", "")
PASSWORD = os.environ.get("UISPsw", "")
TOTP_SECRET = os.environ.get("UIS_TOTP_SECRET", "").strip()

WEBVPN_BASE = "https://webvpn.fudan.edu.cn"
IDP_BASE = "https://id.fudan.edu.cn"
ICOURSE_BASE = "https://icourse.fudan.edu.cn"

WEBVPN_AES_KEY = b"wrdvpnisthebest!"
WEBVPN_AES_IV = b"wrdvpnisthebest!"

TENANT_CODE = "222"
GROUP_CODE = "2095000001"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0.0.0 Safari/537.36"
)

# 程序从上到下尝试供应商，每家按 models 的顺序逐个尝试，成功即停止。
# 移动整个 {...} 配置块即可调整优先级。例如把 custom_2 移到最前面就会优先使用它。
#
# 除内置供应商外，最多可接入两个兼容 OpenAI Chat Completions 的端点，无需修改工作流。
# 1. 找到下方的 custom_1 或 custom_2，在 default_base_url 中直接填写接口根地址，
#    例如 "https://api.example.com/v1"，不含 /chat/completions。
# 2. 在 models 中填写实际模型 ID，例如 ["model-a", "model-b"]。
#    name 可以改名，请保持唯一（同名会合并模型）。不要改动 api_key_env。
# 3. 在仓库 Settings → Secrets and variables → Actions 中只需添加对应的 API Key。
#    custom_1 使用 CUSTOM_PROVIDER_1_API_KEY，custom_2 使用 CUSTOM_PROVIDER_2_API_KEY。
#    本地运行时设置同名环境变量。不要把 API Key 写进代码。
# 缺少密钥、地址或模型时自动跳过。将 models 设为 [] 即可停用该供应商。
MODEL_PROVIDERS: list[dict] = [
    # 兜底顺序（2026-12-17 调整）：deepseek-flash → Gemini → deepseek-v4-pro → 魔搭。
    #   · deepseek-flash（V4.1-Flash）为主力：整理录音稿成笔记不吃模型自身知识，
    #     flash 足够且更省更快，价格约 pro 的 1/3、并发更高。
    #   · 其次 Gemini：DeepSeek 触发内容风控（学术政治/历史内容常拒）或不可用时接管，
    #     且其笔记详细度口碑好，故提到 v4-pro 之前。
    #   · 再退到 deepseek-v4-pro（同 DeepSeek 端点，另起名避免被合并），最后魔搭。
    # 注意：resolve_model_providers 会把【同名】供应商合并到第一个，所以 v4-pro 用
    # 独立名 deepseek_pro（共用 DEEPSEEK_API_KEY / 端点），才能排到 Gemini 之后。
    {
        "name": "deepseek",
        "api_key_env": "DEEPSEEK_API_KEY",
        "base_url_env": "DEEPSEEK_BASE_URL",
        "default_base_url": "https://api.deepseek.com/v1",
        "models": [
            "deepseek-flash",
        ],
    },
    # 第一兜底：Gemini。用滚动别名 gemini-flash-latest（永远指向当前 Flash，
    # Google 下线旧版时不会 404）；gemini-3.8-flash 为显式名作二次兜底。
    {
        "name": "gemini",
        "api_key_env": "GEMINI_API_KEY",
        "base_url_env": "GEMINI_BASE_URL",
        "default_base_url": "https://generativelanguage.googleapis.com/v1beta/openai/",
        "models": [
            "gemini-flash-latest",
            "gemini-3.8-flash",
        ],
    },
    # 第二兜底：DeepSeek V4-Pro（同家端点，独立名避免与上面的 deepseek 合并）。
    # DeepSeek 自 2026-09 起退役 V4-Pro，并将其请求重定向到 V4.1-Flash，故仅作兜底。
    {
        "name": "deepseek_pro",
        "api_key_env": "DEEPSEEK_API_KEY",
        "base_url_env": "DEEPSEEK_BASE_URL",
        "default_base_url": "https://api.deepseek.com/v1",
        "models": [
            "deepseek-v4-pro",
        ],
    },
    # 第三兜底：ModelScope（魔搭，用 DASHSCOPE_API_KEY 存魔搭 token）。排在 DeepSeek、
    # Gemini 之后——只有前两家都失败才会用到，正常跑课走不到这里，不影响速度。
    # 它和 Gemini 不在同一套服务器上：Gemini 大面积 503 时它多半还活着；且走另一条
    # 审核链路，DeepSeek 官方接口拒掉的内容在这里有机会通过。
    # 模型名以魔搭“模型库 → API-Inference”为准；若某个名失效（点“测试 API”报 404），
    # 换成平台当前在售的名即可。没设 DASHSCOPE_API_KEY 时整条自动跳过。
    {
        "name": "modelscope",
        "api_key_env": "DASHSCOPE_API_KEY",
        "base_url_env": "DASHSCOPE_BASE_URL",
        "default_base_url": "https://api-inference.modelscope.cn/v1/",
        # 只保留经“测试 API”确认在魔搭在售、可用的模型名。
        # （魔搭命名与 DeepSeek 官方不同：官方的 deepseek-flash 在这里不存在，
        #  曾试的 deepseek-ai/DeepSeek-V4.1-Flash 魔搭无提供方支持，已移除。）
        "models": [
            "deepseek-ai/DeepSeek-V4-Pro-0813",
        ],
    },
    # 可选（来自上游）：两个兼容 OpenAI Chat Completions 的自定义端点，默认空 = 自动跳过。
    # 用法：在 default_base_url 填接口根地址（不含 /chat/completions），models 填实际模型 ID，
    # 并在 Secrets 里加 CUSTOM_PROVIDER_1_API_KEY / CUSTOM_PROVIDER_2_API_KEY。
    {
        "name": "custom_1",
        "api_key_env": "CUSTOM_PROVIDER_1_API_KEY",
        "default_base_url": "",
        "models": [],
    },
    {
        "name": "custom_2",
        "api_key_env": "CUSTOM_PROVIDER_2_API_KEY",
        "default_base_url": "",
        "models": [],
    },
]


def resolve_model_providers() -> list[dict]:
    """Resolve MODEL_PROVIDERS into runtime configs.

    Skips entries without a key, URL or models. Same-name entries get
    their model lists merged into the first occurrence (Summarizer's client
    dict keys on name and would otherwise collide).

    Returns:
        list of {name, api_key, base_url, models}.
    """
    resolved: list[dict] = []
    by_name: dict[str, dict] = {}
    for p in MODEL_PROVIDERS:
        api_key = os.environ.get(p["api_key_env"], "").strip()
        if not api_key:
            continue
        base_url = p.get("default_base_url", "").strip()
        if url_env := p.get("base_url_env"):
            base_url = os.environ.get(url_env, "").strip() or base_url
        models = [model.strip() for model in p["models"] if model.strip()]
        if not base_url or not models:
            continue
        if p["name"] in by_name:
            existing = by_name[p["name"]]
            for m in models:
                if m not in existing["models"]:
                    existing["models"].append(m)
            continue
        entry = {
            "name": p["name"],
            "api_key": api_key,
            "base_url": base_url,
            "models": models,
        }
        resolved.append(entry)
        by_name[p["name"]] = entry
    return resolved


# Legacy compatibility shims (kept so other modules importing these don't break)
DASHSCOPE_API_KEY = os.environ.get("DASHSCOPE_API_KEY", "")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")

# QQ SMTP
SMTP_EMAIL = os.environ.get("SMTP_EMAIL", "")
SMTP_PASSWORD = os.environ.get("SMTP_PASSWORD", "")
RECEIVER_EMAIL = os.environ.get("RECEIVER_EMAIL", "")
SMTP_HOST = "smtp.qq.com"
SMTP_PORT = 465

# Database & Storage
DATA_DIR = os.environ.get("DATA_DIR", "data")
VIDEO_DIR = os.path.join(DATA_DIR, "videos")
AUDIO_DIR = os.path.join(DATA_DIR, "audio")  # ffmpeg-decoded f32le scratch buffers
DB_PATH = os.environ.get("DB_PATH", os.path.join(DATA_DIR, "icourse.db"))

# Sherpa-onnx ASR model directory.  Default: SenseVoice (zh+en+ja+ko+yue, int8).
# ASR_MODEL_DIR is the new name; SENSEVOICE_MODEL_DIR is the legacy env var
# kept as a fallback so existing CI cache keys keep working.
ASR_MODEL_DIR = os.environ.get(
    "ASR_MODEL_DIR",
    os.environ.get(
        "SENSEVOICE_MODEL_DIR",
        "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    ),
)
SENSEVOICE_MODEL_DIR = ASR_MODEL_DIR  # alias for any straggler imports
SILERO_VAD_PATH = os.environ.get("SILERO_VAD_PATH", "silero_vad.onnx")

# ASR backend selector — Transcriber dispatches on this.  When changing,
# ASR_MODEL_DIR must point at a matching sherpa-onnx model bundle:
#   sensevoice — sherpa-onnx-sense-voice-* (multi-lang CTC, single model)
#   firered    — sherpa-onnx-fire-red-asr2-ctc-* (CTC, single model.onnx)
#   zipformer  — sherpa-onnx-zipformer-* (transducer, encoder/decoder/joiner)
ASR_BACKEND = os.environ.get("ASR_BACKEND", "sensevoice").strip().lower()
# Inference thread count.  4 fully saturates a 4-vCPU GitHub runner.
ASR_NUM_THREADS = int(os.environ.get("ASR_NUM_THREADS", "4"))

# ── Scheduler concurrency knobs.  All overridable via env. ────────────────
# image_pool: PPT image downloads.  Kept deliberately modest (6) rather than
# maxing out bandwidth: the goal is to stay well under iCourse's rate-control
# radar so a routine run never looks like a scraper and risks the account /
# interface being throttled or blocked.  Raise IMAGE_WORKERS only if you know
# the platform tolerates it.
IMAGE_WORKERS = int(os.environ.get("IMAGE_WORKERS", "6"))
# Polite delay (seconds) inserted between successive iCourse API calls in the
# tight enumeration / pagination loops (term discovery, PPT paging, per-course
# detail).  A small pause turns a burst of dozens of back-to-back requests
# into a steady trickle, which is the single most effective guard against
# tripping the platform's abuse detection.  Set to 0 to disable.
API_PACING_DELAY = float(os.environ.get("API_PACING_DELAY", "0.6"))
# Global activity watchdog (main.run_with_stall_restart): if the WHOLE run
# produces no log output for this many seconds it is judged wedged — the run
# is interrupted and restarted from scratch (already-done lectures are skipped).
# Covers stalls the transcriber's own audio watchdog can't see, e.g. a network
# call during prefetch that hangs BEFORE transcription starts.  During healthy
# transcription the ASR heartbeat prints every ~30s, so this stays far above
# that; raise it if a legitimately slow step ever trips it.
PIPELINE_STALL_SECONDS = float(os.environ.get("PIPELINE_STALL_SECONDS", "300"))
# OCR pool: pool size is the hard ceiling; a fixed BoundedSemaphore(OCR_MAX_TARGET)
# gates live concurrency since RapidOCR is single-threaded CPU-bound.
OCR_MAX_WORKERS = int(os.environ.get("OCR_MAX_WORKERS", "8"))
# Fixed cap — no dynamic CPU-based adjustment.  RapidOCR is single-threaded;
# more than 2 concurrent workers don't increase throughput on 4-core runners.
OCR_MAX_TARGET = int(os.environ.get("OCR_MAX_TARGET", "2"))
# Two concurrent ffmpeg audio extractions: the current lecture being
# transcribed + one pre-decoded for the next lecture.  Bandwidth-fair sharing
# at 20 MB/s split = ~10 MB/s each.
VIDEO_DOWNLOAD_CONCURRENCY = int(
    os.environ.get("VIDEO_DOWNLOAD_CONCURRENCY", "2")
)

# 是否优先使用 iCourse 官方字幕（跳过 ASR 转录）。默认优先视频；
# 视频 URL 缺失时无论此项设置如何，均尝试以官方字幕兜底。
USE_OFFICIAL_TRANSCRIPT = (
    os.environ.get("USE_OFFICIAL_TRANSCRIPT", "").strip().lower()
    in ("1", "true", "yes")
)

# 是否开启小语种增强（SenseVoice 后由 LLM 质检，乱码则自动切本地 faster-whisper）
MINOR_LANG_MODE = (
    os.environ.get("MINOR_LANG_MODE", "").strip().lower()
    in ("1", "true", "yes")
)
WHISPER_MODEL_SIZE = os.environ.get("WHISPER_MODEL_SIZE", "small").strip() or "small"

# 监控的课程 ID 列表
COURSE_IDS = [
    c.strip()
    for c in os.environ.get("COURSE_IDS", "").split(",")
    if c.strip()
]

# 精确映射：课程 → 该课程要（强制重）跑的 sub_id 列表。
# 格式：courseId:sub,sub,sub;courseId2:sub,sub
#   · 逗号分隔同一门课的多个 sub_id
#   · 分号分隔不同课程
# 对列出的课程，只（强制）跑其 sub_id（即使之前已标记处理过也会重跑）；
# 某课程若写成 "courseId:" 或 "courseId"（无 sub_id），则跑它全部未处理的课次。
# 比 COURSE_IDS + SUB_IDS 精确：后者对所有课程共用同一份 sub_id 清单，
# 无法表达「A 课跑这几节、B 课跑那几节」。
def _parse_course_subs(raw: str) -> dict:
    result: dict = {}
    for group in raw.split(";"):
        group = group.strip()
        if not group:
            continue
        if ":" in group:
            cid, subs = group.split(":", 1)
        else:
            cid, subs = group, ""
        cid = cid.strip()
        if not cid:
            continue
        sub_list = [s.strip() for s in subs.split(",") if s.strip()]
        result.setdefault(cid, [])
        result[cid].extend(sub_list)
    return result


COURSE_SUBS = _parse_course_subs(os.environ.get("COURSE_SUBS", ""))

# 批量重做摘要：对「已有逐字稿」的课次，无论是否已处理，都用当前 prompt
# （现为 1:4）重新生成摘要。复用已存转录，不重新下载视频/做 ASR，故很快、很省。
# 用于一次性把旧的过度精简（1:7/1:8）的摘要刷新成更详细的版本。
RESUMMARIZE = os.environ.get("RESUMMARIZE", "").strip().lower() in ("1", "true", "yes")

# 重做摘要时要【跳过】的 sub_id（逗号分隔）。用于保留个别手工/其他模型生成、
# 不想被覆盖的优质摘要，例如某节已用 Gemini 精修过、希望原样保留。
EXCLUDE_SUB_IDS = {
    s.strip() for s in os.environ.get("EXCLUDE_SUB_IDS", "").split(",") if s.strip()
}

# 指定只处理这些 sub_id（逗号分隔）。在重做摘要（RESUMMARIZE）模式下，
# 填了它就只重跑这几节（跨课程按 sub_id 精确定位），方便先拿一两节调 prompt、
# 看前后对比，满意后再批量跑整门课。
SUB_IDS = {
    s.strip() for s in os.environ.get("SUB_IDS", "").split(",") if s.strip()
}

# COURSE_SUBS 里列出的课程自动并入 COURSE_IDS（去重、保序），
# 这样既有的 COURSE_IDS 处理流程无需改动即可一并处理它们。
for _cid in COURSE_SUBS:
    if _cid not in COURSE_IDS:
        COURSE_IDS.append(_cid)

# 学期级课程目录爬取（已弃用 — main.py 现在自动发现所有学期）。
# 保留此变量仅用于兼容老部署环境，新部署无需设置。
# 例：CRAWL_TERM=25
CRAWL_TERM = os.environ.get("CRAWL_TERM", "").strip()
