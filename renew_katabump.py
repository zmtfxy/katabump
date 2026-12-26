# -*- coding: utf-8 -*-
"""
KataBump 自动续期（SeleniumBase UC + 真实桌面鼠标点击 Turnstile）
适用环境：
  1. GitHub Actions 的 windows-latest（有真实桌面会话，不要用 ubuntu + xvfb，Turnstile 会判 failure）
  2. 本地 Windows 电脑直接运行（python renew_katabump.py）
"""
import json
import os
import re
import sys
import time
import traceback

import requests
from seleniumbase import SB

TG_BOT_TOKEN = os.environ.get("TG_BOT_TOKEN", "").strip()
TG_CHAT_ID = os.environ.get("TG_CHAT_ID", "").strip()
NTFY_URL = (os.environ.get("NTFY_URL") or "").strip()
NTFY_TOPIC = os.environ.get("NTFY_TOPIC", "").strip()
NTFY_SERVER = (os.environ.get("NTFY_SERVER") or "https://ntfy.sh").rstrip("/")
HTTP_PROXY = os.environ.get("HTTP_PROXY", "").strip()


def ntfy_headers(**kw):
    import base64
    h = {}
    for k, v in kw.items():
        h[k] = "=?UTF-8?B?" + base64.b64encode(str(v).encode("utf-8")).decode() + "?=" if k.lower() in ("title", "filename") else str(v)
    return h

TS_JS = (
    '(function(){var e=document.querySelector(\'input[name="cf-turnstile-response"]\');'
    "return e && e.value ? e.value.length : 0;})()"
)


def notify(icon, title, text, screenshot=None):
    body = f"{title}\n{text}"
    print(f"[Notify] {icon} {title} | {text}", flush=True)
    if TG_BOT_TOKEN and TG_CHAT_ID:
        try:
            requests.post(
                f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
                data={"chat_id": TG_CHAT_ID, "text": f"{icon} {body}"},
                timeout=20,
            )
            if screenshot and os.path.exists(screenshot):
                with open(screenshot, "rb") as f:
                    requests.post(
                        f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendPhoto",
                        data={"chat_id": TG_CHAT_ID},
                        files={"photo": f},
                        timeout=30,
                    )
        except Exception as e:
            print("[TG] 推送异常:", e, flush=True)
    ntfy_endpoint = None
    if NTFY_URL:
        ntfy_endpoint = NTFY_URL if NTFY_URL.startswith("http") else f"{NTFY_SERVER}/{NTFY_URL}"
    elif NTFY_TOPIC:
        ntfy_endpoint = f"{NTFY_SERVER}/{NTFY_TOPIC}"
    if ntfy_endpoint:
        try:
            headers = ntfy_headers(
                Title=f"{icon} {title}",
                Tags="warning" if icon in ("❌", "⚠️") else "white_check_mark",
                Priority="high" if icon in ("❌", "⚠️") else "default",
            )
            r = requests.post(ntfy_endpoint, data=body.encode("utf-8"), headers=headers, timeout=20)
            print(f"[Ntfy] 文字推送成功 (HTTP {r.status_code})", flush=True)
            if screenshot and os.path.exists(screenshot):
                fname = os.path.basename(screenshot)
                with open(screenshot, "rb") as f:
                    r2 = requests.put(ntfy_endpoint, data=f, headers=ntfy_headers(
                        Title=f"{title} - 截图", Filename=fname,
                        Priority="high" if icon in ("❌", "⚠️") else "default"
                    ), timeout=30)
                print(f"[Ntfy] 截图推送成功 (HTTP {r2.status_code})", flush=True)
        except Exception as e:
            print("[Ntfy] 推送异常:", e, flush=True)


def get_users():
    raw = os.environ.get("USERS_JSON", "").strip()
    if raw:
        arr = json.loads(raw)
        users = []
        for u in arr:
            uname = u.get("username") or u.get("email")
            pwd = u.get("password")
            for secret_val in (uname, pwd):
                if secret_val and len(str(secret_val)) > 2:
                    print(f"::add-mask::{secret_val}")
            users.append({"username": uname, "password": pwd})
        return users
    email = os.environ.get("KATABUMP_EMAIL", "").strip()
    pwd = os.environ.get("KATABUMP_PASSWORD", "").strip()
    if email and pwd:
        return [{"username": email, "password": pwd}]
    raise RuntimeError("未找到账号配置：请设置 USERS_JSON，或 KATABUMP_EMAIL + KATABUMP_PASSWORD")


