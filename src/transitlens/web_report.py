"""Standalone, offline scheduled-service comparison."""

from html import escape
import json
from typing import Any

from transitlens.models import DiffReport


def render_interactive_report(
    report: DiffReport,
    stops_geojson: dict[str, Any],
    routes_geojson: dict[str, Any] | None = None,
) -> str:
    """Render a complete HTML document with inert JSON and no remote resources."""
    s, p = report.summary, report.parameters
    mode = "Same snapshot" if report.feed_a.sha256 == report.feed_b.sha256 else "Different snapshots"
    feeds = "".join(
        f"<div><strong>Feed {key} · {escape(feed.label)}</strong><br>"
        f"{escape(date)} · SHA-256 <code>{escape(feed.sha256[:12])}</code></div>"
        for key, feed, date in (
            ("A", report.feed_a, p.resolved_date_a),
            ("B", report.feed_b, p.resolved_date_b),
        )
    )
    metrics = [
        ("Routes (+/-/~)", f"+{s.routes_added} / -{s.routes_removed} / ~{s.routes_changed}"),
        ("Stops (+/-/~)", f"+{s.stops_added} / -{s.stops_removed} / ~{s.stops_changed}"),
        ("Scheduled Trips Delta", f"{s.trips_delta:+d}"),
        ("Stop Departures Delta", f"{s.departures_delta:+d}"),
        ("Overnight Trips A → B", f"{s.overnight_trips_a} → {s.overnight_trips_b}"),
        ("Ambiguity Warnings", str(s.ambiguity_count)),
    ]
    cards = "".join(f"<div><dt>{label}</dt><dd>{value}</dd></div>" for label, value in metrics)
    warnings = "".join(
        f"<li><strong>{escape(w.code)}</strong> ({escape(w.severity)}) — {escape(w.message)}</li>"
        for w in report.ambiguities
    ) or "<li>None detected.</li>"
    fields = {"route_id", "route_short_name", "route_long_name", "status", "trips_a",
              "trips_b", "trips_delta", "departures_delta"}
    data = {
        "routes": [r.model_dump(include=fields) for r in report.routes],
        "stops": stops_geojson.get("features", []),
        "lines": (routes_geojson or {}).get("features", []),
    }
    publishers = sorted(
        {
            f"{feed.feed_info.get('feed_publisher_name', '')}"
            + (f" ({feed.feed_info.get('feed_publisher_url', '')})" if feed.feed_info.get("feed_publisher_url") else "")
            for feed in (report.feed_a, report.feed_b)
            if feed.feed_info.get("feed_publisher_name")
        }
    )
    footer_parts = ["TransitLens · Changes are calculated as B − A. Map coverage depends on available coordinates."]
    if publishers:
        footer_parts.append("Feed publisher: " + "; ".join(publishers))
    if report.attribution:
        footer_parts.append(report.attribution)
    footer_html = "<br>".join(escape(part) for part in footer_parts)
    # Keep raw-text script parsing safe even for HTML comment and script openers.
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    payload = payload.replace("</", r"<\/").replace("<", r"\u003c").replace(">", r"\u003e").replace("&", r"\u0026")
    note = ""
    if routes_geojson and routes_geojson.get("metadata", {}).get("truncated"):
        note = "<p>Only a subset of route shapes is shown.</p>"
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TransitLens · Scheduled service comparison</title>
<link rel="icon" href="data:,">
<style>{_STYLE}</style>
</head>
<body>
<a class="skip" href="#main">Skip to report</a>
<header><div class="wrap">
<b>TRANSITLENS / GTFS</b>
<h1>Scheduled service comparison</h1>
<p>{mode} · comparison by service date</p>
<div class="feeds">{feeds}</div>
<p>Date resolution mode · {escape(p.date_resolution_mode)}</p>
</div></header>
<main id="main" class="wrap" tabindex="-1">
<p class="notice">{escape(report.metric_disclaimer)}</p>
<dl>{cards}</dl>
<div id="filters" role="group" aria-label="Filter map and routes by status">
<button data-status="all" aria-pressed="true">All</button>
<button data-status="added" aria-pressed="false">Added</button>
<button data-status="removed" aria-pressed="false">Removed</button>
<button data-status="changed" aria-pressed="false">Changed</button>
</div>
<section aria-labelledby="map-title">
<div class="bar"><h2 id="map-title">Network map</h2>
<div><button id="plus" aria-label="Zoom in">+</button>
<button id="minus" aria-label="Zoom out">−</button>
<button id="reset">Reset view</button></div></div>
<div class="plot">
<canvas id="map-canvas" tabindex="0" aria-label="Stops and route shapes" aria-describedby="help"></canvas>
<div id="tip" role="status" hidden></div>
</div>
<div class="bar"><div class="legend"><span class="added">Added</span>
<span class="removed">Removed</span><span class="changed">Changed</span>
<span class="unchanged">Unchanged</span></div><span id="counts" role="status"></span></div>
<p id="help">Drag or use arrow keys to pan. Scroll or press + / − to zoom.
Hover, tap or press Enter to inspect stops. Escape clears the selection.</p>{note}
</section>
<section aria-labelledby="routes-title">
<div class="bar"><h2 id="routes-title">Routes</h2>
<label for="search">Search routes</label>
<input id="search" type="search" placeholder="ID, short or long name"></div>
<table aria-labelledby="routes-title">
<thead><tr>
<th><button data-sort="route_id">Route ID</button></th>
<th>Status</th><th>Trips A</th>
<th><button data-sort="trips_b">Trips B</button></th>
<th aria-sort="descending"><button data-sort="trips_delta" title="Sort by absolute change">|Δ trips|</button></th>
<th>Δ departures</th>
</tr></thead><tbody id="rows"></tbody></table>
<p id="empty" role="status">No matching routes.</p>
</section>
<section><h2>Ambiguities &amp; Caveats</h2><ul>{warnings}</ul></section>
</main>
<footer class="wrap">{footer_html}</footer>
<script type="application/json" id="data">{payload}</script>
<script>{_SCRIPT}</script>
</body></html>
"""


_STYLE = """
*{box-sizing:border-box}
body{margin:0;background:#f2f5f7;color:#162e42;font:15px/1.5 system-ui,sans-serif;
  overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.wrap{width:min(1160px,94%);margin:auto}
header{background:#102e43;color:white;padding:24px 0}
header b{letter-spacing:.14em;color:#83ebd9;font-size:13px}
h1{font-size:clamp(24px,4vw,36px);line-height:1.15;margin:8px 0 20px}
h2{font-size:21px;margin:0 auto 0 0}
p{margin:12px 0 0}
.feeds,dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.feeds div{border-left:3px solid #53d9c2;padding-left:12px}
.notice{background:#daf5ee;color:#114d45;padding:14px;border-radius:8px}
dl{grid-template-columns:repeat(6,minmax(0,1fr));margin:16px 0}
dl div,section{background:white;border:1px solid #d2dce2;padding:16px;border-radius:12px}
dt,#help,footer,#counts{color:#455c6c;font-size:14px}
dd{font-weight:700;font-size:21px;margin:6px 0 0}
section{margin:14px 0}
button,input{background:white;color:inherit;border:1px solid #738695;border-radius:7px;
  padding:8px 12px;font:inherit;max-width:100%;min-height:40px}
button{cursor:pointer;font-weight:600;min-width:40px}
button:hover{background:#e2f2ef}
button[aria-pressed=true],.skip{background:#075e56;color:white}
:focus-visible{outline:3px solid #154dd0;outline-offset:3px;box-shadow:0 0 0 3px white}
.skip{position:absolute;top:-100px;padding:12px}
.skip:focus{top:8px;left:8px}
.bar,#filters,.legend{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.plot{position:relative;margin:16px 0}
canvas{display:block;width:100%;height:clamp(300px,45vh,500px);background:#edf3f5;
  border-radius:8px;touch-action:none;cursor:grab}
canvas:active{cursor:grabbing}
#tip{position:absolute;top:10px;left:10px;background:#102e43;color:white;padding:12px;
  border-radius:8px;max-width:min(300px,92%);max-height:90%;overflow:auto;white-space:pre-line;pointer-events:none}
.added{color:#087044}.removed{color:#b32338}.changed{color:#914e00}.unchanged{color:#495d73}
.legend span:before{content:'● ';font-size:18px}
#counts{margin-left:auto}
table{width:100%;table-layout:fixed;border-collapse:collapse;margin-top:16px}
td,th{text-align:right;border-bottom:1px solid #dde5ea;padding:10px 6px}
:is(td,th):first-child{text-align:left;width:30%}
th{background:#edf3f5}
th button{border:0;background:transparent;padding:4px}
[aria-sort=descending] button:after{content:' ↓'}
[aria-sort=ascending] button:after{content:' ↑'}
td span{display:block;font-weight:700}
footer{padding:10px 0 30px}
@media(max-width:1050px){dl{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:700px){
.feeds{grid-template-columns:1fr}
dl{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
dl div,section{padding:10px}
#filters{gap:5px}#filters button{padding:6px 8px;flex:1}
input{width:100%}
table{font-size:14px}
th,td{padding:6px 2px}
:is(td,th):first-child{width:36%}
:is(td,th):nth-child(2),:is(td,th):nth-child(6){display:none}
td:first-child:after{content:attr(data-extra);display:block;font-size:12px}
}
"""

_SCRIPT = r"""
'use strict';
const byId = id => document.getElementById(id);
const data = JSON.parse(byId('data').textContent);
const search = byId('search');
let statusFilter = 'all', sortKey = 'trips_delta', direction = -1;
const matches = item => statusFilter === 'all' || item.status === statusFilter;
const signed = value => value > 0 ? '+' + value : String(value);

function updateTable() {
  const query = search.value.trim().toLowerCase();
  const routes = data.routes.filter(r => matches(r) &&
    [r.route_id, r.route_short_name, r.route_long_name].some(v => v.toLowerCase().includes(query)));
  const value = r => sortKey === 'trips_delta' ? Math.abs(r.trips_delta) : r[sortKey];
  routes.sort((a,b) => direction * (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0)
    || a.route_id.localeCompare(b.route_id));
  const fragment = document.createDocumentFragment();
  for (const r of routes) {
    const row = document.createElement('tr');
    const name = row.insertCell();
    const id = document.createElement('span');
    id.textContent = r.route_id;
    name.append(id, [r.route_short_name, r.route_long_name].filter(Boolean).join(' · '));
    name.dataset.extra = r.status + ' · Δ departures ' + signed(r.departures_delta);
    const badge = row.insertCell();
    badge.className = r.status;
    badge.textContent = r.status;
    for (const v of [r.trips_a, r.trips_b, signed(r.trips_delta), signed(r.departures_delta)])
      row.insertCell().textContent = v;
    fragment.append(row);
  }
  byId('rows').replaceChildren(fragment);
  byId('empty').hidden = routes.length > 0;
}
search.addEventListener('input', updateTable);
for (const button of document.querySelectorAll('[data-sort]')) {
  button.onclick = () => {
    const key = button.dataset.sort;
    direction = sortKey === key ? -direction : key === 'route_id' ? 1 : -1;
    sortKey = key;
    document.querySelector('[aria-sort]').removeAttribute('aria-sort');
    button.parentElement.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
    updateTable();
  };
}

const canvas = byId('map-canvas'), ctx = canvas.getContext('2d'), tip = byId('tip');
const colors = {added:'#087044', removed:'#b32338', changed:'#914e00', unchanged:'#495d73'};
const valid = c => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])
  && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
const stops = data.stops.filter(f => f.geometry?.type === 'Point' && valid(f.geometry.coordinates));
const lines = data.lines.filter(f => f.geometry?.type === 'LineString' &&
  f.geometry.coordinates?.length >= 2 && f.geometry.coordinates.every(valid));

// Fit the entire network once, using a local equirectangular projection.
let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
function include([x,y]) {
  west = Math.min(west,x); east = Math.max(east,x);
  south = Math.min(south,y); north = Math.max(north,y);
}
for (const line of lines) line.geometry.coordinates.forEach(include);
for (const stop of stops) include(stop.geometry.coordinates);
if (!stops.length && !lines.length) include([0,0]);
const lon = (west+east)/2, lat = (north+south)/2;
const aspect = Math.max(.001, Math.cos(lat*Math.PI/180));
let width, height, scale, zoom = 1, dx = 0, dy = 0, points = [], visibleLines = [];
let drag = null, selected = null;
const x = v => width/2 + dx + (v-lon)*aspect*scale*zoom;
const y = v => height/2 + dy + (lat-v)*scale*zoom;

function draw() {
  ctx.clearRect(0,0,width,height);
  ctx.lineWidth = 3;
  ctx.globalAlpha = .72;
  for (const line of visibleLines) {
    ctx.strokeStyle = colors[line.properties.status] || colors.unchanged;
    ctx.beginPath();
    for (const [a,b] of line.geometry.coordinates) ctx.lineTo(x(a),y(b));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1.5;
  for (const f of points) {
    const [a,b] = f.geometry.coordinates;
    ctx.beginPath();
    ctx.arc(x(a),y(b),selected === f ? 8 : 5,0,2*Math.PI);
    ctx.fillStyle = colors[f.properties.status] || colors.unchanged;
    ctx.fill();
    ctx.strokeStyle = selected === f ? '#102e43' : 'white';
    ctx.stroke();
  }
  if (!points.length && !visibleLines.length) {
    ctx.fillStyle = '#455c6c';
    ctx.font = '15px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText('No matching map features.',width/2,height/2);
  }
}
function resize() {
  width = canvas.clientWidth; height = canvas.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width*ratio; canvas.height = height*ratio;
  ctx.setTransform(ratio,0,0,ratio,0,0);
  scale = Math.min((width-48)/Math.max(.001,(east-west)*aspect),
                   (height-48)/Math.max(.001,north-south));
  draw();
}
function inspect(f) {
  tip.hidden = !f;
  if (!f) return;
  const p = f.properties;
  tip.textContent = p.stop_id + ' · ' + p.stop_name + '\n' + p.status +
    ' · Δ departures ' + signed(p.departures_delta) + '\nMoved ' +
    (p.moved_meters == null ? '—' : p.moved_meters + ' m');
  tip.style.top = y(f.geometry.coordinates[1]) < height/2 ? 'auto' : '10px';
  tip.style.bottom = tip.style.top === 'auto' ? '10px' : 'auto';
}
function select(f) {
  selected = f;
  inspect(f);
  draw();
}
function nearest(e) {
  let best = null, distance = 13;
  for (const f of points) {
    const [a,b] = f.geometry.coordinates;
    const d = Math.hypot(x(a)-e.offsetX,y(b)-e.offsetY);
    if (d <= distance) { best = f; distance = d; }
  }
  return best;
}
function magnify(factor, a = width/2, b = height/2) {
  const next = Math.max(.25, Math.min(256,zoom*factor));
  dx += (a-width/2-dx)*(1-next/zoom);
  dy += (b-height/2-dy)*(1-next/zoom);
  zoom = next;
  select(null);
}
byId('plus').onclick = () => magnify(1.5);
byId('minus').onclick = () => magnify(1/1.5);
byId('reset').onclick = () => { zoom = 1; dx = dy = 0; select(null); };
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  magnify(e.deltaY < 0 ? 1.2 : 1/1.2,e.offsetX,e.offsetY);
}, {passive:false});
canvas.onpointerdown = e => {
  if (!e.isPrimary || e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  drag = {a:e.clientX-dx,b:e.clientY-dy,moved:false};
};
canvas.onpointermove = e => {
  if (!e.isPrimary) return;
  if (!drag) {
    if (!selected) inspect(nearest(e));
    return;
  }
  if (!drag.moved && Math.hypot(e.clientX-drag.a-dx,e.clientY-drag.b-dy)<4) return;
  drag.moved = true;
  dx = e.clientX-drag.a; dy = e.clientY-drag.b;
  select(null);
};
canvas.onpointerup = e => {
  if (!e.isPrimary) return;
  if (drag && !drag.moved) select(nearest(e));
  drag = null;
};
canvas.onlostpointercapture = () => { drag = null; };
canvas.onpointerleave = () => inspect(selected);
canvas.onkeydown = e => {
  const arrows = {ArrowLeft:[40,0],ArrowRight:[-40,0],ArrowUp:[0,40],ArrowDown:[0,-40]};
  if (Object.hasOwn(arrows,e.key)) {
    const [a,b] = arrows[e.key];
    dx += a; dy += b; select(null);
  } else if (e.key === '+' || e.key === '=') magnify(1.5);
  else if (e.key === '-') magnify(1/1.5);
  else if (e.key === 'Escape') select(null);
  else if (e.key === 'Enter' && points.length) {
    const next = points[(points.indexOf(selected)+1)%points.length];
    const [a,b] = next.geometry.coordinates;
    dx += width/2-x(a); dy += height/2-y(b);
    select(next);
  } else return;
  e.preventDefault();
};

const filters = document.querySelectorAll('[data-status]');
function filter(status) {
  statusFilter = status;
  for (const button of filters)
    button.setAttribute('aria-pressed',String(button.dataset.status === status));
  points = stops.filter(f => matches(f.properties));
  visibleLines = lines.filter(f => matches(f.properties));
  byId('counts').textContent = points.length + ' stops · ' + visibleLines.length + ' route shapes';
  select(null);
  updateTable();
}
for (const button of filters) button.onclick = () => filter(button.dataset.status);
resize();
filter('all');
new ResizeObserver(resize).observe(canvas);
"""

