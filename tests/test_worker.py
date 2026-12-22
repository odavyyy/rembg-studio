"""Testes do recorte e do acabamento, sem GPU e sem modelo.

    <python do rembg> -I -B tests/test_worker.py [trecho do nome | -trecho a excluir]
"""
import importlib.util
import os
import sys
import tempfile
import time

import numpy as np
from PIL import Image, ImageCms, ImageDraw, ImageFilter

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("worker", os.path.join(here, "..", "python", "worker.py"))
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)  # a partir daqui o print vai para o stderr
from rembg import bg  # noqa: E402

tmp = tempfile.mkdtemp(prefix="rembg-studio-test-")
OPTS = {"decontaminate": True}


class FakeSession:
    """Faz o papel do modelo: devolve mascaras prontas."""

    def __init__(self, *masks):
        self.masks = masks

    def predict(self, img, *a, **k):
        return list(self.masks)


def disc(size=200, r=60, blur=3):
    m = Image.new("L", (size, size))
    ImageDraw.Draw(m).ellipse((size / 2 - r, size / 2 - r, size / 2 + r, size / 2 + r), fill=255)
    return m.filter(ImageFilter.GaussianBlur(blur))


def photo(mask, fg=(200, 60, 40), back=(20, 160, 60)):
    a = np.asarray(mask)[..., None] / 255.0
    return Image.fromarray((np.array(fg) * a + np.array(back) * (1 - a) + 0.5).astype("uint8"))


def cut(img, *masks, **opts):
    return w.remove_background(bg, img, FakeSession(*masks), w.build_remove_kwargs({**OPTS, **opts}))


def render(source, inp, finish=None, strokes=None, **req):
    fmt = req.get("format", "png")
    out = os.path.join(tmp, f"out.{fmt}")
    info = w.cmd_render({"source": source, "input": inp, "finish": finish or {}, "strokes": strokes or [], "output": out, **req})
    im = Image.open(out)
    im.load()
    return im, info


def fixture(size=200, r=60, name="a", **save):
    mask = disc(size, r)
    img = photo(mask)
    src, inp = os.path.join(tmp, f"{name}-cut.png"), os.path.join(tmp, f"{name}.png")
    cut(img, mask).save(src, **save)
    img.save(inp, **save)
    return src, inp


def test_borda_sem_contorno_escuro():
    mask = disc()
    img = photo(mask)
    a = np.asarray(mask)
    edge = (a > 40) & (a < 215)

    def error(out):
        out = np.asarray(out).astype(float)
        alpha = out[..., 3:] / 255
        got = out[..., :3] * alpha + 255 * (1 - alpha)
        t = a[..., None] / 255
        return np.abs(got - (np.array((200, 60, 40)) * t + 255 * (1 - t)))[edge].mean()

    ours, theirs = error(cut(img, mask)), error(bg.naive_cutout(img, mask))
    assert ours < 6 and ours < theirs / 4, (ours, theirs)


def test_sem_estimativa_mantem_a_cor_da_foto():
    mask = disc()
    img = photo(mask)
    out = np.asarray(cut(img, mask, decontaminate=False))
    on = out[..., 3] > 0
    assert (out[..., :3][on] == np.asarray(img)[on]).all()


def test_fundo_nao_fica_escondido_no_png():
    out = np.asarray(cut(photo(disc()), disc()))
    assert (out[out[..., 3] == 0] == 0).all()


def test_transparencia_da_entrada_e_respeitada():
    mask = disc()
    img = photo(mask).convert("RGBA")
    own = np.full((200, 200), 255, "uint8")
    own[:, :100] = 0
    img.putalpha(Image.fromarray(own))
    out = np.asarray(cut(img, mask))
    assert out[:, :100, 3].max() == 0 and out[100, 130, 3] == 255


def test_mascaras_empilhadas():
    m = disc()
    out = cut(photo(m), m, Image.new("L", (200, 200)), m)
    assert out.size == (200, 600)
    a = np.asarray(out)[..., 3]
    assert a[100, 100] == 255 and a[300, 100] == 0 and a[500, 100] == 255


def edge_error(out, mask):
    a = np.asarray(mask)
    edge = (a > 40) & (a < 215)
    return np.abs(np.asarray(out)[..., :3].astype(float) - np.array((200, 60, 40)))[edge].mean()


def test_alpha_matting_que_falha_ainda_limpa_a_borda():
    mask = disc()
    original = bg.alpha_matting_cutout

    def fail(*a):
        raise ValueError("sem regiao conhecida")

    bg.alpha_matting_cutout = fail
    try:
        out = cut(photo(mask), mask, alphaMatting=True)
    finally:
        bg.alpha_matting_cutout = original
    assert edge_error(out, mask) < 12, edge_error(out, mask)


