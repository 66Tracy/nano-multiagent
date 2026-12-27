"""Web/Desktop palette discipline: no deep purple fills and no site-style decoration in-app.

Crewden 应用内用色纪律见 docs/product/web-im-principles.md「Crewden 的视觉风格」：
炭黑 action 承担常规主按钮与开启态控件，浅紫 tint 承担选中底、轻按钮与标签，
米黄 hero 只给每屏唯一的最重要入口，深品牌紫只出现在品牌标识清单。
本契约防止两类系统性回流：深紫/高饱和紫重新成为交互色，以及官网式硬投影/点阵外溢到应用内。
"""

from __future__ import annotations

import colorsys
import math
import re
from dataclasses import dataclass
from functools import cache
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
FRONTEND_SRC = ROOT / "src/IM/frontend/src"
STARTUP_PAGE = ROOT / "apps/desktop/src/host_server/startup_page.rs"
GLOBAL_CSS = FRONTEND_SRC / "styles/global.css"
PRINCIPLES_HINT = (
    "See docs/product/web-im-principles.md「Crewden 的视觉风格」: use --im-action / --im-tint* / "
    "--im-hero* tokens; deep brand purple is reserved for the brand-mark list."
)

# 官网保持更活泼的现状（spec 非目标），整体豁免。
PUBLIC_SITE_PREFIX = "features/home/"

# 品牌标识清单（design.md 决策 2）。这些位置允许引用 var(--im-brand)。
BRAND_MARK_FILES = {
    "app/shell/app-shell.css": "应用左栏 logo",
    "app/shell/nano-brand.tsx": "应用左栏 logo 组件",
    "chat/components/workspace-welcome.css": "工作区欢迎吉祥物",
}
BRAND_MARK_FILES = {
    ("features/" + path if path.startswith("chat/") else path): reason
    for path, reason in BRAND_MARK_FILES.items()
}

# 深紫豁免清单：(相对路径, 该行必须包含的片段 或 None 表示整个文件, 理由)。
DEEP_PURPLE_EXEMPTIONS: tuple[tuple[str, str | None, str], ...] = (
    ("styles/global.css", "--im-brand:", "品牌色 token 定义本身，仅被品牌标识清单引用"),
    ("features/settings/agents/agent-cover.tsx", None, "Agent 插画属角色形象，spec 非目标"),
    (
        "features/chat/interactive/open-intelligent-ui/components/theme.css",
        "--iui-purple",
        "Open Intelligent UI 图表数据分类色（含深色外观的 soft 底），不是品牌或交互色",
    ),
    (
        "features/chat/interactive/open-intelligent-ui/components/theme.css",
        "--iui-badge-purple:",
        "Open Intelligent UI 徽章分类色，与 --iui-purple 同属数据分类调色板",
    ),
    (
        "features/chat/interactive/open-intelligent-ui/components/theme.css",
        "--iui-chart-3:",
        "Open Intelligent UI 图表数据第 3 分类色，不是品牌或交互色",
    ),
    ("startup_page.rs", 'path fill="#6B43D8"', "Desktop 启动页 logo，属品牌标识清单"),
)

# 硬投影/点阵豁免：(相对路径, 该块必须包含的片段, 理由)。
DECORATION_EXEMPTIONS: tuple[tuple[str, str, str], ...] = (
    (
        "features/tasks/task-graphs.css",
        ".tasks-graph-scroll",
        "任务图画布的低对比对齐网格（--im-border 色点），是编辑画布的功能性定位参考，不是官网装饰",
    ),
)


# ---------------------------------------------------------------- color parsing


@dataclass(frozen=True)
class Color:
    r: float  # 0..1 sRGB
    g: float
    b: float
    a: float = 1.0

    def hsl(self) -> tuple[float, float, float]:
        """Return (hue degrees, saturation 0..1, lightness 0..1)."""
        h, lightness, s = colorsys.rgb_to_hls(self.r, self.g, self.b)
        return h * 360.0, s, lightness


