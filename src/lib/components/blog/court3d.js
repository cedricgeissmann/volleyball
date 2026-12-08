// @ts-nocheck
/**
 * Gemeinsame Bausteine für die 3D-Blog-Animationen.
 *
 * Koordinatensystem (Three.js):
 *   X = Feldbreite (−4.5 … +4.5)
 *   Y = Höhe
 *   Z = Tiefe — Netz bei Z = 0, eigenes Feld bei Z > 0, Gegner bei Z < 0.
 *
 * Alle Funktionen bekommen `THREE` von aussen übergeben, damit three.js nur
 * dort dynamisch geladen wird, wo es wirklich gebraucht wird (Client-seitig).
 */

export const G = 9.81;
export const FIELD_W = 9.0;
export const FIELD_D = 9.0;
export const BALL_R = 0.105;
export const NET_H = 2.43;

// ─── Flugbahnen ──────────────────────────────────────────────────────────────

/** Startgeschwindigkeit, damit der Ball in `T` Sekunden von `a` nach `b` fliegt. */
export function velocityFor(a, b, T) {
	return {
		x: (b.x - a.x) / T,
		y: (b.y - a.y) / T + 0.5 * G * T,
		z: (b.z - a.z) / T,
	};
}

/** Position einer Wurfparabel zur Zeit `t`. */
export function ballistic(a, v, t) {
	return {
		x: a.x + v.x * t,
		y: a.y + v.y * t - 0.5 * G * t * t,
		z: a.z + v.z * t,
	};
}

/**
 * Parabel über ihren Scheitelpunkt definiert: von `a` auf Scheitelhöhe
 * `apexY` und von dort hinunter nach `b`. Gibt Flugzeit, Startgeschwindigkeit
 * und den Scheitelpunkt zurück. Genau diese Grösse visualisieren wir beim
 * Zuspiel: Ziel + Maximalhöhe legen die Flugbahn eindeutig fest.
 */
export function parabolaViaApex(a, b, apexY) {
	const top = Math.max(apexY, Math.max(a.y, b.y) + 0.05);
	const tUp = Math.sqrt((2 * (top - a.y)) / G);
	const tDown = Math.sqrt((2 * (top - b.y)) / G);
	const T = tUp + tDown;
	const v = {
		x: (b.x - a.x) / T,
		y: G * tUp,
		z: (b.z - a.z) / T,
	};
	const apex = { x: a.x + v.x * tUp, y: top, z: a.z + v.z * tUp };
	return { T, v, apex, tUp, tDown };
}

/** Punkte einer Flugbahn für eine Linie. */
export function trajectoryPoints(THREE, a, v, T, step = 0.02) {
	const pts = [];
	for (let t = 0; t <= T + 1e-6; t += step) {
		const p = ballistic(a, v, t);
		pts.push(new THREE.Vector3(p.x, Math.max(p.y, BALL_R), p.z));
	}
	return pts;
}

// ─── Szenen-Bausteine ────────────────────────────────────────────────────────

export function addLine(THREE, parent, a, b, color, opts = {}) {
	const geo = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(...a),
		new THREE.Vector3(...b),
	]);
	const mat = opts.dashed
		? new THREE.LineDashedMaterial({
				color,
				dashSize: opts.dashSize ?? 0.18,
				gapSize: opts.gapSize ?? 0.12,
				transparent: true,
				opacity: opts.opacity ?? 1,
			})
		: new THREE.LineBasicMaterial({ color, transparent: true, opacity: opts.opacity ?? 1 });
	const line = new THREE.Line(geo, mat);
	if (opts.dashed) line.computeLineDistances();
	parent.add(line);
	return line;
}

/** Halbtransparente Box mit Kanten — unser Standard für "Fenster". */
export function makeBox(THREE, color, opacity = 0.14) {
	const geo = new THREE.BoxGeometry(1, 1, 1);
	const mesh = new THREE.Mesh(
		geo,
		new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }),
	);
	mesh.add(
		new THREE.LineSegments(
			new THREE.EdgesGeometry(geo),
			new THREE.LineBasicMaterial({ color }),
		),
	);
	return mesh;
}

