// What runs when. The hub owns schedules (decision 0001, option A); Hermes only runs work.

export type Schedule = {
  name: string;
  kind: "paper_scout" | "day_plan" | "weekly_review";
  title: string;
  cron: string; // minute hour dom month dow, in `timezone`
  timezone: string;
  enabled: boolean;
  /** How late a missed slot may still run after the hub comes back. */
  graceMinutes: number;
  /** Prompt sent to Hermes as the run input. */
  input: string;
  /** Turns a completed output into a digest; false = only job events. */
  makesDigest: boolean;
};

import { config } from "./config.ts";

const TZ = config.timezone;

export const SCHEDULES: Schedule[] = [
  {
    name: "paper_scout",
    kind: "paper_scout",
    title: "Paper scout",
    cron: "30 7 * * *",
    timezone: TZ,
    enabled: true,
    graceMinutes: 6 * 60,
    input: "Run the paper-scout skill for today and give me the digest.",
    makesDigest: true,
  },
  // Defined so the shape is settled; enable once their skills exist (issue #4 follow-ups).
  {
    name: "evening_plan",
    kind: "day_plan",
    title: "Evening plan",
    cron: "0 21 * * *",
    timezone: TZ,
    enabled: false,
    graceMinutes: 2 * 60,
    input: "Plan tomorrow from my open todos and calendar.",
    makesDigest: true,
  },
  {
    name: "weekly_review",
    kind: "weekly_review",
    title: "Weekly review",
    cron: "0 18 * * 0",
    timezone: TZ,
    enabled: false,
    graceMinutes: 24 * 60,
    input: "Review my week: done todos, digests and ideas; suggest next week's focus.",
    makesDigest: true,
  },
];
