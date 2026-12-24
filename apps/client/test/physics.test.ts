import { describe, expect, it } from "vitest";
import { body, fall, type Body, feetFromGrab, walk, wanderTarget, WALK_PX_PER_S } from "../src/pet/physics.ts";

describe("stage physics", () => {
  it("falls faster and faster, and lands exactly on the floor", () => {
    let b = { ...body(100, 200), y: 0 };
    const ys: number[] = [];
    let landed = false;
    for (let i = 0; i < 100 && !landed; i++) {
      ({ body: b, landed } = fall(b, 1 / 60, 200));
      ys.push(b.y);
    }
    expect(landed).toBe(true);
    expect(b.y).toBe(200);
    expect(b.vy).toBe(0);
    expect(ys[2]! - ys[1]!).toBeGreaterThan(ys[1]! - ys[0]!);
    expect(ys.length).toBeLessThan(30); // under half a second from 200 px
  });

  it("walks at the set's speed, faces the way it goes, and stops facing the viewer", () => {
    let b: Body = { ...body(100, 200), walkTo: 200 };
    ({ body: b } = walk(b, 1, 1));
    expect(b.x).toBe(100 + WALK_PX_PER_S);
    expect(b.dir).toBe("e");
    let arrived = false;
    for (let i = 0; i < 10 && !arrived; i++) ({ body: b, arrived } = walk(b, 1, 1));
    expect(b).toMatchObject({ x: 200, walkTo: null, dir: "s" });
    ({ body: b } = walk({ ...b, walkTo: 0 }, 0.1, 2));
    expect(b.dir).toBe("w");
    expect(b.x).toBeCloseTo(200 - WALK_PX_PER_S * 0.2);
  });

  it("wanders inside the stage and never just twitches", () => {
    for (let r = 0; r <= 1; r += 0.05) {
      for (const x of [40, 150, 300, 360]) {
        const t = wanderTarget(x, 400, 40, r);
        expect(t).toBeGreaterThanOrEqual(40);
        expect(t).toBeLessThanOrEqual(360);
        expect(Math.abs(t - x)).toBeGreaterThanOrEqual(30);
      }
    }
  });

  it("hangs the feet below the cursor by the scruff-to-feet offset", () => {
    expect(feetFromGrab({ x: 50, y: 40 }, [80, 120], [90, 230], 0.5)).toEqual({ x: 55, y: 95 });
  });
});
