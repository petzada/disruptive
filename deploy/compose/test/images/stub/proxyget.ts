// Cliente de teste HTTP pelo proxy de saída: bun proxyget.ts <proxy> <url>
// Sai com 0 se o destino respondeu 2xx pelo proxy, 11 se o proxy recusou (403), 12 para outro status e 10 se não
// conectou ao proxy. Qualquer outro código é erro do próprio teste. Nunca imprime o destino nem o proxy.
const [proxy, url] = process.argv.slice(2);
if (!proxy || !url) {
  console.error("uso: bun proxyget.ts <proxy> <url>");
  process.exit(2);
}

try {
  const response = await fetch(url, { proxy, redirect: "manual", signal: AbortSignal.timeout(5000) });
  await response.body?.cancel();
  if (response.status >= 200 && response.status < 300) process.exit(0);
  process.exit(response.status === 403 ? 11 : 12);
} catch {
  process.exit(10);
}
