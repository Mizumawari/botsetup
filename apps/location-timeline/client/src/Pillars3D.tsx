import { useEffect, useRef } from "react";
import * as THREE from "three";

// 3D "stay pillars": one pillar per named place, positioned by its real
// coordinates (projected flat) and sized by total stay minutes. No lines
// or paths are drawn — with hourly samples there is no honest trajectory
// to show. Dragging rotates the group; it also turns slowly on its own.
// Any failure (no WebGL, context error) calls onFallback so the caller can
// drop back to the 2D map.

export interface PillarPlace {
  id: number;
  name: string;
  lat: number;
  lng: number;
  totalMinutes: number;
  visitCount: number;
}

const PILLAR_COLORS = [
  "#b3402a",
  "#2f6f9f",
  "#3d9970",
  "#c98a1e",
  "#7a5ba6",
  "#4a7a8c",
  "#a85638",
  "#5b84b8",
];

function makeLabelSprite(text: string): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 80;
  const g = canvas.getContext("2d");
  if (g) {
    g.fillStyle = "rgba(18, 20, 24, 0.72)";
    const r = 18;
    g.beginPath();
    g.roundRect(6, 10, canvas.width - 12, 60, r);
    g.fill();
    g.font = "600 30px sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = "#ffffff";
    const label =
      text.length > 12 ? `${text.slice(0, 12)}…` : text;
    g.fillText(label, canvas.width / 2, 42);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(9, 2.25, 1);
  return sprite;
}

export function StayPillars3D({
  places,
  onFallback,
}: {
  places: PillarPlace[];
  onFallback: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fallbackRef = useRef(onFallback);
  fallbackRef.current = onFallback;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || places.length === 0) return;
    let renderer: THREE.WebGLRenderer | null = null;
    let raf = 0;
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;

    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      fallbackRef.current();
      return;
    }
    if (!renderer) {
      fallbackRef.current();
      return;
    }
    const gl = renderer.getContext();
    if (!gl) {
      fallbackRef.current();
      return;
    }

    try {
      const width = Math.max(280, container.clientWidth);
      const height = 320;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(width, height);
      container.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(
        42,
        width / height,
        0.1,
        500,
      );
      camera.position.set(0, 30, 40);
      camera.lookAt(0, 3, 0);

      const hemi = new THREE.HemisphereLight(0xffffff, 0x445566, 0.9);
      scene.add(hemi);
      const dir = new THREE.DirectionalLight(0xffffff, 1.6);
      dir.position.set(18, 30, 12);
      scene.add(dir);

      const group = new THREE.Group();
      scene.add(group);

      // Ground disc + polar grid: a neutral stage, no map tiles.
      const ground = new THREE.Mesh(
        new THREE.CircleGeometry(26, 48),
        new THREE.MeshStandardMaterial({
          color: 0x8a94a0,
          transparent: true,
          opacity: 0.18,
          roughness: 1,
        }),
      );
      ground.rotation.x = -Math.PI / 2;
      group.add(ground);
      const grid = new THREE.PolarGridHelper(26, 8, 5, 48, 0x9aa3ae, 0x9aa3ae);
      const gridMat = grid.material as THREE.Material;
      gridMat.transparent = true;
      gridMat.opacity = 0.25;
      group.add(grid);

      // Project lat/lng to local kilometres around the centroid, then
      // scale so the spread fits the stage. A single cluster of places at
      // (nearly) one point falls back to a ring layout.
      const cLat = places.reduce((s, p) => s + p.lat, 0) / places.length;
      const cLng = places.reduce((s, p) => s + p.lng, 0) / places.length;
      const raw = places.map((p) => ({
        place: p,
        x: (p.lng - cLng) * 111.32 * Math.cos((cLat * Math.PI) / 180),
        z: -(p.lat - cLat) * 110.57,
      }));
      const maxAbs = Math.max(...raw.map((r) => Math.max(Math.abs(r.x), Math.abs(r.z))), 0);
      const spreadKm = maxAbs * 2;
      const scale = spreadKm > 0.4 ? 40 / spreadKm : 0;
      const maxMinutes = Math.max(...places.map((p) => p.totalMinutes), 1);
      const sorted = [...raw].sort(
        (a, b) => b.place.totalMinutes - a.place.totalMinutes,
      );
      sorted.forEach((r, i) => {
        const h = 2.5 + 17 * (r.place.totalMinutes / maxMinutes);
        const color = PILLAR_COLORS[i % PILLAR_COLORS.length] ?? "#b3402a";
        const pillar = new THREE.Mesh(
          new THREE.CylinderGeometry(1.05, 1.25, h, 20),
          new THREE.MeshStandardMaterial({ color, roughness: 0.55 }),
        );
        let x = r.x * scale;
        let z = r.z * scale;
        if (scale === 0) {
          const angle = (i / Math.max(1, sorted.length)) * Math.PI * 2;
          const radius = sorted.length === 1 ? 0 : 11;
          x = Math.cos(angle) * radius;
          z = Math.sin(angle) * radius;
        }
        pillar.position.set(x, h / 2, z);
        group.add(pillar);
        const label = makeLabelSprite(r.place.name);
        label.position.set(x, h + 1.8, z);
        group.add(label);
      });
      group.rotation.x = 0.12;

      // Drag to rotate; otherwise a slow idle turn.
      let dragging = false;
      let lastX = 0;
      let velocity = 0;
      const el = renderer.domElement;
      el.style.touchAction = "pan-y";
      const onDown = (e: PointerEvent) => {
        dragging = true;
        lastX = e.clientX;
        velocity = 0;
        el.setPointerCapture(e.pointerId);
      };
      const onMove = (e: PointerEvent) => {
        if (!dragging) return;
        const dx = e.clientX - lastX;
        lastX = e.clientX;
        velocity = dx * 0.005;
        group.rotation.y += velocity;
      };
      const onUp = () => {
        dragging = false;
      };
      el.addEventListener("pointerdown", onDown);
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
      el.addEventListener("pointercancel", onUp);

      const animate = () => {
        if (disposed) return;
        if (!dragging) {
          group.rotation.y += 0.0022 + velocity;
          velocity *= 0.95;
        }
        renderer?.render(scene, camera);
        raf = requestAnimationFrame(animate);
      };
      raf = requestAnimationFrame(animate);

      resizeObserver = new ResizeObserver(() => {
        if (!renderer || disposed) return;
        const w = Math.max(280, container.clientWidth);
        renderer.setSize(w, height);
        camera.aspect = w / height;
        camera.updateProjectionMatrix();
      });
      resizeObserver.observe(container);

      return () => {
        disposed = true;
        cancelAnimationFrame(raf);
        resizeObserver?.disconnect();
        el.removeEventListener("pointerdown", onDown);
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        el.removeEventListener("pointercancel", onUp);
        scene.traverse((obj) => {
          if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
            obj.geometry.dispose();
            const mat = obj.material as THREE.Material | THREE.Material[];
            if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
            else mat.dispose();
          }
          if (obj instanceof THREE.Sprite) {
            obj.material.map?.dispose();
            obj.material.dispose();
          }
        });
        renderer?.dispose();
        if (el.parentElement === container) container.removeChild(el);
      };
    } catch {
      fallbackRef.current();
    }
  }, [places]);

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label="名前つき場所の滞在時間を柱の高さで表す3D表示。ドラッグで回転できます"
      className="h-[320px] w-full overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
    />
  );
}