def ts_token_len(sb):
    try:
        return sb.execute_script(TS_JS) or 0
    except Exception:
        return 0


def handle_turnstile(sb, label="验证", max_rounds=4):
    """用操作系统级真实鼠标点击 Turnstile 复选框，确认拿到 token 才算过。"""
    for rnd in range(1, max_rounds + 1):
        tok = ts_token_len(sb)
        print(f"[{label}] 第 {rnd} 轮检查 token 长度: {tok}", flush=True)
        if tok > 20:
            return True
        # 把组件滚到可视区域中央，避免被遮挡或裁切（uc_gui_click_captcha 按屏幕坐标找框）
        try:
            sb.execute_script(
                """(function(){
                    document.querySelectorAll('.cf-turnstile, [data-sitekey]').forEach(function(el){
                        el.scrollIntoView({block: 'center', behavior: 'instant'});
                        var p = el;
                        for (var i = 0; i < 4 && p; i++) { p.style.overflow = 'visible'; p = p.parentElement; }
                    });
                })()"""
            )
        except Exception:
            pass
        sb.sleep(1)
        if rnd <= 2:
            try:
                sb.uc_gui_click_captcha()
            except Exception as e:
                print(f"[{label}] uc_gui_click_captcha 异常: {str(e)[:200]}", flush=True)
        else:
            # 兜底：通过 CDP Input.dispatchMouseEvent 在复选框位置点击（Windows 桌面环境下同样有效）
            try:
                pos = sb.execute_script(
                    """(function(){
                        var el = document.querySelector('.cf-turnstile') || document.querySelector('[data-sitekey]');
                        if (!el) return null;
                        var r = el.getBoundingClientRect();
                        return {x: r.left + 28, y: r.top + r.height / 2};
                    })()"""
                )
                if pos:
                    cx, cy = pos["x"], pos["y"]
                    print(f"[{label}] 使用 CDP 点击坐标 ({cx:.1f}, {cy:.1f})", flush=True)
                    drv = sb.driver
                    for ev in (
                        {"type": "mouseMoved", "x": cx - 20, "y": cy + 10},
                        {"type": "mouseMoved", "x": cx, "y": cy},
                        {"type": "mousePressed", "x": cx, "y": cy, "button": "left", "clickCount": 1},
                        {"type": "mouseReleased", "x": cx, "y": cy, "button": "left", "clickCount": 1},
                    ):
                        drv.execute_cdp_cmd("Input.dispatchMouseEvent", ev)
                        time.sleep(0.12)
            except Exception as e:
                print(f"[{label}] CDP 点击异常: {str(e)[:200]}", flush=True)
        # 等待 token 下发（每次最多等 15 秒）
        for _ in range(15):
            sb.sleep(1)
            tok = ts_token_len(sb)
            if tok > 20:
                print(f"[{label}] ✅ Turnstile 已通过，token 长度 {tok}", flush=True)
                return True
    print(f"[{label}] ❌ {max_rounds} 轮后仍未拿到 token", flush=True)
    return False


def body_text(sb):
    try:
        return sb.get_text("body") or ""
    except Exception:
        return ""


def mask_email(email):
    if "@" not in email:
        return "***"
    name, domain = email.split("@", 1)
    return (name[:2] + "***@" + domain) if name else "***"


