<script>
	// @ts-nocheck
	/**
	 * Zuspiel-Visualisierung 3D — Zielfenster + Maximalhöhe = eindeutige Parabel.
	 *
	 * Die Kernaussage des Blogs: Ein Ziel alleine genügt nicht. Erst Ziel *und*
	 * Scheitelhöhe legen die Flugbahn fest — und damit auch das Timing. Genau
	 * diese Parabel visualisieren wir vor dem Kontakt (externer Fokus).
	 *
	 * Dazu die Korrekturschlaufe: Das tatsächliche Zuspiel weicht ab. Wer die
	 * Soll-Parabel im Kopf hat, sieht die Abweichung sofort und kann sie beim
	 * nächsten Ball korrigieren.
	 *
	 * Verwendung im Blog:
	 *   <SetTrajectory3D />
	 */

	import { onMount, onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import {
		BALL_R,
		parabolaViaApex, ballistic, trajectoryPoints,
		buildCourt, buildFigure, makeBox, fitBox, floorPolygon, clearGroup,
		createOrbit,
	} from './court3d.js';

	// ─── Zielfenster ─────────────────────────────────────────────────────────────
	const TARGETS = {
		aussen: { label: 'Aussen (Zone 4)', x: -3.3, y: 2.9, z: 0.75, w: 1.0, h: 0.7, d: 0.7 },
		rechts: { label: 'Rechts (Zone 2)', x:  3.3, y: 2.9, z: 0.75, w: 1.0, h: 0.7, d: 0.7 },
		pipe:   { label: 'Pipe (Zone 6)',   x:  0.0, y: 2.9, z: 2.60, w: 1.2, h: 0.7, d: 0.8 },
	};

	// Verschiedene Zuspielpositionen — die Parabel lässt sich von überall bauen.
	const SPOTS = {
		ideal:  { label: 'Zuspielposition',  x:  1.4, y: 2.30, z: 0.55 },
		feld:   { label: 'aus dem Feld',     x:  0.2, y: 2.10, z: 3.40 },
		hinten: { label: 'hinten rechts',    x:  3.3, y: 2.00, z: 5.60 },
		notfall:{ label: 'Notzuspiel tief',  x: -2.6, y: 1.10, z: 2.20 },
	};

	const CAMS = {
		zuspieler: { pos: { x: 2.8, y: 2.6, z: 4.6 },  look: { x: -1.6, y: 2.7, z: 0.6 }, label: 'Zuspieler' },
		iso:       { pos: { x: 8.0, y: 6.5, z: 11.0 }, look: { x: -0.5, y: 2.2, z: 1.4 }, label: 'Übersicht' },
		seite:     { pos: { x: 0.0, y: 3.2, z: 14.0 }, look: { x: 0.0, y: 2.8, z: 1.0 }, label: 'von hinten' },
		oben:      { pos: { x: 0.0, y: 15.0, z: 1.2 }, look: { x: 0.0, y: 0.0, z: 1.2 }, label: 'Draufsicht' },
	};

	// ─── State ───────────────────────────────────────────────────────────────────
	let canvas = $state(null);
	let camView = $state('iso');
	let zone = $state('aussen');
	let spot = $state('ideal');
	let apexY = $state(4.2);          // visualisierte Maximalhöhe in m
	let playing = $state(true);
	let t = $state(0);
	let showPlan = $state(true);      // Soll-Parabel (die Visualisierung)
	let showApex = $state(true);      // Scheitelpunkt + Höhenlinie
	let showReal = $state(true);      // tatsächliches Zuspiel
	let attempt = $state(0);          // Korrekturschlaufe: wievielter Versuch
	let seed = $state(3);

	let THREE = null;
	let renderer, scene, camera;
	let ball, planLine, planShadow, realLine, apexGroup, figGroup, winBox, deltaGroup;
	let raf = 0, lastTs = 0;

	const orbit = createOrbit();

	// ─── Soll: Ziel + Maximalhöhe → Parabel ──────────────────────────────────────
	let tgt = $derived(TARGETS[zone]);
	let from = $derived(SPOTS[spot]);

	let minApex = $derived(Math.max(tgt.y, from.y) + 0.35);
	let apexUsed = $derived(Math.max(apexY, minApex));

	let plan = $derived(parabolaViaApex(from, tgt, apexUsed));

	/** Horizontale Distanz Zuspieler → Zielfenster. */
	let dist = $derived(Math.hypot(tgt.x - from.x, tgt.z - from.z));

	let window3d = $derived({
		x0: tgt.x - tgt.w / 2, x1: tgt.x + tgt.w / 2,
		y0: tgt.y - tgt.h / 2, y1: tgt.y + tgt.h / 2,
		z0: tgt.z - tgt.d / 2, z1: tgt.z + tgt.d / 2,
	});

	// ─── Ist: das tatsächliche Zuspiel, mit Fehler ───────────────────────────────
	function rnd(n) {
		const x = Math.sin((seed + n) * 127.1) * 43758.5453;
		return (x - Math.floor(x)) * 2 - 1;      // −1 … 1
	}

	/** Mit jedem Versuch wird der Fehler kleiner — weil wir korrigieren. */
	let errScale = $derived(0.9 ** attempt);

	let real = $derived.by(() => {
		const land = {
			x: tgt.x + rnd(1) * 0.75 * errScale,
			y: tgt.y + rnd(2) * 0.45 * errScale,
			z: tgt.z + rnd(3) * 0.70 * errScale,
		};
		const apexReal = apexUsed + rnd(4) * 0.9 * errScale;
		const p = parabolaViaApex(from, land, Math.max(apexReal, Math.max(from.y, land.y) + 0.3));
		return { ...p, land };
	});

	/** Abweichung im Zielfenster — das direkte Feedback nach jedem Ball. */
	let delta = $derived.by(() => {
		const dx = real.land.x - tgt.x;
		const dy = real.land.y - tgt.y;
		const dz = real.land.z - tgt.z;
		return {
			dx, dy, dz,
			abs: Math.hypot(dx, dy, dz),
			dApex: real.apex.y - apexUsed,
			dT: real.T - plan.T,
			inWindow:
				Math.abs(dx) <= tgt.w / 2 && Math.abs(dy) <= tgt.h / 2 && Math.abs(dz) <= tgt.d / 2,
		};
	});

	/** Aus der Abweichung wird die Korrektur für den nächsten Ball. */
	let correction = $derived.by(() => {
		if (delta.inWindow) return 'Im Fenster — gleiche Flugbahn nochmals abrufen.';
		const parts = [];
		const towardNet = tgt.z < from.z;
		if (Math.abs(delta.dz) > 0.25)
			parts.push(delta.dz > 0 === towardNet ? 'zu kurz → weiter durchspielen' : 'zu lang → früher abbremsen');
		if (Math.abs(delta.dx) > 0.25)
			parts.push(delta.dx > 0 ? 'zu weit rechts → Schultern weiter links ausrichten' : 'zu weit links → Schultern weiter rechts ausrichten');
		if (Math.abs(delta.dApex) > 0.3)
			parts.push(delta.dApex > 0 ? 'Scheitel zu hoch → flacher spielen' : 'Scheitel zu tief → mehr Höhe geben');
		return parts.length ? parts.join(' · ') : 'knapp daneben — Flugbahn minim anpassen.';
	});

	let active = $derived(showReal ? real : plan);
	const PAUSE = 0.6;
	let tEnd = $derived(active.T + PAUSE);

	// ─── Szene ───────────────────────────────────────────────────────────────────
	function buildScene() {
		scene = new THREE.Scene();
		buildCourt(THREE, scene);

		figGroup = new THREE.Group();
		apexGroup = new THREE.Group();
		deltaGroup = new THREE.Group();
		scene.add(figGroup, apexGroup, deltaGroup);

		winBox = makeBox(THREE, 0x16a34a, 0.18);
		scene.add(winBox);

		ball = new THREE.Mesh(
			new THREE.SphereGeometry(BALL_R, 20, 16),
			new THREE.MeshLambertMaterial({ color: 0xfacc15 }),
		);
		scene.add(ball);

		planLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineDashedMaterial({ color: 0x16a34a, dashSize: 0.22, gapSize: 0.14 }),
		);
		realLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineBasicMaterial({ color: 0xf97316 }),
		);
		planShadow = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.35 }),
		);
		scene.add(planLine, realLine, planShadow);
	}

	function rebuild() {
		if (!THREE || !scene) return;

		fitBox(winBox, window3d);

		// Figuren: Zuspieler und ein Angreifer beim Zielfenster
		clearGroup(figGroup);
		figGroup.add(buildFigure(THREE, from.x, from.z, from.y, Math.PI, 0x1e293b));
		if (zone !== 'pipe')
			figGroup.add(buildFigure(THREE, tgt.x, tgt.z + 0.35, tgt.y + 0.1, Math.PI, 0x1d4ed8));
		else figGroup.add(buildFigure(THREE, tgt.x, tgt.z + 0.4, tgt.y + 0.1, Math.PI, 0x1d4ed8));

		// Soll-Parabel + Bodenschatten (hilft, die Tiefe einzuschätzen)
		const pts = trajectoryPoints(THREE, from, plan.v, plan.T);
		planLine.geometry.dispose();
		planLine.geometry = new THREE.BufferGeometry().setFromPoints(pts);
		planLine.computeLineDistances();
		planLine.visible = showPlan;

		planShadow.geometry.dispose();
		planShadow.geometry = new THREE.BufferGeometry().setFromPoints(
			pts.map((p) => new THREE.Vector3(p.x, 0.04, p.z)),
		);
		planShadow.visible = showPlan;

		// Ist-Flugbahn
		const rpts = trajectoryPoints(THREE, from, real.v, real.T);
		realLine.geometry.dispose();
		realLine.geometry = new THREE.BufferGeometry().setFromPoints(rpts);
		realLine.visible = showReal;

		// Scheitelpunkt: Marker + Lot auf den Boden
		clearGroup(apexGroup);
		apexGroup.visible = showApex;
		if (showApex) {
			const m = new THREE.Mesh(
				new THREE.SphereGeometry(0.1, 14, 10),
				new THREE.MeshBasicMaterial({ color: 0x16a34a }),
			);
			m.position.set(plan.apex.x, plan.apex.y, plan.apex.z);
			apexGroup.add(m);
			const lot = new THREE.Line(
				new THREE.BufferGeometry().setFromPoints([
					new THREE.Vector3(plan.apex.x, 0.03, plan.apex.z),
					new THREE.Vector3(plan.apex.x, plan.apex.y, plan.apex.z),
				]),
				new THREE.LineDashedMaterial({ color: 0x16a34a, dashSize: 0.16, gapSize: 0.12 }),
			);
			lot.computeLineDistances();
			apexGroup.add(lot);
			apexGroup.add(
				floorPolygon(
					THREE,
					[
						{ x: plan.apex.x - 0.18, z: plan.apex.z - 0.18 },
						{ x: plan.apex.x + 0.18, z: plan.apex.z - 0.18 },
						{ x: plan.apex.x + 0.18, z: plan.apex.z + 0.18 },
						{ x: plan.apex.x - 0.18, z: plan.apex.z + 0.18 },
					],
					0x16a34a,
					0.5,
					0.045,
				),
			);
		}

		// Abweichung im Zielfenster sichtbar machen
		clearGroup(deltaGroup);
		deltaGroup.visible = showReal;
		if (showReal) {
			const l = new THREE.Line(
				new THREE.BufferGeometry().setFromPoints([
					new THREE.Vector3(tgt.x, tgt.y, tgt.z),
					new THREE.Vector3(real.land.x, real.land.y, real.land.z),
				]),
				new THREE.LineBasicMaterial({ color: delta.inWindow ? 0x16a34a : 0xdc2626 }),
			);
			deltaGroup.add(l);
			const m = new THREE.Mesh(
				new THREE.SphereGeometry(0.09, 12, 10),
				new THREE.MeshBasicMaterial({ color: delta.inWindow ? 0x16a34a : 0xdc2626 }),
			);
			m.position.set(real.land.x, real.land.y, real.land.z);
			deltaGroup.add(m);
		}
	}

	// ─── Loop ────────────────────────────────────────────────────────────────────
	function tick(ts) {
		raf = requestAnimationFrame(tick);
		const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0;
		lastTs = ts;

		if (playing) {
			t += dt * 0.75;
			if (t > tEnd) t = 0;
		}
		const tt = Math.min(t, active.T);
		const p = ballistic(from, active.v, tt);
		ball.position.set(p.x, Math.max(p.y, BALL_R), p.z);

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

	function nextBall() {
		seed = Math.floor(Math.random() * 1e6);
		attempt += 1;
		t = 0;
	}

	function reset() {
		attempt = 0;
		seed = Math.floor(Math.random() * 1e6);
		t = 0;
	}

	onMount(async () => {
		THREE = await import('three');
		renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
		renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
		camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 120);
		orbit.applyCam(CAMS[camView]);
		orbit.snap();
		buildScene();
		rebuild();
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
		const _ = [zone, spot, apexUsed, showPlan, showApex, showReal, real, delta];
		rebuild();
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
			<span><i style="background:#16a34a"></i>Zielfenster + Soll-Parabel</span>
			<span><i style="background:#f97316"></i>tatsächliches Zuspiel</span>
			<span><i style="background:#dc2626"></i>Abweichung</span>
		</div>

		<div class="badge" class:good={delta.inWindow}>
			{#if !showReal}
				Visualisierung: Ziel + Maximalhöhe = eine einzige Flugbahn
			{:else if delta.inWindow}
				Im Fenster · Flugzeit {real.T.toFixed(2)} s
			{:else}
				Abweichung {delta.abs.toFixed(2)} m · Timing {delta.dT >= 0 ? '+' : ''}{delta.dT.toFixed(2)} s
			{/if}
		</div>
	</div>

	<div class="controls">
		<div class="row">
			<button class="btn" onclick={() => (playing = !playing)}>{playing ? 'Pause' : 'Abspielen'}</button>
			<label class="sel">
				Ziel
				<select bind:value={zone}>
					{#each Object.entries(TARGETS) as [key, v]}<option value={key}>{v.label}</option>{/each}
				</select>
			</label>
			<label class="sel">
				Von
				<select bind:value={spot}>
					{#each Object.entries(SPOTS) as [key, v]}<option value={key}>{v.label}</option>{/each}
				</select>
			</label>
		</div>

		<div class="row">
			<label class="slider">
				Maximalhöhe
				<input type="range" min="2.8" max="6.5" step="0.1" bind:value={apexY} />
				<span class="val">{apexUsed.toFixed(1)} m</span>
			</label>
		</div>

		<div class="row">
			<label class="toggle"><input type="checkbox" bind:checked={showPlan} /> Soll-Parabel</label>
			<label class="toggle"><input type="checkbox" bind:checked={showApex} /> Scheitelpunkt</label>
			<label class="toggle"><input type="checkbox" bind:checked={showReal} /> Ist-Zuspiel</label>
		</div>

		<div class="stats">
			<div><span class="k">Distanz</span><span class="v">{dist.toFixed(2)} m</span></div>
			<div><span class="k">Flugzeit Soll</span><span class="v">{plan.T.toFixed(2)} s</span></div>
			<div><span class="k">Steigzeit</span><span class="v">{plan.tUp.toFixed(2)} s</span></div>
			<div><span class="k">Abweichung</span><span class="v">{showReal ? `${delta.abs.toFixed(2)} m` : '—'}</span></div>
		</div>

		{#if showReal}
			<div class="correction">
				<div class="row tight">
					<span class="tag">Korrektur</span>
					<span>{correction}</span>
				</div>
				<div class="row tight">
					<button class="btn" onclick={nextBall}>Nächster Ball (korrigiert)</button>
					<button class="btn ghost" onclick={reset}>Zurücksetzen</button>
					<span class="muted">Versuch {attempt + 1}</span>
				</div>
			</div>
		{/if}

		<p class="note">
			Ändere die Maximalhöhe: Das Ziel bleibt gleich, die Flugbahn und damit die
			Flugzeit ändern sich komplett. Darum braucht es beides — Ziel <em>und</em>
			Scheitelhöhe. Erst dann ist die Parabel eindeutig, und erst dann kann der
			Angreifer im passenden Timing anlaufen. Wechsle die Zuspielposition: Die
			Parabel lässt sich von jedem Punkt im Feld genau gleich konstruieren.
		</p>
	</div>

	<figcaption>
		Grün: das visualisierte Zielfenster und die geplante Flugbahn. Orange: das
		Zuspiel, wie es tatsächlich geflogen ist. Die rote Linie ist die Abweichung —
		das Feedback, aus dem die Korrektur für den nächsten Ball entsteht.
	</figcaption>
</figure>

<style>
	.viz {
		width: 100%;
		max-width: 820px;
		margin: 2rem auto;
		background: #f8fafc;
		border: 1px solid #e2e8f0;
		border-radius: 12px;
		overflow: hidden;
		box-shadow: 0 2px 12px rgba(0, 0, 0, 0.08);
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
	.cam-btn.active { background: #16a34a; color: #fff; border-color: #15803d; }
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
	.badge.good { background: #16a34a; color: #fff; border-color: #15803d; }

	.controls { padding: 0.9rem 1.1rem 1.1rem; display: flex; flex-direction: column; gap: 0.7rem; }
	.row { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
	.row.tight { gap: 0.45rem; }
	.btn {
		padding: 0.35rem 0.9rem; font-size: 0.8rem; font-weight: 600; border-radius: 6px;
		border: 1px solid #15803d; background: #16a34a; color: #fff; cursor: pointer;
	}
	.btn.ghost { background: #fff; color: #475569; border-color: #cbd5e1; }
	.toggle, .sel, .slider { font-size: 0.78rem; color: #475569; display: flex; align-items: center; gap: 0.35rem; }
	.slider input { width: 180px; }
	.val { font-weight: 700; color: #1e293b; font-variant-numeric: tabular-nums; }
	select { font-size: 0.78rem; padding: 0.2rem 0.3rem; border: 1px solid #cbd5e1; border-radius: 5px; background: #fff; }

	.stats {
		display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
		gap: 0.5rem; border-top: 1px solid #e2e8f0; padding-top: 0.7rem;
	}
	.stats div { display: flex; flex-direction: column; }
	.k { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; }
	.v { font-size: 0.92rem; font-weight: 700; color: #1e293b; font-variant-numeric: tabular-nums; }

	.correction {
		display: flex; flex-direction: column; gap: 0.45rem;
		background: #fff7ed; border: 1px solid #fed7aa; border-radius: 8px; padding: 0.6rem 0.7rem;
		font-size: 0.8rem; color: #7c2d12;
	}
	.tag {
		font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;
		background: #f97316; color: #fff; border-radius: 4px; padding: 1px 6px;
	}
	.muted { font-size: 0.75rem; color: #94a3b8; }
	.note { margin: 0; font-size: 0.8rem; color: #475569; line-height: 1.5; }
	figcaption { padding: 0 1.1rem 1.1rem; font-size: 0.82rem; color: #64748b; line-height: 1.55; }
</style>
