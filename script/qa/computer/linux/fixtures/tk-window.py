#!/usr/bin/env python3
"""A Tk fixture: a text entry, a button and a canvas with one red pixel. Every event it gets goes
to a log file as one JSON line, so a scenario reads what the application saw and not what the
engine says it sent. --twin adds a second window of the same process. --pause stops another
process the moment the button was pressed for the --pause-at th time."""
import argparse
import json
import os
import signal
import tkinter

MARKER = (37, 21)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--title", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--at", default="+40+40")
    parser.add_argument("--twin")
    parser.add_argument("--twin-at", default="+40+500")
    parser.add_argument("--pause", type=int)
    parser.add_argument("--pause-at", type=int, default=1)
    args = parser.parse_args()
    log = open(args.log, "a", buffering=1, encoding="utf-8")

    def write(kind, **fields):
        log.write(json.dumps({"kind": kind, **fields}) + "\n")

    pressed = 0

    def command(title):
        nonlocal pressed
        pressed += 1
        if args.pause and pressed == args.pause_at:
            os.kill(args.pause, signal.SIGSTOP)
            write("paused")
        write("command", window=title)

    def fill(window, title, at):
        window.title(title)
        window.geometry(f"300x200{at}")
        text = tkinter.StringVar(window)
        text.trace_add("write", lambda *_: write("text", window=title, value=text.get()))
        entry = tkinter.Entry(window, textvariable=text)
        entry.pack(fill="x")
        button = tkinter.Button(window, text="press", command=lambda: command(title))
        button.pack(fill="x")
        canvas = tkinter.Canvas(window, background="white", highlightthickness=0, borderwidth=0)
        canvas.pack(fill="both", expand=True)
        canvas.create_rectangle(MARKER[0], MARKER[1], MARKER[0], MARKER[1], outline="#ff0000", fill="#ff0000")
        canvas.create_line(MARKER[0], MARKER[1], MARKER[0] + 1, MARKER[1], fill="#ff0000")
        for widget, name in ((button, "button"), (canvas, "canvas")):
            for sequence, kind in (("<ButtonPress>", "down"), ("<ButtonRelease>", "up")):
                widget.bind(
                    sequence,
                    lambda event, kind=kind, name=name: write(
                        kind, window=title, widget=name, x=event.x, y=event.y, button=event.num
                    ),
                    add="+",
                )
        window.bind("<KeyPress>", lambda event: write("key", window=title, key=event.keysym), add="+")
        window.bind("<FocusIn>", lambda event: write("focus", window=title) if event.widget is entry else None, add="+")

        def mapped(event):
            if event.widget is not window:
                return
            window.update_idletasks()
            origin = window.winfo_rootx(), window.winfo_rooty()
            place = {
                name: [
                    widget.winfo_rootx() - origin[0] + widget.winfo_width() // 2,
                    widget.winfo_rooty() - origin[1] + widget.winfo_height() // 2,
                ]
                for widget, name in ((entry, "entry"), (button, "button"), (canvas, "canvas"))
            }
            write("mapped", window=title, centres=place)

        window.bind("<Map>", mapped, add="+")
        window.after_idle(entry.focus_set)

    root = tkinter.Tk(className="Fixture")
    fill(root, args.title, args.at)
    if args.twin:
        fill(tkinter.Toplevel(root), args.twin, args.twin_at)
    root.mainloop()


if __name__ == "__main__":
    main()