def test_vitmatte_simulado():
    mask, refined = disc(), disc(r=50)
    original = bg.vitmatte_alpha
    bg.vitmatte_alpha = lambda img, m, **k: refined
    try:
        out = cut(photo(refined), mask, vitmatte=True)
    finally:
        bg.vitmatte_alpha = original
    a = np.asarray(out)
    assert (a[..., 3] == np.asarray(refined)).all() and (a[a[..., 3] == 0] == 0).all()
    assert edge_error(out, refined) < 12, edge_error(out, refined)


def test_16_bits_nao_clareia():
    dark = Image.fromarray(np.full((8, 8), 6554, "uint16"))
    assert abs(int(np.asarray(w.to_8bit(dark))[0, 0, 0]) - 25) <= 1


def test_apagar_e_restaurar():
    src, inp = fixture()
    im, _ = render(src, inp, strokes=[{"mode": "erase", "r": 20, "hard": 1, "pts": [100, 100, 130, 100]}])
    a = np.asarray(im)
    assert a[100, 100, 3] == 0 and a[100, 145, 3] == 0 and a[60, 100, 3] == 255
    im, _ = render(src, inp, strokes=[{"mode": "restore", "r": 8, "hard": 1, "pts": [10, 10]}])
    a = np.asarray(im)
    assert tuple(a[10, 10]) == (20, 160, 60, 255) and a[10, 30, 3] == 0
    # a ordem importa: apagar depois de restaurar vence
    both = [{"mode": "restore", "r": 8, "hard": 1, "pts": [10, 10]}, {"mode": "erase", "r": 9, "hard": 1, "pts": [10, 10]}]
    assert np.asarray(render(src, inp, strokes=both)[0])[10, 10, 3] == 0


def test_borda_encolhe_expande_e_suaviza():
    src, inp = fixture()
    area = lambda **e: int((np.asarray(render(src, inp, {"edge": e})[0])[..., 3] > 127).sum())
    base = area()
    assert area(shift=-4) < base < area(shift=4)
    assert area(shift=-2) < area(shift=-1.5) < area(shift=-1)
    grown = np.asarray(render(src, inp, {"edge": {"shift": 6}})[0])
    assert grown[100, 167, 1] > 100, "a area expandida deve mostrar a foto, nao preto"
    soft = np.asarray(render(src, inp, {"edge": {"feather": 10}})[0])[..., 3]
    hard = np.asarray(render(src, inp)[0])[..., 3]
    assert (soft <= hard).all() and soft.sum() < hard.sum()


def test_recorte_margem_proporcao_e_tamanho():
    src, inp = fixture()
    im, info = render(src, inp, {"crop": {"mode": "subject", "margin": 0, "ratio": "free"}})
    assert 118 <= im.width <= 134 and im.size == (info["width"], info["height"])
    im, _ = render(src, inp, {"crop": {"mode": "subject", "margin": 10, "ratio": "16:9"}, "side": 1920})
    assert im.size == (1920, 1080), im.size
    im, _ = render(src, inp, {"crop": {"mode": "original", "margin": 0, "ratio": "1:1"}, "side": 100})
    assert im.size == (100, 100)
    # objeto continua centralizado
    x0, y0, x1, y1 = w.subject_box(np.asarray(im)[..., 3])
    assert abs((x0 + x1) - 100) <= 2 and abs((y0 + y1) - 100) <= 2


def test_objeto_vazio_nao_quebra():
    src = os.path.join(tmp, "vazio.png")
    Image.new("RGBA", (50, 40)).save(src)
    f = {"crop": {"mode": "subject", "margin": 5}, "outline": {"width": 20}, "shadow": {"opacity": 50, "blur": 10}, "background": {"type": "color", "color": "#ff0000"}}
    im, _ = render(src, src, f)
    assert im.mode == "RGB" and im.getpixel((5, 5)) == (255, 0, 0)


def test_fundos():
    src, inp = fixture()
    at = lambda im, x, y: im.convert("RGB").getpixel((x, y))
    im, _ = render(src, inp, {"background": {"type": "color", "color": "#102030"}})
    assert im.mode == "RGB" and at(im, 2, 2) == (16, 32, 48) and at(im, 100, 100)[0] > 190
    im, _ = render(src, inp, {"background": {"type": "gradient", "color": "#000000", "color2": "#ffffff", "angle": 0}})
    assert at(im, 5, 1)[0] < 5 and at(im, 5, 198)[0] > 250
    im, _ = render(src, inp, {"background": {"type": "gradient", "color": "#000000", "color2": "#ffffff", "angle": 90}})
    assert at(im, 198, 5)[0] < 5 and at(im, 1, 5)[0] > 250
    pic = os.path.join(tmp, "fundo.png")
    Image.new("RGB", (30, 90), (1, 2, 3)).save(pic)
    im, _ = render(src, inp, {"background": {"type": "image", "image": pic}})
    assert im.size == (200, 200) and at(im, 2, 2) == (1, 2, 3)
    try:
        render(src, inp, {"background": {"type": "image", "image": pic + "x"}})
        raise AssertionError("deveria avisar que a imagem sumiu")
    except ValueError:
        pass


