#!/usr/bin/env python3
"""Decode the TikTok web-login QR PNG into its short login URL.

Use the venv (PEP 668 blocks pip on the system python):
  python3 -m venv ~/.venvs/qr
  ~/.venvs/qr/bin/pip install pillow zxing-cpp numpy
  ~/.venvs/qr/bin/python scripts/decode_tiktok_qr.py /path/to/qr.png
"""
import sys

import numpy as np
import zxingcpp
from PIL import Image


def main():
    if len(sys.argv) != 2:
        raise SystemExit("usage: decode_tiktok_qr.py <qr.png>")
    im = Image.open(sys.argv[1]).convert("L")
    im = im.resize((im.width * 4, im.height * 4), Image.NEAREST)
    pad = 40
    canvas = Image.new("L", (im.width + 2 * pad, im.height + 2 * pad), 255)
    canvas.paste(im, (pad, pad))
    results = zxingcpp.read_barcodes(np.asarray(canvas))
    for result in results:
        print(result.text)
    if not results:
        raise SystemExit("NO_QR")


if __name__ == "__main__":
    main()