def process_user(sb, user):
    username, password = user["username"], user["password"]
    safe_name = re.sub(r"[^a-zA-Z0-9]", "_", username)[:30]
    os.makedirs("screenshots", exist_ok=True)

    sb.open("https://dashboard.katabump.com/auth/login")
    sb.sleep(5)

    # 填邮箱密码（如果已有持久会话已登录，URL 不含 login 则跳过）
    if "/auth/login" in sb.get_current_url():
        try:
            sb.type('input[name="email"]', username)
            sb.type('input[name="password"]', password)
        except Exception as e:
            shot = f"screenshots/{safe_name}_form_fail.png"
            sb.save_screenshot(shot)
            notify("❌", "Katabump 登录表单异常", f"账号: {mask_email(username)}\n{str(e)[:150]}", shot)
            return "FAIL"

        if not handle_turnstile(sb, label="登录"):
            shot = f"screenshots/{safe_name}_ts_fail.png"
            sb.save_screenshot(shot)
            notify("❌", "Katabump 登录验证码未通过", f"账号: {mask_email(username)}\nTurnstile 未出 token（可能是出口 IP 环境被拦）", shot)
            return "FAIL"

        # 用 JS 提交表单，避免残留遮罩拦截鼠标点击导致 60s 超时
        try:
            sb.execute_script(
                "(function(){var f=document.querySelector('form'); if(f){ if(f.requestSubmit) f.requestSubmit(); else f.submit(); } else { var b=document.getElementById('submit'); if(b) b.click(); }})()"
            )
        except Exception as e:
            print("提交登录表单异常:", e, flush=True)
        sb.sleep(8)

    if "/auth/login" in sb.get_current_url():
        shot = f"screenshots/{safe_name}_login_reject.png"
        sb.save_screenshot(shot)
        txt = body_text(sb)
        hint = ""
        for pat in [r"Incorrect password[^\n]*", r"密码[^\n]*错误", r"complete the captcha[^\n]*", r"Please enter[^\n]*"]:
            m = re.search(pat, txt)
            if m:
                hint = m.group(0)
                break
        notify("❌", "Katabump 登录被拒", f"账号: {mask_email(username)}\n仍在登录页。提示: {hint or '未知（检查账号密码或换干净 IP）'}", shot)
        return "FAIL"

    print("✅ 已进入后台:", sb.get_current_url(), flush=True)
    sb.sleep(3)

    # 点击服务器详情入口：按 href 定位，兼容中英文界面
    detail_href = sb.execute_script(
        "(function(){var a=document.querySelector('a[href*=\"/servers/edit?id=\"]'); return a ? a.href : null;})()"
    )
    if not detail_href:
        shot = f"screenshots/{safe_name}_no_server.png"
        sb.save_screenshot(shot)
        notify("❌", "Katabump 未找到服务器入口", f"账号: {mask_email(username)}", shot)
        return "FAIL"

    sb.open(detail_href)
    sb.sleep(5)

    # 尝试最多 3 次点击 Renew 流程
    for attempt in range(1, 4):
        try:
            opened = sb.execute_script(
                """(function(){
                    var btn = document.querySelector('button[data-bs-target="#renew-modal"]');
                    if (!btn) {
                        var cands = Array.from(document.querySelectorAll('button'));
                        btn = cands.find(function(b){ return /^(Renew|续期)$/i.test((b.textContent||'').trim()); });
                    }
                    if (!btn) return false;
                    btn.scrollIntoView({block:'center'});
                    btn.click();
                    return true;
                })()"""
            )
        except Exception as e:
            opened = False
            print("打开 Renew 模态框异常:", e, flush=True)

        if not opened:
            # 没有 Renew 按钮时先看是不是提示未到时间
            txt = body_text(sb)
            shot = f"screenshots/{safe_name}_no_renew_btn.png"
            sb.save_screenshot(shot)
            notify("⚠️", "Katabump 未找到 Renew 按钮", f"账号: {mask_email(username)}\n页面片段: {txt[:180].replace(chr(10), ' ')}", shot)
            return "FAIL"

        sb.sleep(3)

        # 如果模态框里也有 Turnstile，先确保 token 就绪
        has_ts_in_modal = sb.execute_script(
            "(function(){var m=document.querySelector('#renew-modal'); return !!(m && (m.querySelector('.cf-turnstile') || m.querySelector('[data-sitekey]') || m.querySelector('input[name=\"cf-turnstile-response\"]')));})()"
        )
        if has_ts_in_modal and ts_token_len(sb) == 0:
            handle_turnstile(sb, label=f"续期模态框(尝试{attempt})", max_rounds=3)

        # 提交模态框确认按钮
        sb.execute_script(
            """(function(){
                var m = document.querySelector('#renew-modal') || document.querySelector('div.modal.show');
                if (!m) return;
                var btn = m.querySelector('div.modal-footer button.btn.btn-primary') || m.querySelector('button.btn-primary');
                if (btn) btn.click();
            })()"""
        )
        sb.sleep(8)

        url_now = sb.get_current_url()
        txt = body_text(sb)
        low = txt.lower()

        # 1) 未到续期时间（属于正常跳过）
        if (
            "renew-error" in url_now
            or "can't renew your server yet" in low
            or "还不能续期" in txt
            or "尚未到续期" in txt
            or "未到续期时间" in txt
        ):
            m = re.search(r"as of\s+([^\(\n\r]+)", txt, re.I)
            next_time = m.group(1).strip() if m else "见后台提示"
            shot = f"screenshots/{safe_name}_skip.png"
            sb.save_screenshot(shot)
            notify("⏳", "Katabump 未到续期时间", f"账号: {mask_email(username)}\n下次可续期: {next_time}", shot)
            return "NOT_DUE"

        # 2) 需要验证码（模态框还在，且出现 captcha 提示）
        modal_still_open = sb.execute_script(
            "(function(){var m=document.querySelector('#renew-modal'); return !!(m && (m.classList.contains('show') || getComputedStyle(m).display !== 'none'));})()"
        )
        captcha_err = (
            "complete the captcha" in low
            or "完成人机验证" in txt
            or "请完成验证" in txt
        )

        if modal_still_open and (captcha_err or has_ts_in_modal):
            print(f"模态框仍打开（captcha_err={captcha_err}），第 {attempt} 次补点验证码...", flush=True)
            if handle_turnstile(sb, label=f"补验证码{attempt}", max_rounds=3):
                sb.sleep(2)
                sb.execute_script(
                    """(function(){
                        var m = document.querySelector('#renew-modal');
                        if (!m) return;
                        var btn = m.querySelector('div.modal-footer button.btn.btn-primary') || m.querySelector('button.btn-primary');
                        if (btn) btn.click();
                    })()"""
                )
                sb.sleep(8)
                if not sb.execute_script(
                    "(function(){var m=document.querySelector('#renew-modal'); return !!(m && m.classList.contains('show'));})()"
                ):
                    shot = f"screenshots/{safe_name}_success.png"
                    sb.save_screenshot(shot)
                    notify("✅", "Katabump 续期成功", f"账号: {mask_email(username)}\n补验证码后提交成功", shot)
                    return "OK"
            sb.refresh_page()
            sb.sleep(5)
            continue

        # 3) 模态框已关闭 -> 视为续期成功
        if not modal_still_open:
            shot = f"screenshots/{safe_name}_success.png"
            sb.save_screenshot(shot)
            notify("✅", "Katabump 续期成功", f"账号: {mask_email(username)}\n服务器已成功续期！", shot)
            return "OK"

        sb.refresh_page()
        sb.sleep(5)

    shot = f"screenshots/{safe_name}_renew_fail.png"
    sb.save_screenshot(shot)
    notify("❌", "Katabump 续期失败", f"账号: {mask_email(username)}\n多次尝试后模态框仍未关闭，请检查截图或手动续期", shot)
    return "FAIL"


def main():
    users = get_users()
    counts = {"OK": 0, "NOT_DUE": 0, "FAIL": 0}

    kwargs = dict(uc=True, headless=False, locale_code="en")
    if HTTP_PROXY:
        # 支持 http://user:pass@host:port 或 socks5://...
        kwargs["proxy"] = HTTP_PROXY
        print("使用 HTTP_PROXY 代理", flush=True)

    with SB(**kwargs) as sb:
        sb.set_window_size(1280, 900)
        for i, user in enumerate(users):
            print(f"\n=== 处理用户 {i + 1}/{len(users)}: {mask_email(user['username'])} ===", flush=True)
            try:
                res = process_user(sb, user)
            except Exception as e:
                traceback.print_exc()
                res = "FAIL"
            counts[res] = counts.get(res, 0) + 1

    print(f"\n汇总: 续期成功 {counts['OK']}，未到时间 {counts['NOT_DUE']}，失败 {counts['FAIL']}", flush=True)
    sys.exit(1 if counts["FAIL"] > 0 else 0)


if __name__ == "__main__":
    main()
