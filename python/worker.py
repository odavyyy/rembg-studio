"""Rembg Studio worker.

Processo Python local que usa o rembg ja instalado (ambiente uv com Python 3.12).
Fala com o app Electron por JSON, uma mensagem por linha, em stdin/stdout.
Nao abre porta de rede e nao envia imagens para lugar nenhum.

Trilhos de trabalho:
  * "infer": fila sequencial para tudo que usa o modelo (remover fundo,
    teste de GPU). So um modelo carregado por vez, para poupar a VRAM.
  * "light": leitura de imagens, miniaturas e diagnostico, para a interface
    continuar respondendo enquanto uma imagem grande e processada. As
    exportacoes com acabamento tambem passam por aqui.
  * "preview": previas do acabamento, uma por vez.
"""

from __future__ import annotations

import gc
import json
import math
import os
import queue
import sys
import threading
import time
import traceback

# ---------------------------------------------------------------------------
# Protocolo: guardamos o stdout real so para mensagens JSON e mandamos qualquer
# outro print (bibliotecas, barras de progresso, logs do C++) para o stderr.
# ---------------------------------------------------------------------------
_proto = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr
_send_lock = threading.Lock()


def send(msg: dict) -> None:
    line = json.dumps(msg, ensure_ascii=False)
    with _send_lock:
        _proto.write(line + "\n")
        _proto.flush()


from PIL import Image, ImageOps, UnidentifiedImageError  # noqa: E402

# Imagens muito grandes sao aceitas, mas nao arquivos absurdos que travariam o PC.
Image.MAX_IMAGE_PIXELS = 250_000_000

BROWSER_FORMATS = {"PNG", "JPEG", "WEBP", "BMP", "GIF"}
ACCEPTED_FORMATS = {"PNG", "JPEG", "WEBP", "BMP", "TIFF", "MPO"}

# Modelos que dependem de arquivo proprio, de pontos marcados ou de nuvem.
EXCLUDED_MODELS = {"u2net_custom", "dis_custom", "ben_custom", "sam"}


# ---------------------------------------------------------------------------
# Utilidades de imagem
# ---------------------------------------------------------------------------
def to_8bit(img: Image.Image) -> Image.Image:
    """Converte modos exoticos (16 bits, float, paleta, CMYK) para RGB/RGBA."""
    if img.mode in ("RGB", "RGBA"):
        return img
    if img.mode in ("I;16", "I;16B", "I;16L", "I", "F"):
        import numpy as np

        arr = np.asarray(img, dtype="float64")
        hi = float(arr.max()) or 1.0
        # 16 bits: escala fixa, para uma foto escura continuar escura. So os
        # formatos sem faixa definida (32 bits, float) sao esticados pelo maximo.
        if img.mode != "F" and hi <= 65535:
            hi = 65535.0 if img.mode != "I" or hi > 255 else 255.0
        arr = (arr / hi * 255.0).clip(0, 255).astype("uint8")
        return Image.fromarray(arr).convert("RGB")
    has_alpha = img.mode in ("LA", "PA", "RGBa", "La") or (
        img.mode == "P" and "transparency" in img.info
    )
    return img.convert("RGBA" if has_alpha else "RGB")


def open_image(path: str) -> Image.Image:
    if not os.path.isfile(path):
        raise FileNotFoundError("Arquivo não encontrado.")
    try:
        with Image.open(path) as probe:
            # o Pillow apenas avisa entre 1x e 2x do limite; recusamos antes de decodificar
            too_big = probe.width * probe.height > Image.MAX_IMAGE_PIXELS
            if not too_big:
                probe.verify()
        if too_big:
            raise ValueError("Imagem grande demais (mais de 250 megapixels).")
        img = Image.open(path)
        fmt = img.format
        if fmt not in ACCEPTED_FORMATS:
            raise ValueError(f"Formato não suportado ({fmt}).")
        img.seek(0)
        img.load()
    except Image.DecompressionBombError:
        raise ValueError("Imagem grande demais (mais de 250 megapixels).")
    except (UnidentifiedImageError, OSError, SyntaxError) as e:
        raise ValueError("Arquivo corrompido ou não é uma imagem válida.") from e
    img = ImageOps.exif_transpose(img)
    img.info["_format"] = fmt
    return img


def atomic_save_png(img: Image.Image, path: str, icc_profile: bytes | None = None) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    extra = {"icc_profile": icc_profile} if icc_profile else {}
    # nivel 3: metade do tempo do 6 com quase o mesmo tamanho
    img.save(tmp, "PNG", compress_level=3, **extra)
    os.replace(tmp, path)


def make_thumb(img: Image.Image, path: str, size: int = 256) -> None:
    t = img.copy()
    t.thumbnail((size, size), Image.Resampling.LANCZOS)
    atomic_save_png(t, path)


# ---------------------------------------------------------------------------
# Ambiente / modelos
# ---------------------------------------------------------------------------
_rembg_mod = None
_cuda_dll_dirs: list | None = None


def add_cuda_dll_dirs() -> list:
    """No Windows, os pacotes `nvidia-*` do pip guardam as DLLs do CUDA em
    site-packages\\nvidia\\**\\bin, que o onnxruntime nao procura sozinho.
    Acrescentamos essas pastas ao PATH somente deste processo; nada no ambiente
    Python e alterado."""
    global _cuda_dll_dirs
    if _cuda_dll_dirs is None:
        root = os.path.join(sys.prefix, "Lib", "site-packages", "nvidia")
        found = []
        if os.name == "nt" and os.path.isdir(root):
            for folder, _, files in os.walk(root):
                parts = os.path.relpath(folder, root).lower().split(os.sep)
                if "bin" in parts and any(f.lower().endswith(".dll") for f in files):
                    found.append(folder)
        if found:
            os.environ["PATH"] = os.pathsep.join(found + [os.environ.get("PATH", "")])
        _cuda_dll_dirs = found
    return _cuda_dll_dirs


