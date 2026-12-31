# ASCII Video

A single-page web app that turns any video file into live, frame-by-frame ASCII art right in your browser. No server, no install, no upload.

Try it here today: https://djleamen.github.io/ascii-video/

![A colour video of a Mandelbrot zoom rendered as ASCII, 120 characters wide](docs/screenshot.jpg)

## Run it

Just open `index.html` in a modern browser (Chrome, Edge, Firefox, Safari).

If your browser blocks local file access via `file://`, serve the folder:

```sh
# from the project root
python3 -m http.server 8000
# then visit http://localhost:8000
```

## Use it

1. Click **Choose video…** and pick any video file (mp4/H.264 is safest across browsers).
2. Hit **Play**. Frames are rendered as ASCII in real time as the video plays.
3. Tweak the controls live:
   - **Width** — number of characters per row (higher = more detail, more CPU).
   - **Contrast / Brightness** — pixel luminance adjustments before mapping to characters.
   - **Colour** — colourize each character with its source pixel's RGB.
   - **Invert** — swap dark and light characters (useful for light-on-dark vs dark-on-light).
   - **Ramp** — pick the character set used to represent brightness.
4. **Copy frame** puts the current frame on your clipboard as plain text. **Save frame** downloads it as `frame.txt`.

## How it works

Each frame:
1. The `<video>` element is drawn into a tiny offscreen `<canvas>` sized to the ASCII grid.
2. `getImageData` reads the pixel buffer.
3. Each pixel's Rec.709 luminance is adjusted, then mapped to a character from the selected ramp.
4. The result is written into a `<pre>` (mono) or as inline `<span>`s (colour).

The render loop uses `requestVideoFrameCallback` when available (fires once per decoded frame, perfectly in sync) and falls back to `requestAnimationFrame` otherwise. Character-cell aspect ratio is compensated so the picture stays proportional.

## Files

- [index.html](index.html) — layout, controls, and the tiny bit of inline CSS needed to render the ASCII grid.
- [app.js](app.js) — video loading, frame sampling, ASCII conversion, and rendering.
