// The pet's stage: a canvas strip she walks along. Click = poke; drag = pick her up by the
// scruff (pickup -> dangle); let go = fall -> land. Frames come from the director and are
// pinned by their anchor (feet on the floor, scruff on the cursor), as pet_set.md says.
import { useEffect, useRef } from "preact/hooks";
import type { Director, Frame, PetSet } from "@afar/pet";
import { PET_SET_URL, current, petSet, petView, refreshPet } from "./live.ts";
import { body, fall, feetFromGrab, walk, wanderTarget, type Body } from "./physics.ts";
import { Bubble } from "./Bubble.tsx";
import { isPetWindow, reportHits } from "../desktop.ts";

const FLOOR_GAP = 14; // px between the feet and the bottom of the stage
const DRAG_START_PX = 6;

// Sprite sheets, kept for the page's life so a re-mounted stage doesn't fetch them again.
const sheets = new Map<string, HTMLImageElement>();
function sheet(src: string) {
  let img = sheets.get(src);
  if (!img) {
    img = new Image();
    img.src = PET_SET_URL + src;
    sheets.set(src, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}
function preload(set: PetSet) {
  for (const clip of Object.values(set.clips)) for (const d of Object.values(clip.dirs)) if (d) sheet(d.sheet);
}

/** `floorGap`: px under her feet; `reach`: how far one stroll goes (the desktop strip is wide). */
export function Stage({ height = 260, floorGap = FLOOR_GAP, reach = 160 }: { height?: number; floorGap?: number; reach?: number }) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current!;
    const box = wrap.current!;
    const ctx = el.getContext("2d")!;
    let preloaded: PetSet | null = null;

    let width = box.clientWidth;
    let b: Body = body(width / 2, height - floorGap);
    let pointer: { x: number; y: number } | null = null;
    let down: { x: number; y: number; id: number } | null = null;
    let held = false;
    let rect = { x: 0, y: 0, w: 0, h: 0 }; // last drawn sprite, for hit tests
    let last = performance.now();
    let nextWander = Date.now() + 8_000 + Math.random() * 20_000;
    let raf = 0;
    let lastDirector: Director | null = null;

    const scaleOf = (set: PetSet | null) => (set ? Math.min(1.25, (height - 40) / set.height / 1.45) : 1);

    const resize = () => {
      width = box.clientWidth;
      const dpr = window.devicePixelRatio || 1;
      el.width = Math.round(width * dpr);
      el.height = Math.round(height * dpr);
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      b = { ...b, x: Math.min(Math.max(b.x, 40), Math.max(40, width - 40)) };
    };
    const ro = new ResizeObserver(resize);
    ro.observe(box);
    resize();

    const local = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const hit = (p: { x: number; y: number }) =>
      p.x >= rect.x - 8 && p.x <= rect.x + rect.w + 8 && p.y >= rect.y - 8 && p.y <= rect.y + rect.h + 8;

    const onDown = (e: PointerEvent) => {
      const p = local(e);
      if (!hit(p)) return;
      down = { ...p, id: e.pointerId };
      pointer = p;
      el.setPointerCapture(e.pointerId);
      e.preventDefault();
    };
    const onMove = (e: PointerEvent) => {
      const p = local(e);
      el.style.cursor = held ? "grabbing" : hit(p) ? "grab" : "default";
      if (!down || e.pointerId !== down.id) return;
      pointer = p;
      if (!held && Math.hypot(p.x - down.x, p.y - down.y) > DRAG_START_PX) {
        const d = current()?.director;
        if (d?.grab(Date.now())) {
          held = true;
          b = { ...b, walkTo: null, dir: "s" };
          d.face("s");
        }
      }
    };
    const onUp = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      const now = Date.now();
      const live = current();
      if (held) {
        held = false;
        const d = live?.director;
        if (d && pointer) {
          const f = d.frame(now);
          const k = scaleOf(set());
          const feet = feetFromGrab(heldPin(pointer, f, k), f.anchor, f.ground, k);
          b = { ...b, x: Math.min(Math.max(feet.x, 30), width - 30), y: Math.min(feet.y, b.y), vy: 0 };
          d.release(now);
        }
      } else {
        const d = live?.director;
        if (d && !d.trigger("click", now)) d.play("poke", now); // a pack's click trigger, else a poke
      }
      live?.pet.active(now); // poked or carried: she's paying attention now
      refreshPet();
      down = null;
      pointer = null;
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);

    const set = () => (typeof petSet.value === "object" ? petSet.value : null);

    /** The pointer, kept so a held pet stays on the stage: head below the top, feet above the floor. */
    const heldPin = (p: { x: number; y: number }, f: Frame, k: number) => ({
      x: Math.min(Math.max(p.x, 30), width - 30),
      y: Math.min(Math.max(p.y, f.anchor[1] * k - 8), height - floorGap - (f.ground[1] - f.anchor[1]) * k),
    });

    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (t - last) / 1000);
      last = t;
      const now = Date.now();
      const floor = height - floorGap;
      const d = current()?.director ?? null;
      const k = scaleOf(set());
      // On the desktop she walks far and wide: fetch every sheet up front rather than mid-stride.
      if (isPetWindow && set() && set() !== preloaded) preload((preloaded = set()!));
      if (d !== lastDirector) {
        // A restarted pet starts on the floor.
        lastDirector = d;
        held = false;
        b = { ...b, y: floor, vy: 0, walkTo: null };
      }
      ctx.clearRect(0, 0, width, height);

      if (d && d.mode === "falling") {
        const r = fall(b, dt, floor);
        b = r.body;
        if (r.landed) {
          d.land(now);
          d.trigger("drop", now);
        }
      } else if (d && d.mode === "free") {
        const v = petView.value;
        const strolling = b.walkTo !== null;
        if (strolling && (v?.activity !== "idle" || d.posture !== "ground")) {
          b = { ...b, walkTo: null, dir: "s" };
          d.walk(false, now);
        } else if (strolling) {
          const r = walk(b, dt, k);
          b = r.body;
          if (r.arrived) d.walk(false, now);
        } else if (v?.activity === "idle" && d.role === "idle" && now > nextWander && !document.hidden) {
          b = { ...b, walkTo: wanderTarget(b.x, width, 50, Math.random(), reach) };
          d.walk(true, now);
          nextWander = now + 15_000 + Math.random() * 45_000;
        }
        d.face(b.dir);
      }

      if (d) {
        const f = d.frame(now);
        draw(f, d.mode === "held" && pointer ? heldPin(pointer, f, k) : { x: b.x, y: b.y }, k, floor, d.mode);
      }
      else drawStandIn(floor);
      placeBubble();
      if (isPetWindow) reportHits(hits());
    };

    const draw = (f: Frame, pin: { x: number; y: number }, k: number, floor: number, mode: string) => {
      // Shadow on the floor, smaller the higher she is.
      const lift = Math.max(0, floor - (mode === "held" ? pin.y + (f.ground[1] - f.anchor[1]) * k : pin.y));
      const s = Math.max(0.35, 1 - lift / 260);
      const feetX = mode === "held" ? pin.x + (f.ground[0] - f.anchor[0]) * k : pin.x;
      ctx.fillStyle = "rgba(0,0,0,0.16)";
      ctx.beginPath();
      ctx.ellipse(feetX, floor + 2, 34 * k * s, 7 * k * s, 0, 0, Math.PI * 2);
      ctx.fill();

      const img = sheet(f.sheet);
      const x = pin.x - f.anchor[0] * k;
      const y = pin.y - f.anchor[1] * k;
      rect = { x, y, w: f.src.w * k, h: f.src.h * k };
      // A sheet still loading: hold the last frame drawn, pinned the same way, rather than blink out.
      if (img) shown = { img, f };
      if (shown) {
        const g = shown.f;
        const gx = pin.x - g.anchor[0] * k;
        const gy = pin.y - g.anchor[1] * k;
        if (g.flip) {
          // A facing the pack made by mirroring the other one: the anchor is already mirrored.
          ctx.save();
          ctx.translate(gx + g.src.w * k, gy);
          ctx.scale(-1, 1);
          ctx.drawImage(shown.img, g.src.x, g.src.y, g.src.w, g.src.h, 0, 0, g.src.w * k, g.src.h * k);
          ctx.restore();
        } else ctx.drawImage(shown.img, g.src.x, g.src.y, g.src.w, g.src.h, gx, gy, g.src.w * k, g.src.h * k);
      }
      head = { x: feetX, y: Math.min(y + 10 * k, pin.y - 120 * k) };
    };

    // No pet set on this hub: a plain cherry so the page still has a pet to poke.
    const drawStandIn = (floor: number) => {
      const v = petView.value;
      const asleep = v?.activity === "sleep";
      const r = 34;
      const cx = b.x;
      const cy = floor - r - (asleep ? -6 : 4 + Math.sin(Date.now() / 400) * 2);
      rect = { x: cx - r, y: cy - r - 20, w: r * 2, h: r * 2 + 20 };
      ctx.fillStyle = "rgba(0,0,0,0.16)";
      ctx.beginPath();
      ctx.ellipse(cx, floor + 2, 32, 6, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#5b8c3a";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r + 4);
      ctx.quadraticCurveTo(cx + 6, cy - r - 18, cx + 16, cy - r - 22);
      ctx.stroke();
      ctx.fillStyle = v?.mood.band === "worried" ? "#b33a52" : "#e0435f";
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#2b1a1f";
      ctx.strokeStyle = "#2b1a1f";
      ctx.lineWidth = 2.5;
      for (const ex of [-11, 11]) {
        ctx.beginPath();
        if (asleep) {
          ctx.moveTo(cx + ex - 5, cy - 4);
          ctx.lineTo(cx + ex + 5, cy - 4);
          ctx.stroke();
        } else {
          ctx.arc(cx + ex, cy - 4, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (asleep) {
        ctx.font = "600 16px system-ui";
        ctx.fillText("z", cx + r, cy - r);
      }
      head = { x: cx, y: cy - r - 16 };
    };

    // In the desktop pet window only Cherry and her bubble catch the mouse; the rest of the
    // strip lets clicks through. While she's held, all of it does, so a quick drag can't drop her.
    const hits = (): Array<[number, number, number, number]> => {
      if (down || held) return [[0, 0, width, height]];
      const out: Array<[number, number, number, number]> = [[rect.x - 8, rect.y - 8, rect.w + 16, rect.h + 16]];
      const bubble = box.querySelector(".bubble")?.getBoundingClientRect();
      const at = box.getBoundingClientRect();
      if (bubble) out.push([bubble.left - at.left, bubble.top - at.top, bubble.width, bubble.height]);
      return out;
    };

    let shown: { img: HTMLImageElement; f: Frame } | null = null;
    let head = { x: b.x, y: height / 2 };
    const placeBubble = () => {
      box.classList.toggle("carried", held);
      box.style.setProperty("--pet-x", `${Math.round(head.x)}px`);
      box.style.setProperty("--pet-top", `${Math.round(head.y)}px`);
    };

    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
  }, [height, floorGap, reach]);

  return (
    <div class="stage" ref={wrap} style={{ height: `${height}px` }}>
      <canvas ref={canvas} aria-label="Cherry, your pet. Click to poke, drag to pick her up." />
      <Bubble />
    </div>
  );
}
