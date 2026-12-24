---
name: Feature request
about: Suggest a metric, export, or MCP tool
title: "[Feature] "
labels: enhancement
assignees: ""
---

## Problem

<!-- Who needs this, and what can they not do today? -->

## Proposed behaviour

<!-- CLI option, Python API, export field, or MCP tool. A sample output helps. -->

## Definition of the metric, if there is one

<!--
Every number must be computed by the deterministic core, so please spell out:
- the GTFS files and fields it uses
- the exact calculation, including units and rounding
- edge cases: missing values, times past 24:00:00, calendar exceptions
-->

## Scope check

- [ ] Works offline and does not need a network request
- [ ] Keeps the MCP server read-only and its responses bounded
- [ ] Describes scheduled service, not ridership or live operations

## Alternatives considered

<!-- Workarounds or other tools you tried. -->
