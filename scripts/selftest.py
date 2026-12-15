#!/usr/bin/env python3
"""配置自测：验证 LLM 各 provider 与 QQ 邮箱 SMTP 是否真的可用。

由 .github/workflows/test_config.yml 在云端用真实 Secrets 运行，前端设置页的
"测试配置"按钮触发它。目的：添加完 API key / 邮箱后，不用等真正跑课程就能
知道配置到底通不通。

判定：
  - LLM：至少要有一个模型可用（否则总结必然全失败）→ 否则失败。
  - 邮箱：已配置则必须登录成功并能发出测试邮件；未配置则跳过（邮件为可选）。
  任一已配置组件失败 → 退出码 1；否则 0。

安全：绝不打印任何密钥，只打印 provider 名、模型名与错误类型/信息。
"""

import sys
from datetime import datetime

from src.runtime import config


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
    any_fail = False
    for p in providers:
        client = OpenAI(api_key=p["api_key"], base_url=p["base_url"])
        for model in p["models"]:
            label = f"{p['name']}/{model}"
            try:
                r = client.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": "回复 OK 即可"}],
                    max_tokens=5,
                    timeout=30,
                )
                if r.choices and r.choices[0].message.content:
                    print(f"  [OK]   {label} 可用")
                    any_ok = True
                else:
                    print(f"  [FAIL] {label} 返回空（可能触发内容风控或配额）")
                    any_fail = True
            except Exception as e:
                print(f"  [FAIL] {label}: {type(e).__name__}: {e}")
                any_fail = True

    if not any_ok:
        print("  >> 结论：没有任何模型可用，课程总结会全部失败，请修正。")
        return False
    if any_fail:
        print("  >> 结论：有可用模型，但部分模型失败——建议看上面的 [FAIL] 行，")
        print("           尤其确认 Gemini 兜底是否可用（DeepSeek 遇敏感内容会被拒）。")
    else:
        print("  >> 结论：全部模型可用。")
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
    print("iCourse 配置自测开始 @", datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    llm_ok = test_llm()
    email_res = test_email()  # True / False / None

    print("\n==== 总结 ====")
    print(f"  LLM  : {'通过' if llm_ok else '失败'}")
    if email_res is None:
        print("  邮箱 : 未配置（跳过）")
    else:
        print(f"  邮箱 : {'通过' if email_res else '失败'}")

    failed = (not llm_ok) or (email_res is False)
    if failed:
        print("\n结果：存在失败项 ❌（见上方 [FAIL] 行）")
        sys.exit(1)
    print("\n结果：全部通过 ✅")
    sys.exit(0)


if __name__ == "__main__":
    main()
