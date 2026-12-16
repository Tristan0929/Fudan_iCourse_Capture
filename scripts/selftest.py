#!/usr/bin/env python3
"""配置自测：验证 LLM 各 provider 或 QQ 邮箱 SMTP 是否真的可用。

由 .github/workflows/test_config.yml 在云端用真实 Secrets 运行，前端设置页的
"测试 API" / "测试邮箱"按钮分别触发。目的：添加完 API key / 邮箱后，不用等真正
跑课程就能知道配置到底通不通。

用法：
    python -u scripts/selftest.py --only llm      # 只测 LLM
    python -u scripts/selftest.py --only email    # 只测邮箱
    python -u scripts/selftest.py                 # 两个都测

判定：
  - LLM：至少要有一个模型"可用"→ 否则失败。503/429/超时算"暂时过载"（非配置
    问题），会重试一次；仅在没有任何模型可用时才判失败。
  - 邮箱：已配置则必须登录成功并能发出测试邮件；未配置则跳过。
  任一被测且已配置的组件失败 → 退出码 1；否则 0。

安全：绝不打印任何密钥，只打印 provider 名、模型名与错误类型/信息。
"""

import argparse
import os
import sys
import time
from datetime import datetime

# 脚本在 scripts/ 子目录运行，仓库根不在 sys.path 上，直接 import src 会失败。
# 把仓库根（本文件的上一级）插到最前面。
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from src.runtime import config  # noqa: E402


def _is_transient(e: Exception) -> bool:
    """503/429/超时/连接类错误 = 暂时过载，不是配置问题。"""
    try:
        import openai
        if isinstance(e, (openai.APITimeoutError, openai.APIConnectionError,
                          openai.RateLimitError, openai.InternalServerError)):
            return True
    except Exception:
        pass
    return getattr(e, "status_code", None) in (429, 500, 502, 503, 504)


def test_llm() -> bool:
    print("\n==== LLM 接口测试 ====")
    try:
        from openai import OpenAI
    except Exception as e:  # pragma: no cover
        print(f"  [FAIL] 未安装 openai 库: {type(e).__name__}: {e}")
        return False
    try:
        providers = config.resolve_model_providers()
    except Exception as e:
        print(f"  [FAIL] 无法解析 provider 配置: {type(e).__name__}: {e}")
        return False
    if not providers:
        print("  [FAIL] 没有任何 LLM provider 配置")
        print("         （至少需要设置 DEEPSEEK_API_KEY 或 GEMINI_API_KEY）")
        return False

    any_ok = False
    hard_fail = False  # 非瞬时错误（鉴权/模型不存在/内容风控）= 真·配置问题
    for p in providers:
        client = OpenAI(api_key=p["api_key"], base_url=p["base_url"])
        for model in p["models"]:
            label = f"{p['name']}/{model}"
            ok = False
            for attempt in (1, 2):  # 瞬时错误重试一次
                try:
                    r = client.chat.completions.create(
                        model=model,
                        messages=[{"role": "user", "content": "回复 OK 即可"}],
                        max_tokens=64,
                        timeout=30,
                    )
                    # 探针只验证"钥匙有效 + 模型存在 + 未限流 + 接口可达"，
                    # 即调用成功并返回了 choices 即可——不看内容：推理型模型
                    # （如 deepseek-v4-pro）可能把 content 留空只填 reasoning，
                    # 真正的内容风控只会在真实课程内容上触发，探针复现不了。
                    if r.choices:
                        print(f"  [OK]   {label} 可用")
                        ok = True
                        any_ok = True
                    else:
                        print(f"  [FAIL] {label} 未返回 choices（异常响应）")
                        hard_fail = True
                    break
                except Exception as e:
                    if _is_transient(e) and attempt == 1:
                        print(f"  [..]   {label} 暂时过载（{type(e).__name__}），3 秒后重试…")
                        time.sleep(3)
                        continue
                    if _is_transient(e):
                        print(f"  [WARN] {label} 暂时不可用：{type(e).__name__}: {e}")
                        print(f"         （503/429 多为服务器过载或限流，稍后重试通常可用，非配置错误）")
                    else:
                        print(f"  [FAIL] {label}: {type(e).__name__}: {e}")
                        hard_fail = True
                    break

    if not any_ok:
        print("  >> 结论：没有任何模型可用（真失败，或全部暂时过载），课程总结会失败。")
        return False
    if hard_fail:
        print("  >> 结论：有可用模型，但某些模型配置有误（见 [FAIL] 行），建议修正。")
    else:
        print("  >> 结论：模型可用。")
    return True


