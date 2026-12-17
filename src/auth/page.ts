/**
 * The look of the pages this server shows people (the consent page and the privacy notice): the apicontext.com
 * website's dark theme, with the tokens from the APIContext app's design system (APIm-Frontend src/styles/tokens.css,
 * `:root[data-theme='dark']`). Kept in one place so the pages cannot drift apart.
 *
 * The CSP on these pages allows inline styles and same-origin images only, so there are no web fonts: Geist is named
 * first, for a computer that has it, and the system font follows.
 */

/** Page, raised surface, hairline, text, secondary text, accent and the text on an accent fill. */
const TOKENS = `--surface:#000610;--raised:#0a1222;--line:#1a2338;--text:#f5f7fb;--subtle:#c9d1e0;--muted:#8a94a8;--accent:#ff6a9a;--on-accent:#000610`;

export const PAGE_CSS = `
:root{${TOKENS};color-scheme:dark}
*{box-sizing:border-box}
body{font-family:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--surface);color:var(--text);max-width:560px;margin:0 auto;padding:2.5rem 1.25rem 3rem;line-height:1.55;font-size:15px;-webkit-font-smoothing:antialiased}
.wide{max-width:720px}
.brand{display:block;height:28px;width:auto;margin:0 0 2.25rem}
h1{font-size:1.6rem;line-height:1.25;font-weight:600;letter-spacing:-.02em;margin:0 0 1.5rem}
h2{font-size:1.1rem;font-weight:600;letter-spacing:-.01em;margin:2rem 0 .5rem}
strong{font-weight:600}
a{color:var(--accent)}
a:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.box{background:var(--raised);border:1px solid var(--line);border-radius:14px;padding:1.25rem 1.5rem;margin:1.25rem 0}
.box p{margin:.75rem 0}.box p:first-child{margin-top:0}.box p:last-child{margin-bottom:0}
.eyebrow{font-family:"Geist Mono","JetBrains Mono",ui-monospace,Menlo,monospace;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 .25rem!important}
.dest{font-size:1.15rem;font-weight:600;word-break:break-all}
.note,small{color:var(--muted);font-size:.9rem}
.actions{display:flex;gap:.75rem;margin-top:1.5rem}
button{font:inherit;font-weight:500;padding:.6rem 1.2rem;border-radius:8px;cursor:pointer}
.allow{background:var(--accent);color:var(--on-accent);border:1px solid var(--accent)}
.allow:hover{filter:brightness(1.08)}
.deny{background:transparent;color:var(--text);border:1px solid var(--line)}
.deny:hover{border-color:var(--muted)}
table{border-collapse:collapse;width:100%}
td,th{border:1px solid var(--line);padding:.4rem .6rem;text-align:left;vertical-align:top}
th{font-family:"Geist Mono","JetBrains Mono",ui-monospace,Menlo,monospace;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;font-weight:500;color:var(--muted)}
`;

/** The wordmark, linked to the website. `/logo.png` is served by src/auth/handler.ts. */
export const BRAND_HTML = `<a href="https://apicontext.com"><img class="brand" src="/logo.png" alt="APIContext" width="221" height="28"></a>`;
