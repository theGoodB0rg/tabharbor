"""The window behind the overlay tool (see overlay.js): a note on the user's screen, on top of every window.

It never takes keyboard focus and lets mouse clicks through, so the user keeps typing in the page under it.
It is left out of screen recordings and screenshots unless started with --in-recordings.
One JSON object per line arrives on stdin: {"text": "...", "geo": {...}} shows the note, {"text": ""} hides it;
"compact": true makes it a small one-line status, as wide as its text.
geo is the anchor as the page measured it; it is turned into screen pixels here, where the display scale is known.
The window closes when stdin does, so it can never outlive the daemon.
"""
import ctypes
import json
import queue
import sys
import threading
import tkinter as tk

ctypes.windll.shcore.SetProcessDpiAwareness(2)
user32 = ctypes.windll.user32
SCALE = user32.GetDpiForSystem() / 96
GWL_EXSTYLE, CLICK_THROUGH_NO_FOCUS = -20, 0x20 | 0x80 | 0x80000 | 0x08000000  # transparent, toolwindow, layered, noactivate
GAP, MARGIN = 6, 12

root = tk.Tk()
root.withdraw()
root.overrideredirect(True)
root.attributes("-topmost", True)
root.attributes("-alpha", 0.94)
root.configure(bg="#d4a72c")
label = tk.Label(root, justify="left", anchor="nw", font=("Segoe UI", 11), bg="#fff8c5", fg="#1f2328", padx=10, pady=6)
label.pack(fill="both", expand=True, padx=2, pady=2)
root.update_idletasks()
hwnd = user32.GetParent(root.winfo_id()) or root.winfo_id()
user32.SetWindowLongW(hwnd, GWL_EXSTYLE, user32.GetWindowLongW(hwnd, GWL_EXSTYLE) | CLICK_THROUGH_NO_FOCUS)
# The note is for the user's eyes only: screen recorders, screenshots and screen sharing do not get it
# (WDA_EXCLUDEFROMCAPTURE, Windows 10 2004 and later; on older Windows the call fails and the note is captured).
if "--in-recordings" not in sys.argv:
    user32.SetWindowDisplayAffinity(hwnd, 0x11)


def clamp(v, lo, hi):
    return int(max(lo, min(v, hi)))


def show(text, g, compact=False):
    dpr = g["dpr"]
    zoom = dpr / SCALE
    border = max((g["ow"] - g["iw"] * zoom) / 2, 0)           # the window's side frame, in the screen's own units
    vx, vy = (g["sx"] + border) * SCALE, (g["sy"] + g["oh"] - g["ih"] * zoom - border) * SCALE
    vw, vh = g["iw"] * dpr, g["ih"] * dpr                     # the page's viewport, in screen pixels
    anchored = g.get("left") is not None
    label.configure(font=("Segoe UI", 9 if compact else 11))
    if compact:                                               # a one-line status: as wide as its text
        label.configure(text=text, wraplength=0)
        root.update_idletasks()
        w = int(min(label.winfo_reqwidth() + 4, vw - 2 * MARGIN))
    else:
        w = clamp(g["width"] * dpr if anchored else 520 * SCALE, 320 * SCALE, min(720 * SCALE, vw - 2 * MARGIN))
        label.configure(text=text, wraplength=w - 26)
    root.update_idletasks()
    h = label.winfo_reqheight() + 4
    x = vx + g["left"] * dpr if anchored else vx + MARGIN
    y = vy + g["bottom"] * dpr + GAP if anchored else vy + vh - h - MARGIN
    root.geometry(f"{w}x{h}+{clamp(x, vx, vx + vw - w)}+{clamp(y, vy, vy + vh - h)}")
    root.deiconify()
    root.attributes("-topmost", True)


lines = queue.Queue()


def read():
    for line in sys.stdin:
        lines.put(line)
    lines.put(None)


def tick():
    try:
        while True:
            line = lines.get_nowait()
            if line is None:
                return root.destroy()
            m = json.loads(line)
            show(m["text"], m["geo"], m.get("compact", False)) if m.get("text") else root.withdraw()
    except queue.Empty:
        pass
    root.after(80, tick)


threading.Thread(target=read, daemon=True).start()
print("ready", flush=True)
tick()
root.mainloop()