HEX_RE = re.compile(r"#([0-9a-fA-F]{3,8})(?![0-9a-zA-Z_-])")
FUNC_RE = re.compile(r"\b(rgba?|hsla?|oklch)\(([^()]*)\)", re.IGNORECASE)


def _parse_hex(digits: str) -> Color | None:
    if len(digits) in (3, 4):
        digits = "".join(ch * 2 for ch in digits)
    if len(digits) not in (6, 8):
        return None
    values = [int(digits[i : i + 2], 16) / 255.0 for i in range(0, len(digits), 2)]
    return Color(*values) if len(values) == 4 else Color(values[0], values[1], values[2])


def _split_args(body: str) -> tuple[list[str], str | None] | None:
    if "var(" in body or "calc(" in body:
        return None
    alpha: str | None = None
    if "/" in body:
        body, alpha = body.split("/", 1)
        alpha = alpha.strip()
    parts = [p for p in re.split(r"[\s,]+", body.strip()) if p]
    if alpha is None and len(parts) == 4:
        alpha = parts.pop()
    return parts, alpha


def _num(token: str, scale: float = 1.0) -> float:
    if token.endswith("%"):
        return float(token[:-1]) / 100.0 * scale
    return float(token)


def _alpha(token: str | None) -> float:
    if token is None or token == "":
        return 1.0
    return _num(token) if not token.endswith("%") else float(token[:-1]) / 100.0


def _hue(token: str) -> float:
    token = token.lower()
    if token.endswith("deg"):
        return float(token[:-3])
    if token.endswith("turn"):
        return float(token[:-4]) * 360.0
    if token.endswith("rad"):
        return math.degrees(float(token[:-3]))
    return float(token)


def _oklch_to_rgb(lightness: float, chroma: float, hue: float) -> tuple[float, float, float]:
    a = chroma * math.cos(math.radians(hue))
    b = chroma * math.sin(math.radians(hue))
    l_ = lightness + 0.3963377774 * a + 0.2158037573 * b
    m_ = lightness - 0.1055613458 * a - 0.0638541728 * b
    s_ = lightness - 0.0894841775 * a - 1.2914855480 * b
    lc, mc, sc = l_**3, m_**3, s_**3
    lin = (
        4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
        -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
        -0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc,
    )

    def encode(v: float) -> float:
        v = min(max(v, 0.0), 1.0)
        return 12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055

    return encode(lin[0]), encode(lin[1]), encode(lin[2])


def _parse_func(name: str, body: str) -> Color | None:
    split = _split_args(body)
    if split is None:
        return None
    parts, alpha_token = split
    if len(parts) != 3:
        return None
    try:
        name = name.lower()
        alpha = _alpha(alpha_token)
        if name.startswith("rgb"):
            r, g, b = (_num(p, 255.0) / 255.0 for p in parts)
            return Color(r, g, b, alpha)
        if name.startswith("hsl"):
            h = _hue(parts[0]) % 360.0
            s = _num(parts[1]) if parts[1].endswith("%") else float(parts[1]) / 100.0
            lightness = _num(parts[2]) if parts[2].endswith("%") else float(parts[2]) / 100.0
            r, g, b = colorsys.hls_to_rgb(h / 360.0, lightness, s)
            return Color(r, g, b, alpha)
        lightness = _num(parts[0])
        chroma = _num(parts[1], 0.4)
        r, g, b = _oklch_to_rgb(lightness, chroma, _hue(parts[2]))
        return Color(r, g, b, alpha)
    except ValueError:
        return None


def find_colors(text: str) -> list[tuple[str, Color]]:
    """Return every parseable literal color in ``text`` with its source token."""
    found: list[tuple[str, Color]] = []
    for match in HEX_RE.finditer(text):
        color = _parse_hex(match.group(1))
        if color is not None:
            found.append((match.group(0), color))
    for match in FUNC_RE.finditer(text):
        color = _parse_func(match.group(1), match.group(2))
        if color is not None:
            found.append((match.group(0), color))
    return found