def rembg_modules():
    global _rembg_mod
    if _rembg_mod is None:
        add_cuda_dll_dirs()
        # telemetria do ONNX Runtime desligada somente neste processo
        os.environ["ORT_DISABLE_TELEMETRY"] = "1"
        import onnxruntime as ort

        try:
            ort.disable_telemetry_events()
        except Exception:  # noqa: BLE001
            pass
        import rembg
        from rembg import bg, matting
        from rembg.sessions import sessions

        _rembg_mod = (ort, rembg, bg, matting, sessions)
    return _rembg_mod


def fp16_supported() -> bool:
    try:
        import onnx  # noqa: F401
        import onnxconverter_common  # noqa: F401

        return True
    except Exception:
        return False


def list_models() -> list:
    _, _, _, _, sessions = rembg_modules()
    out = []
    fp16 = fp16_supported()
    for name, cls in sessions.items():
        if name in EXCLUDED_MODELS:
            continue
        if not cls.is_local() or cls.requires_credentials():
            continue
        if name.endswith("-fp16") and not fp16:
            continue
        path = cls.resolve_existing(f"{name}.onnx")
        out.append(
            {
                "name": name,
                "downloaded": path is not None,
                "path": path,
                "sizeBytes": os.path.getsize(path) if path else None,
            }
        )
    return out


def env_info() -> dict:
    from importlib import metadata

    ort, rembg, _, matting, sessions = rembg_modules()
    any_cls = next(iter(sessions.values()))
    vit = []
    for variant, spec in matting.VARIANTS.items():
        p = matting._ViTMatteFiles.resolve_existing(spec["fname"])
        vit.append({"variant": variant, "downloaded": p is not None})

    def ver(pkg):
        try:
            return metadata.version(pkg)
        except Exception:
            return None

    return {
        "python": sys.version.split()[0],
        "pythonExecutable": sys.executable,
        "prefix": sys.prefix,
        "rembgVersion": ver("rembg"),
        "onnxruntimeVersion": ort.__version__,
        "onnxruntimeGpu": ver("onnxruntime-gpu") is not None,
        "availableProviders": ort.get_available_providers(),
        "ortDevice": ort.get_device(),
        "cudaDllDirs": len(add_cuda_dll_dirs()),
        "modelsDir": os.path.join(any_cls.rembg_home(), "models"),
        "models": list_models(),
        "vitmatte": vit,
    }


# ---------------------------------------------------------------------------
# Sessoes (um modelo carregado por vez)
# ---------------------------------------------------------------------------
class SessionCache:
    def __init__(self) -> None:
        self.key = None
        self.session = None
        self.providers: list = []

    def unload(self) -> None:
        self.session = None
        self.key = None
        self.providers = []
        try:
            _, _, _, matting, _ = rembg_modules()
            matting._sessions.clear()
        except Exception:
            pass
        gc.collect()

    def get(self, model: str, device: str, job_id=None):
        key = (model, device)
        if self.key == key and self.session is not None:
            return self.session, False
        ort, _, _, _, sessions = rembg_modules()
        if model not in sessions or model in EXCLUDED_MODELS:
            raise ValueError(f"Modelo desconhecido: {model}")
        self.unload()
        cls = sessions[model]
        if cls.resolve_existing(f"{model}.onnx") is None:
            send({"type": "progress", "jobId": job_id, "stage": "downloading", "model": model})
        else:
            send({"type": "progress", "jobId": job_id, "stage": "loading", "model": model})

        if device == "cpu" or "CUDAExecutionProvider" not in ort.get_available_providers():
            providers = ["CPUExecutionProvider"]
        else:
            # kSameAsRequested + HEURISTIC: evita que a arena da GPU cresca alem
            # do necessario; com a VRAM disputada isso deixou os modelos grandes
            # varias vezes mais rapidos nos testes desta maquina.
            providers = [
                (
                    "CUDAExecutionProvider",
                    {
                        "arena_extend_strategy": "kSameAsRequested",
                        "cudnn_conv_algo_search": "HEURISTIC",
                    },
                ),
                "CPUExecutionProvider",
            ]
        sess_opts = ort.SessionOptions()
        sess_opts.log_severity_level = 3
        self.session = cls(model, sess_opts, providers=providers)
        self.key = key
        self.providers = self.session.inner_session.get_providers()
        return self.session, True


SESSIONS = SessionCache()


def device_label(providers: list) -> str:
    if any(p.startswith("CUDA") or p.startswith("Tensorrt") for p in providers):
        return "gpu"
    return "cpu"


def build_remove_kwargs(opts: dict) -> dict:
    def clamp_int(v, lo, hi, default):
        try:
            return max(lo, min(hi, int(v)))
        except Exception:
            return default

    kw = {
        "alpha_matting": bool(opts.get("alphaMatting", False)),
        "alpha_matting_foreground_threshold": clamp_int(opts.get("fgThreshold"), 0, 255, 240),
        "alpha_matting_background_threshold": clamp_int(opts.get("bgThreshold"), 0, 255, 10),
        "alpha_matting_erode_size": clamp_int(opts.get("erodeSize"), 0, 60, 10),
        "post_process_mask": bool(opts.get("postProcessMask", False)),
        "decontaminate": bool(opts.get("decontaminate", False)),
        "only_mask": bool(opts.get("onlyMask", False)),
        "vitmatte": bool(opts.get("vitmatte", False)),
    }
    variant = opts.get("vitmatteModel")
    if kw["vitmatte"]:
        _, _, _, matting, _ = rembg_modules()
        kw["vitmatte_model"] = variant if variant in matting.VARIANTS else None
    return kw


