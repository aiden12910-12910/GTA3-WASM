# GTA3-WASM

GTA3-WASM is an experimental WebAssembly port of the open-source re3 game engine. It runs Grand Theft Auto III in a modern browser using WebGL2, without a native game installation or browser plugin.

## Game data

This repository does **not** include, download, or distribute GTA III game assets. You must provide your own legally obtained copy of the game. The browser runtime reads the files you select locally; it does not upload them to this website.

Only use files you have permission to use.

## Features

- Browser-based WebAssembly runtime with WebGL2 rendering.
- Local game-folder selection and virtual filesystem mounting.
- Browser-side save persistence and runtime diagnostics.
- Adjustable graphics quality, render scale, frame limit, and model-memory budget.
- A compact Cheats pop-up with supported non-combat actions: restore health, restore armour, clear wanted level, and add in-game money.
- Original in-game keyboard cheat entry remains handled by the engine's keyboard input path.

The cheat pop-up only exposes the supported actions listed above. One-shot actions do not have a Deactivate control. The project is experimental, and features may vary by build.

## Getting started

1. Open the web application in a supported browser (Chrome or Edge recommended).
2. Choose the complete folder from your own GTA III installation.
3. Wait for validation to finish, then select **Start Engine**.
4. Use the in-game menus and controls. Click the game view to enable mouse control.
5. Open **Cheats** in the top bar to use the browser cheat panel.

## Building

See [manual.md](manual.md) for prerequisites, Emscripten setup, build commands, asset packaging, and local development instructions.

The WebAssembly build is generated from the engine source in `src/` and copied into `web/build/`.

## Repository layout

- `src/`, `vendor/`, `cmake/` — engine and build dependencies.
- `web/` — browser frontend, launcher, input, save, and runtime code.
- `docs/` — project documentation and browser-port engineering notes.
- `project-proposal/`, `project-report-prototype-stage/`, `project-report-final/` — course reports.
- `journals/` — project journals.

## Credits

This project builds on the [re3](https://github.com/GTAmodding/re3) reverse-engineering project. Credit for the engine belongs to its contributors. This repository focuses on the WebAssembly/browser port and its supporting runtime.

## License and game assets

Review the upstream re3 licensing information and the rights applicable to your own game copy. This repository does not grant permission to redistribute proprietary game data.
