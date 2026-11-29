// re3 WebAssembly runtime launcher.
//
// Responsibilities (see docs/BROWSER_RUNTIME.md and docs/GAME_ASSETS.md):
//   - instantiate the Emscripten module produced by src/CMakeLists.txt (MODULARIZE=1,
//     EXPORT_NAME=createRe3Module) with our own progress/error hooks instead of the
//     default auto-running shell
//   - own the <canvas> element and its sizing (CSS size, devicePixelRatio, resize,
//     fullscreen) independently of whether the engine itself has gotten that far
//   - report a live diagnostics panel (WASM load state, WebGL support, canvas size,
//     browser feature support) regardless of whether engine init succeeds
//   - mount a game-asset root into the module's virtual filesystem (web/vfs.js) --
//     from a packaged build, a local dev server, and/or a user-picked folder -- and
//     validate it against web/asset-manifest.json before the engine ever touches it
//   - fail *visibly*: any failure at any stage (script load, module instantiation,
//     asset mounting, re3's own main()) is caught and shown in the UI, never just a
//     blank page
//
// This file never contains, downloads, or ships any GTA III asset data. It only
// moves bytes the user already has into the running module's filesystem. See
// docs/GAME_ASSETS.md for the full picture and the legal requirement behind this.
//
// re3's own main() is not called automatically -- see runEngineMain() and the
// "Start engine" button. Phase 3 is the asset-loading mechanism, not gameplay.

