---
version: "0.1.0"
name: RuleShift
description: A read only interface for verifying lending rules and modeling position risk.
colors:
  canvas: "#0b0f14"
  surface: "#111720"
  elevated: "#17202c"
  input: "#080b0f"
  text: "#f1f5f9"
  secondary-text: "#a3b1c4"
  border: "#222d3d"
  primary: "#047857"
  success: "#34d399"
  warning: "#fbbf58"
  risk: "#f87171"
typography:
  body:
    fontFamily: IBM Plex Sans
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
Keep the canvas graphite and panels slate. Use emerald for confirmed matches, amber for uncertainty, and crimson for contradictions or subthreshold health. Pair every state color with a label and reserve the deepest surface for inputs, gauges and audit logs.

## Typography
IBM Plex Sans is used for navigation and explanations. IBM Plex Mono with tabular numerals is used for thresholds, balances, blocks and receipts.

## Layout
Use the same header, live read strip and 1160 pixel shell for every route. On Check, intake and assumptions share one column; verification and impact share the other. On narrow screens, place verification and impact immediately after intake. Keep action labels visible without relying on hover.

## Components
Use explicit verdict badges, segmented extraction controls, a liquidation scale with a labeled 1.00 boundary, and readable receipt links. Model unconfirmed changes as locked, not as plausible outcomes.

## Do's and Don'ts
- Show source and verification scope before projecting health.
- Label user entered collateral and caps as simulation assumptions.
- Never describe an earlier settlement or replay as an action taken by the site.
