# Diagram rendering options for Session plans

Research for [issue #5](https://github.com/KvassAndVodka/reticle/issues/5). Checked 2026-11-27.

## Question

What is the best way for Reticle to show a diagram of a Session plan? Compare rendering Mermaid directly, converting Mermaid to Excalidraw with `@excalidraw/mermaid-to-excalidraw`, and other options. For each: diagram types, user editing, bundle size, maintenance. Check the Gemini claim about a "v3.x layout engine with no Mermaid runtime dependency".

## Short answer

If agents emit Mermaid text, render it read-only with **Pele** (`pele`), not Mermaid itself. Pele draws the same Mermaid syntax at about one fifth of Mermaid's download size and has no runtime dependencies. If the user must edit the diagram, add **Excalidraw + mermaid-to-excalidraw v3**, which now uses Pele for parsing and layout. If the plan is structured data (steps and dependencies) rather than Mermaid text, **React Flow** gives native, keyboard-reachable nodes, but Reticle must supply the layout.

The Gemini claim is **true**: mermaid-to-excalidraw v3.0.0 replaced Mermaid with Pele, and Mermaid is no longer a dependency.

## Comparison

Bundle sizes are measured locally (see [Method](#method)). "Initial" is the entry chunk; "all" is every chunk the bundler emitted, including ones loaded on demand.

| Option | Version | Diagram types | Editable result | Bundle, min+gzip | Maintenance |
| --- | --- | --- | --- | --- | --- |
| Mermaid | 12.3.0 | 32 documented types | No (SVG output) | initial 12 KB, all 1.5 MB in 107 chunks | Very active; 91k stars, ~2000 open issues |
| Pele | 1.13.0 | Every type built into Mermaid 12.1.0 | No (SVG output) | full 267 KB; flowchart only 58 KB; lazy entry 3 KB | New (repo created 2026-10-05); 23 releases in October 2026 |
| mermaid-to-excalidraw | 3.6.0 | Editable: flowchart, swimlane, sequence, class, ER, state; more in progress | Yes, as Excalidraw elements | converter + Pele: entry 5 KB, all 310 KB | Active; 3.0.0 to 3.6.0 in Oct-Nov 2026 |
| Excalidraw (needed to show/edit the m2e output) | 0.18.1 | n/a (canvas editor) | Yes | entry 255 KB (incl. React), all 2.6 MB | Very active; 136k stars |
| React Flow (`@xyflow/react`) | 13.0.3 | Node graphs only; no Mermaid input | Yes (drag, connect, delete) | 156 KB incl. React (~87 KB over React alone) | Active; 39k stars, 135 open issues |

## Option details

### 1. Render Mermaid directly

- Types: Mermaid documents 32 diagram types, including flowchart, sequence, class, state, ER, Gantt, timeline, kanban, mindmap and block ([mermaid.js.org/intro](https://mermaid.js.org/intro/)). The 12.3.0 package ships one folder per type under `dist/diagrams` ([npm](https://www.npmjs.com/package/mermaid)).
- Editing: output is SVG. The intro page describes no editing of rendered diagrams; editing means editing the text ([mermaid.js.org/intro](https://mermaid.js.org/intro/)).
- Size: 22 runtime dependencies, including d3, cytoscape, elkjs, katex, dagre-d3-es and dompurify ([npm registry, mermaid@12.3.0](https://registry.npmjs.org/mermaid/12.3.0)). Measured: 12 KB initial, 1.5 MB gzip across all lazy chunks.
- Maintenance: last push 2026-11-26, 91k stars, ~2000 open issues ([GitHub API](https://api.github.com/repos/mermaid-js/mermaid)). Latest release 12.3.0 published 2026-11-26 ([npm](https://www.npmjs.com/package/mermaid)).

### 2. Pele (other option found)

- What it is: "Pele renders Mermaid diagrams to SVG. It is small, synchronous, has no runtime dependencies, and uses CSS variables for colors and fonts." Published by the Obsidian team (repo `obsidianmd/pele`, author kepano) ([README](https://github.com/obsidianmd/pele/blob/main/README.md), [npm](https://www.npmjs.com/package/pele)).
- Types: "Pele supports every diagram type built into Mermaid 12.1.0." It targets Mermaid 12.1.0 syntax "with its own layout and visual style", and its parsers are tested against Mermaid's parser specs and with differential fuzzing ([README](https://github.com/obsidianmd/pele/blob/main/README.md)). The 1.13.0 package has 33 diagram modules, matching Mermaid's list (measured from `dist/diagrams`).
- Editing: SVG only, not editable.
- Size: no runtime dependencies ([npm registry](https://registry.npmjs.org/pele/1.13.0)). Measured: 267 KB all types; 58 KB with only flowchart registered via `pele/core`; 3 KB entry with `pele/lazy`, which loads each type on first use ([README](https://github.com/obsidianmd/pele/blob/main/README.md)).
- Fit for Reticle: theming through CSS variables (`--pele-bg`, `--pele-fg`, ...) that "adapt to theme changes without being re-rendered", which suits light/dark mode. It escapes diagram text, filters links and styles, and limits source and output size ([README](https://github.com/obsidianmd/pele/blob/main/README.md), [pele.run/security](https://pele.run/security)). Agent-written Mermaid is untrusted input, so this matters.
- Maintenance: repo created 2026-10-05, 4.9k stars, 56 open issues, last push 2026-10-31 ([GitHub API](https://api.github.com/repos/obsidianmd/pele)). Releases 1.0.1 to 1.13.0 between 2026-10-06 and 2026-10-31 ([npm](https://www.npmjs.com/package/pele?activeTab=versions)). Young project: the API may still move.
- License: `package.json` and `LICENSE` say MIT ([npm](https://www.npmjs.com/package/pele)); GitHub's license detector reports NOASSERTION, probably because the repo also carries Mermaid's MIT specs ([README, License section](https://github.com/obsidianmd/pele/blob/main/README.md)).

### 3. Mermaid to Excalidraw (`@excalidraw/mermaid-to-excalidraw`)

- What it does: converts a Mermaid definition into Excalidraw elements: "shapes, arrows and text you can keep editing, not a picture of the diagram". It is what excalidraw.com runs when you paste Mermaid ([README](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/README.md)).
- Types (docs site): flowcharts (including swimlanes), sequence, class, ER and state become editable elements. "Every other diagram type Pele supports is inserted as a single image." Hexagons, cylinders and parallelograms become rectangles ([supported diagrams](https://plus.excalidraw.com/docs/mermaid-to-excalidraw/supported-diagrams)).
- Types (repo head): the README and the changelog's "Unreleased" section also list Gantt, quadrant and timeline as converted ([CHANGELOG](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/CHANGELOG.md)). The 3.6.0 package already contains `dist/diagrams/gantt.js`, `quadrant.js` and `timeline.js` (measured). Whether 3.6.0 converts these or still inserts an image is **unconfirmed**: the docs and the package disagree.
- Editing: yes, inside an Excalidraw canvas. You must also ship `@excalidraw/excalidraw` (README install step) and call `convertToExcalidrawElements` ([README](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/README.md)). The edited result is Excalidraw JSON; it does not round-trip back to Mermaid (no reverse API is documented; treat as **unconfirmed** beyond that).
- Needs DOM APIs (`DOMParser`): browser or jsdom ([README](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/README.md)).
- Size: 3.6.0 depends only on `pele` 1.13.0, `nanoid` and `@excalidraw/markdown-to-text` ([npm registry](https://registry.npmjs.org/@excalidraw/mermaid-to-excalidraw/3.6.0)). Measured: 5 KB entry, 310 KB across all chunks. The changelog says a first flowchart downloads about 28 KiB (brotli) of converter code, plus Pele's per-type code (~66 KiB brotli for a first flowchart, per v3.1.0) ([CHANGELOG](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/CHANGELOG.md)).
- Maintenance: 921 stars, 26 open issues, last push 2026-11-09 ([GitHub API](https://api.github.com/repos/excalidraw/mermaid-to-excalidraw)). Seven releases from 2.3.0 (2026-10-21) to 3.6.0 (2026-11-04) ([npm](https://www.npmjs.com/package/@excalidraw/mermaid-to-excalidraw?activeTab=versions)). v2 is kept on the `release/2.x` branch ([README](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/README.md)). GitHub Releases stop at v1.1.0; use npm and the changelog for history.

#### Excalidraw itself

- `@excalidraw/excalidraw` 0.18.1 is a React component (peer `react` 17-19) with 31 dependencies ([npm registry](https://registry.npmjs.org/@excalidraw/excalidraw/0.18.1)). Measured: 255 KB entry including React, 2.6 MB across all chunks.
- **Trap:** 0.18.1 pins `@excalidraw/mermaid-to-excalidraw` **2.2.2**, which depends on `mermaid` ^11.12.1 ([npm registry](https://registry.npmjs.org/@excalidraw/mermaid-to-excalidraw/2.3.0) for 2.x deps; `npm ls` shows `mermaid@11.17.2` nested under Excalidraw). So installing Excalidraw today still brings in Mermaid 11 for its built-in "paste Mermaid" feature, beside any v3 converter you add. Some of the 2.6 MB is that copy. Whether a bundler drops it if Reticle never opens that dialog is **unconfirmed**.
- Maintenance: 136k stars, ~3600 open issues, last push 2026-11-26 ([GitHub API](https://api.github.com/repos/excalidraw/excalidraw)).

### 4. React Flow (`@xyflow/react`) (other option found)

- Not a Mermaid renderer. It draws nodes and edges from data you pass in, and the user can drag, connect and delete them ([reactflow.dev](https://reactflow.dev/)). Nodes are ordinary React components, so Reticle's own keyboard handling and styles apply.
- Layout is not included; the docs point to libraries such as dagre or ELK ([reactflow.dev/learn/layouting](https://reactflow.dev/learn/layouting/layouting)). `@dagrejs/dagre` 3.1.4 is MIT, 1.4 MB unpacked ([npm](https://www.npmjs.com/package/@dagrejs/dagre)); `elkjs` 0.12.2 is EPL-2.0 OR GPL-3.0-or-later, 8.2 MB unpacked ([npm](https://www.npmjs.com/package/elkjs)).
- Size: measured 156 KB with React, about 87 KB more than React alone (69 KB).
- Maintenance: 13.0.3 published 2026-11-23, 39k stars, 135 open issues ([npm](https://www.npmjs.com/package/@xyflow/react), [GitHub API](https://api.github.com/repos/xyflow/xyflow)).

### Not evaluated in depth

- **beautiful-mermaid** 1.1.3: MIT, depends on elkjs, last published 2026-02-26 ([npm](https://www.npmjs.com/package/beautiful-mermaid)). Not compared further; its supported types are **unconfirmed**.
- **D2** (`@terrastruct/d2` 0.1.33, MPL-2.0, 60 MB unpacked, last published 2025-08-17) uses its own language, not Mermaid ([npm](https://www.npmjs.com/package/@terrastruct/d2)). Its browser bundle size is **unconfirmed**.

## The Gemini claim

Claim: mermaid-to-excalidraw has a "v3.x layout engine with no Mermaid runtime dependency".

**Confirmed.** The v3.0.0 changelog says: "Diagrams are parsed and laid out by Pele instead of Mermaid, which is no longer a dependency. Layouts differ from v2's." It also removed the `engine` and `startOnLoad` options ([CHANGELOG](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/CHANGELOG.md)). The npm metadata agrees: 2.3.0 depends on `mermaid` and `@mermaid-js/parser`; 3.6.0 depends on `pele` and has no Mermaid package ([2.3.0](https://registry.npmjs.org/@excalidraw/mermaid-to-excalidraw/2.3.0), [3.6.0](https://registry.npmjs.org/@excalidraw/mermaid-to-excalidraw/3.6.0)). The README says: "No Mermaid runtime: Pele parses and lays diagrams out without rendering them into the page" ([README](https://github.com/excalidraw/mermaid-to-excalidraw/blob/master/README.md)).

Precision: the layout engine is a separate package (Pele), not part of mermaid-to-excalidraw. And the Excalidraw component itself (0.18.1) still pulls in Mermaid 11 through its pinned v2 converter (see above).

## Unconfirmed

- Whether mermaid-to-excalidraw 3.6.0 converts Gantt, quadrant and timeline to editable elements (repo README and package files say yes; docs site says Gantt is an image).
- Whether a bundler removes Excalidraw 0.18.1's nested Mermaid 11 when the paste-Mermaid dialog is unused.
- That Excalidraw edits cannot be converted back to Mermaid (no reverse API found in the README; not proven absent).
- beautiful-mermaid's supported diagram types; D2's browser bundle size.
- Pele's long-term API stability (project is under two months old).

## Method

Installed the exact versions in the table with `npm i --ignore-scripts` in a scratch folder. Bundled one small entry per option with esbuild (`--bundle --minify --format=esm --splitting`, `NODE_ENV=production`) and measured each output with `gzip -9`. Numbers exclude CSS and fonts. Real app numbers will differ with the bundler and the diagram types used; the ratios are the useful part. Repository stats come from the GitHub REST API and package metadata from the npm registry on 2026-11-27.
