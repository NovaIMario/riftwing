"""Riftwing in a real browser: errors, GPU/CPU field parity, frame rate, screenshots.

    python scripts/browser_check.py [--shots] [--headed] [--size 1280x720]

Serves the repo on a local port, opens it in the installed Microsoft Edge (Playwright's
"msedge" channel, real GPU through ANGLE/D3D11), and:
  - fails on any console error or page exception,
  - compares the shader's distance field with world.sdf() at 2,000 points near the rock
    (they must agree: what you see is what you crash into),
  - flies the autopilot and reports the frame rate and the resolution the renderer settled on,
  - with --shots, saves screenshots of the title and each biome to shots/.
Local only (CI runs `node --test`); needs `pip install playwright` but no browser download.
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import socketserver
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / "shots"


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def serve() -> tuple[socketserver.TCPServer, int]:
    handler = functools.partial(Quiet, directory=str(ROOT))
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def play_test(page, problems: list[str]) -> None:
    """Drive the game with the keyboard, as a player would: menu, fly, steer, pause, crash,
    results, retry, back to the menu, today's canyon."""
    state = lambda: page.evaluate("riftwing.game.state")  # noqa: E731
    ev = page.evaluate

    def expect(want: str, what: str, timeout: float = 5.0) -> bool:
        t0 = time.time()
        while time.time() - t0 < timeout:
            if state() == want:
                return True
            time.sleep(0.05)
        problems.append(f"play test, {what}: expected {want!r}, still {state()!r}")
        return False

    def visible(sel: str) -> bool:
        return ev(f"!document.querySelector('{sel}').hidden")

    if not expect("title", "on load"):
        return
    page.keyboard.press("Enter")
    if not expect("play", "Enter on the title"):
        return
    if not visible("#hud"):
        problems.append("play test: the HUD is hidden during a run")
    time.sleep(0.5)
    yaw0 = ev("riftwing.game.run.f.yaw")
    page.keyboard.down("ArrowRight")
    time.sleep(0.6)
    page.keyboard.up("ArrowRight")
    turned = ev("riftwing.game.run.f.yaw") - yaw0
    if abs(turned) < 0.05:
        problems.append(f"play test: holding a steering key turned the flyer by only {turned:.3f} rad")
    voices = ev("riftwing.audio.activeVoices")
    print("play test: audio voices sounding in flight:", voices)
    if not voices:
        problems.append("play test: the audio is silent in flight")
    page.keyboard.press("Escape")
    expect("paused", "Escape in flight")
    if not visible("#pause"):
        problems.append("play test: the pause panel is hidden while paused")
    page.keyboard.press("Escape")
    expect("play", "Escape while paused")
    page.keyboard.down("ArrowLeft")  # bank into the wall
    crashed = expect("crash", "holding left until the wall", timeout=30)
    page.keyboard.up("ArrowLeft")
    if not crashed:
        return
    time.sleep(1.6)
    if not visible("#crash"):
        problems.append("play test: no results panel after a crash")
    print("play test: crashed at", ev("({z: Math.round(riftwing.game.run.f.z), score: document.getElementById('rScore').textContent})"))
    page.keyboard.press("r")
    expect("play", "R on the results")
    if ev("riftwing.game.run.f.z") > 60:
        problems.append("play test: retry didn't restart the canyon")
    page.keyboard.press("Escape")
    expect("paused", "Escape after retry")
    page.click("#quit")
    expect("title", "Menu from the pause panel")
    page.keyboard.press("d")
    expect("play", "D on the title")
    if ev("riftwing.game.mode") != "daily":
        problems.append("play test: D didn't start today's canyon")
    print("play test: done")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", action="store_true")
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--size", default="1280x720")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--quality", default="")
    args = ap.parse_args()
    w, h = (int(v) for v in args.size.split("x"))
    httpd, port = serve()
    problems: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            channel="msedge",
            headless=not args.headed,
            args=["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-gpu"],
        )
        page = browser.new_page(viewport={"width": w, "height": h})
        page.on("console", lambda m: problems.append(f"console {m.type}: {m.text}") if m.type in ("error", "warning") else None)
        page.on("pageerror", lambda e: problems.append(f"page error: {e}"))
        url = f"http://127.0.0.1:{port}/index.html?debug"
        page.goto(url)
        page.wait_for_function("window.riftwing && window.riftwing.ready", timeout=60000)
        if args.quality:
            page.evaluate(f"riftwing.renderer.setQuality('{args.quality}')")
        gpu = page.evaluate(
            """() => { const gl = riftwing.renderer.gl; const e = gl.getExtension('WEBGL_debug_renderer_info');
                     return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); }"""
        )
        print(f"GPU: {gpu}")
        time.sleep(3)
        if args.shots:
            SHOTS.mkdir(exist_ok=True)
            page.screenshot(path=str(SHOTS / "title.png"))

        # fly: the autopilot takes the controls of a real run
        page.evaluate(f"riftwing.seed({args.seed}); riftwing.autopilot(true)")
        time.sleep(4)
        parity = page.evaluate("riftwing.parity(2000)")
        print("parity:", json.dumps(parity))
        if parity["max"] > 0.05:
            problems.append(f"near the rock the GPU and CPU fields disagree by up to {parity['max']:.3f} m")
        if parity["over"] > 0:
            problems.append(f"away from the rock the GPU field overestimates by {parity['over']:.3f} m (rays could skip rock)")

        stats = page.evaluate(
            """() => new Promise(res => { const t0 = performance.now(); let n = 0;
                 const tick = () => { n++; if (performance.now() - t0 < 4000) requestAnimationFrame(tick);
                   else res({ fps: n / ((performance.now() - t0) / 1000), quality: riftwing.renderer.quality,
                              size: riftwing.renderer.size, scale: riftwing.renderer.scale,
                              z: riftwing.game.run.f.z, crashed: riftwing.game.run.crashed }); };
                 requestAnimationFrame(tick); })"""
        )
        print("frame rate:", json.dumps(stats))

        if args.shots:
            for i, z in enumerate([400, 1900, 3400, 4900, 6400]):
                page.evaluate(f"riftwing.seed({args.seed}); riftwing.autopilot(true); riftwing.warp({z})")
                time.sleep(3.5)
                page.screenshot(path=str(SHOTS / f"biome{i}.png"))

        page.goto(url)
        page.wait_for_function("window.riftwing && window.riftwing.ready", timeout=60000)
        play_test(page, problems)

        if args.shots:
            phone = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                        is_mobile=True, has_touch=True).new_page()
            phone.on("pageerror", lambda e: problems.append(f"phone page error: {e}"))
            phone.goto(url)
            phone.wait_for_function("window.riftwing && window.riftwing.ready", timeout=60000)
            time.sleep(2.5)
            phone.screenshot(path=str(SHOTS / "phone_title.png"))
            phone.tap("#play")
            time.sleep(3)
            phone.screenshot(path=str(SHOTS / "phone_play.png"))
        browser.close()
    httpd.shutdown()
    for p in problems:
        print("PROBLEM:", p)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
