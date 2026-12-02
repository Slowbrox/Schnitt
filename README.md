# Schnitt – Video Editor

A desktop video editor built from `Video Editor – UI Design.html`. It starts with a splash screen, opens on project selection, and edits and exports real video files with a bundled ffmpeg.

## Starting the app

| Option | How |
| --- | --- |
| Install it | Run `dist\Schnitt-Setup-1.0.0.exe`. This creates Start-menu and desktop shortcuts. The installer is unsigned, so Windows SmartScreen may ask you to confirm with "Weitere Informationen → Trotzdem ausführen". |
| Run without installing | `dist\win-unpacked\Schnitt.exe` |
| Development | `npm start` builds the UI and launches Electron. `npm run dist` rebuilds the installer. |

## Where things are stored

- Projects go to `Videos\Schnitt-Projekte\<Name>\projekt.schnitt.json`. Your media files are only referenced, never copied or modified.
- Exports go to `Videos\Exporte`.
- If Windows' Controlled Folder Access ("Überwachter Ordnerzugriff") blocks Videos, both fall back to `%USERPROFILE%\Schnitt\Projekte` and `%USERPROFILE%\Schnitt\Exporte`, and the app tells you once. This PC has that protection enabled. You can change either location under *Einstellungen*, or allow `Schnitt.exe` and its `ffmpeg.exe` under Windows Security → Ransomware protection.
- App data (settings, thumbnails, waveforms, preview proxies) is stored in `%APPDATA%\Schnitt`.

## What works

- **Projects:** create (by format, template or file import), open, search, sort, rename, duplicate, trash and restore. Changes save automatically.
- **Editor:** a library with Medien, Audio, Titel and Effekte tabs, plus a live preview.
- **Inspector:**
  - Transform: position, scale, rotation, opacity, speed.
  - Framing for videos and photos:
    - Center horizontally, vertically or both.
    - *Einpassen* (fit the whole picture) or *Füllen* (fill the frame, edges are cut off).
    - When you drag a clip in the preview it snaps to the centre and the frame edges, with guide lines. Hold Alt to drag without snapping.
  - Crop (*Zuschneiden*):
    - Format presets: project format, 16:9, 9:16, 1:1, 4:5, 4:3.
    - Sliders for each edge.
    - An in-preview crop mode with handles. Enter finishes it.
    - These are also in the timeline clip's right-click menu.
  - Blend modes.
  - Color: LUT looks and six correction sliders.
  - Transitions and filters.
  - Audio: level, pan, fades, denoise, normalize.
  - Title text and style.
- **Sticker** (library tab *Sticker*):
  - 94 meme stickers in categories: Reaktionen, Meme, Deutsch, Gaming and Formen. They include emoji with a white die-cut border, meme text (BRUH, SHEESH, W/L, +1000 AURA …), comic bursts, speech bubbles, red circles, arrows and buttons.
  - Click to add a sticker at the playhead, or drag it into the timeline. It lands on a free track above the video and pops in.
  - The stickers are original designs drawn with Windows' own fonts. When first used, each is saved as a transparent PNG in `<Projekt>\Sticker`.
  - **Meine Sticker:** turns your own pictures (reaction photos, screenshots, cut-out PNGs) into stickers with a white border and shadow, shaped Original, Abgerundet or Kreis. You can start one in four ways:
    - the *Aus Bild* tile;
    - dropping images onto the Sticker tab;
    - right-click an image under Medien → *Als Sticker speichern …*;
    - right-click a video clip in the timeline → *Standbild als Sticker …*.
  - Your own stickers are stored in `%APPDATA%\Schnitt\Meine Sticker` and are available in every project.
- **Animation** for every picture clip (inspector, Video tab):
  - Anfang: Pop, Reinfallen, Reindrehen, plus for videos: Reinzoomen, Von links / rechts / unten.
  - Dauerhaft: Pulsieren, Wackeln, Hüpfen, Zittern, Drehen, plus for videos: Langsam rein- / rauszoomen (Ken Burns).
  - Ende: Pop, Rausfallen, plus for videos: Wegzoomen, Nach links / rechts.
  - The transition *Weißblitz* (white flash) is available at the start and end of a clip.
  - The preview and the export use the same formulas (`src/shared/anim.js`). Titles animate around their text, not around the frame centre.