# Medido nesta maquina: o alpha matting (pymatting, na CPU e em resolucao cheia)
# usou cerca de 0,35 GB de memoria por megapixel (4,2 GB a mais em 12 MP).
MATTING_MAX_MP = 25.0
MATTING_GB_PER_MP = 0.4


def available_ram_gb():
    try:
        import ctypes

        class MemoryStatus(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
                (n, ctypes.c_ulonglong)
                for n in ("total", "avail", "totalPage", "availPage", "totalVirt", "availVirt", "ext")
            ]

        m = MemoryStatus()
        m.length = ctypes.sizeof(m)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)):
            return None
        return m.avail / 2**30
    except Exception:  # noqa: BLE001
        return None


def check_matting_size(width: int, height: int) -> None:
    mp = width * height / 1e6
    limit = MATTING_MAX_MP
    avail = available_ram_gb()
    if avail is not None:
        limit = min(limit, max(1.0, (avail - 2.0) / MATTING_GB_PER_MP))
    if mp > limit:
        raise ValueError(
            f"Imagem grande demais para o alpha matting ({mp:.0f} MP; limite agora: {limit:.0f} MP, "
            "conforme a memória livre). Desligue o refinamento de bordas nesta imagem ou use o ViTMatte."
        )


# ---------------------------------------------------------------------------
# Recorte: mascara do modelo -> RGBA com a cor certa nas bordas
# ---------------------------------------------------------------------------
FG_ESTIMATE_SIDE = 2048


def clean_edge_color(rgb, alpha):
    """Tira a cor do fundo antigo dos pixels semitransparentes.

    Usa o mesmo metodo do `decontaminate` do rembg, calculado em ate 2048 px e
    aplicado so na borda. Contra um gabarito sintetico o erro e igual ao do
    calculo em resolucao cheia, em cerca de um terco do tempo numa foto de 24 MP.
    """
    import numpy as np
    from pymatting.foreground.estimate_foreground_ml import estimate_foreground_ml

    edge = (alpha > 0) & (alpha < 255)
    if not edge.any():
        return rgb
    h, w = alpha.shape
    k = min(1.0, FG_ESTIMATE_SIDE / max(w, h))
    size = (max(1, round(w * k)), max(1, round(h * k)))
    img, mask = Image.fromarray(rgb), Image.fromarray(alpha)
    if k < 1:
        img, mask = img.resize(size, Image.Resampling.BOX), mask.resize(size, Image.Resampling.BOX)
    fg = estimate_foreground_ml(np.asarray(img) / 255.0, np.asarray(mask) / 255.0)
    fg = Image.fromarray((fg * 255).clip(0, 255).round().astype("uint8"))
    if k < 1:
        fg = fg.resize((w, h), Image.Resampling.BILINEAR)
    out = rgb.copy()
    out[edge] = np.asarray(fg)[edge]
    return out


