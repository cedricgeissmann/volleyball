<script>
	// @ts-nocheck
	/**
	 * Service-Visualisierung 3D — die ganze Kette, rückwärts gedacht.
	 *
	 *   1. Ziel festlegen
	 *   2. Flugbahn vom Ziel zurück zum Schlagpunkt rechnen
	 *   3. Orientierungspunkt über der Netzebene setzen
	 *   4. Schlagfenster konstruieren und den Treffpunkt darin wählen
	 *   5. Ball genau in dieses Fenster werfen
	 *   6. durchschlagen — zuerst zum Orientierungspunkt, dann flattern lassen
	 *
	 * Beim Service haben wir Zeit. Darum bauen wir diese Kette vor *jedem*
	 * Aufschlag neu auf — und sehen danach sofort, wo wir korrigieren müssen.
	 *
	 * Verwendung im Blog:
	 *   <ServicePlan3D />
	 */

	import { onMount, onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import {
		G, BALL_R, NET_H,
		velocityFor, ballistic, parabolaViaApex,
		buildCourt, buildFigure, makeBox, fitBox, floorRing, clearGroup,
		createOrbit,
	} from './court3d.js';

	// Aufschlagposition (hinter der Grundlinie, Z > 9)
	const SERVE_X = 1.6;
	const SERVE_Z = 9.9;
	const WIN = { w: 0.9, d: 0.7, y0: 2.05, y1: 2.60 };   // Schlagfenster
	const HAND = { x: SERVE_X - 0.35, y: 1.35, z: SERVE_Z + 0.1 };  // Wurfhand

	const TARGETS = {
		korridor: { label: 'Korridor (zwischen 1 und 6)', x: 2.0, z: -5.6 },
		kurz:     { label: 'kurz hinter dem Netz',        x: -0.6, z: -2.1 },
		tief1:    { label: 'tief Position 1',             x: 3.2, z: -8.2 },
		tief5:    { label: 'tief Position 5',             x: -3.2, z: -8.2 },
	};

	const CAMS = {
		service: { pos: { x: 1.6, y: 2.6, z: 14.5 },  look: { x: 0.4, y: 2.2, z: 2.0 }, label: 'Aufschlag' },
		iso:     { pos: { x: 9.5, y: 7.0, z: 13.0 },  look: { x: 0.0, y: 1.8, z: 1.0 }, label: 'Übersicht' },
		seite:   { pos: { x: 16.0, y: 3.4, z: 2.0 },  look: { x: 0.0, y: 2.2, z: 1.0 }, label: 'Seite' },
		oben:    { pos: { x: 0.0, y: 17.0, z: 1.0 },  look: { x: 0.0, y: 0.0, z: 1.0 }, label: 'Draufsicht' },
	};

	const STEPS = [
		{ end: 1.0, label: '1 · Ziel' },
		{ end: 2.3, label: '2 · Flugbahn rückwärts rechnen' },
		{ end: 3.1, label: '3 · Orientierungspunkt über dem Netz' },
		{ end: 4.1, label: '4 · Schlagfenster + Treffpunkt' },
		{ end: 5.0, label: '5 · Ball ins Fenster werfen' },
		{ end: 99,  label: '6 · durchschlagen' },
	];

	// ─── State ───────────────────────────────────────────────────────────────────
	let canvas = $state(null);
	let camView = $state('iso');
	let playing = $state(true);
	let t = $state(0);
	let zone = $state('korridor');
	let launchAngle = $state(18);    // Abflugwinkel in Grad: klein = flach & schnell
	let hitY = $state(2.42);         // Treffpunkt im Schlagfenster
	let showWindow = $state(true);
	let showPlan = $state(true);

	let THREE = null;
	let renderer, scene, camera;
	let ball, planLine, throwLine, winBox, netMark, landRing, figGroup, markGroup;
	let raf = 0, lastTs = 0;

	const orbit = createOrbit();

	// ─── Kette: Ziel → Flugbahn → Orientierungspunkt → Schlagfenster ─────────────
	let tgt = $derived(TARGETS[zone]);
	let land = $derived({ x: tgt.x, y: BALL_R, z: tgt.z });

	/** Treffpunkt im Schlagfenster. */
	let hit = $derived({ x: SERVE_X, y: hitY, z: SERVE_Z - 0.1 });

	let win3d = $derived({
		x0: hit.x - WIN.w / 2, x1: hit.x + WIN.w / 2,
		y0: WIN.y0, y1: WIN.y1,
		z0: hit.z - WIN.d / 2, z1: hit.z + WIN.d / 2,
	});

	/**
	 * Aus Ziel und Abflugwinkel folgt alles Übrige: Tempo, Flugzeit, Flugbahn.
	 * Für den Abwurfwinkel θ und die Horizontaldistanz d gilt
	 *   v² = g·d² / (2·cos²θ·(Δh + d·tanθ))
	 */
	let shot = $derived.by(() => {
		const dx = land.x - hit.x;
		const dz = land.z - hit.z;
		const d = Math.hypot(dx, dz);
		const th = (launchAngle * Math.PI) / 180;
		const c = Math.cos(th);
		const denom = 2 * c * c * (hit.y - land.y + d * Math.tan(th));
		if (denom <= 0) return null;
		const sp = Math.sqrt((G * d * d) / denom);
		const T = d / (sp * c);
		return {
			T, speed: sp,
			v: { x: (sp * c * dx) / d, y: sp * Math.sin(th), z: (sp * c * dz) / d },
		};
	});

	let v = $derived(shot ? shot.v : velocityFor(hit, land, 1.2));
	let flightT = $derived(shot ? shot.T : 1.2);

	/** Orientierungspunkt: wo die Flugbahn die Netzebene schneidet. */
	let netPoint = $derived.by(() => {
		const tn = (0 - hit.z) / v.z;
		const p = ballistic(hit, v, tn);
		return { ...p, t: tn, clearance: p.y - NET_H };
	});

	/** Tempo beim Netz — je langsamer, desto mehr kann der Ball abstürzen. */
	let speedAtNet = $derived.by(() => {
		const tn = netPoint.t;
		return Math.hypot(v.x, v.y - G * tn, v.z);
	});

	/**
	 * Flatterpotenzial: flacher Abflug und wenig Luft über dem Netz. Dann verliert
	 * der Ball genau dort sein Tempo — und kann abstürzen.
	 */
	let flutter = $derived(
		Math.max(0, Math.min(1, 1 - netPoint.clearance / 0.8)) *
			Math.max(0, Math.min(1, (24 - launchAngle) / 16)),
	);

	let valid = $derived(
		!!shot && netPoint.clearance > 0.02 && netPoint.t > 0 && netPoint.t < flightT,
	);

	let hintPlan = $derived.by(() => {
		if (!valid)
			return 'Flugbahn geht ins Netz — steiler abspielen oder den Ball höher im Fenster treffen.';
		if (launchAngle > 26)
			return `Abflugwinkel ${launchAngle.toFixed(0)}° — zu steil. Der Ball kann nur noch seitlich flattern, ein Absturzservice ist nicht mehr möglich.`;
		if (netPoint.clearance > 0.9)
			return `${(netPoint.clearance * 100).toFixed(0)} cm über dem Netz — sicher, aber der Ball hat zu viel Zeit. Flacher spielen.`;
		return `${(netPoint.clearance * 100).toFixed(0)} cm über dem Netz bei ${launchAngle.toFixed(0)}° — flach genug für einen Absturzservice.`;
	});

	let hintThrow = $derived(
		hitY < 2.2
			? 'Wurf zu tief im Fenster: schnellerer Arm nötig und den Ball etwas mehr nach oben spielen.'
			: hitY > 2.52
				? 'Wurf hoch im Fenster: du kannst flacher durchschlagen — ideal für den Absturzservice.'
				: 'Treffpunkt sauber in der Fenstermitte — Arm kann in gewohntem Tempo durchziehen.',
	);

	// ─── Wurf ────────────────────────────────────────────────────────────────────
	let toss = $derived(parabolaViaApex(HAND, hit, hitY + 0.45));

	// ─── Zeitachse ───────────────────────────────────────────────────────────────
	let tHit = $derived(STEPS[4].end);
	let tEnd = $derived(tHit + flightT + 0.7);
	let step = $derived.by(() => {
		let i = 0;
		STEPS.forEach((s, k) => { if (t >= (k === 0 ? 0 : STEPS[k - 1].end)) i = k; });
		return i;
	});

	/** Flatter-Versatz nach dem Netz — nur Darstellung, nicht berechenbar. */
	function flutterOffset(ta) {
		if (ta < netPoint.t) return { dx: 0, dy: 0 };
		const f = (ta - netPoint.t) / Math.max(0.05, flightT - netPoint.t);
		return {
			dx: Math.sin(f * 7) * 0.35 * flutter,
			dy: -1.2 * flutter * f * f,
		};
	}

	// ─── Szene ───────────────────────────────────────────────────────────────────
	function buildScene() {
		scene = new THREE.Scene();
		buildCourt(THREE, scene);

		figGroup = new THREE.Group();
		markGroup = new THREE.Group();
		scene.add(figGroup, markGroup);

		winBox = makeBox(THREE, 0x7c3aed, 0.16);
		scene.add(winBox);

		landRing = floorRing(THREE, 0x16a34a, 0.3, 0.42);
		scene.add(landRing);

		netMark = new THREE.Mesh(
			new THREE.SphereGeometry(0.13, 16, 12),
			new THREE.MeshBasicMaterial({ color: 0x0ea5e9 }),
		);
		scene.add(netMark);

		ball = new THREE.Mesh(
			new THREE.SphereGeometry(BALL_R, 20, 16),
			new THREE.MeshLambertMaterial({ color: 0xfacc15 }),
		);
		scene.add(ball);

		planLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineDashedMaterial({ color: 0x0f172a, dashSize: 0.22, gapSize: 0.14 }),
		);
		throwLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineBasicMaterial({ color: 0xf59e0b }),
		);
		scene.add(planLine, throwLine);

		// Annahmespieler auf der Gegenseite
		figGroup.add(buildFigure(THREE, 2.6, -6.0, 1.2, 0, 0x64748b));
		figGroup.add(buildFigure(THREE, -0.4, -6.4, 1.2, 0, 0x64748b));
		figGroup.add(buildFigure(THREE, -3.0, -5.6, 1.2, 0, 0x64748b));
	}

	/** Flugbahn rückwärts aufbauen: vom Ziel zum Schlagpunkt. */
	function planPoints(progress) {
		const pts = [];
		const n = 70;
		const from = Math.max(0, Math.floor(n * (1 - progress)));
		for (let i = n; i >= from; i--) {
			const ta = (i / n) * flightT;
			const p = ballistic(hit, v, ta);
			const o = flutterOffset(ta);
			pts.push(new THREE.Vector3(p.x + o.dx, Math.max(p.y + o.dy, BALL_R), p.z));
		}
		return pts;
	}

	let sig = '';

	function rebuild(force = false) {
		if (!THREE || !scene) return;
		// Nur neu bauen, wenn sich wirklich etwas geändert hat (Schritt 1 animiert).
		const s = [step, zone, launchAngle, hitY, showWindow, showPlan, step === 1 ? t.toFixed(2) : 0].join('|');
		if (!force && s === sig) return;
		sig = s;

		fitBox(winBox, win3d);
		winBox.visible = showWindow && step >= 3;

		landRing.position.set(land.x, 0.05, land.z);
		landRing.material.color.set(valid ? 0x16a34a : 0xdc2626);

		netMark.position.set(netPoint.x, Math.max(netPoint.y, NET_H), netPoint.z);
		netMark.visible = step >= 2 && valid;

		// Rückwärts-Konstruktion der Flugbahn
		const prog =
			step < 1 ? 0 : step === 1 ? Math.min(1, (t - STEPS[0].end) / (STEPS[1].end - STEPS[0].end)) : 1;
		planLine.geometry.dispose();
		planLine.geometry = new THREE.BufferGeometry().setFromPoints(planPoints(prog));
		planLine.computeLineDistances();
		planLine.visible = showPlan && step >= 1;

		// Wurfbahn
		const tp = [];
		for (let s = 0; s <= toss.T + 1e-6; s += 0.02) {
			const p = ballistic(HAND, toss.v, s);
			tp.push(new THREE.Vector3(p.x, p.y, p.z));
		}
		throwLine.geometry.dispose();
		throwLine.geometry = new THREE.BufferGeometry().setFromPoints(tp);
		throwLine.visible = step >= 4;

		// Treffpunkt im Fenster + Aufschlagspieler
		clearGroup(markGroup);
		if (step >= 3) {
			const m = new THREE.Mesh(
				new THREE.SphereGeometry(0.1, 14, 10),
				new THREE.MeshBasicMaterial({ color: 0x7c3aed }),
			);
			m.position.set(hit.x, hit.y, hit.z);
			markGroup.add(m);
		}
		markGroup.add(buildFigure(THREE, SERVE_X, SERVE_Z + 0.5, 2.15, Math.PI, 0x1e293b));
	}

	// ─── Loop ────────────────────────────────────────────────────────────────────
	function tick(ts) {
		raf = requestAnimationFrame(tick);
		const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0;
		lastTs = ts;

		if (playing) {
			t += dt * 0.9;
			if (t > tEnd) t = 0;
		}

		// Ball: liegt in der Hand, wird geworfen, dann geschlagen
		let p;
		if (t < STEPS[3].end) p = { ...HAND };
		else if (t < tHit) {
			const ta = Math.min(t - STEPS[3].end, toss.T);
			p = ballistic(HAND, toss.v, ta);
		} else {
			const ta = Math.min(t - tHit, flightT);
			const q = ballistic(hit, v, ta);
			const o = flutterOffset(ta);
			p = { x: q.x + o.dx, y: q.y + o.dy, z: q.z };
		}
		ball.position.set(p.x, Math.max(p.y, BALL_R), p.z);

		rebuild();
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
		camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 140);
		orbit.applyCam(CAMS[camView]);
		orbit.snap();
		buildScene();
		rebuild(true);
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
			<span><i style="background:#16a34a"></i>Ziel</span>
			<span><i style="background:#0f172a"></i>geplante Flugbahn</span>
			<span><i style="background:#0ea5e9"></i>Orientierungspunkt</span>
			<span><i style="background:#7c3aed"></i>Schlagfenster</span>
			<span><i style="background:#f59e0b"></i>Wurf</span>
		</div>

		<div class="badge" class:bad={!valid}>{STEPS[step].label}</div>
	</div>

	<div class="controls">
		<div class="phases">
			{#each STEPS as s, i}
				<span class="phase" class:on={step === i}>{s.label}</span>
			{/each}
		</div>

		<div class="row">
			<button class="btn" onclick={() => (playing = !playing)}>{playing ? 'Pause' : 'Abspielen'}</button>
			<button class="btn ghost" onclick={() => (t = 0)}>Von vorne</button>
			<label class="sel">
				Ziel
				<select bind:value={zone}>
					{#each Object.entries(TARGETS) as [key, val]}<option value={key}>{val.label}</option>{/each}
				</select>
			</label>
		</div>

		<div class="row">
			<label class="slider">
				Abflugwinkel (flach ↔ steil)
				<input type="range" min="4" max="38" step="1" bind:value={launchAngle} />
				<span class="val">{launchAngle}°</span>
			</label>
			<label class="slider">
				Treffpunkt im Fenster
				<input type="range" min="2.08" max="2.58" step="0.02" bind:value={hitY} />
				<span class="val">{hitY.toFixed(2)} m</span>
			</label>
		</div>

		<div class="row">
			<label class="toggle"><input type="checkbox" bind:checked={showWindow} /> Schlagfenster</label>
			<label class="toggle"><input type="checkbox" bind:checked={showPlan} /> geplante Flugbahn</label>
		</div>

		<div class="stats">
			<div><span class="k">über dem Netz</span><span class="v">{(netPoint.clearance * 100).toFixed(0)} cm</span></div>
			<div><span class="k">Flugzeit</span><span class="v">{flightT.toFixed(2)} s</span></div>
			<div><span class="k">Tempo am Netz</span><span class="v">{speedAtNet.toFixed(1)} m/s</span></div>
			<div><span class="k">Flatterpotenzial</span><span class="v">{(flutter * 100).toFixed(0)} %</span></div>
		</div>

		<div class="correction">
			<div class="row tight"><span class="tag">Flugbahn</span><span>{hintPlan}</span></div>
			<div class="row tight"><span class="tag">Wurf</span><span>{hintThrow}</span></div>
		</div>

		<p class="note">
			Die ganze Kette entsteht rückwärts: zuerst das Ziel, dann die Flugbahn
			dorthin, daraus der Orientierungspunkt über dem Netz, und erst zuletzt das
			Schlagfenster mit dem Treffpunkt. Genau in dieses Fenster werfen wir den
			Ball. Wer steil abspielt, bekommt zwar Sicherheit — aber nur noch seitliches
			Flattern statt eines Absturzservices.
		</p>
	</div>

	<figcaption>
		Beim Service haben wir Zeit für die volle Visualisierung. Die blaue Kugel ist
		der Orientierungspunkt über der Netzkante: Dorthin spielen wir — der Rest der
		Flugbahn gehört dem Flatterverhalten des Balls, und das können wir ohnehin
		nicht steuern.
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
	.cam-btn.active { background: #7c3aed; color: #fff; border-color: #6d28d9; }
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
	.badge.bad { background: #dc2626; color: #fff; border-color: #b91c1c; }

	.controls { padding: 0.9rem 1.1rem 1.1rem; display: flex; flex-direction: column; gap: 0.7rem; }
	.phases { display: flex; gap: 0.35rem; flex-wrap: wrap; }
	.phase { font-size: 0.7rem; padding: 2px 8px; border-radius: 20px; background: #e2e8f0; color: #64748b; }
	.phase.on { background: #7c3aed; color: #fff; }
	.row { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
	.row.tight { gap: 0.45rem; align-items: flex-start; }
	.btn {
		padding: 0.35rem 0.9rem; font-size: 0.8rem; font-weight: 600; border-radius: 6px;
		border: 1px solid #6d28d9; background: #7c3aed; color: #fff; cursor: pointer;
	}
	.btn.ghost { background: #fff; color: #475569; border-color: #cbd5e1; }
	.toggle, .sel, .slider { font-size: 0.78rem; color: #475569; display: flex; align-items: center; gap: 0.35rem; }
	.slider input { width: 150px; }
	.val { font-weight: 700; color: #1e293b; font-variant-numeric: tabular-nums; }
	select { font-size: 0.78rem; padding: 0.2rem 0.3rem; border: 1px solid #cbd5e1; border-radius: 5px; background: #fff; }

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
		background: #f97316; color: #fff; border-radius: 4px; padding: 1px 6px; white-space: nowrap;
	}
	.note { margin: 0; font-size: 0.8rem; color: #475569; line-height: 1.5; }
	figcaption { padding: 0 1.1rem 1.1rem; font-size: 0.82rem; color: #64748b; line-height: 1.55; }
</style>