def is_deep_purple(color: Color) -> bool:
    """Deep or glaring high-saturation purple that reads as a solid/electric fill (design 决策 5)."""
    hue, sat, light = color.hsl()
    if not (244.9 <= hue <= 300.0 and color.a >= 0.35):
        return False
    return (sat >= 0.30 and light <= 0.62) or (sat >= 0.60 and light <= 0.70)


SHADOW_DECL_RE = re.compile(
    r"(?:box-shadow|text-shadow|boxShadow|textShadow)\s*:[^;{}]*", re.IGNORECASE
)
DROP_SHADOW_RE = re.compile(r"drop-shadow\([^()]*(?:\([^()]*\)[^()]*)*\)")
TW_SHADOW_RE = re.compile(r"\b(?:drop-)?shadow-\[[^\]]*\]")
SHADOW_OVERLAY_VAR_RE = re.compile(r"--[\w-]*(?:shadow|overlay)[\w-]*\s*:[^;{}]*", re.IGNORECASE)
TW_PURPLE_UTIL_RE = re.compile(
    r"\b(?:bg|text|border|ring|accent|from|to|via)-(?:purple|violet)-\d{2,3}(?:/\d{1,3})?\b"
)


def _is_zero_blur_offset_shadow_layer(layer: str) -> bool:
    """Non-inset zero-blur layer with ≥1px offset (e.g. `0 1px 0 #4b2a9d` press-lip)."""
    s = layer.strip().strip("'\"`").replace("_", " ")
    if not s or "inset" in s.split():
        return False
    color_free = s
    for token, _ in find_colors(s):
        color_free = color_free.replace(token, " ")
    color_free = re.sub(r"var\([^()]*\)", " ", color_free)
    lengths = [px for px in (_to_px(t) for t in color_free.split()) if px is not None]
    if len(lengths) < 2:
        return False
    x, y = lengths[0], lengths[1]
    blur = lengths[2] if len(lengths) > 2 else 0.0
    return (abs(x) >= 1 or abs(y) >= 1) and blur == 0


def _strip_soft_shadow_decl(match: re.Match[str]) -> str:
    """Blank blurred/0-offset/inset shadows, but preserve non-inset zero-blur press-lips."""
    decl = match.group(0)
    if re.match(r"(?:box-shadow|boxShadow)\s*:", decl, re.IGNORECASE):
        _, _, val = decl.partition(":")
        kept = [layer for layer in _split_top_level(val) if _is_zero_blur_offset_shadow_layer(layer)]
        if kept:
            return "box-shadow: " + ", ".join(kept)
    return re.sub(r"[^\n]", " ", decl)


def strip_exempt_contexts(text: str) -> str:
    """Blank out soft shadow/overlay values while keeping crisp zero-blur press-lips visible."""
    text = SHADOW_OVERLAY_VAR_RE.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), text)
    text = SHADOW_DECL_RE.sub(_strip_soft_shadow_decl, text)
    for pattern in (DROP_SHADOW_RE, TW_SHADOW_RE):
        text = pattern.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), text)
    return text


def deep_purples_in(text: str) -> list[tuple[int, str]]:
    """Return ``(line number, token)`` for each deep purple outside exempt contexts."""
    cleaned = strip_exempt_contexts(text)
    hits: list[tuple[int, str]] = []
    for lineno, line in enumerate(cleaned.splitlines(), start=1):
        for token, color in find_colors(line):
            if is_deep_purple(color):
                hits.append((lineno, token))
    return hits


# ---------------------------------------------------------------- decoration


LENGTH_RE = re.compile(r"^(-?\d*\.?\d+)(px|rem|em)?$")
BOX_SHADOW_VALUE_RE = re.compile(r"(?:box-shadow|boxShadow)\s*:\s*([^;{}]*)", re.IGNORECASE)
TW_BOX_SHADOW_RE = re.compile(r"\bshadow-\[([^\]]*)\]")