/** Box auf einen Bereich {x0,x1,y0,y1,z0,z1} setzen. */
export function fitBox(mesh, w) {
	if (!mesh) return;
	if (!w) {
		mesh.visible = false;
		return;
	}
	mesh.visible = true;
	mesh.scale.set(
		Math.max(0.05, w.x1 - w.x0),
		Math.max(0.05, w.y1 - w.y0),
		Math.max(0.05, w.z1 - w.z0),
	);
	mesh.position.set((w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2, (w.z0 + w.z1) / 2);
}

/** Flache Fläche auf dem Boden aus einem Polygon in (x, z). */
export function floorPolygon(THREE, poly, color, opacity, y = 0.04) {
	const shape = new THREE.Shape(poly.map((p) => new THREE.Vector2(p.x, -p.z)));
	const mesh = new THREE.Mesh(
		new THREE.ShapeGeometry(shape),
		new THREE.MeshBasicMaterial({
			color,
			transparent: true,
			opacity,
			side: THREE.DoubleSide,
			depthWrite: false,
		}),
	);
	mesh.rotation.x = -Math.PI / 2;
	mesh.position.y = y;
	return mesh;
}

/** Ring auf dem Boden (Ziel- oder Landemarkierung). */
export function floorRing(THREE, color, inner = 0.22, outer = 0.32) {
	const m = new THREE.Mesh(
		new THREE.RingGeometry(inner, outer, 28),
		new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.95 }),
	);
	m.rotation.x = -Math.PI / 2;
	m.position.y = 0.05;
	return m;
}

/** Strichmännchen mit Händen auf Höhe `hands`. */
export function buildFigure(THREE, x, z, hands, rotY, color) {
	const g = new THREE.Group();
	const mat = new THREE.MeshLambertMaterial({ color });

	const limb = (a, b, r = 0.035) => {
		const va = new THREE.Vector3(...a);
		const vb = new THREE.Vector3(...b);
		const len = va.distanceTo(vb);
		if (len < 1e-4) return;
		const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 8), mat);
		m.position.copy(va).add(vb).multiplyScalar(0.5);
		m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), vb.clone().sub(va).normalize());
		g.add(m);
	};

	const head = hands - 0.55;
	const shoul = head - 0.17;
	const hip = shoul - 0.55;
	const knee = hip - 0.55;
	const foot = Math.max(0, knee - 0.55);

	limb([-0.17, foot, 0.06], [-0.13, knee, -0.02], 0.045);
	limb([-0.13, knee, -0.02], [-0.07, hip, 0], 0.045);
	limb([0.17, foot, 0.06], [0.13, knee, -0.02], 0.045);
	limb([0.13, knee, -0.02], [0.07, hip, 0], 0.045);
	limb([0, hip, 0], [0, shoul, 0], 0.055);
	limb([-0.2, shoul, 0], [0.2, shoul, 0], 0.032);
	limb([-0.2, shoul, 0], [-0.22, head, 0.04], 0.03);
	limb([-0.22, head, 0.04], [-0.12, hands, 0.03], 0.03);
	limb([0.2, shoul, 0], [0.22, head, 0.04], 0.03);
	limb([0.22, head, 0.04], [0.12, hands, 0.03], 0.03);

	const h = new THREE.Mesh(new THREE.SphereGeometry(0.12, 16, 12), mat);
	h.position.set(0, head + 0.04, 0);
	g.add(h);

	g.position.set(x, 0, z);
	g.rotation.y = rotY;
	return g;
}

/**
 * Baut Boden, Feld, Linien, Netz, Antennen und Pfosten.
 * `opts.sides`: 'both' (Standard) oder 'own' (nur die eigene Hälfte sichtbar).
 */
