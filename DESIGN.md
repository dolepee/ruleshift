---
version: "0.1.0"
name: RuleShift
description: A read only interface for verifying lending rules and modeling position risk.
colors:
  canvas: "#0c0e0d"
  surface: "#131614"
  elevated: "#1a1e1b"
  input: "#080a09"
  text: "#f4f3ee"
  secondary-text: "#a1a69f"
  border: "#242925"
  primary: "#f2f4ee"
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
Use warm mineral black and ivory, not an all-green interface. Ivory is the call to action. Emerald confirms a live match or protected outcome, amber signals uncertainty, and crimson signals contradiction or risk. Pair status colors with a label.

## Typography
IBM Plex Sans is used for navigation and explanations. IBM Plex Mono with tabular numerals is used for thresholds, balances, blocks and receipts.

## Layout
Use the same header, live read strip and 1160 pixel shell for every route. Check is one split risk sheet: intake and assumptions on the left, verification and simulation on the right. Keep live values distinct from model estimates. Replay is a trajectory chart beside a decision timeline, with receipts on a separate page. On narrow screens, order each screen by the task, not by desktop columns.

## Components
Frame a whole work area, then use hairline dividers instead of nested cards. Use explicit verdict badges, tabular metric pairs, a 1.00 liquidation boundary, and readable receipt links. Model unconfirmed changes as locked, not as plausible outcomes.

## Do's and Don'ts
- Show source and verification scope before projecting health.
- Label user entered collateral and caps as simulation assumptions.
- Never describe an earlier settlement or replay as an action taken by the site.