def _split_top_level(value: str, sep: str = ",") -> list[str]:
    parts, depth, cur = [], 0, []
    for ch in value:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == sep and depth == 0:
            parts.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    parts.append("".join(cur))
    return parts


def _to_px(token: str) -> float | None:
    match = LENGTH_RE.match(token)
    if not match:
        return None
    number = float(match.group(1))
    unit = match.group(2)
    if unit is None and number != 0:
        return None
    return number * 16.0 if unit in ("rem", "em") else number


def is_hard_offset_layer(layer: str) -> bool:
    """Non-inset layer with ≥2px offset, zero blur and opaque-ish color (官网硬投影)."""
    layer = layer.strip().strip("'\"`").replace("_", " ")
    if not layer or "inset" in layer.split():
        return False
    colors = find_colors(layer)
    alpha = colors[0][1].a if colors else 1.0
    mix = re.search(r"color-mix\(.*?(\d*\.?\d+)%\s*,\s*transparent", layer)
    if mix:
        # color-mix(..., X%, transparent) renders at X% opacity.
        alpha = min(alpha, float(mix.group(1)) / 100.0)
    color_free = layer
    for token, _ in colors:
        color_free = color_free.replace(token, " ")
    color_free = re.sub(r"var\([^()]*\)", " ", color_free)
    lengths = [px for px in (_to_px(t) for t in color_free.split()) if px is not None]
    if len(lengths) < 2:
        return False
    x, y = lengths[0], lengths[1]
    blur = lengths[2] if len(lengths) > 2 else 0.0
    return (abs(x) >= 2 or abs(y) >= 2) and blur == 0 and alpha >= 0.35


def hard_shadows_in(text: str) -> list[str]:
    values = [m.group(1) for m in BOX_SHADOW_VALUE_RE.finditer(text)]
    values += [m.group(1) for m in TW_BOX_SHADOW_RE.finditer(text)]
    hits = []
    for value in values:
        for layer in _split_top_level(value):
            if is_hard_offset_layer(layer):
                hits.append(layer.strip())
    return hits


DOT_GRID_RE = re.compile(
    r"radial-gradient\(\s*(?:circle\s*(?:at[^,]*)?,\s*)?[^,()]*(?:\([^()]*\))?[^,()]*?"
    r"\d*\.?\d+px\s*,\s*transparent[^)]*\)",
    re.IGNORECASE,
)


def dot_grids_in(text: str) -> list[str]:
    """Repeating small dots: a hard-stop radial-gradient tiled by background-size / shorthand."""
    hits = []
    for block in re.split(r"}", text):
        if not DOT_GRID_RE.search(block):
            continue
        if re.search(r"background-size\s*:", block) or re.search(r"\)\s*[^;,]*/\s*\d", block):
            hits.append(block.strip().splitlines()[0] if block.strip() else block)
    return hits


# ---------------------------------------------------------------- source scope


def _rel(path: Path) -> str:
    if path == STARTUP_PAGE:
        return "startup_page.rs"
    return path.relative_to(FRONTEND_SRC).as_posix()


@cache
def scanned_files() -> tuple[Path, ...]:
    files = [
        p
        for p in FRONTEND_SRC.rglob("*")
        if p.suffix in {".css", ".ts", ".tsx"} and p.is_file()
    ]
    return tuple(sorted(files)) + (STARTUP_PAGE,)


def _in_app(rel: str) -> bool:
    return not rel.startswith(PUBLIC_SITE_PREFIX)


def _line_exempt(rel: str, line: str) -> bool:
    for path, fragment, _reason in DEEP_PURPLE_EXEMPTIONS:
        if rel == path and (fragment is None or fragment in line):
            return True
    return False


# ---------------------------------------------------------------- rules