export function buildCourt(THREE, scene, opts = {}) {
	scene.background = new THREE.Color(opts.background ?? 0xe8f0fe);
	scene.add(new THREE.AmbientLight(0xffffff, 0.75));
	const dir = new THREE.DirectionalLight(0xffffff, 0.6);
	dir.position.set(6, 10, 6);
	scene.add(dir);

	const floor = new THREE.Mesh(
		new THREE.PlaneGeometry(FIELD_W + 8, FIELD_D * 2 + 8),
		new THREE.MeshLambertMaterial({ color: 0xcbd5e1 }),
	);
	floor.rotation.x = -Math.PI / 2;
	scene.add(floor);

	const court = new THREE.Mesh(
		new THREE.PlaneGeometry(FIELD_W, FIELD_D * 2),
		new THREE.MeshLambertMaterial({ color: 0xf59e5a }),
	);
	court.rotation.x = -Math.PI / 2;
	court.position.y = 0.01;
	scene.add(court);

	const L = (a, b) => addLine(THREE, scene, a, b, 0xffffff);
	L([-FIELD_W / 2, 0.02, 3], [FIELD_W / 2, 0.02, 3]);
	L([-FIELD_W / 2, 0.02, -3], [FIELD_W / 2, 0.02, -3]);
	L([-FIELD_W / 2, 0.02, FIELD_D], [FIELD_W / 2, 0.02, FIELD_D]);
	L([-FIELD_W / 2, 0.02, -FIELD_D], [FIELD_W / 2, 0.02, -FIELD_D]);
	L([-FIELD_W / 2, 0.02, -FIELD_D], [-FIELD_W / 2, 0.02, FIELD_D]);
	L([FIELD_W / 2, 0.02, -FIELD_D], [FIELD_W / 2, 0.02, FIELD_D]);

	// Netz
	const net = new THREE.Mesh(
		new THREE.PlaneGeometry(FIELD_W, 1.0),
		new THREE.MeshBasicMaterial({
			color: 0x334155,
			transparent: true,
			opacity: 0.35,
			side: THREE.DoubleSide,
		}),
	);
	net.position.set(0, NET_H - 0.5, 0);
	scene.add(net);
	L([-FIELD_W / 2, NET_H, 0], [FIELD_W / 2, NET_H, 0]);

	for (const sx of [-1, 1]) {
		const xi = sx * (FIELD_W / 2);
		const xo = sx * (FIELD_W / 2 + 1.0);
		const band = new THREE.Mesh(
			new THREE.PlaneGeometry(1.0, 1.0),
			new THREE.MeshBasicMaterial({
				color: 0x334155,
				transparent: true,
				opacity: 0.18,
				side: THREE.DoubleSide,
			}),
		);
		band.position.set((xi + xo) / 2, NET_H - 0.5, 0);
		scene.add(band);
		L([xi, NET_H, 0], [xo, NET_H, 0]);
		L([xi, NET_H - 1.0, 0], [xo, NET_H - 1.0, 0]);
		L([xo, NET_H - 1.0, 0], [xo, NET_H, 0]);

		const post = new THREE.Mesh(
			new THREE.CylinderGeometry(0.05, 0.05, NET_H + 0.15, 12),
			new THREE.MeshLambertMaterial({ color: 0x475569 }),
		);
		post.position.set(xo, (NET_H + 0.15) / 2, 0);
		scene.add(post);

		const ANT_H = 1.8;
		const ya = NET_H - 1.0;
		const seg = ANT_H / 9;
		for (let i = 0; i < 9; i++) {
			const piece = new THREE.Mesh(
				new THREE.CylinderGeometry(0.022, 0.022, seg, 8),
				new THREE.MeshLambertMaterial({ color: i % 2 ? 0xffffff : 0xdc2626 }),
			);
			piece.position.set(xi, ya + seg * (i + 0.5), 0);
			scene.add(piece);
		}
	}
}

