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

// O conjunto dos hashes muda o conteúdo do worker e o nome do cache em cada atualização.
const assets = (await readdir(`${dir}/assets`)).filter((name) => /-[\w-]{8}\.(js|css|woff2)$/.test(name)).sort();
if (!assets.some((name) => name.endsWith(".js"))) throw new Error("Build sem JavaScript versionado");
const paths = JSON.stringify(assets.map((name) => `/bots/assets/${name}`));
const worker = await readFile("worker.js", "utf8");
const version = new Bun.CryptoHasher("sha256").update(paths).update(worker).digest("hex");
await writeFile(`${dir}/sw.js`, worker.replace("VERSION", version).replace('["ASSETS"]', paths));