def test_rule1_no_legacy_accent_token_names() -> None:
    offenders = []
    for path in FRONTEND_SRC.rglob("*"):
        if not path.is_file() or path.suffix not in {".css", ".ts", ".tsx", ".html", ".md"}:
            continue
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            if "im-accent" in line:
                offenders.append(f"{_rel(path)}:{lineno}: {line.strip()[:120]}")
    assert not offenders, (
        "Legacy --im-accent / *-im-accent names must not return; pick a semantic role token.\n"
        + PRINCIPLES_HINT
        + "\n"
        + "\n".join(offenders)
    )


def test_rule2_no_deep_purple_outside_exemptions() -> None:
    offenders = []
    for path in scanned_files():
        rel = _rel(path)
        if not _in_app(rel):
            continue
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines()
        for lineno, token in deep_purples_in(text):
            if _line_exempt(rel, lines[lineno - 1]):
                continue
            offenders.append(f"{rel}:{lineno}: {token}")
        for lineno, line in enumerate(lines, start=1):
            if _line_exempt(rel, line):
                continue
            for m in TW_PURPLE_UTIL_RE.finditer(line):
                offenders.append(f"{rel}:{lineno}: tailwind utility `{m.group(0)}`")
    assert not offenders, "Deep purple literal outside the brand-mark list.\n" + PRINCIPLES_HINT + (
        "\n" + "\n".join(offenders)
    )


def test_rule3_brand_token_only_in_brand_mark_files() -> None:
    offenders = []
    for path in scanned_files():
        rel = _rel(path)
        if not _in_app(rel) or rel in BRAND_MARK_FILES:
            continue
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            if re.search(r"var\(\s*--im-brand\s*\)", line):
                offenders.append(f"{rel}:{lineno}")
    assert not offenders, "var(--im-brand) is reserved for the brand-mark list.\n" + (
        PRINCIPLES_HINT + "\n" + "\n".join(offenders)
    )


ROLE_TOKEN_RE = re.compile(r"^--im-(?:action|tint|hero|focus)[\w-]*$")
REQUIRED_ROLE_TOKENS = {
    "--im-action",
    "--im-action-hover",
    "--im-action-fg",
    "--im-hero",
    "--im-hero-hover",
    "--im-hero-fg",
    "--im-tint",
    "--im-tint-strong",
    "--im-tint-border",
    "--im-tint-fg",
    "--im-tint-surface",
    "--im-focus",
}


def _root_tokens() -> dict[str, str]:
    text = GLOBAL_CSS.read_text(encoding="utf-8")
    root = re.search(r":root\s*{([^}]*)}", text)
    assert root, "global.css must define :root tokens"
    return {m.group(1): m.group(2).strip() for m in re.finditer(r"(--[\w-]+)\s*:\s*([^;]+);", root.group(1))}


def _resolve(tokens: dict[str, str], value: str, depth: int = 0) -> str:
    match = re.fullmatch(r"var\(\s*(--[\w-]+)\s*\)", value)
    if match and depth < 8 and match.group(1) in tokens:
        return _resolve(tokens, tokens[match.group(1)], depth + 1)
    return value


def test_rule4_role_tokens_are_not_deep_purple() -> None:
    tokens = _root_tokens()
    missing = REQUIRED_ROLE_TOKENS - tokens.keys()
    assert not missing, f"global.css :root is missing role tokens: {sorted(missing)}"
    offenders = []
    for name, value in tokens.items():
        if not ROLE_TOKEN_RE.match(name):
            continue
        resolved = _resolve(tokens, value)
        colors = find_colors(resolved)
        assert colors, f"{name} must resolve to a literal color, got {value!r}"
        if any(is_deep_purple(color) for _, color in colors):
            offenders.append(f"{name}: {resolved}")
    assert not offenders, "Role tokens must not be deep purple.\n" + "\n".join(offenders)


def _decoration_exempt(rel: str, block: str) -> bool:
    return any(rel == path and fragment in block for path, fragment, _ in DECORATION_EXEMPTIONS)


