# -*- coding: utf-8 -*-
import asyncio
import base64
import hashlib
import json
import math
import os
import random
import re
import time

from cloakbrowser import launch_async
from gap_cv import detect_gap_x, drag_distance_for

API_BASE = "https://accountmtapi.mobilelegends.com/"
BOOT_URL = "https://mtacc.mobilelegends.com/v3.0/inapp/loginbyemail"
_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
OUT_FILE = os.path.join(_BASE_DIR, "tokens.txt")

FETCH_HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/plain, */*",
    "X-Requested-With": "com.mobile.legends",
    "Referer": "https://mtacc.mobilelegends.com/",
    "Origin": "https://mtacc.mobilelegends.com",
}

_DRAG_FILE = os.path.join(_BASE_DIR, "best_drag_params.json")

_DEFAULT_P = {
    "t_lo": 0.22,
    "t_hi": 0.42,
    "base_n": 8,
    "density": 0.02,
    "accel_lo": 0.28,
    "accel_hi": 0.4,
    "peak_lo": 2.0,
    "peak_hi": 2.5,
    "wobble": 2.6,
    "rev_p": 0.0,
    "hold_lo": 1,
    "hold_hi": 2,
    "s_hold_lo": 0.02,
    "s_hold_hi": 0.05,
    "settle_lo": 0.008,
    "settle_hi": 0.018,
    "pre_drag": 0.3,
    "mid_clicks": 2,
}

try:
    with open(_DRAG_FILE, encoding="utf-8") as _f:
        _loaded = json.load(_f)
        _P = dict(_DEFAULT_P, **(_loaded.get("params") or {}))
except Exception:
    _P = dict(_DEFAULT_P)


def _md5(text: str) -> str:
    return hashlib.md5(text.encode("utf-8")).hexdigest().lower()


def _make_fake_payload() -> str:
    login = f"waf_trigger_{random.randint(1000, 9999)}@example.com"
    password = "123456"
    pw_hash = _md5(password)
    params = {"account": login, "md5pwd": pw_hash, "country": ""}
    sign = _md5("&".join(f"{k}={v}" for k, v in sorted(params.items())) + "&op=new_login_pwd")
    return json.dumps(
        {"op": "new_login_pwd", "sign": sign, "params": params, "lang": "en"},
        separators=(",", ":"),
    )


async def _touch(cdp, event_type: str, x: float, y: float, keep: bool = False) -> bool:
    pts = (
        []
        if keep
        else [
            {
                "x": float(x),
                "y": float(y),
                "radiusX": 6,
                "radiusY": 6,
                "force": 1,
                "id": 1,
            }
        ]
    )
    try:
        await cdp.send("Input.dispatchTouchEvent", {"type": event_type, "touchPoints": pts})
        return True
    except Exception:
        return False


async def _drag(page, context, sx: float, sy: float, dist: float, P: dict) -> bool:
    if dist <= 1.0:
        return False
    cdp = None
    R = lambda a, b: a + random.random() * (b - a)
    wobble_amp = float(P.get("wobble", 2.6) or 2.6)

    try:
        cdp = await context.new_cdp_session(page)

        pts = []
        x = 0.0
        accel_end = dist * R(0.28, 0.40)

        for i in range(2 + int(random.random() * 2)):
            x += R(3, 7) * (1 + i * 0.6)
            if x > accel_end:
                x = accel_end
                break
            pts.append({"x": x, "d": R(12, 25)})

        nf = 4 + int(random.random() * 4)
        remaining = dist - x
        for i in range(nf):
            step = remaining / (nf - i) * R(0.8, 1.2)
            if step < 4 or x + step >= dist - 1:
                break
            x += step
            pts.append({"x": x, "d": R(4, 9)})

        pts.append({"x": dist + R(1.5, 4.0), "d": R(12, 22)})
        pts.append({"x": dist + R(-1.0, 1.0), "d": R(10, 18)})
        pts.append({"x": dist, "d": R(5, 10)})
        pts.append({"x": dist, "d": R(5, 10)})

        await _touch(cdp, "touchStart", sx, sy)
        await asyncio.sleep(R(15, 30) / 1000.0)

        for p in pts:
            prog = min(max(p["x"] / dist, 0.0), 1.0)
            wobble = wobble_amp * math.sin(math.pi * prog)
            if p["x"] >= dist:
                dy = wobble * 0.3
            else:
                dy = wobble * R(0.55, 1.0)
            py = sy + dy + R(-0.4, 0.4)
            await _touch(cdp, "touchMove", sx + p["x"], py)
            await asyncio.sleep(p["d"] / 1000.0)

        await _touch(cdp, "touchEnd", sx + dist, sy, keep=True)
        return True
    except Exception as e:
        print(f"[solver] drag error: {e}")
        try:
            if cdp is not None:
                await _touch(cdp, "touchCancel", sx, sy, keep=True)
        except Exception:
            pass
        return False
    finally:
        if cdp is not None:
            try:
                await cdp.detach()
            except Exception:
                pass


async def _fetch_image_bytes(page, context, src: str) -> bytes:
    if not src:
        return b""
    if src.startswith("data:image/"):
        try:
            b64_part = re.sub(r"^data:image/[^;]+;base64,", "", src)
            return base64.b64decode(b64_part)
        except Exception:
            return b""
    try:
        resp = await context.request.get(src, timeout=8000)
        if resp and resp.ok:
            body = await resp.body()
            if body:
                return body
    except Exception:
        pass
    try:
        data_url = await page.evaluate(
            """async (url) => {
                try {
                    const r = await fetch(url, {credentials: 'include'});
                    const b = await r.blob();
                    return await new Promise((res) => {
                        const fr = new FileReader();
                        fr.onload = () => res(fr.result || '');
                        fr.onerror = () => res('');
                        fr.readAsDataURL(b);
                    });
                } catch (_) { return ''; }
            }""",
            src,
        )
        if isinstance(data_url, str) and data_url.startswith("data:image/"):
            b64_part = re.sub(r"^data:image/[^;]+;base64,", "", data_url)
            return base64.b64decode(b64_part)
    except Exception:
        pass
    return b""


def _run_coro_sync(coro):
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    result_box = {}
    err_box = {}

    def _runner():
        try:
            result_box["val"] = asyncio.run(coro)
        except Exception as exc:
            err_box["exc"] = exc

    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    t.join()
    if "exc" in err_box:
        raise err_box["exc"]
    return result_box.get("val")


import threading  # noqa: E402


class WAFSolver:
    def __init__(self, transport="cloak", headless=True, browser_id=1):
        self.transport = transport
        self.headless = headless
        self.browser_id = browser_id
        self.server_url = ""
        self.token = None
        self.asig = None
        self.solved_count = 0
        self._cookies = ""

    def ensure_session(self):
        return True

    def _reset_challenge(self):
        pass

    def _mark_dead(self, reason):
        pass

    def _waf_cookie_header(self):
        return self._cookies

    def solve_once(self, refresh=False):
        return self._solve_once(refresh=refresh)

    def _solve_once(self, refresh=False):
        self.token = None
        self.asig = None
        self._cookies = ""
        try:
            async def _run():
                browser = await launch_async(headless=self.headless, humanize=True)
                context = await browser.new_context(has_touch=True, ignore_https_errors=True)
                page = await context.new_page()
                page.set_default_timeout(20000)

                verify_success = False

                async def on_response(response):
                    nonlocal verify_success
                    url = response.url or ""
                    if any(k in url for k in ("verify", "slideVerify", "captcha", "_____tmd_____")):
                        try:
                            text = await response.text()
                            print(f"[NET] {response.status} {url}")
                            print(f"[NET] Body: {text[:240]}")
                            low = text.lower()
                            if (
                                '"verifyresult":true' in low
                                or '"success":true' in low
                            ):
                                verify_success = True
                        except Exception:
                            pass

                page.on("response", on_response)

                try:
                    await page.goto(BOOT_URL, wait_until="domcontentloaded", timeout=60000)

                    try:
                        body = _make_fake_payload()
                        await page.evaluate(
                            """([apiUrl, headers, payload]) => {
                                fetch(apiUrl, {
                                    method: 'POST',
                                    credentials: 'include',
                                    headers: headers,
                                    body: payload
                                }).catch(() => {});
                            }""",
                            [API_BASE, FETCH_HEADERS, body],
                        )
                    except Exception:
                        pass

                    try:
                        await page.wait_for_selector(
                            "#aliyunCaptcha-sliding-slider", timeout=20000
                        )
                    except Exception:
                        print("[solver] slider selector did not appear")
                        return False

                    await asyncio.sleep(0.8)

                    images_loaded = False
                    try:
                        await page.wait_for_function(
                            """() => {
                                const b = document.getElementById('aliyunCaptcha-img');
                                const p = document.getElementById('aliyunCaptcha-puzzle');
                                return !!(b && p && b.naturalWidth > 0 && p.naturalWidth > 0);
                            }""",
                            timeout=10000,
                        )
                        images_loaded = True
                    except Exception as e:
                        print(f"[solver] images did not load in time: {e}")

                    if images_loaded:
                        await asyncio.sleep(0.15)

                    slider_box = await page.evaluate(
                        """() => {
                            const s = document.getElementById('aliyunCaptcha-sliding-slider');
                            if (!s) return null;
                            const r = s.getBoundingClientRect();
                            return {x: r.x, y: r.y, w: r.width, h: r.height};
                        }"""
                    )
                    if not slider_box or slider_box.get("w", 0) <= 0:
                        print("[solver] invalid slider bounding box")
                        return False

                    geo = await page.evaluate(
                        """() => {
                            const bg = document.getElementById('aliyunCaptcha-img');
                            if (!bg) return {w: 320, nat: 320};
                            const r = bg.getBoundingClientRect();
                            return {w: r.width || 320, nat: bg.naturalWidth || 320};
                        }"""
                    )
                    scale = (float(geo["w"]) / float(geo["nat"])) if geo.get("nat") else 1.0

                    dom = await page.evaluate(
                        """() => {
                            const back = document.getElementById('aliyunCaptcha-img');
                            const piece = document.getElementById('aliyunCaptcha-puzzle');
                            return {
                                back: back ? back.src : null,
                                shadow: piece ? piece.src : null,
                                back_w: back ? back.naturalWidth : 0,
                                back_h: back ? back.naturalHeight : 0
                            };
                        }"""
                    )

                    print(
                        f"[solver] DOM: back={'yes' if dom and dom.get('back') else 'no'} "
                        f"shadow={'yes' if dom and dom.get('shadow') else 'no'} "
                        f"nat={dom.get('back_w') if dom else 0}x{dom.get('back_h') if dom else 0} "
                        f"scale={scale:.3f}"
                    )

                    back_bytes = await _fetch_image_bytes(page, context, (dom or {}).get("back") or "")
                    shadow_bytes = await _fetch_image_bytes(page, context, (dom or {}).get("shadow") or "")

                    print(f"[solver] image bytes: back={len(back_bytes)} shadow={len(shadow_bytes)}")

                    if len(back_bytes) > 0 and len(shadow_bytes) > 0:
                        g = detect_gap_x(back_bytes, shadow_bytes)
                        print(f"[solver] gap_cv result: {g}")
                        method = str(g.get("method") or "")
                        if (
                            method.startswith("no-")
                            or method.endswith("-error")
                            or int(g.get("gap_x") or 0) <= 0
                        ):
                            print(f"[solver] gap_cv FAILED ({method}), falling back to 280")
                            dist = 280.0
                        else:
                            target = float(g["gap_x"])
                            dist = float(drag_distance_for(target * scale))
                            print(
                                f"[solver] gap_cv target={target} "
                                f"(conf={g.get('confidence')}) -> drag {dist:.1f}px"
                            )
                    else:
                        print("[solver] gap_cv failed to extract images, falling back to 280")
                        dist = 280.0

                    sx = float(slider_box["x"]) + float(slider_box["w"]) / 2.0
                    sy = float(slider_box["y"]) + float(slider_box["h"]) / 2.0

                    dragged = await _drag(page, context, sx, sy, dist, _P)
                    if not dragged:
                        return False

                    await asyncio.sleep(2.0)

                    still_visible = False
                    try:
                        still_visible = await page.evaluate(
                            "() => !!document.getElementById('aliyunCaptcha-sliding-slider')"
                        )
                    except Exception:
                        pass

                    cookies = await context.cookies()
                    has_acw = any("acw" in str(c.get("name", "")).lower() for c in cookies)

                    if verify_success or (not still_visible and has_acw):
                        self._cookies = "; ".join(
                            f"{c['name']}={c['value']}" for c in cookies
                        )
                        self.solved_count += 1
                        return True
                    return False

                finally:
                    try:
                        page.remove_listener("response", on_response)
                    except Exception:
                        pass
                    try:
                        await context.close()
                    except Exception:
                        pass
                    try:
                        await browser.close()
                    except Exception:
                        pass

            return bool(_run_coro_sync(_run()))
        except Exception as e:
            print(f"[solver] Error: {e}")
            return False


def main():
    print("Launching browser...")
    solver = WAFSolver(headless=False)
    if not solver.solve_once():
        print("Failed to solve WAF.")
        return

    cookie_str = solver._waf_cookie_header()
    print(f"\nSolved! Cookies: {cookie_str}")

    token_str = f"=== Solved at {time.strftime('%Y-%m-%d %H:%M:%S')} ===\n"
    token_str += f"Cookies: {cookie_str}\n"
    token_str += "=" * 50 + "\n"
    with open(OUT_FILE, "a", encoding="utf-8") as f:
        f.write(token_str)
    print(f"\nSaved to {OUT_FILE}!")


if __name__ == "__main__":
    main()