import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "./config.ts";

describe("loadConfig", () => {
  test("padrões: 0.0.0.0:3128, portas 80 e 443", () => {
    const config = loadConfig({});
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(3128);
    expect([...config.allowedPorts]).toEqual([80, 443]);
    expect(config.maxConnections).toBe(512);
  });
  test("lê as variáveis", () => {
    const config = loadConfig({ EGRESS_PORT: "8888", EGRESS_ALLOWED_PORTS: "443, 8443", EGRESS_MAX_CONNECTIONS: "10" });
    expect(config.port).toBe(8888);
    expect([...config.allowedPorts]).toEqual([443, 8443]);
    expect(config.maxConnections).toBe(10);
  });
  test("valor inválido derruba a subida", () => {
    expect(() => loadConfig({ EGRESS_PORT: "abc" })).toThrow(ConfigError);
    expect(() => loadConfig({ EGRESS_ALLOWED_PORTS: "443,70000" })).toThrow(ConfigError);
    expect(() => loadConfig({ EGRESS_ALLOWED_PORTS: " , " })).toThrow(ConfigError);
    expect(() => loadConfig({ EGRESS_MAX_CONNECTIONS: "0" })).toThrow(ConfigError);
  });
});
