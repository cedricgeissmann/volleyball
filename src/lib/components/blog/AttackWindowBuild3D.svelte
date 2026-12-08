<script>
	// @ts-nocheck
	/**
	 * Angriffsfenster konstruieren — vom gelesenen Zuspiel zum Schlagfenster.
	 *
	 * Ablauf (genau die Reihenfolge, die wir im Kopf durchlaufen):
	 *   1. Flugbahn des Zuspiels lesen und zu Ende rechnen
	 *   2. daraus das Schlagfenster konstruieren
	 *   3. maximal hoch in dieses Fenster springen und dort auf den Ball warten
	 *   4. Treffpunkt im Fenster wählen (links = Linie, rechts = Diagonale)
	 *
	 * Die Korrektur steckt im Fenster selbst: Höhe und Netzabstand des Zuspiels
	 * verschieben das Fenster — daraus lesen wir Tempo und Timing des
	 * Stemmschritts ab.
	 *
	 * Verwendung im Blog:
	 *   <AttackWindowBuild3D />
	 */

	import { onMount, onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import {
		G, BALL_R, NET_H,
		velocityFor, ballistic, trajectoryPoints,
		buildCourt, buildFigure, makeBox, fitBox, floorRing, clearGroup,
		createOrbit,
	} from './court3d.js';

	const SETTER = { x: 1.4, y: 2.30, z: 0.55 };
	const SET_T = 1.05;              // Flugzeit des Zuspiels
	const ATT_T = 0.45;              // Flugzeit des Angriffs
	const REACH = 2.30;              // Reichweite im Stand (Hände)
	const HALF_W = 0.55;             // halbe Breite des Schlagfensters
	const WIN_H = 0.60;              // Höhe des Schlagfensters
	const WIN_D = 0.60;              // Tiefe des Schlagfensters

	const PHASES = [
		{ at: 0.00, label: '1 · Flugbahn lesen' },
		{ at: 0.30, label: '2 · Fenster konstruieren' },
		{ at: 0.55, label: '3 · hoch ins Fenster springen' },
		{ at: 0.95, label: '4 · Treffpunkt wählen' },
	];

	const CAMS = {
		angreifer: { pos: { x: -3.6, y: 2.6, z: 6.6 },  look: { x: -3.0, y: 2.9, z: 0.3 }, label: 'Angreifer' },
		iso:       { pos: { x: 8.0, y: 6.5, z: 11.0 },  look: { x: -1.0, y: 2.2, z: 0.8 }, label: 'Übersicht' },
		seite:     { pos: { x: -13.5, y: 3.4, z: 1.0 }, look: { x: -2.0, y: 2.8, z: 0.8 }, label: 'Seite' },
		oben:      { pos: { x: -2.4, y: 13.0, z: 1.2 }, look: { x: -2.4, y: 0.0, z: 1.2 }, label: 'Draufsicht' },
	};

	// ─── State ───────────────────────────────────────────────────────────────────
	let canvas = $state(null);
	let camView = $state('iso');
	let playing = $state(true);
	let t = $state(0);
	let intent = $state('diagonal');     // 'diagonal' | 'linie'
	let setHeight = $state(3.05);        // Höhe des Zuspiels am Kontaktpunkt
	let setDepth = $state(0.75);         // Abstand des Zuspiels zum Netz
	let showWindow = $state(true);
	let showPlan = $state(true);         // vorausberechnete Flugbahn

	let THREE = null;
	let renderer, scene, camera;
	let ball, planLine, attLine, winBox, figGroup, markGroup, landMark;
	let raf = 0, lastTs = 0;

	const orbit = createOrbit();

	// ─── Geometrie ───────────────────────────────────────────────────────────────
	/** Kontaktpunkt = Fenstermitte oben: dort wartet die Hand auf den Ball. */
	let contact = $derived({ x: -3.2, y: setHeight, z: setDepth });

	let win = $derived({
		x0: contact.x - HALF_W, x1: contact.x + HALF_W,
		y0: contact.y - WIN_H, y1: contact.y,
		z0: contact.z - WIN_D / 2, z1: contact.z + WIN_D / 2,
	});

	/** Treffpunkt im Fenster: rechts = Diagonale, links = Linie. */
	let hitPoint = $derived({
		x: contact.x + (intent === 'diagonal' ? 0.34 : -0.34),
		y: contact.y - 0.08,
		z: contact.z - 0.1,
	});

	let landing = $derived(
		intent === 'diagonal' ? { x: 2.8, y: BALL_R, z: -6.2 } : { x: -3.5, y: BALL_R, z: -7.4 },
	);

	let setV = $derived(velocityFor(SETTER, contact, SET_T));
	let attV = $derived(velocityFor(hitPoint, landing, ATT_T));

	/** Höhe, auf der der Ball die Netzebene überquert. */
	let netCross = $derived.by(() => {
		const tb = (0.0 - hitPoint.z) / attV.z;
		if (tb <= 0 || tb > ATT_T) return null;
		return ballistic(hitPoint, attV, tb).y;
	});

	// Absprung: so, dass die Hände oben im Fenster ankommen.
	const JUMP_T = 0.78;                             // Sprungdauer
	let jumpH = $derived(Math.max(0.1, contact.y - REACH));
	let jumpV = $derived((2 * jumpH) / (JUMP_T / 2));   // Startgeschwindigkeit (vereinfacht)

	let takeoff = $derived({ x: contact.x - 0.25, z: contact.z + 0.95 });
	let approachStart = $derived({ x: takeoff.x + 1.1, z: takeoff.z + 3.0 });

	// Zeitachse: 0 … SET_T (Zuspiel) … + ATT_T (Angriff) … + Pause
	const PAUSE = 0.7;
	let tEnd = $derived(SET_T + ATT_T + PAUSE);
	let phaseIdx = $derived.by(() => {
		const f = t / SET_T;
		let idx = 0;
		PHASES.forEach((p, i) => { if (f >= p.at) idx = i; });
		return t > SET_T ? 3 : idx;
	});

	/** Abstand Ball → Fenster: daraus steuern wir das Tempo des Stemmschritts. */
	let ballToWindow = $derived.by(() => {
		const tt = Math.min(t, SET_T);
		const p = ballistic(SETTER, setV, tt);
		return Math.hypot(contact.x - p.x, contact.y - p.y, contact.z - p.z);
	});

	let stepHint = $derived(
		setDepth > 1.1
			? 'Zuspiel weit vom Netz → Stemmschritt später, Fenster liegt tiefer im Feld'
			: setHeight < 2.95
				? 'tiefes Zuspiel → Stemmschritt schneller, früher ins Fenster'
				: 'Standardtiming → gleichmässig ins Fenster stemmen',
	);

	// ─── Szene ───────────────────────────────────────────────────────────────────
	function buildScene() {
		scene = new THREE.Scene();
		buildCourt(THREE, scene);

		figGroup = new THREE.Group();
		markGroup = new THREE.Group();
		scene.add(figGroup, markGroup);

		winBox = makeBox(THREE, 0x2563eb, 0.15);
		scene.add(winBox);

		landMark = floorRing(THREE, 0xb91c1c);
		scene.add(landMark);

		ball = new THREE.Mesh(
			new THREE.SphereGeometry(BALL_R, 20, 16),
			new THREE.MeshLambertMaterial({ color: 0xfacc15 }),
		);
		scene.add(ball);

		planLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineDashedMaterial({ color: 0x1e293b, dashSize: 0.2, gapSize: 0.13 }),
		);
		attLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineBasicMaterial({ color: 0xb91c1c }),
		);
		scene.add(planLine, attLine);

		scene.add(buildFigure(THREE, SETTER.x, SETTER.z, SETTER.y, Math.PI, 0x1e293b));
	}

	function rebuildStatic() {
		if (!THREE || !scene) return;

		fitBox(winBox, win);
		winBox.visible = showWindow && phaseIdx >= 1;

		const pts = trajectoryPoints(THREE, SETTER, setV, SET_T);
		planLine.geometry.dispose();
		planLine.geometry = new THREE.BufferGeometry().setFromPoints(pts);
		planLine.computeLineDistances();
		planLine.visible = showPlan;

		const apts = trajectoryPoints(THREE, hitPoint, attV, ATT_T, 0.01);
		attLine.geometry.dispose();
		attLine.geometry = new THREE.BufferGeometry().setFromPoints(apts);
		attLine.visible = t > SET_T;

		landMark.position.set(landing.x, 0.05, landing.z);
		landMark.material.color.set(0xb91c1c);

		// Treffpunkt-Marker im Fenster
		clearGroup(markGroup);
		if (showWindow && phaseIdx >= 3) {
			const m = new THREE.Mesh(
				new THREE.SphereGeometry(0.11, 14, 10),
				new THREE.MeshBasicMaterial({ color: 0x16a34a }),
			);
			m.position.set(hitPoint.x, hitPoint.y, hitPoint.z);
			markGroup.add(m);
		}
	}

	/** Figuren pro Frame neu setzen (Anlauf + Sprung). */
	function updateFigures() {
		if (!THREE || !figGroup) return;
		clearGroup(figGroup);

		// Anlauf: von approachStart zum Absprungpunkt, dann Sprung
		const tTakeoff = SET_T - JUMP_T / 2 - 0.05;
		let px, pz, lift;
		if (t < tTakeoff) {
			const f = Math.min(1, Math.max(0, t / Math.max(0.01, tTakeoff)));
			const e = f * f * (3 - 2 * f);
			px = approachStart.x + (takeoff.x - approachStart.x) * e;
			pz = approachStart.z + (takeoff.z - approachStart.z) * e;
			lift = 0;
		} else {
			px = takeoff.x;
			pz = takeoff.z;
			const dt = t - tTakeoff;
			lift = Math.max(0, jumpV * dt - 0.5 * G * dt * dt);
			lift = Math.min(lift, jumpH + 0.05);
		}
		const fig = buildFigure(THREE, px, pz, REACH, Math.PI, 0x1d4ed8);
		fig.position.y = lift;
		figGroup.add(fig);
	}

	// ─── Loop ────────────────────────────────────────────────────────────────────
	function tick(ts) {
		raf = requestAnimationFrame(tick);
		const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0;
		lastTs = ts;

		if (playing) {
			t += dt * 0.6;
			if (t > tEnd) t = 0;
		}

		// Ballposition
		let p;
		if (t <= SET_T) p = ballistic(SETTER, setV, t);
		else p = ballistic(hitPoint, attV, Math.min(t - SET_T, ATT_T));
		ball.position.set(p.x, Math.max(p.y, BALL_R), p.z);

		updateFigures();
		winBox.visible = showWindow && phaseIdx >= 1;
		attLine.visible = t > SET_T;

		orbit.update(camera);
		renderer.render(scene, camera);
	}

	function onResize() {
		if (!canvas || !renderer || !camera) return;
		const w = canvas.clientWidth, h = canvas.clientHeight;
		renderer.setSize(w, h, false);
		camera.aspect = w / h;
		camera.updateProjectionMatrix();
	}

	onMount(async () => {
		THREE = await import('three');
		renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
		renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
		camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 120);
		orbit.applyCam(CAMS[camView]);
		orbit.snap();
		buildScene();
		rebuildStatic();
		onResize();
		window.addEventListener('resize', onResize);
		orbit.attach(canvas);
		raf = requestAnimationFrame(tick);
	});

	onDestroy(() => {
		if (!browser) return;
		if (raf) cancelAnimationFrame(raf);
		renderer?.dispose();
		window.removeEventListener('resize', onResize);
		orbit.detach();
	});

	$effect(() => {
		const _ = [contact, hitPoint, landing, showWindow, showPlan, phaseIdx];
		rebuildStatic();
	});

	$effect(() => {
		if (THREE) orbit.applyCam(CAMS[camView]);
	});