def test_email():
    """返回 True(通过) / False(失败) / None(未配置，跳过)。"""
    print("\n==== 邮箱（QQ SMTP）测试 ====")
    import smtplib
    from email.mime.text import MIMEText
    from email.utils import formataddr

    if not config.SMTP_EMAIL or not config.SMTP_PASSWORD:
        print("  [SKIP] 未配置 SMTP_EMAIL / SMTP_PASSWORD，跳过（邮件为可选功能）")
        return None

    server = None
    try:
        server = smtplib.SMTP_SSL(config.SMTP_HOST, config.SMTP_PORT, timeout=20)
        server.login(config.SMTP_EMAIL, config.SMTP_PASSWORD)
        print(f"  [OK]   SMTP 登录成功（{config.SMTP_HOST}:{config.SMTP_PORT}）")
    except Exception as e:
        print(f"  [FAIL] SMTP 登录失败: {type(e).__name__}: {e}")
        if server is not None:
            try:
                server.quit()
            except Exception:
                pass
        return False

    receiver = config.RECEIVER_EMAIL or config.SMTP_EMAIL
    try:
        body = "这是一封来自 iCourse 订阅器的配置自测邮件，收到即说明邮件收发正常。"
        msg = MIMEText(body, "plain", "utf-8")
        msg["Subject"] = "【iCourse】配置自测 " + datetime.now().strftime("%Y-%m-%d %H:%M")
        msg["From"] = formataddr(("iCourse 自测", config.SMTP_EMAIL))
        msg["To"] = receiver
        server.sendmail(config.SMTP_EMAIL, [receiver], msg.as_string())
        print("  [OK]   已向收件箱发送一封自测邮件，请到邮箱确认收到（也看下垃圾箱）。")
        return True
    except Exception as e:
        print(f"  [FAIL] 发送自测邮件失败: {type(e).__name__}: {e}")
        return False
    finally:
        try:
            server.quit()
        except Exception:
            pass


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", choices=["llm", "email"], default=None,
                        help="只测其中一项；不给则两项都测")
    args = parser.parse_args()

    print("iCourse 配置自测开始 @", datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    if args.only:
        print(f"（本次只测：{args.only}）")

    llm_ok = test_llm() if args.only in (None, "llm") else None
    email_res = test_email() if args.only in (None, "email") else None

    print("\n==== 总结 ====")
    if llm_ok is not None:
        print(f"  LLM  : {'通过' if llm_ok else '失败'}")
    if args.only in (None, "email"):
        print(f"  邮箱 : {'未配置' if email_res is None else ('通过' if email_res else '失败')}")

    # Explicitly asked to test email but nothing is configured → that is NOT
    # a pass.  (Previously this slipped through as "全部通过 ✅".)  In "both"
    # mode email stays optional, so an unconfigured email there is tolerated.
    if args.only == "email" and email_res is None:
        print("\n结果：邮箱未配置 ❌（请先设置 SMTP_EMAIL / SMTP_PASSWORD / RECEIVER_EMAIL）")
        sys.exit(2)

    failed = (llm_ok is False) or (email_res is False)
    if failed:
        print("\n结果：存在失败项 ❌（见上方 [FAIL] 行）")
        sys.exit(1)
    print("\n结果：全部通过 ✅")
    sys.exit(0)


if __name__ == "__main__":
    main()
