export function registerWorker(service: Pick<ServiceWorkerContainer, "register">) {
  return service.register("/bots/sw.js", { scope: "/bots/", updateViaCache: "none" });
}
