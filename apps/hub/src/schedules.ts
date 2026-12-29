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
  {
    name: "evening_plan",
    kind: "day_plan",
    title: "Evening plan",
    cron: "0 21 * * *",
    timezone: TZ,
    enabled: true,
    graceMinutes: 2 * 60,
    input: "Run the evening-plan skill and give me tomorrow's plan.",
    makesDigest: true,
  },
  {
    name: "weekly_review",
    kind: "weekly_review",
    title: "Weekly review",
    cron: "0 18 * * 0",
    timezone: TZ,
    enabled: true,
    graceMinutes: 24 * 60,
    input: "Run the weekly-review skill and give me this week's review.",
    makesDigest: true,
  },
];