</script>

<figure class="viz">
	<div class="canvas-wrap">
		<canvas bind:this={canvas}></canvas>
		<div class="hint">Ziehen = drehen · Scrollen = zoomen</div>

		<div class="cam-toggle">
			{#each Object.entries(CAMS) as [key, cam]}
				<button class="cam-btn" class:active={camView === key} onclick={() => (camView = key)}>
					{cam.label}
				</button>
			{/each}
		</div>

		<div class="legend">
			<span><i style="background:#1e293b"></i>gelesene Flugbahn</span>
			<span><i style="background:#2563eb"></i>Schlagfenster</span>
			<span><i style="background:#b91c1c"></i>Angriff</span>
		</div>

		<div class="badge">{PHASES[phaseIdx].label}</div>
	</div>

	<div class="controls">
		<div class="phases">
			{#each PHASES as p, i}
				<span class="phase" class:on={phaseIdx === i}>{p.label}</span>
			{/each}
		</div>

		<div class="row">
			<button class="btn" onclick={() => (playing = !playing)}>{playing ? 'Pause' : 'Abspielen'}</button>
			<button class="btn ghost" onclick={() => (t = 0)}>Von vorne</button>
			<span class="group">
				Absicht:
				<button class="chip" class:on={intent === 'linie'} onclick={() => (intent = 'linie')}>Linie</button>
				<button class="chip" class:on={intent === 'diagonal'} onclick={() => (intent = 'diagonal')}>Diagonale</button>
			</span>
		</div>

		<div class="row">
			<label class="slider">
				Zuspielhöhe
				<input type="range" min="2.70" max="3.50" step="0.05" bind:value={setHeight} />
				<span class="val">{setHeight.toFixed(2)} m</span>
			</label>
			<label class="slider">
				Abstand zum Netz
				<input type="range" min="0.35" max="1.60" step="0.05" bind:value={setDepth} />
				<span class="val">{setDepth.toFixed(2)} m</span>
			</label>
		</div>

		<div class="row">
			<label class="toggle"><input type="checkbox" bind:checked={showWindow} /> Schlagfenster</label>
			<label class="toggle"><input type="checkbox" bind:checked={showPlan} /> Flugbahn</label>
		</div>

		<div class="stats">
			<div><span class="k">Fensterhöhe</span><span class="v">{win.y0.toFixed(2)}–{win.y1.toFixed(2)} m</span></div>
			<div><span class="k">Fensterbreite</span><span class="v">{(win.x1 - win.x0).toFixed(2)} m</span></div>
			<div><span class="k">Ball → Fenster</span><span class="v">{ballToWindow.toFixed(2)} m</span></div>
			<div><span class="k">über dem Netz</span><span class="v">{netCross ? `${((netCross - NET_H) * 100).toFixed(0)} cm` : '—'}</span></div>
		</div>

		<div class="correction">
			<div class="row tight"><span class="tag">Korrektur</span><span>{stepHint}</span></div>
			<div class="row tight">
				<span class="tag">Sprung</span>
				<span>
					Oberkante des Fensters auf {win.y1.toFixed(2)} m — das sind {jumpH.toFixed(2)} m
					über der Reichweite im Stand. Dorthin springen und warten, nicht dem Ball
					entgegengreifen.
				</span>
			</div>
		</div>

		<p class="note">
			Zuerst die Flugbahn zu Ende rechnen, dann das Fenster konstruieren, dann
			maximal hoch hineinspringen und dort auf den Ball warten. Der Abstand des
			Balls zum Fenster sagt, wie schnell der Stemmschritt sein muss. Die Absicht
			— Linie oder Diagonale — entscheidet nur noch, <em>wo im Fenster</em> wir den
			Ball treffen.
		</p>
	</div>

	<figcaption>
		Verschiebe Zuspielhöhe und Abstand zum Netz: Das Schlagfenster wandert mit.
		Genau darum lohnt es sich, es zu visualisieren — es sagt uns, wohin und wie
		schnell wir springen müssen und wo im Fenster wir den Ball treffen wollen.
	</figcaption>
</figure>

<style>
	.viz {
		width: 100%; max-width: 820px; margin: 2rem auto; background: #f8fafc;
		border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;
		box-shadow: 0 2px 12px rgba(0,0,0,0.08);
	}
	.canvas-wrap { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #e8f0fe; }
	canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }
	canvas:active { cursor: grabbing; }
	.hint {
		position: absolute; bottom: 10px; left: 10px; font-size: 0.7rem; color: #64748b;
		background: rgba(255,255,255,0.8); border-radius: 6px; padding: 2px 8px; pointer-events: none;
	}
	.cam-toggle { position: absolute; top: 10px; right: 10px; display: flex; gap: 0.25rem; flex-wrap: wrap; justify-content: flex-end; }
	.cam-btn {
		padding: 0.28rem 0.6rem; font-size: 0.72rem; font-weight: 600;
		background: rgba(255,255,255,0.88); color: #64748b;
		border: 1px solid rgba(148,163,184,0.6); border-radius: 6px; cursor: pointer;
	}
	.cam-btn.active { background: #2563eb; color: #fff; border-color: #1d4ed8; }
	.legend {
		position: absolute; top: 10px; left: 10px; display: flex; flex-direction: column; gap: 0.2rem;
		background: rgba(255,255,255,0.85); border-radius: 6px; padding: 4px 8px;
		font-size: 0.72rem; color: #475569; pointer-events: none;
	}
	.legend span { display: flex; align-items: center; gap: 0.35rem; }
	.legend i { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
	.badge {
		position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%);
		background: rgba(255,255,255,0.88); border: 1px solid #e2e8f0; color: #475569;
		font-size: 0.78rem; padding: 3px 12px; border-radius: 20px; pointer-events: none; white-space: nowrap;
	}

	.controls { padding: 0.9rem 1.1rem 1.1rem; display: flex; flex-direction: column; gap: 0.7rem; }
	.phases { display: flex; gap: 0.35rem; flex-wrap: wrap; }
	.phase {
		font-size: 0.7rem; padding: 2px 8px; border-radius: 20px;
		background: #e2e8f0; color: #64748b;
	}
	.phase.on { background: #2563eb; color: #fff; }
	.row { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
	.row.tight { gap: 0.45rem; }
	.group { display: flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; color: #475569; }
	.btn {
		padding: 0.35rem 0.9rem; font-size: 0.8rem; font-weight: 600; border-radius: 6px;
		border: 1px solid #1d4ed8; background: #2563eb; color: #fff; cursor: pointer;
	}
	.btn.ghost { background: #fff; color: #475569; border-color: #cbd5e1; }
	.chip {
		padding: 0.2rem 0.6rem; font-size: 0.74rem; font-weight: 600; cursor: pointer;
		border: 1px solid #cbd5e1; background: #fff; color: #64748b; border-radius: 20px;
	}
	.chip.on { background: #1e293b; color: #fff; border-color: #0f172a; }
	.toggle, .slider { font-size: 0.78rem; color: #475569; display: flex; align-items: center; gap: 0.35rem; }
	.slider input { width: 140px; }
	.val { font-weight: 700; color: #1e293b; font-variant-numeric: tabular-nums; }

	.stats {
		display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
		gap: 0.5rem; border-top: 1px solid #e2e8f0; padding-top: 0.7rem;
	}
	.stats div { display: flex; flex-direction: column; }
	.k { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; }
	.v { font-size: 0.92rem; font-weight: 700; color: #1e293b; font-variant-numeric: tabular-nums; }

	.correction {
		display: flex; flex-direction: column; gap: 0.45rem;
		background: #fff7ed; border: 1px solid #fed7aa; border-radius: 8px;
		padding: 0.6rem 0.7rem; font-size: 0.8rem; color: #7c2d12;
	}
	.tag {
		font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;
		background: #f97316; color: #fff; border-radius: 4px; padding: 1px 6px;
	}
	.note { margin: 0; font-size: 0.8rem; color: #475569; line-height: 1.5; }
	figcaption { padding: 0 1.1rem 1.1rem; font-size: 0.82rem; color: #64748b; line-height: 1.55; }
</style>
