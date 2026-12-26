#!/usr/bin/env python3
"""A GTK 3 fixture on the accessibility bus: a label, a text entry and a button that rewrites the
label. It calls the C library directly, so it needs GTK 3 but no Python bindings of it. Button
presses and clicks go to a log file, one JSON line each."""
import argparse
import ctypes
import json

BUTTON_PRESS_MASK = 1 << 8


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--title", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--text", required=True)
    args = parser.parse_args()
    log = open(args.log, "a", buffering=1, encoding="utf-8")
    gtk = ctypes.CDLL("libgtk-3.so.0")
    connect = ctypes.CDLL("libgobject-2.0.so.0").g_signal_connect_data
    for make in ("gtk_window_new", "gtk_label_new", "gtk_entry_new", "gtk_button_new_with_label", "gtk_box_new"):
        getattr(gtk, make).restype = ctypes.c_void_p
    pointer = ctypes.c_void_p
    handler = ctypes.CFUNCTYPE(ctypes.c_int, pointer, pointer, pointer)
    connect.argtypes = [pointer, ctypes.c_char_p, handler, pointer, pointer, ctypes.c_int]
    connect.restype = ctypes.c_ulong
    gtk.gtk_init(None, None)

    window = pointer(gtk.gtk_window_new(0))
    gtk.gtk_window_set_title(window, args.title.encode())
    gtk.gtk_window_set_default_size(window, 260, 160)
    box = pointer(gtk.gtk_box_new(1, 0))
    label = pointer(gtk.gtk_label_new(b"untouched"))
    entry = pointer(gtk.gtk_entry_new())
    gtk.gtk_entry_set_text(entry, args.text.encode())
    button = pointer(gtk.gtk_button_new_with_label(b"Mark"))
    for widget in (label, entry, button):
        gtk.gtk_box_pack_start(box, widget, 1, 1, 0)
    gtk.gtk_container_add(window, box)

    def write(kind):
        log.write(json.dumps({"kind": kind}) + "\n")
        return 0

    def clicked(*_):
        gtk.gtk_label_set_text(label, b"marked")
        return write("clicked")

    kept = [handler(clicked), handler(lambda *_: write("down")), handler(lambda *_: write("mapped"))]
    connect(button, b"clicked", kept[0], None, None, 0)
    connect(button, b"button-press-event", kept[1], None, None, 0)
    connect(window, b"map-event", kept[2], None, None, 0)
    gtk.gtk_widget_show_all(window)
    gtk.gtk_main()


if __name__ == "__main__":
    main()
