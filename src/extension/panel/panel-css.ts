/** Panel styles (scoped by the shadow root). Dark theme; gold for gold data, teal healthy, red danger, grey disabled. */
export const PANEL_CSS = `
:host{all:initial}
.p{position:fixed;bottom:12px;left:12px;z-index:2147483646;width:min(360px,calc(100vw - 24px));max-height:min(80vh,720px);overflow:auto;
  background:#0f131c;color:#e9edf4;border:1px solid #c9a227;border-radius:14px;font:13px/1.7 Vazirmatn,Tahoma,Arial,sans-serif;
  box-shadow:0 8px 30px rgba(0,0,0,.45);padding:10px 12px;direction:rtl;text-align:right}
.head{display:flex;align-items:center;gap:8px;margin-bottom:6px}
.title{color:#f3d36b}
.badge{margin-inline-start:auto;background:#1f6f6a;color:#e9fffd;border-radius:999px;padding:0 8px;font-size:11px}
.state{border-radius:8px;padding:4px 8px;margin:4px 0}
.state.ok{background:#12332f;border:1px solid #2bb3a3}
.state.bad{background:#3a1418;border:1px solid #d64550}
.state.warn{background:#3a3014;border:1px solid #c9a227}
.actions{flex-wrap:wrap}
.reasons{margin:4px 0;padding-inline-start:18px;color:#ffb3b8;font-size:12px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:6px 0}
.card{background:#171d2b;border-radius:10px;padding:6px 8px;border:1px solid #232c40}
.card.warn{border-color:#d64550}
.card.off{opacity:.55}
.card small{color:#97a2b6;display:block;font-size:11px}
.big{font-size:18px;font-weight:700;color:#f3d36b;font-variant-numeric:tabular-nums}
.mid{font-size:14px;font-weight:700;font-variant-numeric:tabular-nums}
.src{font-size:11px;color:#97a2b6;margin:4px 0}
h4{margin:8px 0 2px;font-size:12px;color:#c9d2e3}
.actions{display:flex;gap:6px;margin:8px 0}
button{background:#222b40;color:#e9edf4;border:1px solid #38445f;border-radius:8px;padding:5px 9px;cursor:pointer;font:inherit}
button:hover{border-color:#c9a227}
button.go{background:#17524d;border-color:#2bb3a3}
button.danger{background:#7e1d26;border-color:#d64550}
button.set{border-color:#2bb3a3}
.picks{display:flex;flex-wrap:wrap;gap:5px}
.row{display:flex;flex-direction:column;margin:3px 0}
.row input{background:#0b0e15;color:#e9edf4;border:1px solid #38445f;border-radius:6px;padding:3px 6px;font:inherit;direction:ltr;text-align:left}
.noop{background:#2a1d0c;border:1px dashed #c9a227;color:#f3d36b;border-radius:8px;padding:4px 8px;margin:4px 0;font-size:12px}
button:disabled{opacity:.45;cursor:not-allowed}
input.ack{background:#0b0e15;color:#e9edf4;border:1px solid #d64550;border-radius:6px;padding:3px 6px;font:inherit;width:9em}
.gate{margin:4px 0;padding-inline-start:4px;list-style:none;font-size:12px}.gate .ok{color:#2bb3a3}.gate .bad{color:#ff8a92}
.hint{font-size:11px;color:#97a2b6;margin:4px 0}
summary{cursor:pointer;color:#f3d36b}
.log{max-height:140px;overflow:auto;font-size:11px;background:#0b0e15;border-radius:8px;padding:4px 6px}
.ev.warn{color:#f3d36b}.ev.error{color:#ff8a92}.ev.info{color:#97a2b6}
.chart{background:#0b0e15;border-radius:8px;padding:4px;font-size:11px;color:#97a2b6}
.chart path.lx{stroke:#f3d36b;stroke-width:1.4}
.chart path.ld{stroke:#2bb3a3;stroke-width:1.4}
.legend{font-size:10px;color:#97a2b6}
.foot{font-size:10px;color:#6f7a8e;margin-top:6px}
@media (max-width:480px){.p{bottom:6px;left:6px;font-size:12px}.big{font-size:16px}}
`;
