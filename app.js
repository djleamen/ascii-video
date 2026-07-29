/**
 * ASCII Video — renders a chosen video file as live ASCII art frames.
 *
 * Pipeline (per frame):
 *   1. Draw <video> into a tiny offscreen <canvas> sized to the ASCII grid.
 *   2. Read the pixel buffer with getImageData.
 *   3. For each pixel: luminance -> character from a ramp (dark..light).
 *   4. Optionally colourize each char with its source pixel's RGB.
 *   5. Write the result into a <pre> using textContent (mono) or innerHTML (colour).
 */

(() => {
    "use strict";

    const RAMPS = {
        /** Standard Paul Bourke 70-char ramp, dark -> light. */
        dense:    " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
        /** Classic 10-step ramp. */
        standard: " .:-=+*#%@",
        /** Unicode block shading — chunky but very "video-like". */
        blocks:   " \u2591\u2592\u2593\u2588",
        /** Very sparse; good at tiny widths. */
        minimal:  " .:oO@",
    };

    /**
     * Character cell aspect ratio (width / height) for our monospace font at
     * the CSS size we're using. Terminal chars are roughly twice as tall as
     * wide, so we shrink the ASCII grid's row count to keep the picture in
     * proportion. Tweak if you change font-size / line-height in CSS.
     */
    const CHAR_ASPECT = 0.5;

    /** DOM handles. */
    const $ = (id) => document.getElementById(id);
    const fileInput   = $("file");
    const playPause   = $("playPause");
    const widthInput  = $("width");
    const widthOut    = $("widthOut");
    const contrastIn  = $("contrast");
    const contrastOut = $("contrastOut");
    const brightIn    = $("brightness");
    const brightOut   = $("brightnessOut");
    const colourChk   = $("colour");
    const invertChk   = $("invert");
    const rampSel     = $("ramp");
    const copyBtn     = $("copyBtn");
    const saveBtn     = $("saveBtn");
    const asciiEl     = $("ascii");
    const statusEl    = $("status");
    const fpsEl       = $("fps");
    const video       = $("video");
    const canvas      = $("canvas");
    const ctx         = canvas.getContext("2d", { willReadFrequently: true });

    /** Runtime state. */
    let currentObjectURL = null;
    /** Render loop active flag. */
    let running = false;
    /** requestVideoFrameCallback availability flag. */
    let usingRVFC = false;
    let rvfcHandle = 0;
    let rafHandle = 0;
    let lastFrameTs = 0;
    let framesInWindow = 0;
    let fpsWindowStart = 0;
    /** Plain-text copy of the last frame; used for copy/save. */
    let lastPlainText = "";

    /** ---- UI wiring ---------------------------------------------------- */

    const syncOutputs = () => {
        widthOut.value    = widthInput.value;
        contrastOut.value = Number(contrastIn.value).toFixed(2);
        brightOut.value   = Number(brightIn.value).toFixed(2);
    };
    ["input", "change"].forEach((ev) => {
        widthInput.addEventListener(ev, syncOutputs);
        contrastIn.addEventListener(ev, syncOutputs);
        brightIn.addEventListener(ev, syncOutputs);
    });
    syncOutputs();

    fileInput.addEventListener("change", () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        loadVideoFile(file);
    });

    playPause.addEventListener("click", () => {
        if (!video.src) return;
        if (video.paused) {
            video.play().catch((err) => setStatus("Play failed: " + err.message));
        } else {
            video.pause();
        }
    });

    video.addEventListener("play",  () => {
        playPause.textContent = "Pause";
        startLoop();
    });
    video.addEventListener("pause", () => {
        playPause.textContent = "Play";
        stopLoop();
        /** Still render one frame so the paused image reflects current settings. */
        renderOneFrame();
    });
    video.addEventListener("ended", () => {
        playPause.textContent = "Play";
        stopLoop();
        setStatus("Ended.");
    });
    video.addEventListener("seeked", () => {
        if (video.paused) renderOneFrame();
    });

    /** Re-render immediately when settings change while paused. */
    [widthInput, contrastIn, brightIn, colourChk, invertChk, rampSel].forEach((el) => {
        el.addEventListener("input", () => {
            if (video.readyState >= 2 && video.paused) renderOneFrame();
        });
        el.addEventListener("change", () => {
            if (video.readyState >= 2 && video.paused) renderOneFrame();
        });
    });

    copyBtn.addEventListener("click", async () => {
        if (!lastPlainText) return;
        try {
            await navigator.clipboard.writeText(lastPlainText);
            setStatus("Frame copied to clipboard.");
        } catch (err) {
            setStatus("Copy failed: " + err.message);
        }
    });

    saveBtn.addEventListener("click", () => {
        if (!lastPlainText) return;
        const blob = new Blob([lastPlainText], { type: "text/plain" });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement("a");
        a.href     = url;
        a.download = "frame.txt";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    /** ---- Video loading ------------------------------------------------ */

    /**
     * Loads a chosen video File as the source for the <video> element and
     * wires one-shot metadata / error listeners.
     * @param {File} file
     */
    function loadVideoFile(file) {
        stopLoop();
        if (currentObjectURL) URL.revokeObjectURL(currentObjectURL);
        currentObjectURL = URL.createObjectURL(file);
        video.src = currentObjectURL;
        video.loop = true;
        setStatus(`Loading ${file.name}\u2026`);
        video.addEventListener("loadedmetadata", onMetadata, { once: true });
        video.addEventListener("error", onVideoError, { once: true });
    }

    /**
     * Fires once the video's metadata (dimensions, duration) is known.
     * Seeks to the first frame and paints an initial preview.
     */
    function onMetadata() {
        setStatus(
            `Loaded: ${video.videoWidth}x${video.videoHeight}, ` +
            `${video.duration.toFixed(1)}s`
        );
        playPause.disabled = false;
        copyBtn.disabled = false;
        saveBtn.disabled = false;
        /** Seek to the first frame so we can render a preview while paused. */
        video.currentTime = 0;
        renderOneFrame();
    }

    /** Reports a video-load failure to the status line. */
    function onVideoError() {
        setStatus("Video failed to load. Try a different file/codec (mp4/H.264 is safest).");
        playPause.disabled = true;
    }

    /** ---- Render loop -------------------------------------------------- */

    /**
     * Starts the per-frame render loop, preferring requestVideoFrameCallback
     * (frame-accurate) with a requestAnimationFrame fallback.
     */
    function startLoop() {
        if (running) return;
        running = true;
        fpsWindowStart = performance.now();
        framesInWindow = 0;

        if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
            usingRVFC = true;
            const step = (_now, _meta) => {
                if (!running) return;
                renderOneFrame();
                rvfcHandle = video.requestVideoFrameCallback(step);
            };
            rvfcHandle = video.requestVideoFrameCallback(step);
        } else {
            usingRVFC = false;
            const step = () => {
                if (!running) return;
                renderOneFrame();
                rafHandle = requestAnimationFrame(step);
            };
            rafHandle = requestAnimationFrame(step);
        }
    }

    /** Halts the render loop and cancels any pending frame callbacks. */
    function stopLoop() {
        running = false;
        if (usingRVFC && rvfcHandle && video.cancelVideoFrameCallback) {
            video.cancelVideoFrameCallback(rvfcHandle);
        }
        if (rafHandle) cancelAnimationFrame(rafHandle);
        rvfcHandle = 0;
        rafHandle  = 0;
    }

    /** ---- Frame -> ASCII ----------------------------------------------- */

    /**
     * Samples one video frame into the offscreen canvas, converts the pixel
     * buffer to ASCII, and writes it to the <pre>. Toggles the <pre>'s
     * inline background/foreground styling based on colour mode so bright
     * characters remain legible on the default page background.
     */
    function renderOneFrame() {
        if (!video.videoWidth || !video.videoHeight) return;

        const cols = clampInt(Number(widthInput.value), 20, 400);
        /** Source aspect ratio (width / height). */
        const videoAspect = video.videoWidth / video.videoHeight;
        /** Row count chosen so that (cols * CHAR_ASPECT) / rows == videoAspect. */
        let rows = Math.max(8, Math.round((cols * CHAR_ASPECT) / videoAspect));

        if (canvas.width !== cols || canvas.height !== rows) {
            canvas.width = cols;
            canvas.height = rows;
        }

        /** Draw the video downscaled straight into our tiny sample canvas. */
        ctx.drawImage(video, 0, 0, cols, rows);

        let img;
        try {
            img = ctx.getImageData(0, 0, cols, rows);
        } catch (err) {
            /** Cross-origin taint shouldn't happen for local files, but be safe. */
            setStatus("Frame read blocked: " + err.message);
            stopLoop();
            return;
        }

        const data = img.data;
        const ramp = RAMPS[rampSel.value] || RAMPS.dense;
        const rampMax = ramp.length - 1;
        const invert = invertChk.checked;
        const useColour = colourChk.checked;
        const contrast = Number(contrastIn.value);
        const brightness = Number(brightIn.value);

        if (useColour) {
            /**
             * Bright source pixels produce near-white characters, which vanish
             * on the browser's default white page background. Flip the <pre>
             * to black+padding while colour mode is on so every character stays
             * legible, then let mono mode restore the default look.
             */
            asciiEl.style.backgroundColor = "#000";
            asciiEl.style.color = "#fff";
            asciiEl.style.padding = "4px";
            asciiEl.style.display = "inline-block";
            renderColour(data, cols, rows, ramp, rampMax, invert, contrast, brightness);
        } else {
            asciiEl.style.backgroundColor = "";
            asciiEl.style.color = "";
            asciiEl.style.padding = "";
            asciiEl.style.display = "";
            renderMono(data, cols, rows, ramp, rampMax, invert, contrast, brightness);
        }

        /** FPS meter (updates ~twice per second). */
        framesInWindow++;
        const now = performance.now();
        if (now - fpsWindowStart >= 500) {
            const fps = (framesInWindow * 1000) / (now - fpsWindowStart);
            fpsEl.textContent = `${fps.toFixed(1)} fps  \u00b7  ${cols}\u00d7${rows}`;
            framesInWindow = 0;
            fpsWindowStart = now;
        }
        lastFrameTs = now;
    }

    /**
     * Renders the pixel buffer as monochrome ASCII (one \n per row) and
     * writes it as the <pre>'s textContent.
     */
    function renderMono(data, cols, rows, ramp, rampMax, invert, contrast, brightness) {
        const rowChars = new Array(cols);
        const lines = new Array(rows);
        let p = 0;
        for (let y = 0; y < rows; y++) {
            for (let x = 0; x < cols; x++) {
                const r = data[p], g = data[p + 1], b = data[p + 2];
                p += 4;
                /** Luminance in 0..1 space. */
                let lum = luminance(r, g, b);
                lum = adjust(lum, contrast, brightness);
                if (invert) lum = 1 - lum;
                const idx = (lum * rampMax) | 0;
                rowChars[x] = ramp.charAt(idx < 0 ? 0 : idx > rampMax ? rampMax : idx);
            }
            lines[y] = rowChars.join("");
        }
        const text = lines.join("\n");
        lastPlainText = text;
        asciiEl.textContent = text;
    }

    /**
     * Renders the pixel buffer as colourized ASCII by emitting one
     * <span style="color:rgb(...)"> per character, written as a single
     * innerHTML assignment to avoid per-node DOM churn.
     */
    function renderColour(data, cols, rows, ramp, rampMax, invert, contrast, brightness) {
        const plainRows = new Array(rows);
        const htmlRows  = new Array(rows);
        const rowChars  = new Array(cols);
        const rowHtml   = new Array(cols);
        let p = 0;
        for (let y = 0; y < rows; y++) {
            for (let x = 0; x < cols; x++) {
                const r = data[p], g = data[p + 1], b = data[p + 2];
                p += 4;
                let lum = luminance(r, g, b);
                lum = adjust(lum, contrast, brightness);
                if (invert) lum = 1 - lum;
                const idx = (lum * rampMax) | 0;
                const ch = ramp.charAt(idx < 0 ? 0 : idx > rampMax ? rampMax : idx);
                rowChars[x] = ch;
                /** Escape only the characters that would confuse the HTML parser. */
                const safe = ch === "<" ? "&lt;"
                           : ch === ">" ? "&gt;"
                           : ch === "&" ? "&amp;"
                           : ch;
                rowHtml[x] = `<span style="color:rgb(${r},${g},${b})">${safe}</span>`;
            }
            plainRows[y] = rowChars.join("");
            htmlRows[y]  = rowHtml.join("");
        }
        lastPlainText = plainRows.join("\n");
        asciiEl.innerHTML = htmlRows.join("\n");
    }

    /** ---- Helpers ------------------------------------------------------ */

    /**
     * Rec.709 luma, normalized to 0..1.
     * @param {number} r 0..255 red channel
     * @param {number} g 0..255 green channel
     * @param {number} b 0..255 blue channel
     * @returns {number} luma in 0..1
     */
    function luminance(r, g, b) {
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }

    /**
     * Applies contrast around a 0.5 midpoint, then a brightness offset.
     * @param {number} v luma in 0..1
     * @param {number} contrast multiplier
     * @param {number} brightness additive offset in 0..1 space
     * @returns {number}
     */
    function adjust(v, contrast, brightness) {
        return (v - 0.5) * contrast + 0.5 + brightness;
    }

    /**
     * Truncates to int, clamped to [lo, hi].
     * @param {number} n
     * @param {number} lo
     * @param {number} hi
     * @returns {number}
     */
    function clampInt(n, lo, hi) {
        n = n | 0;
        return n < lo ? lo : n > hi ? hi : n;
    }

    /**
     * Writes a message to the status line in the UI.
     * @param {string} msg
     */
    function setStatus(msg) {
        statusEl.textContent = msg;
    }
})();
