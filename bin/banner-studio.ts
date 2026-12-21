#!/usr/bin/env node
import { BannerStudioApp } from "../src/tui/banner-studio.ts";

if (!process.stdout.isTTY) {
  console.error("tio boot graphic studio requires an interactive TTY.");
  process.exit(1);
}

const app = new BannerStudioApp({ cwd: process.cwd() });
app.start();
