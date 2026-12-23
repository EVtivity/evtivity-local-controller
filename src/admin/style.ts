// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The admin page's one stylesheet, served same-origin at `/admin.css` (the CSP allows no inline
 * style). No framework, no font or image request beyond the page's own logo. The neutral, border,
 * destructive and tone colors, the radius and the font stack are the EVtivity operator
 * dashboard's Default theme tokens (light and dark); the primary is the green of the EVtivity
 * logo. Light and dark follow the system setting.
 */
export const ADMIN_CSS = `:root{color-scheme:light dark;
--bg:hsl(210 40% 98%);--surface:hsl(0 0% 100%);--text:hsl(222.2 84% 4.9%);--subtle:hsl(210 40% 96.1%);--muted:hsl(215.4 16.3% 42%);--border:hsl(214.3 31.8% 91.4%);--control:hsl(215 16% 57%);
--primary:#15803d;--primary-hover:#166534;--primary-fg:#fff;--primary-soft:hsl(142 76% 94%);--primary-text:#166534;
--danger:hsl(0 84.2% 48%);--danger-text:hsl(0 84.2% 44%);--danger-soft:hsl(0 86% 97%);--danger-fg:hsl(210 40% 98%);
--warning-text:hsl(26 90% 35%);--warning-soft:hsl(48 96% 93%);
--ring:#22c55e;--radius:.5rem;--shadow:0 1px 3px 0 rgb(0 0 0 / .1),0 1px 2px -1px rgb(0 0 0 / .1);
--font:Inter,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;--mono:"JetBrains Mono","Fira Code",Consolas,ui-monospace,monospace;
--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px}
@media (prefers-color-scheme:dark){:root{
--bg:hsl(222.2 84% 4.9%);--surface:hsl(217.2 32.6% 11%);--text:hsl(210 40% 98%);--subtle:hsl(217.2 32.6% 17.5%);--muted:hsl(215 20.2% 65.1%);--border:hsl(217.2 32.6% 17.5%);--control:hsl(215 20% 45%);
--primary:#22c55e;--primary-hover:#4ade80;--primary-fg:hsl(222.2 84% 4.9%);--primary-soft:hsl(142 60% 14%);--primary-text:#4ade80;
--danger:hsl(0 84.2% 60.2%);--danger-text:hsl(0 84.2% 64%);--danger-soft:hsl(0 60% 14%);--danger-fg:hsl(222.2 84% 4.9%);
--warning-text:hsl(37.7 92.1% 50%);--warning-soft:hsl(32 60% 13%);--shadow:none}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:400 14px/1.5 var(--font);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
a{color:var(--primary-text);text-underline-offset:2px}
a:hover{text-decoration-thickness:2px}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
p{margin:0 0 var(--s3)}
p:last-child{margin-bottom:0}
code,.mono{font-family:var(--mono);font-size:13px}

/* Header and nav */
.top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2) var(--s4);padding:var(--s3) var(--s5);background:var(--surface);border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:var(--s2);margin:0;color:var(--text);text-decoration:none}
.brand img{display:block;width:32px;height:32px}
.wordmark{font-size:18px;font-weight:700;letter-spacing:-.01em}
.product{color:var(--muted);font-size:14px;font-weight:500;padding-left:var(--s2);border-left:1px solid var(--border)}
.who{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin:0}
.identity{font-family:var(--mono);font-size:13px;color:var(--text)}
nav{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2);padding:var(--s2) var(--s5);background:var(--surface);border-bottom:1px solid var(--border)}
nav ul{display:flex;flex-wrap:wrap;gap:var(--s1);margin:0;padding:0;list-style:none}
nav a{display:block;padding:6px var(--s3);border-radius:calc(var(--radius) - 2px);color:var(--muted);font-weight:500;text-decoration:none}
nav a:hover{background:var(--subtle);color:var(--text)}
nav a[aria-current="page"]{background:var(--primary-soft);color:var(--primary-text);font-weight:600}
nav form .actions{margin:0}

/* Page */
main{max-width:1120px;margin:0 auto;padding:var(--s5)}
.page-head{margin:0 0 var(--s5)}
h1{margin:0;font-size:24px;line-height:32px;font-weight:700;letter-spacing:-.01em}
.lead{margin:var(--s1) 0 0;color:var(--muted)}
h2{margin:0 0 var(--s4);font-size:16px;line-height:24px;font-weight:600}
h3{margin:0;font-size:15px;line-height:22px;font-weight:600}
.section-title{margin:var(--s6) 0 var(--s4);font-size:18px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:var(--s5);margin:0 0 var(--s5)}
.card > h2:first-child{padding-bottom:var(--s3);border-bottom:1px solid var(--border)}
.note,.hint{color:var(--muted)}
.hint{margin:0;font-size:13px;line-height:18px}

/* Summary tiles */
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:var(--s4);margin:0 0 var(--s5)}
.tile{display:flex;flex-direction:column;gap:var(--s2);background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:var(--s4) var(--s5)}
.tile-label{margin:0;color:var(--muted);font-size:13px;font-weight:500}
.tile-value{margin:0;font-size:20px;line-height:28px;font-weight:700;overflow-wrap:anywhere}
.tile-value.small{font-size:14px;line-height:20px;font-weight:500;font-family:var(--mono)}
.tile p{margin:0}
.tile .hint a{font-weight:500}

/* Badges */
.badge{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12px;line-height:18px;font-weight:600;white-space:nowrap;border:1px solid transparent}
.badge::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.badge.ok{background:var(--primary-soft);color:var(--primary-text)}
.badge.off{background:var(--subtle);color:var(--muted)}
.badge.bad{background:var(--danger-soft);color:var(--danger-text)}
.badge.warn{background:var(--warning-soft);color:var(--warning-text)}
.badge.info{background:var(--subtle);color:var(--text)}
.badge.plain::before{display:none}

/* Banners */
.banner{display:flex;gap:var(--s3);align-items:flex-start;padding:var(--s3) var(--s4);border:1px solid;border-radius:var(--radius);margin:0 0 var(--s5);font-weight:500}
.banner ul{margin:0;padding-left:18px}
.banner.ok{border-color:var(--primary);background:var(--primary-soft);color:var(--primary-text)}
.banner.bad{border-color:var(--danger);background:var(--danger-soft);color:var(--danger-text)}
.banner.warn{border-color:var(--warning-text);background:var(--warning-soft);color:var(--warning-text)}
.empty-state{padding:var(--s5);border:1px dashed var(--border);border-radius:var(--radius);color:var(--muted);text-align:center}
.empty-state strong{display:block;color:var(--text);margin-bottom:var(--s1)}

/* Forms */
.grid{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s4) var(--s5)}
@media (min-width:720px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.grid .wide{grid-column:1 / -1}}
.field{display:flex;flex-direction:column;gap:6px;min-width:0;margin:0 0 var(--s4)}
.grid .field{margin:0}
.field label{font-weight:500}
.unit{color:var(--muted);font-weight:400}
.req{color:var(--danger-text);font-weight:600}
input:not([type="checkbox"]),select,textarea{width:100%;min-height:40px;padding:8px 12px;border:1px solid var(--control);border-radius:calc(var(--radius) - 2px);background:var(--surface);color:var(--text);font:inherit;transition:border-color .15s,box-shadow .15s}
input:not([type="checkbox"]):hover,select:hover,textarea:hover{border-color:var(--text)}
input:not([type="checkbox"]):focus-visible,select:focus-visible,textarea:focus-visible{outline:none;border-color:var(--ring);box-shadow:0 0 0 3px color-mix(in srgb,var(--ring) 35%,transparent)}
textarea{min-height:9em;font-family:var(--mono);font-size:13px;line-height:1.45;resize:vertical}
[aria-invalid="true"]{border-color:var(--danger)!important}
.field-error{margin:0;color:var(--danger-text);font-size:13px;font-weight:600}
.check{display:grid;grid-template-columns:auto 1fr;gap:2px var(--s2);align-items:start;margin:var(--s4) 0}
.check input{margin:2px 0 0;width:18px;height:18px;accent-color:var(--primary)}
.check label{font-weight:500}
.check .hint{grid-column:2}
.actions{display:flex;flex-wrap:wrap;gap:var(--s2);margin:var(--s5) 0 0}
.btn{white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;min-height:40px;padding:0 var(--s4);border:1px solid transparent;border-radius:calc(var(--radius) - 2px);font:inherit;font-weight:600;cursor:pointer;text-decoration:none;transition:background-color .15s,border-color .15s,color .15s}
.btn.primary{background:var(--primary);color:var(--primary-fg)}
.btn.primary:hover{background:var(--primary-hover)}
.btn.secondary{background:var(--surface);border-color:var(--control);color:var(--text)}
.btn.secondary:hover{background:var(--subtle)}
.btn.danger{background:var(--danger);color:var(--danger-fg)}
.btn.danger:hover{filter:brightness(.92)}
.btn-row{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:flex-start;margin-top:var(--s4)}
.btn-row > form .actions,.btn-row > details{margin:0}

/* Confirmation step of a destructive action (no script) */
.confirm > summary{list-style:none;display:inline-flex;align-items:center;min-height:40px;padding:0 var(--s4);border:1px solid var(--danger);border-radius:calc(var(--radius) - 2px);color:var(--danger-text);font-weight:600;cursor:pointer}
.confirm > summary::-webkit-details-marker{display:none}
.confirm > summary:hover{background:var(--danger-soft)}
.confirm[open] > summary{margin-bottom:var(--s3)}
.confirm-box{padding:var(--s4);border:1px solid var(--danger);border-radius:var(--radius);background:var(--danger-soft)}
.confirm-box .check{margin:var(--s3) 0 0}
.confirm-box .actions{margin-top:var(--s3)}

/* Collapsed add forms */
.more{margin:var(--s4) 0 0;border:1px dashed var(--border);border-radius:var(--radius);padding:var(--s3) var(--s4)}
.more > summary{cursor:pointer;font-weight:600;color:var(--primary-text)}
.more[open] > summary{margin-bottom:var(--s4)}

/* Tables */
.table-wrap{overflow-x:auto;border:1px solid var(--border);border-radius:var(--radius)}
table{border-collapse:collapse;width:100%}
th,td{padding:10px var(--s4);border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
tr:last-child > th,tr:last-child > td{border-bottom:0}
thead th{background:var(--subtle);font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;white-space:nowrap}
tbody th{width:34%;font-weight:500;color:var(--muted)}
tbody tr:hover > td,tbody tr:hover > th{background:color-mix(in srgb,var(--subtle) 60%,transparent)}
.empty{color:var(--muted);text-align:center}

/* Panel layout: tree beside the forms */
.layout-split{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s5)}
@media (min-width:960px){.layout-split{grid-template-columns:300px minmax(0,1fr)}.tree-card{position:sticky;top:var(--s4)}}
.tree-card{align-self:start}
.tree,.tree ul{list-style:none;margin:0;padding:0}
.tree ul{margin-left:9px;padding-left:var(--s4);border-left:1px solid var(--border)}
.tree li{margin:var(--s1) 0}
.tree a{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 6px;border-radius:calc(var(--radius) - 2px);color:var(--text);text-decoration:none}
.tree a:hover{background:var(--subtle)}
.tree .meta{color:var(--muted);font-size:12px}
.node-card{scroll-margin-top:var(--s4)}
.node-head{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin:0 0 var(--s4);padding-bottom:var(--s3);border-bottom:1px solid var(--border)}
.node-head .meta{color:var(--muted);font-family:var(--mono);font-size:12px}
.node-card .node-card{margin:var(--s5) 0 0;box-shadow:none;background:var(--bg)}

/* Sign-in and first run */
.auth{max-width:440px;margin:var(--s6) auto}
.auth-brand{display:flex;flex-direction:column;align-items:center;gap:var(--s2);margin:0 0 var(--s5);text-align:center}
.auth-brand img{width:64px;height:64px}
.auth-brand .wordmark{font-size:22px}
.auth h1{font-size:20px;line-height:28px;margin-bottom:var(--s4)}
.auth .btn{width:100%}

@media (max-width:640px){
.top,nav{padding-left:var(--s4);padding-right:var(--s4)}
main{padding:var(--s4)}
.card{padding:var(--s4)}
h1{font-size:20px;line-height:28px}
.product{display:none}
nav a{padding:6px 10px}
tbody th{width:auto}
nav{flex-wrap:nowrap;gap:var(--s2)}
nav ul{flex-wrap:nowrap;overflow-x:auto;flex:1 1 auto;min-width:0;scrollbar-width:thin}
nav li{flex:0 0 auto}
.auth{margin:var(--s4) auto}
}
`;
