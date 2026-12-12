/**
 * The one style sheet of all pages, with the design tokens of
 * improvemess/habits `docs/design/friends` (light by default, dark through the system setting).
 * Inlined with the response's CSP nonce; no external resources.
 */
export const STYLES = `
:root{--bg:#F2F3F8;--card:#FFFFFF;--line:#E4E7F0;--text:#424242;--muted:#5C657B;--accent:#1565C0;--on-accent:#FFFFFF;--accent-soft:#DEE9F6;--accent-soft-ink:#0D4A91;--ok-soft:#DCF2EE;--ok-ink:#09594F;--ai-soft:#E8E5F6;--ai-ink:#3E3382;--warn-soft:#FFF1D6;--warn-ink:#7A4A00;--danger-soft:#FCE4E8;--danger-ink:#B00020;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--card:#212121;--line:#333333;--text:#F5F5F5;--muted:#B0B6C3;--accent:#64B5F6;--on-accent:#101010;--accent-soft:#263C4F;--accent-soft-ink:#A8D4FA;--ok-soft:#1F3B37;--ok-ink:#7FD4C4;--ai-soft:#2D2A4A;--ai-ink:#B8B0F0;--warn-soft:#3D3118;--warn-ink:#FFD27A;--danger-soft:#44242B;--danger-ink:#FF9AA8}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--text);font:.9375rem/1.45 system-ui,sans-serif;overflow-wrap:break-word}
main{max-width:480px;margin:0 auto;padding:16px}
h1{font-size:1.75rem;line-height:1.2;margin:8px 0 16px}
h2{font-size:1.25rem;line-height:1.3;margin:0 0 8px}
h3{font-size:.75rem;color:var(--muted);margin:20px 4px 8px}
h1:focus,h2:focus{outline:none}
p{margin:0 0 12px}
ul,ol{margin:0 0 12px;padding-left:20px}
a{color:var(--accent)}
.muted{color:var(--muted)}
.small{font-size:.8125rem}
.center{text-align:center}
.card{background:var(--card);border-radius:20px;padding:16px 18px;margin:0 0 12px}
.card>:last-child,.banner>:last-child,details>:last-child{margin-bottom:0}
.list{list-style:none;padding:0;margin:0}
.list>li{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;min-height:56px;padding:8px 0}
.list>li+li{border-top:1px solid var(--line)}
.list .grow{flex:1 1 8rem;min-width:0;overflow-wrap:anywhere}
.list .wide{flex-basis:100%}
.value{display:block;font-size:1.0625rem}
.label{display:block;font-size:.75rem;font-weight:700;color:var(--muted)}
.avatar{display:inline-flex;flex:none;align-items:center;justify-content:center;width:40px;height:40px;border-radius:50%;font-weight:700;font-size:1.0625rem;background:var(--accent-soft);color:var(--accent-soft-ink)}
.avatar.b{background:var(--ok-soft);color:var(--ok-ink)}
.avatar.ai{border-radius:14px;background:var(--ai-soft);color:var(--ai-ink)}
.avatar svg{width:22px;height:22px}
.title-row{display:flex;align-items:center;gap:12px;margin:8px 0 16px}
.title-row h1{margin:0}
.btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:48px;padding:8px 20px;border:0;border-radius:27px;font:700 1rem/1.25 system-ui,sans-serif;text-align:center;text-decoration:none;cursor:pointer;background:var(--accent-soft);color:var(--accent-soft-ink)}
.btn.primary{min-height:54px;background:var(--accent);color:var(--on-accent)}
.btn.text{background:none;color:var(--accent)}
.btn.danger{background:var(--danger-soft);color:var(--danger-ink)}
.btn.inline{display:inline-flex;width:auto;font-size:.875rem;padding:8px 14px}
.btn:disabled{background:var(--line);color:var(--muted);cursor:default}
.btn+.btn{margin-top:8px}
.btn+p,.btn+.card,.btn+h3{margin-top:12px}
.list .btn+.btn{margin-top:0}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.field{margin:0 0 12px}
.field label{display:block;font-size:.75rem;font-weight:700;color:var(--muted)}
input[type=text],input[type=password]{width:100%;min-height:48px;padding:6px 0;border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent;color:var(--text);font:1.0625rem system-ui,sans-serif}
input[type=checkbox]{width:20px;height:20px;flex:none;margin:2px 0 0;accent-color:var(--accent)}
.check{display:flex;gap:10px;align-items:flex-start;min-height:48px;padding:12px 0}
code,.digits{font-family:ui-monospace,monospace}
.digits{display:block;font-size:1rem;line-height:1.7;word-spacing:.25em}
code.code{display:block;font-size:1.25rem;line-height:1.6;margin:4px 0 12px;overflow-wrap:anywhere;user-select:all}
.banner{border-radius:16px;padding:12px 16px;margin:0 0 12px;background:var(--warn-soft);color:var(--warn-ink)}
.banner strong{display:block}
.banner.error{background:var(--danger-soft);color:var(--danger-ink)}
.banner.info{background:var(--accent-soft);color:var(--accent-soft-ink)}
.banner.ai{background:var(--ai-soft);color:var(--ai-ink)}
.banner.ok{background:var(--ok-soft);color:var(--ok-ink)}
.banner a{color:inherit}
.banner:empty{display:none}
details{margin:0 4px 12px}
summary{min-height:48px;line-height:48px;font-weight:700;font-size:.8125rem;color:var(--muted);cursor:pointer}
.qr{display:block;width:100%;max-width:232px;margin:16px auto 12px;padding:12px;border-radius:16px;background:#fff}
.qr svg{display:block;width:100%;height:auto}
.steps{display:flex;align-items:center;gap:6px;margin:0 0 16px}
.steps i{flex:1;height:2px;background:var(--line)}
.dot{display:inline-flex;flex:none;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;background:var(--line);font-size:.8125rem;font-weight:700}
.dot.on{background:var(--accent);color:var(--on-accent)}
.friend{display:flex;align-items:center;gap:12px;min-height:56px}
.card-title{margin:0;color:var(--text);font-size:1.0625rem;line-height:1.45;min-width:0;overflow-wrap:anywhere}
.chip{display:inline-block;border-radius:999px;padding:2px 10px;font-size:.75rem;font-weight:700;background:var(--warn-soft);color:var(--warn-ink)}
.chip.ok{background:var(--ok-soft);color:var(--ok-ink)}
.friend .chip{margin-left:auto;flex:none}
.friend+.btn{margin-top:8px}
.emojis{display:flex;flex-wrap:wrap;justify-content:center;row-gap:16px;list-style:none;padding:0;margin:0}
.emojis li{position:relative;width:25%;min-width:0;text-align:center}
.emojis .e{display:block;font-size:40px;line-height:1.25}
.emojis .n{display:block;font-size:.6875rem;color:var(--muted);hyphens:auto}
#request-emoji-card{padding-left:4px;padding-right:4px}
.list .asking,.asking .confirm{flex-basis:100%}
.confirm p{margin:8px 0}
.confirm .btn+.btn{margin:0 0 0 8px}
.skeleton{display:block;width:70%;height:14px;margin:6px 0;border-radius:7px;background:var(--line);animation:pulse 1.2s ease-in-out infinite alternate}
.skeleton.short{width:40%}
@keyframes pulse{to{opacity:.45}}
.visually-hidden{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;
