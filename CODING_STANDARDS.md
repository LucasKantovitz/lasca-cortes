# Coding standards

Read by the review (Standards axis). Rules the pre-commit hook already enforces are not repeated here.

## Product

- All user-facing text is Brazilian Portuguese: labels, toasts, errors shown to the user, the `.txt` post files. An error from FFmpeg, yt-dlp or the SDK reaches the user translated, with the original text only as detail ("ver detalhes").
- Video and audio never leave the machine. Anything sent to the AI is text, and only when a key is saved. A new network call outside `src/ai.js` (Anthropic) and `src/downloader.js` (yt-dlp) is a violation.
- Secrets (`apiKey*`) never cross IPC: `main.js` handlers and `preload.js` return only whether a key exists.

## Code

- A new remembered setting is in `collectPrefs` and `applyPrefs` (`renderer/app.js`) and covered by `scripts/settings-check.js`.
- A new clip field that must be recalculated on reopen is in `UNSAVED` (`renderer/project.js`); any other field is saved with the project as is.
- Anthropic API errors are classified by the SDK's typed error classes, never by message text.
- Files the app reads tolerate a UTF-8 BOM and missing or corrupt content.
- Math shared by the preview and the export (crop paths, captions, word timing, hooks) lives once in `renderer/shared.js` (`LascaShared`) and is called by both.
- Colours in the UI come from the palette tokens at the top of `renderer/styles.css`; canvases read them with `token()`.
- The page loads nothing from the internet (fonts are embedded in `renderer/fonts/`).

## Checks

- A new UI flow is a `scripts/*-check.js` module listed in `FLOWS` (`scripts/check-app.js`), with connections only through `scripts/lib/devtools.js`.
- A flow that can run on a synthetic video (`scripts/lib/fixtures.js`, `needs: []`) uses one, so it runs on a PC without the user's test videos.
- A synthetic transcript with word timing (`speech`) that stands for ordinary talk comes from `speech()` (`scripts/lib/speech.js`), so its sentences end in a pause as real ones do. Only a test about odd timing (glued sentences, no pause, overlaps) builds its cues by hand, and says why.
- The ticket's `## Comments` says what was built, how it was verified and what is still unverified.
