<script>
	// @ts-nocheck
	/**
	 * Annahme-Visualisierung 3D — Kontaktzone auf der Flugbahn und Spielbrett.
	 *
	 * Die Kontaktzone liegt nicht um den Spieler herum, sondern *auf der Flugbahn*:
	 * ein Schlauch um die Parabel, der die Unsicherheit von Flugbahn und Vorhersage
	 * zeigt. Jeder Spieler beansprucht ein Stück dieses Schlauchs — der linke
	 * Spieler das vordere, der rechte das hintere.
	 *
	 * Ohne Absprache überlappen sich diese Abschnitte: Konfliktzone, beide zögern.
	 * Mit abgesprochener Verschieberichtung gibt es eine klare Trennfläche quer zur
	 * Flugbahn, jeder Abschnitt gehört genau einem Spieler, und das Spielbrett kann
	 * ausgestreckt bleiben.
	 *
	 * Verwendung im Blog:
	 *   <ReceptionZone3D />
	 */

	import { onMount, onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import {
		G, BALL_R,
		velocityFor, ballistic, trajectoryPoints,
		buildCourt, buildFigure, floorRing, clearGroup,
		createOrbit,
	} from './court3d.js';

	const SERVE = { x: 1.2, y: 2.45, z: -9.4 };     // Aufschlagpunkt
	const SETTER_TARGET = { x: 1.3, y: 2.60, z: 1.0 };  // Zuspielziel (Zone 2/3)
	const SERVE_T = 1.15;                            // Flugzeit des Aufschlags
	const PASS_T = 1.10;                             // Flugzeit der Annahme
	const ZONE_R = 0.75;                             // Radius des Unsicherheits-Schlauchs
	const ZONE_HALF = 1.2;                           // halbe Länge eines Abschnitts (in z)
	const CONTACT_Y = 0.95;                          // Kontakthöhe
	const Y_MIN = 0.35;                              // tiefster Punkt, den die Zone zeigt
	// Mitte der beanspruchten Abschnitte auf der Flugbahn
	const Z_SEP = [4.1, 6.5];                        // mit Absprache: berühren sich bei 5.3
	const Z_OVL = [4.8, 5.9];                        // ohne Absprache: Überlappung
	const BASE_X = [-2.1, 2.1];                      // seitliche Grundposition der beiden

	const CAMS = {
		annahme: { pos: { x: 0.4, y: 2.4, z: 9.6 },   look: { x: 0.0, y: 1.3, z: 4.4 }, label: 'Annahme' },
		iso:     { pos: { x: 8.5, y: 6.5, z: 12.5 },  look: { x: 0.0, y: 1.2, z: 3.4 }, label: 'Übersicht' },
		oben:    { pos: { x: 0.0, y: 14.0, z: 4.6 },  look: { x: 0.0, y: 0.0, z: 4.6 }, label: 'Draufsicht' },
		seite:   { pos: { x: 13.0, y: 3.0, z: 4.6 },  look: { x: 0.0, y: 1.4, z: 4.6 }, label: 'Seite' },
	};

	// ─── State ───────────────────────────────────────────────────────────────────
	let canvas = $state(null);
	let camView = $state('iso');
	let playing = $state(true);
	let t = $state(0);
	let twoPlayers = $state(true);
	let agree = $state('keine');          // 'keine' | 'vorne' | 'hinten'
	let showZones = $state(true);
	let showBoard = $state(true);         // Spielbrett als Ebene
	let targetX = $state(0.1);            // wohin der Aufschlag geht
	let targetZ = $state(5.4);

	let THREE = null;
	let renderer, scene, camera;
	let ball, serveLine, passLine, zoneGroup, figGroup, boardGroup, markGroup;
	let raf = 0, lastTs = 0;

	const orbit = createOrbit();

	// ─── Flugbahn ───────────────────────────────────────────────────────────────
	let contact = $derived({ x: targetX, y: CONTACT_Y, z: targetZ });
	let serveV = $derived(velocityFor(SERVE, contact, SERVE_T));
	let passV = $derived(velocityFor(contact, SETTER_TARGET, PASS_T));

	/** Punkt der Aufschlagparabel auf einer bestimmten Tiefe z. */
	function pointAtZ(z) {
		const t = (z - SERVE.z) / (serveV.z || 1e-6);
		const p = ballistic(SERVE, serveV, t);
		return { x: p.x, y: Math.max(p.y, Y_MIN), z };
	}

	// ─── Zonen auf der Flugbahn ─────────────────────────────────────────────────
	let shift = $derived(agree === 'vorne' ? -0.5 : agree === 'hinten' ? 0.5 : 0);

	/**
	 * Jeder Spieler beansprucht einen Abschnitt der Flugbahn (Tiefenbereich z).
	 * Links = vorne (früherer Kontakt), rechts = hinten (späterer Kontakt).
	 */
	let zones = $derived.by(() => {
		if (!twoPlayers) {
			const c = 5.3 + shift;
			return [{ c, z0: c - 1.6, z1: c + 1.6 }];
		}
		return (agree === 'keine' ? Z_OVL : Z_SEP).map((c0) => {
			const c = c0 + shift;
			return { c, z0: c - ZONE_HALF, z1: c + ZONE_HALF };
		});
	});

	/** Trennfläche quer zur Flugbahn — gibt es nur mit Absprache. */
	let divider = $derived(
		twoPlayers && agree !== 'keine' ? (zones[0].z1 + zones[1].z0) / 2 : null,
	);

	/** Überlappende Abschnitte = Konfliktzone auf der Flugbahn. */
	let overlapRange = $derived.by(() => {
		if (!twoPlayers) return null;
		const z0 = Math.max(zones[0].z0, zones[1].z0);
		const z1 = Math.min(zones[0].z1, zones[1].z1);
		return z1 - z0 > 0.05 ? { z0, z1 } : null;
	});
	let overlap = $derived(overlapRange !== null);

	function inZone(zn, z, pad = 0) {
		return z >= zn.z0 - pad && z <= zn.z1 + pad;
	}

	let conflict = $derived(
		overlap && contact.z >= overlapRange.z0 && contact.z <= overlapRange.z1,
	);

	let owner = $derived.by(() => {
		if (!twoPlayers) return 0;
		if (divider !== null) return contact.z < divider ? 0 : 1;
		return Math.abs(contact.z - zones[0].c) <= Math.abs(contact.z - zones[1].c) ? 0 : 1;
	});

	let reachable = $derived(zones.some((zn) => inZone(zn, contact.z, 0.15)));

	/** Standpositionen: seitlich versetzt, in der Tiefe bei der eigenen Zone. */
	let stands = $derived(
		twoPlayers
			? zones.map((zn, i) => ({ x: BASE_X[i], z: zn.c }))
			: [{ x: 0, z: zones[0].c }],
	);


	/** Spielbrett: Winkelhalbierende zwischen ankommendem und abgehendem Ball. */
	let board = $derived.by(() => {
		const inDir = ballistic(SERVE, serveV, SERVE_T);
		const vin = { x: serveV.x, y: serveV.y - G * SERVE_T, z: serveV.z };
		const li = Math.hypot(vin.x, vin.y, vin.z) || 1;
		const vout = { x: passV.x, y: passV.y, z: passV.z };
		const lo = Math.hypot(vout.x, vout.y, vout.z) || 1;
		// Normale des Spielbretts = Halbierende zwischen −ein und aus
		const n = {
			x: -vin.x / li + vout.x / lo,
			y: -vin.y / li + vout.y / lo,
			z: -vin.z / li + vout.z / lo,
		};
		const ln = Math.hypot(n.x, n.y, n.z) || 1;
		const nn = { x: n.x / ln, y: n.y / ln, z: n.z / ln };
		// Neigung gegenüber der Waagrechten
		const tilt = (Math.acos(Math.max(-1, Math.min(1, nn.y))) * 180) / Math.PI;
		void inDir;
		return { n: nn, tilt };
	});

	let boardHint = $derived.by(() => {
		if (!reachable) return 'Kontakt liegt ausserhalb beider Zonen — Zone auf der Flugbahn verschieben, nicht hechten.';
		if (conflict) return 'Konfliktzone auf der Flugbahn: Verschieberichtung absprechen, dann gehört jeder Abschnitt genau einem Spieler.';
		if (board.tilt > 42) return `Spielbrett stark aufgestellt (${board.tilt.toFixed(0)}°) — Ball kommt flach, Brett mehr nach oben drehen.`;
		if (board.tilt < 22) return `Spielbrett fast flach (${board.tilt.toFixed(0)}°) — Ball fällt steil, Brett ruhig halten und nur ausrichten.`;
		return `Spielbrett bei ${board.tilt.toFixed(0)}° — Zone und Ausrichtung passen, Arme können gestreckt bleiben.`;
	});

	const PAUSE = 0.5;
	let tEnd = $derived(SERVE_T + PASS_T + PAUSE);

	// ─── Geometrie-Helfer ───────────────────────────────────────────────────────
	/** Punkte der Parabel zwischen zwei Tiefen. */
	function curvePoints(z0, z1, steps = 20) {
		const pts = [];
		for (let i = 0; i <= steps; i++) {
			const p = pointAtZ(z0 + ((z1 - z0) * i) / steps);
			pts.push(new THREE.Vector3(p.x, p.y, p.z));
		}
		return pts;
	}

	/**
	 * Zylinder/Schlauch um die Flugparabel — die Unsicherheit von Flugbahn und
	 * Vorhersage. Das ist die Kontaktzone: nicht um den Spieler, sondern dort, wo
	 * der Ball berührt wird.
	 */
	function tube(z0, z1, color, opacity, r = ZONE_R) {
		const curve = new THREE.CatmullRomCurve3(curvePoints(z0, z1));
		const geo = new THREE.TubeGeometry(curve, 24, r, 20, false);
		return new THREE.Mesh(
			geo,
			new THREE.MeshLambertMaterial({
				color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide,
			}),
		);
	}

	/** Deckel am Ende eines Abschnitts — zeigt Anfang/Ende der Zone. */
	function cap(z, color, opacity, r = ZONE_R) {
		const p = pointAtZ(z);
		const eps = 0.06;
		const pa = pointAtZ(z - eps), pb = pointAtZ(z + eps);
		const disc = new THREE.Mesh(
			new THREE.CircleGeometry(r, 28),
			new THREE.MeshBasicMaterial({
				color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide,
			}),
		);
		disc.position.set(p.x, p.y, p.z);
		disc.quaternion.setFromUnitVectors(
			new THREE.Vector3(0, 0, 1),
			new THREE.Vector3(pb.x - pa.x, pb.y - pa.y, pb.z - pa.z).normalize(),
		);
		return disc;
	}

	// ─── Szene ───────────────────────────────────────────────────────────────────
	function buildScene() {
		scene = new THREE.Scene();
		buildCourt(THREE, scene);

		zoneGroup = new THREE.Group();
		figGroup = new THREE.Group();
		boardGroup = new THREE.Group();
		markGroup = new THREE.Group();
		scene.add(zoneGroup, figGroup, boardGroup, markGroup);

		ball = new THREE.Mesh(
			new THREE.SphereGeometry(BALL_R, 20, 16),
			new THREE.MeshLambertMaterial({ color: 0xfacc15 }),
		);
		scene.add(ball);

		serveLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineBasicMaterial({ color: 0x1e293b }),
		);
		passLine = new THREE.Line(
			new THREE.BufferGeometry(),
			new THREE.LineDashedMaterial({ color: 0x16a34a, dashSize: 0.2, gapSize: 0.13 }),
		);
		scene.add(serveLine, passLine);

		// Zuspieler am Zielpunkt
		scene.add(buildFigure(THREE, SETTER_TARGET.x, SETTER_TARGET.z, 2.3, Math.PI, 0x475569));
	}

	function rebuild() {
		if (!THREE || !scene) return;

		// Kontaktzonen: Zylinder um die Flugparabel (Unsicherheit der Flugbahn)
		clearGroup(zoneGroup);
		zoneGroup.visible = showZones;
		if (showZones) {
			zones.forEach((zn, i) => {
				// mit Absprache endet die Zone exakt an der Trennfläche
				const z0 = divider !== null && i === 1 ? Math.max(zn.z0, divider) : zn.z0;
				const z1 = divider !== null && i === 0 ? Math.min(zn.z1, divider) : zn.z1;
				const col = i === owner && reachable ? 0x2563eb : 0x94a3b8;
				const op = i === owner && reachable ? 0.3 : 0.16;
				zoneGroup.add(tube(z0, z1, col, op));
				zoneGroup.add(cap(z0, col, op * 0.9));
				zoneGroup.add(cap(z1, col, op * 0.9));
			});

			// Überlappung der beiden Abschnitte = Konfliktzone
			if (overlap) {
				zoneGroup.add(tube(overlapRange.z0, overlapRange.z1, 0xdc2626, 0.4, ZONE_R * 1.04));
			}

			// Trennfläche quer zur Flugbahn
			if (divider !== null) {
				zoneGroup.add(cap(divider, 0x16a34a, 0.5, ZONE_R * 1.18));
			}
		}

		// Figuren + Verbindung zur eigenen Zone
		clearGroup(figGroup);
		stands.forEach((st, i) => {
			const mine = i === owner && reachable;
			figGroup.add(buildFigure(THREE, st.x, st.z, 1.15, Math.PI, mine ? 0x1d4ed8 : 0x64748b));
			const p = pointAtZ(zones[i].c);
			const link = new THREE.Line(
				new THREE.BufferGeometry().setFromPoints([
					new THREE.Vector3(st.x, 1.0, st.z),
					new THREE.Vector3(p.x, p.y, p.z),
				]),
				new THREE.LineDashedMaterial({
					color: mine ? 0x1d4ed8 : 0x94a3b8, dashSize: 0.14, gapSize: 0.1,
				}),
			);
			link.computeLineDistances();
			figGroup.add(link);
		});

		// Spielbrett als Ebene, von beiden Armen aufgespannt
		clearGroup(boardGroup);
		boardGroup.visible = showBoard;
		if (showBoard) {
			const plane = new THREE.Mesh(
				new THREE.PlaneGeometry(0.62, 0.42),
				new THREE.MeshLambertMaterial({ color: 0xf97316, transparent: true, opacity: 0.75, side: THREE.DoubleSide }),
			);
			plane.position.set(contact.x, contact.y, contact.z);
			plane.quaternion.setFromUnitVectors(
				new THREE.Vector3(0, 0, 1),
				new THREE.Vector3(board.n.x, board.n.y, board.n.z),
			);
			boardGroup.add(plane);

			// Normale des Spielbretts: dorthin geht der Ball weg
			const nLine = new THREE.Line(
				new THREE.BufferGeometry().setFromPoints([
					new THREE.Vector3(contact.x, contact.y, contact.z),
					new THREE.Vector3(
						contact.x + board.n.x * 0.9,
						contact.y + board.n.y * 0.9,
						contact.z + board.n.z * 0.9,
					),
				]),
				new THREE.LineBasicMaterial({ color: 0xf97316 }),
			);
			boardGroup.add(nLine);
		}

		// Flugbahnen — der Aufschlag wird bis ans Ende der hintersten Zone gezeichnet
		const zMax = Math.max(contact.z, ...zones.map((zn) => zn.z1));
		const tMax = Math.max(SERVE_T, (zMax - SERVE.z) / (serveV.z || 1e-6));
		const sp = trajectoryPoints(THREE, SERVE, serveV, tMax).filter((v) => v.y > 0.03);
		serveLine.geometry.dispose();
		serveLine.geometry = new THREE.BufferGeometry().setFromPoints(sp);

		const pp = trajectoryPoints(THREE, contact, passV, PASS_T);
		passLine.geometry.dispose();
		passLine.geometry = new THREE.BufferGeometry().setFromPoints(pp);
		passLine.computeLineDistances();

		// Kontaktpunkt markieren
		clearGroup(markGroup);
		const m = new THREE.Mesh(
			new THREE.SphereGeometry(0.1, 14, 10),
			new THREE.MeshBasicMaterial({ color: conflict ? 0xdc2626 : 0x16a34a }),
		);
		m.position.set(contact.x, contact.y, contact.z);
		markGroup.add(m);
		const ring = floorRing(THREE, conflict ? 0xdc2626 : 0x16a34a, 0.16, 0.24);
		ring.position.set(contact.x, 0.05, contact.z);
		markGroup.add(ring);
	}

	// ─── Loop ────────────────────────────────────────────────────────────────────
	function tick(ts) {
		raf = requestAnimationFrame(tick);
		const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0;
		lastTs = ts;

		if (playing) {
			t += dt * 0.8;
			if (t > tEnd) t = 0;
		}

		let p;
		if (t <= SERVE_T) p = ballistic(SERVE, serveV, t);
		else p = ballistic(contact, passV, Math.min(t - SERVE_T, PASS_T));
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
		const _ = [twoPlayers, agree, showZones, showBoard, contact, owner, conflict, reachable, overlap, zones, board];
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
			<span><i style="background:#2563eb"></i>meine Kontaktzone (auf der Flugbahn)</span>
			<span><i style="background:#94a3b8"></i>Zone des Nachbarn</span>
			<span><i style="background:#dc2626"></i>Konfliktzone — Überlappung</span>
			<span><i style="background:#f97316"></i>Spielbrett</span>
		</div>

		<div class="badge" class:bad={conflict || !reachable} class:good={!conflict && reachable}>
			{#if !reachable}
				Kontakt ausserhalb beider Zonen
			{:else if conflict}
				Konfliktzone — beide zögern
			{:else}
				{owner === 0 ? 'Links nimmt an (vorne)' : 'Rechts nimmt an (hinten)'} · Spielbrett {board.tilt.toFixed(0)}°
			{/if}
		</div>
	</div>

	<div class="controls">
		<div class="row">
			<button class="btn" onclick={() => (playing = !playing)}>{playing ? 'Pause' : 'Abspielen'}</button>
			<button class="btn ghost" onclick={() => (t = 0)}>Von vorne</button>
			<label class="toggle"><input type="checkbox" bind:checked={twoPlayers} /> zwei Spieler</label>
			<label class="toggle"><input type="checkbox" bind:checked={showZones} /> Kontaktzonen</label>
			<label class="toggle"><input type="checkbox" bind:checked={showBoard} /> Spielbrett</label>
		</div>

		<div class="row">
			<label class="slider">
				Aufschlag seitlich
				<input type="range" min="-3.6" max="3.6" step="0.1" bind:value={targetX} />
				<span class="val">{targetX.toFixed(1)} m</span>
			</label>
			<label class="slider">
				Aufschlag tief
				<input type="range" min="3.2" max="7.6" step="0.1" bind:value={targetZ} />
				<span class="val">{targetZ.toFixed(1)} m</span>
			</label>
		</div>

		{#if twoPlayers}
			<div class="row">
				<span class="group">
					Kontaktzonen abgesprochen:
					<button class="chip" class:on={agree === 'keine'} onclick={() => (agree = 'keine')}>nein</button>
					<button class="chip" class:on={agree === 'vorne'} onclick={() => (agree = 'vorne')}>ja, weiter vorne</button>
					<button class="chip" class:on={agree === 'hinten'} onclick={() => (agree = 'hinten')}>ja, weiter hinten</button>
				</span>
			</div>
		{/if}

		<div class="stats">
			<div><span class="k">Zonenradius</span><span class="v">±{ZONE_R.toFixed(2)} m</span></div>
			<div><span class="k">Kontakttiefe</span><span class="v">{contact.z.toFixed(1)} m</span></div>
			<div><span class="k">Kontakthöhe</span><span class="v">{CONTACT_Y.toFixed(2)} m</span></div>
			<div><span class="k">Spielbrett</span><span class="v">{board.tilt.toFixed(0)}°</span></div>
			<div><span class="k">Konfliktzone</span><span class="v">{conflict ? 'ja' : overlap ? 'vorhanden' : 'keine'}</span></div>
		</div>

		<div class="correction">
			<div class="row tight"><span class="tag">Korrektur</span><span>{boardHint}</span></div>
		</div>

		<p class="note">
			Die Zylinder liegen nicht um die Spieler, sondern um die Flugparabel: Sie
			zeigen, wo der Ball berührt wird — inklusive der Unsicherheit von Flugbahn und
			Vorhersage. Der linke Spieler beansprucht den vorderen Abschnitt, der rechte
			den hinteren. Stelle den Aufschlag so ein, dass er dazwischen fällt: Ohne
			Absprache überlappen sich die Abschnitte — rote Konfliktzone, beide zögern,
			das Spielbrett wird eingezogen. Mit Absprache gibt es eine klare Trennfläche
			quer zur Flugbahn, und jeder kann mit gestreckten Armen durchspielen.
		</p>
	</div>

	<figcaption>
		Die Kontaktzone ist das, was wir in der Annahme zuerst visualisieren: ein
		Stück der Flugbahn, auf dem ich den Ball treffen werde — und auf dem ich ganz
		allein bin. Der Zylinder um die Parabel ist die Unsicherheit: So genau kenne
		ich die Flugbahn, so gross ist mein Vorhersagefehler. Das orange Rechteck ist
		das Spielbrett, die Linie seine Ausrichtung zum Zuspielziel.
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
	.badge.good { background: #16a34a; color: #fff; border-color: #15803d; }
	.badge.bad { background: #dc2626; color: #fff; border-color: #b91c1c; }

	.controls { padding: 0.9rem 1.1rem 1.1rem; display: flex; flex-direction: column; gap: 0.7rem; }
	.row { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
	.row.tight { gap: 0.45rem; }
	.group { display: flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; color: #475569; flex-wrap: wrap; }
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
	.slider input { width: 150px; }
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