- **Automatische Untertitel** (Titel tab, or right-click an audio clip or a video with sound → *Untertitel hinzufügen …*, also at the top of the inspector's Audio tab):
  - Started from a clip, only that clip's sound is recognised, and its captions are placed exactly over it on the *Untertitel* track.
  - Speech recognition with [whisper.cpp](https://github.com/ggml-org/whisper.cpp), offline on your PC. It recognises German and English, either detected automatically or chosen.
  - It listens to the chosen audio tracks of the timeline, so cuts and speed changes are already taken into account.
  - Looks: TikTok, Gelb, Box, Klassisch. Splits: Wort für Wort, Kurz, Sätze. Position and a pop animation are also set in the dialog.
  - The result is one title clip per caption on a track *Untertitel*. Click one to correct its text; *Stil auf alle übertragen* applies a changed look to all of them.
  - Silence and music are skipped (voice activity detection). Phrases Whisper is known to invent, such as „Untertitel im Auftrag des ZDF“, are filtered out.
  - The speech model is downloaded once into `%APPDATA%\Schnitt\whisper`: Schnell 57 MB, Genau 181 MB, Sehr genau 547 MB.
  - It needs the Microsoft Visual C++ Runtime, which is on most PCs. The binaries are in `vendor/whisper` (see the README there).
- **Timeline:** move, trim, split, link/unlink audio and video, snapping, add tracks, hide/lock tracks, mute/solo audio tracks, zoom, undo and redo.
- **Clip verbessern** (right-click a video in the library or timeline, or *Qualität* in the inspector):
  - Upscales to 1440p or 4K (lanczos) and sharpens before the upscale.
  - Raises the frame rate to 60 or 120 fps with motion-interpolated in-between frames. When the target is an exact multiple of the source rate, every original frame is kept untouched.
  - A look tuned for Rocket League (contrast, saturation, sharpening), and automatic smoothing of compression artefacts in heavily compressed clips (e.g. shared over Discord).
  - Interpolation runs in several parallel ffmpeg processes. By default only the part used in the timeline is rendered, plus 1 s of handle on each side.
  - The result is saved in `<Projekt>\Verbessert`, and the timeline clips switch to it. Ctrl+Z or *Original verwenden* switches back. The project can be switched to 4K · 60 fps along with it, so the export keeps the quality.
  - It runs in the background while you keep editing; the header shows the progress.
- **Marketing-Tool** (button in the editor header):
  - Scans the video offline – it also works without subtitles or telling file names:
    - **Picture:** 12 frames, classified with CLIP (transformers.js). The model (~150 MB) is downloaded once into `%APPDATA%\Schnitt\models`.
    - **Music:** tempo, beat, energy and bass give a genre tendency (Rap/Hip-Hop, Dance/EDM, Chill …) and a mood.
    - **Words:** spoken words and lyrics, read with whisper.
  - It also uses subtitles, titles, stickers, file names, length and format.
  - From that it detects topics and the audience, e.g. Rocket League → Gamer, Deutschrap → Jugendliche.
  - For TikTok, Instagram Reels and YouTube Shorts it suggests hashtags (niche and reach, selectable), the next good posting times, a checklist (format, length, subtitles, hook) and post texts to copy.
  - Posting times are general experience values for a German-speaking audience, not live platform data.
- **Export:** MP4 (H.264 or H.265), ProRes 422 HQ, or WAV, with presets, resolution, frame rate and quality settings.
- **Codecs the preview can't play** (for example ProRes or 4:2:2 footage) get a preview proxy automatically. Exports always use the original files.

The keyboard shortcuts are listed in the app under *Hilfe & Tastenkürzel*.

## Limitations

- In the preview, pan, gain above 0 dB, denoise and normalize are inaudible. They are applied in the export.
- Exports that crop to a different aspect ratio (e.g. 16:9 → 9:16) render on a larger canvas and take noticeably longer.
- *Clip verbessern* runs on the CPU. On an i7-11700F, 6 s of 720p footage takes about 1 min to reach 4K · 60 fps. Upscaling doesn't invent detail, and interpolated frames can smear during very fast motion.

## Code layout

```
src/main/       Electron main process: window, storage, media probing/proxies, ffmpeg export
src/shared/     Timeline model, color/transition math, title renderer (used by preview and export)
src/renderer/   React UI: Home, Editor (Library, Preview, Inspector, Timeline), dialogs
scripts/        build.js (esbuild bundle), make-icon.js (app icon)
```