/** Alle Kinder einer Gruppe entfernen und Geometrien freigeben. */
export function clearGroup(g) {
	if (!g) return;
	while (g.children.length) {
		const c = g.children.pop();
		c.traverse?.((o) => o.geometry?.dispose?.());
		c.geometry?.dispose?.();
		g.remove(c);
	}
}

// ─── Orbit-Kamera ────────────────────────────────────────────────────────────

/**
 * Minimale Orbit-Steuerung: Ziehen = drehen, Scrollen = zoomen.
 * Rückgabe enthält die Event-Handler und `update(camera, dragging)`.
 */
export function createOrbit(initial = {}) {
	const base = { theta: 0, phi: 1.0, r: 14, tx: 0, ty: 2, tz: 1, ...initial };
	const orbit = { ...base };
	const target = { ...base };
	const state = { dragging: false, last: { x: 0, y: 0 }, canvas: null };

	function applyCam(cam) {
		const dx = cam.pos.x - cam.look.x;
		const dy = cam.pos.y - cam.look.y;
		const dz = cam.pos.z - cam.look.z;
		const r = Math.hypot(dx, dy, dz);
		target.r = r;
		target.theta = Math.atan2(dx, dz);
		target.phi = Math.acos(Math.max(-1, Math.min(1, dy / r)));
		target.tx = cam.look.x;
		target.ty = cam.look.y;
		target.tz = cam.look.z;
	}

	function snap() {
		Object.assign(orbit, target);
	}

	const handlers = {
		pointerdown(e) {
			state.dragging = true;
			state.last = { x: e.clientX, y: e.clientY };
			e.currentTarget?.setPointerCapture?.(e.pointerId);
		},
		pointermove(e) {
			if (!state.dragging) return;
			const dx = e.clientX - state.last.x;
			const dy = e.clientY - state.last.y;
			state.last = { x: e.clientX, y: e.clientY };
			target.theta -= dx * 0.006;
			target.phi = Math.max(0.12, Math.min(Math.PI / 2 - 0.02, target.phi - dy * 0.005));
			orbit.theta = target.theta;
			orbit.phi = target.phi;
		},
		pointerup(e) {
			state.dragging = false;
			e.currentTarget?.releasePointerCapture?.(e.pointerId);
		},
		wheel(e) {
			e.preventDefault();
			target.r = Math.max(3, Math.min(38, target.r * (1 + Math.sign(e.deltaY) * 0.1)));
		},
	};

	function update(camera) {
		const k = state.dragging ? 1 : 0.1;
		for (const key of ['theta', 'phi', 'r', 'tx', 'ty', 'tz']) {
			orbit[key] += (target[key] - orbit[key]) * k;
		}
		const sp = Math.sin(orbit.phi);
		camera.position.set(
			orbit.tx + orbit.r * sp * Math.sin(orbit.theta),
			orbit.ty + orbit.r * Math.cos(orbit.phi),
			orbit.tz + orbit.r * sp * Math.cos(orbit.theta),
		);
		camera.lookAt(orbit.tx, orbit.ty, orbit.tz);
	}

	function attach(canvas) {
		state.canvas = canvas;
		canvas.addEventListener('pointerdown', handlers.pointerdown);
		canvas.addEventListener('pointermove', handlers.pointermove);
		canvas.addEventListener('pointerup', handlers.pointerup);
		canvas.addEventListener('pointercancel', handlers.pointerup);
		canvas.addEventListener('wheel', handlers.wheel, { passive: false });
	}

	function detach() {
		const canvas = state.canvas;
		if (!canvas) return;
		canvas.removeEventListener('pointerdown', handlers.pointerdown);
		canvas.removeEventListener('pointermove', handlers.pointermove);
		canvas.removeEventListener('pointerup', handlers.pointerup);
		canvas.removeEventListener('pointercancel', handlers.pointerup);
		canvas.removeEventListener('wheel', handlers.wheel);
	}

	return { orbit, target, applyCam, snap, update, attach, detach };
}
