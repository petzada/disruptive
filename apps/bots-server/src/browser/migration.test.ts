/** Migração 0022 (#295): aditiva, com rollback para a imagem anterior e restrições do banco. */
import { expect, test } from "bun:test";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { DEFAULT_TOOL_CATALOG } from "../tools/catalog.ts";
import { webUrl } from "./tools.ts";

test("0022 sobre a anterior e rollback da imagem anterior", async () => {
  const { client: db } = await createPgliteClient();
  try {
    const migrations = loadMigrations();
    const before = migrations.filter((m) => m.id < "0022");
    expect(before.at(-1)?.id).toBe("0021_whatsapp");
    await migrate(db, before);
    expect(
      await migrate(
        db,
        migrations.filter((m) => m.id < "0023"),
      ),
    ).toEqual(["0022_browser_bot"]);
    // A imagem anterior sobe sobre o banco já migrado sem nada a fazer.
    expect(await migrate(db, before)).toEqual([]);
  } finally {
    await db.close();
  }
}, 60_000);

test("restrições: uma sessão aberta por bot, dono no controle coerente, nota só na devolução e cascata do vínculo", async () => {
  const { client: db } = await createPgliteClient();
  try {
    await migrate(db);
    const [ws] = await db.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('W') RETURNING id");
    const w = ws?.id as string;
    const [p] = await db.query<{ id: string }>(
      "INSERT INTO project (workspace_id, name) VALUES ($1, 'P') RETURNING id",
      [w],
    );
    const [b] = await db.query<{ id: string }>(
      `INSERT INTO bot (workspace_id, name, face, brain)
       VALUES ($1, 'B', '{"color":"blue","accessory":"none"}', '{"kind":"claude","model":"m"}') RETURNING id`,
      [w],
    );
    await db.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [w, b?.id, p?.id]);
    const insert = (state: string, extra = "", values: unknown[] = []) =>
      db.query<{ id: string }>(
        `INSERT INTO browser_session (workspace_id, bot_id, project_id, state${extra ? `, ${extra}` : ""})
         VALUES ($1, $2, $3, $4${values.map((_, i) => `, $${i + 5}`).join("")}) RETURNING id`,
        [w, b?.id, p?.id, state, ...values],
      );
    const [open] = await insert("active");
    await db.query("UPDATE browser_session SET current_host = 'exemplo.test:8443' WHERE id = $1", [open?.id]);
    await expect(insert("queued")).rejects.toThrow();
    // `taken` exige o dono e o dispositivo; o dono exige `taken`.
    await expect(insert("closed", "holder, close_reason, closed_at", ["owner", "owner", new Date()])).rejects.toThrow();
    await expect(db.query("UPDATE browser_session SET state = 'taken' WHERE id = $1", [open?.id])).rejects.toThrow();
    await expect(
      db.query("UPDATE browser_session SET current_host = 'https://x.test/a' WHERE id = $1", [open?.id]),
    ).rejects.toThrow();
    await expect(
      db.query(
        "INSERT INTO browser_handoff (workspace_id, session_id, kind, device_id, note) VALUES ($1, $2, 'take', $3, 'x')",
        [w, open?.id, crypto.randomUUID()],
      ),
    ).rejects.toThrow();
    await db.query("DELETE FROM bot_project WHERE bot_id = $1", [b?.id]);
    expect(await db.query("SELECT id FROM browser_session")).toEqual([]);
  } finally {
    await db.close();
  }
}, 60_000);

test("catálogo: ferramentas browser.* com escopo próprio, submit sensível, e só endereços http(s) sem credencial", () => {
  const classes = Object.fromEntries(
    ["open", "read", "screenshot", "click", "type", "back", "submit", "close"].map((n) => {
      const entry = DEFAULT_TOOL_CATALOG.tools.get(`browser.${n}`);
      expect(entry?.scope).toBe("browser:use");
      return [n, entry?.toolClass];
    }),
  );
  expect(classes).toEqual({
    open: "read",
    read: "read",
    screenshot: "read",
    click: "scoped_write",
    type: "scoped_write",
    back: "scoped_write",
    submit: "sensitive",
    close: "read",
  });
  expect(webUrl("https://exemplo.test/a?b=1")).toBe("https://exemplo.test/a?b=1");
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "https://u:s@x.test/", 42, ""])
    expect(webUrl(bad)).toBeNull();
});