def remove_background(bg, img: Image.Image, session, kwargs: dict) -> Image.Image:
    """Como `rembg.remove`, mas sem o contorno escuro do recorte padrao dele, que
    mistura a borda com preto. Tambem respeita a transparencia que a imagem ja
    tinha e nao deixa o fundo removido escondido sob os pixels transparentes."""
    import numpy as np

    if kwargs.get("only_mask"):
        return bg.remove(img, session=session, **kwargs).convert("L")

    rgb = np.asarray(img.convert("RGB"))
    refined = kwargs.get("vitmatte") or kwargs.get("alpha_matting")
    if refined:
        # o alpha matting ja devolve a cor estimada; do ViTMatte so vem o alfa
        only_alpha = {"putalpha": True} if kwargs.get("vitmatte") else {}
        out = np.array(bg.remove(img, session=session, **kwargs, **only_alpha).convert("RGBA"))
        color, alpha = out[..., :3], out[..., 3]
    else:
        mask = bg.remove(img, session=session, only_mask=True, post_process_mask=kwargs.get("post_process_mask", False))
        alpha = np.array(mask.convert("L"))
        color = None
    # alguns modelos (roupas) devolvem varios recortes empilhados
    copies = max(1, alpha.shape[0] // rgb.shape[0])
    if color is None:
        color = np.concatenate([rgb] * copies) if copies > 1 else rgb
    if img.mode == "RGBA":
        own = np.concatenate([np.asarray(img.getchannel("A"))] * copies)
        alpha = (alpha.astype("uint16") * own // 255).astype("uint8")
    if kwargs.get("vitmatte") or (kwargs.get("decontaminate") and not refined):
        h = rgb.shape[0]
        color = np.concatenate([clean_edge_color(color[i * h : (i + 1) * h], alpha[i * h : (i + 1) * h]) for i in range(copies)])
    out = np.dstack([color, alpha])
    out[alpha == 0] = 0
    return Image.fromarray(out)


# ---------------------------------------------------------------------------
# Acabamento: retoque, borda, enquadramento, contorno, sombra, fundo e formato.
# O recorte original nunca e alterado; tudo e refeito a partir dele. A previa e
# o arquivo final usam esta mesma funcao, so em escalas diferentes.
# ---------------------------------------------------------------------------
MAX_OUTPUT_PIXELS = 250_000_000
RATIOS = {"1:1": 1.0, "4:5": 4 / 5, "3:4": 3 / 4, "2:3": 2 / 3, "9:16": 9 / 16, "5:4": 5 / 4, "4:3": 4 / 3, "3:2": 3 / 2, "16:9": 16 / 9}
FORMATS = {"png": "PNG", "webp": "WEBP", "jpg": "JPEG"}


def num(v, lo: float, hi: float, default: float) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        return default
    return max(lo, min(hi, float(v)))


def hex_color(v, default=(255, 255, 255)) -> tuple:
    try:
        v = v.lstrip("#")
        return tuple(int(v[i : i + 2], 16) for i in (0, 2, 4)) if len(v) == 6 else default
    except Exception:  # noqa: BLE001
        return default


def stroke_coverage(points, radius: float, hardness: float, shape: tuple):
    """Cobertura (0..1) de uma pincelada: distancia ate a linha, com borda macia.
    A mesma conta existe em src/brush.ts; mude as duas juntas."""
    import numpy as np

    h, w = shape
    pts = np.asarray(points, dtype="float32").reshape(-1, 2)
    if not len(pts):
        return None
    pad = radius + 1
    x0, y0 = (int(max(0, math.floor(v - pad))) for v in pts.min(axis=0))
    x1, y1 = (int(math.ceil(v + pad)) + 1 for v in pts.max(axis=0))
    x1, y1 = min(w, x1), min(h, y1)
    if x0 >= x1 or y0 >= y1:
        return None
    cov = np.zeros((y1 - y0, x1 - x0), dtype="float32")
    soft = max(1.0, radius * (1.0 - hardness))
    segments = list(zip(pts[:-1], pts[1:])) or [(pts[0], pts[0])]
    for (ax, ay), (bx, by) in segments:
        sx0, sx1 = max(x0, int(min(ax, bx) - pad)), min(x1, int(max(ax, bx) + pad) + 2)
        sy0, sy1 = max(y0, int(min(ay, by) - pad)), min(y1, int(max(ay, by) + pad) + 2)
        if sx0 >= sx1 or sy0 >= sy1:
            continue
        # centro de cada pixel
        xs = np.arange(sx0, sx1, dtype="float32")[None, :] + 0.5 - ax
        ys = np.arange(sy0, sy1, dtype="float32")[:, None] + 0.5 - ay
        dx, dy = bx - ax, by - ay
        length = dx * dx + dy * dy
        t = np.clip((xs * dx + ys * dy) / length, 0, 1) if length > 0 else 0.0
        dist = np.hypot(xs - t * dx, ys - t * dy)
        c = np.clip((radius + 0.5 - dist) / soft, 0, 1)
        c = c * c * (3 - 2 * c)
        view = cov[sy0 - y0 : sy1 - y0, sx0 - x0 : sx1 - x0]
        np.maximum(view, c, out=view)
    return x0, y0, x1, y1, cov


def reveal(cut, orig, cover) -> None:
    """Pinta o original sobre o recorte com a cobertura dada (altera `cut`)."""
    import numpy as np

    changed = cover > 0
    src, dst = orig[changed], cut[changed].astype("float32")
    c = cover[changed].astype("float32")
    if src.shape[1] == 4:
        c = c * (src[:, 3] / 255.0)
    a = dst[:, 3] / 255.0
    out = c + a * (1 - c)
    safe = np.where(out > 0, out, 1)[:, None]
    dst[:, :3] = (src[:, :3] * c[:, None] + dst[:, :3] * (a * (1 - c))[:, None]) / safe
    dst[:, 3] = out * 255
    cut[changed] = (dst + 0.5).clip(0, 255).astype("uint8")


def apply_strokes(cut, orig, strokes, scale: float) -> None:
    for s in strokes or []:
        r = num(s.get("r"), 0.1, 1e5, 10) * scale
        hit = stroke_coverage([v * scale for v in s.get("pts") or []], r, num(s.get("hard"), 0, 1, 0.8), cut.shape[:2])
        if hit is None:
            continue
        x0, y0, x1, y1, cov = hit
        area = cut[y0:y1, x0:x1]
        if s.get("mode") == "restore":
            if orig is not None:
                reveal(area, orig[y0:y1, x0:x1], cov)
        else:
            area[..., 3] = (area[..., 3] * (1 - cov) + 0.5).astype("uint8")


def morph(alpha, amount: float):
    """Encolhe (<0) ou expande (>0) a mascara; aceita fracoes de pixel."""
    import numpy as np
    from scipy import ndimage

    fn = ndimage.maximum_filter if amount > 0 else ndimage.minimum_filter
    n, frac = divmod(abs(amount), 1)
    n = int(n)
    low = fn(alpha, size=2 * n + 1) if n else alpha
    if frac < 0.02:
        return low
    high = fn(alpha, size=2 * n + 3)
    return (low * (1 - frac) + high * frac + 0.5).astype(np.uint8)


def apply_edge(cut, orig, shift: float, feather: float) -> None:
    import numpy as np
    from PIL import ImageFilter

    if abs(shift) >= 0.02:
        old = cut[..., 3].copy()
        new = morph(old, shift)
        if shift < 0:
            cut[..., 3] = new
        elif orig is not None:
            # ao expandir, a cor que aparece vem da foto original
            gain = new.astype("float32") - old
            cover = np.where(gain > 0, gain / np.maximum(255.0 - old, 1), 0)
            reveal(cut, orig, cover.clip(0, 1))
    if feather >= 0.05:
        # suaviza so para dentro, para nao trazer o fundo de volta
        soft = Image.fromarray(morph(cut[..., 3], -feather)).filter(ImageFilter.GaussianBlur(feather / 2))
        cut[..., 3] = np.minimum(cut[..., 3], np.asarray(soft))


def subject_box(alpha):
    import numpy as np

    solid = alpha > 8
    rows, cols = np.flatnonzero(solid.any(axis=1)), np.flatnonzero(solid.any(axis=0))
    if not len(rows):
        return None
    return int(cols[0]), int(rows[0]), int(cols[-1]) + 1, int(rows[-1]) + 1


def cover_resize(img: Image.Image, w: int, h: int) -> Image.Image:
    return ImageOps.fit(img, (w, h), Image.Resampling.LANCZOS)


def blurred_background(orig, alpha, box, size, sigma: float) -> Image.Image:
    """Fundo original desfocado, sem o "fantasma" do objeto em volta dele: a area
    do objeto e preenchida com as cores vizinhas antes de desfocar."""
    import numpy as np
    from PIL import ImageFilter

    h, w = alpha.shape
    k = min(1.0, 160 / max(w, h))
    sw, sh = max(1, round(w * k)), max(1, round(h * k))
    small = np.asarray(Image.fromarray(orig[..., :3]).resize((sw, sh), Image.Resampling.BOX)).astype("float32")
    hole = np.asarray(Image.fromarray(alpha).resize((sw, sh), Image.Resampling.BOX))
    hole = morph(hole, 2) > 4
    keep = (~hole).astype("float32")
    from scipy.ndimage import gaussian_filter

    fill, known = small * keep[..., None], keep
    for s in (2, 4, 8, 16, 32, 64):
        near = gaussian_filter(keep, s)
        colors = np.dstack([gaussian_filter(small[..., i] * keep, s) for i in range(3)])
        todo = (known < 0.5) & (near > 0.02)
        fill[todo] = colors[todo] / near[todo][:, None]
        known = np.where(todo, 1, known)
    if (known < 0.5).any():
        fill[known < 0.5] = small[keep > 0].mean(axis=0) if keep.any() else 128
    filled = Image.fromarray(fill.clip(0, 255).astype("uint8")).resize((w, h), Image.Resampling.BICUBIC)
    mask = Image.fromarray((hole * 255).astype("uint8")).resize((w, h), Image.Resampling.BILINEAR)
    back = Image.composite(filled, Image.fromarray(orig[..., :3]), mask)
    x0, y0, x1, y1 = box
    crop = (max(0, x0), max(0, y0), min(w, x1), min(h, y1))
    if crop[0] < crop[2] and crop[1] < crop[3] and crop != (0, 0, w, h):
        back = back.crop(crop)
    if back.size != size:
        back = cover_resize(back, *size)
    return back.filter(ImageFilter.GaussianBlur(sigma)) if sigma > 0.1 else back


def make_background(spec: dict, size, box, orig, alpha, ref: float):
    import numpy as np

    kind = spec.get("type")
    w, h = size
    if kind == "color":
        return Image.new("RGB", size, hex_color(spec.get("color")))
    if kind == "gradient":
        a = np.array(hex_color(spec.get("color")), dtype="float32")
        b = np.array(hex_color(spec.get("color2"), (0, 0, 0)), dtype="float32")
        # 0 graus = de cima para baixo; o degrade sempre alcanca os cantos
        ang = math.radians(num(spec.get("angle"), 0, 360, 0))
        dx, dy = -math.sin(ang), math.cos(ang)
        span = abs(dx) * w + abs(dy) * h or 1
        t = ((np.arange(w, dtype="float32") + 0.5 - w / 2) * dx)[None, :] + ((np.arange(h, dtype="float32") + 0.5 - h / 2) * dy)[:, None]
        t = np.clip(t / span + 0.5, 0, 1)
        return Image.fromarray(np.dstack([(a[i] + (b[i] - a[i]) * t + 0.5).astype("uint8") for i in range(3)]))
    if kind == "image" and spec.get("image"):
        if not os.path.isfile(spec["image"]):
            raise ValueError("A imagem de fundo escolhida não está mais disponível.")
        return cover_resize(to_8bit(open_image(spec["image"])).convert("RGB"), w, h)
    if kind == "blur" and orig is not None:
        return blurred_background(orig, alpha, box, size, ref * num(spec.get("blur"), 0, 100, 30) / 1000)
    return None


def plan_canvas(finish: dict, alpha, outline: float) -> tuple:
    """Area final (x0, y0, x1, y1) nas coordenadas da imagem; pode passar dela."""
    h, w = alpha.shape
    box = subject_box(alpha)
    crop = finish.get("crop") or {}
    x0, y0, x1, y1 = 0, 0, w, h
    if crop.get("mode") == "subject" and box:
        pad = math.ceil(outline)
        x0, y0, x1, y1 = box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad
    margin = round(max(x1 - x0, y1 - y0) * num(crop.get("margin"), 0, 50, 0) / 100)
    x0, y0, x1, y1 = x0 - margin, y0 - margin, x1 + margin, y1 + margin
    ratio = RATIOS.get(crop.get("ratio"))
    if ratio:
        cw, ch = x1 - x0, y1 - y0
        nw, nh = (round(ch * ratio), ch) if cw / ch < ratio else (cw, round(cw / ratio))
        x0 -= (nw - cw) // 2
        y0 -= (nh - ch) // 2
        x1, y1 = x0 + nw, y0 + nh
    return x0, y0, x1, y1


def compose(cut, orig, finish: dict, strokes, scale: float) -> Image.Image:
    """cut: RGBA (alterado aqui); orig: RGB/RGBA do mesmo tamanho ou None."""
    import numpy as np
    from PIL import ImageFilter

    apply_strokes(cut, orig, strokes, scale)
    edge = finish.get("edge") or {}
    apply_edge(cut, orig, num(edge.get("shift"), -20, 20, 0) * scale, num(edge.get("feather"), 0, 40, 0) * scale)

    alpha = cut[..., 3]
    box = subject_box(alpha)
    # contorno e sombra acompanham o tamanho do objeto, nao o da foto
    ref = max(box[2] - box[0], box[3] - box[1]) if box else max(alpha.shape)
    outline = finish.get("outline") or {}
    width = ref * num(outline.get("width"), 0, 100, 0) / 1000
    x0, y0, x1, y1 = canvas = plan_canvas(finish, alpha, width)
    size = (x1 - x0, y1 - y0)
    if size[0] * size[1] > MAX_OUTPUT_PIXELS:
        raise ValueError("O resultado ficaria grande demais. Diminua a margem ou mude a proporção.")

    subject = Image.fromarray(cut)
    if canvas != (0, 0, subject.width, subject.height):
        subject = subject.crop(canvas)

    if width >= 0.3 and box:
        from scipy.ndimage import distance_transform_edt

        dist = distance_transform_edt(np.asarray(subject.getchannel("A")) < 128)
        ring = Image.fromarray(((width + 0.5 - dist).clip(0, 1) * 255).astype("uint8"))
        base = Image.new("RGBA", size, (*hex_color(outline.get("color")), 0))
        base.putalpha(ring)
        subject = Image.alpha_composite(base, subject)

    back = make_background(finish.get("background") or {}, size, canvas, orig, alpha, ref)
    out = back.convert("RGBA") if back else None

    shadow = finish.get("shadow") or {}
    opacity = num(shadow.get("opacity"), 0, 100, 0) / 100
    if opacity > 0:
        dx = round(ref * num(shadow.get("x"), -100, 100, 0) / 500)
        dy = round(ref * num(shadow.get("y"), -100, 100, 0) / 500)
        shape = Image.new("L", size, 0)
        shape.paste(subject.getchannel("A"), (dx, dy))
        sigma = ref * num(shadow.get("blur"), 0, 100, 0) / 1000
        if sigma > 0.1:
            shape = shape.filter(ImageFilter.GaussianBlur(sigma))
        layer = Image.new("RGBA", size, (*hex_color(shadow.get("color"), (0, 0, 0)), 0))
        layer.putalpha(shape.point(lambda v: round(v * opacity)))
        out = Image.alpha_composite(out, layer) if out else layer
    return Image.alpha_composite(out, subject) if out else subject


def to_srgb(img: Image.Image, icc: bytes) -> Image.Image:
    import io

    from PIL import ImageCms

    try:
        rgb = ImageCms.profileToProfile(img.convert("RGB"), ImageCms.ImageCmsProfile(io.BytesIO(icc)), ImageCms.createProfile("sRGB"))
    except Exception:  # noqa: BLE001 - perfil danificado: fica como esta
        return img
    if img.mode == "RGBA":
        rgb.putalpha(img.getchannel("A"))
    return rgb


def load_layers(req: dict) -> tuple:
    """Recorte, original (se tiver o mesmo tamanho), escala da previa e perfil de cor."""
    with Image.open(req["source"]) as im:
        im.load()
        icc = im.info.get("icc_profile")
        cut = im if im.mode in ("RGBA", "L") else im.convert("RGBA")
    finish = req.get("finish") or {}
    background = (finish.get("background") or {}).get("type")
    needs_orig = background == "blur" or any(s.get("mode") == "restore" for s in req.get("strokes") or [])
    needs_orig = needs_orig or num((finish.get("edge") or {}).get("shift"), -20, 20, 0) > 0
    orig = None
    if needs_orig and cut.mode == "RGBA":
        orig = to_8bit(open_image(req["input"]))
        if orig.size != cut.size:
            orig = None
    full = cut.size
    side = req.get("maxSide")
    scale = min(1.0, side / max(cut.size)) if side else 1.0
    if scale < 1:
        size = (max(1, round(cut.width * scale)), max(1, round(cut.height * scale)))
        cut = cut.resize(size, Image.Resampling.BOX if scale < 0.5 else Image.Resampling.LANCZOS)
        orig = orig.resize(size, Image.Resampling.BOX if scale < 0.5 else Image.Resampling.LANCZOS) if orig else None
    # as cores escolhidas no app sao sRGB: com fundo ou contorno, tudo vira sRGB
    colored = background not in (None, "none") or num((finish.get("outline") or {}).get("width"), 0, 100, 0) > 0
    if icc and colored and cut.mode == "RGBA":
        cut, orig, icc = to_srgb(cut, icc), to_srgb(orig, icc) if orig else None, None
    return cut, orig, scale, icc, full


def load_layers_cached(req: dict) -> tuple:
    """A previa e refeita a cada ajuste: guarda as ultimas camadas ja reduzidas."""
    finish = req.get("finish") or {}
    key = json.dumps(
        [
            req["source"], req["input"], req.get("maxSide"),
            (finish.get("background") or {}).get("type"),
            any(s.get("mode") == "restore" for s in req.get("strokes") or []),
            num((finish.get("edge") or {}).get("shift"), -20, 20, 0) > 0,
            num((finish.get("outline") or {}).get("width"), 0, 100, 0) > 0,
        ]
    )
    if req["maxSide"] > 4096:  # resolucao cheia: grande demais para ficar na memoria
        return load_layers(req)
    if key not in _layers:
        while len(_layers) >= 3:
            _layers.pop(next(iter(_layers)))
        _layers[key] = load_layers(req)
    return _layers[key]


_layers: dict = {}


def encode(img: Image.Image, path: str, fmt: str, quality: int, icc: bytes | None, fast: bool = False) -> None:
    if fmt == "jpg" and img.mode == "RGBA":
        # JPEG nao tem transparencia: o que sobrar transparente vira branco
        flat = Image.new("RGB", img.size, (255, 255, 255))
        flat.paste(img, mask=img.getchannel("A"))
        img = flat
    if fmt == "webp" and max(img.size) > 16383:
        raise ValueError("O WebP aceita no máximo 16383 pixels de lado. Use PNG ou diminua o tamanho final.")
    if fmt == "jpg" and max(img.size) > 65500:
        raise ValueError("O JPEG aceita no máximo 65500 pixels de lado. Use PNG ou diminua o tamanho final.")
    opts = {
        "png": {"compress_level": 1 if fast else 6},
        "webp": {"quality": quality, "method": 4, "lossless": quality >= 100},
        "jpg": {"quality": quality, "subsampling": 0 if quality >= 90 else 2, "optimize": True},
    }[fmt]
    if icc:
        opts["icc_profile"] = icc
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    try:
        img.save(tmp, FORMATS[fmt], **opts)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def cmd_render(req: dict) -> dict:
    import numpy as np

    preview = bool(req.get("maxSide"))
    finish = req.get("finish") or {}
    cut, orig, scale, icc, full = load_layers_cached(req) if preview else load_layers(req)
    if cut.mode == "L":  # exportacao so da mascara: nao ha objeto para compor
        out = cut
    else:
        out = compose(np.array(cut), np.asarray(orig) if orig else None, finish, req.get("strokes"), scale)
    if out.mode == "RGBA" and (finish.get("background") or {}).get("type") not in (None, "none") and out.getextrema()[3][0] == 255:
        out = out.convert("RGB")
    del cut, orig

    # tamanho do arquivo final, mesmo quando isto e so uma previa reduzida
    w, h = round(out.width / scale), round(out.height / scale)
    if scale < 1 and (finish.get("crop") or {}).get("mode") != "subject" and out.size == (round(full[0] * scale), round(full[1] * scale)):
        w, h = full
    side = num(finish.get("side"), 0, 12000, 0)
    if side:
        k = side / max(w, h)
        w, h = max(1, round(w * k)), max(1, round(h * k))
    if not preview and (w, h) != out.size:
        out = out.resize((w, h), Image.Resampling.LANCZOS)

    fmt = req.get("format") if req.get("format") in FORMATS else "png"
    encode(out, req["output"], fmt, int(num(req.get("quality"), 1, 100, 92)), icc, fast=preview)
    if req.get("thumb"):
        make_thumb(out, req["thumb"])
    return {"width": w, "height": h}


# ---------------------------------------------------------------------------
# Comandos
# ---------------------------------------------------------------------------
def cmd_process(req: dict) -> None:
    job_id = req["jobId"]
    t0 = time.perf_counter()
    try:
        img = open_image(req["input"])
        fmt = img.info.get("_format")
        # o perfil de cor so continua valido se os pixels ja eram RGB (nao CMYK/cinza)
        icc = img.info.get("icc_profile") if img.mode in ("RGB", "RGBA", "P") else None
        img = to_8bit(img)
        opts = req.get("options") or {}
        if opts.get("alphaMatting") and not opts.get("vitmatte") and not opts.get("onlyMask"):
            check_matting_size(*img.size)
        model = str(req.get("model", "isnet-general-use"))
        device = "cpu" if req.get("device") == "cpu" else "auto"
        session, loaded = SESSIONS.get(model, device, job_id)
        load_ms = int((time.perf_counter() - t0) * 1000) if loaded else 0
        _, _, bg, _, _ = rembg_modules()
        kwargs = build_remove_kwargs(req.get("options") or {})
        refine = kwargs.get("vitmatte") or kwargs.get("alpha_matting")
        send({"type": "progress", "jobId": job_id, "stage": "refining" if refine else "inferring"})
        t1 = time.perf_counter()
        out = remove_background(bg, img, session, kwargs)
        infer_ms = int((time.perf_counter() - t1) * 1000)
        send({"type": "progress", "jobId": job_id, "stage": "saving"})
        atomic_save_png(out, req["output"], icc if out.mode == "RGBA" else None)
        if req.get("thumb"):
            make_thumb(out, req["thumb"])
        send(
            {
                "type": "done",
                "jobId": job_id,
                "width": out.width,
                "height": out.height,
                "sourceFormat": fmt,
                "inferMs": infer_ms,
                "loadMs": load_ms,
                "totalMs": int((time.perf_counter() - t0) * 1000),
                "providers": SESSIONS.providers,
                "device": device_label(SESSIONS.providers),
                "hasAlpha": out.mode == "RGBA",
            }
        )
    except Exception as e:  # noqa: BLE001
        send({"type": "error", "jobId": job_id, "error": friendly_error(e), "detail": traceback.format_exc()[-2000:]})


def friendly_error(e: Exception) -> str:
    if isinstance(e, MemoryError):
        return "Faltou memória RAM para esta imagem. Feche outros programas ou reduza o tamanho final."
    msg = str(e) or e.__class__.__name__
    low = msg.lower()
    if "out of memory" in low or "failed to allocate" in low or "cudaerrormemoryallocation" in low:
        return "A memória da placa de vídeo acabou. Tente um modelo mais leve, feche programas que usam a GPU ou use a CPU."
    if "urlopen" in low or "connection" in low or "httperror" in low or "timed out" in low:
        return "Não foi possível baixar o modelo. Verifique a internet (só o arquivo do modelo é baixado, nenhuma imagem sai do PC)."
    return msg


def cmd_gpu_test(req: dict) -> None:
    rid = req["id"]
    try:
        ort, _, bg, _, sessions = rembg_modules()
        model = req.get("model") or "isnet-general-use"
        if sessions[model].resolve_existing(f"{model}.onnx") is None:
            raise ValueError(f"O modelo {model} ainda não foi baixado.")
        session, _ = SESSIONS.get(model, "auto", None)
        img = Image.new("RGB", (640, 480), (200, 80, 60))
        bg.remove(img, session=session)  # aquecimento
        t = time.perf_counter()
        bg.remove(img, session=session)
        ms = int((time.perf_counter() - t) * 1000)
        send({"type": "result", "id": rid, "ok": True, "data": {
            "model": model,
            "providers": SESSIONS.providers,
            "device": device_label(SESSIONS.providers),
            "inferMs": ms,
            "availableProviders": ort.get_available_providers(),
        }})
    except Exception as e:  # noqa: BLE001
        send({"type": "result", "id": rid, "ok": False, "error": friendly_error(e)})


def cmd_warm(req: dict) -> None:
    """Carrega o modelo antes do primeiro clique. Nunca baixa nada."""
    try:
        _, _, _, _, sessions = rembg_modules()
        model = str(req.get("model"))
        if model in EXCLUDED_MODELS or model not in sessions:
            return
        if sessions[model].resolve_existing(f"{model}.onnx") is None:
            return
        SESSIONS.get(model, "cpu" if req.get("device") == "cpu" else "auto", None)
    except Exception:  # noqa: BLE001
        # so um adiantamento: se falhar, o processamento normal mostra o erro
        traceback.print_exc()
        SESSIONS.unload()


def cmd_download(req: dict) -> None:
    rid = req["id"]
    try:
        _, _, _, _, sessions = rembg_modules()
        model = req["model"]
        if model not in sessions or model in EXCLUDED_MODELS:
            raise ValueError("Modelo desconhecido.")
        sessions[model].download_models()
        send({"type": "result", "id": rid, "ok": True, "data": {"models": list_models()}})
    except Exception as e:  # noqa: BLE001
        send({"type": "result", "id": rid, "ok": False, "error": friendly_error(e)})


def cmd_probe(req: dict) -> dict:
    path = req["path"]
    img = open_image(path)
    fmt = img.info.get("_format")
    w, h = img.size
    view = to_8bit(img)
    make_thumb(view, req["thumb"])
    preview = None
    if fmt not in BROWSER_FORMATS or img.mode not in ("RGB", "RGBA", "L", "P", "LA"):
        atomic_save_png(view, req["preview"])
        preview = req["preview"]
    return {
        "width": w,
        "height": h,
        "format": fmt,
        "mode": img.mode,
        "sizeBytes": os.path.getsize(path),
        "preview": preview,
    }


def light_dispatch(req: dict) -> None:
    rid = req.get("id")
    cmd = req.get("cmd")
    try:
        if cmd == "probe":
            data = cmd_probe(req)
        elif cmd == "env":
            data = env_info()
        elif cmd == "models":
            data = list_models()
        elif cmd == "thumb":
            make_thumb(to_8bit(open_image(req["path"])), req["thumb"])
            data = {}
        elif cmd == "render":
            data = cmd_render(req)
        else:
            raise ValueError(f"comando desconhecido: {cmd}")
        send({"type": "result", "id": rid, "ok": True, "data": data})
    except Exception as e:  # noqa: BLE001
        send({"type": "result", "id": rid, "ok": False, "error": friendly_error(e)})


def infer_dispatch(req: dict) -> None:
    cmd = req.get("cmd")
    if cmd == "process":
        cmd_process(req)
    elif cmd == "gpu_test":
        cmd_gpu_test(req)
    elif cmd == "download":
        cmd_download(req)
    elif cmd == "warm":
        cmd_warm(req)
    elif cmd == "unload":
        SESSIONS.unload()
        send({"type": "result", "id": req.get("id"), "ok": True, "data": {}})


def worker_loop(q: "queue.Queue", fn) -> None:
    while True:
        req = q.get()
        if req is None:
            return
        try:
            fn(req)
        except Exception:  # noqa: BLE001
            traceback.print_exc()


def main() -> None:
    # No Windows, importar numpy/onnxruntime numa thread enquanto a principal
    # esta bloqueada lendo o pipe do stdin trava o import. Carregamos tudo aqui,
    # antes de comecar a ler comandos.
    t = time.perf_counter()
    try:
        rembg_modules()
        import numpy  # noqa: F401
        import scipy.ndimage  # noqa: F401
        import pymatting  # noqa: F401
    except Exception as e:  # noqa: BLE001
        send({"type": "fatal", "error": f"Não foi possível carregar o rembg: {e}"})
        os._exit(2)
    import_ms = int((time.perf_counter() - t) * 1000)

    infer_q: "queue.Queue" = queue.Queue()
    light_q: "queue.Queue" = queue.Queue()
    preview_q: "queue.Queue" = queue.Queue()
    threading.Thread(target=worker_loop, args=(infer_q, infer_dispatch), daemon=True).start()
    threading.Thread(target=worker_loop, args=(preview_q, light_dispatch), daemon=True).start()
    for _ in range(2):
        threading.Thread(target=worker_loop, args=(light_q, light_dispatch), daemon=True).start()

    send({"type": "ready", "pid": os.getpid(), "python": sys.version.split()[0], "importMs": import_ms})

    for raw in sys.stdin.buffer:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        cmd = req.get("cmd")
        if cmd == "shutdown":
            break
        if cmd in ("process", "gpu_test", "download", "unload", "warm"):
            infer_q.put(req)
        elif cmd == "render" and req.get("maxSide"):
            preview_q.put(req)
        else:
            light_q.put(req)
    os._exit(0)


if __name__ == "__main__":
    main()