def test_rule5_no_hard_offset_shadow_or_dot_grid_in_app() -> None:
    offenders = []
    for path in scanned_files():
        rel = _rel(path)
        if not _in_app(rel):
            continue
        text = path.read_text(encoding="utf-8")
        for layer in hard_shadows_in(text):
            offenders.append(f"{rel}: hard offset shadow `{layer}`")
        for block in re.split(r"}", text):
            if dot_grids_in(block + "}") and not _decoration_exempt(rel, block):
                offenders.append(f"{rel}: dot grid near `{block.strip().splitlines()[0][:80]}`")
    assert not offenders, (
        "Site-style decoration (hard offset shadow / dot grid) must stay on the public site.\n"
        + PRINCIPLES_HINT
        + "\n"
        + "\n".join(offenders)
    )


# ---------------------------------------------------------------- rule 6: reverse cases


@pytest.mark.parametrize(
    "sample",
    [
        ".btn { background: #6b43d8; }",
        "stroke: #5D448C;",
        "color: rgb(107 67 216);",
        "color: rgba(107, 67, 216, 0.9);",
        "fill: hsl(256deg 65% 55%);",
        "color: oklch(0.5 0.2 290);",
        "border-color: #6b43d8cc;",
        "border: 1.5px solid #5b4df5;",
        ".btn:active { box-shadow: 0 1px 0 #4b2a9d; }",
    ],
)
def test_rule6_deep_purple_samples_are_caught(sample: str) -> None:
    assert deep_purples_in(sample), sample


def test_rule6_tailwind_purple_utility_is_caught() -> None:
    assert TW_PURPLE_UTIL_RE.search('className="bg-purple-600 text-white"')
    assert TW_PURPLE_UTIL_RE.search('className="bg-purple-50 text-purple-700"')


@pytest.mark.parametrize(
    "sample",
    [
        "background: #6b43d81a;",
        "--im-shadow: 0 8px 24px -12px rgb(48 32 73 / 0.12);",
        "background: #f1edfb;",
        "box-shadow: 0 0 0 3px rgba(107, 67, 216, 0.4);",
        "--im-overlay: rgb(36 28 60 / 0.6);",
    ],
)
def test_rule6_light_or_shadow_samples_pass(sample: str) -> None:
    assert not deep_purples_in(sample), sample


@pytest.mark.parametrize(
    "sample",
    [
        ".card { box-shadow: 4px 4px 0 #18171c; }",
        ".card { box-shadow: 0 3px 0 var(--im-text); }",
        ".card { box-shadow: 0 1px 2px rgba(0,0,0,.1), 6px 6px 0 #000; }",
        ".card { box-shadow: 4px 4px 0 #000; }",
    ],
)
def test_rule6_hard_shadow_samples_are_caught(sample: str) -> None:
    assert hard_shadows_in(sample), sample


@pytest.mark.parametrize(
    "sample",
    [
        ".nav { box-shadow: inset 3px 0 0 var(--im-action); }",
        ".hl { box-shadow: inset 0 1px 0 rgba(255,255,255,.6); }",
        ".sep { box-shadow: 0 2px 0 rgba(0,0,0,.08); }",
        ".soft { box-shadow: 0 8px 24px -12px rgb(48 32 73 / 0.12); }",
        ".ring { box-shadow: 0 0 0 3px rgb(185 169 238 / 0.25); }",
        ".mark { box-shadow: 0.22em 0 0 color-mix(in srgb, #3355aa 10%, transparent); }",
    ],
)
def test_rule6_soft_shadow_samples_pass(sample: str) -> None:
    assert not hard_shadows_in(sample), sample


def test_rule6_dot_grid_sample_is_caught() -> None:
    caught = ".bg { background-image: radial-gradient(#e4e2da 1px, transparent 1px); background-size: 16px 16px; }"
    shorthand = ".bg { background: radial-gradient(rgba(91, 77, 245, 0.08) 1px, transparent 1px) 0 0 / 16px 16px; }"
    glow = ".bg { background: radial-gradient(ellipse 48% 36% at 20% 0%, #fff, transparent 70%); }"
    assert dot_grids_in(caught)
    assert dot_grids_in(shorthand)
    assert not dot_grids_in(glow)
