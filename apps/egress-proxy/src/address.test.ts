import { describe, expect, test } from "bun:test";
import { ipv6Groups, isBlockedAddress } from "./address.ts";
import { CGNAT_V4, TAILNET_V6, v4Borders, v6Borders } from "./testing/ranges.ts";

const cgnat = v4Borders(CGNAT_V4);
const tailnetV6 = v6Borders(TAILNET_V6);

describe("isBlockedAddress", () => {
  const blocked = [
    // IPv4: loopback, privados, CGNAT e tailnet, link-local e metadata, reservados.
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.255",
    cgnat.first, // bordas de 100.64.0.0/10 (CGNAT e tailnet)
    cgnat.last,
    "127.0.0.1",
    "127.10.20.30",
    "169.254.169.254", // metadata da nuvem
    "169.254.0.1",
    "172.16.0.1",
    "172.17.0.2", // rede padrão do Docker
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.10",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    // IPv6: loopback, não especificado, ULA (inclusive a tailnet), link-local, multicast e faixas especiais.
    "::",
    "::1",
    "0:0:0:0:0:0:0:1",
    "[::1]",
    "fc00::1",
    "fd00:ec2::254", // metadata da AWS em IPv6
    tailnetV6.first, // bordas da faixa da tailnet
    tailnetV6.last,
    "fd00::1", // ULA genérica
    "fe80::1",
    "fe80::1%eth0",
    "febf::1",
    "fec0::1",
    "ff02::1",
    "64:ff9b::a00:1", // NAT64 para 10.0.0.1
    "64:ff9b::808:808", // NAT64 para um público: bloqueado do mesmo jeito
    "2001::1", // Teredo
    "2001:db8::1",
    "2002:a00:1::1", // 6to4
    "3fff::", // bordas de 3fff::/20 (documentação)
    "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
    "::a00:1", // IPv4 compatível
    // IPv4 mapeado em IPv6, em qualquer grafia.
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "::ffff:10.1.2.3",
    "::ffff:a9fe:a9fe", // 169.254.169.254
    `::ffff:${cgnat.first}`,
    `::ffff:${cgnat.last}`,
    "[::ffff:192.168.0.1]",
    // Não é IP literal: quem chama resolve antes.
    "",
    "localhost",
    "example.com",
    "127.1",
    "2130706433",
    "0x7f000001",
    "1.2.3",
    "1.2.3.4.5",
    "256.1.1.1",
    "01.02.03.04x",
    ":::1",
    "1::2::3",
    "12345::1",
    "g::1",
  ];
  for (const address of blocked) {
    test(`bloqueia ${JSON.stringify(address)}`, () => {
      expect(isBlockedAddress(address)).toBe(true);
    });
  }

  const allowed = [
    "1.1.1.1",
    "8.8.8.8",
    "45.33.10.20",
    "100.63.255.255", // logo antes do CGNAT
    "100.128.0.1", // logo depois do CGNAT
    "172.15.255.255",
    "172.32.0.1",
    "169.253.1.1",
    "192.169.0.1",
    "223.255.255.255",
    "2606:4700:10::6816:1",
    "2a00:1450:4001::200e",
    "2001:4860:4860::8888",
    "[2606:4700:10::6816:1]",
    "::ffff:45.33.10.20", // IPv4 mapeado de um público
    "::ffff:2d21:a14",
    "3fff:1000::", // logo depois de 3fff::/20
    "3ffe:ffff::1", // logo antes de 3fff::/20
    "3ff0::1", // fora de 3fff::/20 (a máscara antiga pegava /12)
  ];
  for (const address of allowed) {
    test(`permite ${address}`, () => {
      expect(isBlockedAddress(address)).toBe(false);
    });
  }
});

describe("ipv6Groups", () => {
  test("lê as grafias comprimida, completa e com IPv4", () => {
    expect(ipv6Groups("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(ipv6Groups("2001:db8:0:0:0:0:0:1")).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
  });
  test("recusa grafias inválidas", () => {
    expect(ipv6Groups("1::2::3")).toBeNull();
    expect(ipv6Groups("1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(ipv6Groups("::ffff:300.0.0.1")).toBeNull();
    expect(ipv6Groups("1:2:3:4::5:6:7:8")).toBeNull();
  });
});
