# Secretaria Cururu v2 — Implementation Plan

**Spec:** [`docs/superpowers/specs/2026-12-30-secretaria-cururu-assistant-design.md`](../specs/2026-12-30-secretaria-cururu-assistant-design.md)  
**Branch:** `feat/cururu-assistant-v2`  
**Execution:** 4 parallel subagents (disjoint file ownership) + Coordinator integration, tests, verification & PR.

## Phase 0 — Coordinator Setup
- [x] Branch `feat/cururu-assistant-v2` created from `main`.
- [x] Upgrade `@google/genai` to `^3.8.0` and install workspace dependencies.
- [x] Save approved spec & implementation plan.
- [x] Add live capture, 50/50 split, anomaly insight schemas and BI fallback helpers to `@secretaria/shared`.

## Phase 1 — Parallel Agents
- [ ] **Agent 1 (Parser, Competência, Drive & DB Cleanup):** `receipt-parser.ts`, `reconciliation.ts`, `pdf-extractor.ts` + live Google Drive audit/reorganization + production DB provider/cycle sync.
- [ ] **Agent 2 (Drive Watcher, Storage Fix & Worker Live-Logs):** `drive.ts`, `drive-watcher.ts`, `engine.ts`, `reconcile.ts`, `daily_reconcile.yml`, `weekly_wakeup.yml`, `0004_assistant_and_live_capture.sql`.
- [ ] **Agent 3 (Cururu Assistant, Anomalies, 50/50 & Telegram):** `house-analyzer.ts`, `cururu-agent.ts`, `telegram.ts`.
- [ ] **Agent 4 (Live Status API & Dashboard UI):** `github-trigger.ts`, `LiveCapturePanel.tsx`, `index.css`, `App.tsx`, `MonthlyOverview.tsx`, `MonthlyIndividualBreakdownSection.tsx`, `AuditLogsView.tsx`.

## Phase 2 — Integration, Verification & PR
- [ ] Wire `POST /api/assistant/wake-up`, `GET /api/workflows/live`, `POST /api/workflows/trigger` (`QUEUED` log), and `GET /api/dashboard/state` (`splitSummary`, `anomalies`) in `server.ts` & `index.ts`.
- [ ] Add/update Vitest unit & integration tests across all 4 workspace packages.
- [ ] Run `pnpm build`, `pnpm typecheck`, and `pnpm test` (all green).
- [ ] Commit, push `feat/cururu-assistant-v2`, and open PR.
