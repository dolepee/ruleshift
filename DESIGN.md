---
version: "0.1.0"
name: RuleShift
description: A read only interface for verifying lending rules and modeling position risk.
colors:
  canvas: "#070b09"
  surface: "#0d1411"
  elevated: "#131c18"
  input: "#050807"
  text: "#f3f2ec"
  secondary-text: "#a3afa8"
  border: "#1e2a24"
  primary: "#10b981"
  success: "#34d399"
  brass: "#e2b96f"
  risk: "#fb7185"
typography:
  body:
    fontFamily: Plus Jakarta Sans
    fontSize: 15px
    lineHeight: 1.5
  telemetry:
    fontFamily: IBM Plex Mono
    fontWeight: 500
---
# RuleShift
## Overview
RuleShift is a lending risk terminal. It reads a test market, models an example position and presents previously recorded transactions. These are distinct states, never interchangeable claims.

## Colors
Midnight pine gives the base surfaces depth. Jade belongs on the signature action and confirmed outcomes. Burnished brass identifies context and caution; coral identifies contradictions and liquidation risk. Every state retains a written label.

## Typography
Plus Jakarta Sans is used for navigation and explanations. IBM Plex Mono with tabular numerals is used for thresholds, balances, blocks and receipts.

## Layout
Use the same header, live read strip and 1160 pixel shell for every route. Check is one split risk sheet: intake and assumptions on the left, verification and simulation on the right. Keep live values distinct from model estimates. Replay is a trajectory chart beside a decision timeline, with receipts on a separate page. On narrow screens, order each screen by the task, not by desktop columns.

## Components
Frame a whole work area, then use hairline dividers instead of nested cards. Use explicit verdict badges, tabular metric pairs, a 1.00 liquidation boundary, and readable receipt links. Model unconfirmed changes as locked, not as plausible outcomes.

## Do's and Don'ts
- Show source and verification scope before projecting health.
- Label user entered collateral and caps as simulation assumptions.
- Never describe an earlier settlement or replay as an action taken by the site.
