// A rota privada usa a própria origem. O build da VPS exclui a entrada nativa.
if (import.meta.env.MODE === "pwa" || (location.pathname.startsWith("/bots/") && !("__TAURI_INTERNALS__" in window))) {
  await import("./pwa/main.tsx");
} else {
  await import("./desktop.tsx");
}
