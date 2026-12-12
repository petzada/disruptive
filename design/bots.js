/* Personagem dos bots: desenha o robozinho de cada <span class="bot c-<cor>" data-kind="<acessório>" data-state="<estado>" data-name="<nome>">.
   Acessórios (escolhidos na criação, junto com a cor): antenna, ears, bulb, dish, prop, twin, visor, bolt.
   Estados: free (livre), working (trabalhando), wait (aguardando você), off (desligado), err (erro).
   Tamanho pela classe: sm 20 · padrão 24 · lg 32 · xl 64. Depois de mudar data-state, chame drawBots(). */
(() => {
  const BODY = "var(--char-body)", LED = "var(--char-led)", SCREEN = "var(--char-screen)";
  const LABEL = { free: "livre", working: "trabalhando", wait: "aguardando você", off: "desligado", err: "erro" };
  // Cabeça: x, y, largura, altura, raio (viewBox 64×64). Mesma caixa para todos: só o canto e o acessório mudam.
  const HEAD = { antenna: [11,15,42,30,10], ears: [11,15,42,30,11], bulb: [11,15,42,30,14], dish: [11,15,42,30,9], prop: [11,15,42,30,12], twin: [11,15,42,30,8], visor: [11,15,42,30,15], bolt: [11,15,42,30,6] };

  function accessory(kind) {
    switch (kind) {
      case "antenna": return `<path d="M32 14 V6" stroke="${BODY}" stroke-width="2.5" stroke-linecap="round"/><circle cx="32" cy="5" r="3" fill="${BODY}"/>`;
      case "ears": return `<rect x="6" y="24" width="6" height="12" rx="2.5" fill="${BODY}"/><rect x="52" y="24" width="6" height="12" rx="2.5" fill="${BODY}"/>`;
      case "bulb": return `<circle cx="32" cy="7" r="5" fill="${LED}" stroke="${BODY}" stroke-width="2"/><rect x="29" y="11" width="6" height="5" fill="${BODY}"/>`;
      case "dish": return `<path d="M32 15 V9" stroke="${BODY}" stroke-width="2.5"/><path d="M23 9 Q32 1 41 9 Z" fill="${BODY}"/>`;
      case "prop": return `<path d="M32 14 V8" stroke="${BODY}" stroke-width="2.5"/><path d="M21 7 Q32 3 43 7 Q32 9 21 7 Z" fill="${BODY}"/>`;
      case "twin": return `<path d="M22 14 V7 M42 14 V7" stroke="${BODY}" stroke-width="2.5" stroke-linecap="round"/><circle cx="22" cy="6" r="2.6" fill="${BODY}"/><circle cx="42" cy="6" r="2.6" fill="${BODY}"/>`;
      case "visor": return `<path d="M14 19 Q32 9 50 19" stroke="${BODY}" stroke-width="3" fill="none" stroke-linecap="round"/>`;
      case "bolt": return `<circle cx="16" cy="18" r="2" fill="${SCREEN}" opacity=".5"/><circle cx="48" cy="18" r="2" fill="${SCREEN}" opacity=".5"/>`;
    }
    return "";
  }

  function face(state, x, y, w, h, small) {
    const cx = x + w / 2, cy = y + h / 2, dx = w * 0.2;
    if (state === "off") return `<g class="eyes" opacity=".55"><rect x="${cx-dx-4}" y="${cy-0.8}" width="8" height="${small ? 2.4 : 1.8}" rx="1" fill="${LED}"/><rect x="${cx+dx-4}" y="${cy-0.8}" width="8" height="${small ? 2.4 : 1.8}" rx="1" fill="${LED}"/></g>`;
    if (state === "err") return `<g class="glitch"><path d="M${cx-dx-3.5} ${cy-3.5} l7 7 m0 -7 l-7 7 M${cx+dx-3.5} ${cy-3.5} l7 7 m0 -7 l-7 7" stroke="var(--color-danger)" stroke-width="2.6" stroke-linecap="round"/></g>`;
    if (state === "working") {
      const t = small ? 4 : 3.2;
      return `<g class="eyes"><rect x="${cx-dx-4}" y="${cy-3}" width="8" height="${t}" rx="1.6" fill="${LED}"/><rect x="${cx+dx-4}" y="${cy-3}" width="8" height="${t}" rx="1.6" fill="${LED}"/></g>`
        + (small ? "" : `<g class="scan"><rect x="${cx-3}" y="${cy+5}" width="6" height="2" rx="1" fill="${LED}"/></g>`);
    }
    if (state === "wait") { const r = small ? 4.4 : 4; return `<g class="eyes"><circle cx="${cx-dx}" cy="${cy}" r="${r}" fill="${LED}"/><circle cx="${cx+dx}" cy="${cy}" r="${r}" fill="${LED}"/></g>`; }
    return `<g class="eyes"><rect x="${cx-dx-2.6}" y="${cy-5}" width="5.2" height="10" rx="2.6" fill="${LED}"/><rect x="${cx+dx-2.6}" y="${cy-5}" width="5.2" height="10" rx="2.6" fill="${LED}"/></g>`;
  }

  function draw(el) {
    const kind = HEAD[el.dataset.kind] ? el.dataset.kind : "antenna";
    const state = LABEL[el.dataset.state] ? el.dataset.state : "free";
    const small = !(el.classList.contains("lg") || el.classList.contains("xl"));
    const [x, y, w, h, r] = HEAD[kind], p = small ? 3.5 : 5;
    let s = `<g class="body">${accessory(kind)}`;
    if (!small) s += `<rect x="24" y="${y+h-2}" width="16" height="${60-(y+h)}" rx="4" fill="${BODY}"/>`;
    s += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${BODY}"/>`;
    s += `<rect x="${x+p}" y="${y+p}" width="${w-2*p}" height="${h-2*p}" rx="${Math.max(r-p,3)}" fill="${SCREEN}"/>`;
    s += face(state, x+p, y+p, w-2*p, h-2*p, small);
    if (state === "wait" && !small) s += `<path class="arm" d="M42 ${y+h+4} C50 ${y+h} 54 ${y+h-6} 55 ${y+h-12}" stroke="${BODY}" stroke-width="4.5" fill="none" stroke-linecap="round"/><text x="52" y="${y+2}" font-size="13" font-weight="800" fill="var(--color-warn)" font-family="var(--font-sans)">!</text>`;
    s += `</g>`;
    if (state === "off" && !small) s += `<text class="zz" x="50" y="12" font-size="11" font-weight="700" fill="var(--color-text-muted)" font-family="var(--font-sans)">z</text>`;
    el.innerHTML = `<svg viewBox="0 0 64 64" aria-hidden="true">${s}</svg>` + (small ? `<span class="presence ${state}"></span>` : "");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", `${el.dataset.name || "Bot"}, ${LABEL[state]}`);
  }

  window.drawBots = (root = document) => root.querySelectorAll(".bot").forEach(draw);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => window.drawBots());
  else window.drawBots();
})();
