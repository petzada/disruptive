// Imagem de teste genérica: responde 200 em qualquer caminho da porta PORT.
// Faz o papel do Firecrawl, do Playwright, do RabbitMQ e do Postgres da fila quando o teste não usa as imagens reais.
Bun.serve({
  hostname: "0.0.0.0",
  port: Number(process.env.PORT ?? 3000),
  fetch() {
    return new Response("ok");
  },
});