def test_fundo_desfocado_sem_fantasma():
    src, inp = fixture()
    im, _ = render(src, inp, {"background": {"type": "blur", "blur": 60}})
    px = im.convert("RGB").getpixel((100, 33))  # logo acima do objeto vermelho
    assert abs(px[0] - 20) < 12 and abs(px[1] - 160) < 12, px


def test_sombra_e_contorno():
    src, inp = fixture()
    im, _ = render(src, inp, {"shadow": {"opacity": 50, "blur": 0, "x": 0, "y": 100, "color": "#000000"}})
    below = im.getpixel((100, 175))
    assert below[:3] == (0, 0, 0) and 120 <= below[3] <= 135, below
    im, _ = render(src, inp, {"outline": {"width": 80, "color": "#ffffff"}})
    assert min(im.getpixel((100, 33))) > 235 and im.getpixel((100, 15))[3] == 0


def test_formatos_e_perfil():
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    src, inp = fixture(name="icc", icc_profile=icc)
    for fmt, mode in (("png", "RGBA"), ("webp", "RGBA"), ("jpg", "RGB")):
        im, _ = render(src, inp, format=fmt, quality=90)
        assert im.format == w.FORMATS[fmt] and im.mode == mode and im.info.get("icc_profile") == icc, (fmt, im.mode)
    im, _ = render(src, inp, format="jpg")
    assert min(im.getpixel((3, 3))) > 250, "transparente vira branco no JPEG"
    im, _ = render(src, inp, {"background": {"type": "color", "color": "#ff0000"}})
    assert not im.info.get("icc_profile"), "fundo colorido sai em sRGB"
    big = os.path.join(tmp, "largo.png")
    Image.new("RGBA", (16400, 2)).save(big)
    try:
        render(big, big, format="webp")
        raise AssertionError("deveria recusar")
    except ValueError as e:
        assert "WebP" in str(e)


def test_so_mascara_so_muda_de_formato():
    src = os.path.join(tmp, "mascara.png")
    disc().save(src)
    im, _ = render(src, src, {"background": {"type": "color", "color": "#ff0000"}}, format="webp", quality=100)
    assert im.getpixel((2, 2))[:3] == (0, 0, 0)


def test_previa_igual_ao_final():
    src, inp = fixture(800, 240, name="grande")
    f = {
        "edge": {"shift": -3, "feather": 4}, "crop": {"mode": "subject", "margin": 12, "ratio": "4:5"},
        "outline": {"width": 25, "color": "#ffffff"}, "shadow": {"opacity": 60, "blur": 30, "y": 30},
        "background": {"type": "gradient", "color": "#3355aa", "color2": "#ffeecc", "angle": 30},
    }
    strokes = [{"mode": "erase", "r": 40, "hard": 0.5, "pts": [300, 300, 420, 380]}]
    full, a = render(src, inp, f, strokes)
    small, b = render(src, inp, f, strokes, maxSide=400)
    assert abs(a["width"] - b["width"]) <= 8 and abs(a["height"] - b["height"]) <= 8, (a, b)
    # pixel a pixel, sem o corte rente (que arredonda a posicao em cada escala)
    f["crop"] = {"mode": "original", "margin": 0, "ratio": "free"}
    full, small = render(src, inp, f, strokes)[0], render(src, inp, f, strokes, maxSide=400)[0]
    d = np.abs(np.asarray(full.resize(small.size, Image.Resampling.BOX)).astype(int) - np.asarray(small))
    assert d.mean() < 1, d.mean()


def test_lixo_nos_parametros():
    src, inp = fixture()
    f = {"edge": {"shift": "x", "feather": None}, "crop": {"margin": float("nan"), "ratio": "7:1"}, "outline": {"width": -5}, "shadow": {"opacity": True}, "background": {"type": "color", "color": "azul"}, "side": -4}
    im, _ = render(src, inp, f, [{"mode": "erase", "pts": []}, {"mode": "erase", "r": 5, "pts": [9999, 9999]}])
    assert im.size == (200, 200)


def test_tempo_em_24_mp():
    src, inp = fixture(4900, 1700, name="24mp")
    f = {"edge": {"shift": 1}, "outline": {"width": 15}, "shadow": {"opacity": 40, "blur": 20}, "background": {"type": "blur", "blur": 30}}
    for side in (2048, None):
        for again in range(2 if side else 1):
            t = time.perf_counter()
            render(src, inp, f, maxSide=side)
            print(f"      acabamento completo {'previa' if side else 'final 24 MP'}: {time.perf_counter() - t:.2f}s")


failed = 0
only = sys.argv[1] if len(sys.argv) > 1 else ""
for name, fn in list(globals().items()):
    if name.startswith("test_") and callable(fn) and ((only[1:] not in name) if only.startswith("-") else (only in name)):
        try:
            fn()
            print(f"ok     {name}")
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f"FALHOU {name}: {type(e).__name__} {e}")
print(f"\n{'tudo passou' if not failed else f'{failed} falha(s)'}")
sys.stderr.flush()
os._exit(1 if failed else 0)