(() => {
	"use strict";

	const els = {
		statusDot: document.getElementById("status-dot"),
		statusText: document.getElementById("status-text"),
		loadingOverlay: document.getElementById("loading-overlay"),
		loadingStatus: document.getElementById("loading-status"),
		progressFill: document.getElementById("progress-fill"),
		errorBanner: document.getElementById("error-banner"),
		errorDetail: document.getElementById("error-detail"),
		canvas: document.getElementById("canvas"),
		viewport: document.getElementById("viewport"),
		sidepanel: document.getElementById("sidepanel"),
		diagnosticsBtn: document.getElementById("diagnostics-btn"),
		fullscreenBtn: document.getElementById("fullscreen-btn"),
		diagnosticsTable: document.getElementById("diagnostics-table"),
		logOutput: document.getElementById("log-output"),
		assetsOverlay: document.getElementById("assets-overlay"),
		assetsStatus: document.getElementById("assets-status"),
		assetsMissingList: document.getElementById("assets-missing-list"),
		pickFolderBtn: document.getElementById("pick-folder-btn"),
		devMountBtn: document.getElementById("dev-mount-btn"),
		startEngineBtn: document.getElementById("start-engine-btn"),
		folderInput: document.getElementById("folder-input"),
		inputDebugBtn: document.getElementById("input-debug-btn"),
		pointerlockHint: document.getElementById("pointerlock-hint"),
		inputSummaryTable: document.getElementById("input-summary-table"),
		inputMouseTable: document.getElementById("input-mouse-table"),
		inputKeysList: document.getElementById("input-keys-list"),
		inputGamepadInfo: document.getElementById("input-gamepad-info"),
		perfTable: document.getElementById("perf-table"),
		fpsBadge: document.getElementById("fps-badge"),
		bootProgressList: document.getElementById("boot-progress-list"),
		debugModeCheckbox: document.getElementById("debug-mode-checkbox"),
		saveTable: document.getElementById("save-table"),
		saveForceSyncBtn: document.getElementById("save-force-sync-btn"),
		saveClearBtn: document.getElementById("save-clear-btn"),
		settingsBtn: document.getElementById("settings-btn"),
		settingsPanel: document.getElementById("settings-panel"),
		settingsCloseBtn: document.getElementById("settings-close-btn"),
		graphicsQuality: document.getElementById("graphics-quality"),
		fpsLimit: document.getElementById("fps-limit"),
		renderScale: document.getElementById("render-scale"),
		memoryMode: document.getElementById("memory-mode"),
		lodDistance: document.getElementById("lod-distance"),
		lodValue: document.getElementById("lod-value"),
		motionTrails: document.getElementById("motion-trails"),
		settingsNote: document.getElementById("settings-note"),
		cheatsBtn: document.getElementById("cheats-btn"),
		cheatsPanel: document.getElementById("cheats-panel"),
		cheatsCloseBtn: document.getElementById("cheats-close-btn"),
		cheatCodeForm: document.getElementById("cheat-code-form"),
		cheatCodeInput: document.getElementById("cheat-code-input"),
		cheatCodeSubmit: document.getElementById("cheat-code-submit"),
		cheatStatus: document.getElementById("cheat-status"),
	};

	const SETTINGS_STORAGE_KEY = "re3-browser-settings-v1";
	const MEMORY_BUDGET_MB = { low: 80, balanced: 123, high: 160 };
	const QUALITY_PRESETS = {
		performance: { lod: 0.8, trails: false },
		balanced: { lod: 1.2, trails: true },
		high: { lod: 1.8, trails: true },
	};

	function loadGameSettings() {
		const defaults = {
			graphicsQuality: "balanced",
			fpsLimit: 50,
			renderScale: 1,
			memoryMode: "balanced",
			lod: 1.2,
			motionTrails: true,
		};
		try {
			const saved = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "null");
			if (!saved || typeof saved !== "object") return defaults;
			return {
				graphicsQuality: ["performance", "balanced", "high", "custom"].includes(saved.graphicsQuality)
					? saved.graphicsQuality : defaults.graphicsQuality,
				fpsLimit: [30, 40, 50].includes(Number(saved.fpsLimit)) ? Number(saved.fpsLimit) : defaults.fpsLimit,
				renderScale: [0.5, 0.75, 1].includes(Number(saved.renderScale)) ? Number(saved.renderScale) : defaults.renderScale,
				memoryMode: Object.prototype.hasOwnProperty.call(MEMORY_BUDGET_MB, saved.memoryMode)
					? saved.memoryMode : defaults.memoryMode,
				lod: Number.isFinite(Number(saved.lod)) ? Math.min(1.8, Math.max(0.8, Number(saved.lod))) : defaults.lod,
				motionTrails: typeof saved.motionTrails === "boolean" ? saved.motionTrails : defaults.motionTrails,
			};
		} catch {
			return defaults;
		}
	}

	const settings = loadGameSettings();
	let settingsApi = null;
	let engineStarted = false;
	let cheatsReady = false;
	let applyBrowserCheat = null;

	// Boot progress (Phase 9, docs/FIRST_BOOT.md): created immediately -- it
	// doesn't depend on the module having loaded, only on the DOM. renderAssetValidation()
	// below (JS-side stage 2) and main() (JS-side stage 1, then C++-side stages
	// 3-7 via pollFromEngine()) both use this shared instance.
	const bootProgress = Re3Boot.setupBootProgress(els.bootProgressList);

	// ---------------------------------------------------------------------
	// Status / log / error UI helpers
	// ---------------------------------------------------------------------

	function setStatus(state, text) {
		els.statusDot.dataset.state = state;
		els.statusText.textContent = text;
	}

	function setLoadingStatus(text) {
		els.loadingStatus.textContent = text;
	}

	function setProgress(fraction /* 0..1, or null for indeterminate */) {
		if (fraction == null) {
			els.progressFill.classList.add("indeterminate");
			els.progressFill.style.width = "";
		} else {
			els.progressFill.classList.remove("indeterminate");
			els.progressFill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
		}
	}

	function hideLoadingOverlay() {
		els.loadingOverlay.classList.add("hidden");
	}

	function showLoadingOverlay() {
		els.loadingOverlay.classList.remove("hidden");
	}

	const MAX_LOG_LINES = 500;
	let logLineCount = 0;

	function log(text, cls) {
		const line = document.createElement("div");
		line.className = "log-line" + (cls ? ` ${cls}` : "");
		line.textContent = text;
		els.logOutput.appendChild(line);
		logLineCount++;
		if (logLineCount > MAX_LOG_LINES) {
			els.logOutput.removeChild(els.logOutput.firstChild);
			logLineCount--;
		}
		els.logOutput.parentElement.scrollTop = els.logOutput.parentElement.scrollHeight;
	}

	function formatError(err) {
		if (err == null) return "(no error object)";
		if (err instanceof Error) return err.stack || `${err.name}: ${err.message}`;
		if (typeof err === "object") {
			try { return JSON.stringify(err, null, 2); } catch { /* fall through */ }
		}
		return String(err);
	}

	// This is the "controlled shutdown/error" endpoint from the Phase 2 goal diagram:
	// every failure path in this file funnels through here rather than being handled
	// ad hoc, so the page always ends in a visible, explained state instead of a
	// silent blank canvas.
	function showFatalError(title, err) {
		const detail = formatError(err);
		els.errorDetail.textContent = detail;
		els.errorBanner.querySelector(".error-title").textContent = title;
		els.errorBanner.classList.add("visible");
		hideLoadingOverlay();
		setStatus("error", title);
		log(`[fatal] ${title}: ${detail}`, "stderr");
		console.error(title, err);
	}

	// ---------------------------------------------------------------------
	// Diagnostics
	// ---------------------------------------------------------------------

	const diagRows = new Map(); // key -> <tr>

	function setDiag(key, value, ok /* true|false|"warn"|undefined */) {
		let row = diagRows.get(key);
		if (!row) {
			row = document.createElement("tr");
			const k = document.createElement("td");
			k.className = "key";
			k.textContent = key;
			const v = document.createElement("td");
			v.className = "val";
			row.appendChild(k);
			row.appendChild(v);
			els.diagnosticsTable.appendChild(row);
			diagRows.set(key, row);
		}
		const valCell = row.children[1];
		valCell.textContent = value;
		if (ok === undefined) {
			delete valCell.dataset.ok;
		} else {
			valCell.dataset.ok = String(ok);
		}
	}

	function probeWebGL() {
		// Independent of the engine/module: this only tells us what the *browser* can
		// do, using a throwaway canvas, so it's meaningful even before/if the WASM
		// module ever loads.
		const probe = document.createElement("canvas");
		let gl = probe.getContext("webgl2");
		let version = null;
		if (gl) {
			version = gl.getParameter(gl.VERSION);
			gl.getExtension("WEBGL_lose_context")?.loseContext();
			return { available: true, contextType: "webgl2", version };
		}
		gl = probe.getContext("webgl") || probe.getContext("experimental-webgl");
		if (gl) {
			version = gl.getParameter(gl.VERSION);
			// The probe only needs the version string. Release this throwaway
			// context before the real game renderer creates its own context.
			gl.getExtension("WEBGL_lose_context")?.loseContext();
			return { available: true, contextType: "webgl", version };
		}
		return { available: false, contextType: null, version: null };
	}

	function collectStaticDiagnostics() {
		setDiag("WASM loaded", "false", false);
		setDiag("Engine initialized", "false", false);

		const webgl = probeWebGL();
		setDiag("WebGL available", String(webgl.available), webgl.available);
		setDiag("WebGL context type", webgl.contextType ?? "n/a", webgl.available);
		setDiag("WebGL version string", webgl.version ?? "n/a", webgl.available);
		// re3 targets WebGL2 specifically (USE_WEBGL2=1 / RW_GL3) -- surface that
		// distinction explicitly since "WebGL available" alone can be misleading.
		setDiag("WebGL2 (required by re3)", String(webgl.contextType === "webgl2"), webgl.contextType === "webgl2");

		setDiag("WebAssembly support", String(typeof WebAssembly === "object"), typeof WebAssembly === "object");
		// re3_wasm no longer uses Emscripten pthreads (Phase 8, docs/THREADING_WASM.md
		// -- the only background thread anywhere in the engine, CD streaming, now runs
		// synchronously on the main thread instead), so SharedArrayBuffer/cross-origin
		// isolation are no longer *required* for this build -- shown here purely as
		// informational browser-capability probes, not a pass/fail gate.
		setDiag("SharedArrayBuffer (not required by re3_wasm)", String(typeof SharedArrayBuffer !== "undefined"));
		setDiag("crossOriginIsolated (not required by re3_wasm)", String(!!window.crossOriginIsolated));
		setDiag("hardwareConcurrency", String(navigator.hardwareConcurrency ?? "unknown"));
		setDiag("Worker support", String(typeof Worker !== "undefined"), typeof Worker !== "undefined");
		setDiag("Fullscreen API", String(!!(document.documentElement.requestFullscreen)), !!(document.documentElement.requestFullscreen));
		setDiag("Pointer Lock API", String(!!els.canvas.requestPointerLock), !!els.canvas.requestPointerLock);
		setDiag("Gamepad API", String(!!navigator.getGamepads), !!navigator.getGamepads);
		setDiag("devicePixelRatio", String(window.devicePixelRatio || 1));
		setDiag("deviceMemory (GB)", String(navigator.deviceMemory ?? "unknown"));
		setDiag("userAgent", navigator.userAgent);
		setDiag("location", location.href);

		updateCanvasDiagnostics();
	}

	function updateCanvasDiagnostics() {
		const rect = els.canvas.getBoundingClientRect();
		setDiag("Canvas CSS size", `${Math.round(rect.width)} x ${Math.round(rect.height)}`);
		setDiag("Canvas backing size", `${els.canvas.width} x ${els.canvas.height}`);
		setDiag("Render scale", `${Math.round(settings.renderScale * 100)}%`);
		// DevTools-dependency debugging: opening/docking DevTools resizes the
		// viewport, which is exactly what these three track -- compare them with
		// DevTools open vs closed to see what (if anything) actually differs.
		setDiag("window.innerWidth x innerHeight", `${window.innerWidth} x ${window.innerHeight}`);
		setDiag("document.hidden", String(document.hidden));
		setDiag("document.visibilityState", document.visibilityState);
	}

	function updateAssetVfsMemoryDiagnostics(instance, mountPoint) {
		try {
			const FS = instance.FS;
			const pending = [mountPoint];
			let fileCount = 0;
			let totalBytes = 0;
			while (pending.length) {
				const dir = pending.pop();
				for (const name of FS.readdir(dir)) {
					if (name === "." || name === "..") continue;
					const path = dir.replace(/\/$/, "") + "/" + name;
					const stat = FS.stat(path);
					if (FS.isDir(stat.mode)) pending.push(path);
					else {
						fileCount++;
						totalBytes += Number(stat.size) || 0;
					}
				}
			}
			setDiag("Game VFS assets", `${fileCount} files / ${(totalBytes / (1024 * 1024)).toFixed(1)} MiB`);
		} catch (err) {
			setDiag("Game VFS assets", `unavailable (${err.message || err})`, "warn");
		}
	}

	function setupMemoryDiagnostics(instance) {
		let getStreamingUsed = null;
		let getStreamingBudget = null;
		try { getStreamingUsed = instance.cwrap("re3_GetStreamingMemoryUsedMB", "number", []); } catch { /* older WASM build */ }
		try { getStreamingBudget = instance.cwrap("re3_GetStreamingMemoryBudgetMB", "number", []); } catch { /* older WASM build */ }

		function poll() {
			try {
				const wasmBytes = instance.HEAPU8?.buffer?.byteLength || instance.wasmMemory?.buffer?.byteLength || 0;
				setDiag("WASM linear memory", wasmBytes ? `${(wasmBytes / (1024 * 1024)).toFixed(1)} MiB` : "not exposed");
			} catch { /* best effort */ }
			try {
				const jsBytes = performance.memory?.usedJSHeapSize;
				setDiag("JS heap (Chromium)", Number.isFinite(jsBytes) ? `${(jsBytes / (1024 * 1024)).toFixed(1)} MiB` : "not exposed");
			} catch { /* not supported by every browser */ }
			const canvasBytes = els.canvas.width * els.canvas.height * 4;
			setDiag("Canvas RGBA buffer (minimum)", `${(canvasBytes / (1024 * 1024)).toFixed(1)} MiB`);
			try {
				if (getStreamingUsed) setDiag("Streaming model cache used", `${getStreamingUsed()} MiB`);
				if (getStreamingBudget) setDiag("Streaming model cache budget", `${getStreamingBudget()} MiB`);
			} catch { /* an old or partially initialized module */ }
			setTimeout(poll, 2000);
		}
		poll();
	}

	// GS_* names mirror src/skel/crossplatform.h exactly (re3_GetGameState()
	// returns the raw enum value, see src/skel/glfw/glfw.cpp).
	const GAME_STATE_NAMES = [
		"GS_START_UP", "GS_INIT_LOGO_MPEG", "GS_LOGO_MPEG", "GS_INIT_INTRO_MPEG",
		"GS_INTRO_MPEG", "GS_INIT_ONCE", "GS_INIT_FRONTEND", "GS_FRONTEND",
		"GS_INIT_PLAYING_GAME", "GS_PLAYING_GAME",
	];
	const AUDIO_CONTEXT_STATE_NAMES = ["no context yet", "running", "suspended", "closed"];

	// Live runtime state (task: Part 1/3 debugging) -- polled via setTimeout,
	// not requestAnimationFrame, for the same reason web/perf.js's frame-timing
	// panel is (see its comment): this must keep working even in hosting
	// contexts where rAF is suspended.
	function setupRuntimeStateDiagnostics(instance) {
		let getGameState, getAudioState;
		try {
			getGameState = instance.cwrap("re3_GetGameState", "number", []);
			getAudioState = instance.cwrap("re3_GetAudioContextState", "number", []);
		} catch {
			return; // export not present (e.g. an older build)
		}
		function poll() {
			// Each read is independent -- one missing/throwing export (e.g. an
			// older build without re3_GetAudioContextState) must not stop the
			// others, or the whole poll loop, from continuing.
			try {
				const gs = getGameState();
				setDiag("gGameState", GAME_STATE_NAMES[gs] ?? `unknown(${gs})`);
			} catch { /* ignore */ }
			try {
				const as = getAudioState();
				setDiag("AudioContext state", AUDIO_CONTEXT_STATE_NAMES[as] ?? `unknown(${as})`, as === 1 ? true : as === 2 ? "warn" : undefined);
			} catch { /* ignore */ }
			updateCanvasDiagnostics();
			setTimeout(poll, 250);
		}
		setTimeout(poll, 250);
	}

	// Save system diagnostics (docs/SAVES_WASM.md): Re3Saves (web/saves.js)
	// tracks its own sync state and calls back on every transition, so this
	// panel is event-driven rather than polled -- no per-frame or per-timer
	// work, it just re-renders whenever there's actually something new to show.
	function setupSaveDiagnosticsPanel() {
		const rows = new Map();
		function setRow(key, value) {
			let row = rows.get(key);
			if (!row) {
				row = document.createElement("tr");
				const k = document.createElement("td");
				k.className = "key";
				k.textContent = key;
				const v = document.createElement("td");
				v.className = "val";
				row.append(k, v);
				els.saveTable.appendChild(row);
				rows.set(key, row);
			}
			row.children[1].textContent = value;
		}

		function render() {
			const s = Re3Saves.getStatus();
			setRow("Backend", s.backend);
			setRow("Save directory", s.saveDir || "(not mounted yet)");
			setRow("Storage status", s.state === "syncing" ? "Syncing…" : "Ready");
			setRow(
				"Last sync",
				s.lastSyncResult
					? `${s.lastSyncResult === "success" ? "Success" : "Failure: " + s.lastSyncError}` +
					  (s.lastSyncAt ? ` @ ${s.lastSyncAt.toLocaleTimeString()}` : "")
					: "(none yet)"
			);
		}

		Re3Saves.setOnStateChange(render);
		render();

		els.saveForceSyncBtn.addEventListener("click", () => {
			log("[Save] Force Save Sync requested", "info");
			Re3Saves.forceSync();
		});
		els.saveClearBtn.addEventListener("click", async () => {
			if (!confirm("Delete all browser-saved GTA III save games? This cannot be undone.")) return;
			try {
				await Re3Saves.clearSaves();
				render();
			} catch (err) {
				log(`[Save] ERROR: could not clear saves: ${err}`, "stderr");
			}
		});
	}

	// ---------------------------------------------------------------------
	// Canvas sizing: CSS size is driven by layout (see styles.css, #canvas is
	// 100%/100% of #viewport); the backing pixel buffer is sized to CSS size *
	// devicePixelRatio so rendering is crisp on HiDPI displays. This is entirely a
	// DOM/browser-shell concern and works whether or not the engine has initialized.
	// ---------------------------------------------------------------------

	function resizeCanvasToDisplaySize() {
		const dpr = window.devicePixelRatio || 1;
		const rect = els.viewport.getBoundingClientRect();
		const scale = settings.renderScale;
		const width = Math.max(1, Math.round(rect.width * dpr * scale));
		const height = Math.max(1, Math.round(rect.height * dpr * scale));
		if (els.canvas.width !== width || els.canvas.height !== height) {
			els.canvas.width = width;
			els.canvas.height = height;
			log(`[canvas] resized to ${width}x${height} (dpr=${dpr}, renderScale=${scale})`, "info");
		}
		updateCanvasDiagnostics();
	}

	function setupResizeHandling() {
		resizeCanvasToDisplaySize();
		// ResizeObserver covers layout-driven size changes (sidepanel opening,
		// container CSS changes, etc); window "resize" covers the outer viewport
		// changing size. Both are wired unconditionally -- some embedders/automation
		// harnesses only reliably fire one or the other, and there's no downside to
		// having both (resizeCanvasToDisplaySize() is a no-op if the size is unchanged).
		if (typeof ResizeObserver !== "undefined") {
			const ro = new ResizeObserver(() => resizeCanvasToDisplaySize());
			ro.observe(els.viewport);
		}
		window.addEventListener("resize", resizeCanvasToDisplaySize);
		window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener?.("change", resizeCanvasToDisplaySize, { once: true });

		// ResizeObserver/rAF-driven layout only updates while the tab is actually
		// being rendered (per spec, both are suspended for hidden documents -- e.g.
		// a tab opened in the background, a prerendered page, or one restored from
		// the back/forward cache). Re-measure once the page actually becomes visible
		// so the canvas isn't left sized from whatever layout existed at that time.
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) resizeCanvasToDisplaySize();
		});
		window.addEventListener("load", resizeCanvasToDisplaySize);
	}

	function setupFullscreen() {
		els.fullscreenBtn.addEventListener("click", () => {
			if (!document.fullscreenElement) {
				els.viewport.requestFullscreen?.().catch((err) => log(`[fullscreen] request failed: ${err}`, "stderr"));
			} else {
				document.exitFullscreen?.();
			}
		});
		document.addEventListener("fullscreenchange", () => {
			els.fullscreenBtn.textContent = document.fullscreenElement ? "Exit fullscreen" : "Fullscreen";
			// Give the layout a frame to settle before resizing the backing buffer.
			requestAnimationFrame(resizeCanvasToDisplaySize);
		});
	}

	function setupDiagnosticsToggle() {
		els.diagnosticsBtn.addEventListener("click", () => {
			els.sidepanel.classList.toggle("open");
		});
	}

	function applyFrameAndMemorySettings() {
		try { settingsApi?.setFrameLimit?.(settings.fpsLimit); } catch (err) {
			log(`[settings] FPS limit could not be applied: ${err}`, "stderr");
		}
		try { settingsApi?.setStreamingBudget?.(MEMORY_BUDGET_MB[settings.memoryMode]); } catch (err) {
			log(`[settings] memory budget could not be applied: ${err}`, "stderr");
		}
	}

	function applyRunningGraphicsSettings() {
		if (!engineStarted) return;
		try { settingsApi?.setGraphicsOptions?.(settings.lod, settings.motionTrails ? 1 : 0); }
		catch (err) { log(`[settings] graphics options could not be applied: ${err}`, "stderr"); }
	}

	function setupCheatsPanel(instance) {
		try {
			applyBrowserCheat = instance.cwrap("re3_ApplyBrowserCheat", "number", ["number"]);
		} catch (err) {
			log("[cheats] Cheat API is unavailable; rebuild the WASM target to enable the panel.", "stderr");
		}
		const codeMap = {
			"GESUNDHEIT": 1,
			"TORTOISE": 2,
			"NOPOLICEPLEASE": 3,
			"IFIWEREARICHMAN": 4,
		};
		function setStatus(message, state) {
			els.cheatStatus.textContent = message;
			els.cheatStatus.dataset.state = state || "";
		}
		function setReady(ready) {
			cheatsReady = !!ready && !!applyBrowserCheat;
			els.cheatCodeSubmit.disabled = !cheatsReady;
			els.cheatsPanel.querySelectorAll("[data-cheat-id]").forEach((button) => {
				button.disabled = !cheatsReady;
			});
			if (cheatsReady) setStatus("Cheat actions are ready.", "ok");
			else setStatus("Start the game to enable cheat actions.");
		}
		function apply(id) {
			if (!cheatsReady || !applyBrowserCheat) {
				setStatus("The game is not ready yet.", "error");
				return false;
			}
			try {
				const ok = applyBrowserCheat(id);
				if (ok) {
					const labels = {1:"Health restored.",2:"Armour restored.",3:"Wanted level cleared.",4:"Money added."};
					setStatus(labels[id] || "Cheat activated.", "ok");
					log("[cheats] " + (labels[id] || "Cheat activated."), "info");
					return true;
				}
				setStatus("This action is unavailable in the current game state.", "error");
			} catch (err) {
				setStatus("Cheat failed: " + err, "error");
				log("[cheats] " + err, "stderr");
			}
			return false;
		}
		function closePanel() {
			els.cheatsPanel.classList.add("hidden");
			els.cheatsBtn.setAttribute("aria-expanded", "false");
		}
		els.cheatsBtn.addEventListener("click", () => {
			const opening = els.cheatsPanel.classList.contains("hidden");
			els.cheatsPanel.classList.toggle("hidden", !opening);
			els.cheatsBtn.setAttribute("aria-expanded", String(opening));
			if (opening) els.cheatCodeInput.focus();
		});
		els.cheatsCloseBtn.addEventListener("click", closePanel);
		document.addEventListener("pointerdown", (event) => {
			if (!els.cheatsPanel.contains(event.target) && event.target !== els.cheatsBtn) closePanel();
		});
		document.addEventListener("keydown", (event) => {
			if (event.key === "Escape") closePanel();
		});
		els.cheatsPanel.querySelectorAll("[data-cheat-id]").forEach((button) => {
			button.addEventListener("click", () => apply(Number(button.dataset.cheatId)));
		});
		els.cheatCodeForm.addEventListener("submit", (event) => {
			event.preventDefault();
			const code = els.cheatCodeInput.value.toUpperCase().replace(/\s+/g, "");
			const id = codeMap[code];
			if (!id) {
				setStatus("Unknown or unsupported code. Check the code and try again.", "error");
				return;
			}
			if (apply(id)) els.cheatCodeInput.value = "";
		});
		setReady(false);
		window.re3SetCheatsReady = setReady;

		// callMain() may not return while the game's main loop is active, so
		// readiness must follow the engine's actual game state rather than the
		// code after callMain(). GS_PLAYING_GAME is enum value 9.
		let getGameState = null;
		try { getGameState = instance.cwrap("re3_GetGameState", "number", []); }
		catch (err) { log("[cheats] Could not read game state; cheat actions will remain disabled.", "stderr"); }
		if (getGameState) {
			const syncReadiness = () => {
				try {
					const playing = getGameState() === 9;
					if (playing && !engineStarted) {
						engineStarted = true;
						applyRunningGraphicsSettings();
					}
					setReady(playing);
				} catch (err) {
					setReady(false);
				}
			};
			syncReadiness();
			window.setInterval(syncReadiness, 250);
		}
	}

	function setupSettingsPanel(instance) {
		const safeCwrap = (name, returnType, argTypes) => {
			try { return instance.cwrap(name, returnType, argTypes); }
			catch (err) {
				log(`[settings] ${name} is unavailable; rebuild the WASM target to enable it`, "stderr");
				return null;
			}
		};
		settingsApi = {
			setFrameLimit: safeCwrap("re3_SetFrameLimit", "number", ["number"]),
			setStreamingBudget: safeCwrap("re3_SetStreamingBudgetMB", null, ["number"]),
			setGraphicsOptions: safeCwrap("re3_SetGraphicsOptions", null, ["number", "number"]),
		};

		function save() {
			try { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings)); }
			catch (err) { log(`[settings] could not save preferences: ${err}`, "stderr"); }
		}

		function renderControls() {
			els.graphicsQuality.value = settings.graphicsQuality;
			els.fpsLimit.value = String(settings.fpsLimit);
			els.renderScale.value = String(settings.renderScale);
			els.memoryMode.value = settings.memoryMode;
			els.lodDistance.value = String(settings.lod);
			els.lodValue.textContent = `${settings.lod.toFixed(1)}×`;
			els.motionTrails.checked = settings.motionTrails;
		}

		function closePanel() {
			els.settingsPanel.classList.add("hidden");
			els.settingsBtn.setAttribute("aria-expanded", "false");
		}
		els.settingsBtn.addEventListener("click", () => {
			const opening = els.settingsPanel.classList.contains("hidden");
			els.settingsPanel.classList.toggle("hidden", !opening);
			els.settingsBtn.setAttribute("aria-expanded", String(opening));
		});
		els.settingsCloseBtn.addEventListener("click", closePanel);
		document.addEventListener("pointerdown", (event) => {
			if (!els.settingsPanel.contains(event.target) && event.target !== els.settingsBtn)
				closePanel();
		});
		document.addEventListener("keydown", (event) => {
			if (event.key === "Escape") closePanel();
		});

		els.graphicsQuality.addEventListener("change", () => {
			settings.graphicsQuality = els.graphicsQuality.value;
			const preset = QUALITY_PRESETS[settings.graphicsQuality];
			if (preset) {
				settings.lod = preset.lod;
				settings.motionTrails = preset.trails;
				renderControls();
			}
			save();
			applyRunningGraphicsSettings();
		});
		els.fpsLimit.addEventListener("change", () => {
			settings.fpsLimit = Number(els.fpsLimit.value);
			save();
			applyFrameAndMemorySettings();
		});
		els.renderScale.addEventListener("change", () => {
			settings.renderScale = Number(els.renderScale.value);
			save();
			if (engineStarted) {
				// Changing the canvas backing store after WebGL/RenderWare have
				// initialized also requires the engine camera raster to be resized.
				// Keep the new value for the next page load rather than risking a
				// stale GL viewport during an active session.
				els.settingsNote.textContent = "Render scale saved. Reload the page to apply it safely to the WebGL framebuffer.";
				return;
			}
			resizeCanvasToDisplaySize();
		});
		els.memoryMode.addEventListener("change", () => {
			settings.memoryMode = els.memoryMode.value;
			save();
			applyFrameAndMemorySettings();
			els.settingsNote.textContent = "The selected budget controls the engine's streaming model cache. Already-loaded models are released as the game requests more space.";
		});
		els.lodDistance.addEventListener("input", () => {
			settings.lod = Number(els.lodDistance.value);
			settings.graphicsQuality = "custom";
			els.graphicsQuality.value = "custom";
			els.lodValue.textContent = `${settings.lod.toFixed(1)}×`;
			save();
			applyRunningGraphicsSettings();
		});
		els.motionTrails.addEventListener("change", () => {
			settings.motionTrails = els.motionTrails.checked;
			settings.graphicsQuality = "custom";
			els.graphicsQuality.value = "custom";
			save();
			applyRunningGraphicsSettings();
		});

		renderControls();
		applyFrameAndMemorySettings();
	}

	function setupInputDebugToggle() {
		els.inputDebugBtn.addEventListener("click", () => {
			els.sidepanel.classList.toggle("open");
			document.getElementById("input-debug-section")?.scrollIntoView({ block: "start" });
		});
	}

	// ---------------------------------------------------------------------
	// Asset mounting (Phase 3 -- see web/vfs.js, web/asset-manifest.json,
	// docs/GAME_ASSETS.md). None of this touches engine/librw code: it only moves
	// files into the module's virtual filesystem and, once the user is ready,
	// chdir()s the engine's startup code there -- see runEngineMain().
	// ---------------------------------------------------------------------

	function getAssetRoot() {
		return new URLSearchParams(location.search).get("assetRoot") || AssetVFS.DEFAULT_MOUNT_POINT;
	}

	function devAssetsRequested() {
		return new URLSearchParams(location.search).get("devAssets") === "1";
	}

	let cachedManifest = null;
	async function loadAssetManifest() {
		if (cachedManifest) return cachedManifest;
		const resp = await fetch("asset-manifest.json");
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
		cachedManifest = await resp.json();
		return cachedManifest;
	}

	function renderAssetValidation(result, mountPoint) {
		const total = result.presentRequired.length + result.missingRequired.length;
		setDiag("Required assets present", `${result.presentRequired.length} / ${total}`, result.missingRequired.length === 0);
		if (result.gta3DatChecked) {
			setDiag("data/gta3.dat references missing", String(result.missingFromGta3Dat.length), result.missingFromGta3Dat.length === 0);
		}

		els.assetsMissingList.innerHTML = "";
		for (const msg of result.messages) {
			log(`[assets] ${msg}`, "stderr");
			const li = document.createElement("li");
			li.textContent = msg;
			els.assetsMissingList.appendChild(li);
		}

		if (result.ok) {
			els.assetsStatus.textContent = `All required assets found under ${mountPoint}.`;
			els.assetsStatus.dataset.ok = "true";
			bootProgress.setStage(2); // [2] Filesystem initialized (all required assets present)
		} else {
			// Deliberately not "File failed" -- every path here is reported individually
			// above as "Missing game asset: <path>" (task 9).
			els.assetsStatus.textContent =
				`${result.missingRequired.length + result.missingFromGta3Dat.length} required file(s) missing under ${mountPoint}. ` +
				"You can still start the engine to see how it handles that, or provide assets below.";
			els.assetsStatus.dataset.ok = "false";
		}
	}

	async function revalidateAssets(instance, mountPoint, manifest) {
		if (!manifest) return null;
		const result = AssetVFS.validate(instance.FS, mountPoint, manifest);
		renderAssetValidation(result, mountPoint);
		return result;
	}

	async function setupAssetPanel(instance, mountPoint) {
		setDiag("Asset root", mountPoint);

		let manifest = null;
		try {
			manifest = await loadAssetManifest();
		} catch (err) {
			log(`[assets] could not load asset-manifest.json (${err}) -- validation will be skipped`, "stderr");
		}

		// Prefer IDBFS so a returning user doesn't have to re-pick their folder every
		// reload (task 6C); MEMFS (session-only) is a safe fallback if IndexedDB is
		// unavailable (e.g. some private-browsing modes).
		try {
			AssetVFS.mountIDBFS(instance.FS, mountPoint);
			await AssetVFS.loadFromIDB(instance.FS, mountPoint);
			log(`[assets] mounted IDBFS at ${mountPoint} (persists across reloads)`, "info");
		} catch (err) {
			log(`[assets] IDBFS unavailable (${err}); using in-memory storage for this session only`, "stderr");
			AssetVFS.mountEmpty(instance.FS, mountPoint);
		}

		// Packaged filesystem (task 7): quietly try, it's normal for there to be none.
		try {
			const n = await AssetVFS.mountFromPackage(instance.FS, mountPoint);
			log(`[assets] loaded ${n} file(s) from the packaged build`, "info");
		} catch (err) {
			log(`[assets] no packaged asset build found (${err.message})`, "info");
		}

		await revalidateAssets(instance, mountPoint, manifest);
		updateAssetVfsMemoryDiagnostics(instance, mountPoint);

		els.pickFolderBtn.addEventListener("click", () => els.folderInput.click());
		els.folderInput.addEventListener("change", async () => {
			if (!els.folderInput.files.length) return;
			els.pickFolderBtn.disabled = true;
			const originalLabel = els.pickFolderBtn.textContent;
			try {
				const n = await AssetVFS.mountFromFileList(instance.FS, mountPoint, els.folderInput.files, {
					onProgress: (done, total) => {
						if (done % 25 === 0 || done === total) els.pickFolderBtn.textContent = `Loading… ${done}/${total}`;
					},
				});
				log(`[assets] loaded ${n} file(s) from the chosen folder`, "info");
				try {
					await AssetVFS.persistToIDB(instance.FS, mountPoint);
					log("[assets] persisted to IndexedDB for next time", "info");
				} catch (err) {
					log(`[assets] could not persist to IndexedDB: ${err}`, "stderr");
				}
			} catch (err) {
				log(`[assets] failed to load folder: ${err}`, "stderr");
			} finally {
				els.pickFolderBtn.disabled = false;
				els.pickFolderBtn.textContent = originalLabel;
				els.folderInput.value = "";
			}
			await revalidateAssets(instance, mountPoint, manifest);
			updateAssetVfsMemoryDiagnostics(instance, mountPoint);
		});

		if (devAssetsRequested()) {
			els.devMountBtn.style.display = "";
			els.devMountBtn.addEventListener("click", async () => {
				els.devMountBtn.disabled = true;
				const originalLabel = els.devMountBtn.textContent;
				try {
					const n = await AssetVFS.mountFromDevServer(instance.FS, mountPoint, {
						onProgress: (done, total) => {
							if (done % 25 === 0 || done === total) els.devMountBtn.textContent = `Loading… ${done}/${total}`;
						},
					});
					log(`[assets] loaded ${n} file(s) from the dev asset server`, "info");
					await AssetVFS.persistToIDB(instance.FS, mountPoint).catch(() => {});
				} catch (err) {
					log(`[assets] dev-mount failed: ${err}`, "stderr");
				} finally {
					els.devMountBtn.disabled = false;
					els.devMountBtn.textContent = originalLabel;
				}
				await revalidateAssets(instance, mountPoint, manifest);
				updateAssetVfsMemoryDiagnostics(instance, mountPoint);
			});
		}

		els.assetsOverlay.classList.remove("hidden");
	}

	// Deliberately not called automatically -- the user decides when to hand off to
	// re3's own C++ startup path, after mounting whatever assets they have (or none,
	// to see the engine's own error reporting). See docs/GAME_ASSETS.md.
	//
	// Async because it must await the save directory's IDBFS restore
	// (docs/SAVES_WASM.md) before calling into re3's own callMain(): re3's
	// startup scans for existing save slots (C_PcSave::PopulateSlotInfo(),
	// triggered from the frontend menu once the engine is running) shortly
	// after main() starts, and that scan must never run before whatever was
	// persisted in IndexedDB last session has actually been restored onto the
	// virtual filesystem -- FS.syncfs(true) is asynchronous, so this is a real
	// ordering requirement, not a formality.
	async function runEngineMain(instance, mountPoint, focusRecovery, tabThrottling) {
		applyFrameAndMemorySettings();
		setStatus("loading", "restoring saved games…");
		try {
			await Re3Saves.mountAndRestore(instance, mountPoint, log);
		} catch (err) {
			// Not fatal: the game can still save/load in-memory for this session,
			// it just won't persist across a reload. See mountAndRestore()'s own
			// try/catch for the expected (IDBFS-unavailable) failure mode; this
			// one is for anything unexpected escaping it.
			log(`[Save] ERROR: save persistence setup failed unexpectedly: ${err}`, "stderr");
		}

		els.assetsOverlay.classList.add("hidden");
		AssetVFS.chdirToRoot(instance.FS, mountPoint);
		log(`[module] cwd set to ${mountPoint}, calling main()`, "info");

		// Only start clearing input state on browser focus loss once the engine is
		// actually about to run -- see Re3Input.setupFocusLossRecovery and
		// re3_OnBrowserFocusLost's own RsGlobal.ps guard in glfw.cpp.
		focusRecovery?.arm();
		// Same reasoning for CTimer::Suspend()/Resume() on tab visibility -- see
		// Re3Perf.setupTabThrottling.
		tabThrottling?.arm();

		// Everything from here on is re3's own C++ startup path (RsEventHandler
		// (rsINITIALIZE, ...) -> RenderWare/GLFW/WebGL setup -> game state machine).
		// It was written for a native OS and still assumes things this browser shell
		// cannot fully provide yet -- see docs/GAME_ASSETS.md and
		// docs/BROWSER_RUNTIME.md for exactly what and why. We do not patch around
		// that here: we call it, and report exactly what happens, success or failure.
		try {
			setStatus("loading", "running re3 initialization…");
			const rc = instance.callMain([]);
			engineStarted = true;
			window.re3SetCheatsReady?.(true);
			applyRunningGraphicsSettings();
			setDiag("Engine initialized", "true (main returned)", true);
			setStatus("ok", `re3 main() returned ${rc}`);
			log(`[module] main() returned ${rc}`, "info");
		} catch (err) {
			setDiag("Engine initialized", "false (see error)", false);
			showFatalError("re3 initialization failed", err);
		}
	}

	// ---------------------------------------------------------------------
	// Module bring-up
	// ---------------------------------------------------------------------

	async function main() {
		collectStaticDiagnostics();
		setupResizeHandling();
		setupFullscreen();
		setupDiagnosticsToggle();
		setupInputDebugToggle();
		// WebGL errors (Phase 9, docs/FIRST_BOOT.md): browser-level context
		// loss/creation-failure events, independent of the module -- meaningful
		// even before/if it ever loads.
		Re3Boot.setupWebGLErrorCapture(els.canvas, log);

		// Input (Phase 5, docs/BROWSER_INPUT.md): none of this depends on the module
		// having loaded -- preventDefault, pointer lock, and the debug overlay all
		// operate on raw browser events and are useful even before/if the engine
		// starts. Focus-loss recovery is set up once the module instance exists
		// (it needs ccall) but only actually armed once main() is about to run --
		// see runEngineMain().
		Re3Input.setupPreventDefaults();
		Re3Input.setupPointerLock(els.canvas, els.pointerlockHint, log);
		Re3Input.setupDebugOverlay({
			summaryTable: els.inputSummaryTable,
			mouseTable: els.inputMouseTable,
			keysList: els.inputKeysList,
			gamepadInfo: els.inputGamepadInfo,
		});

		if (typeof createRe3Module !== "function") {
			showFatalError(
				"build/re3_wasm.js did not load",
				new Error("createRe3Module() is not defined. Build the WASM target first: " +
					"see docs/WASM_BUILD.md / docs/BROWSER_RUNTIME.md.")
			);
			return;
		}

		setStatus("loading", "loading WebAssembly module…");
		setLoadingStatus("Fetching and compiling re3_wasm.wasm…");
		setProgress(null);

		/** @type {any} */
		let instance;
		try {
			instance = await createRe3Module({
				canvas: els.canvas,
				print: (text) => log(text, "stdout"),
				printErr: (text) => log(text, "stderr"),
				setStatus: (text) => {
					if (text) setLoadingStatus(text);
				},
				monitorRunDependencies: (left) => {
					if (left === 0) {
						setProgress(1);
					} else {
						setLoadingStatus(`Resolving ${left} run dependenc${left === 1 ? "y" : "ies"}…`);
						setProgress(null);
					}
				},
				onAbort: (reason) => {
					// Emscripten calls this on a fatal internal abort (assert, OOM, an
					// unimplemented native API call, etc). This is exactly the "engine
					// cannot initialize because native APIs are still present" case
					// called out in the Phase 2 task list -- we surface it, we don't
					// try to paper over it.
					showFatalError("WebAssembly runtime aborted", reason);
				},
			});
		} catch (err) {
			showFatalError("Failed to instantiate the WebAssembly module", err);
			return;
		}

		window.re3Module = instance; // for manual poking from devtools
		setupSettingsPanel(instance);
		setupCheatsPanel(instance);
		setupMemoryDiagnostics(instance);
		setDiag("WASM loaded", "true", true);
		hideLoadingOverlay();
		log("[module] instantiated successfully", "info");
		bootProgress.setStage(1); // [1] WASM loaded

		const focusRecovery = Re3Input.setupFocusLossRecovery(instance, log);
		Re3Input.setupMenuAwarePointerLockRelease(instance, els.canvas);

		// Frame timing (Phase 7, docs/BROWSER_MAIN_LOOP.md): the polling panel is
		// harmless to start immediately (it just reads 0s until the engine reaches
		// GS_PLAYING_GAME and Idle() starts rendering), but tab-throttling handling
		// touches CTimer directly, so it's armed the same way and at the same point
		// as focus-loss recovery -- only once main() is about to run.
		Re3Perf.setupFrameTimingPanel(instance, els.perfTable, els.fpsBadge);
		const tabThrottling = Re3Perf.setupTabThrottling(instance, log);

		// Boot progress (Phase 9, docs/FIRST_BOOT.md): stages 3-7 are C++-side and
		// only mean anything once the engine is actually running, but polling can
		// start immediately -- it just reads "1" until then.
		bootProgress.pollFromEngine(instance);
		Re3Boot.setupDebugMode(els.debugModeCheckbox, instance, log);
		setupRuntimeStateDiagnostics(instance);
		setupSaveDiagnosticsPanel();

		const mountPoint = getAssetRoot();
		try {
			await setupAssetPanel(instance, mountPoint);
		} catch (err) {
			log(`[assets] asset panel setup failed: ${err}`, "stderr");
			els.assetsOverlay.classList.remove("hidden"); // still let the user hit Start
		}

		setStatus("ok", "Ready -- provide assets and/or click Start.");
		els.startEngineBtn.addEventListener("click", () => {
			runEngineMain(instance, mountPoint, focusRecovery, tabThrottling)
				.catch((err) => showFatalError("Engine startup failed unexpectedly", err));
		}, { once: true });
	}

	window.addEventListener("error", (event) => {
		// Catches load-time script errors too (e.g. build/re3_wasm.js missing/corrupt),
		// not just errors thrown from within this file.
		if (els.errorBanner.classList.contains("visible")) return; // already reported
		showFatalError("Unhandled script error", event.error || event.message);
	});
	window.addEventListener("unhandledrejection", (event) => {
		if (els.errorBanner.classList.contains("visible")) return;
		showFatalError("Unhandled promise rejection", event.reason);
	});

	main().catch((err) => showFatalError("Launcher failed unexpectedly", err));
})();
