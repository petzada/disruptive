import { readdir, readFile, writeFile } from "node:fs/promises";

const dir = "build/pwa";
const index = await readFile(`${dir}/index.html`, "utf8");
await writeFile(
  `${dir}/index.html`,
  index.replace(
    "</head>",
    `<link rel="manifest" href="/bots/manifest.webmanifest">
<link rel="apple-touch-icon" href="/bots/icon-192.png">
</head>`,
  ),
);

const ptBr = JSON.parse(await readFile("../../packages/i18n/pt-BR.json", "utf8")) as {
  pwa: { push: { title: string; messageBody: string; approvalBody: string } };
};
const en = JSON.parse(await readFile("../../packages/i18n/en.json", "utf8")) as {
  pwa: { push: { title: string; messageBody: string; approvalBody: string } };
};
const pushStrings = JSON.stringify({
  "pt-BR": {
    title: ptBr.pwa.push.title,
    messageBody: ptBr.pwa.push.messageBody,
    approvalBody: ptBr.pwa.push.approvalBody,
  },
  en: {
    title: en.pwa.push.title,
    messageBody: en.pwa.push.messageBody,
    approvalBody: en.pwa.push.approvalBody,
  },
});

// O conjunto dos hashes muda o conteúdo do worker e o nome do cache em cada atualização.
const assets = (await readdir(`${dir}/assets`)).filter((name) => /-[\w-]{8}\.(js|css|woff2)$/.test(name)).sort();
if (!assets.some((name) => name.endsWith(".js"))) throw new Error("Build sem JavaScript versionado");
const paths = JSON.stringify(assets.map((name) => `/bots/assets/${name}`));
const rawWorker = await readFile("worker.js", "utf8");
const workerWithStrings = rawWorker.replace(
  /const pushStrings = \/\*PUSH_STRINGS\*\/ [\s\S]*?;\n/,
  `const pushStrings = ${pushStrings};\n`,
);
const version = new Bun.CryptoHasher("sha256").update(paths).update(workerWithStrings).digest("hex");
await writeFile(`${dir}/sw.js`, workerWithStrings.replace("VERSION", version).replace('["ASSETS"]', paths));
