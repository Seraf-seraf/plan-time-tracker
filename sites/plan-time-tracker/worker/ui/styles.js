import { orbit } from './orbit.js';

export const UI_STYLES = `
:root {
  color-scheme: dark;
  --text: #f5f5ff;
  --muted: #b7bcd5;
  --accent: #c6b6ff;
  --line: #c7d3ff24;
  --glass: linear-gradient(115deg,#35395754,#171b3561 50%,#3f34543d),#0b1026a8;
  --glint: inset 0 1px 0 #f7f9ff26,inset 0 -1px 0 #9cafff0c,0 16px 42px -16px #02041575;
  --radius: 26px;
  --space: clamp(18px,3vw,32px);
  --digits: "Host Grotesk",system-ui,sans-serif;
}
* { box-sizing:border-box; min-width:0 }
html { background:#060918; scroll-padding:24px }
body {
  margin:0;
  color:var(--text);
  font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;
  overflow-wrap:anywhere;
  min-height:100vh;
  -webkit-font-smoothing:antialiased;
  isolation:isolate;
}
.sky,.stars { position:fixed; inset:0; z-index:-1; pointer-events:none; overflow:hidden }
.sky {
  background:linear-gradient(180deg,#04071745,transparent 30%,#0609180a 65%,#060918b8),
    url("${orbit}") center top / max(100%,1080px) auto no-repeat,#060918;
}
.stars i { position:absolute; width:2px; height:2px; background:white; border-radius:50%; opacity:.45; box-shadow:0 0 6px 1px #b3bffc }
.stars i:nth-child(4n) { width:3px; height:3px; box-shadow:0 0 8px 2px #b792ff }
@keyframes float-star {
  0%,100% { opacity:.15; transform:translate3d(0,0,0) }
  55% { opacity:.82; transform:translate3d(15px,-36px,0) }
}
@media (prefers-reduced-motion:no-preference) {
  .stars i { animation:float-star 16s ease-in-out infinite }
  button { transition:background-color .18s,box-shadow .18s,transform .18s,color .18s }
  button:active:not(:disabled) { transform:scale(.97) }
}
.hidden,[hidden] { display:none!important }
.visually-hidden,.model-visually-hidden { position:absolute; width:1px; height:1px; clip-path:inset(50%); overflow:hidden }
.shell { width:min(1136px,92%); margin-inline:auto }
main.shell { padding:30px 0 88px }
.top { display:flex; align-items:center; justify-content:space-between; gap:16px; padding-top:28px }
h1,h2,h3,h4,h5,p,dl,dd { margin:0 }
h1,h2,h3,h4,h5 { font-weight:600; line-height:1.24; letter-spacing:-.03em; text-wrap:pretty }
h1 { display:flex; align-items:center; gap:10px; font-size:clamp(20px,2vw,25px); white-space:nowrap }
h1 svg { width:40px; height:40px; flex:none }
h2 { font-size:clamp(20px,2vw,24px) }
h3 { font-size:20px }
h4 { font-size:18px }
h5 { font-size:16px }
p:empty,.form-error:empty { display:none }
a { color:var(--accent); text-underline-offset:3px }
.muted,.row-meta,.stage-chart-note,.model-muted,.atlm-note,.model-context,.atlm-feature-hint,dt,small { color:var(--muted); font-size:14px }
button,input,textarea,select { color:inherit; font:inherit; max-width:100%; min-height:44px }
button,summary { cursor:pointer; touch-action:manipulation; overflow-wrap:anywhere }
button {
  background:#e9ecff0e;
  border:1px solid #dfe3ff29;
  box-shadow:inset 0 1px 0 #ffffff0f;
  border-radius:100px;
  padding:10px 17px;
  font-size:14px;
  font-weight:550;
  line-height:1.25;
}
button svg { width:19px; height:19px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; flex:none }
button:hover:not(:disabled) { background-color:#e4e6ff20 }
button:disabled { opacity:.5; cursor:default }
:focus-visible { outline:3px solid #aca4ff; outline-offset:3px }
.primary,.features-open {
  color:#141128;
  background:linear-gradient(140deg,#f0e9ff 0%,#cbbaff 34%,#b0a5ff 88%);
  border-color:#ece6ff91;
  box-shadow:inset 0 2px 3px #ffffff5e,0 6px 25px #7352e533;
}
:is(.primary,.features-open):hover:not(:disabled) { box-shadow:0 0 26px #ad94ff77; filter:brightness(1.09) }
.danger,.error,.form-error,.model-status-invalid { color:#ffb1c2 }
.delete-action { position:relative; font-size:0; width:44px; padding:0; color:var(--muted); background:none; box-shadow:none; border-color:transparent }
.delete-action::before {
  content:"";
  display:inline-block;
  width:18px; height:18px;
  background:currentColor;
  mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linejoin='round' stroke-linecap='round'%3E%3Cpath d='M3 6h18M9 6V3h6v3M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7'/%3E%3C/svg%3E") center/contain;
}
.delete-action:hover:not(:disabled) { color:#ffaebe; background-color:#ff729b12 }
.nav,.panel,.deck-controls,.tracker-card,.modalbox,.feature-dialog,.toast {
  background:var(--glass);
  border:1px solid #d7ddff26;
  border-top-color:#e1e7ff42;
  box-shadow:var(--glint);
  border-radius:var(--radius);
  backdrop-filter:blur(26px) saturate(145%);
  -webkit-backdrop-filter:blur(26px) saturate(145%);
}
.nav { display:flex; padding:5px; gap:3px; border-radius:40px; background-color:#161a335c }
.nav button,#newPlan { display:flex; align-items:center; justify-content:center; gap:9px }
.nav button { color:#c1c7df; background:none; box-shadow:none; border-color:transparent }
.nav button[aria-current="page"],.deck-arrow,.context-switch[aria-pressed="true"] {
  color:white;
  background:linear-gradient(155deg,#fff3,#b2b9ff19 54%,#b2b6ff33);
  border-color:#fff3;
  box-shadow:inset 1px 1px 1px #ffffff42,inset -1px -1px 2px #ffffff21,0 3px 12px #07072740;
}
#newPlan { padding-inline:20px }

#view-deleted,#view-analytics,#view-settings { display:grid; gap:20px }

.panel { padding:var(--space) }

.row { display:flex; align-items:center; gap:16px; padding:16px 0; flex-wrap:wrap }
.row:last-child { padding-bottom:0 }
.timer { font-weight:600; color:#8cebd7; font-variant-numeric:tabular-nums }
.daily-time { color:#d5d9ec; font-size:14px; padding:10px 16px; border-radius:24px; background:#0b1026d9 }
.daily-time strong { color:var(--text); font-weight:550 }
#view-plans>.toolbar { align-items:center; gap:10px }
#runningOnly { display:flex; align-items:center; gap:8px; background:#0b1026a8 }
#runningOnly[aria-pressed=true] { border-color:#8cebd7; color:#8cebd7 }
#activeCount { font:500 14px/24px var(--digits); border-radius:16px; padding:0 9px; color:#a0f4e3; background:#63f1c81a }
.list>p { padding:8px 0 4px }

.row+.row,.analytics-plan+.analytics-plan { border-top:1px solid var(--line) }

.plan-open,.tracker-card-toggle { padding:0; background:none; border:0; box-shadow:none; text-align:left; font-size:inherit; color:inherit; line-height:1.35 }
.plan-open { display:grid; gap:4px; flex:1 1 220px }

.plan-open:hover:not(:disabled),.tracker-card-toggle:hover:not(:disabled) { background:transparent; color:var(--accent) }
.row-meta { font-weight:400; font-size:13px }
.row-title { font-weight:550; color:inherit }
.row-right,.toolbar,.actions,.pager,.pager-controls,.atlm-controls,.atlm-heading,.step-tools,.step-status-form,.feature-dialog footer,.feature-dialog header {
  display:flex; gap:10px; align-items:center; flex-wrap:wrap;
}
.row-right { gap:8px }
.badge,.tracker-card-status,.model-status { display:inline-flex; gap:7px; align-items:center; border-radius:22px; background:#b3baff16; color:#d5daff; font-size:13px; font-weight:500; padding:6px 12px; letter-spacing:normal }
.badge::before,.tracker-card-status::before { content:""; width:6px; height:6px; border-radius:50%; background:currentColor }
.running,.completed,[data-status="DONE"] .tracker-card-status,[data-status="RUNNING"] .tracker-card-status,.model-status-active { background:#5de9c415; color:#8cebd7 }
.paused,[data-status="BLOCKED"] .tracker-card-status { color:#ffd19b; background:#ffc58016 }
.pager { display:grid; grid-template-columns:1fr auto 1fr; font-size:14px; color:var(--muted); margin-top:18px }
.pager-controls { grid-column:2; justify-self:center }
.pager-arrow,.deck-arrow { width:44px; padding:0; display:grid; place-items:center }
.toolbar { align-items:flex-end; gap:14px }
.toolbar>h2,.feature-dialog h2 { flex:1 }
#view-plans>.toolbar{margin-bottom:16px}
#view-plans { display:flex; flex-direction:column }
.period-toggle,.short-position { display:none }
#plans,#deleted { padding:4px var(--space) 22px; margin-top:16px; border-radius:var(--radius); background:#10152bd9; border:1px solid var(--line) }
#deleted { padding:0; background:none; border:0 }
#backSettings { justify-self:start }
#view-detail{display:grid;gap:16px}
#view-detail>#backPlans{justify-self:start}
#planDetail { background:none; border:0; box-shadow:none; backdrop-filter:none; padding:0; display:grid; grid-template-columns:1fr auto auto; gap:10px; align-items:center }
#planDetail>* { grid-column:1/-1 }
#planDetail>h2 { grid-column:1; grid-row:1; font-size:clamp(25px,3.2vw,36px); letter-spacing:-.035em; text-shadow:0 2px 8px #020318 }
#planDetail>.detail-delete { grid-column:3; grid-row:1 }
.detail-delete .delete-action { background:#0c1028cc; color:#e5e7ff; border-color:var(--line) }
.detail-delete .delete-action:hover { background:#361e38; color:#ffaebe }
#planDetail>.plan-completion-actions { grid-column:2; grid-row:1 }
#planDetail>p { font-size:14px; color:#d3d5ed; text-shadow:0 1px 4px #040519 }
#planDetail>details,.plan-source,.finish-exception { border-bottom:1px solid var(--line) }
.tracker-section { margin:12px 0 0; display:grid; gap:12px }
.tracker-section>p:not(:empty) { padding:8px 14px; color:#9cf4df; background:#10142ecc; border-radius:12px }
.tracker-section>p.error { color:#ffb1c2 }
.tracker-list { display:grid; gap:16px }
.deck-controls { border-radius:40px; padding:5px; display:flex; align-items:center; gap:6px; width:fit-content; max-width:100%; flex-wrap:wrap }
.deck-controls h3 { padding:0 10px; text-align:center; font-size:15px; min-width:106px; letter-spacing:normal }
.deck-controls button:last-child { font-size:22px; width:44px; padding:0; background:none; box-shadow:none; border-color:transparent }
.deck-arrow { font:27px/1 Arial,sans-serif }
.deck-viewport { border-radius:var(--radius); overflow:clip }
.tracker-card { padding:var(--space); background-color:#0d122ac7; touch-action:pan-y pinch-zoom }
.tracker-card h4{min-width:0;overflow-wrap:anywhere}
.step-header { display:flex; align-items:center; gap:18px }
.step-header h3 { flex:1; min-width:0 }
.step-header .tracker-card-toggle { width:fit-content; max-width:100% }
.tracker-card-toggle { display:flex; width:100%; align-items:center; gap:12px; font-size:clamp(21px,2vw,24px); letter-spacing:-.02em }
.tracker-card-toggle>strong { flex:1; font-weight:600 }
.tracker-card-toggle>span:last-child { color:var(--muted); font-size:16px }
.plan-prose { margin:20px 0; line-height:1.65; color:#e1e4f4 }
.plan-prose :is(h2,h3,h4) { margin:1.3em 0 .45em; color:white }
.plan-prose :first-child { margin-top:0 }
.plan-prose p+p { margin-top:12px }
.plan-prose ul,.plan-prose ol { padding-left:1.45em }
.plan-prose p { white-space:pre-line }
pre,code { font:14px/1.55 ui-monospace,monospace; white-space:pre-wrap; overflow-wrap:anywhere }
pre { margin:12px 0; background:#050b1ba8; padding:14px; border-radius:12px }
code { color:#dbceff }
.plan-table-scroll,.atlm-table-wrap { max-width:100%; overflow:auto; touch-action:pan-x pan-y; scrollbar-color:#8885b3 transparent }
table { width:100%; border-collapse:collapse; text-align:left; font-size:14px; table-layout:fixed }
td,th { padding:10px 8px; border-bottom:1px solid var(--line); vertical-align:top; overflow-wrap:anywhere }
th { color:#ced2ec }
.step-tools { margin-top:12px; border-top:1px solid var(--line); padding-top:16px }
@media (min-width:960px) {
  .document-step .tracker-card-body { display:grid; grid-template-columns:1fr auto; align-items:end; column-gap:18px }
  .document-step .plan-prose,.document-step .step-forecast:has(details[open]) { grid-column:1/-1 }
  .step-tools { grid-column:2; margin-top:0; border-top:0; padding-top:0 }
  .step-status-form .field { width:200px }
}
.step-status-form { align-items:end; flex:1; justify-content:flex-end }
.step-status-form .field { flex:0 1 200px }
.status-caption { display:flex; gap:5px; justify-content:space-between; align-items:center; flex-wrap:wrap }
.draft-hint { font-size:13px; color:#ffd19b }
.step-status-form .form-error { flex-basis:100% }
summary { line-height:1.5; min-height:44px; padding:11px 0; font-size:15px; font-weight:500; color:#d9dbef }
summary::marker { color:var(--accent) }
summary:hover { color:white }
details[open] { padding-bottom:12px }
details>form { margin:8px 0 }
.form,.tracker-form:not(.step-status-form),.field,.feature-items,.proof-fields { display:grid; gap:14px }
.field,.model-report-field { gap:6px; color:#d2d7ee; font-size:14px }
input,select,textarea { width:100%; background:#060b20a8; border:1px solid #d9e1ff33; border-radius:13px; padding:10px 12px; font-size:16px; color:#fafaff; line-height:1.4 }
select option { background:#141932 }
input::placeholder,textarea::placeholder { color:#a9afc9 }
textarea { resize:vertical; min-height:90px }
input:is([type="checkbox"],[type="radio"]) { width:18px; height:18px; min-height:0; flex:none; margin:3px 0; accent-color:#b6a4ff }
.checkbox-field,.model-sources label { display:flex; gap:10px; align-items:flex-start; min-height:44px; font-size:15px }
.form>button,.field>button,.tracker-form:not(.step-status-form)>button { justify-self:start }
.form>.actions { justify-content:end }
.form-error { font-size:14px }
.modal,.feature-dialog::backdrop { background:#03051abd; backdrop-filter:blur(10px) }
.modal { position:fixed; inset:0; z-index:12; display:grid; place-items:center; padding:12px }
.modalbox,.feature-dialog { width:min(700px,100%); background-color:#12162c; padding:var(--space); max-height:94dvh; color:var(--text); overflow:auto; overscroll-behavior:contain }
.modalbox .toolbar { align-items:center; margin-bottom:20px }
.feature-dialog[open] { display:flex; flex-direction:column; gap:12px; width:min(760px,95vw); max-height:92dvh }
body:has(.feature-dialog[open]) { overflow:hidden }
.feature-dialog>:not(.feature-content) { flex:none }
.feature-content {
  overflow:auto; overscroll-behavior:contain; padding:4px 8px 20px; margin-inline:-6px;
  min-height:min(130px,34dvh); scroll-padding-block:8px 20px;
  mask-image:linear-gradient(black calc(100% - 16px),transparent);
}
.feature-dialog footer { justify-content:flex-end }
.feature-dialog>.muted { max-height:15dvh; overflow:auto }
.feature-dialog .form-error { max-height:18dvh; overflow:auto }
.feature-dialog fieldset { border:none; margin:12px 0 0; padding:0 }
.feature-dialog fieldset>details,.feature-dialog .feature-content>details { border-top:1px solid var(--line) }
.feature-dialog summary { font-size:16px }
.feature-dialog .field { margin-top:12px }
.feature-picker {
  position:relative; padding:10px 36px 10px 12px; min-height:44px; background:#060b20a8;
  border:1px solid #d9e1ff33; border-radius:13px; font-size:16px; color:#fafaff; line-height:1.4;
}
.feature-picker::after { content:"⌄"; position:absolute; top:50%; right:12px; transform:translateY(-60%); pointer-events:none }
.feature-picker select { position:absolute; inset:0; height:100%; opacity:0; cursor:pointer }
.feature-picker { scroll-margin-block:12px }
.feature-picker:focus-within { outline:3px solid #aca4ff; outline-offset:2px }
.feature-dialog :is(input,textarea)[aria-invalid="true"],.feature-picker:has([aria-invalid="true"]) { border-color:#ff9fba }
.feature-dialog h5 { margin-top:10px }
.feature-item { background:#a7adff0a; padding:0 14px 12px; border-radius:14px }
.feature-item>button { margin-top:10px; color:#ffc0cd }
.feature-summary { color:var(--accent); margin:0 0 12px }
.atlm-features h4 { margin:18px 0 12px }
.atlm-feature-hint,.atlm-feature-reason { display:block; margin-top:3px }
dl { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.3fr); gap:12px; margin-block:12px }
.atlm-features dl { gap:16px }
.atlm-features dt>span { color:var(--text); font-weight:600 }
.atlm-features dd { font-size:15px }
.notice,.toast { padding:14px 18px; background-color:#141934; margin-bottom:15px; border-radius:18px }
.toast { z-index:20; position:fixed; left:50%; transform:translateX(-50%); bottom:22px; width:max-content; max-width:92vw }

.period-filter h2,#view-analytics h2,.settings-grid h2 { margin-bottom:18px }
.toolbar .field { flex:1 1 152px }
.metrics,.atlm-metrics,.model-current-grid,.model-quality-grid,.atlm-engine-grid {
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));
  gap:14px;
  margin:16px 0;
}
.plan-period-panel>.metrics{margin-top:16px}
.period-filter .metrics { margin-bottom:0 }
.metric,.atlm-metric,.model-fact,.atlm-engine-method { display:flex; flex-direction:column; gap:5px; background:#bcb9ff0a; padding:16px; border-radius:16px }
.metric strong,.atlm-metric strong,.atlm-point { color:#eeeaff; font-size:21px; line-height:1.28; font-weight:550; letter-spacing:-.02em }
.sample-note,.model-label,.model-mobile-label,.model-case-note,.model-case-date { font-size:13px; color:var(--muted) }
.settings-grid { display:grid; gap:20px; grid-template-columns:1fr 1fr }
.settings-grid p { margin:12px 0 }
.atlm-model-overview { grid-column:1/-1 }
.model-heading,.model-heading-status,.model-evaluation-header { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px }
.model-heading { justify-content:space-between }
.atlm-model-overview .model-heading h2 { margin:0 }
.model-heading-status h3,.model-report-layout h3 { margin:0; font-size:1.0625rem }
.model-heading-status .model-status-invalid { color:#ffb1c2; background:#ffb1c21a }
.model-heading-status:empty,#atlm-model-live:empty { display:none }
.model-summary {
  display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px 20px; margin:16px 0 0;
  padding:12px 16px; border:1px solid var(--line); border-radius:14px; background:#bcb9ff07;
}
.model-summary .model-fact,.model-report-facts .model-fact { padding:0; background:none; border-radius:0 }
.model-summary .model-fact { gap:3px }
.atlm-model-overview .model-label { font-size:.875rem }
.model-summary .model-number,.model-report-facts .model-number { text-wrap:pretty }
.model-report-layout { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.8fr); gap:24px }
.model-report-layout:has(#atlm-model-methods[hidden]) { grid-template-columns:minmax(0,1fr) }
.model-report-layout:has(#atlm-model-methods:not([hidden])) .model-evaluation {
  border-inline-start:1px solid var(--line); padding-inline-start:24px;
}
.model-evaluation-header { justify-content:space-between }
.model-methods { list-style:none; padding:0; margin:8px 0 0 }
.model-methods li,.model-report-facts .model-fact {
  display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:8px 14px; align-items:baseline;
  border-bottom:1px solid var(--line); padding:8px 0;
}
.model-methods li:last-child,.model-report-facts .model-fact:last-child { border-bottom:0 }
.model-methods span { color:var(--muted); font-size:.875rem }
.model-report-facts { grid-template-columns:minmax(0,1fr); gap:0; margin:6px 0 0 }
.atlm-model-overview .model-explanation {
  margin:8px 0; padding:7px 10px; border-inline-start:2px solid var(--accent);
  border-radius:0 6px 6px 0; background:#bcb9ff0a;
}
.model-score h4,.model-calibration h4 { margin:0; font-size:1rem }
.model-issued-results { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr)); gap:14px 20px; margin-block:12px }
.atlm-model-overview .model-performance-period,.atlm-model-overview .model-score p { color:var(--muted); margin:6px 0 }
.model-training-report { border-top:1px solid var(--line); padding-top:10px; margin-top:12px }
.model-calibration { border-top:1px solid var(--line); margin-top:10px; padding-top:10px }
.atlm-model-overview .model-calibration p { color:var(--muted); margin:4px 0 0 }
.model-revision-list { list-style:none; padding:0; display:grid; gap:8px }
.model-revision-list li { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; padding:10px; border-radius:12px; background:#bcb9ff0a }
.model-revision-list [aria-current="true"] { border-color:var(--accent) }
@media (max-width:800px) {
  .model-summary { grid-template-columns:repeat(2,minmax(0,1fr)) }
  .model-report-layout { grid-template-columns:minmax(0,1fr); gap:12px }
  .model-report-layout:has(#atlm-model-methods:not([hidden])) .model-evaluation {
    border-inline-start:0; padding-inline-start:0; border-top:1px solid var(--line); padding-top:12px;
  }
}
.atlm-panel p,.model-section,.atlm-panel h5 { margin:12px 0 }
.model-divider,.model-section,.atlm-engine-quality { padding-top:14px; border-top:1px solid var(--line); margin-top:16px }
.model-sources { display:flex; flex-wrap:wrap; gap:12px; border:0; margin:14px 0; padding:0 }
.model-sources legend { margin-bottom:8px }
.model-report-field { display:grid; margin:12px 0 }
.model-notice { padding:12px; background:#f6dfa611; border-radius:12px; margin-block:12px }
.model-table { margin-bottom:12px }
.model-mobile-label { display:none }
.model-table :is(td,th) { vertical-align:middle }
.model-table button { padding:8px 10px }
.model-cell-value,.model-case-date { display:block }
.model-number,.atlm-metric,.stage-value { font-variant-numeric:tabular-nums }
.atlm-engine-method dl { grid-template-columns:1fr }
.atlm-engine-method h6 { margin:0; font-size:16px; font-weight:600 }
.atlm-table-wrap table { min-width:1080px }
.atlm-controls { margin-top:14px }
.atlm-scale { position:relative; height:7px; border-radius:7px; background:#c1cfff24; margin:22px 4px }
.atlm-band,.atlm-marker,.atlm-fact-marker { position:absolute; height:100%; background:#aaa1fc; border-radius:7px }
.atlm-marker,.atlm-fact-marker { width:3px; height:18px; top:-5px; background:white }
.atlm-fact-marker { background:#7ce6ce }
.compact-forecast:has(details[open]) { width:100%; background:#10132ce6 }
.compact-forecast > [role=status] { flex:1; min-width:0 }
.compact-forecast { display:flex; align-items:start; gap:10px; padding:2px 6px 2px 16px; background:#101633b5; border-radius:22px; width:fit-content; max-width:100% }
.compact-forecast .atlm-heading { flex:none }
.compact-forecast .atlm-heading:empty { display:none }
.compact-forecast .atlm-heading button { width:44px; font-size:20px; padding:0 }
.compact-forecast summary,.step-forecast summary { font-size:14px }
.chart { display:grid; gap:8px; max-height:310px; overflow:auto; padding-right:8px; margin:24px 0 }
.barrow { display:grid; grid-template-columns:83px minmax(0,1fr) 80px; gap:10px; align-items:center; font-size:13px; color:var(--muted) }
.bar { height:8px; background:#bcbfff15; border-radius:4px; overflow:hidden }
.bar span { display:block; height:100%; background:linear-gradient(90deg,#7c7aff,#cbafff); border-radius:4px }
.analytics-plan summary { justify-content:space-between; color:var(--text); font-size:16px }
.analytics-plan-meta { color:var(--accent) }
.stage-axis-row,.stage-row { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) minmax(0,.5fr); align-items:center; gap:12px; font-size:14px }
.stage-rows { padding:0; display:grid; gap:14px }
.stage-axis-row { margin-top:18px; color:var(--muted) }
.stage-axis { grid-column:2; display:flex; justify-content:space-between }
.stage-bar { width:100%; height:24px; fill:var(--accent) }
.stage-bar line { stroke:var(--line); stroke-width:2 }
@media (max-width:1020px) {
  .nav button { padding-inline:12px }
  .nav button svg { display:none }
  .top { gap:8px }
  #newPlan { padding:0; width:46px; height:46px }
  #newPlan span { display:none }

  .model-table,.model-table tbody,.model-table tr { display:block; width:100% }
  .model-table thead { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden }
  .model-table tr { margin-bottom:12px; border-radius:16px; background:#b6baff0a; padding:8px }
  .model-table :is(td,th) { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.35fr); gap:8px; border:0; padding:6px }
  .model-mobile-label { display:block }
}
@media (max-width:760px) {
  html { scroll-padding-bottom:110px }
  main.shell { padding:20px 0 calc(120px + env(safe-area-inset-bottom)) }
  .shell { width:calc(100% - 32px) }
  .top { padding-top:17px }
  h1 { font-size:20px; gap:8px }
  h1 svg { width:34px }
  .sky { background-size:auto,940px auto; background-position:center,52% 0 }
  .sky::before { content:""; position:absolute; inset:0; background:linear-gradient(90deg,#070919a8,#080b2190 44%,transparent 90%) }
  .nav {
    z-index:8; position:fixed; bottom:calc(14px + env(safe-area-inset-bottom));
    left:50%; transform:translateX(-50%); width:min(94%,450px);
    background-color:#0d112ac2; gap:0; padding:5px;
  }
  .nav button { flex:1; font-size:11px; flex-direction:column; gap:5px; padding:8px 0; border-radius:34px }
  .nav button svg { display:block; width:20px; height:20px }

  .toast { bottom:94px }
  .settings-grid { grid-template-columns:1fr }
  #view-deleted,#view-analytics,#view-settings,.settings-grid { gap:14px }
  .plan-period-panel { padding:8px 18px }
  .plan-period-panel>h2,.period-toggle[aria-expanded="false"]~* { display:none }
  .daily-time { order:1; padding:0; background:none; text-shadow:0 1px 5px #020415; flex-basis:100% }
  .period-toggle {
    display:grid; grid-template-columns:1fr auto; align-items:center; gap:4px 8px;
    width:100%; text-align:left; padding:8px 0; background:none; box-shadow:none; border:none; border-radius:10px;
  }
  .period-toggle::after { content:"⌄"; grid-column:2; grid-row:1; font-size:20px; line-height:1; color:var(--accent) }
  .period-toggle[aria-expanded="true"]::after { transform:rotate(180deg) }
  .period-toggle span { grid-column:1/-1; color:var(--muted); font-size:13px }
  .plan-period-panel .metrics { margin-bottom:12px }
  #planDetail { grid-template-columns:1fr auto }
  #planDetail>.detail-delete { grid-column:2; align-self:start }
  #planDetail>.plan-completion-actions { grid-column:1/-1; grid-row:auto }
  .step-header { flex-wrap:wrap; gap:8px; justify-content:space-between }
  .step-header h3 { flex:1 1 100% }
  .step-header .tracker-card-toggle { width:100% }
  .step-header .features-open { padding-inline:14px }
  .step-tools,.step-status-form { display:grid; grid-template-columns:1fr; width:100% }
  .deck-controls { gap:1px; padding:4px }
  .deck-controls h3 { font-size:14px; padding:0 6px; min-width:0 }
  .context-switch { padding-inline:12px }
  .feature-dialog[open] { max-height:96dvh; padding:16px; gap:9px }
  .feature-dialog footer { gap:8px }
  .feature-dialog footer button { padding-inline:12px }
  .feature-dialog h2 { font-size:19px }
  .atlm-features dl,dl { grid-template-columns:1fr; gap:5px }
  .atlm-features dd,dd { margin-bottom:12px }
  .stage-axis-row,.stage-row { grid-template-columns:minmax(0,1fr) 80px; gap:6px }
  .stage-axis { grid-column:1 }
  .stage-title { grid-column:1/-1 }
}
@media (max-width:600px) {
  :root { --radius:22px; --space:18px }

  .row { gap:12px }
  .row>.plan-open{flex:1 1 100%}
  .row>.row-right{width:100%;justify-content:flex-start}
  .row>.row-right { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
  .row-right .badge { grid-column:1/-1; justify-self:start }
  .row-right>button { width:100%; padding:8px; font-size:14px }
  .row-right>button:last-child:nth-of-type(odd) { grid-column:1/-1 }
  .row-right .delete-action { background-color:#ffa2bb06; color:#f8bcce; width:auto }
  .row-right .delete-action::before { display:none }
  .toolbar>.field { flex:1 1 100% }
  .toolbar>.primary { width:100% }
  .metric,.atlm-metric { padding:12px }
  .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px }
  .metric small { font-size:13px }
  .metric strong { font-size:17px }
  .plan-prose :is(td,th) { font-size:13px; padding:6px 3px }
  .pager { grid-template-columns:1fr; text-align:center }
  .pager-controls { grid-column:1; gap:6px }
  .deck-controls { width:100%; justify-content:space-between; flex-wrap:nowrap }
  #view-detail { gap:10px }
  #planDetail { gap:7px }
  .tracker-list { gap:12px }
  .tracker-section { margin-top:6px }
  .compact-forecast:not(:has(button)) { padding-right:16px }
}
@media (max-width:360px) {
  .row>.row-right { grid-template-columns:1fr }
  .deck-controls h3 { font-size:13px; padding:0; flex:1 }
  .deck-controls h3>span:first-child { display:none }
  .short-position { display:inline }
  .deck-controls button { flex-shrink:0 }
  .deck-controls button:last-child { width:44px }
  .context-switch { padding-inline:8px; font-size:13px }
  .feature-dialog footer { display:grid; grid-template-columns:1fr 1.65fr }
  .feature-dialog footer button { font-size:13px; padding:6px }
}
@media (max-width:760px) and (max-height:710px) {
  .top { padding-top:10px }
  main.shell { padding-top:10px }
  .nav { bottom:calc(8px + env(safe-area-inset-bottom)) }
  .feature-dialog .field { margin-top:8px }
  .feature-dialog h5 { margin-top:4px }
  .feature-dialog .field,.feature-dialog[open] { gap:6px }
  .feature-dialog fieldset { margin-top:8px }
}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more) {
  .nav,.panel,.tracker-card,.deck-controls,.feature-dialog,.modalbox { background:#101429 }
  .sky,.stars { display:none }
}
`;
